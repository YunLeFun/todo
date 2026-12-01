# 云乐坊待办 · todo.yunle.fun

纯静态、离线优先的云乐坊待办 Web 客户端（PWA）。与云生 iOS、Augma macOS 共用同一套 `/v1/todos` 同步协议与 Better Auth OAuth2 PKCE 授权底座。

## 技术栈

- **框架**：Vue 3（`<script setup lang="ts">`）+ Vite + TypeScript + Pinia + Vue Router + VueUse
- **视觉与无障碍原语**：`@yunlefun/ui`（`tokens.css` + `presetYunlefun`）+ UnoCSS + Reka UI
- **离线与同步**：IndexedDB 按 UID 分区持久化 + `mutationId` 幂等发送队列 + `navigator.locks` 跨标签页串行令牌刷新
- **托管**：EdgeOne Pages 纯静态产物（`dist/`）+ 严格 CSP（`script-src 'self'`）

## 本地开发

```bash
pnpm install
cp .env.example .env.local
pnpm dev
```

## 质量校验

```bash
pnpm check
```
