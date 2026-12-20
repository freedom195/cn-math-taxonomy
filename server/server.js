/* NAS 自建账号与云同步后端（账号 + 密码登录，数据全部存在 NAS 的 SQLite）。
 * 接口与前端 assets/account.js、assets/sync.js 配合：
 *   POST /auth/login  POST /auth/logout  GET /auth/me
 *   GET  /sync        PUT  /sync/:dataset
 *   GET  /healthz
 * 账号密码来自环境变量 AUTH_USER / AUTH_PASSWORD（默认 admin / 空密码）。 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  HOUR_MS, SESSION_TTL_MS, SESSION_RENEW_BELOW_MS,
  isDataset, timingSafeEqual,
  generateToken, hashToken, parseBearer, originAllowed, validatePayload, parseBase
} from './lib.js';

const PORT = Number(process.env.PORT || 8787);
const DB_PATH = process.env.DB_PATH || '/data/cnmath.db';
const MAX_BODY_CHARS = 1200000;

const AUTH_USER = (process.env.AUTH_USER || 'admin').trim().toLowerCase() || 'admin';
const AUTH_PASSWORD = process.env.AUTH_PASSWORD || '';
const LOGIN_MAX_FAILS = 10;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;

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
  ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS || ''
};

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

/* 简单的登录失败限流（内存计数，进程重启清零）。 */
const loginFails = new Map();
function loginBlocked(ip, now) {
  const rec = loginFails.get(ip);
  if (!rec) return 0;
  if (now - rec.firstAt > LOGIN_WINDOW_MS) { loginFails.delete(ip); return 0; }
  if (rec.count < LOGIN_MAX_FAILS) return 0;
  return Math.ceil((rec.firstAt + LOGIN_WINDOW_MS - now) / 1000);
}
function recordLoginFail(ip, now) {
  const rec = loginFails.get(ip);
  if (rec && now - rec.firstAt <= LOGIN_WINDOW_MS) rec.count += 1;
  else loginFails.set(ip, { count: 1, firstAt: now });
  if (loginFails.size > 5000) loginFails.clear();
}

/* ---------------- 业务逻辑 ---------------- */

async function authenticate(req, now) {
  const token = parseBearer(req.headers['authorization']);
  if (!token) return null;
  const tokenHash = await hashToken(token);
  const row = await DB.prepare(
    'SELECT s.token_hash, s.expires_at, u.id AS user_id, u.email AS username, u.mail_consent, u.mkt_consent ' +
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
    username: row.username,
    expiresAt,
    mailConsent: row.mail_consent,
    mktConsent: row.mkt_consent
  };
}

async function login(req, res, now) {
  const parsed = await readJson(req);
  if (parsed.error) return fail(res, 400, parsed.error);
  const body = parsed.value;
  const username = typeof body.username === 'string' ? body.username.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (!username) return fail(res, 400, 'invalid_username', '请填写账号。');

  const ip = clientIp(req);
  const waitSec = loginBlocked(ip, now);
  if (waitSec > 0) {
    return fail(res, 429, 'too_many_attempts', '账号或密码试错次数太多，请 ' + Math.ceil(waitSec / 60) + ' 分钟后再试。', {
      retry_after: waitSec
    });
  }

  const userOk = username.toLowerCase() === AUTH_USER;
  const passOk = timingSafeEqual(password, AUTH_PASSWORD);
  if (!userOk || !passOk) {
    recordLoginFail(ip, now);
    return fail(res, 401, 'invalid_credentials', '账号或密码不对。');
  }
  loginFails.delete(ip);

  /* users.email 列在 NAS 版里用来存账号名，同步数据按 user_id 归属。 */
  await DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now).run();
  let user = await DB.prepare('SELECT id FROM users WHERE email = ?').bind(username).first();
  let isNew = false;
  if (!user) {
    const created = await DB.prepare(
      'INSERT OR IGNORE INTO users (email, created_at, mail_consent, mkt_consent) VALUES (?, ?, 0, 0)'
    ).bind(username, now).run();
    isNew = created.meta.changes === 1;
    user = await DB.prepare('SELECT id FROM users WHERE email = ?').bind(username).first();
  }

  const token = generateToken();
  const expiresAt = now + SESSION_TTL_MS;
  await DB.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .bind(await hashToken(token), user.id, now, expiresAt).run();
  return json(res, 200, { token, expires_at: expiresAt, username, email: username, is_new: isNew });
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
    if (pathname === '/auth/login' && method === 'POST') return await login(req, res, now);

    const isAuthRoute = pathname === '/auth/logout' || pathname === '/auth/me' ||
      pathname === '/sync' || pathname.indexOf('/sync/') === 0;
    if (!isAuthRoute) return fail(res, 404, 'not_found');

    const session = await authenticate(req, now);
    if (!session) return fail(res, 401, 'unauthorized', '请先登录。');
    res.setHeader('X-Session-Expires', String(session.expiresAt));

    if (pathname === '/auth/me' && method === 'GET') {
      return json(res, 200, {
        username: session.username,
        email: session.username,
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
  console.log('登录账号：' + AUTH_USER + (AUTH_PASSWORD ? '（已设置密码）' : '（密码为空）'));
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
