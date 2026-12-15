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

## Microsoft Store 正式上架前检查清单

1. 在 Partner Center 注册应用身份，替换 `apps/windows/YunleTodo.App/Package.appxmanifest` 中的 `<Identity Name="..." Publisher="..." />` 与 `<mp:PhoneIdentity />`。
2. 正式发布前建议替换 `Assets/` 中的官方多尺寸应用图标，并在签名证书就绪后通过 `.github/workflows/release-windows.yml` 或本地签名构建正式提交包（`.msixupload` / `.msixbundle`）。
