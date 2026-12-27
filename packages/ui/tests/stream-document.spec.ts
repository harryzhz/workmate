import { runInNewContext } from 'node:vm'
import { createWindow } from '@mixmark-io/domino'
import { afterEach, expect, it, vi } from 'vitest'
import { compileFrame, frameDocument, type PageTheme } from '../src/live/frame-document.js'

afterEach(() => vi.unstubAllGlobals())

// The VM runs only fixed test fixtures. Simulate the browser's currentScript
// callback so the guest boots through the very same document as the preview.
function stream() {
  vi.stubGlobal('document', { querySelector: () => ({ nonce: 'host-policy' }) })
  const markup = frameDocument(undefined, 'channel', { colorScheme: 'light' } as PageTheme)
  const win = createWindow(markup)
  const doc = win.document
  const bootstrap = doc.querySelector('script')!
  const script = bootstrap.textContent!
  let current = bootstrap
  const parent = { postMessage: vi.fn() }
  const handlers = new Map<string, (event: object) => void>()
  const noop = () => {}
  const window = {
    addEventListener: (name: string, handler: (event: object) => void) => handlers.set(name, handler),
    removeEventListener: noop, requestAnimationFrame: noop, cancelAnimationFrame: noop,
    getComputedStyle: noop, matchMedia: noop, setTimeout: noop, setInterval: noop, clearTimeout: noop, clearInterval: noop,
  }
  let clock = 0
  const context = {
    ...window, window, parent, performance: { now: () => clock += 250 }, scrollX: 0, scrollY: 0, scrollTo: noop,
    document: doc, Document: { prototype: { get currentScript() { return current } } },
    ResizeObserver: class { observe() {} },
  }
  Object.defineProperty(doc, 'currentScript', { get: () => current })
  const execute = (source: string) => runInNewContext(source, context, {
    timeout: 1000, contextCodeGeneration: { strings: false, wasm: false },
  })
  const append = doc.body.appendChild.bind(doc.body)
  const loaded = vi.fn((child: HTMLScriptElement) => {
    current = child
    append(child)
    execute(child.textContent!)
    return child
  })
  Object.defineProperty(doc.body, 'appendChild', { value: loaded })
  execute(script)
  const send = (data: object, source: unknown = parent) => handlers.get('message')!({
    source, stopImmediatePropagation: noop, data: { type: 'stream-frame', nonce: 'channel', styles: '', ...data },
  })
  return { doc, send, loaded, posted: parent.postMessage, win }
}

it('retains keyed nodes, changed inputs and scroll without exposing edits to the host', () => {
  const { doc, send, posted, win } = stream()
  const start = '<section id="panel"><input id="a" value="initial"><p data-key="b">one</p></section>'
  send({ markup: start, nonce: 'wrong' })
  send({ markup: start }, {})
  expect(doc.querySelectorAll('input')).toHaveLength(0)
  send({ markup: start, styles: 'p{margin:1px}' })
  const input = doc.querySelector('input')!
  const line = doc.querySelector('p')!
  const style = doc.getElementById('wm-guest-style')!
  const section = doc.querySelector('section')!
  input.value = 'edited'
  input.dispatchEvent(new win.Event('input', { bubbles: true }))
  section.scrollTop = 17
  send({ markup: '<section id="panel"><p data-key="b">two</p><input id="a" value="new"></section>',
    styles: 'p{margin:2px}' })
  expect(doc.querySelector('p')).toBe(line)
  expect(line.textContent).toBe('two')
  expect(doc.querySelector('input')).toBe(input)
  expect(input.value).toBe('edited')
  expect(section.scrollTop).toBe(17)
  expect(doc.getElementById('wm-guest-style')).toBe(style)
  expect(style.textContent).toBe('p{margin:2px}')
  expect(posted).not.toHaveBeenCalled()
})

it('runs only the authenticated final program, exactly once, and seals the stream afterwards', () => {
  const { doc, send, loaded } = stream()
  const compiled = compileFrame('<p id="total">0</p><script>document.querySelector("p").textContent="ready"</script>')!
  send({ ...compiled })
  const total = doc.getElementById('total')!
  expect(total.textContent).toBe('0')
  const final = { type: 'stream-commit', ...compiled }
  send(final, {})
  send({ ...final, nonce: 'wrong' })
  expect(loaded).not.toHaveBeenCalled()
  send(final)
  send(final)
  send({ markup: '<p>stale</p>' })
  expect(loaded).toHaveBeenCalledOnce()
  expect(total.textContent).toBe('ready')
  expect(doc.querySelector('p')).toBe(total)
  expect(doc.querySelectorAll('script, #wm-guest-root')).toHaveLength(0)
})

it('retains the instrumented execution budget and shuts down after a runaway terminal handler', () => {
  const { doc, send, posted } = stream()
  const compiled = compileFrame('<button>开始</button><script>document.querySelector("button").onclick=()=>{while(true){}}</script>')
  send({ type: 'stream-commit', ...compiled })
  expect(() => doc.querySelector('button')!.onclick!({} as MouseEvent)).toThrow('Page budget exceeded')
  send({ type: 'ping' })
  expect(posted).not.toHaveBeenCalled()
})
