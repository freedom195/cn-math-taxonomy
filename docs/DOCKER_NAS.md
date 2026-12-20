# 用 Docker 部署到 NAS

这个仓库的 `main` 分支只有数据，网站前端源码在上游拆分前的标签 `pre-split-2026-11-25` 里。
`nas-docker` 分支做了合并：**最新数据（main）+ 完整前端（pre-split 标签）+ Dockerfile / Nginx / Compose + NAS 自建登录后端**。

## 组成

| 服务 / 文件 | 说明 |
| --- | --- |
| `cn-math`（`Dockerfile` + `nginx.conf`） | Nginx 托管纯静态站点；构建时用 `node:22-alpine` 自动生成 4400+ 个 `kp/` 知识点页；把 `/auth/*`、`/sync*` 反代给后端 |
| `cn-math-api`（`server/`） | Node 22 + SQLite 自建账号与云同步后端（账号 + 密码登录） |
| `docker-compose.yml` | 在 NAS 上本地构建两个镜像并启动 |
| `docker-compose.image.yml` | 直接拉取 GitHub Actions 推送到 GHCR 的两个镜像 |
| `.env.example` | 端口、登录账号模板，复制为 `.env` 使用 |
| `docker/prepare-kp.mjs` | 把生成的 `kp/` 页面改为相对路径，兼容反代子路径 |
| `cnmath-data` 卷 | SQLite 数据库（账号、会话、6 份同步数据），重建容器不丢 |

登录后端接口：`POST /auth/login`、`GET /auth/me`、`POST /auth/logout`、`GET /sync`、`PUT /sync/:dataset`。
账号和密码来自 `.env` 的 `AUTH_USER` / `AUTH_PASSWORD`（默认 `admin` / 空密码），不需要邮箱或 SMTP，数据全部存在 NAS 上的 SQLite。

## 一、准备 `.env`

在 NAS 部署目录（如 `/vol3/1000/docker/cn-math-taxonomy`）编辑 `.env`：

```bash
vi .env
```

内容示例：

```ini
CN_MATH_PORT=18080

# 默认账号 admin，密码留空即可登录；想加密码就写在等号后面
AUTH_USER=admin
AUTH_PASSWORD=
```

- 默认登录：账号 `admin`，密码留空，直接点「登录」。
- 想改账号或加密码：改 `AUTH_USER` / `AUTH_PASSWORD` 后重建 api 容器即可生效。
- `.env` 已在 `.gitignore` 中，不会被提交。
- 之前的 `SMTP_*` 配置已经用不到，可以删掉。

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
docker logs --tail 10 cn-math-taxonomy-api   # 应显示 登录账号：admin（密码为空）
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

1. 打开 `http://<NAS-IP>:18080/`，点页头「登录」。
2. 输入账号（默认 `admin`）和密码（默认留空），点「登录」。
3. 登录后孩子档案、诊断记录、错题本、期末计划等会自动同步到 NAS 上的 SQLite；换设备用同一账号登录即可取回。
4. 不登录也能完整使用本地功能，数据存在浏览器 `localStorage`。

首次启动后浏览器如果仍显示旧页面或旧登录框，按一次 `Ctrl+F5` 强制刷新（`sw.js` 和 `account.js?v=3` 已做版本更新）。

## 五、备份数据

SQLite 在命名卷 `cnmath-data` 的 `/data/cnmath.db`：

```bash
docker run --rm -v cn-math-taxonomy_cnmath-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/cnmath-data-$(date +%F).tar.gz -C /data .
```

## 常见问题

- **登录提示「账号或密码不对」**：检查 `.env` 的 `AUTH_USER` / `AUTH_PASSWORD` 是否与输入一致；改完 `.env` 后要 `docker compose -f docker-compose.image.yml up -d --force-recreate` 才生效。`AUTH_PASSWORD` 留空时，密码框也必须留空。
- **登录提示「试错次数太多」**：同一 IP 连续输错 10 次会锁 10 分钟，稍后再试或重建 api 容器即可解锁。
- **提示 `origin_not_allowed`**：本部署默认只允许同源请求，正常用浏览器访问 `http://<NAS-IP>:<端口>` 不会出现；如需额外域名，在 `.env` 配 `ALLOWED_ORIGINS`。
- **PWA / 离线需要 HTTPS**：Service Worker 只在 HTTPS 或 localhost 下生效，通过 NAS 的 HTTPS 反向代理访问会自动启用。
- **许可**：数据为 CC BY-NC 4.0，非商业自用没问题，商业使用需另行授权。
