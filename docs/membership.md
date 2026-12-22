# 云待办会员与普通用户权益设计规范

本文档定义云待办（`todo.yunle.fun`）在官方云乐坊账号体系下的**普通用户**、**云乐坊会员**及**自建部署（`self-hosted`）**之间的权益边界、存储计量规则与友好降级契约。

---

## 1. 核心原则

1. **核心生产力与数据主权永久免费**：离线使用、Web / iOS / macOS / Android 四端同步、本地与浏览器提醒、轻量标签、自定义重复任务、图片附件、桌面小组件、JSON 导入导出均对普通用户免费开放。
2. **待办文本不计入云盘空间**：待办标题、备注、子步骤、清单与分组结构化数据存储在待办数据库中，**不占用云盘配额**；云盘配额仅统计实际存入对象存储（COS）的附件字节数，并与云乐坊其他应用共享同一份全站云盘容量池。
3. **单一简洁防滥用上限**：除共享云盘容量外，普通用户仅设置一项「**待办总条数最多 2,000 条（含已完成，不含已删除）**」的防滥用上限；清单数与分组数不设商业限制，删除无用待办或使用「一键清理已完成」即可释放名额。
4. **离线优先与友好降级**：
   - 超限仅拦截「新建待办（`version === 0`）」与导入中的超额新待办；**编辑、完成、取消完成、删除（`version > 0`）、导出均永远放行**。
   - 会员到期后不删除任何存量数据或附件：超额待办继续可读可改可完成可删，超额云盘附件继续可下载可删除（仅暂停新建/新传）。
   - 四端同步队列（Web / iOS / macOS / Android）遇到 `402 task_limit_exceeded` 时**保留本地草稿与待发送队列**（列表中展示「仅本地暂存」提示），不丢数据也不卡死后续删除释放名额操作。
5. **自建模式默认解锁，会员智能添加除外**：`AUTH_MODE=self-hosted` 以及未接入商业会员校验的自建 `external` 部署，默认返回 `tier = "self_hosted"`，智能添加要求真实会员身份，其他已配置功能不受商业权益限制。

---

## 2. 权益对照表（v1）

| 权益维度 | 普通用户（免费基础版） | 云乐坊会员（全站通用） | 自建部署（`self-hosted`） |
| :--- | :--- | :--- | :--- |
| **基础能力与跨端同步** | 离线使用、Web / iOS / macOS / Android 同步、提醒、轻量标签、自定义重复任务、桌面小组件、JSON 导入导出 | 同左 | 全功能解锁 |
| **待办条数上限（含已完成）** | **2,000 条**（防滥用；支持一键清理已完成释放名额） | **不限** | **不限**（可通过 `TODO_FREE_MAX_TASKS` 配置） |
| **清单 / 清单分组 / 子步骤** | **不限** | **不限** | **不限** |
| **云乐坊共享云盘容量** | 对齐主站动态下发（默认 **100 MiB**，与云乐坊其他 App 共享额度） | 对齐主站动态下发（默认 **1 GiB** + 扩容/赠送叠加，全站共享） | 由实例 `TODO_ATTACHMENT_*` 或外部账本配置 |
| **待办图片附件** | 单图上限 **10 MiB**、每任务 **20 张**（受共享云盘余额约束） | 同左 | 同左 |
| **智能添加** | 不可用 | 五端原生可用（支持文本与识图添加）：Apple 本机识别与 OCR 不上传云端，云端识别按部署配置执行，详见[智能添加](api.md#会员智能添加) | 不可用 |
| **微软 To Do 搬家** | **Web 端短效只读授权并可重复单向搬家（免费、自动去重；默认不勾选已完成、受 2,000 条防滥用上限校验）** | 在免费单向搬家基础上，额外开放**搬家时无状态一次性图片附件转存云盘**（不保存微软刷新令牌） | 已配置即全开放 |
| **Dot. 墨水屏** | Web 配置保存、实时预览、**手动推送（默认 60 秒冷却）** | 任一端提交云端变更后**自动推送**（含微软托管导入后的变更） | 已配置即全开放 |

---

## 3. 服务端契约与降级策略

### 3.1 统一权益接口：`GET /v1/todos/entitlements`

- 鉴权：`todos:read`；支持 `?refresh=1` 强制绕过短期缓存向主站实时刷新会员状态。
- 关键响应字段：
  - `tier`: `'self_hosted' | 'member' | 'free'`
  - `membershipActive`: `boolean`
  - `membershipStatus`: `'not_applicable' | 'active' | 'inactive' | 'unavailable'`
  - `limits.maxTasks`: `number | null`（普通用户默认 `2000`，会员/自建/上游不可用时为 `null`）
  - `features`: `microsoftManagedSync`、`microsoftAttachmentImport`、`dotAutoPush`、`dotManualPush`、`dotManualPushCooldownSeconds`
  - `smartAddImage`: `{ enabled: boolean, maxImageBytes: number }`（云端识图可用状态与单图字节上限；客户端按 `enabled === true` fail-closed 启用云端图片直传）
  - `usage`: `{ activeTasks, totalLiveTasks, totalLiveLists }`
  - `attachments`: `{ enabled, maxUploadBytes, maxPerTask, quotaUnavailable?, quota: { quotaBytes, usedBytes, todoUsedBytes, externalUsedBytes, reservedBytes, availableBytes, isOverQuota } | null }`

### 3.2 上游不可用（`membershipStatus === 'unavailable'`）策略

- **绝不把上游异常静默降级为普通用户**。
- 涉及强会员鉴权或计费的操作（`/v1/todos/attachments/quota`、`/presign`、`/v1/integrations/microsoft-todo/connect`、`/callback`、`/sync`、`/transfer-attachments`）**fail-closed 返回 `503`**。
- 日常待办写入（`/v1/todos/mutations`、`/import/*`）在会员状态无法确认时**对 2,000 条防滥用上限 fail-open 放行**，避免主站状态服务抖动影响普通用户新建待办。
- 批量清理已完成待办（`POST /v1/todos/completed/cleanup`）永远放行，不触发 `402` 商业拦截；删除写墓碑但不写入个人幂等回执表，关联附件在同一事务内标记删除并异步回收 COS 对象。
- Dot. 后台自动推送在无法确认会员状态时静默跳过，不污染集成配置错误状态；手动推送冷却结合内存映射与数据库持久化 `lastPushedAt` 跨重启生效。

### 3.3 内部存储用量聚合：`GET /internal/storage/usage?uid=<uid>`

- 供云乐坊主站实时汇总用户在各应用的共享云盘已用空间。
- 鉴权：使用与主站配额接口共享的 `TODO_ATTACHMENT_QUOTA_SECRET`（`Authorization: Bearer <secret>`，常时间比较）。
- 行为：先尽力清理该用户的待删 COS 对象队列，再返回 `{ uid, usedBytes, reservedBytes }`（未开启或无附件记录时返回 `0`）。

### 3.4 数据库索引与升级引导

- PostgreSQL 通过部分索引 `idx_todo_sync_records_live_tasks` (`(uid) WHERE kind = 'task' AND deleted_at IS NULL`) 加速 2,000 条计数查询。
- 个人同步幂等回执保留策略：PostgreSQL `todo_sync.mutations` 与 SQLite/D1 `todo_mutations` 统一保留最近 **30 天**且单用户最多保留最新 **2,000 条**回执，在每次写入时自动裁剪；PostgreSQL 新写入回执使用 SHA-256 哈希对象存储 `request`（并向后兼容比对存量 `array` 格式旧回执）。
- Web 端通过 `/runtime-config.json`（及构建期 `VITE_TODO_MEMBERSHIP_URL`）接收 `membershipUrl`，官方默认 `https://www.yunle.fun/pricing`，自建模式默认不展示外部商业链接；iOS 与 macOS 原生端遵循 App Store / Mac App Store 审核规范（Guideline 3.1.1 / 3.1.3），仅展示账号状态、配额进度与中性链接，不展示任何站外购买或定价引导。

### 3.5 环境变量配置

- `TODO_ENFORCE_MEMBERSHIP`：是否开启会员权益限制（`self-hosted` 默认 `false`；`external` 在配置了 `TODO_MEMBERSHIP_AUTHORITY_URL`、`EXTERNAL_ACCOUNT_STATUS_URL` 或 `TODO_ATTACHMENT_QUOTA_URL` 时默认 `true`）。
- `TODO_MEMBERSHIP_AUTHORITY_URL` / `TODO_MEMBERSHIP_AUTHORITY_SECRET`：接入云乐坊 `main-api` 的会员权威端点（推荐使用规范端点 `http://yunlefun-main-api:3816/internal/v1/finance/membership-authority` 与 `membership-authority/v1` 协议，同时向后兼容 `/internal/v1/finance/storage-membership` 的 `file-quota-membership/v1` 协议；分别兼容别名 `STORAGE_MEMBERSHIP_NATIVE_URL` 与 `TODO_MEMBERSHIP_NATIVE_TOKEN` / `STORAGE_MEMBERSHIP_NATIVE_TOKEN`，令牌需至少 32 字符）。
- `TODO_FREE_MAX_TASKS`：普通用户待办总条数上限（含已完成，不含已删除），默认 `2000`（设为 `0` 可关闭数量限制；兼容旧变量 `TODO_FREE_MAX_ACTIVE_TASKS`）。
- `TODO_DOT_FREE_MANUAL_PUSH_COOLDOWN_SECONDS`：普通用户 Dot. 墨水屏手动推送冷却秒数，默认 `60`。
- `TODO_MEMBERSHIP_URL`：会员升级说明页地址（官方 `external` 默认 `https://www.yunle.fun/pricing`，自建实例默认留空不下发）。

### 3.6 共享项目清单实例级运维防滥用上限（全员与自建统一）

共享项目清单（`/v1/shared-lists/*`）在试点期不区分会员商业拦截（不触发 `402`），而是统一适用部署级防滥用运维上限（超出返回 `409`）：

- `TODO_SHARED_MAX_OWNED_LISTS`：单用户可创建的活跃共享清单上限，默认 `20`。
- `TODO_SHARED_MAX_JOINED_LISTS`：单用户可参与的活跃共享清单上限（含自己创建），默认 `50`。
- `TODO_SHARED_MAX_MEMBERS_PER_LIST`：单个共享清单活跃成员上限，默认 `20`。
- `TODO_SHARED_MAX_TASKS_PER_LIST`：单个共享清单存活待办上限，默认 `300`。
- `TODO_SHARED_MAX_ACTIVE_INVITES_PER_LIST`：单个共享清单有效未撤销未过期邀请链接上限，默认 `5`。

编辑、完成/重开、删除待办、退出清单与撤销邀请始终放行，不受上述上限影响。

#### 存储保留与清理策略

- **活跃清单幂等回执窗口**：`shared_mutations` 幂等回执保留最近 **7 天**（且单清单最多保留最近 `2,000` 条回执），在每次成功写入时在事务内自动裁剪。
- **活跃清单历史墓碑与无效记录裁剪**：
  - `shared_tasks` 已删除任务墓碑保留 **30 天**且单清单最多保留最近 `1,000` 条，避免 `deleted` 状态与冲突提示立即丢失，同时防止反复删改造成墓碑无限增长。
  - `shared_list_invites` 已撤销、已过期或已用尽的无效邀请保留 **30 天**（单清单最多保留最近 `100` 条），以便协作者打开旧链接时获得明确原因提示。
  - `shared_list_members` 已退出/被移除记录保留 **90 天**（单清单最多保留最近 `200` 条）。
- **解散清单即时清理**：当清单发起人解散共享清单时，服务端在同一事务内保留轻量的已删除清单墓碑记录（维持 `403 not_a_member` 与 `409 list_id_conflict` 语义），并**立即物理删除**该清单关联的所有 `shared_tasks` 任务正文、`shared_mutations` 幂等回执与 `shared_list_invites` 邀请记录，避免已解散清单持续占用存储。
