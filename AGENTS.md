# 仓库协作规范（AGENTS.md）

## 默认五端同步开发与验证

- 除非用户明确限定只在单一端改动（或属于平台专属能力，例如 iOS/Android/Windows 桌面小组件、系统通知/Intent、Web/macOS/Windows 键盘快捷键或托盘行为等），否则**所有新功能、交互改进以及认证/同步/数据行为变更默认在五端同步实现**：
  - **Web**：`apps/web`（Vue 3 + UnoCSS + Reka UI）
  - **Android**：`apps/android`（Jetpack Compose + Material 3）
  - **iOS**：`apps/ios`（SwiftUI，与 `apps/macos` 共享 `apps/ios/Shared` 与核心服务）
  - **macOS**：`apps/macos`（原生三栏 SwiftUI + App Sandbox / Mac App Store 架构）
  - **Windows**：`apps/windows`（.NET 10 LTS + WinUI 3 Single-Project MSIX，应用名 `YunTodo`，`YunleTodo.Core` + `YunleTodo.App`，复用 `YunLeFun/ylf` 的 `Yunle.Auth` / `Yunle.Auth.WinUI`）
- 如涉及接口、数据结构或同步协议变更，应在同一轮一并更新 `apps/server` 及 `docs/` 对应文档。
- 各端应保持**产品语义、文案、状态流转与边界保护**（切换账号、退出登录、重新授权、离线幂等去重）一致，同时尊重各自原生 UI 习惯。

## 平台合规注意事项

- **Apple（iOS / macOS）外链与审核规范**：App 内跳往网页版等外部链接（如放在「设置 → 关于」）必须使用中性文案，避免出现会员购买、扩容或付费导流表述，确保符合 App Store / Mac App Store 审核规范（3.1.1 / 3.1.3）。支持账号系统时，必须在应用内保留账号注销入口（`YunleAccountDeletionView`）。

## 交付前验证命令

改动对应端后，应在完成前执行并确认以下检查通过：

- **Web**：
  - `pnpm exec eslint <changed files>`（或 `pnpm lint`）
  - `pnpm -C apps/web typecheck`
  - `pnpm -C apps/web test`
  - `pnpm -C apps/web build`
- **Server**（涉及服务端改动时）：
  - `pnpm server:typecheck`
  - `pnpm server:test`
  - `pnpm server:build`
- **Android**：
  - `pnpm android:test`
  - `pnpm android:build`
- **iOS**：
  - `pnpm ios:test`
- **macOS**：
  - `pnpm macos:build`
  - `pnpm macos:test`
- **Windows**：
  - `pnpm windows:test`（本机需安装 .NET 10 SDK）
  - 并通过 `.github/workflows/ci-windows.yml` 验证 `ubuntu-latest` Core 单测及 `windows-latest` x64 / ARM64 WinUI 3 构建
