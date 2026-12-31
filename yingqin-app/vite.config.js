import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
export default defineConfig({
  plugins: [vue()],
  base: './',
  // W14 独立整合体验端口 5280，避免干扰 3290 旧版服务与 5275 Muse 体验版本
  server: {
    host: true,
    port: 5280,
    strictPort: true,
    proxy: {
      '/api': {
        target: process.env.VITE_W14_API_TARGET || 'http://127.0.0.1:5281',
        changeOrigin: true
      }
    }
  },
  preview: { host: true, port: 5280, strictPort: true }
})
