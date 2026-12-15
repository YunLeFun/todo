# 云待办 Windows 原生客户端 (`apps/windows`)

基于 **.NET 10 LTS + WinUI 3 (Windows App SDK 1.8 Single-Project MSIX)** 构建，严格采用「平台无关 Core + 薄原生桌面壳」双层架构，与 `apps/web` / `apps/android` / `apps/ios` / `apps/macos` 保持完整的云端同步、离线优先与安全边界对齐。

## 目录结构

- `YunleTodo.Core`（`net10.0`）：跨平台核心库（可在 macOS / Linux / Windows 本地运行 `dotnet test`）
  - `Auth/`：`TodoAuthCoordinator`，集成同级仓库 `YunLeFun/ylf/packages/windows-auth` 的 `Yunle.Auth`（OAuth2 PKCE + `Yunle-Todo-Subject` 权威头校验 + RFC 9470 Step-Up `YunleAccountClient`）
  - `Storage/`：`SqliteTodoStore`，按 `(deploymentKey, subject)` 隔离 WAL SQLite 数据库，`records` + `outbox` 事务提交与依赖链重试
  - `Sync/`：`TodoSyncEngine`、增量同步 `/v1/todos/*` 及 COS 图片附件上传/预览/删除 (`TodoAttachmentService`)
  - `SharedLists/`：共享协作清单 (`/v1/shared-lists/*`)、`If-None-Match` ETag 缓存、`#token=` 邀请链接解析与独立 `SharedListsStore`
  - `Backup/`：与 Web / Apple / Android 互通的 `yunlefun/todo-backup` v1 JSON 无损导出与确定性幂等导入
  - `Widgets/`：`TodoWidgetCardBuilder`，生成 Windows 11 Adaptive Card v1.5 模板与本地待办数据
- `YunleTodo.Core.Tests`：xUnit 单元测试套件（支持无 Windows SDK 的 macOS / Linux / Ubuntu CI 执行）
- `YunleTodo.App`（`net10.0-windows10.0.22621.0`，x64 + ARM64，输出可执行文件与产品名 `YunTodo` / `YunTodo.exe`）：WinUI 3 原生壳
  - 三栏桌面工作台（Mica 背景、`Ctrl+N` / `Ctrl+R` / `F5`）
  - `Yunle.Auth.WinUI`（`WinUiProtocolAuthBroker` + 本机用户态 DPAPI `DpapiAuthSessionStorage`）
  - 本地定时提醒 (`ScheduledToastNotification`，支持「完成 / 推迟 15 分钟」交互)
  - Win32 系统托盘常驻、全局快捷键 `Ctrl+Alt+T` 唤起与可选开机自启动 (`StartupTask`)
  - Out-of-process COM Widget Provider (`IWidgetProvider`)

## 本地测试与构建

1. 确保同级目录已检出认证 SDK 仓库 `YunLeFun/ylf`（默认路径由 `Directory.Build.props` 中的 `YunleWindowsAuthDir` 指向 `../../../ylf/packages/windows-auth`）：
   ```bash
   pnpm windows:test
   ```
2. 在 Windows 10/11（安装 .NET 10 SDK 与 Windows App SDK 构建工具）构建桌面端或生成 MSIX：
   ```powershell
   dotnet build apps/windows/YunleTodo.App/YunleTodo.App.csproj -c Release -p:Platform=x64
   dotnet build apps/windows/YunleTodo.App/YunleTodo.App.csproj -c Release -p:Platform=ARM64
   ```

## Windows 双渠道发布

### Microsoft Store 免费上架

1. 注册免费个人开发者账号并在 Partner Center 预留「云待办」应用名称。[个人开发者免费注册](https://learn.microsoft.com/en-us/windows/apps/publish/whats-new-individual-developer)
2. 将 Partner Center 分配的包标识配置到 GitHub 仓库变量 `WINDOWS_PACKAGE_IDENTITY_NAME`、`WINDOWS_PACKAGE_PUBLISHER`、`WINDOWS_PACKAGE_PUBLISHER_DISPLAY_NAME` 和 `WINDOWS_PHONE_PUBLISHER_ID`（如有）。工作流在打包时应用非空变量。
3. 取工作流产物 `yuntodo-windows-release` 中的 `yuntodo-windows.msixbundle`，在 Partner Center 上传并将商店价格设为免费。提交前核对包标识、应用图标与商店信息。Microsoft Store 在认证流程中负责签名。[Microsoft Store 提交说明](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/publish-first-app)

### GitHub Releases

- Windows 10 2004 及以上版本可使用独立版 `yuntodo-windows-x64.zip` 或 `yuntodo-windows-arm64.zip`。解压到固定目录后运行 `YunTodo.exe`，无需安装运行时。ZIP 未签名，可通过 `SHA256SUMS-windows.txt` 核对下载。登录时为当前用户注册 OAuth 回调，移动目录后请重新发起登录。小组件、开机启动和系统提醒建议使用 MSIX 版。

- 推送 `windows-v*` 标签会发布到 [GitHub Releases](https://github.com/YunLeFun/todo/releases)。例如 `windows-v0.2.0` 对应包版本 `0.2.0.0`。手动运行 `.github/workflows/release-windows.yml` 默认只生成产物，启用 `publish_release` 时必须提供 `tag`。可通过 `version` 覆盖为四段版本号，标签未提供版本时默认 `0.2.0.0`。
- 发布产物包括 `yuntodo-windows.msixbundle`、带标签或版本后缀的 Bundle 副本、`yuntodo-windows-x64.msix`、`yuntodo-windows-arm64.msix` 和 `SHA256SUMS-windows.txt`。安装包内含 .NET 10 运行时，校验文件记录最终产物的 SHA-256。
- 同时配置 `WINDOWS_CERT_PFX_BASE64` 与 `WINDOWS_CERT_PASSWORD` 两个仓库 secrets 可启用 Authenticode 签名。签名证书的 Subject 必须与包的 Publisher 完全一致，侧载设备必须信任证书。可通过 `WINDOWS_TIMESTAMP_URL` 仓库变量覆盖时间戳服务。未签名产物可用于商店提交，常规侧载需要先签名，并按需安装 Windows App SDK 运行时依赖。[MSIX 签名说明](https://learn.microsoft.com/en-us/windows/msix/package/sign-msix-package-guide)

### Web 和产品落地页

商店上架后，将 `https://apps.microsoft.com/detail/<Store 产品 ID>` 填入 Web 构建变量 `VITE_TODO_WINDOWS_STORE_URL`。签名安装包可用后，将 `https://github.com/YunLeFun/todo/releases/download/<Windows 标签>/yuntodo-windows.msixbundle` 填入 `VITE_TODO_WINDOWS_MSIX_URL`。重建并部署 Web 客户端后，下载弹窗会显示对应入口，并提供 GitHub Releases 链接。另在 [云待办产品落地页](https://www.yunle.fun/apps/todo) 同步更新商店、安装包和 GitHub Releases 链接。
