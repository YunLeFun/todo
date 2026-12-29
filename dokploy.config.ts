import { defineConfig } from '@yunlefun/deploy-dokploy'

export default defineConfig({
  services: {
    todo: {
      composeId: 'kPyk2C-bbvUNx9dmieNu_',
      appName: 'yunlefun-auth-hhup5l',
      composeServices: ['resource'],
      containers: {
        resource: { name: 'yunlefun-todo-blue', health: 'docker' },
      },
      preserveContainers: ['yunlefun-auth', 'yunlefun-storage', 'yunlefun-todo'],
      hostRunnerPath: '/etc/yunlefun/todo/rollout/rollout.py',
      localRepo: 'yunlefun/todo',
      stateDir: '/etc/yunlefun/todo/releases/dokploy',
      lockName: 'todo',
      smoke: {
        mode: 'exec',
        command: ['sh', '-ec', 'test "$AUTH_MODE" = external && test "$PORT" = 9000 && test "$REQUIRE_DATABASE_URL" = true && test "$EXPECTED_AUTH_ISSUER" = https://auth.yunle.fun/api/auth && test -f dist/simulation-control.js && grep -q lastActivityAt dist/openapi.js && node dist/entry-node.js --check'],
        timeoutSeconds: 60,
      },
      probes: [
        {
          type: 'http',
          url: 'https://todo-api.yunle.fun/health',
          expectedStatus: 200,
          jsonAssert: { ok: true },
        },
        { type: 'http', url: 'https://todo-api.yunle.fun/v1/todos/sync', expectedStatus: 401 },
        {
          type: 'http',
          url: 'https://auth.yunle.fun/readyz',
          expectedStatus: 200,
          jsonAssert: { ok: true },
        },
      ],
    },
  },
})
