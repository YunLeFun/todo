export interface BuildOpenApiSpecOptions {
  serverUrl?: string
  authOrigin?: string
}

const DEFAULT_SERVER_URL = 'https://todo-api.yunle.fun'
const DEFAULT_AUTH_ORIGIN = 'https://auth.yunle.fun'

function normalizeOrigin(raw: string | undefined, fallback: string): string {
  const trimmed = raw?.trim().replace(/\/+$/, '')
  return trimmed || fallback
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
      description: '离线优先跨端待办增量同步、幂等变更、批量迁移导入与全量备份导出协议。所有客户端通过 OAuth2 S256 PKCE 换取短效 `at+jwt` 资源令牌并按 `Yunle-Todo-Subject` 隔离本地数据分区。',
    },
    servers: [
      {
        url: serverUrl,
        description: 'Todo Sync API Origin',
      },
    ],
    tags: [
      { name: 'System', description: '健康检查与规范发现' },
      { name: 'Sync', description: '增量同步与备份导出' },
      { name: 'Mutations', description: '版本乐观锁与幂等写入' },
      { name: 'Import', description: '批量迁移导入（预览与原子写入）' },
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
        get: {
          tags: ['Sync'],
          summary: '按游标增量拉取清单、待办与墓碑删除记录',
          operationId: 'syncTodos',
          security: [
            {
              oauth2: ['todos:read'],
            },
            { bearerAuth: [] },
          ],
          parameters: [
            {
              name: 'cursor',
              in: 'query',
              required: false,
              description: '64 位非负整数游标字符串，首次拉取传 `"0"`',
              schema: { type: 'string', pattern: '^\\d{1,19}$', default: '0' },
            },
            {
              name: 'limit',
              in: 'query',
              required: false,
              description: '单页返回条数（1–100，默认 50）',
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
      '/v1/todos/mutations': {
        post: {
          tags: ['Mutations'],
          summary: '幂等写入单条清单或待办变更（新建 / 更新 / 墓碑删除）',
          operationId: 'applyTodoMutation',
          security: [
            {
              oauth2: ['todos:write'],
            },
            { bearerAuth: [] },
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
            {
              oauth2: ['todos:write'],
            },
            { bearerAuth: [] },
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
            {
              oauth2: ['todos:write'],
            },
            { bearerAuth: [] },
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
              description: '逐条返回实际导入结果（`created` / `existing` / `conflict` / `deleted` / `missing_list`）',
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
      '/v1/todos/export': {
        get: {
          tags: ['Sync'],
          summary: '导出当前账号全部存活清单与待办的 JSON 快照',
          operationId: 'exportTodos',
          security: [
            {
              oauth2: ['todos:read'],
            },
            { bearerAuth: [] },
          ],
          responses: {
            200: {
              description: '全量 JSON 备份快照',
              headers: subjectHeaderRef,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ExportSnapshot' },
                },
              },
            },
            ...standardAuthErrors,
          },
        },
      },
    },
    components: {
      securitySchemes: {
        oauth2: {
          type: 'oauth2',
          description: 'OAuth 2.0 授权码 + S256 PKCE（`resource` 须指定为本 API 域名）',
          flows: {
            authorizationCode: {
              authorizationUrl: `${authOrigin}/api/auth/oauth2/authorize`,
              tokenUrl: `${authOrigin}/api/auth/oauth2/token`,
              scopes: {
                'openid': 'OpenID Connect 主体标识',
                'profile': '读取显示昵称与头像（/oauth2/userinfo）',
                'offline_access': '签发轮换 Refresh Token',
                'todos:read': '读取增量同步与导出全量快照',
                'todos:write': '提交变更与执行批量导入',
              },
            },
          },
        },
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'at+jwt',
          description: '由认证服务签发的短效 `at+jwt` 访问令牌',
        },
      },
      headers: {
        YunleTodoSubject: {
          description: '经服务端验签确认的权威账号主体 UID，客户端用于隔离本地存储分区与校验账号一致',
          schema: { type: 'string' },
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
              type: ['string', 'null'],
              description: '所属清单 UUID；省略或为 null 表示放在默认收件箱',
            },
          },
        },
        TodoRecord: {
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
            kind: {
              type: 'string',
              enum: ['list', 'task'],
            },
            version: { type: 'integer', minimum: 1 },
            value: {
              oneOf: [
                { $ref: '#/components/schemas/TodoListValue' },
                { $ref: '#/components/schemas/TodoTaskValue' },
                { type: 'null' },
              ],
            },
            updatedAt: { type: 'string', format: 'date-time' },
            deletedAt: {
              type: ['string', 'null'],
              format: 'date-time',
            },
          },
        },
        SyncPage: {
          type: 'object',
          required: ['records', 'cursor', 'hasMore'],
          properties: {
            records: {
              type: 'array',
              items: { $ref: '#/components/schemas/TodoRecord' },
            },
            cursor: { type: 'string', pattern: '^\\d+$' },
            hasMore: { type: 'boolean' },
          },
        },
        MutationRequest: {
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
            kind: {
              type: 'string',
              enum: ['list', 'task'],
            },
            version: { type: 'integer', minimum: 0, maximum: 2147483647 },
            removeGroup: {
              type: 'boolean',
              description: 'Web 端明确将清单移出分组时传 true；旧版 Web 未传 group 时服务端保留原分组',
            },
            value: {
              oneOf: [
                { $ref: '#/components/schemas/TodoListValue' },
                { $ref: '#/components/schemas/TodoTaskValue' },
                { type: 'null' },
              ],
            },
          },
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
        ImportMutationItem: {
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
            kind: {
              type: 'string',
              enum: ['list', 'task'],
            },
            version: { type: 'integer', const: 0 },
            value: {
              oneOf: [
                { $ref: '#/components/schemas/TodoListValue' },
                { $ref: '#/components/schemas/TodoTaskValue' },
              ],
            },
          },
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
    <script id="api-reference" data-url="${specPath}"></script>
    <script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference"></script>
  </body>
</html>
`
}
