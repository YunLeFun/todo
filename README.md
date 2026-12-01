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

## 微软 To Do 一键授权导入配置

前端内置了基于 Microsoft Entra ID（OAuth2 PKCE SPA）+ Microsoft Graph API 的微软 To Do 一键只读迁移向导：

1. 在 [Microsoft Entra admin center](https://entra.microsoft.com/) 注册应用，受支持账户类型建议选择「任何组织目录中的账户和个人 Microsoft 账户（`common`）」。
2. 在 **Authentication → Add a platform → Single-page application (SPA)** 添加回调地址：
   - 线上：`https://todo.yunle.fun/import/microsoft/callback`
   - 本地开发：`http://localhost:5173/import/microsoft/callback`
3. 在 **API permissions** 添加 Microsoft Graph 委派权限 `Tasks.Read`（仅只读拉取清单、待办、子步骤和关联链接）。
4. `VITE_MS_TODO_CLIENT_ID` 默认使用官方 `todo.yunle.fun` 的公开 SPA Client ID（`f0724970-3af8-4449-aea0-c6f982275072`）；自建部署可通过环境变量 `VITE_MS_TODO_CLIENT_ID`（及可选 `VITE_MS_TODO_TENANT`，默认为 `common`）覆盖。
