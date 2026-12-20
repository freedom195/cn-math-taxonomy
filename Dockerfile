# syntax=docker/dockerfile:1

# 1) 生成知识点静态页 kp/（纯 Node 零依赖脚本，结果与数据一一对应）
FROM node:22-alpine AS kp
WORKDIR /src
COPY scripts/gen-kp-pages.mjs scripts/gen-kp-pages.mjs
COPY docker/prepare-kp.mjs docker/prepare-kp.mjs
COPY data/topics.json data/dependencies.json data/questions.json data/
RUN node scripts/gen-kp-pages.mjs --out /out \
 && node docker/prepare-kp.mjs /out/kp

# 2) 纯静态站点 + Nginx
FROM nginx:1.27-alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY docker/fix-permissions.sh /docker-entrypoint.d/40-fix-permissions.sh
RUN chmod +x /docker-entrypoint.d/40-fix-permissions.sh
WORKDIR /usr/share/nginx/html

COPY index.html sw.js manifest.webmanifest ./
COPY assets ./assets
COPY explore ./explore
COPY diagnose ./diagnose
COPY children ./children
COPY goods ./goods
COPY wrongbook ./wrongbook
COPY finals ./finals
COPY english ./english

COPY data/topics.json data/dependencies.json data/cn-curriculum-standards.json data/id-aliases.json data/questions.json ./data/
COPY data/ai-literacy-cross-links.json data/coding-cross-links.json ./data/
COPY data/questions ./data/questions
COPY data/english ./data/english
COPY data/mappings ./data/mappings

COPY --from=kp /out/kp ./kp

EXPOSE 80

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1/healthz >/dev/null 2>&1 || exit 1
