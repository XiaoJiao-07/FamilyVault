#!/bin/sh
# FamilyVault 容器入口（第二十八/二十九/三十二阶段）
# 启动前只做只读权限检查；不满足时明确失败，绝不降级 root 或自动递归 chown。
# 第二十九阶段：FAMILYVAULT_SKIP_DATA_PERMISSION_CHECK 仅允许受控迁移辅助场景
# （同时设置 FAMILYVAULT_MIGRATION_HELPER=1 且命令不是服务端启动命令），
# 不得成为普通服务容器绕过 UID/GID 与数据目录权限门禁的开关。
# 第三十二阶段：跳过开关仅对 `node` 命令生效，且任何参数包含 server/src/app 一律不跳过
# （阻断 `sh -c 'node server/src/app.js'`、`node -e "import('./server/src/app.js')"` 等包装绕过）；
# 服务进程另有应用层启动门禁（Dockerfile ENV FAMILYVAULT_ENFORCE_DATA_GATE=1）作为纵深防御。
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

SERVICE_CMD=0
if [ "$#" -ge 2 ] && [ "$1" = "node" ] && [ "$2" = "server/src/app.js" ]; then
  SERVICE_CMD=1
fi

HELPER_BYPASS=0
if [ "${FAMILYVAULT_MIGRATION_HELPER:-}" = "1" ] && [ "${FAMILYVAULT_SKIP_DATA_PERMISSION_CHECK:-}" = "1" ] && [ "$SERVICE_CMD" -eq 0 ] && [ "$#" -ge 2 ] && [ "$1" = "node" ]; then
  HELPER_BYPASS=1
  for arg in "$@"; do
    case "$arg" in
      *server/src/app*)
        HELPER_BYPASS=0
        ;;
    esac
  done
fi

if [ "$HELPER_BYPASS" -eq 0 ]; then
  node "$SCRIPT_DIR/docker-permission-check.mjs"
fi

exec "$@"
