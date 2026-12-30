import { useLayoutEffect, useRef, useState } from 'react'
import type { StreamingAppsFrame } from '@workmate/apps/stream-apps'
import { compileFrame, frameDocument, type AppsTheme } from './frame-document.js'

const HEARTBEAT_MS = 1000
const WATCHDOG_MS = 3000

// System colours in canvas paint styles can resolve against the light palette
// even in a dark document. Resolve them in CSS first, batching all style reads.
function resolvePalette(colors: Record<string, string>, scheme: AppsTheme['colorScheme']) {
  const palette = document.createElement('span')
  palette.hidden = true
  palette.style.colorScheme = scheme
  const swatches = Object.entries(colors).map(([name, value]) => {
    const swatch = document.createElement('span')
    swatch.style.color = value
    palette.appendChild(swatch)
    return { name, swatch }
  })
  document.body.appendChild(palette)
  try {
    for (const { name, swatch } of swatches) {
      const resolved = window.getComputedStyle(swatch).color
      if (resolved) colors[name] = canvasColor(resolved)
    }
  } finally {
    palette.remove()
  }
}

// Opaque sRGB also works in older drawings which append a hex alpha channel.
// Retain transparent and wide-gamut colours in their computed representation.
function canvasColor(value: string) {
  const rgb = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(value)
  const srgb = /^color\(srgb ([\d.]+) ([\d.]+) ([\d.]+)\)$/.exec(value)
  const components = rgb ?? srgb
  if (!components) return value
  const bytes = components.slice(1).map(n => Math.round(Number(n) * (rgb ? 1 : 255)))
  if (!bytes.every(n => n >= 0 && n <= 255)) return value
  return '#' + bytes.map(n => n.toString(16).padStart(2, '0')).join('')
}

function appsTheme(frame: HTMLIFrameElement, dark: boolean, reducedMotion: boolean): AppsTheme {
  const style = window.getComputedStyle(frame)
  const token = (name: string) => style.getPropertyValue('--dsw-' + name).trim()
  const color = (name: string) => token('alias-' + name)
  const mode = frame.closest('[data-ds-dark-theme]')?.getAttribute('data-ds-dark-theme')
  const scheme = mode != null ? (mode === 'false' ? 'light' : 'dark') : style.colorScheme
  const bg = color('bg-base') || 'Canvas'
  const ink = color('label-primary') || 'CanvasText'
  const accent = color('accent-primary') || color('state-business-primary') || color('border-focus') || 'Highlight'
  const colorScheme = scheme === 'dark' || (scheme !== 'light' && dark) ? 'dark' : 'light'
  const colors = {
    bg, ink, accent,
    surface: color('bg-layer-1') || color('bg-layer1') || 'color-mix(in srgb, ' + bg + ' 96%, ' + ink + ')',
    muted: color('label-secondary') || 'GrayText',
    border: color('border-l2') || 'ButtonBorder',
    ok: color('state-success-primary') || accent,
    warn: color('state-warn-primary') || ink,
    danger: color('state-error-primary') || ink,
  }
  resolvePalette(colors, colorScheme)
  return {
    ...colors, colorScheme, reducedMotion,
    font: token('font-family') || style.fontFamily || 'system-ui, sans-serif',
    mono: token('font-markdown-code-font-family') || token('font-family-mono') || 'ui-monospace, monospace',
  }
}

function watchTheme(frame: HTMLIFrameElement, changed: (theme: AppsTheme) => void) {
  const dark = window.matchMedia('(prefers-color-scheme: dark)')
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
  const read = () => appsTheme(frame, dark.matches, motion.matches)
  const refresh = () => changed(read())
  const observer = new MutationObserver(refresh)
  for (let node = frame.parentElement; node; node = node.parentElement) {
    observer.observe(node, { attributes: true, attributeFilter: ['style', 'class', 'data-theme', 'data-ds-dark-theme'] })
  }
  for (const query of [dark, motion]) query.addEventListener('change', refresh)
  return {
    read,
    stop() {
      observer.disconnect()
      for (const query of [dark, motion]) query.removeEventListener('change', refresh)
    },
  }
}

type AppsContent = { frame: StreamingAppsFrame; html?: never } | { html: string; frame?: never }

function attachFrame(frame: HTMLIFrameElement, html: string | undefined, timeout: () => void) {
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('')
  let ready = false
  let lastReply = Date.now()
  let closed = false
  let pending: object | undefined
  let scheduled: number | undefined
  // Only this opaque iframe can acknowledge the per-document nonce.
  const send = (body: object) => frame.contentWindow?.postMessage({ ...body, nonce }, '*')
  function schedule() {
    if (closed || !ready || !pending || scheduled !== undefined) return
    scheduled = window.requestAnimationFrame(() => {
      scheduled = undefined
      if (!closed && pending) send(pending)
      pending = undefined
    })
  }
  function update(next: AppsContent) {
    if (closed || html !== undefined) return
    if (next.frame) {
      pending = { type: 'stream-frame', styles: next.frame.styles, markup: next.frame.markup }
    } else {
      pending = { type: 'stream-commit', ...compileFrame(next.html) }
      html = next.html
    }
    schedule()
  }
  const sync = (next: AppsTheme) => {
    if (!closed && ready && JSON.stringify(theme) !== JSON.stringify(next)) {
      theme = next
      send({ type: 'theme', theme })
    }
  }
  const themes = watchTheme(frame, sync)
  let theme = themes.read()
  const receive = (event: MessageEvent) => {
    if (closed || !frame.contentWindow || event.source !== frame.contentWindow || event.origin !== 'null') return
    const data = event.data
    if (!data || typeof data !== 'object' || Array.isArray(data) || data.nonce !== nonce) return
    if (data.type === 'ready' && !ready) {
      frame.removeAttribute('inert')
      ready = true
      lastReply = Date.now()
      sync(themes.read())
      schedule()
    } else if (data.type === 'pong' && ready) {
      lastReply = Date.now()
    } else if (data.type === 'resize' && Number.isFinite(data.height) && data.height > 0) {
      const height = Math.max(180, Math.min(2400, Math.ceil(data.height))) + 'px'
      if (frame.style.height !== height) frame.style.height = height
    }
  }
  function resume() {
    lastReply = Date.now()
    if (ready && !document.hidden) send({ type: 'ping' })
  }
  const timer = setInterval(() => {
    if (document.hidden || closed) return
    if (Date.now() - lastReply >= WATCHDOG_MS) {
      stop()
      timeout()
    } else if (ready) send({ type: 'ping' })
  }, HEARTBEAT_MS)
  function stop() {
    if (closed) return
    closed = true
    clearInterval(timer)
    if (scheduled !== undefined) window.cancelAnimationFrame(scheduled)
    pending = undefined
    themes.stop()
    document.removeEventListener('visibilitychange', resume)
    window.removeEventListener('message', receive)
    frame.setAttribute('inert', '')
    frame.setAttribute('srcdoc', '')
  }
  window.addEventListener('message', receive)
  document.addEventListener('visibilitychange', resume)
  try {
    frame.setAttribute('srcdoc', frameDocument(html, nonce, theme))
  } catch (error) {
    stop()
    throw error
  }
  return { update, stop, get html() { return html } }
}

export function SandboxApps(content: AppsContent) {
  const ref = useRef<HTMLIFrameElement>(null)
  const channel = useRef<ReturnType<typeof attachFrame> | null>(null)
  const [failure, fail] = useState('')
  useLayoutEffect(() => () => {
    channel.current?.stop()
    channel.current = null
  }, [failure])
  useLayoutEffect(() => {
    if (!ref.current) return
    try {
      if (channel.current?.html !== undefined && channel.current.html !== content.html) {
        channel.current.stop()
        channel.current = null
      }
      channel.current ??= attachFrame(ref.current, content.html, () => fail('交互脚本响应超时'))
      channel.current.update(content)
    } catch {
      channel.current?.stop()
      fail('Apps 加载失败')
    }
  }, [content.frame, content.html, failure])

  if (failure) return <div className="wm-apps-row" role="status">
    <small>{failure}</small>
    <button type="button" onClick={() => fail('')}>重新加载</button>
  </div>
  return <>
    <iframe inert ref={ref} title="WorkMate Apps" sandbox="allow-scripts" referrerPolicy="no-referrer"
      onErrorCapture={() => fail('Apps 加载失败')} />
    {content.frame && <span className="wm-stream-pulse" aria-hidden="true" />}
  </>
}
