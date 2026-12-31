export type AuthLocale = 'zh-CN' | 'en'

export type AuthReauthReason
  = | 'session_ended'
    | 'session_expired'
    | 'phone_verification_required'
    | 'admission_inconsistent'
    | 'account_disabled'
    | 'access_denied'

export const AUTH_REAUTH_REASONS: ReadonlySet<AuthReauthReason> = new Set([
  'session_ended',
  'session_expired',
  'phone_verification_required',
  'admission_inconsistent',
  'account_disabled',
  'access_denied',
])

export function isAuthReauthReason(value: unknown): value is AuthReauthReason {
  return typeof value === 'string' && AUTH_REAUTH_REASONS.has(value as AuthReauthReason)
}

export function resolveAuthLocale(explicitLocale?: string): AuthLocale {
  const candidate = explicitLocale
    ?? (typeof navigator !== 'undefined'
      ? (navigator.languages?.[0] ?? navigator.language)
      : undefined)
  if (candidate && candidate.trim().toLowerCase().startsWith('en'))
    return 'en'
  return 'zh-CN'
}

export function isTerminalRefreshFailure(status: number, _code?: string): boolean {
  return status === 400 || status === 401 || status === 403
}

export function classifyAdmissionCode(code?: string): AuthReauthReason {
  switch (code) {
    case 'PHONE_VERIFICATION_REQUIRED':
      return 'phone_verification_required'
    case 'ADMISSION_INCONSISTENT':
      return 'admission_inconsistent'
    case 'ACCOUNT_DISABLED':
    case 'inactive_account':
      return 'account_disabled'
    default:
      return 'access_denied'
  }
}

export function classifyRefreshFailure(status: number, code: string, rawMessage: string): AuthReauthReason {
  if (status === 403)
    return classifyAdmissionCode(code)
  const lower = rawMessage.toLowerCase()
  if (lower.includes('session not found') || lower.includes('grant revoked'))
    return 'session_ended'
  return 'session_expired'
}

export function formatReauthReasonMessage(reason: AuthReauthReason, locale?: string): string {
  const en = resolveAuthLocale(locale) === 'en'
  switch (reason) {
    case 'session_ended':
      return en
        ? 'Your sign-in session is no longer active. Your local data is safely preserved — please sign in again to resume cloud sync.'
        : '当前登录会话已失效，本地数据已安全保留，请重新授权以恢复云同步。'
    case 'session_expired':
      return en
        ? 'Your sign-in has expired. Your local data is safely preserved — please sign in again to resume cloud sync.'
        : '登录状态已过期，本地数据已安全保留，请重新授权以恢复云同步。'
    case 'phone_verification_required':
      return en
        ? 'Please link a Mainland China phone number in YunLeFun Security Settings, then sign in again.'
        : '请在云乐坊安全设置中绑定中国大陆手机号，再重新授权。'
    case 'admission_inconsistent':
      return en
        ? 'Your account verification record is inconsistent. Please contact YunLeFun Support — no need to change your phone number.'
        : '账号验证记录异常，请联系云乐坊客服核对，无需更换手机号。'
    case 'account_disabled':
      return en
        ? 'This account is disabled or restricted. Please check your account status on YunLeFun.'
        : '此账号已停用或受限，请在云乐坊查看账号状态。'
    case 'access_denied':
      return en
        ? 'This account does not have access to YunTodo. Please switch accounts or contact an administrator.'
        : '请切换账号，或联系管理员确认云待办访问权限。'
  }
}

export function formatReauthBanner(
  reason: AuthReauthReason | null | undefined,
  pendingCount: number,
  locale?: string,
): string {
  const effectiveReason: AuthReauthReason = reason ?? 'session_expired'
  const en = resolveAuthLocale(locale) === 'en'
  if (pendingCount <= 0)
    return formatReauthReasonMessage(effectiveReason, locale)

  if (en) {
    const noun = pendingCount === 1
      ? 'change is'
      : 'changes are'
    switch (effectiveReason) {
      case 'session_ended':
        return `Your sign-in session is no longer active. ${pendingCount} offline ${noun} safely preserved and will sync once you sign in again.`
      case 'phone_verification_required':
        return `Please link a Mainland China phone number in YunLeFun Security Settings, then sign in again. ${pendingCount} offline ${noun} safely preserved.`
      case 'admission_inconsistent':
        return `Your account verification record is inconsistent. Please contact YunLeFun Support — no need to change your phone number. ${pendingCount} offline ${noun} safely preserved.`
      case 'account_disabled':
        return `This account is disabled or restricted. Please check your account status on YunLeFun. ${pendingCount} offline ${noun} safely preserved.`
      case 'access_denied':
        return `This account does not have access to YunTodo. Please switch accounts or contact an administrator. ${pendingCount} offline ${noun} safely preserved.`
      case 'session_expired':
      default:
        return `Your YunLeFun sign-in has expired. ${pendingCount} offline ${noun} safely preserved and will sync once you sign in again.`
    }
  }

  switch (effectiveReason) {
    case 'session_ended':
      return `当前登录会话已失效。你离线编辑的 ${pendingCount} 条更改已安全保留，重新授权后继续提交。`
    case 'phone_verification_required':
      return `请在云乐坊安全设置中绑定中国大陆手机号，再重新授权。你离线编辑的 ${pendingCount} 条更改已安全保留。`
    case 'admission_inconsistent':
      return `账号验证记录异常，请联系云乐坊客服核对，无需更换手机号。你离线编辑的 ${pendingCount} 条更改已安全保留。`
    case 'account_disabled':
      return `此账号已停用或受限，请在云乐坊查看账号状态。你离线编辑的 ${pendingCount} 条更改已安全保留。`
    case 'access_denied':
      return `请切换账号，或联系管理员确认云待办访问权限。你离线编辑的 ${pendingCount} 条更改已安全保留。`
    case 'session_expired':
    default:
      return `云乐坊登录授权已过期。你离线编辑的 ${pendingCount} 条更改已安全保留，重新登录后继续提交。`
  }
}

export function formatReauthToast(reason: AuthReauthReason | null | undefined, locale?: string): string {
  const effectiveReason: AuthReauthReason = reason ?? 'session_expired'
  if (
    effectiveReason === 'phone_verification_required'
    || effectiveReason === 'admission_inconsistent'
    || effectiveReason === 'account_disabled'
    || effectiveReason === 'access_denied'
  ) {
    return formatReauthReasonMessage(effectiveReason, locale)
  }
  const en = resolveAuthLocale(locale) === 'en'
  if (en) {
    return effectiveReason === 'session_ended'
      ? 'Your sign-in session is no longer active. Please sign in again before syncing.'
      : 'Your sign-in has expired. Please sign in again before syncing.'
  }
  return effectiveReason === 'session_ended'
    ? '当前登录会话已失效，请重新授权后再同步'
    : '登录授权已过期，请重新授权后再同步'
}

export function formatAdmissionError(
  code: string | undefined,
  returnTo: string,
  locale?: string,
): { kind: 'phone' | 'denied', title: string, message: string } {
  const en = resolveAuthLocale(locale) === 'en'
  if (code === 'PHONE_VERIFICATION_REQUIRED') {
    return {
      kind: 'phone',
      title: en ? 'Phone verification required' : '需要验证手机号',
      message: en
        ? 'Please link a Mainland China phone number on YunLeFun, then return here to sign in again.'
        : '请在云乐坊绑定中国大陆手机号，完成后回到此页重新授权。',
    }
  }
  if (code === 'ADMISSION_INCONSISTENT') {
    return {
      kind: 'denied',
      title: en ? 'Account verification issue' : '账号验证记录异常',
      message: en
        ? 'Please contact YunLeFun Support to check your verification record — no need to change your phone number.'
        : '请联系云乐坊客服核对验证记录，无需更换手机号。',
    }
  }
  if (code === 'ACCOUNT_DISABLED') {
    return {
      kind: 'denied',
      title: en ? 'Account disabled or restricted' : '此账号已停用或受限',
      message: en
        ? 'Please check your account status on YunLeFun, or switch accounts to continue.'
        : '请在云乐坊查看账号状态，或切换账号后继续。',
    }
  }
  return {
    kind: 'denied',
    title: en ? 'No access for this account' : '此账号暂无访问权限',
    message: returnTo === '/join'
      ? (en
          ? 'Please switch to the invited account, or contact the list owner to confirm access.'
          : '请切换到受邀账号，或联系清单发起人确认访问权限。')
      : (en
          ? 'Please switch accounts, or contact an administrator to confirm YunTodo access. You can sign in again once enabled.'
          : '请切换账号，或联系管理员确认云待办访问权限。权限开通后可重新授权。'),
  }
}

export function formatCallbackError(oauthError: string, locale?: string): string {
  const en = resolveAuthLocale(locale) === 'en'
  if (oauthError === 'access_denied') {
    return en
      ? 'Authorization was cancelled. You can authorize again or return to your todos.'
      : '此次授权已取消。你可以重新授权或返回待办。'
  }
  return en
    ? 'The sign-in session could not be completed. Please authorize again.'
    : '登录会话未能完成，请重新授权。'
}

export function formatCodeExchangeError(
  status: number,
  code: string,
  rawMessage: string,
  locale?: string,
): string {
  const en = resolveAuthLocale(locale) === 'en'
  if (status >= 500 || status === 429) {
    return en
      ? 'Sign-in service is temporarily unavailable. Please try again later.'
      : '登录服务暂时不可用，请稍后重试。'
  }
  if (status === 403)
    return formatAdmissionError(code, '/', locale).message
  const lower = rawMessage.toLowerCase()
  if (lower.includes('session not found') || lower.includes('grant revoked'))
    return formatReauthReasonMessage('session_ended', locale)
  if (code === 'invalid_grant') {
    return en
      ? 'The authorization code is invalid or expired. Please sign in again.'
      : '授权码已过期或无效，请重新发起登录。'
  }
  return en
    ? 'Could not complete sign-in. Please try again.'
    : '登录未能完成，请重新发起登录。'
}

export function formatAuthUiText(locale?: string) {
  const en = resolveAuthLocale(locale) === 'en'
  return {
    notSignedIn: en ? 'Not signed in to a YunLeFun account.' : '尚未登录云乐坊账号',
    accountSwitched: en
      ? 'The account has changed. Please retry with the current session.'
      : '账号已切换，请使用当前会话重试',
    sessionChangedSync: en
      ? 'The sign-in session changed. Please sync again.'
      : '登录会话已变更，请重新同步',
    sessionChangedRetry: en
      ? 'The sign-in session changed. Please try again.'
      : '登录会话已变更，请重新操作',
    accountStateChanged: en
      ? 'The account status changed. Please sign in again.'
      : '账号状态已变更，请重新登录',
    reauthButton: en ? 'Re-authorize' : '重新授权',
    accountTitleReauth: en ? 'Authorization expired' : '授权已过期',
    accountSubtitleReauth: (pendingCount: number) => en
      ? `${pendingCount} pending ${pendingCount === 1
        ? 'change'
        : 'changes'} kept locally`
      : `待发送 ${pendingCount} 条本地保留`,
    callbackLoadingTitle: en ? 'Signing in to YunTodo' : '正在登录云待办',
    callbackLoadingSubtitle: en ? 'Confirming your account and sync permissions…' : '正在确认账号和同步权限，请稍候。',
    callbackPhoneTitle: en ? 'Phone verification required' : '需要验证手机号',
    callbackAbortedTitle: en ? 'Account switch cancelled' : '已取消账号切换',
    callbackFailedTitle: en ? 'Authorization incomplete' : '授权未完成',
    callbackOpenFailed: en ? 'Unable to open YunLeFun right now. Please try again later.' : '暂时无法打开云乐坊，请稍后重试。',
    callbackLoginFailed: en ? 'Unable to sign in right now. Please try again later.' : '暂时无法登录，请稍后重试。',
    callbackBindPhone: en ? 'Link phone number' : '前往绑定手机号',
    callbackSwitchAccount: en ? 'Switch YunLeFun account' : '切换云乐坊账号',
    callbackBackToTodos: en ? 'Return to todos' : '返回待办',
    callbackBackToLocal: en ? 'Return to local mode' : '返回本地模式',
    signOutFailed: en
      ? 'Could not sign out. Please check browser storage permissions and try again.'
      : '退出账号失败，请检查浏览器存储权限后重试',
    pendingPeerCredentials: en
      ? 'Waiting for another tab to finish saving sign-in credentials. Please try again.'
      : '正在等待另一标签页完成登录凭据保存，请稍后重试',
    callbackProductName: en ? 'YunTodo' : '云待办',
    callbackAccountLabel: en ? 'YunLeFun Account' : '云乐坊账号',
    runtimeConfigDegraded: en
      ? 'Failed to load runtime configuration. Please refresh and try again.'
      : '未能加载服务端运行配置，请刷新页面后重试',
    issuerMismatch: en
      ? 'The authorization issuer does not match. Please sign in again.'
      : '授权签发方不匹配，请重新发起登录',
    invalidCallbackParams: en
      ? 'Invalid authorization callback parameters. Please sign in again.'
      : '授权回调参数无效，请重新发起登录。',
    flowExpired: en
      ? 'The authorization session expired or did not match. Please sign in again.'
      : '授权会话已过期或状态不匹配，请重新发起登录',
  }
}
