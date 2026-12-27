import { useLayoutEffect, useRef, useState } from 'react'
import { frameDocument, type PageTheme } from './frame-document.js'

const HEARTBEAT_MS = 1000
const WATCHDOG_MS = 3000

function pageTheme(frame: HTMLIFrameElement, dark: boolean, reducedMotion: boolean): PageTheme {
  const style = window.getComputedStyle(frame)
  const token = (name: string) => style.getPropertyValue('--dsw-' + name).trim()
  const color = (name: string) => token('alias-' + name)
  const mode = frame.closest('[data-ds-dark-theme]')?.getAttribute('data-ds-dark-theme')
  const scheme = mode != null ? (mode === 'false' ? 'light' : 'dark') : style.colorScheme
  const bg = color('bg-base') || 'Canvas'
  const ink = color('label-primary') || 'CanvasText'
  const accent = color('accent-primary') || color('state-business-primary') || color('border-focus') || 'Highlight'
  return {
    bg, ink, accent,
    surface: color('bg-layer-1') || color('bg-layer1') || 'color-mix(in srgb, ' + bg + ' 96%, ' + ink + ')',
    muted: color('label-secondary') || 'GrayText',
    border: color('border-l2') || 'ButtonBorder',
    ok: color('state-success-primary') || accent,
    warn: color('state-warn-primary') || ink,
    danger: color('state-error-primary') || ink,
    font: token('font-family') || style.fontFamily || 'system-ui, sans-serif',
    mono: token('font-markdown-code-font-family') || token('font-family-mono') || 'ui-monospace, monospace',
    colorScheme: scheme === 'dark' || (scheme !== 'light' && dark) ? 'dark' : 'light',
    reducedMotion,
  }
}

function watchTheme(frame: HTMLIFrameElement, changed: (theme: PageTheme) => void) {
  const dark = window.matchMedia('(prefers-color-scheme: dark)')
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
  const read = () => pageTheme(frame, dark.matches, motion.matches)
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

function attachFrame(frame: HTMLIFrameElement, html: string, timeout: () => void) {
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('')
  let ready = false
  let lastReply = Date.now()
  let closed = false
  // An opaque origin cannot be addressed by URL. Send only public theme values and the frame nonce.
  const send = (body: object) => frame.contentWindow?.postMessage({ ...body, nonce }, '*')
  const sync = (next: PageTheme) => {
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
  return stop
}

export function SandboxPage({ html }: { html: string }) {
  const ref = useRef<HTMLIFrameElement>(null)
  const [failure, fail] = useState('')
  useLayoutEffect(() => {
    if (!ref.current) return
    try {
      return attachFrame(ref.current, html, () => fail('交互脚本响应超时'))
    } catch {
      fail('交互页加载失败')
    }
  }, [html, failure])

  if (failure) return <div className="wm-live-row" role="status">
    <small>{failure}</small>
    <button type="button" onClick={() => fail('')}>重新加载</button>
  </div>
  return <iframe inert ref={ref} title="WorkMate 交互页" sandbox="allow-scripts" referrerPolicy="no-referrer"
    onError={() => fail('交互页加载失败')} />
}
