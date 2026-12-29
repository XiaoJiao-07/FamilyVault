# ---------- 构建阶段：安装全部依赖并构建前端 ----------
FROM node:24-alpine AS build
WORKDIR /app

COPY package*.json ./
COPY client/package*.json client/
COPY server/package*.json server/
# 构建阶段只需前端产物，禁止 Playwright 等安装脚本下载浏览器
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN npm ci --no-audit --no-fund

COPY client/ client/
RUN npm run build --workspace=client

# ---------- 运行阶段：只保留生产依赖 + 构建产物 ----------
FROM node:24-alpine
WORKDIR /app
# 显式固定数据路径：SQLite、上传文件、媒体归档都在 /app/data 命名卷内
# 第三十二阶段：应用层启动门禁（即使入口脚本被 --entrypoint 绕过也拒绝以 root/错误身份/错误数据权限运行服务）
ENV NODE_ENV=production \
    FAMILYVAULT_ENFORCE_DATA_GATE=1 \
    DATABASE_PATH=/app/data/database.sqlite \
    UPLOAD_DIR=/app/data/uploads \
    MEDIA_BACKUP_DIR=/app/data/media-archive

COPY package*.json ./
COPY client/package*.json client/
COPY server/package*.json server/
# 只安装 server workspace 的生产依赖：不携带 client 的 Vue/Vant/Capacitor CLI/Vite 等依赖与工具链
# 服务端依赖均无安装脚本（package-lock 中 hasInstallScript 仅客户端/开发依赖），故 --ignore-scripts 安全
RUN npm ci --omit=dev --workspace=server --include-workspace-root=false --ignore-scripts --no-audit --no-fund

COPY server/ server/
COPY --from=build /app/client/dist client/dist

# 第二十八阶段：专用非 root 运行账户（固定 UID/GID，便于既有卷权限迁移与审计）
RUN addgroup -g 10001 familyvault \
 && adduser -u 10001 -G familyvault -s /bin/sh -D familyvault

# 持久化目录：/app/data 下同时包含 database.sqlite、uploads/、media-archive/。
# 第四十六阶段：运行时还会由应用（UID 10001）在 /app/data 下创建 .familyvault-instance.lock/（0700）
# 与 owner.json（0600）作为单实例进程互斥锁；不接受多容器/共享卷并发写者。
# 此处仅在镜像构建阶段设置空目录属主；新建卷会继承该属主。已有卷启动时不会被 chown，
# 而是由只读权限门禁检查；旧 root-owned 卷必须按 RUNBOOK 显式迁移。
RUN mkdir -p /app/data/uploads /app/data/media-archive \
 && chown -R familyvault:familyvault /app/data \
 && chmod 0750 /app/data /app/data/uploads /app/data/media-archive

# 容器入口与权限工具：启动前检查、旧卷显式迁移（不随服务启动执行 chown）
COPY scripts/docker-entrypoint.sh scripts/docker-permission-check.mjs scripts/docker-volume-migrate.mjs ./scripts/
RUN chmod 0755 ./scripts/docker-entrypoint.sh

VOLUME ["/app/data"]
EXPOSE 3000
# 容器默认停止信号为 SIGTERM；应用主进程注册 SIGTERM/SIGINT 处理器，按
# 停止接收请求 → 落盘 → db.close() → 释放单实例锁 的顺序优雅退出，退出码非 0 表示锁释放失败。

HEALTHCHECK --interval=10s --timeout=5s --start-period=10s --retries=6 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT:-3000}/api/health" || exit 1

USER familyvault
ENTRYPOINT ["./scripts/docker-entrypoint.sh"]
CMD ["node", "server/src/app.js"]
