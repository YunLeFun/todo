# 云乐坊 AI-Native 多端 Monorepo 仓库模板规范（v1）

本文档提炼自 `YunLeFun/todo` 的五端实战基线、`YunYouJun/el-bot` 的 Apple 工程实践以及 `YunLeFun/bot` 的新仓设计，用于指导云乐坊后续所有由 AI 主导迭代的多端产品仓库建设与演进。

---

## 1. 组织与仓库边界

坚持「**一产品一仓，仓内多端统一，跨产品服务契约协作**」：

| 仓库定位 | 示例 | 职责边界 |
| :--- | :--- | :--- |
| 全站公共主服务 | `YunLeFun/api` | 账号、全站会员权威判定、公共 AI 点数与共享云盘账本 |
| 跨产品公共 SDK | `YunLeFun/ylf` | 仅沉淀被 ≥2 个产品复用的基础包（`@yunlefun/auth`、`@yunlefun/ui`、`YunleAuth`、`YunleAccountUI` 等） |
| 独立产品主仓 | `YunLeFun/todo`、`YunLeFun/bot` | 独立数据模型、后端 API/Worker、Web 及原生五端、文档与发布流水线 |
| 开源极客工具仓 | `YunYouJun/el-bot` | 社区向 CLI / 本地代理能力，通过开放协议（如 MCP）与云乐坊产品协作 |

**铁律**：不同产品之间**严禁直接跨库读写彼此的表**，一律通过授权 HTTP API 或标准 MCP 工具协作。

---

## 2. 标准目录骨架

新产品仓库建议采用「**领域内聚 `packages/*` + 多端 `apps/*`**」的 pnpm workspace 结构（初期按实际需要创建目录，不预设空壳）：

```text
<product-repo>/
├── apps/
│   ├── server/          # Hono HTTP API + Worker 入口（单镜像分进程启动）
│   ├── web/             # Vue 3 + UnoCSS + Vite 管理台 / Web 客户端
│   ├── ios/             # SwiftUI（xcodegen 管理，依赖 packages/*-apple 与 YunLeFun/ylf）
│   ├── macos/           # macOS 原生客户端（共享 packages/*-apple）
│   ├── android/         # Jetpack Compose + Material 3
│   └── windows/         # .NET 10 LTS + WinUI 3 Single-Project MSIX
├── packages/
│   ├── protocol/        # Zod + @hono/zod-openapi（路由校验、OpenAPI 与类型单一事实源）
│   ├── db/              # PostgreSQL Schema、迁移与 Repository（测试用 PGlite）
│   ├── core/            # 领域核心与持久化执行引擎
│   ├── tools/           # 原生确定性工具 + MCP 适配
│   ├── channels/        # 消息投递通道适配（APNs / Dot / IM / Webhook）
│   └── <brand>-apple/   # Apple 跨端共享 Swift Package（Core + UI + 独立 swift test）
├── docs/                # 架构、API、权益、OpenAPI 生成产物（docs/openapi.json）
├── scripts/             # docs:openapi / check / migrate 等可机器调用脚本
├── .github/workflows/   # ci.yml / ci-apple.yml / ci-windows.yml / release-*.yml
├── AGENTS.md            # AI 导航地图、架构不变量、变更联动矩阵与门禁命令
├── pnpm-workspace.yaml  # catalog: 依赖单一版本源 + trustPolicy: no-downgrade
├── tsconfig.base.json   # 严格 TypeScript 基线配置
├── eslint.config.js     # @antfu/eslint-config
├── Dockerfile           # 多阶段构建（构建期校验 --check）
└── docker-compose.dev.yml
```

---

## 3. 六大 AI-Native 工程支柱

### 3.1 Schema-First 单一事实源（消除契约漂移）

- 路由定义、请求响应校验、OpenAPI 3.1 文档及客户端契约类型**全部由 `packages/protocol`（Zod + `@hono/zod-openapi`）一处推导生成**，避免手写千行级独立 OpenAPI 文件导致的代码/文档分裂。
- 提供 `pnpm docs:openapi` 生成脚本与 `pnpm docs:openapi:check` 校验门禁，并接入 `pnpm check` 与 CI。

### 3.2 分层 `AGENTS.md`（上下文导航与护栏）

每个产品仓根目录必须维护一份高信噪比的 `AGENTS.md`，至少包含四块内容：

1. **仓库导航地图**：核心模块路径与职责对照表，让 AI 无需盲目全仓搜索。
2. **变更联动矩阵与架构不变量**：明确「改接口必更新 OpenAPI 与五端」「改权益必校验降级契约」「禁跨库」等红线。
3. **编码与文档约定**：统一文件命名、TS/Vue/Swift 规范与注释语言约定。
4. **交付前验证命令**：覆盖服务端、Web 与原生端的确定性验收入口。

### 3.3 全栈确定性自检闭环

- **数据库与服务端**：使用 `@electric-sql/pglite` 在纯 Node/Vitest 进程内毫秒级运行真实 PostgreSQL SQL、迁移与事务幂等测试，不依赖外部容器即可完成 CI 门禁。
- **单命令总门禁 `pnpm check`**：串联 `lint` → `build` → `typecheck` → `test` → `docs:openapi:check` → 服务端 `--check` 启动自检（校验配置解析与 OpenAPI 构建，不监听端口）。
- **端侧 AI 可机器验收范式**（吸收自 `YunYouJun/el-bot`）：
  - 在 `#if DEBUG` 下支持启动参数直达指定页面（如 `--show-settings` / `--show-automations`），减少 UI 自动化盲点路径；
  - 关键交互控件提供稳定 `accessibilityIdentifier` / `data-testid`；
  - 调试验收回执仅写入非敏感元数据（`0o600` 权限 JSON，绝不落盘用户内容、密钥或 Token）。

### 3.4 依赖单一版本源与供应链护栏

- 使用 `pnpm-workspace.yaml` 的 `catalog:` 统一锁定所有包共有依赖（`hono`、`zod`、`typescript`、`vitest`、`vue`、`unocss` 等）版本，防止多 package 依赖版本分叉。
- 启用 `trustPolicy: no-downgrade` 与 `engines` / `.node-version` 锁死运行环境。

### 3.5 长期后端架构标准（针对 Agent 与自动化类服务）

1. **单一基础设施栈**：**TypeScript + Node.js 24 + Hono + PostgreSQL（独立 schema + `pgvector`）**，避免个人/小团队维护 Workers + SQLite + PG 多运行时胶水层。
2. **Durable Execution（Temporal）**：长周期定时任务、可暂停人工审批与多步重试交由 **Temporal**（Apache 2.0）保证断点续跑与 Step 级防重放，不手写易出错的脆弱轮询状态机。
3. **双模式执行引擎**：
   - **确定性流水线模式（Deterministic Pipeline）**：创建期解析一次，执行期直接按结构化步骤调工具与模板渲染（如每日天气+今日待办晨报），低延迟、零幻觉；
   - **受控 Agent 循环（Bounded Agent Loop）**：仅用于确需动态推理的汇总/规划任务，每轮 LLM 调用受步骤上限与预算熔断保护。
4. **可撤销后台持续授权与预算账本**：后台离线定时任务不能复用交互式的逐次确认点数授权，必须建立独立的可撤销授权记录（单次上限 + 月度累计上限 + 预占/结算回退）。
5. **标准工具协议（MCP）**：对内统一用 Zod Schema 注册工具并兼容外部 MCP Server；对外将自有核心能力以标准 HTTP API / MCP 形式开放，禁止共享数据库。

### 3.6 统一五端 CI/CD 与平台合规

- 复用 `YunLeFun/todo` 已验证的五端 GitHub Actions 流水线模式（Web/Server、`ci-apple.yml`、`ci-windows.yml`、Android 及各端 `release-*.yml`）。
- 多端发布日志遵循分层语言规范：**Commit 与 PR 标题统一英文 Conventional Commits**；面向中文 C 端用户的产品仓库在根目录维护单一简体中文 `CHANGELOG.md`，由开发者或 AI 在本地发版前预整理并审阅后提交（**不在 CI 中调用 LLM 翻译**）。
- 发布 workflow 固定到 `YunLeFun/ylf/.github/actions/release-notes` 的**完整 40 位 Commit SHA**（附版本注释如 `# release-notes-v0.2.0`），正式发版启用 `missing-changelog: error` 严格校验（拦截缺失、草稿 `<!-- TODO: ... -->`、平台筛选为空、通用 `## 未发布` 与版本 / 构建号冲突），通过 `merge-body` 幂等更新 GitHub Release 受管区块，**CI 对 `CHANGELOG.md` 与 `main` 全程只读**（Web 发版会合法快进 `edgeone-release`）。发版前按 `prepare-release.mjs --dry-run --json` → `--notes-file` → `release-notes.mjs resolve --missing-changelog error` 流程执行。
- 严格遵循 Apple App Store / Mac App Store 审核规范（Guideline 3.1.1 / 3.1.3）：外链保持中性文案、无付费导流、应用内提供 `YunleAccountDeletionView` 账号注销入口。

---

## 4. Apple 客户端参考清单（基于 `el-bot` 与 `todo`）

构建新产品（如 `YunLeFun/bot`）或重构 Apple 端时，对 `YunYouJun/el-bot/apps/ios` 与 `packages/yun-apple` 采取「**吸收工程骨架、剥离实验耦合、对齐官方套件**」策略：

- **直接吸收**：
  - 将共享逻辑与组件抽成独立本地 Swift Package（`YunCore` + `YunUI`），使领域模型、网络协议、格式化逻辑脱离 Xcode 工程独立运行 `swift test`；
  - 参考 `ReminderNotifications` 的 APNs 权限状态机、DeviceToken 上报竞态 `generation` 守卫与推送 Deep-link 直达会话实现；
  - 吸收 `#if DEBUG` 启动参数直达与非敏感 JSON 验收回执模式。
- **剥离不引入主线**：
  - 剥离特定第三方 WebView Loopback 代理（如 `MobileDSHWebView`）；
  - 剥离审核敏感的跨 App 遥控实验模块（如 `DeviceToolsStore` / `PhoneControlStore` / `ICtrlClient`）及无关 IM 协议适配（`QQAvatar` / `GroupChat`）。
- **对齐云乐坊官方套件**：
  - 通过 `YunLeFun/ylf` 引入 `YunleAuth`、`YunleAuthBrowser`、`YunleAccountUI`、`YunleFeedback`、`YunleSupportUI`，保证登录态、注销与反馈体验与 `YunLeFun/todo` 五端一致。

---

## 5. `YunLeFun/todo` 渐进式对齐路线

为不影响 `YunLeFun/todo` 既有五端发布节奏与进行中的 iOS 改动，按两阶段演进：

1. **第一阶段（已落地，零侵入）**：
   - 为 `scripts/generate-openapi.mjs` 增加 `--check` 漂移检测并接入 `pnpm check`（`docs:openapi:check`）；
   - 升级根目录 `AGENTS.md`（新增仓库导航地图、变更联动矩阵、跨产品隔离铁律与 AI 验收约定）；
   - 沉淀本文档为仓库内工程模板规范。
2. **第二阶段（后续重构窗口推进）**：
   - 在 `pnpm-workspace.yaml` 引入 `catalog:` 统一 `apps/web` 与 `apps/server` 共享依赖版本；
   - 将 `apps/ios/Shared/` 逐步拆分为独立可 `swift test` 的本地 Swift Package；
   - 为 `apps/ios` / `apps/macos` 补齐 `#if DEBUG` 启动参数直达与非敏感验收回执。
