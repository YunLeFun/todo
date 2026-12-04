export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function renderShell(title: string, body: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="color-scheme" content="light dark" />
  <title>${escapeHtml(title)} · 云待办</title>
  <style>
    :root { color-scheme: light dark; --bg:#f8fafc; --card:#ffffff; --fg:#0f172a; --muted:#64748b; --border:#e2e8f0; --brand:#2563eb; --brand-hover:#1d4ed8; --danger:#dc2626; --danger-bg:#fef2f2; --ok:#16a34a; --ok-bg:#f0fdf4; }
    @media (prefers-color-scheme: dark) {
      :root { --bg:#09090b; --card:#18181b; --fg:#f4f4f5; --muted:#a1a1aa; --border:#27272a; --brand:#3b82f6; --brand-hover:#2563eb; --danger:#f87171; --danger-bg:#2a1215; --ok:#4ade80; --ok-bg:#052e16; }
    }
    * { box-sizing: border-box; }
    body { margin:0; min-height:100svh; display:grid; place-items:center; padding:16px; background:var(--bg); color:var(--fg); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif; line-height:1.5; }
    .card { width:100%; max-width:420px; background:var(--card); border:1px solid var(--border); border-radius:16px; padding:24px; box-shadow:0 12px 32px rgba(0,0,0,0.08); }
    h1 { margin:0 0 4px; font-size:20px; font-weight:600; }
    .sub { margin:0 0 18px; font-size:13px; color:var(--muted); }
    .alert { padding:10px 12px; border-radius:10px; font-size:13px; margin-bottom:14px; }
    .alert.err { background:var(--danger-bg); color:var(--danger); border:1px solid color-mix(in srgb, var(--danger) 30%, transparent); }
    .alert.ok { background:var(--ok-bg); color:var(--ok); border:1px solid color-mix(in srgb, var(--ok) 30%, transparent); }
    label { display:block; font-size:13px; font-weight:500; margin:12px 0 6px; }
    input[type="text"], input[type="password"] { width:100%; padding:10px 12px; border:1px solid var(--border); border-radius:10px; background:transparent; color:var(--fg); font-size:14px; }
    .btn { width:100%; margin-top:16px; padding:10px 14px; border:none; border-radius:10px; background:var(--brand); color:#fff; font-size:14px; font-weight:600; cursor:pointer; }
    .btn:hover { background:var(--brand-hover); }
    .btn.secondary { background:transparent; color:var(--fg); border:1px solid var(--border); margin-top:10px; }
    .btn.danger { background:var(--danger); }
    .divider { margin:18px 0; border-top:1px solid var(--border); }
    .meta { font-size:12px; color:var(--muted); background:color-mix(in srgb, var(--muted) 10%, transparent); border-radius:10px; padding:10px 12px; margin-bottom:14px; word-break:break-all; }
    details summary { cursor:pointer; font-size:13px; color:var(--brand); font-weight:500; margin-top:14px; }
  </style>
</head>
<body>
  <main class="card">
    ${body}
  </main>
</body>
</html>`
}

export function renderAuthErrorPage(title: string, message: string): string {
  return renderShell(title, `
    <h1>${escapeHtml(title)}</h1>
    <p class="sub">云待办自建认证服务</p>
    <div class="alert err">${escapeHtml(message)}</div>
  `)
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

  return renderShell('登录云待办', `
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
  `)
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
  return renderShell('确认授权', `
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
  `)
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
    return renderShell('账号管理', `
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
    `)
  }

  return renderShell('账号管理', `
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
  `)
}
