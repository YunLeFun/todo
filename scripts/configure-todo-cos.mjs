#!/usr/bin/env node
/**
 * Provision and verify the isolated private Tencent COS bucket for YunLeFun Todo attachments.
 * Uses pure Web Crypto / node:crypto COS V5 REST requests without extra SDK dependencies.
 */
import { createHash, createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import process from 'node:process'

function parseArgs(argv) {
  const args = {
    bucket: '',
    region: 'ap-guangzhou',
    corsOrigins: [],
    credFile: '',
    dryRun: false,
  }
  for (let i = 2; i < argv.length; i += 1) {
    const flag = argv[i]
    if (flag === '--bucket' && argv[i + 1])
      args.bucket = argv[++i].trim()
    else if (flag === '--region' && argv[i + 1])
      args.region = argv[++i].trim()
    else if (flag === '--cors-origin' && argv[i + 1])
      args.corsOrigins.push(...argv[++i].split(',').map(s => s.trim()).filter(Boolean))
    else if (flag === '--cred-file' && argv[i + 1])
      args.credFile = argv[++i].trim()
    else if (flag === '--dry-run')
      args.dryRun = true
    else
      throw new Error(`未知参数: ${flag}`)
  }
  if (!args.bucket)
    throw new Error('Usage: node scripts/configure-todo-cos.mjs --bucket <bucket-appid> [--region ap-guangzhou] [--cors-origin https://todo.yunle.fun] [--cred-file path]')
  if (args.corsOrigins.length === 0)
    args.corsOrigins.push('https://todo.yunle.fun')
  return args
}

function loadCredentials(credFile) {
  if (credFile) {
    const parsed = JSON.parse(readFileSync(credFile, 'utf8'))
    if (parsed.expiresAt !== undefined && parsed.expiresAt !== null) {
      const expiresAtSec = Number(parsed.expiresAt)
      if (Number.isFinite(expiresAtSec) && expiresAtSec > 0 && expiresAtSec * 1000 <= Date.now()) {
        throw new Error(`凭据文件已过期（expiresAt=${expiresAtSec}），请重新登录 tccli 或改用 COS_SECRET_ID / COS_SECRET_KEY 环境变量`)
      }
    }
    const secretId = String(parsed.SecretId ?? parsed.secretId ?? '').trim()
    const secretKey = String(parsed.SecretKey ?? parsed.secretKey ?? '').trim()
    const sessionToken = String(parsed.Token ?? parsed.sessionToken ?? parsed.token ?? '').trim()
    if (!secretId || !secretKey)
      throw new Error('凭据文件中缺少 SecretId 或 SecretKey')
    return { secretId, secretKey, sessionToken }
  }
  const secretId = String(process.env.COS_SECRET_ID ?? process.env.TENCENTCLOUD_SECRET_ID ?? '').trim()
  const secretKey = String(process.env.COS_SECRET_KEY ?? process.env.TENCENTCLOUD_SECRET_KEY ?? '').trim()
  const sessionToken = String(process.env.COS_SESSION_TOKEN ?? process.env.TENCENTCLOUD_SESSION_TOKEN ?? '').trim()
  if (!secretId || !secretKey)
    throw new Error('请通过 COS_SECRET_ID / COS_SECRET_KEY 环境变量或 --cred-file 提供 COS CAM 密钥')
  return { secretId, secretKey, sessionToken }
}

function camSafeUrlEncode(input) {
  return encodeURIComponent(input)
    .replace(/!/g, '%21')
    .replace(/\*/g, '%2A')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/'/g, '%27')
}

function escapeXml(raw) {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll('\'', '&apos;')
}

function buildAuthorization({ method, pathname, query, headers, secretId, secretKey }) {
  const startSec = Math.floor(Date.now() / 1000)
  const endSec = startSec + 120
  const keyTime = `${startSec};${endSec}`
  const signKey = createHmac('sha1', secretKey).update(keyTime).digest('hex')

  const headerEntries = Object.entries(headers)
    .map(([k, v]) => [
      k.toLowerCase(),
      String(v),
    ])
    .sort(([a], [b]) => (a < b
      ? -1
      : a > b
        ? 1
        : 0))
  const queryEntries = Object.entries(query)
    .map(([k, v]) => [
      k.toLowerCase(),
      String(v),
    ])
    .sort(([a], [b]) => (a < b
      ? -1
      : a > b
        ? 1
        : 0))

  const httpString = [
    method.toLowerCase(),
    pathname,
    queryEntries.map(([k, v]) => `${camSafeUrlEncode(k)}=${camSafeUrlEncode(v)}`).join('&'),
    headerEntries.map(([k, v]) => `${camSafeUrlEncode(k)}=${camSafeUrlEncode(v)}`).join('&'),
    '',
  ].join('\n')

  const httpHash = createHash('sha1').update(httpString).digest('hex')
  const stringToSign = `sha1\n${keyTime}\n${httpHash}\n`
  const signature = createHmac('sha1', signKey).update(stringToSign).digest('hex')

  return [
    'q-sign-algorithm=sha1',
    `q-ak=${secretId}`,
    `q-sign-time=${keyTime}`,
    `q-key-time=${keyTime}`,
    `q-header-list=${headerEntries.map(([k]) => k).join(';')}`,
    `q-url-param-list=${queryEntries.map(([k]) => k).join(';')}`,
    `q-signature=${signature}`,
  ].join('&')
}

async function cosRequest({ host, method, subresource = '', extraHeaders = {}, body = '', creds }) {
  const query = subresource
    ? { [subresource]: '' }
    : {}
  const headers = {
    host,
    ...extraHeaders,
  }
  if (creds.sessionToken)
    headers['x-cos-security-token'] = creds.sessionToken
  if (body) {
    headers['content-type'] = 'application/xml'
    headers['content-md5'] = createHash('md5').update(body, 'utf8').digest('base64')
  }

  const authorization = buildAuthorization({
    method,
    pathname: '/',
    query,
    headers,
    secretId: creds.secretId,
    secretKey: creds.secretKey,
  })
  const url = `https://${host}/${subresource
    ? `?${subresource}`
    : ''}`
  const response = await fetch(url, {
    method,
    headers: {
      ...headers,
      Authorization: authorization,
    },
    body: body || undefined,
  })
  const text = await response.text()
  return { status: response.status, ok: response.ok, text }
}

const args = parseArgs(process.argv)
const host = `${args.bucket}.cos.${args.region}.myqcloud.com`.toLowerCase()

const encryptionXml = `<ServerSideEncryptionConfiguration>
  <Rule>
    <ApplyServerSideEncryptionByDefault>
      <SSEAlgorithm>AES256</SSEAlgorithm>
    </ApplyServerSideEncryptionByDefault>
  </Rule>
</ServerSideEncryptionConfiguration>`

const corsRulesXml = args.corsOrigins
  .map((origin, idx) => `  <CORSRule>
    <ID>todo-web-${idx + 1}</ID>
    <AllowedOrigin>${escapeXml(origin)}</AllowedOrigin>
    <AllowedMethod>PUT</AllowedMethod>
    <AllowedMethod>GET</AllowedMethod>
    <AllowedMethod>HEAD</AllowedMethod>
    <AllowedHeader>Content-Type</AllowedHeader>
    <AllowedHeader>Content-Length</AllowedHeader>
    <AllowedHeader>x-cos-acl</AllowedHeader>
    <ExposeHeader>ETag</ExposeHeader>
    <MaxAgeSeconds>3600</MaxAgeSeconds>
  </CORSRule>`)
  .join('\n')

const corsXml = `<CORSConfiguration>\n${corsRulesXml}\n</CORSConfiguration>`

const lifecycleXml = `<LifecycleConfiguration>
  <Rule>
    <ID>expire-staging-1d</ID>
    <Filter><Prefix>staging/</Prefix></Filter>
    <Status>Enabled</Status>
    <Expiration><Days>1</Days></Expiration>
    <AbortIncompleteMultipartUpload><DaysAfterInitiation>1</DaysAfterInitiation></AbortIncompleteMultipartUpload>
  </Rule>
  <Rule>
    <ID>abort-incomplete-multipart-1d</ID>
    <Filter><Prefix>todo/</Prefix></Filter>
    <Status>Enabled</Status>
    <AbortIncompleteMultipartUpload><DaysAfterInitiation>1</DaysAfterInitiation></AbortIncompleteMultipartUpload>
  </Rule>
</LifecycleConfiguration>`

if (args.dryRun) {
  console.log(JSON.stringify({
    dryRun: true,
    bucket: args.bucket,
    region: args.region,
    host,
    acl: 'private',
    corsOrigins: args.corsOrigins,
    lifecycleRules: ['expire-staging-1d', 'abort-incomplete-multipart-1d'],
  }, null, 2))
  process.exit(0)
}

const creds = loadCredentials(args.credFile)

const headRes = await cosRequest({ host, method: 'HEAD', creds })
let bucketAction = 'existing'
if (headRes.status === 404) {
  const createRes = await cosRequest({
    host,
    method: 'PUT',
    extraHeaders: { 'x-cos-acl': 'private' },
    creds,
  })
  if (!createRes.ok)
    throw new Error(`创建桶失败 (HTTP ${createRes.status}): ${createRes.text}`)
  bucketAction = 'created'
}
else if (!headRes.ok) {
  throw new Error(`检查桶状态失败 (HTTP ${headRes.status}): ${headRes.text}`)
}

const aclRes = await cosRequest({
  host,
  method: 'PUT',
  subresource: 'acl',
  extraHeaders: { 'x-cos-acl': 'private' },
  creds,
})
if (!aclRes.ok)
  throw new Error(`强制私有 ACL 失败 (HTTP ${aclRes.status}): ${aclRes.text}`)

const encRes = await cosRequest({
  host,
  method: 'PUT',
  subresource: 'encryption',
  body: encryptionXml,
  creds,
})
if (!encRes.ok)
  throw new Error(`开启 AES256 加密失败 (HTTP ${encRes.status}): ${encRes.text}`)

const corsRes = await cosRequest({
  host,
  method: 'PUT',
  subresource: 'cors',
  body: corsXml,
  creds,
})
if (!corsRes.ok)
  throw new Error(`配置 CORS 失败 (HTTP ${corsRes.status}): ${corsRes.text}`)

const lifeRes = await cosRequest({
  host,
  method: 'PUT',
  subresource: 'lifecycle',
  body: lifecycleXml,
  creds,
})
if (!lifeRes.ok)
  throw new Error(`配置生命周期失败 (HTTP ${lifeRes.status}): ${lifeRes.text}`)

const verifyAclRes = await cosRequest({
  host,
  method: 'GET',
  subresource: 'acl',
  creds,
})
const verifyEncRes = await cosRequest({
  host,
  method: 'GET',
  subresource: 'encryption',
  creds,
})
const verifyCorsRes = await cosRequest({
  host,
  method: 'GET',
  subresource: 'cors',
  creds,
})
const verifyLifeRes = await cosRequest({
  host,
  method: 'GET',
  subresource: 'lifecycle',
  creds,
})
if (!verifyAclRes.ok || !verifyEncRes.ok || !verifyCorsRes.ok || !verifyLifeRes.ok)
  throw new Error('COS 桶配置回读校验失败，请检查桶权限与返回内容')
if (/AllUsers|AuthenticatedUsers/i.test(verifyAclRes.text))
  throw new Error('COS 桶 ACL 回读校验异常：检测到公共读写授权')
if (!verifyEncRes.text.includes('AES256') || !verifyLifeRes.text.includes('expire-staging-1d'))
  throw new Error('COS 桶加密或生命周期规则回读校验未生效')
if (!verifyCorsRes.text.includes('x-cos-acl') || !args.corsOrigins.every(origin => verifyCorsRes.text.includes(origin)))
  throw new Error('COS 桶 CORS 规则回读校验未包含预期 Origin 或 x-cos-acl')

console.log(JSON.stringify({
  ok: true,
  bucket: args.bucket,
  region: args.region,
  host,
  bucketAction,
  acl: 'private',
  encryption: 'AES256',
  corsOrigins: args.corsOrigins,
  lifecycleRules: ['expire-staging-1d', 'abort-incomplete-multipart-1d'],
  verified: true,
}, null, 2))
