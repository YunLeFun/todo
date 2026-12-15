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

### 检查和安装更新

在「设置与数据管理 → 应用更新」查看版本、切换每天自动检查或手动检查。窗口显示后约 15 秒首次检查，之后每 15 分钟判断是否到期。成功检查后间隔 24 小时，离线或对话框冲突时静默重试。「稍后升级」会在 4 小时后再次提醒，「跳过此版本」只抑制自动提示，手动检查仍可找回。偏好按 Windows 用户和安装渠道保存，切换待办账号不影响设置。

- Microsoft Store 通过 StoreContext 检查并请求安装。商店的独立自动更新由系统管理。应用按商店返回的包标识记录跳过状态。若商店仅返回已安装包的标识，更新提示可能持续被抑制到该包发生变化，仍可手动检查。
- GitHub 版从最近 100 条 Releases 中按数字版本选择匹配架构的稳定 `windows-vX.Y.Z[.R]`，排除草稿和预发布。发布标签与包版本必须一致。下载后核对 GitHub 资产 SHA-256。侧载版还会检查 Bundle 标识、发布者、版本及签名文件，交给 Windows 应用安装程序验证签名并确认安装。为尊重跳过和关闭提醒的选择，未另设系统后台安装计划。
- ZIP 版需安装在可写目录。下载前按本地公钥验证签名，解压后核对程序集版本。升级程序等待主进程退出，按 `YunTodo.files` 备份并替换发行文件，保留无关文件。复制失败或新进程在 5 秒内异常退出时尝试回滚。回滚未完成时检查安装目录下的 `.YunTodo-backup-*`。数据库和登录凭据保留在原用户数据目录。未配置公钥、文件清单或发布签名时，仅提供手动下载入口。

#### 启用 ZIP 签名

客户端随包固定 `apps/windows/YunTodo.update-key` 中的 RSA 公钥。默认由发布者在 Windows 上签名，私钥仅保存在发布账户的 `%LOCALAPPDATA%\YunLeFun\TodoRelease\windows-update.pk8.dpapi`，由当前用户 DPAPI 保护。请妥善备份签名密钥，避免丢失后旧版无法验证新包。

确认对应标签的 Actions 构建成功并核对发布来源后，将同次发布的两个 ZIP 和 `SHA256SUMS-windows.txt` 放入同一目录。用 PowerShell 7.4 或以上版本运行 `./apps/windows/Sign-WindowsUpdate.ps1 -Tag windows-v0.3.0 -AssetDirectory <产物目录>`，检查并提交生成的 `apps/windows/updates.json` 到 main。客户端在 GitHub API 限流时也能读取这份清单。更新前必须验证签名及完整下载文件的摘要。

如需改用 CI 自动签名，在 GitHub Actions 配置同一密钥对，均使用单行 Base64。

| 配置 | 用途 |
|---|---|
| 仓库变量 `WINDOWS_UPDATE_PUBLIC_KEY` | DER SubjectPublicKeyInfo 公钥，随 ZIP 分发为 `YunTodo.update-key` |
| 仓库 Secret `WINDOWS_UPDATE_PRIVATE_KEY` | DER PKCS#8 私钥，仅在发布任务签名时使用 |

两种方式均使用 RSA-PSS / SHA-256 对 UTF-8 编码的「标签、文件名、sha256:小写摘要」签名，字段用 LF 分隔，无尾随换行。CI 签名时每个 ZIP 旁发布二进制 `.sig` 文件。只配置一项或密钥不匹配会阻止发布。已有旧版及未携带公钥的版本需手动安装一次带公钥的新包。该签名与 MSIX 的 Authenticode 证书相互独立。

### Web 和产品落地页

商店上架后，将 `https://apps.microsoft.com/detail/<Store 产品 ID>` 填入 Web 构建变量 `VITE_TODO_WINDOWS_STORE_URL`。签名安装包可用后，将 `https://github.com/YunLeFun/todo/releases/download/<Windows 标签>/yuntodo-windows.msixbundle` 填入 `VITE_TODO_WINDOWS_MSIX_URL`。重建并部署 Web 客户端后，下载弹窗会显示对应入口，并提供 GitHub Releases 链接。另在 [云待办产品落地页](https://www.yunle.fun/apps/todo) 同步更新商店、安装包和 GitHub Releases 链接。
