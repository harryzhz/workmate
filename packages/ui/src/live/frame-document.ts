import { compilePage } from '@workmate/live/sandbox'

export type PageTheme = Record<'bg' | 'surface' | 'ink' | 'muted' | 'border' | 'accent' |
  'ok' | 'warn' | 'danger' | 'font' | 'mono', string> & {
    colorScheme: 'light' | 'dark'
    reducedMotion: boolean
  }

const policy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; " +
  "font-src data:; connect-src 'none'; media-src 'none'; object-src 'none'; frame-src 'none'; " +
  "child-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none';"

const baseline = `
  * { box-sizing: border-box; }
  body { margin: 0; display: flow-root; color: var(--wm-ink); background: var(--wm-bg);
    font: 14px/1.5 var(--wm-font); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
  canvas, svg, img { max-width: 100%; }
  code, pre, kbd { font-family: var(--wm-mono); }
  input, button, select, textarea { font: inherit; color: inherit; max-width: 100%; accent-color: var(--wm-accent); }
  button, select, textarea, input:not([type=range],[type=radio],[type=checkbox]) {
    border: 1px solid var(--wm-border); background: var(--wm-surface); border-radius: 6px; padding: .35em .7em; }
  button:not(:disabled), select, input[type=range] { cursor: pointer; }
  input[type=range] { vertical-align: middle; margin-inline: 0; }
  :focus-visible { outline: 2px solid var(--wm-accent); outline-offset: 2px; }
  @media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation: none !important; transition: none !important; } }
`

// The guest is a sibling function. It cannot close over the nonce, message
// channel, watchdog state or injected theme. No string evaluation is needed.
const bootstrap = `(theme, nonce, denied, run) => {
  document.currentScript.remove()
  const emit = (type, height) => parent.postMessage({ type, nonce, height }, '*')
  const clock = performance.now.bind(performance)
  const blocked = new Set(denied)
  const apply = values => {
    const style = document.documentElement.style
    for (const [key, value] of Object.entries(values)) style.setProperty('--wm-' + key, String(value))
    style.colorScheme = values.colorScheme
    style.setProperty('--wm-color-scheme', values.colorScheme)
    style.setProperty('--wm-reduced-motion', values.reducedMotion ? '1' : '0')
  }
  let active = true
  let until = 0
  let steps = 0
  function step() {
    if (!until) {
      until = clock() + 200
      setTimeout(() => { until = steps = 0 }, 0)
    }
    if (!active || ++steps > 2000000 || (steps % 256 === 0 && clock() >= until)) {
      active = false
      throw new Error('Page budget exceeded')
    }
  }
  function key(value) {
    if (typeof value !== 'number' && typeof value !== 'string' || blocked.has(value)) throw new TypeError()
    return value
  }
  addEventListener('error', event => {
    if (event instanceof ErrorEvent) { active = false; event.preventDefault() }
  })
  addEventListener('message', event => {
    event.stopImmediatePropagation()
    if (!active || event.source !== parent || event.data?.nonce !== nonce) return
    if (event.data.type === 'ping') emit('pong')
    if (event.data.type === 'theme') {
      apply(event.data.theme)
      dispatchEvent(new CustomEvent('wm:themechange', { detail: event.data.theme }))
    }
  }, true)
  apply(theme)
  const api = Object.freeze({
    get innerHeight() { return innerHeight }, get innerWidth() { return innerWidth },
    get devicePixelRatio() { return devicePixelRatio },
    addEventListener: addEventListener.bind(window), removeEventListener: removeEventListener.bind(window),
    getComputedStyle: getComputedStyle.bind(window), matchMedia: matchMedia.bind(window),
    requestAnimationFrame: requestAnimationFrame.bind(window), cancelAnimationFrame: cancelAnimationFrame.bind(window),
    setTimeout: setTimeout.bind(window), clearTimeout: clearTimeout.bind(window),
    setInterval: setInterval.bind(window), clearInterval: clearInterval.bind(window)
  })
  const objects = Object.freeze({ entries: Object.entries, keys: Object.keys, values: Object.values,
    fromEntries: Object.fromEntries, is: Object.is, hasOwn: Object.hasOwn })
  run(step, key, api, objects)
  let ready = false
  new ResizeObserver(() => {
    if (!active) return
    emit('resize', Math.ceil(document.body.getBoundingClientRect().height))
    if (!ready) { ready = true; emit('ready') }
  }).observe(document.body)
}`

function json(value: unknown) {
  return JSON.stringify(value).replace(/</g, '\\u003c')
}

export function frameDocument(html: string, nonce: string, theme: PageTheme) {
  const page = compilePage(html)
  if (!page) throw new Error('Invalid page')
  // srcdoc inherits the parent's policy in addition to its own. Only the
  // generated bootstrap gets the independent, server-issued script nonce.
  const csp = document.querySelector<HTMLScriptElement>('script[nonce]')?.nonce
  const attribute = csp && /^[\w+/-]+=*$/.test(csp) ? ' nonce="' + csp + '"' : ''
  return '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="' + policy +
    '"><meta http-equiv="x-dns-prefetch-control" content="off"><style>' + baseline +
    '</style></head><body>' + page.markup + '<script' + attribute + '>"use strict";(' + bootstrap +
    ')(' + [json(theme), json(nonce), json(page.blockedKeys)].join(',') +
    ',(__wmStep,__wmKey,window,Object)=>{\n' + page.body + '\n});</script></body></html>'
}
