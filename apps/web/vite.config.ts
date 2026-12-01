import { fileURLToPath, URL } from 'node:url'
import vue from '@vitejs/plugin-vue'
import UnoCSS from 'unocss/vite'
import { defineConfig } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'
import edgeone from '../../edgeone.json'

export default defineConfig({
  plugins: [
    {
      name: 'edgeone-direct-upload',
      generateBundle() {
        const { rewrites, headers } = edgeone
        this.emitFile({
          type: 'asset',
          fileName: 'edgeone.json',
          source: `${JSON.stringify({ rewrites, headers }, null, 2)}\n`,
        })
      },
    },
    vue(),
    UnoCSS(),
    VitePWA({
      registerType: 'autoUpdate',
      injectRegister: 'script-defer',
      includeAssets: ['favicon.svg', 'theme-init.js'],
      manifest: {
        name: '云乐坊待办',
        short_name: '云乐坊待办',
        description: '简洁、离线优先的跨端待办工作台',
        theme_color: '#2563eb',
        background_color: '#f8fafc',
        display: 'standalone',
        start_url: '/',
        lang: 'zh-CN',
        icons: [
          {
            src: '/favicon.svg',
            sizes: 'any',
            type: 'image/svg+xml',
            purpose: 'any maskable',
          },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,ico,woff2}'],
        navigateFallback: '/index.html',
        navigateFallbackDenylist: [/^\/api\//],
      },
    }),
  ],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
})
