# 仓库协作规范（AGENTS.md）

## 仓库导航地图

| 路径 | 职责说明 |
| :--- | :--- |
| `apps/server/src/app.ts` | Hono 路由与中间件入口 |
| `apps/server/src/config.ts` | 环境变量解析与多部署配置校验 |
| `apps/server/src/openapi.ts` | OpenAPI 3.1.0 规范定义（唯一接口文档源） |
| `apps/server/src/storage/` | SQLite/D1 与 PostgreSQL 双栈存储适配 |
| `apps/server/src/todo/`、`shared/` | 个人待办同步与共享清单核心领域逻辑 |
| `apps/server/src/entitlements/`、`attachments/`、`integrations/` | 会员权益/点数、COS 附件、微软待办与 Dot. 集成 |
| `apps/web/` | Web 客户端（Vue 3 + UnoCSS + Pinia + Reka UI + VitePWA） |
| `apps/ios/`、`apps/macos/` | Apple 双端 SwiftUI 工程（共享 `apps/ios/Shared/` 与 `YunLeFun/ylf`） |
| `apps/android/` | Android 客户端（Jetpack Compose + Material 3） |
| `apps/windows/` | Windows 客户端（.NET 10 LTS + WinUI 3 Single-Project MSIX） |
| `docs/` | API、会员契约、自建部署、共享清单与工程模板规范（`docs/ai-repo-template.md`） |
| `scripts/` | OpenAPI 生成校验（`generate-openapi.mjs`）、PG 迁移（`migrate-postgres.mjs`）等脚本 |

## 变更联动矩阵与架构不变量

- **HTTP 接口 / Schema 变更**：必须同步更新 `apps/server/src/openapi.ts` 与 `docs/api.md`，并运行 `pnpm docs:openapi` 刷新 `docs/openapi.json`（`pnpm check` 会执行 `pnpm docs:openapi:check` 校验零漂移），同步检查五端客户端适配。
- **会员权益 / 配额 / 点数变更**：必须同步更新 `docs/membership.md` 与 `apps/server/src/entitlements/`，严格保持上游不可用时的 `fail-closed` / `fail-open` 契约，不静默降级为普通用户。
- **存储表结构变更**：必须同步更新 SQLite/D1 与 PostgreSQL 迁移（含 `scripts/migrate-postgres.mjs`），并在 `apps/server/src/__tests__/` 中补充 `@electric-sql/pglite` 验证。
- **跨产品隔离铁律**：禁止其他云乐坊服务（如小云 Bot `YunLeFun/bot`）直接读写云待办数据库；跨产品协作一律通过授权 HTTP API 或标准 MCP 接口完成。

## 默认五端同步开发与验证

- 除非用户明确限定只在单一端改动（或属于平台专属能力，例如 iOS/Android/Windows 桌面小组件、系统通知/Intent、Web/macOS/Windows 键盘快捷键或托盘行为等），否则**所有新功能、交互改进以及认证/同步/数据行为变更默认在五端同步实现**：
  - **Web**：`apps/web`（Vue 3 + UnoCSS + Reka UI）
  - **Android**：`apps/android`（Jetpack Compose + Material 3）
  - **iOS**：`apps/ios`（SwiftUI，与 `apps/macos` 共享 `apps/ios/Shared` 与核心服务）
  - **macOS**：`apps/macos`（原生三栏 SwiftUI + App Sandbox / Mac App Store 架构）
  - **Windows**：`apps/windows`（.NET 10 LTS + WinUI 3 Single-Project MSIX，应用名 `YunTodo`，`YunTodo.Core` + `YunTodo.App`，复用 `YunLeFun/ylf` 的 `Yunle.Auth` / `Yunle.Auth.WinUI`）
- 如涉及接口、数据结构或同步协议变更，应在同一轮一并更新 `apps/server` 及 `docs/` 对应文档。
- 各端应保持**产品语义、文案、状态流转与边界保护**（切换账号、退出登录、重新授权、离线幂等去重）一致，同时尊重各自原生 UI 习惯。

## 平台合规注意事项

- **Apple（iOS / macOS）外链与审核规范**：App 内跳往网页版等外部链接（如放在「设置 → 关于」）必须使用中性文案，避免出现会员购买、扩容或付费导流表述，确保符合 App Store / Mac App Store 审核规范（3.1.1 / 3.1.3）。支持账号系统时，必须在应用内保留账号注销入口（`YunleAccountDeletionView`）。

## AI 调试与验收约定

- 服务端改动后务必确认 `pnpm docs:openapi:check` 与 `pnpm check` 通过。
- 移动端与桌面端新增关键交互控件时，应补充稳定的 `accessibilityIdentifier` / `data-testid`；复杂端侧行为的自动化验收范式见 `docs/ai-repo-template.md` 中的 `#if DEBUG` 启动参数直达与非敏感 JSON 验收回执模式。

## 提交与更新日志规范

- **Git 提交与 PR 标题**：统一使用**英文 Conventional Commits**（如 `feat(web): ...`、`fix(android): ...`），避免中英混杂。
- **`CHANGELOG.md`**：作为中文 C 端产品，根目录单一 `CHANGELOG.md` 维护面向用户的**简体中文**更新说明。正式发版前必须在 `CHANGELOG.md` 中补齐对应版本区块，CI 会启用 `missing-changelog: error` 严格校验，不在 CI 中调用 LLM 翻译或回退倾倒原始 commit 标题。
- **发版前预检**：本地确认 `../ylf` 与 workflow 固定的 `release-notes` SHA 一致，按三步完成准备：
  1. `node ../ylf/.github/actions/release-notes/prepare-release.mjs --platform <web|android|windows> --version <X.Y.Z> --dry-run --json` 检视提交范围（Apple 使用 `--platform apple [--prev-ref <ref>] --dry-run --json`）；
  2. 整理中文用户文案后用 `--notes-file <path|->` 写入（Android / Windows / Web 同样传 `--version <X.Y.Z>`；Apple 若已递增 build 可加 `--keep-build`）；
  3. 用 `release-notes.mjs resolve ... --missing-changelog error --json` 按对应端真实 CI 参数校验通过后再发版：
     - Web / Android：`--platform <web|android> --tag <tag>`
     - Windows：`--platform windows --tag windows-v<version> --version <version>`
     - iOS：`--platform ios --version <marketingVersion> --build <build>`（`resolve` 不接受 `--platform apple`）
     - macOS：`--platform macos --tag macos-v<tagVersion> --version <marketingVersion> --build <build>`
- **各端触发方式**：Android（`v*`）、Windows（`windows-v*`）、Web（`web-v*`，须确保后端与 PG 迁移先就绪）通过推送 tag 触发；iOS / macOS 从 `main` 手动触发 `release-apple.yml`（**macOS 请勿预先创建 tag**，由工作流在发布时创建）。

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
  - `pnpm docs:openapi:check`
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
