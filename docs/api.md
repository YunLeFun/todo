# 云待办同步 API 协议与接入指南

> 在线 Web 应用：**[todo.yunle.fun](https://todo.yunle.fun)** · 云乐坊开发者文档：**[docs.yunle.fun/apps/todo](https://docs.yunle.fun/apps/todo)** · 自建指南：**[self-hosting.md](./self-hosting.md)**
>
> 在线交互文档：**[https://todo-api.yunle.fun/docs](https://todo-api.yunle.fun/docs)**（自建实例：`<PUBLIC_ORIGIN>/docs`）
>
> 机器可读规范：**OpenAPI 3.1.0**（仓库静态文件：[openapi.json](./openapi.json) · 线上实时地址：[https://todo-api.yunle.fun/openapi.json](https://todo-api.yunle.fun/openapi.json) · 自建实例：`<PUBLIC_ORIGIN>/openapi.json`）

### 模拟账号管理边界

私有管理服务只在官方 PostgreSQL 运行环境的容器内监听 3796 端口。该端口不得发布到网关。五端客户端、SQLite 和 D1 的同步协议保持不变。

后台仅可为已移除的模拟账号发起清理。服务校验签名、受众、短时效和账号范围，检查跨账号共享记录、未完成的上传与对象归属。存在协作记录、未到期的附件预约或不可用的对象存储时阻止清理。确认清理时先核实并移除附件及暂存对象，随后在同一事务中复查清单并删除本账号的数据。若出现中断，保留附件记录供重试。第三方服务中的外部原件不在此操作范围内。

## 1. 交互式文档与开源工具生态

服务端在 `GET /docs` 内置了基于 Scalar 的交互式 API 参考页（读取同源 `/openapi.json`），可直接在线浏览与查看 Schema；如需在 Scalar 页面内发起试调请求，请直接粘贴已签发的 `at+jwt` Bearer 访问令牌（`bearerAuth`）。

`apps/server` 内置 OpenAPI 3.1 规范生成器（[openapi.ts](../apps/server/src/openapi.ts)），运行时暴露 `/openapi.json`，也可在本地通过以下命令重新生成仓库静态规范：

```bash
pnpm docs:openapi
```

支持直接对接主流开源 API 工具生态：

- **交互式文档预览（Scalar / Redocly / Swagger UI）**：
  ```bash
  # 使用 Redocly CLI 构建零依赖静态 HTML API 文档
  npx @redocly/cli build-docs docs/openapi.json -o /tmp/todo-api-docs.html

  # 或使用 Scalar / Swagger UI 直接加载在线 URL
  # https://todo-api.yunle.fun/openapi.json
  ```
- **自动生成 TypeScript 请求类型（`openapi-typescript`）**：
  ```bash
  npx openapi-typescript docs/openapi.json -o ./todo-api.d.ts
  ```
- **API 调试工具直接导入**：在 **Scalar**、**Bruno**、**Hoppscotch** 或 **Apifox** 中直接粘贴 `https://todo-api.yunle.fun/openapi.json` 或导入 `docs/openapi.json`。

---

## 2. 认证与授权（OAuth 2.0 + S256 PKCE）

### 云乐坊账号准入

官方签发器在授权码换票与刷新时按同一策略检查账号。手机号验证以账号当前绑定和验证状态为准，账号类型、显式拒绝、生命周期和客户端授权独立校验。客户端读取令牌端点 403 的 `error`，仅 `PHONE_VERIFICATION_REQUIRED` 提示绑定手机。遇到 `ADMISSION_INCONSISTENT` 提示核对验证记录，遇到 `ACCOUNT_DISABLED` 提示查看账号状态。其余拒绝（含 `ACCESS_DENIED`）可切换账号或联系管理员。不得从描述文字推断绑定状态。OAuth 用户取消、会话失效和服务不可用沿用标准错误，不新增自定义会话过期码。

首次授权还须通过同步服务的主体校验。授权失败不切换分区，Web 静默登录被拒绝时返回原页面。刷新被拒绝时保留原账号和本地数据，要求重新授权。503 或网络超时不清空会话。自建实例保持独立账号策略。


| 环境 | 授权端点 (`authOrigin`) | 同步 API (`apiOrigin` / `resource`) |
|---|---|---|
| 官方生产 | `https://auth.yunle.fun` | `https://todo-api.yunle.fun` |
| 自建单源 | `<PUBLIC_ORIGIN>` | `<PUBLIC_ORIGIN>` |

1. **发起授权**：使用标准 OAuth2 授权码 + S256 PKCE 跳转到 `${authOrigin}/api/auth/oauth2/authorize`，必须传入：
   - `resource`：固定填写目标同步服务域名（官方生产为 `https://todo-api.yunle.fun`）。
   - `scope`：`openid profile offline_access todos:read todos:write`（只读客户端可省略 `todos:write`，不展示头像/昵称可省略 `profile`）。
2. **令牌结构与校验**：访问令牌为短效 JWT（官方生产 `at+jwt` 为 `300` 秒有效期，自建模式默认 `900` 秒，客户端统一以响应 `expires_in` 为准），服务端校验 `iss`、`aud`（含 `resource`）、`azp === client_id` 与所需 Scope：
   - `todos:read`：`GET /v1/todos/sync`、`GET /v1/todos/export`、`GET /v1/integrations`
   - `todos:write`：`POST /v1/todos/mutations`、`POST /v1/todos/import/preview`、`POST /v1/todos/import/apply`、`PUT /v1/integrations/{provider}`、`DELETE /v1/integrations/{provider}`、`POST /v1/integrations/{provider}/push`
   - 同时需要 `todos:read` 和 `todos:write` 的接口有 `POST /v1/todos/sync`（提交排序并读取增量）。
3. **权威主体确认与多端数据隔离**：
   - 登录后先调用一次 `GET /v1/todos/sync?cursor=0&limit=1`，读取响应头 **`Yunle-Todo-Subject`**，以服务端验签确认后的 UID 作为本地存储分区键与离线队列归属键。
4. **用户信息（昵称 / 头像）**：
   - 当令牌包含 `profile` Scope 时，请求 `GET ${authOrigin}/api/auth/oauth2/userinfo` 可读取主体信息：官方 `auth.yunle.fun` 返回 `sub`、`name` / `nickname`、`preferred_username` 与 `picture`；自建模式仅在包含 `profile` Scope 时返回 `name` 与 `preferred_username`（不含 `picture`）。
   - **按需失效版本号 Cookie（`ylf_profile_v`）**：主站或自建账号中心（`/api/auth/account`）在修改显示名称/头像后写入非 `HttpOnly` 的版本 Cookie（`Path=/; SameSite=Lax`，官方写入 `.yunle.fun`，值可为时间戳或任意满足 `/^[\w.-]{1,64}$/` 的不透明版本串）。若为独立双域名自建部署（`authOrigin` 与 `webOrigin` 不共享父域），该 Cookie 不会跨域名传递，Web 端将自动回退至 15 分钟 TTL 与手动刷新。
   - **客户端零冗余刷新策略**：Web 端将 `ylf_profile_v` 与本地已同步版本号做字符串等值比对（免疫客户端/服务端时钟偏移）——版本号变化时立即拉取 `/oauth2/userinfo`，一致时稳态 TTL 自动放宽至 6 小时；未提供该 Cookie 时回退 15 分钟 TTL。四端（Web / iOS / macOS / Android）均复用账号面板现有刷新按钮及手动同步作为即时强刷入口。

---

## 3. 第三方应用接入说明

**默认仅允许预注册静态白名单客户端，显式开启委托开关后可接纳经官方认证中心审批的动态 OAuth2 客户端**：

- **官方环境（`https://auth.yunle.fun` + `https://todo-api.yunle.fun`）**：
  - 官方待办服务严格遵循**单一入口域名 `https://todo-api.yunle.fun`**（不使用 `api.yunle.fun` 转发或双域名调用），对应 JWT 的单一受众 `resource`。
  - 未显式配置 `EXTERNAL_ALLOWED_CLIENT_IDS` 且未满足动态委托前提时，默认静态客户端白名单为内置 9 个客户端 ID：`augma-todo-macos`、`life-todo-ios`、`todo-web`、`todo-android`、`todo-ios`、`todo-macos`、`todo-windows`、`todo-cli`、`bot-server`（若显式配置 `EXTERNAL_ALLOWED_CLIENT_IDS`，始终优先采用所配置的列表）。
  - **动态客户端准入委托**：仅当未显式配置 `EXTERNAL_ALLOWED_CLIENT_IDS`、显式声明 `EXTERNAL_DELEGATE_CLIENT_ADMISSION=true`，且同时满足官方发行方（`EXTERNAL_AUTH_ISSUER=https://auth.yunle.fun/api/auth`）、官方资源标识（`TODO_RESOURCE=https://todo-api.yunle.fun`）、启用实时状态校验（`EXTERNAL_REQUIRE_STATUS_CHECK=true` 且配置了具备客户端级准入/吊销能力的 `EXTERNAL_ACCOUNT_STATUS_URL` + `EXTERNAL_ACCOUNT_STATUS_SECRET`）以及 `EXTERNAL_REQUIRE_AZP_MATCH=true` 时，待办服务端才会将客户端准入委托给所配置的状态校验端点（`['*']`），允许通过开放平台审批的新应用（如 `craft-hub-macos`）无需修改待办代码即可接入；管理员仍可随时设置 `EXTERNAL_ALLOWED_CLIENT_IDS` 显式锁定固定白名单。
  - **吊销与故障隔离**：实时状态端点返回 HTTP `400`（未登记或已吊销客户端）或 `{ active: false }` 时按当前请求拒绝（`403`）；响应中的 `clientId` / `uid` 不匹配或状态字段无效时返回 `503`；以上情况均不会触发共享故障冷却。其余任意非 `2xx` HTTP 状态（含 `401`/`403`/`404`/`429`/`5xx`）、请求超时、网络异常或非合法 JSON 响应均会返回 `503` 并进入 1 秒短时冷却保护。
  - 仅支持账号级检查而未按 `(uid, clientId)` 校验客户端授权的自建状态服务，禁止开启 `EXTERNAL_DELEGATE_CLIENT_ADMISSION=true`，应继续保留静态客户端白名单。
- **自建实例（`AUTH_MODE=self-hosted`）**：
  - 默认内置客户端为 `todo-web`、`todo-android`、`todo-ios`、`todo-macos`、`todo-windows`、`todo-cli`。
- **OAuth2 与自动化扩展说明**：
  - 官方 `auth.yunle.fun` 与 Admin 开放平台已提供动态 OAuth2 客户端登记、Owner 审批、Consent 授权确认及终态吊销；
  - 若面向无交互的个人自动化脚本 / CLI / MCP 工具，后续仍可按需补充可撤销、分 Scope（`todos:read` / `todos:write`）的 **Personal Access Token（PAT）**。

---

## 4. 增量同步、变更幂等与迁移协议

### 4.1 增量同步：`GET /v1/todos/sync`

- 查询参数：`cursor`（64 位有符号非负整数字符串，`0`–`9223372036854775807`，首次传 `"0"`；纯数字前导零如 `"001"` 会被服务端规范化为 `"1"`，但不得带空白或重复传参）、`limit`（`1`–`100`，默认 `50`；禁止前导零、空白或重复传参）。
- 返回：`{ records, cursor, hasMore }`，每条记录包含 `id`、`kind`（`list` | `task`）、`version`、`value`、`updatedAt`、`deletedAt`。
- 客户端应在**同一次本地事务**中按 `id` 合并 `records` 并持久化新 `cursor`；`deletedAt` 非空且 `value` 为 `null` 表示墓碑删除。

个人和共享任务的只读顶层字段 `lastActivityAt` 用于「最近更新 → 忽略整理操作」。新任务的初始值为 `updatedAt`。标题、备注、子步骤、链接、附件、重要性或状态变化时刷新。移动清单、调整标签（含共享标签重命名）、拖动排序、指派、加入我的一天、修改截止日期、提醒或重复规则只改变 `updatedAt`。一次提交中有任一内容变化即刷新。服务端按变更前后的任务值判定，普通写入不接受客户端覆盖该时间。版本、同步游标、共享清单修订号和幂等回执规则保持不变。

旧记录及旧客户端缓存缺少该字段时，使用原 `updatedAt` 作为初值，首次整理保留整理前的时间。备份导入仅在创建个人任务时可选传入历史 `lastActivityAt`，沿用历史时间校验和时钟偏差限制，并截断到已知创建和修改时间范围内。缺省时跟随导入的修改时间。微软历史时间修复及迁移附件不将旧任务提前。

#### 个人清单和分组排序

五端在每轮增量同步的第一页携带可选查询参数 `sidebar`（已知排序版本，初始为 0）。旧版不传该参数，返回格式保持原样。版本不同时，响应额外包含 `sidebar: { revision, order }`。排序版本按账号独立递增，与记录游标、任务活动时间及清单版本无关。排序变更使用 `sidebar_changed` 事件通知，客户端忽略已经应用的 `sidebarRevision`。

有待发移动或旧设备首次上传本机排序时，用 **POST /v1/todos/sync** 代替第一页 GET，需要同时具备 `todos:read` 和 `todos:write`。查询参数不变，JSON 请求体上限 512 KiB。示例为把清单放在分组上方。

```json
{
  "token": "bd2ab5d9-6d61-49b9-8847-b87b55f5539e",
  "moved": ["list:51d669ec-6940-49f9-86c2-f6c9b1a0437e"],
  "order": {
    "root": ["list:51d669ec-6940-49f9-86c2-f6c9b1a0437e", "group:work"]
  }
}
```

- `root` 允许混排 `group:<id>` 与 `list:<id>`，`group:<id>` 下只允许清单。排序引用不创建实体。名称与归属继续由原清单记录提供，失效项不展示，新项按各端默认顺序追加。折叠状态留在本地。
- 首次迁移上传已有排序，`moved: []` 仅在云端尚未初始化时生效。此后上传被移动项及其目标层级的兄弟顺序。服务端以仍存在的后继为锚点计算分数索引，按版本条件写入并在并发时重算。同一项以服务端最后接受的移动为准。响应携带合并后的排序。
- 客户端持久化并合并待发移动。重试使用相同 `token`，服务端按账号保留最近 64 个已应用批次的去重标识。收到旧回执时不能覆盖更新的本地移动。旧服务端对 POST 返回 404 或 405 时，回退到常规 GET 并保留待发顺序。
- 自建环境先应用 SQLite/D1 的 `0015_sidebar.sql` 或 PostgreSQL 的 `20261230010000_sidebar.sql`，再上线服务和客户端。

#### 前台实时通知 `GET /v1/todos/events`

使用 `todos:read` 权限订阅 `text/event-stream`。建连后会收到 `connected`，个人待办和共享清单发生变更时分别收到 `todos_changed` 和 `shared_lists_changed`。收到变更通知或重新连接后，请按各自的同步协议拉取最新数据。

服务端默认每 10 秒发送一次 `: ping` 注释，空闲时也保持连接。客户端忽略注释，不触发同步。反向代理应禁用响应缓冲，并将空闲读取超时设得比心跳间隔长，为网络和调度延迟留出余量。

### 4.2 幂等写入：`POST /v1/todos/mutations`

- 请求体：`{ mutationId, id, kind, version, value, removeGroup? }`
  - `mutationId`、`id` 为 UUID；新建时 `version: 0`，更新或删除（`value: null`）传当前已知 `version`。
  - **清单记录（`kind: "list"`）**：仅允许 `title` 与可选 `group: { id, name }`；传统 Web 端重命名未传 `group` 时服务端保留原分组，显式移出分组须传顶层 `removeGroup: true`（原生端直接提交省略 `group` 的完整对象）。
  - **任务记录（`kind: "task"`）**：必填 `title` 与 `status`（`notStarted` | `inProgress` | `completed` | `waitingOnOthers` | `deferred`），可选 `listId`（省略或 `null` 表示收件箱）与 `tags`（标签字符串数组，服务端无损透传并校验非法空字符/孤立代理项）。
- 断网重放规则：客户端须持久化待发送队列并**原样重发同一个 `mutationId` 和请求载荷**。同一 `mutationId` + 相同请求返回原始回执（`200`）；复用同一 `mutationId` 提交不同内容返回 `409 mutation_reused`。

### 4.3 批量迁移与全量备份

- **`POST /v1/todos/import/preview` & `POST /v1/todos/import/apply`**：
  - 接收 `{ mutations: [...] }`，每批 `1`–`50` 条 `version: 0` 活跃记录，单条不超过 `60,000` 字节（PG `jsonb::text` 含托管 `attachments` 不超 `65,536` 字节），整批不超过 `90,000` 字节；清单可与依赖它的待办放在同批提交（lists-first 顺序执行）。客户端传入的 `attachments` 字段会在校验/导入阶段被服务端剥离，不包含 COS 附件实体迁移。
  - 按条返回 `{ items: [{ id, status }] }`，状态为 `ready`、`created`、`existing`、`conflict`、`deleted` 或 `missing_list`。
- **`GET /v1/todos/export`**：导出 `{ format: "yunlefun/todo-backup", version: 1, exportedAt, records }` 全量存活快照（包含任务的云端 `attachments` 元数据但不内嵌 COS 二进制图片字节）；`200` 响应附带 `Content-Disposition` 附件头，遭遇并发读写快照冲突时返回 `503 export_conflict` 与 `Retry-After: 1`（上述响应头均已加入 CORS `Access-Control-Expose-Headers`）。

### 4.4 外部集成（Dot. 墨水屏 Text API）

- **`GET /v1/integrations`**（需 `todos:read`）：列出已注册的外部集成渠道（当前内置 `dot_text_api`）及当前用户的脱敏配置、密钥掩码与最近推送状态，响应带 `Cache-Control: private, no-store`。
- **`PUT /v1/integrations/{provider}`**（需 `todos:write`）：保存或更新指定渠道配置与第三方密钥（如 Dot. API Key）。密钥在服务端使用 Web Crypto **AES-256-GCM**（`INTEGRATION_ENCRYPTION_KEY`，`self-hosted` 模式可回退复用 `JWT_SECRET`）加密存储，接口响应永不返回明文；更新配置时若省略 `secret` 则保留已保存密钥。
- **`DELETE /v1/integrations/{provider}`**（需 `todos:write`）：删除当前用户在该渠道的配置与加密凭据。
- **`POST /v1/integrations/{provider}/push`**（需 `todos:write`）：立即触发一次推送或仅生成本地预览（传 `{ dryRun: true }` 时不下发第三方接口，也支持传入未保存的 `config` / `secret` 进行表单试推）。上游 HTTP 异常通过 `200` 响应中的 `{ ok: false, upstreamStatus, message }` 返回，便于前端精准提示。
- **变更联动**：当 `POST /v1/todos/mutations` 或 `POST /v1/todos/import/apply`（有新建记录）成功提交后，服务端会异步防抖/冷却触发已启用渠道推送；推送失败或尚未执行集成表迁移时仅静默降级，不影响核心待办同步主链路。

### 4.5 共享项目清单（独立分区与快照协议）

- 与个人待办 `/v1/todos/*` 完全隔离，不影响现有个人游标、JSON 导出备份、微软 To Do 同步及旧版原生客户端。
- **`PUT /v1/shared-lists/me/profile`**：同步当前用户在共享清单中的展示昵称与可选头像 URL（`avatarUrl`，来自 OIDC `userinfo.picture`；省略保留现有头像，传 `null`/空串清空；仅允许合法 `https://` 或开发态 loopback URL，长度 ≤ 512 字符）。
- **`GET /v1/shared-lists`** & **`POST /v1/shared-lists`** & **`PATCH/DELETE /v1/shared-lists/{listId}`**：管理当前用户参与的共享清单权威清单（含 `membershipInstanceId`、`listRevision`、`allowCollaboratorDelete`、`groupTags` 与 `membersPreview[].avatarUrl`）；拥有者可通过 `PATCH` 修改 `title` 或切换 `allowCollaboratorDelete`，任意活跃成员（`owner`/`editor`）均可通过 `PATCH` 维护 `groupTags` 置顶分组标签秩序。
- **`POST /v1/shared-lists/{listId}/tags/rename`**：由任意活跃成员（`owner`/`editor`）原子重命名或合并标签（`{ fromTag, toTag }`），同步更新 `groupTags` 与清单内所有存活待办的 `tags` 并递增受影响待办的 `version` 与清单 `listRevision`。
- **`GET /v1/shared-lists/{listId}/snapshot`**：支持 `If-None-Match` / `ETag` 与 `?knownRevision=` 协商；未变更返回 `304 Not Modified`，非成员或已解散清单统一返回 `403 not_a_member`。
- **`POST /v1/shared-lists/{listId}/mutations`**：绑定 `membershipInstanceId`、单任务 `expectedVersion` 乐观锁与 `mutationId` 幂等键，并由服务端校验严格字段白名单（支持 `tags` 标签数组：最多 10 个、单个不超过 32 字符；更新时省略 `tags` 保留现有标签，显式传 `[]` 清空）及防误删权限（默认 `editor` 仅可删除自己提出的待办；当清单 `allowCollaboratorDelete = true` 时，活跃协作者也可删除他人待办）。
- **`POST /v1/shared-lists/{listId}/invites`** / **`POST /v1/shared-invites/preview`** / **`POST /v1/shared-invites/join`**：邀请口令仅通过 URL Fragment（`/join#token=<token>`）与 `POST` JSON 请求体传递（不写入 URL Path 或 Query，避免经由 HTTP 请求头或网关/CDN 访问日志泄露），并在 `GET /v1/todos/events` 中通过无载荷的 `shared_lists_changed` SSE 帧尽力加速前景刷新。
- **部署顺序**：升级包含共享清单与任务标签的后端前须先执行数据库迁移（SQLite/D1 `0005_shared_lists.sql` ~ `0009_shared_list_group_tags.sql`、`0010_shared_list_admin.sql` 或 PostgreSQL `20261214000000_shared_lists.sql` ~ `20261214050000_shared_list_group_tags.sql`、`20261221010000_shared_list_admin.sql`）；**开启客户端共享标签写入前应先完成服务端升级与迁移**，未执行共享清单迁移时相关接口返回 `503 shared_storage_not_ready`，不影响个人待办主链路。

### 4.6 错误码约定

| HTTP 状态 | `error` 常见取值 | 客户端处理建议 |
|---|---|---|
| `401` | `unauthorized`、`invalid_token` | 刷新访问令牌后重试一次；若仍失败则重新登录 |
| `402` | `task_limit_exceeded`、`quota_exceeded`、`membership_required` | 保留本地草稿（如 `task_limit_exceeded` 可删旧任务释放名额，或提示用户升级会员） |
| `403` | `forbidden`、`insufficient_scope`、`account_disabled` | 检查权限范围、准入白名单或账号状态；停止自动重发 |
| `404` | `unknown_provider` | 指定的外部集成渠道未注册 |
| `409` | `version_conflict`、`mutation_reused`、`list_not_found`、`list_not_empty` | `version_conflict` 附带服务端当前 `record`；合并后用新 `mutationId` 与最新版本提交 |
| `400` / `413` | `invalid_*`、`missing_secret`、`payload_too_large`、`attachment_too_large` | 修正客户端载荷或集成配置字段格式，或拆分导入批次 / 压缩图片 |
| `429` | `rate_limited` | 遵守 `Retry-After` 等待冷却结束（如普通用户 Dot. 手动推送冷却） |
| 网络中断 / `503` | `auth_unavailable`、`status_unavailable`、`service_unavailable`、`export_conflict`、`integration_storage_not_ready`、`integration_encryption_unconfigured` | 核心同步保留离线队列与原 `mutationId`，退避后原样重放（若带 `Retry-After` 优先遵守）；集成类 `503` 提示服务端完成表迁移或配置 `INTEGRATION_ENCRYPTION_KEY` |

---

## 5. 数据库迁移与微软待办导入工具

- **PostgreSQL 生产 Schema**：[apps/server/migrations/postgres/](../apps/server/migrations/postgres/)（按文件名顺序使用 schema owner `todo_sync_owner` 执行 `20261130051500_todo_sync.sql`、`20261130080000_todo_import.sql`、`20261201160000_todo_list_groups.sql`、`20261207170000_todo_integrations.sql`、`20261207180000_microsoft_todo_integration.sql`、`20261207190000_todo_attachments.sql`、`20261208170000_todo_entitlements_limit.sql`、`20261214000000_shared_lists.sql`、`20261214010000_shared_task_categories.sql`、`20261214020000_shared_list_collaborator_delete.sql`、`20261214030000_shared_profile_avatar.sql`、`20261214040000_rename_categories_to_tags.sql`、`20261214050000_shared_list_group_tags.sql`、`20261221010000_shared_list_admin.sql`、`20261222010000_todo_completed_cleanup_and_mutations_retention.sql`、`20261224010000_todo_record_created_at_and_timestamp_repair.sql`、`20261228010000_simulation_cleanup.sql`、`20261229010000_task_last_activity.sql`、`20261229020000_todo_apply_replayed.sql`、`20261229030000_todo_patch_hash.sql`（MCP 个人任务重放和增量更新的前置迁移），亦可使用 `pnpm server:migrate:pg -- --only <filename>` 增量执行）。
- **SQLite / D1 Schema**：[apps/server/migrations/](../apps/server/migrations/)（`0001_init.sql`、`0002_integrations.sql`、`0003_microsoft_todo.sql`、`0004_attachments.sql`、`0005_shared_lists.sql`、`0006_shared_list_collaborator_delete.sql`、`0007_shared_profile_avatar.sql`、`0008_rename_categories_to_tags.sql`、`0009_shared_list_group_tags.sql`、`0010_shared_list_admin.sql`、`0011_todo_mutations_retention.sql`、`0012_todo_record_created_at.sql`、`0013_todo_last_activity.sql`、`0014_shared_task_last_activity.sql`，Node 本地 SQLite 启动时自动按序应用）。
- **记录顶层时间与无损回填**：`TodoRecord` 顶层包含不可变、服务端持有的 `createdAt: string | null`（历史迁移前记录为 `null`）与 `updatedAt: string`（均统一为 UTC `YYYY-MM-DDTHH:mm:ss.sssZ`）。普通 `/v1/todos/mutations` 不接受客户端自报历史时间；`/v1/todos/import/preview` 与 `/v1/todos/import/apply` 支持在 `version = 0` 新建记录上携带可选历史 `createdAt` / `updatedAt`（不晚于服务端当前时间 + 5 分钟，超出当前时间部分按当前时间截断，且 `todo_mutations.created_at` 始终取真实服务器时间）。`POST /v1/integrations/microsoft-todo/repair-timestamps` 免费开放（无会员门禁），使用短时只读 Graph 访问令牌读取清单任务时间并匹配主 ID、旧 CLI 稳定 ID 及存活的重导代数 ID（`:r1`、`:r2`…），仅推进 `change_seq`（不递增 `version`），无损补齐缺失的 `createdAt` 并在 `version === 1` 时修正 `updatedAt`。
- **批量清理已完成待办**：`POST /v1/todos/completed/cleanup`（需 `todos:write`，请求体 `{ mode: 'older_than_days' | 'all', olderThanDays?, dryRun?, limit? }`，默认 `limit = 200`、最大 `500`；免费与超限用户永远放行）。`older_than_days` 仅按 `completedDateTime.dateTime`（无时区后缀按 UTC）判断，缺失或非法完成时间的任务跳过不删；`all` 模式清理全部已完成任务。删除写墓碑但不写入个人幂等回执表；非 `dryRun` 且有删除时合并触发 1 次 SSE 与集成推送，并异步回收关联 COS 附件。
- **微软 To Do 备份与导入脚本**：[export-microsoft-todo.mjs](../scripts/export-microsoft-todo.mjs) 与 [import-todo-backup.mjs](../scripts/import-todo-backup.mjs)。

## 账户余额与明细

官方五端登录后在账号菜单或设置页通过云乐坊 SDK 请求 `GET https://api.yunle.fun/v1/account/balances`。主站仅在余额和下述两个消耗只读接口接受具有 `todos:read` 的官方待办客户端令牌。返回当前用户的 `uid`、整数云币 `coin` 和扣除预留后的 `availableMicroPoints`（每 1000 单位为 1 AI 点数）。查询失败显示「—」，切换账号后丢弃旧请求。自建部署不请求主站余额。

- `GET /v1/account/usage/summary` 按上海自然月（毫秒时间戳，左闭右开）统计，`aiPoints` 含实际扣款、退款、净消耗和交易笔数。净消耗为扣款减退款，最低为零。
- `GET /v1/account/usage/transactions?limit=20&cursor=…` 按时间倒序返回正额结算和退款，排除预留、释放及零额结算。展示变化量为 `-chargedMicroPoints / 1000`。每页最多 50 条，使用返回的 `nextCursor` 继续，空值表示结束。

两者均返回 `schemaVersion: 1`、`uid` 和 `business`。服务端按已验证的令牌确定业务，待办五端只能查看本人 `todo`（文字）和 `todo-vision`（图片），不能通过查询参数扩大范围。切换会话立即取消请求、清除缓存和游标。仅当智能添加返回 402 且错误码为 `ai_points_insufficient` 时显示查看余额入口。

[账户明细](https://www.yunle.fun/wallet?view=history&asset=ai-points) 使用浏览器当前登录的云乐坊账号，支持切换 AI 点数和云币。链接不携带令牌。余额只供展示，智能添加的会员校验与扣点仍由服务端执行。

## 会员智能添加

`POST /v1/todos/smart-add` 需要 `todos:write` 和有效的 `member` 身份，统一支持**纯文本识别**与 **JPEG 识图添加**，且两种形态共用单账号并发互斥与 10 秒冷却控制（多实例部署应在网关或反向代理另设全局限流与请求体大小限制）。请勿将模型密钥放到 Web 或原生客户端。

### 草稿归属与确认

五端在本地对识别后的标题做清单名、标签名和常用关键词匹配。识别请求不附带清单目录、标签库、成员信息或历史任务。用户输入和图片本身含有的内容仍按所选识别模式处理。客户端只读取模型返回的标题、日期、时间和重要程度，模型不能指定写入目标。

| 场景 | 预期结果 |
| --- | --- |
| 已有「工作」「购物」，全局输入“开会、买牛奶” | 拆出两条后分别建议「工作」「购物」 |
| “买开会用的水”同时匹配两张清单，或没有匹配 | 留在收集箱 |
| 在具体清单添加 | 默认当前清单，全局匹配不自动选择共享清单 |
| 从共享项目的 iOS 分组输入“修复闪退”，项目已有 Bug 标签 | 继承 iOS 并建议 Bug，确认前标明成员可见 |
| 手动切换目标 | 清除继承和推荐标签，保留标题里显式填写的 `#标签` |
| 保存时断网或权限变化 | 停在失败项，移除已成功项。同一弹窗内重试共享项复用任务 ID 和 `mutationId`，不重新请求识别 |

每条草稿最多推荐两个已有标签，可移除。共享待办只保存截止日期，不写入个人提醒。手动选择共享清单后，保存前请检查标题和标签是否适合向成员公开。

### 纯文本智能添加

- 直连模式通过服务端环境变量 `DEEPSEEK_API_KEY` 启用，调用 DeepSeek 的 `deepseek-flash`（禁用思考、OpenAI SDK 无自动重试、超时 25 秒），使用部署方密钥，不扣用户 AI 点数。
- 请求示例：`{"text":"明早九点开会并标为重要，买牛奶","today":"2026-12-17","requestId":"00000000-0000-4000-8000-000000000001"}`。输入上限为 2000 个 UTF-16 码元，纯文本请求体上限仍为 **16 KiB**，且拒绝未知 JSON 字段。

### 云端识图与端侧识别

- `GET /v1/todos/entitlements` 返回 `smartAddImage: { enabled, maxImageBytes }`（`maxImageBytes` 默认 `1048576` = 1 MiB）。客户端须采取 **fail-closed** 策略：仅当当前会话已成功拉取到 `smartAddImage.enabled === true` 时才向 `/v1/todos/smart-add` 直接上传图片（请求体允许附带 `image` 与可选补充说明 `text` 0~2000 字符）。
- 服务端严格校验 `image` 为合法的 `data:image/jpeg;base64,...` 内联 JPEG（解码体积 32 B ~ 1 MiB、宽高各 ≤ `4096` px、像素总数 ≤ `16,777,216`、不含尾随垃圾字节），整个识图 JSON 请求体上限为 **1.5 MB（1,500,000 字节）**。客户端会在本地剥离 EXIF 位置等元数据并将长边缩放到 ≤ 1536px、扁平化透明背景后做自适应 JPEG 质量压缩，不上传或持久化原始图片文件。
- 直连多模态模式通过 `SMART_ADD_VISION_API_KEY`、`SMART_ADD_VISION_BASE_URL`（仅允许 `https://` 或本机回环 `http://`，禁止内嵌凭据/查询/片段）与 `SMART_ADD_VISION_MODEL` 三元组启用；调用 OpenAI 兼容 `chat/completions` 多模态接口（禁用重试与重定向，超时 45 秒）。
- 五端原生客户端（Web、iOS、macOS、Android、Windows）均内置识图与草稿编辑体验。其中 iOS 与 macOS 支持在本机系统语言模型（Apple Foundation Models，iOS/macOS 26+）可用时于**本机完成 Apple Vision OCR + 结构化拆解**（全程不上传图片与文字到云端，仍遵循登录会员门禁）；当本机模式不可用、处于云端模式且服务端暂未启用云端识图时，Apple 端可先在本地执行 Vision OCR 并将文字摘要交由云端纯文本解析（超过 2000 UTF-16 码元时回填输入框供用户精简确认，不静默截断）。

### 公共 AI 点数模式与 `yunlefun-ai-runtime` 识图上线门禁

官方 external 部署可以选择公共计费（文本模式与识图模式各自独立校验开关、独立随机密钥、独立预留上限与独立异常映射；直连视觉环境变量 `SMART_ADD_VISION_*` 与 `TODO_AI_SIGNING_SECRET` / `TODO_AI_VISION_SIGNING_SECRET` 互斥，禁止混配绕过点数账本）：

1. **纯文本点数通道**：通过 `TODO_AI_SIGNING_SECRET`（至少 32 字符）与正整数 `TODO_AI_MAX_MICRO_POINTS` 启用；待办服务端通过 [generate](../apps/server/src/ai-runtime.ts) 签名调用 `http://yunlefun-ai-runtime:3000/internal/v1/ai/generate`（`appId: "todo"`、`capability: "smart-add"`、超时 35 秒）。
2. **识图点数通道（上线门禁）**：通过独立密钥 `TODO_AI_VISION_SIGNING_SECRET` 与正整数 `TODO_AI_VISION_MAX_MICRO_POINTS` 启用，固定签名调用 `appId: "todo-vision"`、`capability: "smart-add-image"`（`input: { image, text?, today }`、内部请求超时 55 秒）。**必须先确认内网 `yunlefun-ai-runtime` 已注册并上线 `todo-vision` / `smart-add-image` 能力及 ≥ 1.5 MB 请求体上限、策略预算与幂等结算，再于生产注入 `TODO_AI_VISION_*` 环境变量**。
3. 客户端无需额外申请 `todos:ai` 二次授权，也无需在界面展示或逐次确认 AI 点数上限。计费点数模式下请求体**必填**小写 UUID `requestId` 保证幂等（非计费直连模式可选）；失败或超时后不得自动用新 `requestId` 重试或切换识别渠道。

### 草稿响应与状态码

成功响应携带 `Yunle-Todo-Subject`，例如 `{"tasks":[{"title":"开会","date":"2026-12-18","time":"09:00","important":true},{"title":"买牛奶","date":"","time":"","important":false}]}`（点数模式另附 `operationId` 与 `chargedMicroPoints`）。最多 20 项，无具体时间时不设置提醒；识别与预览均不直接写入待办或系统日历。

- `400`：输入格式无效、未知 JSON 字段、非 JPEG 或超限图片、`requestId` 无效
- `402` / `409` / `422` / `429`：AI 点数不足 / 重复请求或渠道变化 / 识别结果无效（未扣点） / 冷却中
- `403`：需要会员、写入权限，点数模式另需使用官方客户端（`todo-web` / `todo-ios` / `todo-macos` / `todo-android` / `todo-windows`）
- `413`：请求体超出限制（纯文本 16 KiB / 识图 1.5 MB）
- `502`：直连模型调用失败或输出不合法
- `503`：会员校验不可用、DeepSeek 未配置或云端识图未开启（`error: "smart_add_image_unavailable"`）

iOS 开启「同步到系统日历」并授权后，保存或同步到本机的未完成待办会联动到「云待办」日历。有提醒时间的显示为 30 分钟日程，只有截止日期的显示为全天，无日期的不写入。提醒通知由云待办安排，需另行允许通知。建议同一日历账户仅在一台设备开启。

### 个人待办多提醒契约

个人待办在保留现有主提醒字段（`isReminderOn`、`reminderDateTime`，逻辑 ID 为 `"primary"`）以兼容旧客户端与微软 To Do 导入的前提下，支持通过可选字段 `additionalReminders` 挂载最多 **4** 条附加提醒（单条待办合计最多 **5** 条）：

```json
{
  "isReminderOn": true,
  "reminderDateTime": { "dateTime": "2027-01-14T12:30:00", "timeZone": "Asia/Shanghai" },
  "additionalReminders": [
    { "id": "rem-2", "dateTime": "2027-01-14T18:30:00", "timeZone": "Asia/Shanghai" }
  ]
}
```

- **字段校验**：`additionalReminders` 元素必须包含唯一非空 `id`（1~64 字符，不得为 `"primary"`）、`dateTime`（1~64 字符）及可选 `timeZone`（≤ 128 字符），均禁止 NUL 与孤立代理项；非法或超过 4 条返回 `400 invalid_reminders`。
- **归一化与兼容**：单条任务仅 1 个提醒时客户端省略 `additionalReminders`；删除主提醒后第 2 条自动提升为 `reminderDateTime`；关闭总开关（`isReminderOn: false`）同步清除全部提醒。
- **重复推进与通知**：完成重复任务时，全部有效提醒分别按相对截止日期的天数偏移独立平移到下一期，并保留原 `additionalReminders` 的 `id`；通知操作「推迟 15 分钟」仅推迟触发当前通知的那一条提醒，「标记完成」撤销该任务名下全部提醒。
- **共享清单隔离**：共享清单继续拒绝 `additionalReminders`，复制投影时会剥离全部提醒并计入剥离统计。


### 共享清单管理员

创建者自动拥有全部权限。仅创建者能调用 `PATCH /v1/shared-lists/{listId}/members/{targetUid}`（`todos:write`），提交 `{"isAdmin":true,"listRevision":"当前清单版本"}` 授权，传 false 撤销。返回 409 时请刷新后重新确认。管理员保留 `role=editor`，另有 `isAdmin=true`，可管理邀请、移除普通成员和删除任意待办。退出后重新加入恢复普通成员身份。授权、解散及清单设置仍由创建者管理。

所有有效成员均可修改待办。普通成员默认只能删除自己创建的待办，创建者可以开放全员删除。共享快照中每项待办的 `canDelete` 表示当前账号的删除权限，提交时服务端会再次校验。

---

## Remote MCP 协议入口（`/v1/todo/mcp`）

`POST /v1/todo/mcp` 是云待办唯一的统一 MCP 协议入口，提供无状态 Streamable HTTP MCP（JSON-RPC 2.0，协议版本 `2025-03-26`）接口，兼容官方 OAuth2（含 `bot-server`、`todo-cli` 及开放平台客户端）与自建模式；`GET` / `DELETE` 返回 `405` 并携带 `Allow: POST`。完整的连接、OAuth 自动发现、PKCE 授权、客户端准入、工具 Schema 与联调示例见 [Remote MCP 连接与授权规范](./mcp.md)。

- **Scope 分级**：
  - `todos:read`：开放只读工具 `todo_list_lists`、`todo_search_tasks`、`todo_get_task`。
  - `todos:write`：额外开放 `todo_create_task`、`todo_update_task` 和 `todo_complete_task`（缺少写权限时在 `tools/list` 隐藏，直接调用返回 JSON-RPC `-32602`）。
- **契约与边界**：
  - `todo_create_task` 显式区分 `scope: "personal" | "shared"`：`personal` 必须传 `listId`（收件箱传 `null`，清单不存在直接返回 `list_not_found`，不退回收件箱）；`shared` 必填 `listId` 与 `membershipInstanceId`，拒绝 `myDayDate` / `reminderAt` 等个人专属字段。
  - 兼容 `2025-03-26` 及以上客户端：工具成功与业务错误结果均在 `content[0].text` 输出完整序列化 JSON，并同步附带 `structuredContent`（未预期内部异常返回 JSON-RPC `-32603`）。
  - 传输安全与内容协商：强制 `Content-Type: application/json`（否则 `415`）、验证 `Accept` 接受 JSON（否则 `406`）、服务端校验 `Origin` 白名单（非白名单返回 `403`，无 `Origin` 非浏览器客户端放行）；请求体上限 `128 KiB`（超出返回 `413`）；`401` / `403 insufficient_scope` 均返回 RFC 6750 `WWW-Authenticate`（并由 CORS 暴露）。
  - OAuth 自动发现以 `WWW-Authenticate` 中的 `resource_metadata` 为准。资源为站点根地址时使用 `GET /.well-known/oauth-protected-resource`，有路径时在其后追加资源路径。其他路径返回 404。外部模式向 `authorization_servers` 指向的签发方发现端点，自建模式使用 `GET /.well-known/oauth-authorization-server/api/auth`。
  - 个人搜索未查询已配置的共享存储时省略 `sharedListsAvailable`，未配置或已知未就绪时返回 `false`。
  - 支持单条及 1–20 条批处理 JSON-RPC 请求（批内请求 `id` 不可重复）；纯通知或纯响应消息（含纯被动批处理）返回 HTTP `202`。
  - 幂等重放保护：个人与共享任务的幂等重放均不重复触发 SSE 广播或外部集成推送。个人任务创建结果中的 `replayed` 标识是否命中历史回执。旧版委托接口 `POST /internal/bot/todos/create` 使用新 nonce 和相同请求体重试时也只返回原有 `record`，不重复广播或推送。

#### 增量更新与完成

先用 `todo_get_task` 确认作用域和目标。两种写操作都要求 `scope`、`taskId`、`listId`、`mutationId`（每次新操作使用新 UUID）和 `expectedVersion`（读取到的正整数版本）。个人收件箱传 `listId: null`。共享清单还要传当前的 `membershipInstanceId`。

- `todo_update_task` 至少提供一项增量。用 `noteAppend` 追加纯文本，用 `addTags`、`removeTags` 增减标签。用 `addSteps: [{"displayName":"核对日期"}]` 新增步骤，可指定唯一 ID。用 `updateSteps: [{"id":"原步骤 ID","isChecked":true}]` 按 ID 修改名称或勾选状态，不接受数组下标或全量覆盖。
- `todo_complete_task` 仅完成当前任务。个人重复待办返回 `recurrence_not_supported`，请在支持生成下期的客户端完成。已完成的任务再次以新请求完成时返回 `already_completed`。
- 网络重试必须原样重发，跨午夜也保持原版本、参数和操作 ID。回执保留期内，任务移动、删除后仍能重放已提交的结果，共享任务要求原成员身份仍有效。收到 `version_conflict`、`membership_changed`、`step_conflict`、`mutation_reused` 时停止，重新读取并请用户确认，禁止自动换版本覆盖。
- 通知链接采用 Web `/?scope=shared&listId=<清单 UUID>&taskId=<任务 UUID>` 或 Apple `fun.yunle.todo://open?scope=shared&listId=<清单 UUID>&taskId=<任务 UUID>`。客户端用当前登录身份确认清单与任务，不能访问时提示用户，不打开同 ID 的个人任务。
