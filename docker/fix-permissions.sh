#!/bin/sh
# 启动时修正静态目录权限，并让 nginx worker 以 root 运行。
# 某些 NAS 的挂载卷 / ACL / 解压方式会让文件对 nginx 用户（uid 101）不可读，
# 表现为 open() "/usr/share/nginx/html/index.html" failed (13: Permission denied) -> 403。
set -u

chmod -R a+rX /usr/share/nginx/html 2>/dev/null || true

if [ -f /etc/nginx/nginx.conf ]; then
  sed -i 's/^[[:space:]]*user[[:space:]].*;/user  root;/' /etc/nginx/nginx.conf 2>/dev/null || true
fi
