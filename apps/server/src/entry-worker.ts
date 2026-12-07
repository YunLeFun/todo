import type { ServerConfig } from './config.js'
import { createServerApp } from './app.js'
import { resolveServerConfig } from './config.js'
import { createD1Store } from './storage/d1-store.js'

interface CachedWorkerApp {
  configKey: string
  db: D1Database
  config: ServerConfig
  app: ReturnType<typeof createServerApp>
  issuerChecked: boolean
}

let cached: CachedWorkerApp | null = null

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const stringEnv: Record<string, string | undefined> = {}
    for (const [key, value] of Object.entries(env as unknown as Record<string, unknown>)) {
      if (typeof value === 'string')
        stringEnv[key] = value
    }

    const configKey = JSON.stringify(
      Object.keys(stringEnv).sort().map(k => [k, stringEnv[k]]),
    )

    if (!cached || cached.configKey !== configKey || cached.db !== env.DB) {
      const config = resolveServerConfig(stringEnv)
      const store = createD1Store(env.DB)
      const app = createServerApp({ config, store })
      cached = {
        configKey,
        db: env.DB,
        config,
        app,
        issuerChecked: false,
      }
    }

    if (!cached.issuerChecked) {
      const issuerKey = `${cached.config.authMode}:${cached.config.authMode === 'external'
        ? cached.config.externalAuthIssuer
        : cached.config.authOrigin}`
      const store = createD1Store(env.DB)
      const allowed = store.checkOrBindIssuer
        ? await store.checkOrBindIssuer(issuerKey, cached.config.allowIssuerSwitch)
        : true
      if (!allowed)
        return new Response(JSON.stringify({ error: 'issuer_mismatch', message: 'Database is bound to a different auth issuer' }), { status: 503 })
      cached.issuerChecked = true
    }

    return cached.app.fetch(request, env, ctx)
  },
} satisfies ExportedHandler<Env>
