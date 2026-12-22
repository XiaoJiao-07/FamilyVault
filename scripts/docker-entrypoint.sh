#!/bin/sh
# FamilyVault 容器入口（第二十八阶段）
# 启动前只做只读权限检查；不满足时明确失败，绝不降级 root 或自动递归 chown。
set -eu

if [ "${FAMILYVAULT_SKIP_DATA_PERMISSION_CHECK:-}" != "1" ]; then
  node /app/scripts/docker-permission-check.mjs
fi

exec "$@"
