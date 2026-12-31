import { fileURLToPath, URL } from 'node:url'
import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vitest/config'
import { collectWebBuildInfo } from './web-version'

const webDir = fileURLToPath(new URL('.', import.meta.url))
const webBuildInfo = collectWebBuildInfo(webDir)

export default defineConfig({
  define: {
    __TODO_WEB_VERSION__: JSON.stringify(webBuildInfo.version),
    __TODO_WEB_COMMIT_SHA__: JSON.stringify(webBuildInfo.commitSha),
  },
  plugins: [
    vue({
      template: {
        transformAssetUrls: { includeAbsolute: false },
      },
    }),
  ],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  test: {
    environment: 'happy-dom',
    include: ['src/**/*.spec.ts'],
  },
})
