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
ENV NODE_ENV=production \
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

# 持久化目录：/app/data 下同时包含 database.sqlite、uploads/、media-archive/
RUN mkdir -p /app/data/uploads /app/data/media-archive
VOLUME ["/app/data"]
EXPOSE 3000

HEALTHCHECK --interval=10s --timeout=5s --start-period=10s --retries=6 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT:-3000}/api/health" || exit 1

CMD ["node", "server/src/app.js"]
