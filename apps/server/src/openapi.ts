export interface BuildOpenApiSpecOptions {
  serverUrl?: string
  authOrigin?: string
}

const DEFAULT_SERVER_URL = 'https://todo-api.yunle.fun'
const DEFAULT_AUTH_ORIGIN = 'https://auth.yunle.fun'
export const SCALAR_SCRIPT_URL = 'https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.87.0/dist/browser/standalone.js'
export const SCALAR_SCRIPT_INTEGRITY = 'sha384-+sgZYb2eSTs2GLw3iFI0qYbCoogQntMNTpDj7r+JdL53zyrzVGjlh2zhF9SPmc7M'

function normalizeOrigin(raw: string | undefined, fallback: string): string {
  const trimmed = raw?.trim()
  if (trimmed === '/')
    return '/'
  const normalized = trimmed?.replace(/\/+$/, '')
  return normalized || fallback
}

/**
 * Build an OpenAPI 3.1.0 specification describing the YunLeFun Todo Sync HTTP protocol and OAuth2 security scheme.
 */
export function buildOpenApiSpec(options: BuildOpenApiSpecOptions = {}): Record<string, unknown> {
  const serverUrl = normalizeOrigin(options.serverUrl, DEFAULT_SERVER_URL)
  const authOrigin = normalizeOrigin(options.authOrigin, DEFAULT_AUTH_ORIGIN)

  const subjectHeaderRef = {
    'Yunle-Todo-Subject': {
      $ref: '#/components/headers/YunleTodoSubject',
    },
  }

  const standardAuthErrors = {
    401: {
      description: '缺少或无效的 Bearer 访问令牌（或未授权客户端）',
      content: {
        'application/json': {
          schema: { $ref: '#/components/schemas/ErrorResponse' },
        },
      },
    },
    403: {
      description: 'Scope 不足或账号未准入/已停用',
      content: {
        'application/json': {
          schema: { $ref: '#/components/schemas/ErrorResponse' },
        },
      },
    },
    503: {
      description: '上游 JWKS / 账号状态 / 数据库暂不可用（可退避重试）',
      content: {
        'application/json': {
          schema: { $ref: '#/components/schemas/ErrorResponse' },
        },
      },
    },
  }

  return {
    openapi: '3.1.0',
    info: {
      title: '云乐坊待办同步 API（YunLeFun Todo Sync）',
      version: '1.0.0',
      description: [
        '离线优先跨端待办增量同步、幂等变更、批量迁移导入与全量备份导出协议。所有客户端通过 OAuth2 S256 PKCE 换取短效 `at+jwt` 资源令牌（官方生产 300 秒、自建模式 900 秒，以响应 `expires_in` 为准）并按 `Yunle-Todo-Subject` 隔离本地数据分区。',
        '',
        '模拟测试账号的移除和数据清理仅限统一管理后台，公开同步 API 与五端客户端均不提供该操作。',
        '',
        '相关入口：[Web 客户端 (todo.yunle.fun)](https://todo.yunle.fun) · [云乐坊开发者文档](https://docs.yunle.fun/apps/todo) · [GitHub 仓库 (YunLeFun/todo)](https://github.com/YunLeFun/todo) · [自建部署指南](https://github.com/YunLeFun/todo/blob/main/docs/self-hosting.md)',
        '',
        '交互调试提示：在 Scalar 页面调试受保护接口时，请直接粘贴已签发的 `at+jwt` Bearer 访问令牌（`bearerAuth`）；OAuth2 授权码流程须使用已登记的回调地址、S256 PKCE 与对应 `resource` 参数。',
      ].join('\n'),
    },
    externalDocs: {
      description: '云乐坊开发者文档 · 云待办同步 API 接入指南',
      url: 'https://docs.yunle.fun/apps/todo',
    },
    servers: [
      {
        url: serverUrl,
        description: serverUrl === '/'
          ? 'Current Todo Sync API Origin (same-origin)'
          : 'Todo Sync API Origin',
      },
    ],
    tags: [
      { name: 'System', description: '健康检查与规范发现' },
      { name: 'Sync', description: '增量同步与备份导出' },
      { name: 'Mutations', description: '版本乐观锁与幂等写入' },
      { name: 'Attachments', description: 'COS 预签名图片附件直传与配额控制' },
      { name: 'Import', description: '批量迁移导入（预览与原子写入）' },
      { name: 'Integrations', description: '外部设备推送（如 Dot. 墨水屏）与第三方待办集成（Microsoft To Do）' },
      { name: 'SharedLists', description: '多人协作共享项目清单（独立分区与快照协议）' },
      { name: 'MCP', description: 'Remote MCP Streamable HTTP 协议入口（OAuth2 Bearer）' },
    ],
    paths: {
      '/health': {
        get: {
          tags: ['System'],
          summary: '服务健康检查',
          operationId: 'getHealth',
          responses: {
            200: {
              description: '服务正常',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/HealthResponse' },
                },
              },
            },
          },
        },
      },
      '/healthz': {
        get: {
          tags: ['System'],
          summary: 'Kubernetes / Docker 健康检查探针',
          operationId: 'getHealthz',
          responses: {
            200: {
              description: '服务正常',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/HealthResponse' },
                },
              },
            },
          },
        },
      },
      '/openapi.json': {
        get: {
          tags: ['System'],
          summary: '获取实时 OpenAPI 3.1.0 规范文档',
          operationId: 'getOpenApiSpec',
          responses: {
            200: {
              description: 'OpenAPI 3.1.0 JSON 规范',
              content: {
                'application/json': {
                  schema: { type: 'object' },
                },
              },
            },
          },
        },
      },
      '/docs': {
        get: {
          tags: ['System'],
          summary: '交互式 API 文档（Scalar API Reference）',
          operationId: 'getInteractiveDocs',
          responses: {
            200: {
              description: '基于 /openapi.json 渲染的交互式 HTML 文档页',
              content: {
                'text/html': {
                  schema: { type: 'string' },
                },
              },
            },
          },
        },
      },
      '/v1/todos/sync': {
        post: {
          tags: ['Sync'],
          summary: '提交个人清单排序并拉取增量',
          operationId: 'syncSidebar',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:read', 'todos:write'],
            },
          ],
          parameters: ['cursor', 'limit', 'sidebar'].map(name => ({
            name,
            in: 'query',
            schema: { type: 'string', pattern: '^[0-9]+$' },
          })),
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['token', 'moved', 'order'],
                  properties: {
                    token: { type: 'string', pattern: '^[A-Za-z0-9_-]{8,80}$' },
                    moved: {
                      type: 'array',
                      items: { type: 'string' },
                    },
                    order: { $ref: '#/components/schemas/SidebarOrder' },
                  },
                },
              },
            },
          },
          responses: {
            200: {
              description: '同步结果与权威排序',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/SyncPage' },
                },
              },
            },
            default: {
              description: '排序格式、授权或存储错误',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
          },
        },
        get: {
          tags: ['Sync'],
          summary: '按游标增量拉取清单、待办与墓碑删除记录',
          operationId: 'syncTodos',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:read'],
            },
          ],
          parameters: [
            {
              name: 'sidebar',
              in: 'query',
              description: '本地清单排序版本',
              schema: { type: 'string', pattern: '^[0-9]{1,15}$' },
            },
            {
              name: 'cursor',
              in: 'query',
              required: false,
              description: '64 位有符号非负整数游标字符串（`0`–`9223372036854775807`，首次拉取传 `"0"`；纯数字串的前导零会被规范化，不得含空白或重复传参）',
              schema: { type: 'string', pattern: '^\\d{1,19}$', default: '0' },
            },
            {
              name: 'limit',
              in: 'query',
              required: false,
              description: '单页返回条数（`1`–`100`，默认 `50`；禁止前导零、空白或重复传参）',
              schema: {
                type: 'integer',
                minimum: 1,
                maximum: 100,
                default: 50,
              },
            },
          ],
          responses: {
            200: {
              description: '增量分页结果（客户端应在同一本地事务中持久化 records 与新 cursor）',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/SyncPage' },
                },
              },
            },
            400: {
              description: '非法 cursor 或 limit 参数',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            ...standardAuthErrors,
          },
        },
      },
      '/v1/todos/events': {
        get: {
          tags: ['Sync'],
          summary: '订阅前台实时变更通知流（Server-Sent Events）',
          description: '建立单连接 SSE 流，连接成功时先推送 `connected` 事件；同账号其他在线端提交变更或批量导入后推送 `todos_changed` 事件，清单排序变化时推送携带 sidebarRevision 的 `sidebar_changed`，共享清单成员发生变更时推送无载荷的 `shared_lists_changed` 事件，提示客户端按需拉取最新数据。客户端应在无状态/无事件支持环境下自动退避降级为前景聚焦与定时刷新。',
          operationId: 'subscribeTodoEvents',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:read'],
            },
          ],
          responses: {
            200: {
              description: 'SSE 实时事件流（`event: connected` / `event: todos_changed` / `event: sidebar_changed` / `event: shared_lists_changed`）。服务端默认每 10 秒发送 `: ping` 心跳注释，客户端应忽略注释。',
              headers: subjectHeaderRef,
              content: {
                'text/event-stream': {
                  schema: { type: 'string' },
                },
              },
            },
            ...standardAuthErrors,
          },
        },
      },
      '/v1/todos/mutations': {
        post: {
          tags: ['Mutations'],
          summary: '幂等写入单条清单或待办变更（新建 / 更新 / 墓碑删除）',
          operationId: 'applyTodoMutation',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:write'],
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/MutationRequest' },
              },
            },
          },
          responses: {
            200: {
              description: '写入成功或幂等重放命中原回执',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/MutationSuccessResponse' },
                },
              },
            },
            400: {
              description: '请求格式或字段校验失败',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            402: {
              description: '普通用户待办条数已达上限（含已完成，`task_limit_exceeded`）',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            409: {
              description: '业务或并发冲突（`version_conflict` / `mutation_reused` / `list_not_found` / `list_not_empty`）',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/MutationConflictResponse' },
                },
              },
            },
            413: {
              description: '请求体超出 128 KiB 或单条 JSON 负载超出 64 KiB 上限',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            ...standardAuthErrors,
          },
        },
      },
      '/v1/todos/import/preview': {
        post: {
          tags: ['Import'],
          summary: '预检批量迁移记录（只读，不写入数据库）',
          operationId: 'previewTodoImport',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:write'],
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ImportRequest' },
              },
            },
          },
          responses: {
            200: {
              description: '逐条返回可导入状态预测（列表优先检查）',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ImportResponse' },
                },
              },
            },
            400: {
              description: '导入批次不合法或包含重复 id / mutationId',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            413: {
              description: '单条或整批导入负载超出大小限制（单条 60,000 B，整批 90,000 B）',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            ...standardAuthErrors,
          },
        },
      },
      '/v1/todos/import/apply': {
        post: {
          tags: ['Import'],
          summary: '事务化写入批量迁移记录（lists-first，最多 50 条）',
          operationId: 'applyTodoImport',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:write'],
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ImportRequest' },
              },
            },
          },
          responses: {
            200: {
              description: '逐条返回实际导入结果（`created` / `existing` / `conflict` / `deleted` / `missing_list` / `limit_exceeded`）',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ImportResponse' },
                },
              },
            },
            400: {
              description: '导入批次不合法或包含重复 id / mutationId',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            413: {
              description: '单条或整批导入负载超出大小限制',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            ...standardAuthErrors,
          },
        },
      },
      '/v1/todos/completed/cleanup': {
        post: {
          tags: ['Sync'],
          summary: '按完成时间批量预览或清理已完成待办',
          description: '免费与超限用户永远放行（不触发 402）。删除写墓碑但不写入个人幂等回执表；非 dryRun 且存在删除记录时合并触发 1 次 SSE 与外部集成推送，并异步清理关联 COS 附件。',
          operationId: 'cleanupCompletedTodos',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:write'],
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/CompletedCleanupRequest' },
              },
            },
          },
          responses: {
            200: {
              description: '预览或本批次清理结果',
              headers: {
                ...subjectHeaderRef,
              },
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/CompletedCleanupResponse' },
                },
              },
            },
            400: {
              description: '请求体 JSON 或参数非法（`invalid_cleanup`、`invalid_json`）',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            413: {
              description: '请求体超过 8,192 字节',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            ...standardAuthErrors,
            503: {
              description: '存储后端不支持批量清理（`cleanup_unavailable`）或数据库尚未完成迁移',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
          },
        },
      },
      '/v1/todos/export': {
        get: {
          tags: ['Sync'],
          summary: '导出当前账号全部存活清单与待办的 JSON 快照',
          operationId: 'exportTodos',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:read'],
            },
          ],
          responses: {
            200: {
              description: '全量 JSON 备份快照',
              headers: {
                ...subjectHeaderRef,
                'Content-Disposition': {
                  $ref: '#/components/headers/ContentDisposition',
                },
              },
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ExportSnapshot' },
                },
              },
            },
            ...standardAuthErrors,
            503: {
              description: '快照并发冲突（`export_conflict`，附带 `Retry-After`）或上游 JWKS / 账号状态 / 数据库暂不可用',
              headers: {
                'Retry-After': {
                  $ref: '#/components/headers/RetryAfter',
                },
              },
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
          },
        },
      },
      '/v1/integrations': {
        get: {
          tags: ['Integrations'],
          summary: '列出当前账号可用的集成提供方与已保存配置',
          operationId: 'listIntegrations',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:read'],
            },
          ],
          responses: {
            200: {
              description: '已配置集成列表（脱敏，不返回明文密钥）',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/IntegrationsListResponse' },
                },
              },
            },
            ...standardAuthErrors,
          },
        },
      },
      '/v1/integrations/{provider}': {
        parameters: [
          {
            name: 'provider',
            in: 'path',
            required: true,
            description: '集成提供方 ID（如 `dot_text_api`）',
            schema: { type: 'string', example: 'dot_text_api' },
          },
        ],
        put: {
          tags: ['Integrations'],
          summary: '创建或更新指定外部集成配置（密钥服务端加密存储）',
          operationId: 'upsertIntegration',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:write'],
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/UpsertIntegrationRequest' },
              },
            },
          },
          responses: {
            200: {
              description: '保存成功，返回脱敏后的集成配置',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/UpsertIntegrationResponse' },
                },
              },
            },
            400: {
              description: '配置字段或密钥格式不合法',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            404: {
              description: '未知的集成提供方',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            ...standardAuthErrors,
          },
        },
        delete: {
          tags: ['Integrations'],
          summary: '删除指定外部集成配置及已保存密钥',
          operationId: 'deleteIntegration',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:write'],
            },
          ],
          responses: {
            200: {
              description: '已移除集成配置',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['ok'],
                    properties: {
                      ok: { type: 'boolean', const: true },
                    },
                  },
                },
              },
            },
            404: {
              description: '未知的集成提供方',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            ...standardAuthErrors,
          },
        },
      },
      '/v1/integrations/{provider}/push': {
        parameters: [
          {
            name: 'provider',
            in: 'path',
            required: true,
            description: '集成提供方 ID（如 `dot_text_api`）',
            schema: { type: 'string', example: 'dot_text_api' },
          },
        ],
        post: {
          tags: ['Integrations'],
          summary: '立即测试推送或预览集成渲染卡片',
          operationId: 'pushIntegration',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:write'],
            },
          ],
          requestBody: {
            required: false,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/PushIntegrationRequest' },
              },
            },
          },
          responses: {
            200: {
              description: '执行结果（包含 `ok`、`message` 及卡片 `preview`）',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/PushIntegrationResponse' },
                },
              },
            },
            400: {
              description: '参数不合法或尚未配置密钥/设备',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            404: {
              description: '未知的集成提供方',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            ...standardAuthErrors,
          },
        },
      },
      '/v1/integrations/microsoft-todo/status': {
        get: {
          tags: ['Integrations'],
          summary: '查询当前账号的微软 To Do 集成状态',
          operationId: 'getMicrosoftTodoStatus',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:read'],
            },
          ],
          responses: {
            200: {
              description: '当前服务端微软集成启用状态、绑定状态与最近同步摘要',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/MicrosoftTodoStatus' },
                },
              },
            },
            ...standardAuthErrors,
          },
        },
      },
      '/v1/integrations/microsoft-todo/connect': {
        post: {
          tags: ['Integrations'],
          summary: '发起微软 To Do OAuth2 只读授权绑定',
          operationId: 'connectMicrosoftTodo',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:write'],
            },
          ],
          requestBody: {
            required: false,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/MicrosoftTodoConnectRequest' },
              },
            },
          },
          responses: {
            200: {
              description: '返回可打开的微软登录授权 URL',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/MicrosoftTodoConnectResponse' },
                },
              },
            },
            400: {
              description: '请求参数或 returnTo 地址无效',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            402: {
              description: '当前账号未开通云乐坊会员托管同步权益（`membership_required`）',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            501: {
              description: '服务端未开启微软 To Do 同步集成',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            ...standardAuthErrors,
            503: {
              description: '认证或会员状态服务暂不可用（`auth_unavailable` / `entitlements_unavailable`）',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
          },
        },
      },
      '/v1/integrations/microsoft-todo/sync': {
        post: {
          tags: ['Integrations'],
          summary: '一键将微软 To Do 新增待办增量同步至当前云乐坊账号',
          operationId: 'syncMicrosoftTodo',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:write'],
            },
          ],
          requestBody: {
            required: false,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    includeCompleted: { type: 'boolean' },
                  },
                },
              },
            },
          },
          responses: {
            200: {
              description: '增量同步结果摘要',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/MicrosoftTodoSyncSummary' },
                },
              },
            },
            402: {
              description: '当前账号未开通云乐坊会员托管同步权益（`membership_required`）',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            409: {
              description: '尚未绑定或微软授权已过期（`microsoft_not_connected` / `microsoft_reauth_required`）',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            501: {
              description: '服务端未开启微软 To Do 同步集成',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            ...standardAuthErrors,
            503: {
              description: '认证或会员状态服务暂不可用（`auth_unavailable` / `entitlements_unavailable`）',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
          },
        },
      },
      '/v1/integrations/microsoft-todo/preferences': {
        patch: {
          tags: ['Integrations'],
          summary: '更新微软 To Do 同步偏好设置',
          operationId: 'updateMicrosoftTodoPreferences',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:write'],
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['includeCompleted'],
                  properties: {
                    includeCompleted: { type: 'boolean' },
                  },
                },
              },
            },
          },
          responses: {
            200: {
              description: '更新后的集成状态',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/MicrosoftTodoStatus' },
                },
              },
            },
            501: {
              description: '服务端未开启微软 To Do 同步集成',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            ...standardAuthErrors,
          },
        },
      },
      '/v1/integrations/microsoft-todo/transfer-attachments': {
        post: {
          tags: ['Integrations'],
          summary: '使用短时内存令牌将微软 To Do 任务图片附件无状态转存至云盘（COS）',
          operationId: 'transferMicrosoftTodoAttachments',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:write'],
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/MicrosoftAttachmentTransferRequest' },
              },
            },
          },
          responses: {
            200: {
              description: '附件转存结果与逐项未迁入报告',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/MicrosoftAttachmentTransferReport' },
                },
              },
            },
            400: {
              description: '请求参数或令牌格式无效',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            402: {
              description: '当前账号未开通微软图片附件转存权益（`membership_required`）',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            501: {
              description: '服务端未启用图片附件云端存储',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            ...standardAuthErrors,
            503: {
              description: '认证或会员状态服务暂不可用（`auth_unavailable` / `entitlements_unavailable`）',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
          },
        },
      },
      '/v1/integrations/microsoft-todo/repair-timestamps': {
        post: {
          tags: ['Integrations'],
          summary: '使用短时内存令牌无损回填已导入微软 To Do 任务的创建/修改时间',
          description: '免费开放（无会员门禁）。服务端使用短时只读 Graph 访问令牌读取清单任务时间，自行派生主 ID、旧 CLI 稳定 ID 及存活的重导代数 ID（`:r1`、`:r2`…），仅推进 `change_seq` 不递增 `version`：`createdAt` 仅在为空时写入，`updatedAt` 仅在 `version === 1` 时修正，墓碑任务与无变更任务保持跳过。',
          operationId: 'repairMicrosoftTodoTimestamps',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:write'],
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/MicrosoftTimestampRepairRequest' },
              },
            },
          },
          responses: {
            200: {
              description: '时间戳无损回填结果',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/MicrosoftTimestampRepairReport' },
                },
              },
            },
            400: {
              description: '请求参数或令牌格式无效',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            501: {
              description: '当前存储后端不支持时间戳回填',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            ...standardAuthErrors,
          },
        },
      },
      '/v1/integrations/microsoft-todo': {
        delete: {
          tags: ['Integrations'],
          summary: '断开当前账号的微软 To Do 连接并销毁已存储令牌',
          operationId: 'disconnectMicrosoftTodo',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:write'],
            },
          ],
          responses: {
            200: {
              description: '已断开连接',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['ok'],
                    properties: {
                      ok: { type: 'boolean', const: true },
                    },
                  },
                },
              },
            },
            501: {
              description: '服务端未开启微软 To Do 同步集成',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            ...standardAuthErrors,
          },
        },
      },
      '/v1/todos/smart-add': {
        post: {
          tags: ['Sync'],
          summary: '会员通过文字或图片识别生成待办草稿，不写入待办',
          operationId: 'suggestTodoDrafts',
          description: '支持纯文本（请求体上限 16 KiB）或 JPEG 内联图片识图（可选附带补充说明，解码上限 1 MiB、最高 4096×4096 像素、请求体上限 1.5 MB）。点数模式需使用云待办官方客户端并必填小写 UUID requestId 保证幂等；直连模式 requestId 可选。',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:write'],
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  oneOf: [
                    {
                      type: 'object',
                      additionalProperties: false,
                      required: ['text', 'today'],
                      properties: {
                        text: {
                          type: 'string',
                          minLength: 1,
                          maxLength: 2000,
                          description: '自然语言待办描述（须含至少 1 个非空白字符）',
                        },
                        today: { type: 'string', format: 'date' },
                        requestId: { type: 'string', format: 'uuid', description: '点数模式必填，同一次识别使用同一个小写 UUID 保证幂等（直连模式可选）' },
                        maxMicroPoints: { type: 'integer', minimum: 1, description: '可选（向后兼容旧客户端），若传入须与当前策略上限一致，1000 单位为 1 点' },
                      },
                    },
                    {
                      type: 'object',
                      additionalProperties: false,
                      required: ['image', 'today'],
                      properties: {
                        image: { type: 'string', pattern: '^data:image/jpeg;base64,', description: '内联 Base64 JPEG 图片 Data URL（解码后 32 B ~ 1 MiB，尺寸 ≤ 4096×4096 且总像素 ≤ 16,777,216）' },
                        text: { type: 'string', maxLength: 2000, description: '可选，针对图片内容的补充说明' },
                        today: { type: 'string', format: 'date' },
                        requestId: { type: 'string', format: 'uuid', description: '点数模式必填，同一次识别使用同一个小写 UUID 保证幂等（直连模式可选）' },
                        maxMicroPoints: { type: 'integer', minimum: 1, description: '可选（向后兼容旧客户端），若传入须与当前策略上限一致，1000 单位为 1 点' },
                      },
                    },
                  ],
                },
              },
            },
          },
          responses: {
            200: {
              description: '待确认的个人待办，未知日期和时间为空字符串',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['tasks'],
                    properties: {
                      chargedMicroPoints: { type: 'integer', minimum: 0 },
                      operationId: { type: 'string' },
                      tasks: {
                        type: 'array',
                        minItems: 1,
                        maxItems: 20,
                        items: {
                          type: 'object',
                          required: ['title', 'date', 'time', 'important'],
                          properties: {
                            title: { type: 'string', maxLength: 200 },
                            date: { type: 'string' },
                            time: { type: 'string' },
                            important: { type: 'boolean' },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
            400: {
              description: '输入无效（含非法 JSON、未知字段、无效日期、非 JPEG 或超尺寸图片）',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            413: {
              description: '请求体过大（纯文本超出 16 KiB 或识图超出 1.5 MB）',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            429: {
              description: '请求过于频繁（同账号正在识别或处于 10 秒冷却期）',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            502: {
              description: '直连模型识别失败或结果不合法',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            ...standardAuthErrors,
            402: {
              description: 'AI 点数不足',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            409: {
              description: '请求已处理或渠道变更',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            422: {
              description: '识别结果无效，未扣点',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            403: {
              description: '需要会员及写入权限，点数模式另需使用官方客户端',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            503: {
              description: '会员校验不可用、未配置 DeepSeek，或服务端未开启云端识图（smart_add_image_unavailable）',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
          },
        },
      },
      '/v1/todos/entitlements': {
        get: {
          tags: ['Sync'],
          summary: '查询当前用户的会员等级、功能权益、待办用量与共享云盘配额',
          operationId: 'getTodoEntitlements',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:read'],
            },
          ],
          parameters: [
            {
              name: 'refresh',
              in: 'query',
              required: false,
              description: '传入 `1` 或 `true` 强制绕过短期会员状态缓存实时刷新',
              schema: {
                type: 'string',
                enum: ['1', 'true'],
              },
            },
          ],
          responses: {
            200: {
              description: '统一权益与用量快照',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/TodoEntitlementsResponse' },
                },
              },
            },
            ...standardAuthErrors,
          },
        },
      },
      '/v1/todos/attachments/quota': {
        get: {
          tags: ['Attachments'],
          summary: '查询当前用户的附件云盘配额与已用空间',
          operationId: 'getAttachmentQuota',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:read'],
            },
          ],
          responses: {
            200: {
              description: '配额快照',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/AttachmentQuotaResponse' },
                },
              },
            },
            501: {
              description: '服务端未启用云盘附件功能',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            ...standardAuthErrors,
          },
        },
      },
      '/v1/todos/tasks/{taskId}/attachments/presign': {
        post: {
          tags: ['Attachments'],
          summary: '申请待办图片附件 COS 预签名直传授权',
          operationId: 'presignTaskAttachment',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:write'],
            },
          ],
          parameters: [
            {
              name: 'taskId',
              in: 'path',
              required: true,
              schema: { type: 'string', format: 'uuid' },
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/AttachmentPresignRequest' },
              },
            },
          },
          responses: {
            200: {
              description: '直传预签名信息',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/AttachmentPresignResponse' },
                },
              },
            },
            400: {
              description: '参数校验失败（ID、MIME 类型、SHA-256 或尺寸非法）',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            402: {
              description: '云盘空间已满',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            404: {
              description: '任务不存在或已被删除',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            409: {
              description: '任务附件达到上限、幂等键冲突或已完成提交',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            413: {
              description: '单张图片大小超过限制',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            415: {
              description: '不支持的图片 MIME 类型',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            501: {
              description: '服务端未启用云盘附件功能',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            ...standardAuthErrors,
          },
        },
      },
      '/v1/todos/tasks/{taskId}/attachments/{attachmentId}/commit': {
        post: {
          tags: ['Attachments'],
          summary: '校验直传对象并正式提交附件到待办任务',
          operationId: 'commitTaskAttachment',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:write'],
            },
          ],
          parameters: [
            {
              name: 'taskId',
              in: 'path',
              required: true,
              schema: { type: 'string', format: 'uuid' },
            },
            {
              name: 'attachmentId',
              in: 'path',
              required: true,
              schema: { type: 'string' },
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['mutationId'],
                  properties: {
                    mutationId: { type: 'string', format: 'uuid' },
                  },
                },
              },
            },
          },
          responses: {
            200: {
              description: '提交成功并返回最新任务记录',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/AttachmentCommitResponse' },
                },
              },
            },
            400: {
              description: '参数或图片文件格式与尺寸校验失败',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            404: {
              description: '任务或附件不存在',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            409: {
              description: '对象尚未上传、校验不匹配或授权已过期',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            413: {
              description: '待办正文与附件元数据超出大小上限',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            415: {
              description: '真实文件魔数与声明的图片格式不匹配',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            501: {
              description: '服务端未启用云盘附件功能',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            502: {
              description: 'COS 对象存储读写或转存失败',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            ...standardAuthErrors,
          },
        },
      },
      '/v1/todos/attachments/{attachmentId}/download-url': {
        get: {
          tags: ['Attachments'],
          summary: '获取已提交附件的短时 COS 下载预签名链接',
          operationId: 'getAttachmentDownloadUrl',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:read'],
            },
          ],
          parameters: [
            {
              name: 'attachmentId',
              in: 'path',
              required: true,
              schema: { type: 'string' },
            },
          ],
          responses: {
            200: {
              description: '下载链接信息',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/AttachmentDownloadResponse' },
                },
              },
            },
            404: {
              description: '附件不存在或所属任务已删除',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            ...standardAuthErrors,
          },
        },
      },
      '/v1/todos/tasks/{taskId}/attachments/{attachmentId}': {
        delete: {
          tags: ['Attachments'],
          summary: '移除待办图片附件并释放对应 COS 存储空间',
          operationId: 'deleteTaskAttachment',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:write'],
            },
          ],
          parameters: [
            {
              name: 'taskId',
              in: 'path',
              required: true,
              schema: { type: 'string', format: 'uuid' },
            },
            {
              name: 'attachmentId',
              in: 'path',
              required: true,
              schema: { type: 'string' },
            },
          ],
          responses: {
            200: {
              description: '删除成功并返回最新任务记录',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['record'],
                    properties: {
                      record: { $ref: '#/components/schemas/TodoTaskRecord' },
                    },
                  },
                },
              },
            },
            404: {
              description: '待办或附件不存在',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            ...standardAuthErrors,
          },
        },
      },
      '/v1/shared-lists/me/profile': {
        put: {
          tags: ['SharedLists'],
          summary: '同步当前账号在共享清单中的展示昵称与可选头像 URL',
          operationId: 'upsertSharedProfile',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:write'],
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['displayName'],
                  properties: {
                    displayName: { type: 'string', minLength: 1, maxLength: 80 },
                    avatarUrl: {
                      type: ['string', 'null'],
                      maxLength: 512,
                    },
                  },
                },
              },
            },
          },
          responses: {
            200: {
              description: '已保存展示昵称与头像 URL',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['displayName', 'avatarUrl'],
                    properties: {
                      displayName: { type: 'string' },
                      avatarUrl: {
                        type: ['string', 'null'],
                      },
                    },
                  },
                },
              },
            },
            ...standardAuthErrors,
          },
        },
      },
      '/v1/shared-lists': {
        get: {
          tags: ['SharedLists'],
          summary: '获取当前账号作为活跃成员参与的全部共享项目清单摘要（权威成员清单）',
          operationId: 'listSharedLists',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:read'],
            },
          ],
          responses: {
            200: {
              description: '共享清单摘要列表',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['lists'],
                    properties: {
                      lists: {
                        type: 'array',
                        items: { $ref: '#/components/schemas/SharedListSummary' },
                      },
                    },
                  },
                },
              },
            },
            ...standardAuthErrors,
          },
        },
        post: {
          tags: ['SharedLists'],
          summary: '创建一个新的共享项目清单（支持客户端传 id 实现创建幂等重试）',
          operationId: 'createSharedList',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:write'],
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['title'],
                  properties: {
                    id: { type: 'string', format: 'uuid' },
                    title: { type: 'string', minLength: 1, maxLength: 200 },
                    displayName: { type: 'string', maxLength: 80 },
                    avatarUrl: {
                      type: ['string', 'null'],
                      maxLength: 512,
                    },
                  },
                },
              },
            },
          },
          responses: {
            200: {
              description: '幂等重放返回已创建的共享清单',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/SharedListSummaryEnvelope' },
                },
              },
            },
            201: {
              description: '创建成功',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/SharedListSummaryEnvelope' },
                },
              },
            },
            409: {
              description: '达到实例级清单上限或清单 ID 冲突',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            ...standardAuthErrors,
          },
        },
      },
      '/v1/shared-lists/{listId}': {
        patch: {
          tags: ['SharedLists'],
          summary: '更新共享清单设置（名称/协作者删除权仅主人可改，groupTags 所有协作者可改）',
          operationId: 'updateSharedList',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:write'],
            },
          ],
          parameters: [
            {
              name: 'listId',
              in: 'path',
              required: true,
              schema: { type: 'string', format: 'uuid' },
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  minProperties: 1,
                  additionalProperties: false,
                  properties: {
                    title: { type: 'string', minLength: 1, maxLength: 200 },
                    allowCollaboratorDelete: {
                      type: 'boolean',
                      description: '是否允许协作者删除清单内任意待办（含他人创建与已完成项）',
                    },
                    groupTags: {
                      type: 'array',
                      maxItems: 50,
                      items: { type: 'string', minLength: 1, maxLength: 32 },
                      description: '按顺序置顶展示的分组标签列表（所有活跃成员均可维护）',
                    },
                  },
                },
              },
            },
          },
          responses: {
            200: {
              description: '更新成功',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/SharedListSummaryEnvelope' },
                },
              },
            },
            ...standardAuthErrors,
          },
        },
        delete: {
          tags: ['SharedLists'],
          summary: '解散（软删除）共享清单（仅清单主人）',
          operationId: 'deleteSharedList',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:write'],
            },
          ],
          parameters: [
            {
              name: 'listId',
              in: 'path',
              required: true,
              schema: { type: 'string', format: 'uuid' },
            },
          ],
          responses: {
            200: {
              description: '已解散',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/OkResponse' },
                },
              },
            },
            ...standardAuthErrors,
          },
        },
      },
      '/v1/shared-lists/{listId}/tags/rename': {
        post: {
          tags: ['SharedLists'],
          summary: '原子重命名或合并共享清单标签（更新 groupTags 与所有相关待办）',
          operationId: 'renameSharedListTag',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:write'],
            },
          ],
          parameters: [
            {
              name: 'listId',
              in: 'path',
              required: true,
              schema: { type: 'string', format: 'uuid' },
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['fromTag', 'toTag'],
                  properties: {
                    fromTag: { type: 'string', minLength: 1, maxLength: 64 },
                    toTag: { type: 'string', minLength: 1, maxLength: 32 },
                  },
                },
              },
            },
          },
          responses: {
            200: {
              description: '标签重命名/合并成功',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['list', 'updatedTaskCount', 'listRevision'],
                    properties: {
                      list: { $ref: '#/components/schemas/SharedListSummary' },
                      updatedTaskCount: { type: 'integer', minimum: 0 },
                      listRevision: { type: 'string', pattern: '^[1-9]\\d{0,18}$' },
                    },
                  },
                },
              },
            },
            ...standardAuthErrors,
          },
        },
      },
      '/v1/shared-lists/{listId}/snapshot': {
        get: {
          tags: ['SharedLists'],
          summary: '按清单版本号获取共享清单完整快照（支持 If-None-Match / ETag 304 协商）',
          operationId: 'getSharedListSnapshot',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:read'],
            },
          ],
          parameters: [
            {
              name: 'listId',
              in: 'path',
              required: true,
              schema: { type: 'string', format: 'uuid' },
            },
            {
              name: 'If-None-Match',
              in: 'header',
              required: false,
              schema: { type: 'string' },
            },
            {
              name: 'knownRevision',
              in: 'query',
              required: false,
              schema: { type: 'string', pattern: '^[1-9]\\d{0,18}$' },
            },
          ],
          responses: {
            200: {
              description: '共享清单最新快照',
              headers: {
                ...subjectHeaderRef,
                ETag: { $ref: '#/components/headers/SharedListETag' },
              },
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/SharedListSnapshot' },
                },
              },
            },
            304: {
              description: '快照版本号未变更',
              headers: {
                ...subjectHeaderRef,
                ETag: { $ref: '#/components/headers/SharedListETag' },
              },
            },
            400: {
              description: '请求参数格式无效（如 `invalid_revision`）',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            ...standardAuthErrors,
          },
        },
      },
      '/v1/shared-lists/{listId}/mutations': {
        post: {
          tags: ['SharedLists'],
          summary: '以成员实例绑定、单任务乐观锁与幂等键提交共享待办变更',
          operationId: 'mutateSharedTask',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:write'],
            },
          ],
          parameters: [
            {
              name: 'listId',
              in: 'path',
              required: true,
              schema: { type: 'string', format: 'uuid' },
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/SharedTaskMutationRequest' },
              },
            },
          },
          responses: {
            200: {
              description: '提交成功并返回任务记录与对应 listRevision；相同 mutationId 与载荷重放时返回原保存的任务回执与原提交时的 listRevision',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/SharedTaskMutationResponse' },
                },
              },
            },
            400: {
              description: '请求字段、载荷格式或白名单校验失败',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            409: {
              description: '版本冲突（`version_conflict`）、成员状态变更（`membership_changed`）、幂等键冲突（`mutation_reused`）或上限拦截',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/SharedMutationConflictResponse' },
                },
              },
            },
            413: {
              description: '请求体超出 40 KiB 或任务载荷超出 32 KiB 上限',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            ...standardAuthErrors,
          },
        },
      },
      '/v1/shared-lists/{listId}/invites': {
        get: {
          tags: ['SharedLists'],
          summary: '列出当前有效邀请链接元数据（清单主人或管理员）',
          operationId: 'listSharedInvites',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:read'],
            },
          ],
          parameters: [
            {
              name: 'listId',
              in: 'path',
              required: true,
              schema: { type: 'string', format: 'uuid' },
            },
          ],
          responses: {
            200: {
              description: '有效邀请链接列表',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['invites'],
                    properties: {
                      invites: {
                        type: 'array',
                        items: { $ref: '#/components/schemas/SharedInviteMeta' },
                      },
                    },
                  },
                },
              },
            },
            ...standardAuthErrors,
          },
        },
        post: {
          tags: ['SharedLists'],
          summary: '生成新的共享清单邀请口令（清单主人或管理员，明文口令仅返回一次）',
          operationId: 'createSharedInvite',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:write'],
            },
          ],
          parameters: [
            {
              name: 'listId',
              in: 'path',
              required: true,
              schema: { type: 'string', format: 'uuid' },
            },
          ],
          requestBody: {
            required: false,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    expiresInHours: {
                      type: 'integer',
                      minimum: 1,
                      maximum: 720,
                      default: 168,
                    },
                    maxUses: {
                      type: 'integer',
                      minimum: 1,
                      maximum: 50,
                      default: 20,
                    },
                  },
                },
              },
            },
          },
          responses: {
            201: {
              description: '创建成功并返回一次性邀请口令',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['invite', 'token'],
                    properties: {
                      invite: { $ref: '#/components/schemas/SharedInviteMeta' },
                      token: { type: 'string' },
                    },
                  },
                },
              },
            },
            409: {
              description: '达到单清单有效邀请数量上限（`invite_limit_reached`）',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            429: {
              description: '创建邀请过于频繁',
              headers: {
                'Retry-After': { $ref: '#/components/headers/RetryAfter' },
              },
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            ...standardAuthErrors,
          },
        },
      },
      '/v1/shared-lists/{listId}/invites/{inviteId}': {
        delete: {
          tags: ['SharedLists'],
          summary: '撤销指定邀请链接（清单主人或管理员）',
          operationId: 'revokeSharedInvite',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:write'],
            },
          ],
          parameters: [
            {
              name: 'listId',
              in: 'path',
              required: true,
              schema: { type: 'string', format: 'uuid' },
            },
            {
              name: 'inviteId',
              in: 'path',
              required: true,
              schema: { type: 'string', format: 'uuid' },
            },
          ],
          responses: {
            200: {
              description: '已撤销',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/OkResponse' },
                },
              },
            },
            ...standardAuthErrors,
          },
        },
      },
      '/v1/shared-lists/{listId}/members/{targetUid}': {
        patch: {
          tags: ['SharedLists'],
          summary: '授予或撤销管理员权限（仅清单主人）',
          operationId: 'setSharedAdmin',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:write'],
            },
          ],
          parameters: [
            {
              name: 'listId',
              in: 'path',
              required: true,
              schema: { type: 'string', format: 'uuid' },
            },
            {
              name: 'targetUid',
              in: 'path',
              required: true,
              schema: { type: 'string' },
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['isAdmin', 'listRevision'],
                  properties: {
                    isAdmin: { type: 'boolean' },
                    listRevision: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: {
            200: {
              description: '已设置管理员权限',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/OkResponse' },
                },
              },
            },
            400: { description: '参数无效' },
            409: { description: '成员或清单版本已经变化' },
            ...standardAuthErrors,
          },
        },
        delete: {
          tags: ['SharedLists'],
          summary: '退出共享清单（targetUid=me）或移除协作成员（管理员仅可移除普通成员）',
          operationId: 'removeSharedMember',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:write'],
            },
          ],
          parameters: [
            {
              name: 'listId',
              in: 'path',
              required: true,
              schema: { type: 'string', format: 'uuid' },
            },
            {
              name: 'targetUid',
              in: 'path',
              required: true,
              schema: { type: 'string' },
            },
          ],
          responses: {
            200: {
              description: '已退出或移除成员',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/OkResponse' },
                },
              },
            },
            400: {
              description: '参数无效或清单主人尝试直接退出（`owner_cannot_leave`、`invalid_target_uid`）',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            404: {
              description: '目标成员不在当前清单中（`member_not_found`）',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            ...standardAuthErrors,
          },
        },
      },
      '/v1/shared-invites/preview': {
        post: {
          tags: ['SharedLists'],
          summary: '已登录用户预览邀请清单信息（不消耗使用次数，口令通过请求体传入）',
          operationId: 'previewSharedInvite',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:read'],
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['token'],
                  properties: {
                    token: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: {
            200: {
              description: '邀请预览信息',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/SharedInvitePreview' },
                },
              },
            },
            404: {
              description: '邀请口令无效或清单已解散（`invite_invalid`）',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            410: {
              description: '邀请已撤销、过期或次数耗尽',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            429: {
              description: '请求过于频繁',
              headers: {
                'Retry-After': { $ref: '#/components/headers/RetryAfter' },
              },
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            ...standardAuthErrors,
          },
        },
      },
      '/v1/shared-invites/join': {
        post: {
          tags: ['SharedLists'],
          summary: '确认加入共享清单（幂等支持已加入成员）',
          operationId: 'joinSharedInvite',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:write'],
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['token'],
                  properties: {
                    token: { type: 'string' },
                    displayName: { type: 'string', maxLength: 80 },
                    avatarUrl: {
                      type: ['string', 'null'],
                      maxLength: 512,
                    },
                  },
                },
              },
            },
          },
          responses: {
            200: {
              description: '加入成功或已是成员',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['status', 'list'],
                    properties: {
                      status: {
                        type: 'string',
                        enum: ['joined', 'already_member'],
                      },
                      list: { $ref: '#/components/schemas/SharedListSummary' },
                    },
                  },
                },
              },
            },
            404: {
              description: '邀请口令无效或清单已解散',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            409: {
              description: '成员上限或参与清单上限已满',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            410: {
              description: '邀请已撤销、过期或次数耗尽',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            429: {
              description: '请求过于频繁',
              headers: {
                'Retry-After': { $ref: '#/components/headers/RetryAfter' },
              },
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            ...standardAuthErrors,
          },
        },
      },
      '/.well-known/oauth-protected-resource': {
        get: {
          tags: ['MCP'],
          summary: 'OAuth 2.0 受保护资源元数据（RFC 9728 / MCP 自动发现）',
          operationId: 'getOAuthProtectedResourceMetadata',
          responses: {
            404: { description: '当前部署的资源或签发方与该发现路径不匹配' },
            200: {
              description: '返回 resource 与 authorization_servers',
              content: {
                'application/json': {
                  schema: { type: 'object' },
                },
              },
            },
          },
        },
      },
      '/.well-known/oauth-protected-resource/v1/todo/mcp': {
        get: {
          tags: ['MCP'],
          summary: 'OAuth 2.0 受保护资源元数据（MCP 路径变体，RFC 9728）',
          operationId: 'getTodoMcpOAuthProtectedResourceMetadata',
          responses: {
            404: { description: '当前部署的资源或签发方与该发现路径不匹配' },
            200: {
              description: '返回 resource 与 authorization_servers',
              content: {
                'application/json': {
                  schema: { type: 'object' },
                },
              },
            },
          },
        },
      },
      '/.well-known/oauth-authorization-server/api/auth': {
        get: {
          tags: ['MCP'],
          summary: 'OAuth 2.0 授权服务器元数据（自建 /api/auth issuer 发现路径，RFC 8414）',
          operationId: 'getSelfHostedOAuthAuthorizationServerMetadata',
          responses: {
            404: { description: '当前部署的资源或签发方与该发现路径不匹配' },
            200: {
              description: '返回 issuer、authorization_endpoint、token_endpoint 与 PKCE S256 能力',
              content: {
                'application/json': {
                  schema: { type: 'object' },
                },
              },
            },
          },
        },
      },
      '/v1/todo/mcp': {
        post: {
          tags: ['MCP'],
          summary: '无状态 Streamable HTTP MCP（JSON-RPC 2.0）入口',
          description: '通过 OAuth2 Bearer 访问令牌暴露云待办领域工具：仅含 `todos:read` 时可见 `todo_list_lists` / `todo_search_tasks` / `todo_get_task`，包含 `todos:write` 时额外开放 `todo_create_task`、`todo_update_task` 和 `todo_complete_task`，后两者要求 expectedVersion、mutationId，并按稳定步骤 ID 和标签增量修改或完成非重复任务（显式区分 `personal` 与 `shared` 作用域）。支持单条或 1–20 条批处理 JSON-RPC 2.0 请求；纯通知/纯响应返回 HTTP `202`；同时在 `content[0].text` 输出完整 JSON 与 `structuredContent` 以兼容 `2025-03-26` 及以上客户端；携带非白名单 `Origin` 返回 `403`。',
          operationId: 'postTodoMcp',
          security: [
            { bearerAuth: [] },
            {
              oauth2: ['todos:read'],
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  oneOf: [
                    { type: 'object' },
                    {
                      type: 'array',
                      items: { type: 'object' },
                      minItems: 1,
                      maxItems: 20,
                    },
                  ],
                },
              },
            },
          },
          responses: {
            200: {
              description: 'JSON-RPC 2.0 响应（业务/冲突错误以 `isError: true` 与 `structuredContent.error` + `content[0].text` 返回；未预期内部异常返回 `-32603`）',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: {
                    oneOf: [
                      { type: 'object' },
                      {
                        type: 'array',
                        items: { type: 'object' },
                      },
                    ],
                  },
                },
              },
            },
            202: {
              description: '纯 JSON-RPC 通知或响应消息已接收（无响应体）',
              headers: subjectHeaderRef,
            },
            400: {
              description: '无效 JSON-RPC 请求、重复批处理 ID 或 JSON 解析失败（`-32700` / `-32600`）',
              content: {
                'application/json': {
                  schema: {
                    oneOf: [
                      { type: 'object' },
                      {
                        type: 'array',
                        items: { type: 'object' },
                      },
                    ],
                  },
                },
              },
            },
            406: {
              description: 'Accept 头未接受 `application/json`',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            413: {
              description: '请求体超过 128 KiB 上限',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            415: {
              description: 'Content-Type 不是 `application/json`',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            ...standardAuthErrors,
          },
        },
        get: {
          tags: ['MCP'],
          summary: '不支持 SSE 持久会话（仅支持 POST JSON-RPC）',
          operationId: 'getTodoMcp',
          responses: {
            403: {
              description: '携带不允许的 Origin',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            405: {
              description: '无状态 Streamable HTTP 端点仅允许 POST',
              headers: {
                Allow: {
                  schema: { type: 'string', example: 'POST' },
                },
              },
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
          },
        },
        delete: {
          tags: ['MCP'],
          summary: '不支持会话销毁（仅支持 POST JSON-RPC）',
          operationId: 'deleteTodoMcp',
          responses: {
            403: {
              description: '携带不允许的 Origin',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            405: {
              description: '无状态 Streamable HTTP 端点仅允许 POST',
              headers: {
                Allow: {
                  schema: { type: 'string', example: 'POST' },
                },
              },
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
          },
        },
      },
    },
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'at+jwt',
          description: '在 Scalar 交互文档调试时可直接粘贴由认证服务签发的 `at+jwt` 访问令牌（官方 300 秒、自建 900 秒，以 `expires_in` 为准）',
        },
        oauth2: {
          type: 'oauth2',
          description: 'OAuth 2.0 授权码 + S256 PKCE（授权与换票均须携带已登记 `redirect_uri` 与 `resource` 参数）',
          flows: {
            authorizationCode: {
              authorizationUrl: `${authOrigin}/api/auth/oauth2/authorize`,
              tokenUrl: `${authOrigin}/api/auth/oauth2/token`,
              scopes: {
                'openid': 'OpenID Connect 主体标识',
                'profile': '读取显示昵称与头像（/oauth2/userinfo；自建模式返回昵称与用户名，不含头像）',
                'offline_access': '签发轮换 Refresh Token',
                'todos:read': '读取增量同步与导出全量快照',
                'todos:write': '提交变更与执行批量导入',
              },
            },
          },
        },
      },
      headers: {
        YunleTodoSubject: {
          description: '经服务端验签确认的权威账号主体 UID，客户端用于隔离本地存储分区与校验账号一致',
          schema: { type: 'string' },
        },
        ContentDisposition: {
          description: '导出 JSON 备份时的附件下载头（例如 `attachment; filename="yunle-todo-backup.json"`）',
          schema: { type: 'string' },
        },
        RetryAfter: {
          description: '触发 `export_conflict` 等瞬态限流/冲突响应时建议退避重试的秒数',
          schema: { type: 'string', example: '1' },
        },
        SharedListETag: {
          description: '共享清单快照对应的当前 listRevision 弱/强协商标识（带引号十进制整数）',
          schema: { type: 'string', example: '"1"' },
        },
      },
      schemas: {
        HealthResponse: {
          type: 'object',
          required: ['ok', 'mode'],
          properties: {
            ok: { type: 'boolean', const: true },
            mode: {
              type: 'string',
              enum: ['external', 'self-hosted'],
            },
          },
        },
        TodoListGroupRef: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'name'],
          properties: {
            id: { type: 'string', minLength: 1, maxLength: 128 },
            name: { type: 'string', minLength: 1, maxLength: 512 },
          },
        },
        TodoListValue: {
          type: 'object',
          additionalProperties: false,
          required: ['title'],
          properties: {
            title: { type: 'string', minLength: 1, maxLength: 512 },
            group: { $ref: '#/components/schemas/TodoListGroupRef' },
          },
        },
        TodoDateTime: {
          type: 'object',
          additionalProperties: true,
          required: ['dateTime'],
          properties: {
            dateTime: { type: 'string', maxLength: 64, description: 'ISO 8601 本地或 UTC 日期时间字符串' },
            timeZone: { type: 'string', maxLength: 128, description: 'IANA 或 Windows 时区标识符（可选）' },
          },
        },
        TodoReminderEntry: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'dateTime'],
          properties: {
            id: {
              type: 'string',
              minLength: 1,
              maxLength: 64,
              description: '附加提醒稳定唯一 ID（不得为 primary）',
            },
            dateTime: {
              type: 'string',
              minLength: 1,
              maxLength: 64,
              description: 'ISO 8601 本地或 UTC 提醒时间字符串',
            },
            timeZone: { type: 'string', maxLength: 128, description: 'IANA 或 Windows 时区标识符（可选）' },
          },
        },
        TodoTaskValue: {
          type: 'object',
          additionalProperties: true,
          required: ['title', 'status'],
          properties: {
            title: { type: 'string', minLength: 1, maxLength: 512 },
            status: {
              type: 'string',
              enum: [
                'notStarted',
                'inProgress',
                'completed',
                'waitingOnOthers',
                'deferred',
              ],
            },
            listId: {
              oneOf: [
                { type: 'string' },
                { type: 'null' },
              ],
              description: '所属清单 UUID；省略或为 null 表示放在默认收件箱',
            },
            sortOrder: {
              type: 'number',
              description: '自定义排序权重（数值越小越靠前，用于跨端自定义排序同步）',
            },
            tags: {
              oneOf: [
                {
                  type: 'array',
                  items: { type: 'string' },
                },
                { type: 'null' },
              ],
              description: '任务标签数组（写入/导入时按原值无损同步，空数组或 null 表示清空；微软搬家时由源端 categories 映射而来）',
            },
            isReminderOn: {
              type: 'boolean',
              description: '是否开启提醒（关闭时客户端应同步移除 reminderDateTime 与 additionalReminders）',
            },
            reminderDateTime: {
              $ref: '#/components/schemas/TodoDateTime',
              description: '主提醒时间（第 1 条提醒，向后兼容微软 To Do 与旧版本客户端；逻辑 ID 约定为 primary）',
            },
            additionalReminders: {
              type: 'array',
              maxItems: 4,
              description: '附加提醒数组（最多 4 条，与主提醒合计最多 5 条；仅 1 条提醒时客户端省略本字段）',
              items: { $ref: '#/components/schemas/TodoReminderEntry' },
            },
            attachments: {
              type: 'array',
              description: '服务端托管的只读云端图片附件元数据数组（客户端写入或导入时会被服务端剥离或保留原值）',
              readOnly: true,
              items: { $ref: '#/components/schemas/TodoCloudAttachmentMeta' },
            },
          },
        },
        TodoImportTaskValue: {
          type: 'object',
          additionalProperties: true,
          required: ['title', 'status'],
          properties: {
            title: { type: 'string', minLength: 1, maxLength: 512 },
            status: {
              type: 'string',
              enum: [
                'notStarted',
                'inProgress',
                'completed',
                'waitingOnOthers',
                'deferred',
              ],
            },
            listId: {
              oneOf: [
                { type: 'string', format: 'uuid' },
                { type: 'null' },
              ],
              description: '批量导入时所属清单必须为有效 UUID 或 null（省略表示默认收件箱）',
            },
            tags: {
              oneOf: [
                {
                  type: 'array',
                  items: { type: 'string' },
                },
                { type: 'null' },
              ],
              description: '任务标签数组（空数组或 null 表示省略/清空）',
            },
          },
        },
        TodoListRecord: {
          type: 'object',
          required: [
            'id',
            'kind',
            'version',
            'value',
            'updatedAt',
            'deletedAt',
          ],
          properties: {
            id: { type: 'string', format: 'uuid' },
            kind: { type: 'string', const: 'list' },
            version: { type: 'integer', minimum: 1 },
            value: {
              oneOf: [
                { $ref: '#/components/schemas/TodoListValue' },
                { type: 'null' },
              ],
            },
            createdAt: {
              oneOf: [
                { type: 'string', format: 'date-time' },
                { type: 'null' },
              ],
              description: '服务端持有的不可变创建时间（UTC ISO-8601）；历史迁移前记录为 null',
            },
            updatedAt: { type: 'string', format: 'date-time' },
            deletedAt: {
              oneOf: [
                { type: 'string', format: 'date-time' },
                { type: 'null' },
              ],
            },
          },
        },
        TodoTaskRecord: {
          type: 'object',
          required: [
            'id',
            'kind',
            'version',
            'value',
            'updatedAt',
            'deletedAt',
          ],
          properties: {
            id: { type: 'string', format: 'uuid' },
            kind: { type: 'string', const: 'task' },
            version: { type: 'integer', minimum: 1 },
            value: {
              oneOf: [
                { $ref: '#/components/schemas/TodoTaskValue' },
                { type: 'null' },
              ],
            },
            createdAt: {
              oneOf: [
                { type: 'string', format: 'date-time' },
                { type: 'null' },
              ],
              description: '服务端持有的不可变创建时间（UTC ISO-8601）；历史迁移前记录为 null',
            },
            lastActivityAt: {
              type: 'string',
              format: 'date-time',
              readOnly: true,
              description: '最近一次任务内容、重要性或状态变化的时间。整理清单、标签、排序和排期不改变此值。旧记录或旧回执缺失时按 updatedAt 处理。',
            },
            updatedAt: { type: 'string', format: 'date-time' },
            deletedAt: {
              oneOf: [
                { type: 'string', format: 'date-time' },
                { type: 'null' },
              ],
            },
          },
        },
        TodoRecord: {
          oneOf: [
            { $ref: '#/components/schemas/TodoListRecord' },
            { $ref: '#/components/schemas/TodoTaskRecord' },
          ],
        },
        SidebarOrder: {
          type: 'object',
          additionalProperties: {
            type: 'array',
            items: { type: 'string' },
          },
        },
        SyncPage: {
          type: 'object',
          required: ['records', 'cursor', 'hasMore'],
          properties: {
            sidebar: {
              type: 'object',
              required: ['revision', 'order'],
              properties: {
                revision: { type: 'integer' },
                order: { $ref: '#/components/schemas/SidebarOrder' },
              },
            },
            records: {
              type: 'array',
              items: { $ref: '#/components/schemas/TodoRecord' },
            },
            cursor: { type: 'string', pattern: '^\\d+$' },
            hasMore: { type: 'boolean' },
          },
        },
        ListMutationRequest: {
          type: 'object',
          required: [
            'mutationId',
            'id',
            'kind',
            'version',
            'value',
          ],
          properties: {
            mutationId: { type: 'string', format: 'uuid' },
            id: { type: 'string', format: 'uuid' },
            kind: { type: 'string', const: 'list' },
            version: { type: 'integer', minimum: 0, maximum: 2147483647 },
            removeGroup: {
              type: 'boolean',
              description: 'Web 端明确将清单移出分组时传 true；旧版 Web 未传 group 时服务端保留原分组',
            },
            value: {
              oneOf: [
                { $ref: '#/components/schemas/TodoListValue' },
                { type: 'null' },
              ],
            },
          },
        },
        TaskMutationRequest: {
          type: 'object',
          required: [
            'mutationId',
            'id',
            'kind',
            'version',
            'value',
          ],
          properties: {
            mutationId: { type: 'string', format: 'uuid' },
            id: { type: 'string', format: 'uuid' },
            kind: { type: 'string', const: 'task' },
            version: { type: 'integer', minimum: 0, maximum: 2147483647 },
            value: {
              oneOf: [
                { $ref: '#/components/schemas/TodoTaskValue' },
                { type: 'null' },
              ],
            },
          },
        },
        MutationRequest: {
          oneOf: [
            { $ref: '#/components/schemas/ListMutationRequest' },
            { $ref: '#/components/schemas/TaskMutationRequest' },
          ],
        },
        MutationSuccessResponse: {
          type: 'object',
          required: ['record'],
          properties: {
            record: { $ref: '#/components/schemas/TodoRecord' },
          },
        },
        MutationConflictResponse: {
          type: 'object',
          required: ['error'],
          properties: {
            error: {
              type: 'string',
              enum: [
                'version_conflict',
                'mutation_reused',
                'list_not_found',
                'list_not_empty',
              ],
            },
            record: {
              oneOf: [
                { $ref: '#/components/schemas/TodoRecord' },
                { type: 'null' },
              ],
            },
          },
        },
        ImportListMutationItem: {
          type: 'object',
          required: [
            'mutationId',
            'id',
            'kind',
            'version',
            'value',
          ],
          properties: {
            mutationId: { type: 'string', format: 'uuid' },
            id: { type: 'string', format: 'uuid' },
            kind: { type: 'string', const: 'list' },
            version: { type: 'integer', const: 0 },
            value: { $ref: '#/components/schemas/TodoListValue' },
            createdAt: {
              oneOf: [
                { type: 'string', format: 'date-time' },
                { type: 'null' },
              ],
              description: '可选历史创建时间（不晚于服务端当前时间 + 5 分钟，超出当前时间部分按当前时间截断）',
            },
            updatedAt: {
              oneOf: [
                { type: 'string', format: 'date-time' },
                { type: 'null' },
              ],
              description: '可选历史修改时间（不晚于服务端当前时间 + 5 分钟，超出当前时间部分按当前时间截断）',
            },
          },
        },
        ImportTaskMutationItem: {
          type: 'object',
          required: [
            'mutationId',
            'id',
            'kind',
            'version',
            'value',
          ],
          properties: {
            mutationId: { type: 'string', format: 'uuid' },
            id: { type: 'string', format: 'uuid' },
            kind: { type: 'string', const: 'task' },
            version: { type: 'integer', const: 0 },
            value: { $ref: '#/components/schemas/TodoImportTaskValue' },
            createdAt: {
              oneOf: [
                { type: 'string', format: 'date-time' },
                { type: 'null' },
              ],
              description: '可选历史创建时间（不晚于服务端当前时间 + 5 分钟，超出当前时间部分按当前时间截断）',
            },
            lastActivityAt: {
              type: ['string', 'null'],
              format: 'date-time',
              description: '仅导入新任务时可选。按历史修改时间的规则校验并限制在创建和修改时间之间，省略时使用 updatedAt。',
            },
            updatedAt: {
              oneOf: [
                { type: 'string', format: 'date-time' },
                { type: 'null' },
              ],
              description: '可选历史修改时间（不晚于服务端当前时间 + 5 分钟，超出当前时间部分按当前时间截断）',
            },
          },
        },
        ImportMutationItem: {
          oneOf: [
            { $ref: '#/components/schemas/ImportListMutationItem' },
            { $ref: '#/components/schemas/ImportTaskMutationItem' },
          ],
        },
        ImportRequest: {
          type: 'object',
          required: ['mutations'],
          properties: {
            mutations: {
              type: 'array',
              minItems: 1,
              maxItems: 50,
              items: { $ref: '#/components/schemas/ImportMutationItem' },
            },
          },
        },
        ImportItemResult: {
          type: 'object',
          required: ['id', 'status'],
          properties: {
            id: { type: 'string', format: 'uuid' },
            status: {
              type: 'string',
              enum: [
                'ready',
                'created',
                'existing',
                'conflict',
                'deleted',
                'missing_list',
                'limit_exceeded',
              ],
            },
          },
        },
        ImportResponse: {
          type: 'object',
          required: ['items'],
          properties: {
            items: {
              type: 'array',
              items: { $ref: '#/components/schemas/ImportItemResult' },
            },
          },
        },
        CompletedCleanupRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['mode'],
          properties: {
            mode: {
              type: 'string',
              enum: ['older_than_days', 'all'],
            },
            olderThanDays: {
              type: ['integer', 'null'],
              minimum: 1,
              maximum: 3650,
              description: 'mode 为 older_than_days 时必填（1..3650）；mode 为 all 时省略或传 null',
            },
            dryRun: {
              type: 'boolean',
              default: false,
              description: '为 true 时仅预览预计清理条数与关联附件数量，不修改数据',
            },
            limit: {
              type: 'integer',
              minimum: 1,
              maximum: 500,
              default: 200,
              description: '单批最大清理条数（仅 dryRun=false 生效）',
            },
          },
        },
        CompletedCleanupResponse: {
          type: 'object',
          required: [
            'mode',
            'olderThanDays',
            'cutoffIso',
            'dryRun',
            'matchedCount',
            'deletedCount',
            'remainingCount',
            'hasMore',
            'affectedAttachmentCount',
            'cursor',
            'usage',
          ],
          properties: {
            mode: {
              type: 'string',
              enum: ['older_than_days', 'all'],
            },
            olderThanDays: {
              type: ['integer', 'null'],
            },
            cutoffIso: {
              type: ['string', 'null'],
              format: 'date-time',
            },
            dryRun: { type: 'boolean' },
            matchedCount: { type: 'integer', minimum: 0 },
            deletedCount: { type: 'integer', minimum: 0 },
            remainingCount: { type: 'integer', minimum: 0 },
            hasMore: { type: 'boolean' },
            affectedAttachmentCount: { type: 'integer', minimum: 0 },
            cursor: {
              type: 'string',
              pattern: '^\\d{1,19}$',
            },
            usage: {
              type: 'object',
              required: ['activeTasks', 'totalLiveTasks', 'totalLiveLists'],
              properties: {
                activeTasks: { type: 'integer', minimum: 0 },
                totalLiveTasks: { type: 'integer', minimum: 0 },
                totalLiveLists: { type: 'integer', minimum: 0 },
              },
            },
          },
        },
        ExportSnapshot: {
          type: 'object',
          required: [
            'format',
            'version',
            'exportedAt',
            'records',
          ],
          properties: {
            format: { type: 'string', const: 'yunlefun/todo-backup' },
            version: { type: 'integer', const: 1 },
            exportedAt: { type: 'string', format: 'date-time' },
            records: {
              type: 'array',
              items: { $ref: '#/components/schemas/TodoRecord' },
            },
          },
        },
        ErrorResponse: {
          type: 'object',
          required: ['error'],
          properties: {
            statusCode: { type: 'integer' },
            error: { type: 'string' },
            message: { type: 'string' },
          },
        },
        IntegrationProviderMeta: {
          type: 'object',
          required: [
            'id',
            'displayName',
            'description',
            'requiresSecret',
          ],
          properties: {
            id: { type: 'string' },
            displayName: { type: 'string' },
            description: { type: 'string' },
            requiresSecret: { type: 'boolean' },
          },
        },
        IntegrationCardPreview: {
          type: 'object',
          required: ['title', 'message', 'signature'],
          properties: {
            title: { type: 'string' },
            message: { type: 'string' },
            signature: { type: 'string' },
          },
        },
        SanitizedIntegration: {
          type: 'object',
          required: [
            'provider',
            'enabled',
            'config',
            'hasSecret',
            'secretHint',
            'lastPushedAt',
            'lastError',
            'updatedAt',
          ],
          properties: {
            provider: { type: 'string' },
            enabled: { type: 'boolean' },
            config: { type: 'object', additionalProperties: true },
            hasSecret: { type: 'boolean' },
            secretHint: {
              type: ['string', 'null'],
            },
            lastPushedAt: {
              type: ['string', 'null'],
              format: 'date-time',
            },
            lastError: {
              type: ['string', 'null'],
            },
            updatedAt: { type: 'string', format: 'date-time' },
          },
        },
        IntegrationsListResponse: {
          type: 'object',
          required: ['encryptionConfigured', 'providers', 'integrations'],
          properties: {
            encryptionConfigured: { type: 'boolean' },
            providers: {
              type: 'array',
              items: { $ref: '#/components/schemas/IntegrationProviderMeta' },
            },
            integrations: {
              type: 'array',
              items: { $ref: '#/components/schemas/SanitizedIntegration' },
            },
          },
        },
        UpsertIntegrationRequest: {
          type: 'object',
          required: ['enabled', 'config'],
          properties: {
            enabled: { type: 'boolean' },
            config: { type: 'object', additionalProperties: true },
            secret: { type: 'string' },
            clearSecret: { type: 'boolean' },
          },
        },
        UpsertIntegrationResponse: {
          type: 'object',
          required: ['integration'],
          properties: {
            integration: { $ref: '#/components/schemas/SanitizedIntegration' },
          },
        },
        PushIntegrationRequest: {
          type: 'object',
          properties: {
            config: { type: 'object', additionalProperties: true },
            secret: { type: 'string' },
            dryRun: { type: 'boolean' },
          },
        },
        PushIntegrationResponse: {
          type: 'object',
          required: ['ok', 'message'],
          properties: {
            ok: { type: 'boolean' },
            message: { type: 'string' },
            statusCode: { type: 'integer' },
            retryAfterSeconds: { type: 'integer' },
            pushedAt: { type: 'string', format: 'date-time' },
            preview: { $ref: '#/components/schemas/IntegrationCardPreview' },
          },
        },
        MicrosoftTodoSyncSummary: {
          type: 'object',
          required: [
            'syncedAt',
            'newLists',
            'newTasks',
            'skippedDuplicates',
            'filteredCompleted',
            'oversizedTasks',
          ],
          properties: {
            syncedAt: { type: 'string', format: 'date-time' },
            newLists: { type: 'integer', minimum: 0 },
            newTasks: { type: 'integer', minimum: 0 },
            skippedDuplicates: { type: 'integer', minimum: 0 },
            filteredCompleted: { type: 'integer', minimum: 0 },
            oversizedTasks: { type: 'integer', minimum: 0 },
            importedAttachments: { type: 'integer', minimum: 0 },
            skippedAttachments: { type: 'integer', minimum: 0 },
            repairedTasks: { type: 'integer', minimum: 0 },
          },
        },
        MicrosoftTodoStatus: {
          type: 'object',
          required: ['enabled', 'connected', 'includeCompleted'],
          properties: {
            enabled: { type: 'boolean' },
            connected: { type: 'boolean' },
            includeCompleted: { type: 'boolean' },
            connectedAt: {
              oneOf: [
                { type: 'string', format: 'date-time' },
                { type: 'null' },
              ],
            },
            lastSyncedAt: {
              oneOf: [
                { type: 'string', format: 'date-time' },
                { type: 'null' },
              ],
            },
            lastSyncSummary: {
              oneOf: [
                { $ref: '#/components/schemas/MicrosoftTodoSyncSummary' },
                { type: 'null' },
              ],
            },
            managedSyncAllowed: { type: 'boolean' },
            membershipRequired: { type: 'boolean' },
            membershipStatus: {
              type: 'string',
              enum: [
                'not_applicable',
                'active',
                'inactive',
                'unavailable',
              ],
            },
          },
        },
        MicrosoftAttachmentTransferRequest: {
          type: 'object',
          required: ['msAccessToken', 'items'],
          properties: {
            msAccessToken: { type: 'string', minLength: 1, maxLength: 8192 },
            items: {
              type: 'array',
              minItems: 1,
              maxItems: 50,
              items: {
                type: 'object',
                required: ['targetTaskId', 'msListId', 'msTaskId'],
                properties: {
                  targetTaskId: { type: 'string', format: 'uuid' },
                  msListId: { type: 'string', minLength: 1, maxLength: 512 },
                  msTaskId: { type: 'string', minLength: 1, maxLength: 512 },
                  taskTitle: { type: 'string', maxLength: 120 },
                },
              },
            },
          },
        },
        MicrosoftAttachmentTransferReport: {
          type: 'object',
          required: ['importedCount', 'skippedCount', 'skippedItems'],
          properties: {
            importedCount: { type: 'integer', minimum: 0 },
            skippedCount: { type: 'integer', minimum: 0 },
            skippedItems: {
              type: 'array',
              items: {
                type: 'object',
                required: ['taskId', 'attachmentName', 'reason'],
                properties: {
                  taskId: { type: 'string', format: 'uuid' },
                  taskTitle: { type: 'string' },
                  attachmentName: { type: 'string' },
                  contentType: { type: 'string' },
                  size: { type: 'integer', minimum: 0 },
                  reason: {
                    type: 'string',
                    enum: [
                      'non_image',
                      'too_large',
                      'quota_exceeded',
                      'max_per_task',
                      'invalid_image',
                      'download_failed',
                      'permission_denied',
                      'already_exists',
                    ],
                  },
                },
              },
            },
          },
        },
        MicrosoftTimestampRepairRequest: {
          type: 'object',
          required: ['msAccessToken', 'msListIds'],
          properties: {
            msAccessToken: { type: 'string', minLength: 1, maxLength: 8192 },
            msListIds: {
              type: 'array',
              minItems: 1,
              maxItems: 200,
              items: { type: 'string', minLength: 1, maxLength: 512 },
            },
          },
        },
        MicrosoftTimestampRepairReport: {
          type: 'object',
          required: ['repairedCount', 'skippedCount', 'repairedTaskIds'],
          properties: {
            repairedCount: { type: 'integer', minimum: 0 },
            skippedCount: { type: 'integer', minimum: 0 },
            repairedTaskIds: {
              type: 'array',
              items: { type: 'string', format: 'uuid' },
            },
          },
        },
        MicrosoftTodoConnectRequest: {
          type: 'object',
          properties: {
            returnTo: { type: 'string', format: 'uri' },
            includeCompleted: { type: 'boolean' },
            autoSync: { type: 'boolean' },
            switchAccount: { type: 'boolean' },
          },
        },
        MicrosoftTodoConnectResponse: {
          type: 'object',
          required: ['authorizeUrl'],
          properties: {
            authorizeUrl: { type: 'string', format: 'uri' },
          },
        },
        TodoEntitlementsResponse: {
          type: 'object',
          required: [
            'tier',
            'membershipActive',
            'membershipStatus',
            'limits',
            'features',
            'usage',
            'attachments',
          ],
          properties: {
            smartAddPoints: {
              type: 'object',
              required: ['maxMicroPoints', 'authorized'],
              properties: {
                maxMicroPoints: { type: 'integer', minimum: 1 },
                authorized: { type: 'boolean' },
              },
            },
            smartAddImage: {
              type: 'object',
              required: ['enabled', 'maxImageBytes'],
              properties: {
                enabled: { type: 'boolean' },
                maxImageBytes: { type: 'integer', minimum: 1 },
              },
            },
            tier: {
              type: 'string',
              enum: ['self_hosted', 'member', 'free'],
            },
            membershipActive: { type: 'boolean' },
            membershipStatus: {
              type: 'string',
              enum: [
                'not_applicable',
                'active',
                'inactive',
                'unavailable',
              ],
            },
            limits: {
              type: 'object',
              required: ['maxTasks'],
              properties: {
                maxTasks: {
                  type: ['integer', 'null'],
                  minimum: 1,
                  description: '普通用户默认 2000，会员 / 自建 / 上游不可用时为 null',
                },
              },
            },
            features: {
              type: 'object',
              required: [
                'microsoftManagedSync',
                'microsoftAttachmentImport',
                'dotAutoPush',
                'dotManualPush',
                'dotManualPushCooldownSeconds',
              ],
              properties: {
                microsoftManagedSync: { type: 'boolean' },
                microsoftAttachmentImport: { type: 'boolean' },
                dotAutoPush: { type: 'boolean' },
                dotManualPush: { type: 'boolean' },
                dotManualPushCooldownSeconds: { type: 'integer', minimum: 0 },
              },
            },
            usage: {
              type: 'object',
              required: ['activeTasks', 'totalLiveTasks', 'totalLiveLists'],
              properties: {
                activeTasks: { type: 'integer', minimum: 0 },
                totalLiveTasks: { type: 'integer', minimum: 0 },
                totalLiveLists: { type: 'integer', minimum: 0 },
              },
            },
            attachments: {
              type: 'object',
              required: [
                'enabled',
                'maxUploadBytes',
                'maxPerTask',
                'quota',
              ],
              properties: {
                enabled: { type: 'boolean' },
                maxUploadBytes: { type: 'integer', minimum: 1 },
                maxPerTask: { type: 'integer', minimum: 1 },
                quotaUnavailable: { type: 'boolean' },
                quota: {
                  type: ['object', 'null'],
                  required: [
                    'quotaBytes',
                    'usedBytes',
                    'todoUsedBytes',
                    'externalUsedBytes',
                    'reservedBytes',
                    'availableBytes',
                    'isOverQuota',
                  ],
                  properties: {
                    quotaBytes: { type: 'integer', minimum: 0 },
                    usedBytes: { type: 'integer', minimum: 0 },
                    todoUsedBytes: { type: 'integer', minimum: 0 },
                    externalUsedBytes: { type: 'integer', minimum: 0 },
                    reservedBytes: { type: 'integer', minimum: 0 },
                    availableBytes: { type: 'integer', minimum: 0 },
                    isOverQuota: { type: 'boolean' },
                  },
                },
              },
            },
          },
        },
        AttachmentQuotaResponse: {
          type: 'object',
          required: [
            'quotaBytes',
            'usedBytes',
            'reservedBytes',
            'availableBytes',
            'isOverQuota',
            'membershipActive',
          ],
          properties: {
            quotaBytes: { type: 'integer', minimum: 0 },
            usedBytes: { type: 'integer', minimum: 0 },
            reservedBytes: { type: 'integer', minimum: 0 },
            availableBytes: { type: 'integer', minimum: 0 },
            isOverQuota: { type: 'boolean' },
            membershipActive: { type: 'boolean' },
          },
        },
        AttachmentPresignRequest: {
          type: 'object',
          required: [
            'mutationId',
            'contentType',
            'size',
            'sha256',
          ],
          properties: {
            mutationId: { type: 'string', format: 'uuid' },
            filename: { type: 'string', maxLength: 255 },
            contentType: {
              type: 'string',
              enum: [
                'image/png',
                'image/jpeg',
                'image/webp',
                'image/heic',
                'image/gif',
              ],
            },
            size: { type: 'integer', minimum: 1, maximum: 10485760 },
            sha256: { type: 'string', pattern: '^[a-fA-F0-9]{64}$' },
            width: { type: 'integer', minimum: 1, maximum: 16384 },
            height: { type: 'integer', minimum: 1, maximum: 16384 },
          },
        },
        AttachmentPresignResponse: {
          type: 'object',
          required: [
            'attachmentId',
            'uploadUrl',
            'method',
            'headers',
            'expiresAt',
          ],
          properties: {
            attachmentId: { type: 'string' },
            uploadUrl: { type: 'string', format: 'uri' },
            method: { type: 'string', const: 'PUT' },
            headers: {
              type: 'object',
              additionalProperties: { type: 'string' },
            },
            expiresAt: { type: 'string', format: 'date-time' },
          },
        },
        TodoCloudAttachmentMeta: {
          type: 'object',
          required: [
            'id',
            'name',
            'contentType',
            'size',
            'sha256',
          ],
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            contentType: { type: 'string' },
            size: { type: 'integer', minimum: 1 },
            sha256: { type: 'string' },
            width: { type: 'integer', minimum: 1 },
            height: { type: 'integer', minimum: 1 },
            createdAt: { type: 'string', format: 'date-time' },
          },
        },
        AttachmentCommitResponse: {
          type: 'object',
          required: ['attachment', 'record'],
          properties: {
            attachment: { $ref: '#/components/schemas/TodoCloudAttachmentMeta' },
            record: { $ref: '#/components/schemas/TodoTaskRecord' },
          },
        },
        AttachmentDownloadResponse: {
          type: 'object',
          required: ['url', 'expiresAt'],
          properties: {
            url: { type: 'string', format: 'uri' },
            expiresAt: { type: 'string', format: 'date-time' },
          },
        },
        OkResponse: {
          type: 'object',
          required: ['ok'],
          properties: {
            ok: { type: 'boolean', const: true },
          },
        },
        SharedMemberPreview: {
          type: 'object',
          required: [
            'uid',
            'displayName',
            'avatarUrl',
            'role',
          ],
          properties: {
            uid: { type: 'string' },
            displayName: { type: 'string' },
            avatarUrl: {
              type: ['string', 'null'],
            },
            role: {
              type: 'string',
              enum: ['owner', 'editor'],
            },
          },
        },
        SharedMemberView: {
          type: 'object',
          required: [
            'uid',
            'displayName',
            'avatarUrl',
            'role',
            'active',
            'joinedAt',
          ],
          properties: {
            isAdmin: { type: 'boolean' },
            uid: { type: 'string' },
            displayName: { type: 'string' },
            avatarUrl: {
              type: ['string', 'null'],
            },
            role: {
              type: ['string', 'null'],
              enum: ['owner', 'editor', null],
            },
            active: { type: 'boolean' },
            joinedAt: {
              type: ['string', 'null'],
              format: 'date-time',
            },
          },
        },
        SharedListSummary: {
          type: 'object',
          required: [
            'id',
            'title',
            'ownerUid',
            'role',
            'membershipInstanceId',
            'listRevision',
            'allowCollaboratorDelete',
            'groupTags',
            'activeTaskCount',
            'completedTaskCount',
            'memberCount',
            'membersPreview',
            'updatedAt',
          ],
          properties: {
            isAdmin: { type: 'boolean' },
            id: { type: 'string', format: 'uuid' },
            title: { type: 'string' },
            ownerUid: { type: 'string' },
            role: {
              type: 'string',
              enum: ['owner', 'editor'],
            },
            membershipInstanceId: { type: 'string', format: 'uuid' },
            listRevision: { type: 'string', pattern: '^[1-9]\\d{0,18}$' },
            allowCollaboratorDelete: {
              type: 'boolean',
              description: '是否允许协作者删除清单内任意待办（默认 false）',
            },
            groupTags: {
              type: 'array',
              items: { type: 'string', minLength: 1, maxLength: 32 },
              description: '按顺序置顶展示的分组标签（最多 50 个）',
            },
            activeTaskCount: { type: 'integer', minimum: 0 },
            completedTaskCount: { type: 'integer', minimum: 0 },
            memberCount: { type: 'integer', minimum: 1 },
            membersPreview: {
              type: 'array',
              items: { $ref: '#/components/schemas/SharedMemberPreview' },
            },
            updatedAt: { type: 'string', format: 'date-time' },
          },
        },
        SharedListSummaryEnvelope: {
          type: 'object',
          required: ['list'],
          properties: {
            list: { $ref: '#/components/schemas/SharedListSummary' },
          },
        },
        SharedTaskValue: {
          type: 'object',
          additionalProperties: false,
          required: ['title', 'status'],
          properties: {
            title: { type: 'string', minLength: 1, maxLength: 512 },
            status: {
              type: 'string',
              enum: [
                'notStarted',
                'inProgress',
                'completed',
                'waitingOnOthers',
                'deferred',
              ],
            },
            importance: {
              type: 'string',
              enum: ['low', 'normal', 'high'],
            },
            body: {
              type: 'object',
              additionalProperties: false,
              required: ['content', 'contentType'],
              properties: {
                content: { type: 'string', maxLength: 20000 },
                contentType: { type: 'string', const: 'text' },
              },
            },
            dueDateTime: {
              type: 'object',
              additionalProperties: false,
              required: ['dateTime'],
              properties: {
                dateTime: { type: 'string' },
                timeZone: { type: 'string', maxLength: 100 },
              },
            },
            checklistItems: {
              type: 'array',
              maxItems: 100,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['id', 'displayName', 'isChecked'],
                properties: {
                  id: { type: 'string', maxLength: 64 },
                  displayName: { type: 'string', maxLength: 512 },
                  isChecked: { type: 'boolean' },
                },
              },
            },
            linkedResources: {
              type: 'array',
              maxItems: 20,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['webUrl'],
                properties: {
                  id: { type: 'string', maxLength: 64 },
                  webUrl: { type: 'string', format: 'uri', maxLength: 2048 },
                  displayName: { type: 'string', maxLength: 256 },
                },
              },
            },
            tags: {
              type: 'array',
              maxItems: 10,
              description: '共享任务标签数组（最多 10 个，单个不超过 32 字符；更新时省略表示保留服务端现有标签，显式传入 [] 表示清空并在持久化后省略该字段）',
              items: { type: 'string', minLength: 1, maxLength: 32 },
            },
            assigneeUid: {
              type: ['string', 'null'],
              maxLength: 128,
            },
          },
        },
        SharedTaskRecord: {
          type: 'object',
          required: [
            'id',
            'version',
            'value',
            'createdByUid',
            'updatedByUid',
            'completedByUid',
            'completedAt',
            'createdAt',
            'updatedAt',
            'deletedAt',
          ],
          properties: {
            canDelete: { type: 'boolean' },
            id: { type: 'string', format: 'uuid' },
            version: { type: 'integer', minimum: 1 },
            value: {
              oneOf: [
                { $ref: '#/components/schemas/SharedTaskValue' },
                { type: 'null' },
              ],
            },
            createdByUid: { type: 'string' },
            updatedByUid: { type: 'string' },
            completedByUid: {
              type: ['string', 'null'],
            },
            completedAt: {
              type: ['string', 'null'],
              format: 'date-time',
            },
            createdAt: { type: 'string', format: 'date-time' },
            lastActivityAt: {
              type: 'string',
              format: 'date-time',
              readOnly: true,
              description: '最近一次任务内容、重要性或状态变化的时间。整理清单、标签、排序和排期不改变此值。旧记录或旧回执缺失时按 updatedAt 处理。',
            },
            updatedAt: { type: 'string', format: 'date-time' },
            deletedAt: {
              type: ['string', 'null'],
              format: 'date-time',
            },
          },
        },
        SharedListSnapshot: {
          type: 'object',
          required: ['list', 'members', 'tasks'],
          properties: {
            list: {
              type: 'object',
              required: [
                'id',
                'title',
                'ownerUid',
                'role',
                'membershipInstanceId',
                'listRevision',
                'allowCollaboratorDelete',
                'groupTags',
                'updatedAt',
              ],
              properties: {
                isAdmin: { type: 'boolean' },
                id: { type: 'string', format: 'uuid' },
                title: { type: 'string' },
                ownerUid: { type: 'string' },
                role: {
                  type: 'string',
                  enum: ['owner', 'editor'],
                },
                membershipInstanceId: { type: 'string', format: 'uuid' },
                listRevision: { type: 'string', pattern: '^[1-9]\\d{0,18}$' },
                allowCollaboratorDelete: {
                  type: 'boolean',
                  description: '是否允许协作者删除清单内任意待办（默认 false）',
                },
                groupTags: {
                  type: 'array',
                  items: { type: 'string', minLength: 1, maxLength: 32 },
                  description: '按顺序置顶展示的分组标签（最多 50 个）',
                },
                updatedAt: { type: 'string', format: 'date-time' },
              },
            },
            members: {
              type: 'array',
              items: { $ref: '#/components/schemas/SharedMemberView' },
            },
            tasks: {
              type: 'array',
              items: { $ref: '#/components/schemas/SharedTaskRecord' },
            },
          },
        },
        SharedTaskMutationRequest: {
          type: 'object',
          additionalProperties: false,
          required: [
            'mutationId',
            'taskId',
            'membershipInstanceId',
            'expectedVersion',
            'value',
          ],
          properties: {
            mutationId: { type: 'string', format: 'uuid' },
            taskId: { type: 'string', format: 'uuid' },
            membershipInstanceId: { type: 'string', format: 'uuid' },
            expectedVersion: { type: 'integer', minimum: 0 },
            value: {
              oneOf: [
                { $ref: '#/components/schemas/SharedTaskValue' },
                { type: 'null' },
              ],
            },
          },
        },
        SharedTaskMutationResponse: {
          type: 'object',
          required: ['task', 'listRevision'],
          properties: {
            task: { $ref: '#/components/schemas/SharedTaskRecord' },
            listRevision: { type: 'string', pattern: '^[1-9]\\d{0,18}$' },
          },
        },
        SharedMutationConflictResponse: {
          type: 'object',
          required: ['statusCode', 'error'],
          properties: {
            statusCode: { type: 'integer', const: 409 },
            error: { type: 'string' },
            message: { type: 'string' },
            task: {
              oneOf: [
                { $ref: '#/components/schemas/SharedTaskRecord' },
                { type: 'null' },
              ],
            },
            listRevision: { type: 'string' },
          },
        },
        SharedInviteMeta: {
          type: 'object',
          required: [
            'id',
            'expiresAt',
            'maxUses',
            'useCount',
            'createdAt',
          ],
          properties: {
            id: { type: 'string', format: 'uuid' },
            expiresAt: { type: 'string', format: 'date-time' },
            maxUses: { type: 'integer', minimum: 1, maximum: 50 },
            useCount: { type: 'integer', minimum: 0 },
            createdAt: { type: 'string', format: 'date-time' },
          },
        },
        SharedInvitePreview: {
          type: 'object',
          required: [
            'listId',
            'listTitle',
            'ownerDisplayName',
            'ownerAvatarUrl',
            'memberCount',
            'maxMembers',
            'alreadyMember',
            'expiresAt',
          ],
          properties: {
            listId: { type: 'string', format: 'uuid' },
            listTitle: { type: 'string' },
            ownerDisplayName: { type: 'string' },
            ownerAvatarUrl: {
              type: ['string', 'null'],
            },
            memberCount: { type: 'integer', minimum: 1 },
            maxMembers: { type: 'integer', minimum: 1 },
            alreadyMember: { type: 'boolean' },
            expiresAt: { type: 'string', format: 'date-time' },
          },
        },
      },
    },
  }
}

export interface RenderScalarDocsHtmlOptions {
  specPath?: string
  title?: string
}

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

/**
 * Render a standalone interactive Scalar API Reference page backed by `/openapi.json`.
 */
export function renderScalarDocsHtml(options: RenderScalarDocsHtmlOptions = {}): string {
  const specPath = escapeHtmlAttr(options.specPath?.trim() || '/openapi.json')
  const title = escapeHtmlAttr(options.title?.trim() || '云乐坊待办同步 API 文档')
  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${title}</title>
  </head>
  <body>
    <script id="api-reference" type="application/json" data-url="${specPath}"></script>
    <script src="${SCALAR_SCRIPT_URL}" integrity="${SCALAR_SCRIPT_INTEGRITY}" crossorigin="anonymous"></script>
  </body>
</html>
`
}
