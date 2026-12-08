import type { YunlePageTone } from '../ui/yunle-page.js'
import { escapeHtml, renderYunlePageShell } from '../ui/yunle-page.js'

export { escapeHtml }

function renderAuthShell(
  title: string,
  statusBadge: { label: string, tone: YunlePageTone },
  body: string,
  footer?: string,
): string {
  return renderYunlePageShell({
    title,
    eyebrow: '云乐坊 · 云待办',
    statusBadge,
    maxWidthPx: 420,
    body,
    footer,
  })
}

export function renderAuthErrorPage(title: string, message: string): string {
  return renderAuthShell(
    title,
    { label: '授权提示', tone: 'danger' },
    `
      <h1>${escapeHtml(title)}</h1>
      <p class="sub">云待办自建认证服务</p>
      <div class="alert err">${escapeHtml(message)}</div>
    `,
    '现在可以关闭此浏览器标签页，返回云待办客户端重新发起操作。',
  )
}

export function renderLoginPage(params: {
  txId: string
  csrfToken: string
  clientDisplayName: string
  registrationEnabled: boolean
  actionPath: string
  error?: string
  defaultUsername?: string
}): string {
  const errHtml = params.error
    ? `<div class="alert err">${escapeHtml(params.error)}</div>`
    : ''
  const regHtml = params.registrationEnabled
    ? `<details>
        <summary>使用家庭邀请码注册新账号</summary>
        <form method="post" action="${escapeHtml(params.actionPath)}">
          <input type="hidden" name="tx_id" value="${escapeHtml(params.txId)}" />
          <input type="hidden" name="csrf_token" value="${escapeHtml(params.csrfToken)}" />
          <input type="hidden" name="action" value="register" />
          <label for="reg-invite">邀请码</label>
          <input id="reg-invite" type="password" name="invite_code" required autocomplete="off" />
          <label for="reg-username">用户名（字母/数字/._-）</label>
          <input id="reg-username" type="text" name="username" required minlength="2" maxlength="32" autocomplete="username" />
          <label for="reg-display">显示名称</label>
          <input id="reg-display" type="text" name="display_name" maxlength="64" placeholder="可选" />
          <label for="reg-password">密码（至少 8 位）</label>
          <input id="reg-password" type="password" name="password" required minlength="8" autocomplete="new-password" />
          <button class="btn secondary" type="submit">注册并授权</button>
        </form>
      </details>`
    : ''

  return renderAuthShell(
    '登录云待办',
    { label: '身份认证', tone: 'brand' },
    `
      <h1>登录云待办</h1>
      <p class="sub">正在授权访问：${escapeHtml(params.clientDisplayName)}</p>
      ${errHtml}
      <form method="post" action="${escapeHtml(params.actionPath)}">
        <input type="hidden" name="tx_id" value="${escapeHtml(params.txId)}" />
        <input type="hidden" name="csrf_token" value="${escapeHtml(params.csrfToken)}" />
        <input type="hidden" name="action" value="login" />
        <label for="login-username">用户名</label>
        <input id="login-username" type="text" name="username" required autocomplete="username" value="${escapeHtml(params.defaultUsername ?? '')}" />
        <label for="login-password">密码</label>
        <input id="login-password" type="password" name="password" required autocomplete="current-password" />
        <button class="btn" type="submit">登录并继续</button>
      </form>
      ${regHtml}
    `,
  )
}

export function renderConsentPage(params: {
  txId: string
  csrfToken: string
  clientDisplayName: string
  username: string
  displayName: string
  scopes: string
  actionPath: string
}): string {
  return renderAuthShell(
    '确认授权',
    { label: '授权确认', tone: 'info' },
    `
      <h1>确认授权</h1>
      <p class="sub">${escapeHtml(params.displayName)}（@${escapeHtml(params.username)}）</p>
      <div class="meta">
        <div><strong>应用</strong>：${escapeHtml(params.clientDisplayName)}</div>
        <div><strong>权限</strong>：${escapeHtml(params.scopes)}</div>
      </div>
      <form method="post" action="${escapeHtml(params.actionPath)}">
        <input type="hidden" name="tx_id" value="${escapeHtml(params.txId)}" />
        <input type="hidden" name="csrf_token" value="${escapeHtml(params.csrfToken)}" />
        <input type="hidden" name="action" value="consent_approve" />
        <button class="btn" type="submit">允许访问云待办</button>
      </form>
      <form method="post" action="${escapeHtml(params.actionPath)}">
        <input type="hidden" name="tx_id" value="${escapeHtml(params.txId)}" />
        <input type="hidden" name="csrf_token" value="${escapeHtml(params.csrfToken)}" />
        <input type="hidden" name="action" value="switch_account" />
        <button class="btn secondary" type="submit">切换其他账号</button>
      </form>
      <form method="post" action="${escapeHtml(params.actionPath)}">
        <input type="hidden" name="tx_id" value="${escapeHtml(params.txId)}" />
        <input type="hidden" name="csrf_token" value="${escapeHtml(params.csrfToken)}" />
        <input type="hidden" name="action" value="consent_deny" />
        <button class="btn secondary" type="submit">拒绝授权</button>
      </form>
    `,
  )
}

export function renderAccountPage(params: {
  user: { username: string, displayName: string, role: string } | null
  csrfToken: string
  actionPath: string
  notice?: string
  error?: string
}): string {
  const alertHtml = params.error
    ? `<div class="alert err">${escapeHtml(params.error)}</div>`
    : params.notice
      ? `<div class="alert ok">${escapeHtml(params.notice)}</div>`
      : ''

  if (!params.user) {
    return renderAuthShell(
      '账号管理',
      { label: '账号中心', tone: 'brand' },
      `
        <h1>自建账号管理</h1>
        <p class="sub">登录后可修改昵称、密码或注销当前设备会话</p>
        ${alertHtml}
        <form method="post" action="${escapeHtml(params.actionPath)}">
          <input type="hidden" name="csrf_token" value="${escapeHtml(params.csrfToken)}" />
          <input type="hidden" name="action" value="account_login" />
          <label for="acc-username">用户名</label>
          <input id="acc-username" type="text" name="username" required autocomplete="username" />
          <label for="acc-password">密码</label>
          <input id="acc-password" type="password" name="password" required autocomplete="current-password" />
          <button class="btn" type="submit">登录账号中心</button>
        </form>
      `,
    )
  }

  return renderAuthShell(
    '账号管理',
    { label: '账号中心', tone: 'success' },
    `
      <h1>账号设置</h1>
      <p class="sub">${escapeHtml(params.user.displayName)}（@${escapeHtml(params.user.username)} · ${escapeHtml(params.user.role)}）</p>
      ${alertHtml}
      <form method="post" action="${escapeHtml(params.actionPath)}">
        <input type="hidden" name="csrf_token" value="${escapeHtml(params.csrfToken)}" />
        <input type="hidden" name="action" value="update_profile" />
        <label for="acc-display">显示名称</label>
        <input id="acc-display" type="text" name="display_name" required maxlength="64" value="${escapeHtml(params.user.displayName)}" />
        <button class="btn" type="submit">保存显示名称</button>
      </form>
      <div class="divider"></div>
      <form method="post" action="${escapeHtml(params.actionPath)}">
        <input type="hidden" name="csrf_token" value="${escapeHtml(params.csrfToken)}" />
        <input type="hidden" name="action" value="change_password" />
        <label for="acc-cur-pw">当前密码</label>
        <input id="acc-cur-pw" type="password" name="current_password" required autocomplete="current-password" />
        <label for="acc-new-pw">新密码（至少 8 位）</label>
        <input id="acc-new-pw" type="password" name="new_password" required minlength="8" autocomplete="new-password" />
        <button class="btn" type="submit">修改密码并下线其他设备</button>
      </form>
      <form method="post" action="${escapeHtml(params.actionPath)}">
        <input type="hidden" name="csrf_token" value="${escapeHtml(params.csrfToken)}" />
        <input type="hidden" name="action" value="revoke_sessions" />
        <button class="btn danger" type="submit">撤销所有已登录客户端令牌</button>
      </form>
      <form method="post" action="${escapeHtml(params.actionPath)}">
        <input type="hidden" name="csrf_token" value="${escapeHtml(params.csrfToken)}" />
        <input type="hidden" name="action" value="logout" />
        <button class="btn secondary" type="submit">退出账号中心</button>
      </form>
    `,
  )
}
