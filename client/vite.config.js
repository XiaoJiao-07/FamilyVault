import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import Components from 'unplugin-vue-components/vite'
import { VantResolver } from '@vant/auto-import-resolver'
import { VitePWA } from 'vite-plugin-pwa'
import { fileURLToPath, URL } from 'node:url'

// https://vitejs.dev/config/
export default defineConfig({
  // 兼容性下限：Android 8.0（API 26）模拟器/设备系统 WebView 为 Chromium 69（Capacitor 9 minSdk 26）。
  // Vite 8 默认 target（baseline-widely-available / Chrome 107+）会保留类字段、可选链、空值合并等语法，
  // 在 Chrome 69 WebView 中直接 SyntaxError（Unexpected token =）导致白屏，故显式降到 chrome69 转译。
  build: {
    target: ['chrome69']
  },
  plugins: [
    vue(),
    Components({
      resolvers: [VantResolver()],
    }),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['favicon.ico', 'apple-touch-icon.png', 'icons/*.png'],
      // manifest 改由 public/manifest.webmanifest 静态文件手动提供，
      // 以便给 start_url / icons 路径统一带上 sharecode（否则托管网关会 403 拦截，导致 PWA 安装失败）
      manifest: false,
      workbox: {
        // Chromium 69（Android 8.0 WebView）缺少 Promise.allSettled，Workbox 运行时依赖：在 SW 顶层先补齐
        importScripts: ['sw-polyfill.js'],
        globPatterns: ['**/*.{js,css,html,ico,png,svg,woff,woff2}'],
        runtimeCaching: [
          {
            urlPattern: /^https:\/\/fonts\.googleapis\.com\/.*/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'google-fonts-cache',
              expiration: {
                maxEntries: 10,
                maxAgeSeconds: 60 * 60 * 24 * 365
              }
            }
          }
        ]
      }
    }),
  ],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url))
    }
  },
  server: {
    host: '0.0.0.0',
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:3000',
        changeOrigin: true,
      }
    }
  },
  preview: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:3000',
        changeOrigin: true,
      }
    }
  }
})