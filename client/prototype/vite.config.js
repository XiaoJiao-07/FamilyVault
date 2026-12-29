import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { fileURLToPath, URL } from 'node:url'

// Kinvelin 原型独立开发入口：
// - 与生产客户端（client/index.html）完全分离，不进入正式路由 / 导航 / 生产构建；
// - /api 代理到本地原型专用后端，默认 http://127.0.0.1:3100（可用 R50_API_TARGET 覆盖）；
// - 仅用于本地受控开发环境预览，不部署公网或生产。
const apiTarget = process.env.R50_API_TARGET || 'http://127.0.0.1:3100'

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [vue()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('../src', import.meta.url)),
      '@proto': fileURLToPath(new URL('.', import.meta.url))
    }
  },
  server: {
    host: '0.0.0.0',
    port: 5273,
    strictPort: true,
    proxy: {
      '/api': {
        target: apiTarget,
        changeOrigin: true
      }
    }
  },
  preview: {
    host: '0.0.0.0',
    port: 5273,
    strictPort: true,
    proxy: {
      '/api': {
        target: apiTarget,
        changeOrigin: true
      }
    }
  },
  build: {
    outDir: fileURLToPath(new URL('../dist-prototype', import.meta.url)),
    emptyOutDir: true
  }
})
