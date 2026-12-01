# 云乐坊待办 · todo.yunle.fun

离线优先的云乐坊待办跨端工作台（Monorepo：`apps/web` + `apps/android` + `apps/ios`），与云生 iOS、Augma macOS 共用同一套 `/v1/todos` 同步协议与 Better Auth OAuth2 PKCE 授权底座。

## 仓库结构

- `apps/web`：纯静态离线优先 Web 客户端（Vue 3 + Vite + Pinia + UnoCSS + Reka UI + PWA），部署于 EdgeOne Pages（产物 `apps/web/dist/`）
- `apps/android`：极简原生 Android 客户端（Kotlin + Jetpack Compose + Material 3 + Jetpack Glance 桌面小组件 + SQLite 离线存储）
- `apps/ios`：原生 iOS / iPadOS 客户端（Swift 6 + SwiftUI + WidgetKit 交互式桌面/锁屏小组件 + Share Extension 系统分享收集 + App Intents 快捷指令 + 本地提醒通知 / 重复任务 / 我的一天 + SQLite3 离线存储）

## 本地开发

### Web 客户端

```bash
pnpm install
cp apps/web/.env.example apps/web/.env.local
pnpm dev
```

### Android 客户端

需配置 JDK 21 与 Android SDK（`ANDROID_HOME`），已启用 Jetpack Glance 桌面列表小组件、1×1 快速添加小组件与系统分享接收：

```bash
pnpm android:build         # 构建 Debug APK (apps/android/app/build/outputs/apk/debug/app-debug.apk)
pnpm android:build:release # 构建启用 R8 + 资源压缩的 Release APK
pnpm android:test          # 运行 Android 本地单元测试 (Robolectric)
pnpm android:install       # 安装 Debug APK 到已连接的设备或模拟器
```

> 注：Android 端已接入基于 Custom Tabs OAuth2 S256 PKCE（`todo-android` / `fun.yunle.todo:/oauth/callback`）+ Android Keystore AES-GCM 密钥存储 + `/v1/todos` 增量同步的完整云同步链路，未登录时也可纯本地离线使用。

### iOS 客户端

需配置 Xcode 与 [XcodeGen](https://github.com/yonaskolb/XcodeGen)（`brew install xcodegen`），`YunleTodo.xcodeproj` 由 `apps/ios/project.yml` 生成（不提交）。支持自适应 iPhone / iPad 布局、WidgetKit 交互式待办小组件与快速添加小组件（含锁屏组件）、Siri / 快捷指令 `AppIntent`、Keychain 令牌存储与 App Group 共享 SQLite 离线同步：

```bash
pnpm ios:generate # 由 apps/ios/project.yml 生成 YunleTodo.xcodeproj
pnpm ios:build    # 构建 iOS Simulator Debug 应用及 Widget 扩展
pnpm ios:test     # 在现有 iOS Simulator 上运行 YunleTodoTests
```

> 注：iOS 端使用 `ASWebAuthenticationSession` OAuth2 S256 PKCE（`todo-ios` / `fun.yunle.todo:/oauth/callback`），开启线上云同步前需在 `YunLeFun/api` 的 `services/auth/registry.mjs` 与 `src/todos/todo-auth.ts` 放行 `todo-ios` 客户端；未登录时可纯本地离线使用。

## 质量校验

```bash
pnpm check         # ESLint + vue-tsc + Vitest + Web 构建
pnpm android:test  # Android 单元测试
pnpm android:build # Android Debug 构建
pnpm ios:test      # iOS 单元测试
pnpm ios:build     # iOS Simulator 构建
```

## 微软 To Do 一键授权导入配置（Web）

前端内置了基于 Microsoft Entra ID（OAuth2 PKCE SPA）+ Microsoft Graph API 的微软 To Do 一键只读迁移向导：

1. 在 [Microsoft Entra admin center](https://entra.microsoft.com/) 注册应用，受支持账户类型建议选择「任何组织目录中的账户和个人 Microsoft 账户（`common`）」。
2. 在 **Authentication → Add a platform → Single-page application (SPA)** 添加回调地址：
   - 线上：`https://todo.yunle.fun/import/microsoft/callback`
   - 本地开发：`http://localhost:5173/import/microsoft/callback`
3. 在 **API permissions** 添加 Microsoft Graph 委派权限 `Tasks.Read`（仅只读拉取清单、待办、子步骤和关联链接）。
4. `VITE_MS_TODO_CLIENT_ID` 默认使用官方 `todo.yunle.fun` 公开 SPA Client ID（`f0724970-3af8-4449-aea0-c6f982275072`）；自建部署可在 `apps/web/.env.local` 中覆盖 `VITE_MS_TODO_CLIENT_ID`（可选 `VITE_MS_TODO_TENANT`，默认为 `common`）。
