import { computed, ref } from 'vue'
import { getTodoConfig } from '@/config/env'
import { buildAuthorizeUrl, exchangeAuthorizationCode } from './oauth-client'
import { computeCodeChallenge, consumePendingAuthFlow, generateRandomToken, savePendingAuthFlow } from './pkce'
import { createTokenManager } from './token-manager'

const config = getTodoConfig()
export const sharedTokenManager = createTokenManager({ config })

const snapshot = ref(sharedTokenManager.getSnapshot())
sharedTokenManager.subscribe((next) => {
  snapshot.value = next
})

/**
 * Reactive authentication composable for the Todo Web SPA.
 */
export function useAuth() {
  const status = computed(() => snapshot.value.status)
  const uid = computed(() => snapshot.value.uid)
  const sessionId = computed(() => snapshot.value.sessionId)
  const isAuthenticated = computed(() => snapshot.value.status === 'authenticated')
  const needsReauth = computed(() => snapshot.value.status === 'reauth_required')

  async function beginAuthFlow(prompt?: 'login select_account'): Promise<void> {
    const redirectUri = `${window.location.origin}/auth/callback`
    const state = generateRandomToken(24)
    const nonce = generateRandomToken(24)
    const codeVerifier = generateRandomToken(32)
    const codeChallenge = await computeCodeChallenge(codeVerifier)

    savePendingAuthFlow({
      state,
      nonce,
      codeVerifier,
      redirectUri,
      createdAt: Date.now(),
    })

    window.location.assign(buildAuthorizeUrl(config, {
      redirectUri,
      state,
      nonce,
      codeChallenge,
      prompt,
    }))
  }

  async function startLogin(): Promise<void> {
    return beginAuthFlow()
  }

  async function switchAccount(): Promise<void> {
    return beginAuthFlow('login select_account')
  }

  async function completeCallback(searchParams: URLSearchParams): Promise<string> {
    const oauthError = searchParams.get('error')
    if (oauthError) {
      const description = searchParams.get('error_description') || oauthError
      throw new Error(`授权未完成：${description}`)
    }

    const code = searchParams.get('code') || ''
    const state = searchParams.get('state') || ''
    if (!code || !state)
      throw new Error('回调参数缺少授权码或状态校验')

    const flow = consumePendingAuthFlow(state)
    if (!flow)
      throw new Error('授权会话已过期或状态不匹配，请重新发起登录')

    const tokens = await exchangeAuthorizationCode(config, {
      code,
      redirectUri: flow.redirectUri,
      codeVerifier: flow.codeVerifier,
    })

    // Confirm authoritative subject from GET /v1/todos/sync before binding local session & UID partition.
    const probe = await fetch(`${config.apiOrigin}/v1/todos/sync?cursor=0&limit=1`, {
      method: 'GET',
      credentials: 'omit',
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
      },
    })

    if (!probe.ok) {
      if (probe.status === 403)
        throw new Error('当前账号尚未开通云乐坊待办访问权限，请确认生产白名单或账号状态')
      throw new Error(`核对账号主体失败（HTTP ${probe.status}）`)
    }

    const subject = probe.headers.get('Yunle-Todo-Subject')?.trim()
    if (!subject)
      throw new Error('同步服务未返回 Yunle-Todo-Subject 响应头，请检查服务端 CORS exposedHeaders 配置')

    sharedTokenManager.setSession(subject, tokens)
    return subject
  }

  function signOut(): void {
    sharedTokenManager.clearSession()
  }

  return {
    config,
    status,
    uid,
    sessionId,
    isAuthenticated,
    needsReauth,
    startLogin,
    switchAccount,
    completeCallback,
    signOut,
  }
}
