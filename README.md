# 云待办 · [todo.yunle.fun](https://todo.yunle.fun)

离线优先的云待办跨端工作台（Monorepo：`apps/web` + `apps/android` + `apps/ios` + `apps/macos` + `apps/windows` + `apps/server`），默认接入[云乐坊官方同步与开发者文档（docs.yunle.fun/apps/todo）](https://docs.yunle.fun/apps/todo)描述的 OAuth2 PKCE 授权与增量同步服务，同时支持完整自建部署。

**[统一下载入口](https://www.yunle.fun/apps/todo)** · **[常见问题（FAQ）](docs/faq.md)** · **免编译接入自建服务**：打开自建 Web，在账号菜单复制同步服务地址，再粘贴到 Android、iOS、macOS 或 Windows 客户端的「同步服务」设置。详见[接入步骤与生效时间](docs/self-hosting.md#客户端免编译接入)。

## 仓库结构

- `apps/web`：纯静态离线优先 Web 客户端（Vue 3 + Vite + Pinia + UnoCSS + Reka UI + PWA），支持个人待办、**共享项目清单（链接邀请协作）**、我的一天与智能推荐、轻量标签与筛选、自定义重复任务、图片附件、标签页内提醒通知、微软 To Do 单向搬家、Dot. 墨水屏外部集成配置与实时预览、离线数据合并与 JSON 备份导出/导入，部署于 EdgeOne Pages（产物 `apps/web/dist/`）
- `apps/android`：原生 Android 客户端（Kotlin + Jetpack Compose + Material 3 + 3 个可拉伸 Jetpack Glance 桌面小组件 + SQLite 离线存储），支持个人待办、**共享项目清单（邀请链接加入与协作成员管理）**、我的一天与推荐、轻量标签与筛选、自定义重复任务、图片附件、本地定时提醒通知（通知栏完成/推迟 15 分钟）、应用内一键添加桌面小组件、系统分享接收与 JSON 备份导出
- `apps/ios`：原生 iOS / iPadOS 客户端（Swift 6 + SwiftUI + WidgetKit 交互式桌面/锁屏小组件 + Share Extension 系统分享收集 + App Intents 快捷指令 + 本地提醒通知 / 完成与推迟 15 分钟 / 轻量标签 / 自定义重复任务 / 图片附件 / 我的一天 + JSON 备份导出 + SQLite3 离线存储），现已原生支持**共享项目清单**
- `apps/macos`：原生独立 macOS 客户端（Swift 6 + SwiftUI 三栏与右侧 Inspector + App Sandbox / Hardened Runtime，直接共享 `apps/ios/Shared` 核心与 SQLite3 离线存储），支持未登录本机离线使用、登录后自动提示合并去重、**共享项目清单**、轻量标签、自定义重复任务、图片附件、快捷键、本地提醒通知、JSON 备份导出/导入与 `YunleApple` 统一账号/注销流程
- `apps/windows`：原生 Windows 客户端（.NET 10 LTS + WinUI 3 Single-Project MSIX，支持 x64 / ARM64，应用名 `YunTodo` / `YunTodo.exe`）：核心业务分层为平台无关的 `YunTodo.Core`（可在 macOS / Linux / Windows 运行 `dotnet test`）与原生桌面壳 `YunTodo.App`，支持个人待办离线 WAL SQLite 同步、**共享项目清单**、COS 图片附件、**我的一天与智能建议**、轻量标签、自定义重复任务、`yunlefun/todo-backup` v1 导出/导入、本地 Toast 提醒（完成/推迟 15 分钟）、Win11 Adaptive Card 桌面小组件、系统托盘 + `Ctrl+Alt+T` 全局快捷键 + 可选开机自启动，并复用 `YunLeFun/ylf` 的 `Yunle.Auth` / `Yunle.Auth.WinUI`（DPAPI 本机存储、OAuth2 PKCE `todo-windows` 与 RFC 9470 Step-Up 账号注销）
- `apps/server`：统一的可复用 TypeScript 后端（Hono + Web Crypto + `jose`），支持三种运行组合：**Node 24 + `node:sqlite` + 静态 Web（Docker All-in-One 单域名自建）**、**Cloudflare Workers + D1（无服务器边缘自建）**，以及 **`AUTH_MODE=external` + PostgreSQL（直连 `todo_sync.*` 存储过程与 RLS，可直接承接官方 `todo-api.yunle.fun`）**，提供个人同步 (`/v1/todos/*`)、共享项目清单 (`/v1/shared-lists/*`) 与外部集成调度层（如 Dot. Text API 墨水屏推送，凭据经 AES-256-GCM 加密存储）
- `packages/cli`：零运行时依赖的 `@yunlefun/todo`（`ylf-todo`）CLI 与 TypeScript SDK（Node `>=24.15.0`），用于把共享项目清单衔接至本地仓库与 AI 编程 Agent，详见 [`packages/cli/README.md`](packages/cli/README.md)

## 自定义标签颜色

新标签默认自动配色，快速添加时无需选色。点按待办详情里的自定义标签名，可以选择红、橙、黄、绿、蓝、紫，也可以选「自动」恢复默认配色。修改立即应用于当前设备、当前账号下的同名标签。颜色偏好不随待办同步或导出，也不会改变共享清单中其他成员看到的颜色。

## 本地开发

### Web 客户端

```bash
pnpm install
cp apps/web/.env.example apps/web/.env.local
pnpm dev
```

Web 下载弹窗支持通过 `VITE_TODO_WINDOWS_STORE_URL` 和 `VITE_TODO_WINDOWS_MSIX_URL` 配置 Microsoft Store 与 Windows MSIX 下载入口，并提供 GitHub Releases 链接。

### Android 客户端

需配置 JDK 21 与 Android SDK（`ANDROID_HOME`），已内置 3 个可拉伸 Jetpack Glance 桌面小组件（待办清单 / 我的一天 / 快速添加，支持应用内一键固定）、我的一天、重复任务、本地提醒通知、系统分享接收与 JSON 备份导出：

```bash
pnpm android:build         # 构建 direct / store 双渠道 Debug APK (direct: apps/android/app/build/outputs/apk/direct/debug/app-direct-debug.apk)
pnpm android:build:release # 构建 direct 直装版 Release APK（启用 R8 + 资源压缩）
pnpm android:build:store-release # 构建 store 商店版 Release AAB（无 REQUEST_INSTALL_PACKAGES）
pnpm android:test          # 运行 Android direct / store 双渠道单元测试 (Robolectric)
pnpm android:install       # 安装 direct Debug APK 到已连接的设备或模拟器
```

> 注：Android 端已接入基于 Custom Tabs OAuth2 S256 PKCE（`todo-android` / `fun.yunle.todo:/oauth/callback`）+ Android Keystore AES-GCM 密钥存储 + `/v1/todos` 增量同步的完整云同步链路，未登录时也可纯本地离线使用。
>
> **Release 签名与真机内测指引**：
> - `pnpm android:build:release` 支持通过环境变量 `YUNLE_ANDROID_KEYSTORE_PATH`、`YUNLE_ANDROID_KEYSTORE_PASSWORD`、`YUNLE_ANDROID_KEY_ALIAS`、`YUNLE_ANDROID_KEY_PASSWORD` 签出正式包；未配置环境变量时仅生成未签名的 `app-release-unsigned.apk`（面向外部内测用户请使用同一把正式 Keystore 签名，避免 Debug 包名后缀 `.dev` 与后续正式版不兼容）。
> - 安装桌面小组件：可在应用内打开右上角「云同步与账号」面板直接一键固定「我的一天 / 待办清单 / 快速添加」；部分国产桌面（如小米澎湃 OS）若不支持系统一键固定，请在手机桌面双指捏合 → 添加小部件 → 搜索「云待办」或滑到底部「安卓小部件」手动添加。
> - 提醒与后台建议：为避免国产系统省电策略延迟闹钟通知，建议开启应用通知权限，并在系统应用管理中将省电策略设为「无限制」与允许自启动（可在应用内同步面板直接跳转设置页）。
> - 数据分区与导入：本机离线模式与云乐坊账号分区隔离，登录后可在同步面板一键合并本机离线待办；微软 To Do 迁移请通过网页版 `https://todo.yunle.fun` 完成后自动同步到手机。

### iOS 客户端

[Apple 自动构建与发布](docs/apple-release.md)涵盖 iOS 模拟器与 macOS 测试产物、TestFlight 内外测和 macOS 公证 DMG。

iOS 与 macOS 的「关于」页复用 [YunleSupportUI 推荐作品组件](https://github.com/YunLeFun/ylf/blob/main/docs/guide/apple-recommendations.md)，传入 `currentProductID: "todo"` 排除自身。推荐名单、顺序和图标由 [ylf 统一目录](https://github.com/YunLeFun/ylf/blob/main/packages/apple-support/Sources/YunleSupportUI/Resources/recommendations.json) 管理。

需配置 Xcode 与 [XcodeGen](https://github.com/yonaskolb/XcodeGen)（`brew install xcodegen`），`YunTodo.xcodeproj` 由 `apps/ios/project.yml` 生成（不提交）。支持自适应 iPhone / iPad 布局、WidgetKit 交互式待办小组件与快速添加小组件（含锁屏组件）、Siri / 快捷指令 `AppIntent`、Keychain 令牌存储与 App Group 共享 SQLite 离线同步：

```bash
pnpm ios:generate # 由 apps/ios/project.yml 生成 YunTodo.xcodeproj
pnpm ios:build    # 构建 iOS Simulator Debug 应用（YunTodo.app）及 Widget 扩展
pnpm ios:test     # 在现有 iOS Simulator 上运行 YunTodoTests
```

> 注：iOS 端使用 `ASWebAuthenticationSession` OAuth2 S256 PKCE（`todo-ios` / `fun.yunle.todo:/oauth/callback`），`apps/server` 的 `EXTERNAL_ALLOWED_CLIENT_IDS` 与官方认证库 `YunLeFun/api/services/auth/src/registry.ts` 均已预先登记并放行 `todo-ios`；未登录时可纯本地离线使用。真机签名配置位于 `apps/ios/Config/Base.xcconfig`，个人本地临时 Team / Bundle ID 覆盖可写入被 git 忽略的 `apps/ios/Config/Local.xcconfig`。

### macOS 客户端

需配置 macOS 15+、Xcode 与 [XcodeGen](https://github.com/yonaskolb/XcodeGen)（`brew install xcodegen`），`YunTodoMac.xcodeproj` 由 `apps/macos/project.yml` 生成（不提交）。直接共享 `apps/ios/Shared` 核心存储、增量同步、本地提醒与共享项目清单能力，并启用 App Sandbox 与 Hardened Runtime：

```bash
pnpm macos:generate # 由 apps/macos/project.yml 生成 YunTodoMac.xcodeproj
pnpm macos:build    # 构建 Debug macOS YunTodo.app
pnpm macos:install  # 构建并安全安装 YunTodo.app 到 ~/Applications/YunTodo.app
pnpm macos:test     # 运行 YunTodoMacTests 单元测试
```

> 注：macOS 端使用独立 OAuth Client ID `todo-macos`（默认回调 `fun.yunle.todo.macos:/oauth/callback`），同时注册 `fun.yunle.todo://` 业务深链；默认开启 App Sandbox（`apps/macos/Config/YunTodoMac.entitlements`），个人签名或自建覆盖可写入被 git 忽略的 `apps/macos/Config/Local.xcconfig`。

### Windows 客户端

基于 **.NET 10 LTS + WinUI 3（Windows App SDK Single-Project MSIX，支持 x64 / ARM64）**，完整对齐离线优先 WAL SQLite 增量同步、共享项目清单、COS 图片附件、我的一天与建议、标签与清单分组、JSON 备份导出/导入、本地 Toast 提醒、Win11 桌面小组件、系统托盘、`Ctrl+Alt+T` 全局快捷键、可选开机自启动及 RFC 9470 Step-Up 账号注销（详见 [`apps/windows/README.md`](apps/windows/README.md)）：

```bash
pnpm windows:test # 在 macOS / Linux / Windows 运行 YunTodo.Core.Tests 单元测试（需 .NET 10 SDK）
```

Windows 通过 Microsoft Store 免费上架和 GitHub Releases 双渠道分发。`windows-v*` 标签生成 x64 / ARM64 MSIX 和用于商店提交的 Bundle，发布配置见 [Windows 双渠道发布](apps/windows/README.md#windows-双渠道发布)。

> 注：Windows 端使用独立 OAuth Client ID `todo-windows`（默认回调 `fun.yunle.todo.windows:/oauth/callback`）与业务深链 `fun.yunle.todo://`，并复用同级仓库 `YunLeFun/ylf/packages/windows-auth` 中的 `Yunle.Auth` / `Yunle.Auth.WinUI`（本机用户态 DPAPI 存储）。WinUI 3 XAML UI 构建、x64 / ARM64 MSIX 打包与 Core 测试由 `.github/workflows/ci-windows.yml` 及 `.github/workflows/release-windows.yml` 自动验证。

## 从云栈继续写作（iOS 和 macOS）

云栈通过现有 `fun.yunle.todo://quick-add` 传递标题和草稿回链，使用回链作为 `clientRequestId`，将任务加入「我的一天」并打开详情。同一账号重复请求沿用已有任务，不覆盖用户编辑。需要通知时请在详情中开启提醒并选择时间。

「回到云栈继续写」识别备注中独占一行的回链，请保留该行。已同步的云稿使用 `yunzhan://cloud/<64 位小写十六进制标识>`。待办同步后，可在另一台设备上登录同一云栈账号，打开同一站点后继续写。Mac 需先将文章同步到配对项目。云待办无需读取草稿正文或云栈凭据。

iOS 的 `yunzhan://draft/<UUID>` 和 macOS 的 `yunzhan://article/<64 位十六进制标识>` 仍仅在原设备有效。旧任务不会自动改成云端回链。两边的完成、修改、删除互不影响。

## 命令行与 AI 协作（`@yunlefun/todo` / `ylf-todo`）

面向开发者与 AI 编程 Agent 的共享项目清单 CLI，复用现有 OAuth2 S256 PKCE（`todo-cli`）与 macOS Keychain 安全存储，支持将本地项目目录（及可选 Git `origin` remote）绑定到指定共享清单与标签（如 `#saier`），并随包附带通用 AI Skill：

```bash
ylf-todo login                                 # 浏览器 OAuth2 PKCE 登录
ylf-todo lists                                 # 查看可访问的共享项目清单
ylf-todo bind <sharedListId> --tag saier       # 本机绑定当前目录（默认记录 Git remote，--no-git-remote 可关闭）
ylf-todo skill --install                       # 安装 AI Skill 到 ~/.agents/skills/ylf-todo/
ylf-todo tasks                                 # 拉取当前项目未完成待办
```

完整命令说明、环境变量与安全设计见 [`packages/cli/README.md`](packages/cli/README.md)。

若通过小云 Bot、`el-bot` 或其他兼容 MCP 的 AI 客户端直接接入云待办，请参阅 [Remote MCP 连接与授权规范](docs/mcp.md)（统一入口 `/v1/todo/mcp`）。

## 质量校验与文档生成

```bash
pnpm check                  # ESLint + 全量 typecheck + Vitest（Web & Server）+ Web & Server 构建
pnpm docs:openapi           # 根据 apps/server 生成 docs/openapi.json（OpenAPI 3.1.0）
pnpm android:test           # Android 单元测试
pnpm android:build          # Android Debug 构建
pnpm ios:test               # iOS 单元测试
pnpm ios:build              # iOS Simulator 构建
pnpm macos:test             # macOS 单元测试
pnpm macos:build            # macOS App 构建
pnpm windows:test           # Windows Core 单元测试（需 .NET 10 SDK）
```

## 文档索引

- [在线 Web 应用 (`todo.yunle.fun`)](https://todo.yunle.fun) · [云乐坊开发者文档 · 云待办接入指南 (`docs.yunle.fun/apps/todo`)](https://docs.yunle.fun/apps/todo)
- [在线交互式 API 文档 (`todo-api.yunle.fun/docs`)](https://todo-api.yunle.fun/docs) · [线上实时 OpenAPI 3.1 规范 (`todo-api.yunle.fun/openapi.json`)](https://todo-api.yunle.fun/openapi.json)
- [API 协议与 OpenAPI 接入指南](docs/api.md) · [OpenAPI 3.1 静态规范 (openapi.json)](docs/openapi.json)
- [共享项目清单使用与协作指南](docs/shared-lists.md)
- [命令行与 AI 协作 CLI (`@yunlefun/todo` / `ylf-todo`)](packages/cli/README.md)
- [会员与普通用户权益设计规范](docs/membership.md)
- [自建部署指南（Docker / Cloudflare Workers + D1 / 五端接入与切换 / 官方生产配置）](docs/self-hosting.md)

## 共享项目清单（跨端多人协作）

面向非技术背景协作者（无需会用 GitHub Issue）的轻量级项目待办协作，**Web、iOS、macOS、Android 四端已完整打通**：

1. **创建或复制**：登录后点击「共享项目清单」新建空白清单，或从个人清单带降级提示复制基础待办。
2. **发链接邀请**：拥有者在「分享与成员」面板生成 `/join#token=...` 邀请链接（Web 端默认 7 天内最多 20 次；iOS / Android 支持选择有效期与 1–50 次可用上限；令牌仅存放在 URL Fragment `#` 后，不会泄漏到服务端访问日志），支持随时撤销与成员管理。
3. **加入与协作**：协作者在浏览器直接打开链接，或在 iOS / Android App 内点击「通过链接加入」粘贴链接，即可共同增改待办、子步骤、纯文本备注、参考链接与指派负责人，并基于 `version` 乐观锁避免静默覆盖。
4. **严格边界隔离**：共享数据与个人 `/v1/todos/*`、个人 SQLite、本地闹钟提醒、小组件及 JSON 备份完全隔离；自建与生产部署分别需执行迁移 `apps/server/migrations/0005_shared_lists.sql`（SQLite/D1）或 `apps/server/migrations/postgres/20261214000000_shared_lists.sql`（PostgreSQL）。详细步骤见 [docs/shared-lists.md](docs/shared-lists.md)。

## 从微软 To Do 单向搬家（Web SPA PKCE + 服务端无状态附件转存）

### 1. 默认推荐：浏览器短效只读授权 + 一次性搬家（零刷新令牌落库）

默认采用浏览器直连 Microsoft Graph 的 **SPA PKCE 短效只读授权**（仅申请 `https://graph.microsoft.com/Tasks.Read`，不申请也不保存 `offline_access` / `refresh_token`，搬家完成或退出即销毁内存中的临时访问令牌）：

1. 在 [Microsoft Entra admin center](https://entra.microsoft.com/) 注册应用，受支持账户类型建议选择「任何组织目录中的账户和个人 Microsoft 账户（`common`）」。
2. 在 **Authentication → Add a platform → Single-page application (SPA)** 添加回调地址：
   - 线上：`https://todo.yunle.fun/import/microsoft/callback`
   - 本地开发：`http://localhost:5173/import/microsoft/callback`
3. 在 **API permissions** 添加 Microsoft Graph 委派权限 `Tasks.Read`（支持可重复单向搬家、自动幂等去重、2,000 条免费配额前置校验、默认不勾选已完成、并导出完整 JSON 迁移报告；各端内引导入口直接跳转 `/?action=microsoft-import`）。
4. `VITE_MS_TODO_CLIENT_ID` 默认使用官方 `todo.yunle.fun` 公开 SPA Client ID（`f0724970-3af8-4449-aea0-c6f982275072`）；自建部署可在 `apps/web/.env.local` 中覆盖 `VITE_MS_TODO_CLIENT_ID`（可选 `VITE_MS_TODO_TENANT`，默认为 `common`）。

### 2. 可选增强：图片附件无状态云端转存（`transfer-attachments`）与旧版授权清理

- **会员 / 自建图片附件转存**：Web 搬家若选择同步转存微软 To Do 中的图片附件，会携带临时 Graph Access Token 调用服务端无状态接口 `POST /v1/integrations/microsoft-todo/transfer-attachments` 将附件校验并写入私有 COS（服务端不保存微软令牌）。
- **旧版服务端托管清理**：历史上曾启用 `/v1/integrations/microsoft-todo/*` 托管授权的用户，可在 Web 搬家面板或 iOS / macOS / Android 设置页一键撤销并清理旧版云端加密刷新令牌；自建部署如需兼容旧版托管回调与同步，可配置 `MS_TODO_CLIENT_ID`、`MS_TODO_CLIENT_SECRET`、`MS_TODO_TOKEN_ENCRYPTION_KEY`。

## 外部集成：Dot. / Quote/0 墨水屏（Text API）

服务端内置了解耦的 `dot_text_api` 集成 Provider，可将云端待办摘要自动推送到 MindReset Dot. / Quote/0 墨水屏的文本内容卡片：

1. 在 Dot. App 中创建「文本 API」内容卡片，获取 **API Key**（`dot_app_...`）、**设备序列号（Device ID）**，若使用固定展示位可选填 **Task Key**。
2. 登录云待办 Web 端，点击左上角账户菜单中的 **「外部集成（墨水屏）」**，填入上述凭据并选择展示范围（我的一天 / 重要 / 计划内 / 全部未完成 / 指定清单）、最大条数与可选 NFC 碰一碰跳转链接。
3. 弹窗提供实时黑白墨水屏预览与表单试推；保存并启用后，无论从 **Web、iOS、macOS 还是 Android** 变更待办，同步到服务端后都会自动异步更新墨水屏，无需客户端额外配置。
4. **部署要求**：自建 `self-hosted` 模式开箱复用 `JWT_SECRET` 加密存储用户 API Key；生产 `AUTH_MODE=external` 需配置 `INTEGRATION_ENCRYPTION_KEY` 并执行集成表迁移，详见 [docs/self-hosting.md](docs/self-hosting.md)。

## 待办图片附件直传（腾讯云 COS + 配额控制）

服务端内建腾讯云 COS V5 预签名与两阶段提交（直传私有 `staging/*` 后服务端读取校验真实图片魔数、尺寸与 SHA-256，并由服务端将已校验字节以 `x-cos-acl: private` 直接写入只写一次的 `todo/*` 路径），支持每用户默认 100 MiB、会员 1 GiB 及外部统一配额查询（`TODO_ATTACHMENT_QUOTA_URL` 需显式返回 `quotaBytes` 与 `externalUsedBytes`；Todo 服务在本地事务内基于 `quotaBytes - externalUsedBytes` 原子扣减 Todo 占用；跨多服务严格共享上限时需由外部账本统一协调）。

```bash
# 1. 一键初始化私有 COS 桶（私有 ACL + AES256 加密 + staging/ 1 天清理 + CORS）
COS_SECRET_ID=... COS_SECRET_KEY=... node scripts/configure-todo-cos.mjs \
  --bucket yunlefun-todo-prod-1325586649 \
  --region ap-guangzhou \
  --cors-origin https://todo.yunle.fun
```

随后按顺序执行表结构迁移（SQLite/D1 `0004_attachments.sql`，PostgreSQL `20261207190000_todo_attachments.sql`）并在服务端配置 `TODO_COS_*`（建议使用仅授予 `todo/*` 与 `staging/*` 对象读写删的最小权限子账号密钥，详见 [docs/self-hosting.md](docs/self-hosting.md)）。
