/* NAS 自建账号与云同步后端。
 * 接口与上游 Cloudflare Worker（api/worker.js）保持兼容：
 *   POST /auth/request-code  POST /auth/verify  POST /auth/logout  GET /auth/me
 *   GET  /sync               PUT  /sync/:dataset
 *   GET  /healthz
 * 存储：SQLite（/data/cnmath.db）；邮件：SMTP（nodemailer）。 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import nodemailer from 'nodemailer';
import {
  OTP_TTL_MS, OTP_MAX_ATTEMPTS, HOUR_MS, SESSION_TTL_MS, SESSION_RENEW_BELOW_MS,
  isDataset, normalizeEmail, generateOtp, hashOtp, timingSafeEqual, otpUsable, rateLimit,
  generateToken, hashToken, parseBearer, originAllowed, validatePayload, parseBase
} from './lib.js';

const PORT = Number(process.env.PORT || 8787);
const DB_PATH = process.env.DB_PATH || '/data/cnmath.db';
const MAX_BODY_CHARS = 1200000;

const REQUEST_OK_MESSAGE = '如果邮箱填写无误，验证码已发送，请在 10 分钟内查收（也看看垃圾邮件）。';

/* ---------------- SQLite ---------------- */

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');
db.exec(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));

/* 给上游 Worker 风格的 DB 调用提供最小兼容层（prepare().bind().first()/all()/run()）。 */
function prepare(sql) {
  const stmt = db.prepare(sql);
  return {
    bind(...args) {
      return {
        async first() { return stmt.get(...args); },
        async all() { return { results: stmt.all(...args) }; },
        async run() {
          const r = stmt.run(...args);
          return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
        }
      };
    }
  };
}
const DB = { prepare };

const env = {
  DB,
  OTP_PEPPER: process.env.OTP_PEPPER || '',
  ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS || ''
};

/* ---------------- 邮件 ---------------- */

function createSendMail() {
  if (process.env.MAIL_DEBUG === '1') {
    return async (to, subject, text) => {
      console.log('[mail:debug] to=' + to + ' subject=' + subject);
      console.log(text);
    };
  }
  const host = process.env.SMTP_HOST;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  if (!host || !user || !pass) {
    return async () => {
      const err = new Error('mail_not_configured');
      err.code = 'mail_not_configured';
      throw err;
    };
  }
  const port = Number(process.env.SMTP_PORT || 465);
  const secure = process.env.SMTP_SECURE
    ? !/^(0|false|no)$/i.test(process.env.SMTP_SECURE)
    : port === 465;
  const transport = nodemailer.createTransport({
    host,
    port,
    secure,
    auth: { user, pass },
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 30000,
    tls: { rejectUnauthorized: process.env.SMTP_TLS_REJECT_UNAUTHORIZED !== 'false' }
  });
  const fromRaw = process.env.MAIL_FROM || user;
  const from = fromRaw.includes('<') ? fromRaw : '知识图谱 <' + fromRaw + '>';
  return async (to, subject, text) => {
    await transport.sendMail({ from, to, subject, text });
  };
}
const sendMail = createSendMail();

/* ---------------- HTTP 工具 ---------------- */

function json(res, status, body, headers) {
  res.writeHead(status || 200, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  }, headers || {}));
  res.end(JSON.stringify(body));
}

function fail(res, status, error, message, extra) {
  const headers = extra && extra.retry_after ? { 'Retry-After': String(extra.retry_after) } : null;
  json(res, status, Object.assign({ error, message: message || error }, extra || {}), headers);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let aborted = false;
    req.on('data', (chunk) => {
      if (aborted) return;
      size += chunk.length;
      if (size > MAX_BODY_CHARS * 3) {
        aborted = true;
        reject(Object.assign(new Error('payload_too_large'), { code: 'payload_too_large' }));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!aborted) resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', (e) => { if (!aborted) reject(e); });
  });
}

async function readJson(req) {
  let text;
  try {
    text = await readBody(req);
  } catch (e) {
    return { error: e.code === 'payload_too_large' ? 'payload_too_large' : 'bad_json' };
  }
  if (text.length > MAX_BODY_CHARS) return { error: 'payload_too_large' };
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { error: 'bad_json' };
    return { value };
  } catch (e) {
    return { error: 'bad_json' };
  }
}

function clientIp(req) {
  const real = req.headers['x-real-ip'];
  if (typeof real === 'string' && real) return real.trim();
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff) return xff.split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

/* ---------------- 业务逻辑（移植自 api/worker.js） ---------------- */

async function authenticate(req, now) {
  const token = parseBearer(req.headers['authorization']);
  if (!token) return null;
  const tokenHash = await hashToken(token);
  const row = await DB.prepare(
    'SELECT s.token_hash, s.expires_at, u.id AS user_id, u.email, u.mail_consent, u.mkt_consent ' +
    'FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?'
  ).bind(tokenHash).first();
  if (!row) return null;
  if (row.expires_at <= now) {
    await DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
    return null;
  }
  let expiresAt = row.expires_at;
  if (expiresAt - now < SESSION_RENEW_BELOW_MS) {
    expiresAt = now + SESSION_TTL_MS;
    await DB.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').bind(expiresAt, tokenHash).run();
  }
  return {
    tokenHash,
    userId: row.user_id,
    email: row.email,
    expiresAt,
    mailConsent: row.mail_consent,
    mktConsent: row.mkt_consent
  };
}

async function requestCode(req, res, now) {
  const parsed = await readJson(req);
  if (parsed.error) return fail(res, 400, parsed.error);
  const email = normalizeEmail(parsed.value.email);
  if (!email) return fail(res, 400, 'invalid_email', '邮箱格式不对。');
  const ip = clientIp(req);

  await DB.prepare('DELETE FROM otp_codes WHERE created_at < ?').bind(now - 24 * HOUR_MS).run();
  await DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now).run();

  const since = now - HOUR_MS;
  const byEmail = await DB.prepare(
    'SELECT MAX(created_at) AS last_at, COUNT(*) AS n FROM otp_codes WHERE email = ? AND created_at > ?'
  ).bind(email, since).first();
  const byIp = await DB.prepare(
    'SELECT COUNT(*) AS n FROM otp_codes WHERE ip = ? AND created_at > ?'
  ).bind(ip, since).first();
  const limit = rateLimit({
    now,
    lastEmailAt: byEmail && byEmail.last_at,
    emailCount: byEmail ? byEmail.n : 0,
    ipCount: byIp ? byIp.n : 0
  });
  if (!limit.ok) {
    return fail(res, 429, 'rate_limited', '请求太频繁，请稍后再试。', {
      reason: limit.code,
      retry_after: limit.retryAfterSec
    });
  }

  const code = generateOtp();
  const codeHash = await hashOtp(email, code, env.OTP_PEPPER);
  await DB.prepare('UPDATE otp_codes SET used = 1 WHERE email = ? AND used = 0').bind(email).run();
  const inserted = await DB.prepare(
    'INSERT INTO otp_codes (email, code_hash, expires_at, used, attempts, created_at, ip) VALUES (?, ?, ?, 0, 0, ?, ?)'
  ).bind(email, codeHash, now + OTP_TTL_MS, now, ip).run();
  const otpId = inserted.meta.last_row_id;

  try {
    await sendMail(
      email,
      '知识图谱登录验证码',
      '你的验证码是 ' + code + '，10 分钟内有效。\n如果不是你本人在操作，请直接忽略这封邮件。'
    );
  } catch (e) {
    await DB.prepare('DELETE FROM otp_codes WHERE id = ?').bind(otpId).run();
    if (e && e.code === 'mail_not_configured') {
      console.error('sendMail failed: SMTP 未配置');
      return fail(res, 503, 'mail_not_configured', '服务端还没配置发信邮箱，请在 .env 填写 SMTP_HOST、SMTP_USER、SMTP_PASS 后重启。');
    }
    console.error('sendMail failed: ' + (e && e.message));
    return fail(res, 502, 'mail_failed', '验证码邮件没发出去，请稍后再试。');
  }
  return json(res, 200, { ok: true, message: REQUEST_OK_MESSAGE });
}

async function verify(req, res, now) {
  const parsed = await readJson(req);
  if (parsed.error) return fail(res, 400, parsed.error);
  const body = parsed.value;
  const email = normalizeEmail(body.email);
  const code = typeof body.code === 'string' ? body.code.trim() : '';
  if (!email || !/^\d{6}$/.test(code)) return fail(res, 400, 'invalid_code', '验证码不对或已过期。');

  const row = await DB.prepare('SELECT * FROM otp_codes WHERE email = ? AND used = 0 ORDER BY id DESC LIMIT 1').bind(email).first();
  const state = otpUsable(row, now);
  if (state === 'locked') return fail(res, 429, 'too_many_attempts', '试错次数太多，请重新获取验证码。');
  if (state !== 'ok') return fail(res, 400, 'invalid_code', '验证码不对或已过期。');

  const bumped = await DB.prepare('UPDATE otp_codes SET attempts = attempts + 1 WHERE id = ? AND used = 0 AND attempts < 5').bind(row.id).run();
  if (bumped.meta.changes !== 1) return fail(res, 429, 'too_many_attempts', '试错次数太多，请重新获取验证码。');
  const expected = await hashOtp(email, code, env.OTP_PEPPER);
  if (!timingSafeEqual(expected, row.code_hash)) return fail(res, 400, 'invalid_code', '验证码不对或已过期。');
  const consumed = await DB.prepare('UPDATE otp_codes SET used = 1 WHERE id = ? AND used = 0').bind(row.id).run();
  if (consumed.meta.changes !== 1) return fail(res, 400, 'invalid_code', '验证码不对或已过期。');

  let user = await DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
  let isNew = false;
  if (!user) {
    const mail = body.mail_consent === true ? 1 : 0;
    const mkt = body.mkt_consent === true ? 1 : 0;
    const created = await DB.prepare(
      'INSERT OR IGNORE INTO users (email, created_at, mail_consent, mkt_consent, mail_consent_at, mkt_consent_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(email, now, mail, mkt, mail ? now : null, mkt ? now : null).run();
    isNew = created.meta.changes === 1;
    user = await DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
  }

  const token = generateToken();
  const expiresAt = now + SESSION_TTL_MS;
  await DB.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .bind(await hashToken(token), user.id, now, expiresAt).run();
  return json(res, 200, { token, expires_at: expiresAt, email, is_new: isNew });
}

async function syncGet(res, session) {
  const rows = await DB.prepare('SELECT dataset, payload, updated_at FROM sync_data WHERE user_id = ?').bind(session.userId).all();
  const datasets = {};
  (rows.results || []).forEach((r) => {
    datasets[r.dataset] = { payload: r.payload, updated_at: r.updated_at };
  });
  return json(res, 200, { datasets });
}

async function syncPut(req, res, session, dataset, now) {
  if (!isDataset(dataset)) return fail(res, 404, 'unknown_dataset');
  const parsed = await readJson(req);
  if (parsed.error) return fail(res, parsed.error === 'payload_too_large' ? 413 : 400, parsed.error);
  const payloadError = validatePayload(parsed.value.payload);
  if (payloadError) return fail(res, payloadError === 'payload_too_large' ? 413 : 400, payloadError);
  const base = parseBase(parsed.value.base_updated_at);
  if (!base.ok) return fail(res, 400, 'bad_base');

  let changes;
  let updatedAt;
  if (base.base === null) {
    updatedAt = now;
    const r = await DB.prepare(
      'INSERT INTO sync_data (user_id, dataset, payload, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (user_id, dataset) DO NOTHING'
    ).bind(session.userId, dataset, parsed.value.payload, updatedAt).run();
    changes = r.meta.changes;
  } else {
    updatedAt = Math.max(now, base.base + 1);
    const r = await DB.prepare(
      'UPDATE sync_data SET payload = ?, updated_at = ? WHERE user_id = ? AND dataset = ? AND updated_at = ?'
    ).bind(parsed.value.payload, updatedAt, session.userId, dataset, base.base).run();
    changes = r.meta.changes;
  }
  if (changes === 1) return json(res, 200, { ok: true, updated_at: updatedAt });

  const current = await DB.prepare('SELECT payload, updated_at FROM sync_data WHERE user_id = ? AND dataset = ?')
    .bind(session.userId, dataset).first();
  return json(res, 409, {
    error: 'conflict',
    message: '云端有更新，请合并后重新提交。',
    payload: current ? current.payload : null,
    updated_at: current ? current.updated_at : null
  });
}

/* ---------------- 请求分发 ---------------- */

function originOk(origin, host) {
  try {
    const u = new URL(origin);
    if (host && u.host === host) return true;
  } catch (e) { /* ignore */ }
  return originAllowed(origin, env.ALLOWED_ORIGINS);
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers['origin'];
  const cors = { Vary: 'Origin' };
  if (origin) {
    if (!originOk(origin, req.headers['host'])) {
      return fail(res, 403, 'origin_not_allowed', '当前站点地址不在允许列表中（ALLOWED_ORIGINS）。');
    }
    cors['Access-Control-Allow-Origin'] = origin;
    cors['Access-Control-Allow-Headers'] = 'Authorization, Content-Type';
    cors['Access-Control-Allow-Methods'] = 'GET, POST, PUT, OPTIONS';
    cors['Access-Control-Max-Age'] = '86400';
    cors['Access-Control-Expose-Headers'] = 'X-Session-Expires';
  }
  Object.keys(cors).forEach((k) => res.setHeader(k, cors[k]));

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  const method = req.method;
  const now = Date.now();

  try {
    if (pathname === '/healthz' && method === 'GET') return json(res, 200, { ok: true });
    if (pathname === '/auth/request-code' && method === 'POST') return await requestCode(req, res, now);
    if (pathname === '/auth/verify' && method === 'POST') return await verify(req, res, now);

    const isAuthRoute = pathname === '/auth/logout' || pathname === '/auth/me' ||
      pathname === '/sync' || pathname.indexOf('/sync/') === 0;
    if (!isAuthRoute) return fail(res, 404, 'not_found');

    const session = await authenticate(req, now);
    if (!session) return fail(res, 401, 'unauthorized', '请先登录。');
    res.setHeader('X-Session-Expires', String(session.expiresAt));

    if (pathname === '/auth/me' && method === 'GET') {
      return json(res, 200, {
        email: session.email,
        expires_at: session.expiresAt,
        mail_consent: !!session.mailConsent,
        mkt_consent: !!session.mktConsent
      });
    }
    if (pathname === '/auth/logout' && method === 'POST') {
      await DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(session.tokenHash).run();
      return json(res, 200, { ok: true });
    }
    if (pathname === '/sync' && method === 'GET') return await syncGet(res, session);
    if (pathname.indexOf('/sync/') === 0 && method === 'PUT') {
      return await syncPut(req, res, session, pathname.slice(6), now);
    }
    return fail(res, 405, 'method_not_allowed');
  } catch (e) {
    console.error('unhandled: ' + (e && e.stack || e));
    return fail(res, 500, 'server_error', '服务暂时不可用。');
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('cn-math api listening on :' + PORT + ' (db: ' + DB_PATH + ')');
  if (!process.env.SMTP_HOST && process.env.MAIL_DEBUG !== '1') {
    console.warn('SMTP_HOST 未配置：登录验证码暂不可用，请在 .env 配置 SMTP_* 后重启容器');
  }
});

/* 优雅退出 */
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    server.close(() => {
      try { db.close(); } catch (e) { /* ignore */ }
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
