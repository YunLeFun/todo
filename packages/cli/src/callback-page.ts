// The listener closes after handling a login. Keep the page self-contained
// and use only local copy, never OAuth parameters or provider error descriptions.
const results = {
  success: {
    title: '云待办 CLI 授权成功',
    message: '可以关闭此页，返回终端查看登录结果。',
    icon: '<path d="m106 32 4 4 8-8"/>',
  },
  stale: {
    title: '授权链接已失效',
    message: '终端仍在等待，请使用最新的授权链接。',
    icon: '<circle cx="112" cy="32" r="8"/><path d="M112 27v5l3 2"/>',
  },
  failure: {
    title: '云待办 CLI 授权失败',
    message: '请在终端查看详情，或运行此命令重试。',
    icon: '<path d="m107 27 10 10m0-10-10 10"/>',
  },
} as const

// Compact inline versions of the 云乐坊账号 header and apps/web/public/todo-app-icon.svg.
export function renderCallbackPage(state: keyof typeof results): string {
  const { title, message, icon } = results[state]
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
:root {
  color-scheme: light dark;
  --sky: #f5f7fb;
  --glow: radial-gradient(46rem 26rem at 76% -4%, rgb(56 189 248 / 12%), transparent 72%),
          radial-gradient(36rem 24rem at 18% 12%, rgb(37 99 235 / 7%), transparent 74%);
  --surface: rgb(255 255 255 / 90%);
  --line: rgb(15 23 42 / 9%);
  --ink: #0f172a;
  --muted: #475569;
  --brand: #006aeb;
  --cloud: #fffefa;
  --shade: #d6e9fa;
  --face: #527aa8;
  --shadow: 0 18px 44px -16px rgb(15 23 42 / 14%), 0 2px 6px -1px rgb(15 23 42 / 6%);
}
@media (prefers-color-scheme: dark) {
  :root {
    --sky: #0a0a0a;
    --glow: radial-gradient(44rem 24rem at 75% 0%, rgb(37 124 255 / 9%), transparent 70%),
            radial-gradient(34rem 22rem at 18% 82%, rgb(164 140 196 / 6%), transparent 74%);
    --surface: rgb(24 24 26 / 94%);
    --line: rgb(255 255 255 / 11%);
    --ink: #ededed;
    --muted: #b1b1b8;
    --brand: #409cff;
    --cloud: #fff0e7;
    --shade: #cbb8d7;
    --face: #6d5a92;
    --shadow: 0 24px 60px -16px rgb(0 0 0 / 76%), 0 2px 8px -2px rgb(0 0 0 / 45%);
  }
  .scenery { opacity: .2 }
}
* { box-sizing: border-box }
body {
  margin: 0;
  min-height: 100vh;
  min-height: 100svh;
  display: grid;
  place-items: center;
  padding: 1rem;
  color: var(--ink);
  background: var(--glow), var(--sky);
  font: .875rem/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
  -webkit-font-smoothing: antialiased;
}
.scenery { position: absolute; inset: 0; overflow: hidden; pointer-events: none }
.scenery svg { position: absolute; fill: var(--cloud); filter: drop-shadow(-3px 5px 0 rgb(99 142 175 / 16%)) }
.near { top: 10%; left: max(3vw, 50% - 38rem); width: min(28vw, 23rem); opacity: .56 }
.far { bottom: 10%; right: max(4vw, 50% - 32rem); width: min(21vw, 16rem); opacity: .4 }
@media (max-width: 639px), (max-height: 519px) { .scenery { display: none } }
main {
  position: relative;
  width: min(100%, 24.5rem);
  padding: 1.5rem clamp(1rem, 5vw, 1.75rem) 2.25rem;
  border-radius: 20px;
  border: 1px solid var(--line);
  background: var(--surface);
  box-shadow: var(--shadow);
  text-align: center;
  overflow-wrap: anywhere;
}
header {
  display: flex;
  align-items: center;
  gap: .5rem;
  padding-bottom: 1rem;
  border-bottom: 1px solid var(--line);
  color: var(--muted);
  font-weight: 600;
}
.logo { width: 2.25rem; fill: var(--brand) }
.mascot { width: 3.25rem; margin-left: auto; filter: drop-shadow(0 2px 5px rgb(15 23 42 / 12%)) }
.connection {
  display: block;
  width: min(100%, 13.5rem);
  margin: 2rem auto 1.375rem;
  overflow: visible;
  color: #159561;
}
.stale { color: #c86b05 }
.failure { color: #dc4545 }
.tile { filter: drop-shadow(0 4px 5px rgb(15 23 42 / 14%)) }
h1 { margin: 0; font-size: 1.375rem; line-height: 1.35; font-weight: 650; text-wrap: balance }
p { margin: .625rem 0 0; color: var(--muted); text-wrap: balance }
code {
  display: block;
  margin-top: 1rem;
  padding: .625rem;
  background: var(--sky);
  border: 1px solid var(--line);
  border-radius: 10px;
  font: .875rem/1.5 ui-monospace, "SFMono-Regular", Consolas, monospace;
  -webkit-user-select: all;
  user-select: all;
}
@media (prefers-reduced-motion: no-preference) {
  .status { transform-origin: center; animation: confirm .24s ease-out }
  @keyframes confirm { from { opacity: 0; transform: scale(.7) } }
}
</style>
</head>
<body>
<div class="scenery" aria-hidden="true">
  <svg class="near" viewBox="0 0 170 64">
    <rect x="8" y="36" width="154" height="24" rx="12"/>
    <circle cx="32" cy="38" r="16"/><circle cx="60" cy="28" r="21"/>
    <circle cx="94" cy="24" r="22"/><circle cx="126" cy="34" r="17"/>
  </svg>
  <svg class="far" viewBox="0 0 100 46">
    <rect x="6" y="24" width="88" height="18" rx="9"/>
    <circle cx="34" cy="24" r="13"/><circle cx="60" cy="20" r="15"/>
  </svg>
</div>
<main aria-labelledby="title">
  <header>
    <svg class="logo" aria-hidden="true" viewBox="0 0 100 70">
      <path d="m44 35-16.5 9.526V25.474zm30 0a9 9 0 11-18 0 9 9 0 0118 0"/>
      <path fill-rule="evenodd" d="M85 0H15v15H0v40h15v15h70V55h15V15H85zm0 15H15v40h70z"/>
    </svg>
    云乐坊账号
    <svg class="mascot" aria-hidden="true" viewBox="0 0 120 72" fill="var(--cloud)">
      <rect x="12" y="40" width="96" height="28" rx="14"/>
      <circle cx="36" cy="44" r="18"/><circle cx="62" cy="32" r="24"/><circle cx="88" cy="44" r="17"/>
      <path fill="var(--shade)" d="M13 58q47-8 94 0-3 10-14 10H27q-11 0-14-10"/>
      <ellipse fill="#f78fad" cx="42" cy="49" rx="6" ry="3"/>
      <ellipse fill="#f78fad" cx="82" cy="49" rx="6" ry="3"/>
      <path fill="none" stroke="var(--face)" stroke-width="2.5" stroke-linecap="round"
        d="${state === 'success'
          ? 'M48 44q4-8 8 0m12 0q4-8 8 0M58 49q4 5 8 0'
          : 'M52 41v4m20-4v4M59 50h6'}"/>
    </svg>
  </header>
  <div role="status">
    <svg aria-hidden="true" class="connection ${state}" viewBox="0 0 224 64">
      <defs>
        <linearGradient id="todo" x2="0" y2="1">
          <stop stop-color="#50d4ff"/><stop offset=".48" stop-color="#1c84ff"/><stop offset="1" stop-color="#1653ec"/>
        </linearGradient>
        <linearGradient id="terminal" x2="0" y2="1">
          <stop stop-color="#434d60"/><stop offset="1" stop-color="#171e2c"/>
        </linearGradient>
      </defs>
      <g class="tile" stroke-linecap="round">
        <rect x="2" y="2" width="60" height="60" rx="14" fill="url(#todo)"/>
        <path d="M17 32.5 27 43.5" stroke="#afddff" stroke-width="10.5"/>
        <path d="M27 43.5 47 21" stroke="#effaff" stroke-width="10.5"/>
        <rect x="162" y="2" width="60" height="60" rx="14" fill="url(#terminal)" stroke="#ffffff38"/>
        <path d="m178 22 10 10-10 10m15 0h13" stroke="#fff" stroke-width="4.5" stroke-linejoin="round" fill="none"/>
      </g>
      <path d="M70 32h19M136 32h19" stroke="var(--muted)" opacity=".32" stroke-width="3" stroke-dasharray="0 9" stroke-linecap="round"/>
      <g class="status">
        <circle cx="112" cy="32" r="14" fill="currentColor" stroke="currentColor" stroke-width="8" stroke-opacity=".12"/>
        <g fill="none" stroke="white" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">${icon}</g>
      </g>
    </svg>
    <h1 id="title">${title}</h1>
    <p>${message}</p>
    ${state === 'failure'
      ? '<code>ylf-todo login</code>'
      : ''}
  </div>
</main>
</body>
</html>`
}
