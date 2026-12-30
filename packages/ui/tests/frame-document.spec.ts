import { runInNewContext } from 'node:vm'
import { afterEach, expect, it, vi } from 'vitest'
import { frameDocument, type AppsTheme } from '../src/apps/frame-document.js'

const theme: AppsTheme = {
  bg: 'Canvas', ink: 'CanvasText', border: 'ButtonBorder', accent: 'Highlight',
  muted: 'GrayText', surface: 'Canvas', ok: 'Highlight', warn: 'Highlight', danger: 'Highlight',
  font: 'system-ui', mono: 'monospace', colorScheme: 'light', reducedMotion: false,
}

afterEach(() => vi.unstubAllGlobals())

function build(body: string, current = theme) {
  vi.stubGlobal('document', { querySelector: () => ({ nonce: 'shell-nonce' }) })
  return frameDocument('<button>0</button><script>' + body + '</script>', 'channel', current)
}

it('emits a fixed policy first and never interpolates theme strings as executable markup', () => {
  const html = build('let n = 0', { ...theme, font: '</script><script>unexpected()</script>' })
  expect(html).toMatch(/^<!doctype html><html><head><meta http-equiv="Content-Security-Policy"/)
  for (const name of ['default', 'connect', 'media', 'object', 'frame', 'child', 'worker']) {
    expect(html).toContain(name + "-src 'none'")
  }
  expect(html).toContain("img-src data: blob:; font-src data:")
  expect(html).toContain("form-action 'none'; base-uri 'none'")
  expect(html.match(/<script\b/g)).toHaveLength(1)
  expect(html).toContain('<script nonce="shell-nonce">')
  expect(html).not.toContain('unsafe-eval')
  expect(() => frameDocument('<iframe></iframe>', 'channel', theme)).toThrow('Invalid Apps')
})

// Run only these fixed test fixtures. Isolating the generated bootstrap from
// React catches syntax errors and checks the budget without hanging the runner.
function fixture(source: string) {
  const script = build(source).split('<script nonce="shell-nonce">')[1]!.split('</script>')[0]!
  const handlers = new Map<string, (event: unknown) => void>()
  const posted: unknown[] = []
  const button = { textContent: '0', onclick() {} }
  const parent = { postMessage: (data: unknown) => posted.push(data) }
  const style = { setProperty: vi.fn() }
  const noop = () => {}
  let clock = 0
  const window = {
    addEventListener: (key: string, fn: (event: unknown) => void) => handlers.set(key, fn),
    removeEventListener: noop, getComputedStyle: noop, matchMedia: noop, requestAnimationFrame: noop,
    cancelAnimationFrame: noop, setTimeout: noop, setInterval: noop, clearTimeout: noop, clearInterval: noop,
  }
  const globals = {
    ...window, window, parent, performance: { now: () => clock += 250 },
    ResizeObserver: class {
      constructor(private fn: () => void) {}
      observe() { this.fn() }
    },
    document: { currentScript: { remove: noop }, body: { getBoundingClientRect: () => ({ height: 221.1 }) },
      documentElement: { style }, querySelector: () => button },
    CustomEvent: class { constructor(public type: string) {} },
    dispatchEvent: (event: { type: string }) => handlers.get(event.type)?.(event),
  }
  runInNewContext(script, globals, { timeout: 1000, contextCodeGeneration: { strings: false, wasm: false } })
  const send = (type: string, nonce = 'channel', source: unknown = parent) => handlers.get('message')!({
    source, stopImmediatePropagation: noop, data: { type, nonce, theme: { ...theme, colorScheme: 'dark' } },
  })
  return { posted, button, style, send }
}

it('preserves local selection through theme changes and ignores untrusted messages', () => {
  const { posted, button, style, send } = fixture(`
    const b=document.querySelector("button")
    const counts=[0,1,2].map(x=>x+1)
    b.onclick=()=>b.textContent=String(counts[1])
    window.addEventListener('wm:themechange',()=>b.textContent+='!')
  `)
  expect(posted).toEqual([{ type: 'resize', height: 222, nonce: 'channel' }, { type: 'ready', nonce: 'channel' }])
  button.onclick()
  send('theme', 'wrong')
  send('theme', 'channel', {})
  expect(button.textContent).toBe('2')
  send('theme')
  expect(button.textContent).toBe('2!')
  expect(style.setProperty).toHaveBeenCalledWith('--wm-color-scheme', 'dark')
  send('ping')
  expect(posted.at(-1)).toMatchObject({ type: 'pong', nonce: 'channel' })
})

it.each(['while (true) {}', 'for (;;) ;', 'do {} while (1)', 'for (let i=0;i<500;i++) continue',
  'const again=()=>again();again()', 'let i=0; while(i<500) i++'])(
  'stops a runaway handler and withholds subsequent heartbeats %#', body => {
    const { posted, button, send } = fixture('document.querySelector("button").onclick=()=>{' + body + '}')
    expect(button.onclick).toThrow('Apps budget exceeded')
    send('ping')
    expect(posted).toHaveLength(2)
  })
