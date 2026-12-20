# 用 Docker 部署到 NAS

这个仓库的 `main` 分支只有数据，网站前端源码在上游拆分前的标签 `pre-split-2026-11-25` 里。
`nas-docker` 分支已经做了合并：**最新数据（main）+ 完整前端（pre-split 标签）+ Dockerfile / Nginx / Compose**。

- 站点是纯静态页面（Nginx 托管），无数据库、无后端依赖。
- 镜像构建时会用 Node 自动生成 `kp/` 知识点静态页（4400+ 页），无需手动跑脚本。
- 学习进度、错题本、孩子档案默认存浏览器 `localStorage`；「邮箱登录 / 云同步 / 周报」依赖 Cloudflare Workers（`main` 里的 `api/` 未包含本分支），不影响其余功能。

## 文件说明

| 文件 | 作用 |
| --- | --- |
| `Dockerfile` | 两阶段构建：`node:22-alpine` 生成 `kp/`，`nginx:1.27-alpine` 托管静态站点 |
| `nginx.conf` | gzip、缓存策略、`/healthz` 健康检查、支持子路径反代 |
| `docker-compose.yml` | 一条命令构建并启动，端口默认 `8080` |
| `docker-compose.image.yml` | 直接拉取 GitHub Actions 构建好的 GHCR 镜像（可选） |
| `docker/prepare-kp.mjs` | 把生成的 `kp/` 页面改为相对路径，兼容反代子路径 |
| `.dockerignore` | 不把文档、测试、生成留档打进构建上下文 |

## 方式一：在 NAS 上直接构建（推荐）

1. 把 `nas-docker` 分支推到你的 fork（如果还没推）：

   ```bash
   git checkout nas-docker
   git push -u origin nas-docker
   ```

2. SSH 登录 NAS（或使用 NAS 自带的「项目 / Compose / 容器编排」界面），拉取仓库：

   ```bash
   mkdir -p /volume1/docker/cn-math-taxonomy   # 路径按 NAS 实际卷调整
   cd /volume1/docker/cn-math-taxonomy
   git clone -b nas-docker https://github.com/freedom195/cn-math-taxonomy.git .
   ```

3. 构建并启动：

   ```bash
   docker compose up -d --build
   ```

   端口冲突时在 `.env` 写 `CN_MATH_PORT=18080`，或直接改 `docker-compose.yml` 的端口。

4. 浏览器访问 `http://<NAS-IP>:8080/`，健康检查地址 `http://<NAS-IP>:8080/healthz`。

> 群晖 / 威联通没有 SSH 习惯的话：在「项目 / 应用程序」里新建 Compose 项目，来源选择 Git 仓库、分支填 `nas-docker`，或上传本分支压缩包后选择 `docker-compose.yml` 即可。

## 方式二：GitHub Actions 构建镜像，NAS 直接拉取

推送 `nas-docker` 分支后，`.github/workflows/docker-image.yml` 会自动构建并推送到：

```
ghcr.io/freedom195/cn-math-taxonomy:latest
```

1. 等 Actions 变绿（仓库 Actions 页面可见）。
2. 在 GitHub → 个人头像 → Packages → `cn-math-taxonomy` → Package settings，把可见性改为 Public（或登录后 `docker login ghcr.io`）。
3. NAS 上执行：

   ```bash
   docker compose -f docker-compose.image.yml pull
   docker compose -f docker-compose.image.yml up -d
   ```

## 方式三：本机构建后导出镜像文件

本地有 Docker 时：

```bash
docker build -t cn-math-taxonomy:local .
docker save cn-math-taxonomy:local | gzip > cn-math-taxonomy.tar.gz
```

把 `cn-math-taxonomy.tar.gz` 和 `docker-compose.yml` 传到 NAS：

```bash
gunzip -c cn-math-taxonomy.tar.gz | docker load
docker compose up -d --no-build
```

## 更新

- 方式一：`git pull && docker compose up -d --build`
- 方式二 / 三：重新拉取 / 导入新镜像后 `docker compose up -d`

## 反向代理与 HTTPS

- 站点全部使用相对路径，可以挂在子路径下（如 `https://nas.example.com/math/`）。
- PWA / Service Worker 只在 HTTPS（或 localhost）下生效；通过 NAS 的 HTTPS 反代访问会自动启用。
- 反代时建议把 `/math/sw.js` 设为不缓存；`nginx.conf` 已在容器内处理好，外层反代如果不改缓存策略一般也没问题。

## 注意

- 国内网络从 Docker Hub 拉 `node:22-alpine`、`nginx:1.27-alpine` 失败时，给 NAS 的 Docker 配置镜像加速，或换用方式二（GHCR）/ 方式三。
- 数据许可为 CC BY-NC 4.0，非商业自用没问题，商业使用需另行授权。
