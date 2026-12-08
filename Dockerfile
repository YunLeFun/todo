FROM node:24-alpine AS builder
WORKDIR /app

RUN corepack enable

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY apps/web/package.json apps/web/package.json
COPY apps/server/package.json apps/server/package.json

RUN pnpm install --frozen-lockfile --ignore-scripts

COPY apps/web apps/web
COPY apps/server apps/server
COPY edgeone.json edgeone.json

# Docker All-in-One lets the Web SPA read endpoints dynamically from /runtime-config.json
ENV VITE_RUNTIME_CONFIG_ENDPOINT=/runtime-config.json
RUN pnpm -C apps/web build && pnpm -C apps/server build

FROM node:24-alpine AS prod-deps
WORKDIR /app
RUN corepack enable

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY apps/web/package.json apps/web/package.json
COPY apps/server/package.json apps/server/package.json
RUN pnpm install --frozen-lockfile --prod --filter @yunlefun/todo-server --ignore-scripts

FROM node:24-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production
ENV AUTH_MODE=self-hosted
ENV HOST=0.0.0.0
ENV PORT=8787
ENV SQLITE_PATH=/data/todo.sqlite
ENV STATIC_DIR=/app/public

COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=prod-deps /app/apps/server/node_modules ./apps/server/node_modules
COPY --from=builder /app/apps/server/package.json ./apps/server/package.json
COPY --from=builder /app/apps/server/dist ./apps/server/dist
COPY --from=builder /app/apps/server/migrations ./apps/server/migrations
COPY --from=builder /app/apps/web/dist ./public

RUN mkdir -p /data && chown -R node:node /app /data

USER node
RUN node apps/server/dist/entry-node.js --check
EXPOSE 8787
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "apps/server/dist/entry-node.js"]
