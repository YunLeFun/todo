export type YunlePageTone = 'brand' | 'success' | 'info' | 'warning' | 'danger'
export type YunleStatusIcon = 'check' | 'clock' | 'alert' | 'cancel' | 'cloud'

export const YUNLE_PAGE_CSP = 'default-src \'none\'; style-src \'unsafe-inline\''

const YLF_LOGO_PATH = 'M8 8h16v16H8zm68 0h16v16H76zM8 76h16v16H8zm68 0h16v16H76zM24 13h52v6H24zm0 68h52v6H24zM13 24h6v52h-6zm68 0h6v52h-6zm-49 8h12v36H32zm20 0h16v14H52zm0 22h16v14H52z'

export function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll('\'', '&#39;')
}

function sanitizeHttpHref(raw: string): string | null {
  try {
    const parsed = new URL(raw)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      return parsed.toString()
    return null
  }
  catch {
    return null
  }
}

function renderStatusIconSvg(icon: YunleStatusIcon): string {
  switch (icon) {
    case 'check':
      return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>'
    case 'clock':
      return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7.5V12l3 2"/></svg>'
    case 'cancel':
      return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/></svg>'
    case 'cloud':
      return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.5 19H9a5 5 0 1 1 .8-9.94A6 6 0 0 1 21 11.5a4.5 4.5 0 0 1-3.5 7.5Z"/><path d="m10 14 2 2 4-4"/></svg>'
    case 'alert':
    default:
      return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8v5"/><circle cx="12" cy="16.2" r="0.6" fill="currentColor" stroke="none"/></svg>'
  }
}

export interface YunlePageShellOptions {
  title: string
  eyebrow?: string
  statusBadge?: {
    label: string
    tone: YunlePageTone
  }
  body: string
  footer?: string
  maxWidthPx?: number
}

export function renderYunlePageShell(options: YunlePageShellOptions): string {
  const maxWidth = options.maxWidthPx ?? 460
  const eyebrow = options.eyebrow ?? '云乐坊 · 云待办'
  const statusBadgeHtml = options.statusBadge
    ? `<span class="ylf-pill" data-tone="${options.statusBadge.tone}"><span class="ylf-pill__dot" aria-hidden="true"></span>${escapeHtml(options.statusBadge.label)}</span>`
    : ''
  const footerHtml = options.footer
    ? `<footer class="ylf-card__footer">${options.footer}</footer>`
    : ''

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="color-scheme" content="light dark" />
  <title>${escapeHtml(options.title)} · 云待办</title>
  <style>
    :root {
      color-scheme: light dark;
      --ylf-c-brand: #2563eb;
      --ylf-c-brand-hover: #1d4ed8;
      --ylf-c-brand-soft: #eff6ff;
      --ylf-palette-blue: #2563eb;
      --ylf-palette-cyan: #06b6d4;
      --ylf-palette-green: #22c55e;
      --ylf-palette-sun: #facc15;
      --ylf-palette-coral: #ff6b4a;
      --ylf-palette-pink: #ec4899;
      --ylf-spectrum-stops:
        var(--ylf-palette-blue) 0% 16.667%,
        var(--ylf-palette-cyan) 16.667% 33.333%,
        var(--ylf-palette-green) 33.333% 50%,
        var(--ylf-palette-sun) 50% 66.667%,
        var(--ylf-palette-coral) 66.667% 83.333%,
        var(--ylf-palette-pink) 83.333% 100%;
      --ylf-hero-background: linear-gradient(115deg, #2563eb, #0f74b8 58%, #0369a1);
      --ylf-hero-background-hover: linear-gradient(115deg, #1d4ed8, #096ba9 58%, #075985);
      --ylf-hero-foreground: #ffffff;
      --ylf-hero-border: rgb(255 255 255 / 0.16);
      --ylf-hero-shadow: inset 0 1px 0 rgb(255 255 255 / 0.24), 0 12px 26px -14px rgb(3 105 161 / 0.58);
      --ylf-hero-shadow-hover: inset 0 1px 0 rgb(255 255 255 / 0.3), 0 14px 30px -14px rgb(3 105 161 / 0.58);
      --ylf-c-bg: #f8fafc;
      --ylf-c-sky: #dbeafe;
      --ylf-c-surface: #ffffff;
      --ylf-c-panel: rgba(255, 255, 255, 0.96);
      --ylf-c-surface-raised: #f6f9ff;
      --ylf-c-surface-inset: #edf2f8;
      --ylf-c-text: #0f172a;
      --ylf-c-text-2: #475569;
      --ylf-c-text-3: #5c6b80;
      --ylf-c-text-on-accent: #ffffff;
      --ylf-c-border: #e2e8f0;
      --ylf-c-border-strong: #cbd5e1;
      --ylf-c-edge: rgba(30, 64, 115, 0.12);
      --ylf-c-highlight: rgba(255, 255, 255, 0.9);
      --ylf-c-grid: rgba(37, 99, 235, 0.055);
      --ylf-shadow-control: inset 0 1px 0 var(--ylf-c-highlight), 0 1px 2px rgba(15, 23, 42, 0.06), 0 3px 6px -4px rgba(15, 23, 42, 0.16);
      --ylf-shadow-panel: inset 0 1px 0 var(--ylf-c-highlight), 0 0 0 1px var(--ylf-c-edge), 0 8px 16px -8px rgba(15, 23, 42, 0.14), 0 28px 64px -20px rgba(24, 52, 102, 0.24);
      --ylf-status-success: #22c55e;
      --ylf-status-success-soft: #dcfce7;
      --ylf-status-success-text: #166534;
      --ylf-status-warning: #facc15;
      --ylf-status-warning-soft: #fef9c3;
      --ylf-status-warning-text: #854d0e;
      --ylf-status-danger: #ff6b4a;
      --ylf-status-danger-soft: #ffede6;
      --ylf-status-danger-text: #9a3412;
      --ylf-status-info: #06b6d4;
      --ylf-status-info-soft: #cffafe;
      --ylf-status-info-text: #155e75;
      --ylf-radius-sm: 10px;
      --ylf-radius: 14px;
      --ylf-radius-lg: 20px;
      --ylf-radius-pill: 999px;
      --ylf-font-heading: ui-rounded, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Source Han Sans SC", system-ui, sans-serif;
      --ylf-font-body: "Inter", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", system-ui, sans-serif;
      --ylf-duration-fast: 160ms;
      --ylf-ease-standard: cubic-bezier(0.2, 0, 0, 1);
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --ylf-c-brand: #60a5fa;
        --ylf-c-brand-hover: #93c5fd;
        --ylf-c-brand-soft: #15264a;
        --ylf-c-bg: #0b111c;
        --ylf-c-sky: #13233a;
        --ylf-c-surface: #141d2b;
        --ylf-c-panel: rgba(20, 29, 43, 0.96);
        --ylf-c-surface-raised: #1b2638;
        --ylf-c-surface-inset: #080d16;
        --ylf-c-text: #e7eef8;
        --ylf-c-text-2: #b9c6d9;
        --ylf-c-text-3: #8d9db4;
        --ylf-c-text-on-accent: #0f172a;
        --ylf-c-border: #24324a;
        --ylf-c-border-strong: #36486a;
        --ylf-c-edge: rgba(2, 6, 15, 0.55);
        --ylf-c-highlight: rgba(186, 214, 255, 0.1);
        --ylf-c-grid: rgba(96, 165, 250, 0.075);
        --ylf-shadow-control: inset 0 1px 0 var(--ylf-c-highlight), 0 1px 2px rgba(2, 6, 15, 0.3), 0 4px 8px -4px rgba(2, 6, 15, 0.35);
        --ylf-shadow-panel: inset 0 1px 0 var(--ylf-c-highlight), 0 0 0 1px var(--ylf-c-edge), 0 10px 20px -8px rgba(2, 6, 15, 0.4), 0 32px 72px -18px rgba(2, 6, 15, 0.6);
        --ylf-status-success: #22c55e;
        --ylf-status-success-soft: #142e26;
        --ylf-status-success-text: #86efac;
        --ylf-status-warning: #facc15;
        --ylf-status-warning-soft: #30290f;
        --ylf-status-warning-text: #fde047;
        --ylf-status-danger: #ff6b4a;
        --ylf-status-danger-soft: #39231f;
        --ylf-status-danger-text: #fda48c;
        --ylf-status-info: #06b6d4;
        --ylf-status-info-soft: #10313d;
        --ylf-status-info-text: #67e8f9;
      }
    }
    @media (prefers-reduced-motion: reduce) {
      :root { --ylf-duration-fast: 0ms; }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100svh;
      display: grid;
      place-items: center;
      padding: 24px 16px;
      background-color: var(--ylf-c-bg);
      background-image:
        radial-gradient(ellipse 80% 55% at 50% -12%, color-mix(in srgb, var(--ylf-c-sky) 85%, transparent), transparent 70%),
        linear-gradient(to right, var(--ylf-c-grid) 1px, transparent 1px),
        linear-gradient(to bottom, var(--ylf-c-grid) 1px, transparent 1px);
      background-size: 100% 100%, 32px 32px, 32px 32px;
      background-position: 0 0, center top, center top;
      color: var(--ylf-c-text);
      font-family: var(--ylf-font-body);
      line-height: 1.6;
      -webkit-font-smoothing: antialiased;
    }
    .ylf-card {
      width: 100%;
      max-width: ${maxWidth}px;
      background: var(--ylf-c-panel);
      border: 1px solid var(--ylf-c-border);
      border-radius: var(--ylf-radius-lg);
      box-shadow: var(--ylf-shadow-panel);
      overflow: hidden;
    }
    .ylf-spectrum {
      height: 3px;
      width: 100%;
      background: linear-gradient(90deg, var(--ylf-spectrum-stops));
    }
    .ylf-card__head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 18px 24px 14px;
      border-bottom: 1px solid color-mix(in srgb, var(--ylf-c-border) 72%, transparent);
    }
    .ylf-brand {
      display: inline-flex;
      align-items: center;
      gap: 10px;
      min-width: 0;
    }
    .ylf-brand__mark {
      width: 24px;
      height: 24px;
      border-radius: 7px;
      background: var(--ylf-c-brand-soft);
      color: var(--ylf-c-brand);
      display: grid;
      place-items: center;
      flex: none;
    }
    .ylf-brand__mark svg {
      width: 15px;
      height: 15px;
      display: block;
    }
    .ylf-brand__label {
      font-family: var(--ylf-font-heading);
      font-size: 13px;
      font-weight: 600;
      color: var(--ylf-c-text-2);
      letter-spacing: 0.01em;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    [data-tone="brand"] {
      --tone-bg: var(--ylf-c-brand-soft);
      --tone-fg: var(--ylf-c-brand);
      --tone-border: color-mix(in srgb, var(--ylf-c-brand) 28%, transparent);
    }
    [data-tone="success"] {
      --tone-bg: var(--ylf-status-success-soft);
      --tone-fg: var(--ylf-status-success-text);
      --tone-border: color-mix(in srgb, var(--ylf-status-success) 28%, transparent);
    }
    [data-tone="warning"] {
      --tone-bg: var(--ylf-status-warning-soft);
      --tone-fg: var(--ylf-status-warning-text);
      --tone-border: color-mix(in srgb, var(--ylf-status-warning) 35%, transparent);
    }
    [data-tone="danger"] {
      --tone-bg: var(--ylf-status-danger-soft);
      --tone-fg: var(--ylf-status-danger-text);
      --tone-border: color-mix(in srgb, var(--ylf-status-danger) 28%, transparent);
    }
    [data-tone="info"] {
      --tone-bg: var(--ylf-status-info-soft);
      --tone-fg: var(--ylf-status-info-text);
      --tone-border: color-mix(in srgb, var(--ylf-status-info) 28%, transparent);
    }
    .ylf-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 10px;
      border-radius: var(--ylf-radius-pill);
      background: var(--tone-bg);
      color: var(--tone-fg);
      font-size: 12px;
      font-weight: 600;
      line-height: 1.4;
      white-space: nowrap;
      flex: none;
    }
    .ylf-pill__dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: currentColor;
    }
    .ylf-card__body {
      padding: 24px;
    }
    .ylf-card__footer {
      padding: 14px 24px 18px;
      background: color-mix(in srgb, var(--ylf-c-surface-inset) 65%, transparent);
      border-top: 1px solid color-mix(in srgb, var(--ylf-c-border) 72%, transparent);
      font-size: 12.5px;
      color: var(--ylf-c-text-3);
      line-height: 1.55;
    }
    .ylf-status-hero {
      display: flex;
      align-items: flex-start;
      gap: 16px;
    }
    .ylf-status-icon {
      width: 48px;
      height: 48px;
      border-radius: var(--ylf-radius);
      display: grid;
      place-items: center;
      flex: none;
      background: var(--tone-bg);
      color: var(--tone-fg);
      border: 1px solid var(--tone-border);
      box-shadow: var(--ylf-shadow-control);
    }
    .ylf-status-icon svg {
      width: 24px;
      height: 24px;
      display: block;
    }
    .ylf-status-copy {
      min-width: 0;
      flex: 1;
    }
    h1 {
      margin: 0 0 6px;
      font-family: var(--ylf-font-heading);
      font-size: 19px;
      font-weight: 650;
      line-height: 1.3;
      color: var(--ylf-c-text);
    }
    .ylf-detail {
      margin: 0;
      font-size: 14px;
      line-height: 1.65;
      color: var(--ylf-c-text-2);
      overflow-wrap: anywhere;
    }
    .ylf-stats {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(110px, 1fr));
      gap: 10px;
      margin-top: 18px;
    }
    .ylf-stat {
      padding: 10px 12px;
      border-radius: var(--ylf-radius-sm);
      background: var(--ylf-c-surface-inset);
      border: 1px solid color-mix(in srgb, var(--ylf-c-border) 80%, transparent);
    }
    .ylf-stat__label {
      font-size: 12px;
      color: var(--ylf-c-text-3);
    }
    .ylf-stat__value {
      margin-top: 2px;
      font-family: var(--ylf-font-heading);
      font-size: 17px;
      font-weight: 650;
      color: var(--ylf-c-text);
    }
    .ylf-callout {
      margin-top: 18px;
      padding: 12px 14px;
      border-radius: var(--ylf-radius-sm);
      background: var(--ylf-c-surface-raised);
      border: 1px solid var(--ylf-c-border);
      font-size: 13px;
      line-height: 1.6;
      color: var(--ylf-c-text-2);
    }
    .ylf-actions {
      margin-top: 20px;
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
    }
    .ylf-cta {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      padding: 10px 16px;
      border-radius: var(--ylf-radius-sm);
      background: var(--ylf-hero-background);
      border: 1px solid var(--ylf-hero-border);
      color: var(--ylf-hero-foreground);
      font-size: 13.5px;
      font-weight: 600;
      text-decoration: none;
      box-shadow: var(--ylf-hero-shadow);
      transition: background var(--ylf-duration-fast) var(--ylf-ease-standard), box-shadow var(--ylf-duration-fast) var(--ylf-ease-standard);
    }
    .ylf-cta:hover {
      background: var(--ylf-hero-background-hover);
      box-shadow: var(--ylf-hero-shadow-hover);
    }
    .ylf-cta:focus-visible,
    .btn:focus-visible,
    input:focus-visible,
    details summary:focus-visible {
      outline: 2px solid var(--ylf-c-brand);
      outline-offset: 2px;
    }
    .sub {
      margin: 0 0 18px;
      font-size: 13px;
      color: var(--ylf-c-text-2);
    }
    .alert {
      padding: 10px 12px;
      border-radius: var(--ylf-radius-sm);
      font-size: 13px;
      margin-bottom: 14px;
      line-height: 1.55;
    }
    .alert.err {
      background: var(--ylf-status-danger-soft);
      color: var(--ylf-status-danger-text);
      border: 1px solid color-mix(in srgb, var(--ylf-status-danger) 30%, transparent);
    }
    .alert.ok {
      background: var(--ylf-status-success-soft);
      color: var(--ylf-status-success-text);
      border: 1px solid color-mix(in srgb, var(--ylf-status-success) 30%, transparent);
    }
    label {
      display: block;
      font-size: 13px;
      font-weight: 500;
      color: var(--ylf-c-text);
      margin: 12px 0 6px;
    }
    input[type="text"],
    input[type="password"] {
      width: 100%;
      padding: 10px 12px;
      border: 1px solid var(--ylf-c-border);
      border-radius: var(--ylf-radius-sm);
      background: var(--ylf-c-surface);
      color: var(--ylf-c-text);
      font-size: 14px;
      transition: border-color var(--ylf-duration-fast) var(--ylf-ease-standard);
    }
    input[type="text"]:hover,
    input[type="password"]:hover {
      border-color: var(--ylf-c-border-strong);
    }
    .btn {
      width: 100%;
      margin-top: 16px;
      padding: 10px 14px;
      border: 1px solid transparent;
      border-radius: var(--ylf-radius-sm);
      background: var(--ylf-c-brand);
      color: var(--ylf-c-text-on-accent);
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
      box-shadow: var(--ylf-shadow-control);
      transition: background-color var(--ylf-duration-fast) var(--ylf-ease-standard), border-color var(--ylf-duration-fast) var(--ylf-ease-standard);
    }
    .btn:hover {
      background: var(--ylf-c-brand-hover);
    }
    .btn.secondary {
      background: var(--ylf-c-surface-raised);
      color: var(--ylf-c-text);
      border: 1px solid var(--ylf-c-border);
      margin-top: 10px;
      box-shadow: none;
    }
    .btn.secondary:hover {
      border-color: var(--ylf-c-border-strong);
      background: var(--ylf-c-surface-inset);
    }
    .btn.danger {
      background: var(--ylf-status-danger);
      color: #ffffff;
    }
    .btn.danger:hover {
      background: color-mix(in srgb, var(--ylf-status-danger) 88%, #000000);
    }
    .divider {
      margin: 18px 0;
      border-top: 1px solid var(--ylf-c-border);
    }
    .meta {
      font-size: 12.5px;
      color: var(--ylf-c-text-2);
      background: var(--ylf-c-surface-inset);
      border: 1px solid color-mix(in srgb, var(--ylf-c-border) 80%, transparent);
      border-radius: var(--ylf-radius-sm);
      padding: 10px 12px;
      margin-bottom: 14px;
      word-break: break-all;
    }
    details summary {
      cursor: pointer;
      font-size: 13px;
      color: var(--ylf-c-brand);
      font-weight: 500;
      margin-top: 14px;
    }
    @media (max-width: 480px) {
      .ylf-card__head { padding: 16px 18px 12px; }
      .ylf-card__body { padding: 20px 18px; }
      .ylf-card__footer { padding: 12px 18px 16px; }
      .ylf-status-hero { gap: 14px; }
      .ylf-status-icon { width: 42px; height: 42px; }
      .ylf-status-icon svg { width: 21px; height: 21px; }
    }
  </style>
</head>
<body>
  <main class="ylf-card">
    <div class="ylf-spectrum" aria-hidden="true"></div>
    <header class="ylf-card__head">
      <div class="ylf-brand">
        <span class="ylf-brand__mark" aria-hidden="true">
          <svg viewBox="0 0 100 100" fill="currentColor"><path d="${YLF_LOGO_PATH}"/></svg>
        </span>
        <span class="ylf-brand__label">${escapeHtml(eyebrow)}</span>
      </div>
      ${statusBadgeHtml}
    </header>
    <div class="ylf-card__body">
      ${options.body}
    </div>
    ${footerHtml}
  </main>
</body>
</html>`
}

export interface YunleStatusCardPageOptions {
  title: string
  heading?: string
  detail: string
  tone: Exclude<YunlePageTone, 'brand'>
  statusLabel: string
  icon: YunleStatusIcon
  stats?: Array<{ label: string, value: string }>
  hint?: string
  primaryAction?: { label: string, href: string }
  footerNote?: string
}

export function renderYunleStatusCardPage(options: YunleStatusCardPageOptions): string {
  const heading = options.heading ?? options.title
  const statsHtml = options.stats && options.stats.length > 0
    ? `<div class="ylf-stats">${options.stats.map(stat => `
        <div class="ylf-stat">
          <div class="ylf-stat__label">${escapeHtml(stat.label)}</div>
          <div class="ylf-stat__value">${escapeHtml(stat.value)}</div>
        </div>`).join('')}
      </div>`
    : ''

  const hintHtml = options.hint
    ? `<div class="ylf-callout">${escapeHtml(options.hint)}</div>`
    : ''

  const safeHref = options.primaryAction
    ? sanitizeHttpHref(options.primaryAction.href)
    : null
  const actionHtml = options.primaryAction && safeHref
    ? `<div class="ylf-actions">
        <a class="ylf-cta" href="${escapeHtml(safeHref)}" rel="noopener noreferrer">${escapeHtml(options.primaryAction.label)}</a>
      </div>`
    : ''

  const body = `
    <div class="ylf-status-hero">
      <div class="ylf-status-icon" data-tone="${options.tone}">
        ${renderStatusIconSvg(options.icon)}
      </div>
      <div class="ylf-status-copy">
        <h1>${escapeHtml(heading)}</h1>
        <p class="ylf-detail">${escapeHtml(options.detail)}</p>
      </div>
    </div>
    ${statsHtml}
    ${hintHtml}
    ${actionHtml}
  `

  return renderYunlePageShell({
    title: options.title,
    eyebrow: '云乐坊 · 云待办',
    statusBadge: {
      label: options.statusLabel,
      tone: options.tone,
    },
    body,
    footer: escapeHtml(options.footerNote ?? '现在可以关闭此浏览器标签页，返回云待办 / Augma 客户端继续使用。'),
  })
}
