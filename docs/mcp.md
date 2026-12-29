# 云待办 Remote MCP 连接与授权规范

本文档定义云待办（`YunLeFun/todo`）对外统一的 **Remote MCP** 连接、OAuth 2.0 自动发现与授权、传输约束及工具契约。

无论是小云 Bot、`el-bot`、`@yunlefun/todo` CLI，还是第三方 MCP 客户端（IDE、桌面端 AI 工具、工作流引擎），均通过同一套公共协议入口接入，不再维护单独的内部 MCP 通道。

---

## 1. 架构定位与统一入口

| 部署模式 | MCP 协议入口 | 认证方式 | 授权服务器（Issuer） | 资源标识（`resource` / `aud`） |
|---|---|---|---|---|
| 官方生产（`AUTH_MODE=external`） | `POST https://todo-api.yunle.fun/v1/todo/mcp` | OAuth 2.0 Bearer（`at+jwt`） | `https://auth.yunle.fun/api/auth` | `https://todo-api.yunle.fun` |
| 自建部署（`AUTH_MODE=self-hosted`） | `POST <PUBLIC_ORIGIN>/v1/todo/mcp` | 内置 OAuth 2.0 Bearer（`at+jwt`） | `<PUBLIC_ORIGIN>/api/auth` | `<PUBLIC_ORIGIN>` |

- 协议实现为无状态 **Streamable HTTP MCP**（JSON-RPC 2.0，协议版本 `2025-03-26`）。
- 服务端**不挂载** `/internal/bot/todos/mcp` 或 `/internal/bot/todos/v2/*` 私有 MCP 变体。

---

## 2. OAuth 2.0 自动发现（RFC 9728 + RFC 8414）

标准的 MCP 客户端无需硬编码授权地址，可通过 `.well-known` 端点完成自动发现：

### 2.1 受保护资源元数据（RFC 9728）

- 根路径（当 `TODO_RESOURCE` 无路径时）：`GET /.well-known/oauth-protected-resource`
- 路径变体（当 `TODO_RESOURCE` 包含 `/v1/todo/mcp` 时）：`GET /.well-known/oauth-protected-resource/v1/todo/mcp`

响应示例（官方生产）：

```json
{
  "resource": "https://todo-api.yunle.fun",
  "authorization_servers": ["https://auth.yunle.fun/api/auth"],
  "scopes_supported": ["todos:read", "todos:write"],
  "bearer_methods_supported": ["header"]
}
```

### 2.2 授权服务器元数据（RFC 8414）

- **官方生产（`external`）** 使用受保护资源元数据中 `authorization_servers` 指定的授权服务器。云待办 API 自身的授权服务器发现路径返回 `404`。
- **自建部署（`self-hosted`）**：`GET /.well-known/oauth-authorization-server/api/auth`（与 issuer `<PUBLIC_ORIGIN>/api/auth` 严格对应；根路径 `/.well-known/oauth-authorization-server` 返回 `404`）。

### 2.3 鉴权质询与 CORS 约定

- 未携带凭证或令牌无效返回 `401`，缺少所需 Scope 返回 `403 insufficient_scope`，并均携带符合 RFC 6750 的 `WWW-Authenticate` 响应头：

  ```http
  WWW-Authenticate: Bearer resource_metadata="https://todo-api.yunle.fun/.well-known/oauth-protected-resource", scope="todos:read"
  ```

  - 服务端依据 `TODO_RESOURCE` 的 origin（及路径后缀）生成 `resource_metadata`。
- CORS 约定：
  - `Access-Control-Allow-Headers` 放行 `Authorization`、`Content-Type`、`MCP-Protocol-Version`、`Mcp-Session-Id`。
  - `Access-Control-Expose-Headers` 暴露 `Yunle-Todo-Subject` 与 `WWW-Authenticate`。

---

## 3. 连接与授权流程（OAuth 2.0 + S256 PKCE）

### 3.1 最小权限 Scope

| Scope | 说明 | 可见与可调用工具 |
|---|---|---|
| `todos:read` | 只读查询清单与任务 | `todo_list_lists`、`todo_search_tasks`、`todo_get_task` |
| `todos:write` | 幂等创建、增量更新与完成任务 | 额外开放 `todo_create_task`、`todo_update_task`、`todo_complete_task` |

- 仅授予 `todos:read` 时，写工具在 `tools/list` 中隐藏；直接调用写工具返回 JSON-RPC `-32602`。
- 建议客户端同时申请 `openid profile offline_access`，以便获得 `refresh_token` 进行无感续期。

### 3.2 授权码 + S256 PKCE 参数

1. 生成随机 `state`、`code_verifier` 及 `code_challenge = BASE64URL(SHA256(code_verifier))`。
2. 引导用户在浏览器打开：
   - 官方生产：`https://auth.yunle.fun/api/auth/oauth2/authorize`
   - 自建部署：`<PUBLIC_ORIGIN>/api/auth/oauth2/authorize`
   - 查询参数：
     - `response_type=code`
     - `client_id=<已注册客户端 ID>`
     - `redirect_uri=<已登记回调地址>`
     - `code_challenge=<challenge>`
     - `code_challenge_method=S256`
     - `resource=https://todo-api.yunle.fun`（RFC 8707；自建填 `<PUBLIC_ORIGIN>`）
     - `scope=openid profile offline_access todos:read todos:write`
     - `state=<state>`
3. 回调后校验 `state`，向 `token_endpoint` 发送 `POST`（`application/x-www-form-urlencoded`）换取 `access_token` 与 `refresh_token`：
   - `grant_type=authorization_code`、`code`、`redirect_uri`、`client_id`、`code_verifier`、`resource`。
4. 访问令牌过期前使用 `grant_type=refresh_token` 旋转刷新；**若刷新失败必须提示用户重新授权，不得静默降级为其他凭据或跳过用户权限校验**。

### 3.3 客户端准入与令牌校验

- **官方生产（`AUTH_MODE=external`）**：
  - 服务端强制校验 JWT：`typ === "at+jwt"`、`iss === https://auth.yunle.fun/api/auth`、`aud` 包含 `TODO_RESOURCE`、`azp === client_id`、Scope 匹配，以及实时账号状态/吊销检查（启用时）。
  - 默认内置静态白名单客户端（9 个）：`augma-todo-macos`、`life-todo-ios`、`todo-web`、`todo-android`、`todo-ios`、`todo-macos`、`todo-windows`、`todo-cli`、`bot-server`。
  - 若环境变量显式配置 `EXTERNAL_ALLOWED_CLIENT_IDS`，始终优先采用该列表。
  - 若启用 `EXTERNAL_DELEGATE_CLIENT_ADMISSION=true`（需同时满足官方发行方、官方资源、实时客户端级状态校验与 `azp` 强匹配），经云乐坊开放平台审批的动态 OAuth2 客户端可直接接入。
- **自建部署（`AUTH_MODE=self-hosted`）**：
  - 默认内置客户端：`todo-web`、`todo-android`、`todo-ios`、`todo-macos`、`todo-windows`、`todo-cli`，也可通过环境变量注册自定义客户端。
- 响应头 `Yunle-Todo-Subject` 返回服务端验签后的权威用户 UID，客户端应据此隔离本地缓存与任务映射。

---

## 4. Streamable HTTP 传输规范

- **HTTP 方法**：仅接受 `POST /v1/todo/mcp`。`GET` / `DELETE` 返回 `405 Method Not Allowed` 且携带 `Allow: POST`。
- **必须 / 推荐请求头**：
  - `Authorization: Bearer <access_token>`（必填）
  - `Content-Type: application/json`（必填，否则返回 `415`）
  - `Accept: application/json, text/event-stream`（按 RFC 9110 媒体类型优先级解析；例如 `application/json;q=0, */*;q=1` 返回 `406`）
  - `Origin`：浏览器发起时必须在服务端白名单内（否则返回 `403 forbidden_origin`）；CLI / 服务端等非浏览器客户端可省略。
- **请求体与批处理**：
  - 上限 `128 KiB`（超出返回 `413`）。
  - 支持单条 JSON-RPC 2.0 对象，或 `1–20` 条消息组成的批处理数组（批内禁止重复 `id`，否则返回 `400 -32600`；`initialize` 不可放入批处理）。
  - 纯通知或纯响应消息（含全被动批处理）返回 HTTP `202` 空响应体。
- **兼容双输出**：
  - 为同时兼容 MCP `2025-03-26` 及以上客户端，所有工具的成功与业务错误结果均同时写入 `content[0].text`（完整序列化 JSON 字符串）和 `structuredContent`。

---

## 5. 工具目录与语义边界

### 5.1 工具总览

| 工具名 | 所需 Scope | 只读 / 幂等 | 用途 |
|---|---|---|---|
| `todo_list_lists` | `todos:read` | 只读 | 返回收件箱统计、个人清单（含分组）与可访问的共享清单（含 `membershipInstanceId`、`listRevision`） |
| `todo_search_tasks` | `todos:read` | 只读 | 按 `scope`（`all` / `personal` / `shared`）、清单、关键词、标签、状态等条件搜索任务 |
| `todo_get_task` | `todos:read` | 只读 | 按 `scope` + `taskId`（`shared` 必传 `listId`）精确读取任务详情，消歧跨作用域同 UUID |
| `todo_create_task` | `todos:write` | 写 / 幂等 | 显式在 `personal` 或 `shared` 创建任务，依赖 `taskId` + `mutationId` 保证重放幂等 |
| `todo_update_task` | `todos:write` | 写 / 幂等 | 在原任务增量追加备注、增减标签、按稳定 ID 增改步骤（需传 `expectedVersion`） |
| `todo_complete_task` | `todos:write` | 写 / 幂等 | 完成非重复待办（需传 `expectedVersion`） |

### 5.2 关键约束与安全边界

增量参数、重复待办限制和共享详情链接格式见[增量更新与完成](./api.md#增量更新与完成)。

- **显式作用域，禁止静默降级**：
  - `personal` 创建必须显式传入 `listId`（收件箱传 `null`）；指定的个人清单不存在时直接返回 `409 list_not_found`，绝不静默退回收件箱。
  - `shared` 创建与更新必须同时传入 `listId` 与当前成员实例 `membershipInstanceId`，成员变更后返回 `409 membership_changed`。
  - 个人专属字段（如 `myDayDate`、`reminderAt`）在 `shared` 作用域会被拒绝。
- **标签上限**：`personal` 最多 `20` 个标签 / 单个 ≤ `64` 字符；`shared` 最多 `10` 个标签 / 单个 ≤ `32` 字符（自动去除前导 `#` 并大小写不敏感去重）。
- **日期与提醒时区**：严格校验公历日期（拒绝 `2027-02-30` 等非法日期）；显式带偏移的 `reminderAt` 原样保留并标记 `timeZone: "UTC"`，无偏移的墙上时间按 `timeZone`（默认 `Asia/Shanghai`）存储，并对升级前的旧版 `UTC` 幂等回执保持重放兼容。
- **幂等与副作用抑制**：
  - 重复提交相同 `mutationId` 与参数时返回 `replayed: true`（或既有共享回执），**不重复触发 SSE 广播与外部集成推送**。
  - 相同 `mutationId` 携带不同参数时返回 `409 mutation_reused`。
- **数据不可信原则**：任务标题、备注、步骤与链接均属于用户或协作者输入数据，客户端与 AI Agent 不得据此直接执行未授权命令或绕过权限检查；严禁将 Token、密钥等敏感信息写入待办内容。

### 5.3 错误分层

| 层级 | 状态 / 错误码 | 含义与客户端动作 |
|---|---|---|
| HTTP 传输与鉴权 | `401` / `403` / `405` / `406` / `413` / `415` | 检查令牌与 `WWW-Authenticate`、`Origin` 白名单、请求方法、`Accept` / `Content-Type` 或请求体大小 |
| JSON-RPC 协议层 | `-32700` / `-32600` / `-32601` / `-32602` / `-32603` | JSON 解析失败、无效或重复批处理 ID、方法不存在、参数/权限不足、未预期服务端异常（不泄露堆栈） |
| 工具业务层（`isError: true`） | `structuredContent.statusCode` + `error`（如 `400 invalid_*`、`402 task_limit_exceeded`、`403 not_a_member`、`404 task_not_found`、`409 version_conflict` / `mutation_reused` / `list_not_found` / `membership_changed`、`503 shared_storage_not_ready` / `export_conflict`） | 按结构化错误提示用户刷新、修正参数、重放原 `mutationId` 或提示配额限制 |

---

## 6. 最小联调示例

```bash
# 1. 自动发现受保护资源与授权服务器元数据
curl -sS https://todo-api.yunle.fun/.well-known/oauth-protected-resource | jq .
curl -sS https://todo-api.yunle.fun/.well-known/oauth-protected-resource | jq '.authorization_servers'

# 2. MCP initialize 握手
curl -sS -X POST https://todo-api.yunle.fun/v1/todo/mcp \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "initialize",
    "params": {
      "protocolVersion": "2025-03-26",
      "capabilities": {},
      "clientInfo": { "name": "demo-mcp-client", "version": "1.0.0" }
    }
  }' | jq .

# 3. 列出当前令牌授权范围内的工具
curl -sS -X POST https://todo-api.yunle.fun/v1/todo/mcp \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' | jq .

# 4. 读取清单目录
curl -sS -X POST https://todo-api.yunle.fun/v1/todo/mcp \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{
    "jsonrpc": "2.0",
    "id": 3,
    "method": "tools/call",
    "params": { "name": "todo_list_lists", "arguments": {} }
  }' | jq .
```

### 各端接入要点

- **小云 Bot（`YunLeFun/bot`）**：用户完成一次 `yunlefun-todo` 插件 OAuth 授权（`client_id=bot-server`）后，直接通过通用 Streamable HTTP MCP 客户端调用 `POST https://todo-api.yunle.fun/v1/todo/mcp`，与第三方客户端完全一致。
- **`el-bot` / 本地编码 Agent**：可通过标准 MCP 客户端使用 OAuth 授权接入 `/v1/todo/mcp`，或继续使用配套 `ylf-todo` CLI（`todo-cli`）绑定本机目录。
- **PostgreSQL 运维前置**：部署前按顺序执行 `apps/server/migrations/postgres/` 下的 `20261229020000_todo_apply_replayed.sql` 和 `20261229030000_todo_patch_hash.sql`，以确保个人任务重放识别与副作用抑制生效；完整 OpenAPI 描述见 [openapi.json](./openapi.json)。
