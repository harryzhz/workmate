import { createWindow } from '@mixmark-io/domino'
import { act, createElement, type ComponentProps } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import type { LiveResponse } from '@workmate/live'
import { frameDocument } from '../src/live/frame-document.js'
import { Program } from '../src/live/Program.js'
import { Sidebar } from '../src/live/Sidebar.js'
import { SandboxPage } from '../src/live/SandboxPage.js'

vi.mock('../src/live/frame-document.js', async importOriginal => {
  const lib = await importOriginal<typeof import('../src/live/frame-document.js')>()
  return { ...lib, frameDocument: vi.fn(lib.frameDocument) }
})

const build = vi.mocked(frameDocument)
const page = (expires = Date.now() + 60_000): LiveResponse => ({
  page: { format: 'html-sandbox-v1', html: '<button>合成样板</button>', expires },
})

let dispose: (() => void) | undefined
afterEach(async () => {
  if (dispose) await act(dispose)
  dispose = undefined
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  build.mockClear()
})

type SandboxContent = ComponentProps<typeof SandboxPage>
async function mount(options: { sidebar?: boolean; initial?: LiveResponse; content?: SandboxContent } = {}) {
  vi.useFakeTimers()
  const win = createWindow('<html><body><main></main></body></html>')
  vi.stubGlobal('window', win)
  vi.stubGlobal('document', win.document)
  vi.stubGlobal('navigator', { userAgent: 'test', onLine: true })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(win, 'innerHeight', { value: 800 })
  const dark = { matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }
  const motion = { ...dark }
  Object.defineProperty(win, 'matchMedia', { value: (query: string) => query.includes('dark') ? dark : motion })
  let changed!: () => void
  const disconnect = vi.fn()
  vi.stubGlobal('MutationObserver', class {
    constructor(callback: () => void) { changed = callback }
    observe() {}
    disconnect = disconnect
  })
  const tokens = new Map([['--dsw-alias-label-primary', 'CanvasText'], ['--dsw-alias-accent-primary', 'Highlight']])
  const resolved = new Map<string, string>()
  vi.spyOn(win, 'getComputedStyle').mockImplementation(node => ({
    getPropertyValue: (key: string) => tokens.get(key) ?? '',
    color: resolved.get((node as HTMLElement).style.color) ?? '',
  } as CSSStyleDeclaration))
  const create = document.createElement.bind(document)
  vi.spyOn(document, 'createElement').mockImplementation((name: string) => {
    const el = create(name)
    Object.defineProperty(el, 'getBoundingClientRect', { value: () => ({ top: 10, bottom: 420 }) })
    if (name === 'iframe') Object.defineProperty(el, 'contentWindow', { value: { postMessage: vi.fn() } })
    return el
  })
  const request = vi.fn(async (body: object, _signal: AbortSignal): Promise<LiveResponse> =>
    'op' in body && body.op === 'read' ? options.initial ?? page() : { expires: Date.now() + 60_000 })
  if (options.sidebar) vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const { id, ...body } = JSON.parse(String(init.body))
    expect(id).toBe('single')
    return Response.json(await request(body, init.signal!))
  })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.querySelector('main')!)
  dispose = () => root.unmount()
  const draw = (content: SandboxContent | null) =>
    act(async () => root.render(content && createElement(SandboxPage, content)))
  if (options.content) {
    Object.defineProperty(win, 'requestAnimationFrame', { value: (callback: () => void) => setTimeout(callback, 16) })
    Object.defineProperty(win, 'cancelAnimationFrame', { value: clearTimeout })
    await draw(options.content)
  } else await act(async () => root.render(options.sidebar
    ? createElement(Sidebar, { id: 'single' }) : createElement(Program, { request })))
  const frame = () => document.querySelector('iframe')!
  const nonce = () => build.mock.calls.at(-1)![1]
  const send = (data: object, source = frame().contentWindow, origin = 'null') => {
    const event = Object.assign(new win.Event('message'), { source, data: { nonce: nonce(), ...data }, origin })
    win.dispatchEvent(event)
  }
  const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  const signal = (name: string) => act(async () => { win.dispatchEvent(new win.Event(name)) })
  const click = (label: string) => act(async () => {
    const node = Array.from(document.querySelectorAll('button')).find(el => el.textContent === label)
    node!.click()
  })
  return { draw, request, frame, nonce, send, click, changed: () => changed(), tokens, resolved, dark, motion, tick, signal, disconnect }
}

it.each([true, false])('posts only local theme changes and remounts privately on reset (sidebar=%s)', async sidebar => {
  const { frame, send, nonce, click, changed, tokens, dark, motion, request } = await mount({ sidebar })
  const first = frame()
  const original = first.getAttribute('srcdoc')
  const key = nonce()
  expect(first.getAttribute('sandbox')).toBe('allow-scripts')
  expect(first.getAttribute('referrerpolicy')).toBe('no-referrer')
  expect(first.title).toBe('WorkMate 交互页')
  expect(original).toContain('合成样板')
  expect(build.mock.calls[0]![2]).toMatchObject({ colorScheme: 'light', accent: 'Highlight' })
  expect(first.hasAttribute('inert')).toBe(true)
  send({ type: 'ready', nonce: 'untrusted' })
  expect(first.hasAttribute('inert')).toBe(true)
  send({ type: 'ready' })
  expect(first.hasAttribute('inert')).toBe(false)
  dark.matches = motion.matches = true
  tokens.set('--dsw-alias-accent-primary', 'LinkText')
  changed()
  expect(first.contentWindow!.postMessage).toHaveBeenCalledWith({
    type: 'theme', nonce: key, theme: expect.objectContaining({
      accent: 'LinkText', colorScheme: 'dark', reducedMotion: true,
    }),
  }, '*')
  expect(frame()).toBe(first)
  expect(first.getAttribute('srcdoc')).toBe(original)
  await click('•••')
  if (!sidebar) {
    await click('导出当前结果')
    expect(document.body.textContent).toContain('系统截图')
  }
  await click('重置页面')
  expect(first.getAttribute('srcdoc')).toBe('')
  expect(frame()).not.toBe(first)
  expect(nonce()).not.toBe(key)
  expect(build.mock.calls[1]![2].colorScheme).toBe('dark')
  expect(request.mock.calls.map(([body]) => body)).toEqual([{ op: 'read' }])
})

it('delivers resolved canvas colours on theme changes and preserves transparency and wide gamut', async () => {
  const { frame, send, tokens, resolved, dark, changed } = await mount()
  const first = frame()
  send({ type: 'ready' })
  dark.matches = true
  tokens.set('--dsw-alias-accent-primary', 'LinkText')
  resolved.set('CanvasText', 'rgb(240, 242, 244)')
  resolved.set('LinkText', 'color(srgb 0.5 0.75 1)')
  resolved.set('GrayText', 'rgba(128, 128, 128, 0.75)')
  resolved.set('ButtonBorder', 'color(display-p3 0.6 0.8 0.9)')
  changed()
  expect(first.contentWindow!.postMessage).toHaveBeenCalledWith(expect.objectContaining({
    type: 'theme', theme: expect.objectContaining({
      colorScheme: 'dark', ink: '#f0f2f4', accent: '#80bfff',
      muted: 'rgba(128, 128, 128, 0.75)', border: 'color(display-p3 0.6 0.8 0.9)',
    }),
  }), '*')
  expect(frame()).toBe(first)
  expect(document.body.children).toHaveLength(1)
})

it('ignores forged peers and malformed sizes, clamps the height and discards the previous generation', async () => {
  const { frame, send, click, nonce } = await mount()
  const before = frame()
  const key = nonce()
  send({ type: 'resize', height: 365.1 })
  expect(before.style.height).toBe('366px')
  send({ type: 'resize', height: 660 }, {} as Window)
  send({ type: 'resize', height: 660 }, before.contentWindow, 'https://example.org')
  send({ type: 'resize', height: 660, nonce: 'wrong' })
  send({ type: 'other', height: 660 })
  for (const height of [0, -10, NaN, Infinity, '900']) send({ type: 'resize', height })
  expect(before.style.height).toBe('366px')
  send({ type: 'resize', height: 5 })
  expect(before.style.height).toBe('180px')
  send({ type: 'resize', height: 100000 })
  expect(before.style.height).toBe('2400px')
  await click('•••')
  await click('重置页面')
  send({ type: 'resize', height: 490 }, before.contentWindow)
  send({ type: 'resize', height: 490, nonce: key })
  expect(frame().style.height).not.toBe('490px')
})

it('clears a failed iframe on a non-bubbling error and reloads it without another read', async () => {
  const { frame, click, request } = await mount({ sidebar: true })
  const first = frame()
  await act(async () => { first.dispatchEvent(new window.Event('error', { bubbles: false })) })
  expect(first.getAttribute('srcdoc')).toBe('')
  expect(frame()).toBeFalsy()
  expect(document.body.textContent).toContain('交互页加载失败')
  await click('重新加载')
  expect(frame()).toBeTruthy()
  expect(frame()).not.toBe(first)
  expect(request).toHaveBeenCalledTimes(1)
})

it.each(['startup', 'running'])('breaks the watchdog on %s timeout and reloads without an action request', async mode => {
  const { send, frame, tick, click, request } = await mount()
  const first = frame()
  if (mode === 'running') send({ type: 'ready' })
  await tick(1000)
  if (mode === 'running') expect(first.contentWindow!.postMessage).toHaveBeenCalledWith(
    expect.objectContaining({ type: 'ping' }), '*')
  send({ type: 'pong', nonce: 'incorrect' })
  send({ type: 'pong' }, {} as Window)
  await tick(2000)
  expect(first.getAttribute('srcdoc')).toBe('')
  expect(document.querySelectorAll('iframe')).toHaveLength(0)
  expect(document.body.textContent).toContain('交互脚本响应超时')
  await click('重新加载')
  expect(frame()).toBeTruthy()
  expect(frame()).not.toBe(first)
  expect(request).toHaveBeenCalledTimes(1)
})

it.each(['denied', 'expired', 'offline', 'disconnected', 'invalid'])('clears the frame immediately when %s', async reason => {
  const { frame, request, signal, disconnect } = await mount()
  const first = frame()
  if (reason === 'offline') await signal('offline')
  else {
    if (reason === 'disconnected') request.mockRejectedValueOnce(Error('offline'))
    else if (reason === 'expired') request.mockResolvedValueOnce({ expires: Date.now() - 1 })
    else request.mockResolvedValueOnce(reason === 'invalid' ? {} : { unavailable: true })
    await signal('focus')
  }
  expect(first.getAttribute('srcdoc')).toBe('')
  expect(document.querySelectorAll('iframe')).toHaveLength(0)
  expect(document.querySelectorAll('.wm-page-tools')).toHaveLength(0)
  expect(disconnect).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('checks without reloading, enforces shortened expiry and ignores a late grant', async () => {
  const { frame, send, request, tick, signal } = await mount({ sidebar: true })
  const first = frame()
  send({ type: 'ready' })
  await tick(2000)
  send({ type: 'pong' })
  request.mockResolvedValueOnce({ expires: Date.now() + 2500 })
  await tick(2000)
  expect(frame()).toBe(first)
  expect(request.mock.calls.map(([body]) => body)).toEqual([{ op: 'read' }, { op: 'check' }])
  const late = Promise.withResolvers<LiveResponse>()
  request.mockReturnValueOnce(late.promise)
  await signal('focus')
  await tick(500)
  expect(document.querySelectorAll('iframe')).toHaveLength(0)
  expect(request.mock.calls.at(-1)![1].aborted).toBe(true)
  await act(async () => late.resolve(page()))
  expect(document.querySelectorAll('iframe')).toHaveLength(0)
  expect(vi.getTimerCount()).toBe(0)
})

it('times out a stalled focus check, even if the server ignores cancellation', async () => {
  const { frame, request, send, tick, signal } = await mount()
  const first = frame()
  send({ type: 'ready' })
  const late = Promise.withResolvers<LiveResponse>()
  request.mockReturnValueOnce(late.promise)
  await signal('focus')
  for (let n = 0; n < 4; ++n) {
    send({ type: 'pong' })
    await tick(2000)
  }
  expect(first.getAttribute('srcdoc')).toBe('')
  expect(request.mock.calls.at(-1)![1].aborted).toBe(true)
  expect(document.querySelectorAll('iframe')).toHaveLength(0)
  await act(async () => late.resolve({ expires: Date.now() + 60_000 }))
  expect(document.querySelectorAll('iframe')).toHaveLength(0)
  expect(vi.getTimerCount()).toBe(0)
})

it('distinguishes returning to the menu from returning to the tab', async () => {
  const { frame, request, tick, signal } = await mount()
  Object.defineProperty(document, 'hasFocus', { value: () => true })
  Object.defineProperty(document, 'activeElement', { value: frame() })
  await signal('pointerdown')
  await signal('focus')
  expect(request).toHaveBeenCalledTimes(1)
  await tick(1)
  await signal('focus')
  expect(request.mock.calls.map(([body]) => body)).toEqual([{ op: 'read' }, { op: 'check' }])
})

it.each([
  { page: { format: 'future', html: '<p>拒绝</p>', expires: Date.now() + 60_000 } },
  { ...page(), snapshot: { tree: '拒绝', summary: '' } },
  page(1),
  { snapshot: { tree: '拒绝', summary: '' } },
])('never executes unrecognized, mixed or expired responses %#', async initial => {
  const { frame } = await mount({ initial: initial as LiveResponse })
  expect(document.querySelectorAll('iframe')).toHaveLength(0)
  expect(document.body.textContent).not.toContain('拒绝')
  expect(build).not.toHaveBeenCalled()
})

function preview(label: string): SandboxContent {
  return { frame: { kind: 'streaming', markup: '<p>' + label + '</p>', styles: 'p{margin:0}', hasScriptPending: true } }
}

it('coalesces verified frames on one channel and commits only the final compiled script once', async () => {
  const { frame, nonce, send, draw, tick } = await mount({ content: preview('一') })
  const first = frame()
  const srcdoc = first.getAttribute('srcdoc')
  const post = vi.mocked(first.contentWindow!.postMessage)
  expect(document.querySelector('.wm-stream-pulse')).toBeTruthy()
  send({ type: 'ready' }, {} as Window)
  send({ type: 'ready', nonce: 'wrong' })
  await draw(preview('二'))
  await tick(16)
  expect(post).not.toHaveBeenCalled()
  send({ type: 'ready' })
  await draw(preview('三'))
  await tick(16)
  expect(post).toHaveBeenCalledExactlyOnceWith({
    type: 'stream-frame', nonce: nonce(), markup: '<p>三</p>', styles: 'p{margin:0}',
  }, '*')
  await draw(preview('四'))
  const html = '<button>终稿</button><script>let i=0; while (i<2) i++</script>'
  await draw({ html })
  await tick(16)
  await draw({ html })
  await tick(16)
  expect(post).toHaveBeenCalledTimes(2)
  expect(post).toHaveBeenLastCalledWith(expect.objectContaining({
    type: 'stream-commit', nonce: nonce(), markup: '<button>终稿</button>', entry: expect.stringContaining('__wmStep()'),
  }), '*')
  expect(frame()).toBe(first)
  expect(frame().getAttribute('srcdoc')).toBe(srcdoc)
  expect(build).toHaveBeenCalledOnce()
  expect(document.querySelectorAll('.wm-stream-pulse')).toHaveLength(0)
})

it('wipes a pending stream on removal, cancels scheduled work and ignores late acknowledgements', async () => {
  const { frame, draw, send, tick } = await mount({ content: preview('预览') })
  const first = frame()
  const old = first.contentWindow!
  send({ type: 'ready' })
  await draw(null)
  send({ type: 'ready' }, old)
  await tick(4000)
  expect(first.getAttribute('srcdoc')).toBe('')
  expect(old.postMessage).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it('does not submit an invalid terminal script to a running preview', async () => {
  const { frame, draw, send, tick } = await mount({ content: preview('预览') })
  const first = frame()
  send({ type: 'ready' })
  await draw({ html: '<p>终稿</p><script>fetch("/private")</script>' })
  await tick(16)
  expect(first.getAttribute('srcdoc')).toBe('')
  expect(document.querySelectorAll('iframe')).toHaveLength(0)
  expect(first.contentWindow!.postMessage).not.toHaveBeenCalled()
})
