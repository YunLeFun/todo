# 云待办自建部署指南（Self-Hosting Guide）

> 相关入口：[在线 Web 应用 (`todo.yunle.fun`)](https://todo.yunle.fun) · [云乐坊开发者文档 (`docs.yunle.fun/apps/todo`)](https://docs.yunle.fun/apps/todo) · [API 协议与 OpenAPI 接入指南](./api.md) · [在线交互文档 (`todo-api.yunle.fun/docs`)](https://todo-api.yunle.fun/docs)

`@yunlefun/todo` 的五端客户端（Web、Android、iOS、macOS、Windows）均支持接入自建后端；`apps/server` 提供了一个轻量、无外部数据库依赖的可复用 TypeScript 后端，支持两种部署形态：

1. **Docker All-in-One（单容器 `Node 24 + node:sqlite` + 静态 Web）**：一条命令即可运行完整 Web + 同步 + OAuth2 PKCE 认证服务，数据持久化在单个 SQLite 文件 `/data/todo.sqlite`。
2. **Cloudflare Workers + D1**：无服务器边缘部署（Worker + D1 SQLite），适合零运维低成本个人/家庭托管，前端可托管于 Cloudflare Pages / EdgeOne / Vercel。

> 官方云服务（`todo.yunle.fun` / `auth.yunle.fun` / `todo-api.yunle.fun`）仍然作为零配置默认值保留在各客户端中；不传递任何覆盖参数即可直接构建官方版本。

---

## 客户端免编译接入

从[云待办官网](https://www.yunle.fun/apps/todo)选择设备对应的客户端。Android 下载签名 APK，macOS 下载通用 DMG，Windows 选择 x64 或 ARM64 ZIP 并完整解压，iOS 通过 TestFlight 安装（新构建以 Apple 审核和实际可用版本为准）。

推荐使用下方 Docker 单域名部署。将 `PUBLIC_ORIGIN` 设为所有设备都能访问的 HTTPS 地址，例如 `https://todo.home.example`。使用各设备信任的证书，保留默认原生客户端 ID 和 OAuth 回调地址。

1. 在浏览器打开自建 Web，点击账号菜单里的「复制同步服务地址」。也可以手动填写服务地址，可带端口，省略路径、查询参数和片段。只连接你信任的服务。
2. 按下表设置，确认「当前服务」显示目标地址后再登录自建账号。首次切换时新服务的本地清单为空，登录后会同步该账号已有的数据。
3. 要切回官方，在原入口选择「恢复默认服务」并按下表应用。自行构建的版本会恢复该版本的构建配置。切换不会自动迁移旧实例的待办、凭据或待同步记录。切回原服务可继续使用原分区，如需迁移个人待办，请自行导出和导入 JSON 备份。

| 客户端 | 入口 | 生效时间 |
| --- | --- | --- |
| Web | 直接访问目标实例的网址。Docker 通过 `/runtime-config.json` 下发配置 | 页面加载时，切换实例请打开另一实例的网址 |
| Android | 账号面板 → 同步服务 → 检查并保存 | 下次进程启动。若重新打开仍显示旧服务，可在系统应用信息中停止应用再打开，无需清除数据 |
| iOS | 账号与同步 → 同步服务 → 展开当前服务 → 检查并保存 | 从应用切换器完全退出后重新打开 |
| macOS | 设置 → 账号与同步 → 同步服务 → 检查并保存 | 用 ⌘Q 退出后重新打开 |
| Windows | 设置与数据管理 → 同步服务 → 检查并切换 | 检查通过后立即生效，可展开「独立认证服务」指定 OAuth Issuer |

Android、iOS 和 macOS 在重启前仍使用原服务，此时可点「撤销切换」。请先完成正在进行的登录或同步。客户端仅检查服务可达性和模式，账号、回调和同步权限仍须登录验证。

### 连接排查

- 在设备上打开 `https://todo.home.example/health`，应直接返回 HTTP 200 和 `{"ok":true,"mode":"self-hosted"}`。若返回登录页、重定向或证书错误，请检查反向代理和证书链。
- Android、iOS 和 macOS 的快速接入使用同一个 HTTPS 地址作为认证、API、OAuth resource 和 Web 地址，适用于内置认证。分域名或自定义 resource 请参考下方构建参数。Windows 另支持 `external` 模式及本机回环 HTTP 调试。
- Web 运行时配置加载失败且没有可用缓存时，账号菜单会提示检查配置。检查 `/runtime-config.json` 是否返回正确的 JSON，修复后刷新。静态前端分离部署参见方式二。

## 认证模式与 `api.yunle.fun` 复用说明

`apps/server` 将 `/v1/todos` 同步核心路由（`createTodoRoutes`）、存储适配器（`D1Store` / `NodeSqliteStore`）和认证校验器（`AuthVerifier`）解耦：

| 模式 (`AUTH_MODE`) | 适用场景 | 工作方式 |
|---|---|---|
| `self-hosted` | 个人或家庭自建实例 | 内置 OAuth2 S256 PKCE 授权服务（`/api/auth/oauth2/authorize|token|userinfo`）与账号中心（`/api/auth/account`）；默认仅管理员可登录（由环境变量初始化），配置 `INVITE_CODE` 后开启家庭邀请码新用户注册（受 `MAX_USERS` 上限保护）。清空 `INVITE_CODE` 会关闭新成员注册，已注册成员仍保留登录能力（如需停用成员可设置 `users.disabled_at`）。使用内置 SQLite / D1 存储。 |
| `external` | 官方 `todo-api.yunle.fun` 或第三方 OIDC Provider 独立部署 | 通过 JWKS 验证外部 Bearer JWT（默认对齐 `https://auth.yunle.fun/api/auth` 的 `EdDSA` `at+jwt`、`azp === client_id`、5 分钟有效期、`EXTERNAL_ALLOWED_CLIENT_IDS` 白名单、账号状态校验以及 fail-closed 的 `ALLOWED_SUBJECTS` 准入控制；`AUTH_ORIGIN` 默认随 `EXTERNAL_AUTH_ISSUER` 推导）。若显式设置了 `EXTERNAL_ALLOWED_CLIENT_IDS` 则始终优先采用显式白名单；否则在未开启 `EXTERNAL_DELEGATE_CLIENT_ADMISSION=true`、非官方/自定义 OIDC 或关闭强校验时回退至静态 9 客户端白名单（含 `todo-cli`、`bot-server`；自建模式可通过 `CLI_REDIRECT_URI` 覆盖其回环回调地址 `http://127.0.0.1:43821/oauth/callback`），仅在显式开启 `EXTERNAL_DELEGATE_CLIENT_ADMISSION=true` 且满足官方 issuer + 官方 resource + 强校验全开时才将客户端准入委托给所配置的实时状态端点（状态端点返回 HTTP `400` 或 `{ active: false }` 时仅按当前请求拒绝 `403` 且不触发冷却，其余非 `2xx` HTTP 状态、超时、网络故障或非法 JSON 返回 `503` 并触发 1 秒共享冷却保护，详见 [docs/api.md](./api.md)）。支持配置 `DATABASE_URL` / `TODO_SYNC_DATABASE_URL` 直连现网 PostgreSQL（调用 `todo_sync.*` 存储过程与 RLS，包含 `/v1/todos/import/preview` 与 `/v1/todos/import/apply`），亦可注入自定义 `TodoStore`。 |

---

## 方式一：Docker All-in-One 部署

适合拥有 VPS、NAS、家庭服务器的用户。单容器同时托管前端静态资源（通过 `/runtime-config.json` 动态注入端点，无需重编前端）与后端 API。

### 1. 准备环境变量 `.env`

在仓库根目录创建 `.env`（可参考 `apps/server/.env.example`）：

```env
PORT=8787
PUBLIC_ORIGIN=https://todo.home.example
JWT_SECRET=请替换为至少32字节的随机字符串_可用_openssl_rand_-base64_48_生成
ADMIN_USERNAME=admin
ADMIN_PASSWORD=请替换为强密码
# 可选：留空表示关闭注册；填写后可通过邀请码注册家庭成员（含管理员最多 MAX_USERS 人）
INVITE_CODE=
MAX_USERS=10
```

> 本地局域网纯 HTTP 测试可将 `PUBLIC_ORIGIN` 设为 `http://localhost:8787`；生产环境建议配合反向代理（Caddy / Nginx / Cloudflare Tunnel）提供 HTTPS，并将 `PUBLIC_ORIGIN` 设为外部 `https://...` 地址。

### 2. 启动容器

```bash
docker compose up -d --build
```

验证服务状态：

```bash
curl http://127.0.0.1:8787/healthz
```

浏览器访问 `PUBLIC_ORIGIN`，点击「登录云端」即可使用 `ADMIN_USERNAME` / `ADMIN_PASSWORD` 登录。登录后可在 `/api/auth/account` 修改显示名称、密码或撤销所有已登录客户端令牌。

### 管理员密码初始化与重置说明

- `ADMIN_PASSWORD` / `ADMIN_PASSWORD_HASH` **仅在数据库中尚未创建管理员账号时生效**，因此你在 `/api/auth/account` 修改密码后不会在容器重启时被旧环境变量覆盖。
- 若忘记管理员密码，可临时设置新密码 `ADMIN_PASSWORD=<新密码>` 与一次性令牌 `ADMIN_PASSWORD_RESET_TOKEN=<任意新字符串>`（注意：**若此前使用 `ADMIN_PASSWORD_HASH`，请清空 `ADMIN_PASSWORD_HASH` 或改用新的 `ADMIN_PASSWORD_HASH`，勿同时配置两者**），重启服务完成重置并吊销全部旧会话与令牌后，再从环境变量中移除 `ADMIN_PASSWORD_RESET_TOKEN`。

---

## 方式二：Cloudflare Workers + D1 部署

### 1. 创建 D1 数据库并执行迁移

```bash
cd apps/server
pnpm exec wrangler d1 create yunle-todo
```

将输出的 `database_id` 填入 `apps/server/wrangler.jsonc` 中的 `d1_databases[0].database_id`，同时按实际域名修改 `vars` 中的 `PUBLIC_ORIGIN` 与 `ALLOWED_WEB_ORIGINS`。

执行 D1 表结构迁移（按编号顺序执行至最新 `0005_shared_lists.sql`）：

```bash
pnpm exec wrangler d1 migrations apply yunle-todo --remote
```

### 2. 写入密钥并部署 Worker

```bash
# 生成并写入至少 32 字节的 JWT_SECRET
openssl rand -base64 48 | pnpm exec wrangler secret put JWT_SECRET

# 写入初始管理员密码（切勿写入 wrangler.jsonc 明文配置）
printf '%s' '你的强密码' | pnpm exec wrangler secret put ADMIN_PASSWORD

# 可选：写入家庭邀请码
# printf '%s' '你的家庭邀请码' | pnpm exec wrangler secret put INVITE_CODE

pnpm exec wrangler deploy
```

### 3. 构建并部署纯静态 Web 前端

如果前后端分离部署（例如 Worker 跑在 `https://todo-api.example.com`，前端跑在 `https://todo.example.com`）：

```bash
VITE_TODO_AUTH_ORIGIN=https://todo-api.example.com \
VITE_TODO_API_ORIGIN=https://todo-api.example.com \
VITE_TODO_RESOURCE=https://todo-api.example.com \
pnpm web:build
```

`apps/web/vite.config.ts` 在构建时会自动：
- 将 `apps/web/dist/edgeone.json` 中的 CSP `connect-src` 更新为你的自建域名（仓库根目录 `edgeone.json` 已包含 `/*` 到 `/index.html` 的 SPA Fallback Rewrite；若托管至其它静态平台请同样将 `/auth/callback`、`/import/microsoft/callback`、`/join` 及其带查询参数的请求重写至 `/index.html`）；
- 更新 `index.html` 的 `dns-prefetch`；
- 按配置的 `resource` 与 `authOrigin` 发起 OAuth2 PKCE 与同步请求。

---

## 高级配置（Android / iOS / macOS 构建参数）

需要自定义认证域名、回调或网页地址时，可通过构建参数覆盖后端与网页端点（未传参数时保持官方默认域名）：

### Android

在 `apps/android/local.properties`、环境变量，或 Gradle `-P` 参数中配置：

```properties
# apps/android/local.properties（已 gitignore，仅示例）
TODO_AUTH_ORIGIN=https://todo.home.example
TODO_API_ORIGIN=https://todo.home.example
TODO_RESOURCE=https://todo.home.example
TODO_WEB_ORIGIN=https://todo.home.example
TODO_ACCOUNT_MANAGEMENT_URL=https://todo.home.example/api/auth/account
# 如需与官方版并存发布 Release APK，必须同时覆盖包名（TODO_APPLICATION_ID）与 Deep Link 协议：
# TODO_APPLICATION_ID=fun.yunle.todo.selfhosted
# TODO_CALLBACK_SCHEME=fun.yunle.todo.selfhosted
# TODO_REDIRECT_URI=fun.yunle.todo.selfhosted:/oauth/callback
# TODO_PRIVACY_POLICY_URL=
```

然后执行 `pnpm android:build:release`（或 `pnpm android:build`）即可打出自建版 APK。注意确保自建服务端 `ANDROID_REDIRECT_URI` 与构建时使用的 `TODO_REDIRECT_URI` 一致。

### iOS

复制并在被 git 忽略的 `apps/ios/Config/Local.xcconfig` 中覆写（注意 `.xcconfig` 文件中 `//` 会被视作注释，**必须**写作 `https:/$()/`）：

```xcconfig
// apps/ios/Config/Local.xcconfig
DEVELOPMENT_TEAM = 你的Apple开发者TeamID
APP_BUNDLE_IDENTIFIER = com.example.todo

TODO_AUTH_ORIGIN = https:/$()/todo.home.example
TODO_API_ORIGIN = https:/$()/todo.home.example
TODO_RESOURCE = $(TODO_API_ORIGIN)
TODO_WEB_ORIGIN = https:/$()/todo.home.example
TODO_ACCOUNT_MANAGEMENT_URL = $(TODO_AUTH_ORIGIN)/api/auth/account
// TODO_PRIVACY_POLICY_URL =
// TODO_CALLBACK_SCHEME = com.example.todo
```

然后重新生成工程并构建：

```bash
pnpm ios:generate
pnpm ios:build
```

主应用、Widget 扩展与 Share 扩展会自动共用覆写后的 URL Scheme 与端点配置。

### macOS

与 iOS 相同，可在被 git 忽略的 `apps/macos/Config/Local.xcconfig` 中覆写 `DEVELOPMENT_TEAM`、`APP_BUNDLE_IDENTIFIER`、`TODO_AUTH_ORIGIN`、`TODO_API_ORIGIN`、`TODO_CALLBACK_SCHEME` 等配置，并确保自建服务端环境变量 `MACOS_REDIRECT_URI` 与构建时 `TODO_REDIRECT_URI`（默认 `fun.yunle.todo.macos:/oauth/callback`）一致：

```bash
pnpm macos:generate
pnpm macos:build
```

---

## 官方生产部署（`todo-api.yunle.fun` / Hono + PostgreSQL）

官方线上仍保持分离架构：前端 SPA（`todo.yunle.fun`）部署在 EdgeOne Makers（绑定 `edgeone-release` 分支的 Git 关联项目 `yunlefun-todo`，关闭预览自动部署；不直接关联 `main`），通过 [`.github/workflows/release-web.yml`](../.github/workflows/release-web.yml) 走 `web-v*` tag 或手动 `workflow_dispatch`（仅限 `main` 分支）晋升发布；后端（`todo-api.yunle.fun`）作为广州主机上的独立 Hono 容器对接现有 PostgreSQL `yunlefun_todos`（`todo_sync.*`）。

> **官方 Web 发布流程（`web-v*` → `edgeone-release` → EdgeOne Makers）**：
> 1. **顺序铁律**：**先执行 PostgreSQL 迁移 → 再升级并从大陆验收云待办网关与主实例 → 最后晋升 Web**。
> 2. **触发方式**（二选一）：
>    - 推送单个语义化标签：`git tag -a web-v1.x.y <validated-main-sha> -m "Web 1.x.y" && git push origin refs/tags/web-v1.x.y`（一次只推一枚标签，GitHub 对同时推送超过 3 枚标签不会触发 push 事件）。
>    - 或在 GitHub Actions 手动运行 **Release Web (Promote to EdgeOne Makers)**（`main` 分支；`dry_run=true` 可从任意分支只跑校验与留存 CI 制品）。
> 3. **双 Job 最小权限**：`validate` Job 以只读权限（`contents: read`、`persist-credentials: false`）校验标签/祖先关系及 Web `eslint` / 路由同步校验 / `typecheck` / `test` / `build` 并上传 14 天诊断制品；`promote` Job（`contents: write`）确认提交位于 `origin/main` 祖先链后，仅以 fast-forward 推送 `<sha>:refs/heads/edgeone-release`。
> 4. **Makers 构建参数**：根目录 `./`、Node.js `24.18.0`、生产分支 `edgeone-release`、预览自动部署关闭、`installCommand` 为 `pnpm install --frozen-lockfile --filter @yunlefun/todo-web...`、`buildCommand` 为 `pnpm build`、`outputDirectory` 为 `apps/web/dist`；官方生产不配置 `VITE_TODO_*_ORIGIN` 覆盖变量，确保根 `edgeone.json` 的 CSP 与响应头规则一致生效。
> 5. **验收与回滚**：GitHub Actions 通过仅代表已晋升至 `edgeone-release`（**Promoted**）；须在 EdgeOne Makers 确认构建成功并从大陆核验 `/`、`/assets/*.js`、`/sw.js`、`/manifest.webmanifest` 与 3 个回调路径的隐私响应头。紧急回滚走 Makers 控制台历史部署回滚；永久回滚在 `main` 上 `git revert` 后打新 `web-v*` 标签（严禁对 `edgeone-release` 强推）。重推相同 SHA 若需重建，直接在 Makers 控制台触发重部署。

自 2026-12-29 起，`yunlefun-todo:9000` 是公网和 Bot 共用的 HAProxy 入口。常驻实例为 `yunlefun-todo-blue`。发布期间自动启动旧版 `yunlefun-todo-green` 接流，待新版健康并通过接流验证后回收。SSE 客户端可能重连。先运行 `pnpm dokploy status todo`，按[云待办发布手册](https://github.com/YunLeFun/infra/blob/main/todo/README.md) 执行 stage、promote 或 rollback。禁止直接重建 resource，旧发布配置已失效。

广州生产环境由 Dokploy 的 `yunlefun-auth-hhup5l` 项目管理，Compose 文件位于 `/etc/dokploy/compose/yunlefun-auth-hhup5l/code/docker-compose.yml`。自 2026-12-16 起，认证与待办分别拥有独立网络空间。发布前核对 Dokploy 部署源和当前镜像，发布后从网关检查 `/health` 返回 200、匿名请求 `/v1/todos/sync` 返回 401，并验证账号状态查询。详见[认证发布与待办联动操作手册](https://github.com/YunLeFun/infra/blob/main/docs/runbook.md#广州认证发布与待办-api-联动)。

- `issuer` 和 `resource` 同时加入 ingress 和项目专用的内部 status 网络。待办通过 `http://auth-status:3001/internal/account-status` 查询账号状态。私网别名仅配置在 status 上。认证重建无需重建待办，认证不可用期间依赖状态查询的请求仍可能失败。
- Traefik 通过 `/etc/dokploy/traefik/dynamic/todo-api.yml` 的统一域名路由（优先级 130，TLS `letsencrypt`）将请求转发至 `http://yunlefun-todo:9000`；若启用了内部存储聚合接口 `GET /internal/storage/usage`（供主站服务使用 `TODO_ATTACHMENT_QUOTA_SECRET` Bearer 鉴权调用），建议同步在 Traefik / 网关层拦截来自公网的 `/internal/*` 路径作为纵深防御。如开启会员云端识图添加，还须确保反向代理允许 `/v1/todos/smart-add` 接收最大 **1.5 MB（1,500,000 字节）** 请求体并配置适当限流；若使用 `yunlefun-ai-runtime` 识图通道（`TODO_AI_VISION_SIGNING_SECRET` / `TODO_AI_VISION_MAX_MICRO_POINTS`），须确保待办容器加入同一内网，且需在 `yunlefun-ai-runtime` 上线并验证 `todo-vision` / `smart-add-image` 能力后再开启。注意在当前会员政策下，自建无真实会员权威的服务端默认返回 `tier = "self_hosted"`，不会放行需要真实会员身份的智能添加。

构建独立部署产物（生产镜像统一命名为 `yunlefun/todo:<tag>`，生成的 `Dockerfile` 会在构建阶段执行 `RUN node dist/entry-node.js --check` 以校验运行时依赖与启动链路，避免缺包镜像上线）：

```bash
pnpm server:artifact
# 产物输出到 apps/server/.docker-artifact/（含 dist/、精简 package.json、package-lock.json 与锁定仓库 .node-version 的 Alpine Dockerfile）
```

仓库的 `.npmrc` 只将 `@yunlefun` 指向 npm 官方源。日常打包直接校验并复制 `apps/server/deploy/package-lock.json`，无需重新查询镜像版本。镜像构建使用官方源和锁定的完整性校验值执行 `npm ci`，需要能下载相应 tarball。CI 会构建同一 Dockerfile 并执行容器内的启动检查。

服务端运行时依赖变动后，运行 `pnpm server:artifact:lock` 刷新部署锁，核对直接和间接依赖的版本、来源及校验值，连同 `pnpm-lock.yaml` 一起提交。普通构建遇到版本不一致会停止并提示刷新，不会自动降级或改写锁文件。

该产物默认设置 `PORT=9000`、`AUTH_MODE=external`、`REQUIRE_DATABASE_URL=true`、`EXPECTED_AUTH_ISSUER=https://auth.yunle.fun/api/auth`，兼容现有官方变量名（`TODO_SYNC_DATABASE_URL`、`TODO_SYNC_DATABASE_CA`、`TODO_SYNC_BIND`、`TODO_SYNC_CORS_ORIGINS`、`TODO_SYNC_ALLOWED_UIDS`、`AUTH_ISSUER` / `TODO_AUTH_ISSUER`、`AUTH_STATUS_URL` / `TODO_AUTH_STATUS_URL`、`AUTH_STATUS_SECRET` / `TODO_AUTH_STATUS_SECRET`）与统一别名（`DATABASE_URL`、`EXTERNAL_AUTH_ISSUER`、`ALLOWED_SUBJECTS` 等）。

> **外部集成（Dot. 墨水屏）加密密钥**：`AUTH_MODE=self-hosted` 会默认复用 `JWT_SECRET` 加密保存外部集成密钥；在 `AUTH_MODE=external` 模式下，需额外配置 `INTEGRATION_ENCRYPTION_KEY`（建议至少 32 字节随机密钥）并执行新增迁移脚本（SQLite/D1 为 `apps/server/migrations/0002_integrations.sql`，PostgreSQL 为 `apps/server/migrations/postgres/20261207170000_todo_integrations.sql`）后才可在网页端持久化保存 Dot. API Key。

> **图片附件直传（隔离 COS 桶 + 用户配额）**：
> 1. **先执行数据库迁移**：D1 / SQLite 执行 `apps/server/migrations/0004_attachments.sql`，PostgreSQL 执行 `apps/server/migrations/postgres/20261207190000_todo_attachments.sql`。
> 2. **初始化隔离私有 COS 桶**：运行 `COS_SECRET_ID=... COS_SECRET_KEY=... node scripts/configure-todo-cos.mjs --bucket yunlefun-todo-prod-1325586649 --region ap-guangzhou --cors-origin https://todo.yunle.fun`（自动创建私有读写桶、开启 `AES256` 加密、配置 Web 直传 CORS、以及 `staging/` 前缀 1 天自动清理生命周期）。
> 3. **配置最小权限运行密钥与配额**：`TODO_COS_BUCKET`、`TODO_COS_REGION`、`TODO_COS_SECRET_ID`、`TODO_COS_SECRET_KEY`（建议 CAM 子账号仅授予目标桶 `todo/*` 与 `staging/*` 的 `GetObject` / `HeadObject` / `PutObject` / `DeleteObject` 权限，禁止运行时修改 ACL 或桶策略）；可选配置 `TODO_COS_PUBLIC_HOST`、`TODO_ATTACHMENT_USER_QUOTA_BYTES`（默认 `104857600` = 100 MiB）、`TODO_ATTACHMENT_MEMBER_QUOTA_BYTES`（默认 `1073741824` = 1 GiB），或成对配置外部账本 `TODO_ATTACHMENT_QUOTA_URL` + `TODO_ATTACHMENT_QUOTA_SECRET`。

> **会员权益分级与普通用户 2,000 条防滥用上限**：
> 1. **PostgreSQL 迁移（需以 schema owner `todo_sync_owner` 执行，勿用运行时的 `todo_sync_api` 角色）**：对已有 `yunlefun_todo` 生产库增量执行 `apps/server/migrations/postgres/20261208170000_todo_entitlements_limit.sql`（创建部分索引 `idx_todo_sync_records_live_tasks` 并升级 `todo_sync_apply` / `todo_sync_import` 函数）：
>    ```bash
>    TODO_SYNC_DATABASE_URL="postgresql://todo_sync_owner:<password>@10.0.0.3:5432/yunlefun_todo" \
>    TODO_SYNC_DATABASE_CA=/etc/yunlefun/main-api/ca.crt \
>      pnpm server:migrate:pg -- --only 20261208170000_todo_entitlements_limit.sql
>    ```
> 2. **环境变量**：当配置了 `TODO_MEMBERSHIP_AUTHORITY_URL` + `TODO_MEMBERSHIP_AUTHORITY_SECRET`（推荐 `http://yunlefun-main-api:3816/internal/v1/finance/membership-authority`，向后兼容 `STORAGE_MEMBERSHIP_NATIVE_URL` `/internal/v1/finance/storage-membership` + `TODO_MEMBERSHIP_NATIVE_TOKEN` / `STORAGE_MEMBERSHIP_NATIVE_TOKEN`）、`AUTH_STATUS_URL` + `AUTH_STATUS_SECRET` 或 `TODO_ATTACHMENT_QUOTA_URL` + `TODO_ATTACHMENT_QUOTA_SECRET` 时，`TODO_ENFORCE_MEMBERSHIP` 默认开启；默认限制与引导参数为 `TODO_FREE_MAX_TASKS=2000`、`TODO_DOT_FREE_MANUAL_PUSH_COOLDOWN_SECONDS=60`、`TODO_MEMBERSHIP_URL=https://www.yunle.fun/pricing`。详见 [membership.md](./membership.md)。

> **共享项目清单与标签字段迁移（SQLite / D1 / PostgreSQL 增量迁移）**：
> 1. **Docker / Node SQLite**：进程启动自动按顺序应用到 `apps/server/migrations/0009_shared_list_group_tags.sql`、`0010_shared_list_admin.sql`、`0011_todo_mutations_retention.sql`、`0012_todo_record_created_at.sql`、`0013_todo_last_activity.sql`、`0014_shared_task_last_activity.sql`。
> 2. **Cloudflare D1**：通过 `wrangler d1 migrations apply <db> --remote` 按序应用 `0005_shared_lists.sql` ~ `0012_todo_record_created_at.sql`、`0013_todo_last_activity.sql`、`0014_shared_task_last_activity.sql`。
> 3. **PostgreSQL 生产库**（需以 schema owner `todo_sync_owner` 执行，含顶层 `created_at` 与无损时间戳修复函数 `20261224010000_todo_record_created_at_and_timestamp_repair.sql`）：
>    ```bash
>    TODO_SYNC_DATABASE_URL="postgresql://todo_sync_owner:<password>@10.0.0.3:5432/yunlefun_todo" \
>    TODO_SYNC_DATABASE_CA=/etc/yunlefun/main-api/ca.crt \
>      pnpm server:migrate:pg -- --only 20261214000000_shared_lists.sql
>    TODO_SYNC_DATABASE_URL="postgresql://todo_sync_owner:<password>@10.0.0.3:5432/yunlefun_todo" \
>    TODO_SYNC_DATABASE_CA=/etc/yunlefun/main-api/ca.crt \
>      pnpm server:migrate:pg -- --only 20261214010000_shared_task_categories.sql
>    TODO_SYNC_DATABASE_URL="postgresql://todo_sync_owner:<password>@10.0.0.3:5432/yunlefun_todo" \
>    TODO_SYNC_DATABASE_CA=/etc/yunlefun/main-api/ca.crt \
>      pnpm server:migrate:pg -- --only 20261214020000_shared_list_collaborator_delete.sql
>    TODO_SYNC_DATABASE_URL="postgresql://todo_sync_owner:<password>@10.0.0.3:5432/yunlefun_todo" \
>    TODO_SYNC_DATABASE_CA=/etc/yunlefun/main-api/ca.crt \
>      pnpm server:migrate:pg -- --only 20261214030000_shared_profile_avatar.sql
>    TODO_SYNC_DATABASE_URL="postgresql://todo_sync_owner:<password>@10.0.0.3:5432/yunlefun_todo" \
>    TODO_SYNC_DATABASE_CA=/etc/yunlefun/main-api/ca.crt \
>      pnpm server:migrate:pg -- --only 20261214040000_rename_categories_to_tags.sql
>    TODO_SYNC_DATABASE_URL="postgresql://todo_sync_owner:<password>@10.0.0.3:5432/yunlefun_todo" \
>    TODO_SYNC_DATABASE_CA=/etc/yunlefun/main-api/ca.crt \
>      pnpm server:migrate:pg -- --only 20261214050000_shared_list_group_tags.sql
>      pnpm server:migrate:pg -- --only 20261221010000_shared_list_admin.sql
>      pnpm server:migrate:pg -- --only 20261222010000_todo_completed_cleanup_and_mutations_retention.sql
>      pnpm server:migrate:pg -- --only 20261224010000_todo_record_created_at_and_timestamp_repair.sql
>      pnpm server:migrate:pg -- --only 20261228010000_simulation_cleanup.sql
>      pnpm server:migrate:pg -- --only 20261229010000_task_last_activity.sql
>      pnpm server:migrate:pg -- --only 20261229020000_todo_apply_replayed.sql
>      pnpm server:migrate:pg -- --only 20261229030000_todo_patch_hash.sql
>    ```
>    在启用 MCP 更新与完成工具前执行 `20261229030000_todo_patch_hash.sql`，确保跨午夜重试仍能识别原操作。SQLite 和 D1 复用原有回执表。
>    注意：`20261229020000_todo_apply_replayed.sql` 是个人任务幂等重放识别及 MCP 重放副作用抑制（不重复触发 SSE / 推送）的前置迁移。
>    个人回执裁剪与批量清理已完成待办还需在 SQLite/D1 侧应用 `0011_todo_mutations_retention.sql`（Node 本地 SQLite 启动自动应用；D1 通过 `wrangler d1 migrations apply` 应用）。
>    可直接在 Docker Compose 的 `.env` 中覆盖防滥用上限变量（`docker-compose.yml` 已透传至容器）：`TODO_SHARED_MAX_OWNED_LISTS`（默认 `20`）、`TODO_SHARED_MAX_JOINED_LISTS`（`50`）、`TODO_SHARED_MAX_MEMBERS_PER_LIST`（`20`）、`TODO_SHARED_MAX_TASKS_PER_LIST`（`300`）、`TODO_SHARED_MAX_ACTIVE_INVITES_PER_LIST`（`5`）。使用方式见 [shared-lists.md](./shared-lists.md)。

若部署全新的 PostgreSQL 数据库实例，请先预先创建应用角色 `todo_sync_api`（例如 `CREATE ROLE todo_sync_api LOGIN PASSWORD '...';`，因为首条迁移文件会向 `todo_sync_api` 授予 Schema 与函数执行权限），再按文件名顺序执行 [PostgreSQL 迁移脚本](../apps/server/migrations/postgres/)（或运行 `pnpm server:migrate:pg -- --track`）；协议与 OpenAPI 3.1 接入见 [API 协议与接入指南](./api.md)（线上 `/docs` 交互文档与 `/openapi.json`）。

切换验收清单：
1. 首次启动前核对目标 `yunlefun_todos` 库的 `todo_sync_api` 权限及预绑定的 `!issuer-binding!` 标记为 `external:https://auth.yunle.fun/api/auth`（镜像内置 `EXPECTED_AUTH_ISSUER` 会在首启时强制校验）。
2. 核对容器本地 `GET /health` 返回 `200` 且日志确认加载的 `sync.env` 生效。
3. 通过公网入口验证**无 `Authorization` 且携带 `Origin: https://todo.yunle.fun` 的 `OPTIONS /v1/todos/sync` 预检**（`204`，且响应头必须包含 `Access-Control-Allow-Origin: https://todo.yunle.fun`、`Access-Control-Allow-Headers` 含 `Authorization` / `Content-Type`、`Access-Control-Expose-Headers` 含 `Yunle-Todo-Subject`）。
4. 验证匿名 `GET /v1/todos/sync` 返回 `401`，携带真实 `todo-web` 访问令牌的 `/sync`、`/mutations`、`/import/preview`、`/export` 全链路正常，记录实际承接流量的容器镜像摘要（`docker inspect --format '{{.Image}}' <container>`）、关联的已签名请求响应，并脱敏核对生效的 `sync.env` 键名（严禁打印密钥）及 `SIGTERM` 滚动停机排空退出的结果。
5. 保留旧镜像引用与环境变量快照，异常时通过 Compose 原样回退。
