# 用 Docker 部署到 NAS

这个仓库的 `main` 分支只有数据，网站前端源码在上游拆分前的标签 `pre-split-2026-11-25` 里。
`nas-docker` 分支做了合并：**最新数据（main）+ 完整前端（pre-split 标签）+ Dockerfile / Nginx / Compose + NAS 自建登录后端**。

## 组成

| 服务 / 文件 | 说明 |
| --- | --- |
| `cn-math`（`Dockerfile` + `nginx.conf`） | Nginx 托管纯静态站点；构建时用 `node:22-alpine` 自动生成 4400+ 个 `kp/` 知识点页；把 `/auth/*`、`/sync*` 反代给后端 |
| `cn-math-api`（`server/`） | Node 22 + SQLite + SMTP 自建账号与云同步后端，接口兼容原 Cloudflare Worker |
| `docker-compose.yml` | 在 NAS 上本地构建两个镜像并启动 |
| `docker-compose.image.yml` | 直接拉取 GitHub Actions 推送到 GHCR 的两个镜像 |
| `.env.example` | 端口、SMTP 发信配置模板，复制为 `.env` 使用 |
| `docker/prepare-kp.mjs` | 把生成的 `kp/` 页面改为相对路径，兼容反代子路径 |
| `cnmath-data` 卷 | SQLite 数据库（账号、会话、6 份同步数据），重建容器不丢 |

登录后端接口：`POST /auth/request-code`、`POST /auth/verify`、`GET /auth/me`、`POST /auth/logout`、`GET /sync`、`PUT /sync/:dataset`。
验证码通过你自己配置的 SMTP 邮箱发送（QQ / 163 / Gmail 等均可），不再依赖 Cloudflare。
说明：原站「每周学习周报」定时任务未移植，邮箱里不会收到周报；登录和云同步不受影响。

## 一、准备 `.env`

在 NAS 部署目录（如 `/vol3/1000/docker/cn-math-taxonomy`）创建 `.env`：

```bash
cp .env.example .env
vi .env
```

至少填写：

```ini
CN_MATH_PORT=18080

SMTP_HOST=smtp.qq.com
SMTP_PORT=465
SMTP_SECURE=true
SMTP_USER=你的邮箱@qq.com
SMTP_PASS=邮箱的SMTP授权码
MAIL_FROM=知识图谱 <你的邮箱@qq.com>
```

- **QQ 邮箱**：网页版 设置 → 账户 → 开启「POP3/IMAP/SMTP 服务」→ 生成授权码，填到 `SMTP_PASS`
- **163 邮箱**：`smtp.163.com` / 465 / `SMTP_SECURE=true`，同样用授权码
- **Gmail**：`smtp.gmail.com` / 587 / `SMTP_SECURE=false`，用应用专用密码

`.env` 已在 `.gitignore` 中，不会被提交。

## 二、部署 / 更新（NAS 已拉过镜像）

```bash
cd /vol3/1000/docker/cn-math-taxonomy
docker compose -f docker-compose.image.yml pull
docker compose -f docker-compose.image.yml up -d --force-recreate
```

> 之前用 `docker run` 单容器启动过的话，先 `docker rm -f cn-math-taxonomy`，或直接改用上面的 compose（容器名相同会自动替换）。
> 镜像：`ghcr.io/freedom195/cn-math-taxonomy:latest`（站点）和 `ghcr.io/freedom195/cn-math-taxonomy-api:latest`（后端），均支持 `linux/amd64` 与 `linux/arm64`。

部署后检查：

```bash
docker ps --filter name=cn-math          # 两个容器都应为 Up (healthy)
docker logs --tail 30 cn-math-taxonomy-api
curl -I http://127.0.0.1:18080/healthz
curl -s http://127.0.0.1:18080/auth/me   # 应返回 401 JSON，说明已代理到后端
```

## 三、在 NAS 上本地构建（不依赖 GHCR）

```bash
git clone -b nas-docker https://github.com/freedom195/cn-math-taxonomy.git
cd cn-math-taxonomy
cp .env.example .env && vi .env
docker compose up -d --build
```

## 四、使用登录

1. 打开 `http://<NAS-IP>:18080/`，点页头「登录」，输入邮箱。
2. 收到 6 位验证码邮件后填入，即完成注册 / 登录。
3. 登录后孩子档案、诊断记录、错题本、期末计划等会自动同步到 NAS 上的 SQLite；换设备登录同一邮箱即可取回。
4. 不登录也能完整使用本地功能，数据存在浏览器 `localStorage`。

首次启动后浏览器如果仍显示旧页面或旧登录行为，按一次 `Ctrl+F5` 强制刷新（`sw.js` 和 `account.js?v=2` 已做版本更新）。

## 五、备份数据

SQLite 在命名卷 `cnmath-data` 的 `/data/cnmath.db`：

```bash
docker run --rm -v cn-math-taxonomy_cnmath-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/cnmath-data-$(date +%F).tar.gz -C /data .
```

## 常见问题

- **登录提示「服务端还没配置发信邮箱」**：`.env` 的 `SMTP_HOST / SMTP_USER / SMTP_PASS` 没填或没重启：改好后 `docker compose -f docker-compose.image.yml up -d`。
- **登录提示「验证码邮件没发出去」**：`docker logs cn-math-taxonomy-api` 看报错；多数是授权码错误、`SMTP_SECURE`/端口不匹配（465 用 true，587 用 false），或邮箱未开启 SMTP 服务。
- **提示 `origin_not_allowed`**：本部署默认只允许同源请求，正常用浏览器访问 `http://<NAS-IP>:<端口>` 不会出现；如需额外域名，在 `.env` 配 `ALLOWED_ORIGINS`。
- **PWA / 离线需要 HTTPS**：Service Worker 只在 HTTPS 或 localhost 下生效，通过 NAS 的 HTTPS 反向代理访问会自动启用。
- **限流**：同一邮箱 60 秒冷却、每小时 5 次；同一 IP 每小时 20 次。
- **许可**：数据为 CC BY-NC 4.0，非商业自用没问题，商业使用需另行授权。
