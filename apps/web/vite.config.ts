import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'
import vue from '@vitejs/plugin-vue'
import UnoCSS from 'unocss/vite'
import { defineConfig, loadEnv } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'
import edgeone from '../../edgeone.json'
import { collectWebBuildInfo } from './web-version'

const DEFAULT_AUTH_ORIGIN = 'https://auth.yunle.fun'
const DEFAULT_API_ORIGIN = 'https://todo-api.yunle.fun'

function parseOrigin(raw?: string): string | null {
  const trimmed = raw?.trim()
  if (!trimmed)
    return null
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'http:' && url.protocol !== 'https:')
      return null
    return url.origin
  }
  catch {
    return null
  }
}

function buildEdgeOneHeaders(authOrigin: string, apiOrigin: string, attachmentOrigin: string | null = null) {
  const headers = structuredClone(edgeone.headers)
  if (authOrigin === DEFAULT_AUTH_ORIGIN && apiOrigin === DEFAULT_API_ORIGIN && !attachmentOrigin)
    return headers

  for (const rule of headers) {
    if (rule.source !== '/*')
      continue
    const cspHeader = rule.headers.find(h => h.key === 'Content-Security-Policy')
    if (!cspHeader)
      continue
    const directives = cspHeader.value.split(';').map(part => part.trim())
    cspHeader.value = directives.map((directive) => {
      if (!directive.startsWith('connect-src '))
        return directive
      const tokens = directive.slice('connect-src '.length).split(/\s+/).filter(Boolean)
      const official = authOrigin === DEFAULT_AUTH_ORIGIN && apiOrigin === DEFAULT_API_ORIGIN
      const filtered = tokens.filter(token => token !== DEFAULT_AUTH_ORIGIN && token !== DEFAULT_API_ORIGIN
        && (official || token !== 'https://api.yunle.fun'))
      if (!filtered.includes(authOrigin))
        filtered.splice(1, 0, authOrigin)
      if (!filtered.includes(apiOrigin))
        filtered.splice(2, 0, apiOrigin)
      if (attachmentOrigin && !filtered.includes(attachmentOrigin))
        filtered.splice(3, 0, attachmentOrigin)
      return `connect-src ${filtered.join(' ')}`
    }).join('; ')
  }
  return headers
}

export default defineConfig(({ mode }) => {
  const envDir = fileURLToPath(new URL('.', import.meta.url))
  const env = loadEnv(mode, envDir, 'VITE_')
  const authOrigin = parseOrigin(env.VITE_TODO_AUTH_ORIGIN) ?? DEFAULT_AUTH_ORIGIN
  const apiOrigin = parseOrigin(env.VITE_TODO_API_ORIGIN) ?? DEFAULT_API_ORIGIN
  const attachmentOrigin = parseOrigin(env.VITE_TODO_ATTACHMENT_ORIGIN)
  const hasRuntimeConfigEndpoint = Boolean(env.VITE_RUNTIME_CONFIG_ENDPOINT?.trim())
  const webBuildInfo = collectWebBuildInfo(envDir, {
    ...process.env,
    ...env,
  })

  return {
    define: {
      __TODO_WEB_VERSION__: JSON.stringify(webBuildInfo.version),
      __TODO_WEB_COMMIT_SHA__: JSON.stringify(webBuildInfo.commitSha),
    },
    plugins: [
      {
        name: 'edgeone-direct-upload',
        generateBundle() {
          const { rewrites } = edgeone
          const headers = buildEdgeOneHeaders(authOrigin, apiOrigin, attachmentOrigin)
          this.emitFile({
            type: 'asset',
            fileName: 'edgeone.json',
            source: `${JSON.stringify({ rewrites, headers }, null, 2)}\n`,
          })
        },
      },
      {
        name: 'html-runtime-dns-prefetch',
        transformIndexHtml(html) {
          if (hasRuntimeConfigEndpoint) {
            return html.replace(/\s*<link rel="dns-prefetch" href="https:\/\/todo-api\.yunle\.fun" \/>\n?/, '\n')
          }
          if (apiOrigin === DEFAULT_API_ORIGIN)
            return html
          return html.replace(
            'href="https://todo-api.yunle.fun"',
            `href="${apiOrigin}"`,
          )
        },
      },
      vue(),
      UnoCSS(),
      VitePWA({
        registerType: 'autoUpdate',
        injectRegister: 'script-defer',
        includeAssets: [
          'favicon.svg',
          'todo-app-icon.svg',
          'theme-init.js',
        ],
        manifest: {
          name: '云待办',
          short_name: '云待办',
          description: '简洁、离线优先的跨端待办工作台',
          theme_color: '#2563eb',
          background_color: '#f8fafc',
          display: 'standalone',
          start_url: '/',
          lang: 'zh-CN',
          icons: [
            {
              src: '/icon-192.png',
              sizes: '192x192',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: '/icon-512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: '/icon-maskable-512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'maskable',
            },
            {
              src: '/todo-app-icon.svg',
              sizes: 'any',
              type: 'image/svg+xml',
              purpose: 'any',
            },
          ],
        },
        workbox: {
          globPatterns: ['**/*.{js,css,html,woff2,wav}'],
          globIgnores: [
            '**/assets/AuthCallbackView-*.js',
            '**/assets/MicrosoftImportCallbackView-*.js',
            '**/assets/MicrosoftImportDialog-*.js',
            '**/assets/use-microsoft-sync-*.js',
            '**/assets/IntegrationsDialog-*.js',
            '**/assets/JoinSharedListView-*.js',
            '**/assets/SharedListPane-*.js',
            '**/assets/SharedTaskDetailDrawer-*.js',
            '**/assets/CreateSharedListDialog-*.js',
            '**/assets/ShareManageDialog-*.js',
            '**/assets/SharedHelpDialog-*.js',
          ],
          navigateFallback: '/index.html',
          navigateFallbackDenylist: [
            /^\/api\//,
            /^\/v1\//,
            /^\/runtime-config\.json(?:\/|\?|$)/,
            /^\/docs(?:\/|\?|$)/,
            /^\/openapi\.json(?:\/|\?|$)/,
            /^\/healthz?(?:\/|\?|$)/,
            /^\/auth\/callback(?:\/|\?|$)/,
            /^\/import\/microsoft\/callback(?:\/|\?|$)/,
            /^\/join(?:\/|\?|$)/,
          ],
        },
      }),
    ],
    resolve: {
      alias: {
        '@': fileURLToPath(new URL('./src', import.meta.url)),
      },
    },
  }
})
