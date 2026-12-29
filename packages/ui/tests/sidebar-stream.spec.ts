import { createWindow } from '@mixmark-io/domino'
import { act, createElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { PreviewSidebar } from '../src/live/PreviewSidebar.js'
import { observePreview, type PreviewState } from '../src/live/sidebar-stream.js'

vi.mock('../src/live/SandboxPage.js', () => ({
  SandboxPage: ({ frame, html }: { frame: { markup: string }; html?: string }) =>
    createElement('iframe', { title: html ?? frame.markup }),
}))

const id = 'x'.repeat(32)
const origin = 'https://example.org'
const path = '/workmate-live'
const encoder = new TextEncoder()
const frame = { kind: 'streaming', markup: '<div>进度 🌒</div>', styles: '', hasScriptPending: true }
const event = (type: string, data?: unknown) => 'data: ' + JSON.stringify({ type, frame: data }) + '\r\n\r\n'
const snapshot = event('snapshot', frame)
const active = { ...frame, hasScriptPending: false }
const terminal = ['commit', 'abort', 'revoke']
let dispose: (() => void) | undefined

afterEach(async () => {
  if (dispose) await act(dispose)
  dispose = undefined
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function fixture() {
  vi.useFakeTimers()
  const win = createWindow('<html><main></main></html>')
  vi.stubGlobal('window', win)
  vi.stubGlobal('document', win.document)
  vi.stubGlobal('location', { origin })
  vi.stubGlobal('navigator', { onLine: true, userAgent: 'test' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const responses: ReadableStreamDefaultController<Uint8Array>[] = []
  const cancel = vi.fn()
  const source = (url = origin + path, content = 'text/event-stream; charset=utf-8', status = 200) => {
    const stream = new ReadableStream<Uint8Array>({ start: c => { responses.push(c) }, cancel })
    const response = new Response(stream, { status, headers: { 'content-type': content } })
    Object.defineProperty(response, 'url', { value: url })
    return response
  }
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => source())
  vi.stubGlobal('fetch', fetch)
  const publish = vi.fn<(state: PreviewState) => void>()
  const start = async () => {
    dispose = observePreview(id, publish)
    await vi.advanceTimersByTimeAsync(0)
  }
  const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
  const send = async (value: string | Uint8Array) => {
    responses.at(-1)!.enqueue(typeof value === 'string' ? encoder.encode(value) : value)
    await tick()
  }
  const signal = (name: string) => win.dispatchEvent(new win.Event(name))
  const hide = (hidden: boolean) => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: hidden })
    document.dispatchEvent(new win.Event('visibilitychange'))
  }
  return { fetch, start, publish, source, signal, hide, tick, send, responses, cancel }
}

it('decodes split UTF-8, CRLF, comments and coalesced frames over a credential-free same-origin POST', async () => {
  const { fetch, start, publish, responses, tick, send } = fixture()
  await start()
  expect(fetch).toHaveBeenCalledExactlyOnceWith(origin + path, expect.objectContaining({
    body: JSON.stringify({ op: 'stream', id }), method: 'POST', credentials: 'omit',
    redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
  }))
  for (const octet of encoder.encode(': ok\r\n\r\n' + snapshot)) responses[0]!.enqueue(new Uint8Array([octet]))
  await tick()
  expect(publish).toHaveBeenCalledExactlyOnceWith(active)
  await send(event('frame', frame) + event('frame', { ...frame, markup: '<button>确认</button>' }))
  expect(publish).toHaveBeenCalledTimes(2)
  expect(publish).toHaveBeenLastCalledWith({ ...active, markup: '<button>确认</button>' })
  await send(event('frame', frame) + event('revoke') + event('frame', frame))
  expect(publish).toHaveBeenCalledTimes(3)
  expect(publish).toHaveBeenLastCalledWith('ended')
  expect(vi.getTimerCount()).toBe(0)
})

it.each(terminal)('unmounts the sole draft on %s and never upgrades its capability or exposes tools', async type => {
  const { fetch, send, signal, tick } = fixture()
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.querySelector('main')!)
  dispose = () => root.unmount()
  await act(async () => root.render(createElement(PreviewSidebar, { id })))
  expect(document.body.textContent).toContain('正在连接预览')
  await act(async () => send(event('snapshot')))
  expect(document.body.textContent).toContain('正在生成预览')
  expect(document.querySelector('iframe')).toBeFalsy()
  await act(async () => send(event('frame', frame)))
  const iframe = document.querySelector('iframe')!
  expect(iframe.title).toBe(frame.markup)
  await act(async () => send(event('frame', { ...frame, markup: '<div>已更新</div>' })))
  expect(document.querySelector('iframe')).toBe(iframe)
  expect(document.querySelector('.wm-page-tools, button, a, input')).toBeFalsy()
  await act(async () => send(event(type) + snapshot))
  expect(document.querySelector('iframe')).toBeFalsy()
  expect(document.body.textContent).toContain(type === 'commit' ? '终稿已就绪' : '预览已结束')
  signal('online')
  await tick(15_000)
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(fetch.mock.calls[0]![1].signal?.aborted).toBe(true)
})

it.each(['invalid', id + '~legacy', id + '?read', ''])('never sends a malformed preview grant (%#)', async value => {
  const { fetch } = fixture()
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.querySelector('main')!)
  dispose = () => root.unmount()
  await act(async () => root.render(createElement(PreviewSidebar, { id: value })))
  expect(fetch).not.toHaveBeenCalled()
  expect(document.querySelector('iframe')).toBeFalsy()
})

it.each(['permission', 'redirect', 'origin', 'path', 'type'])('rejects a response with invalid %s without retrying', async reason => {
  const { fetch, start, source, tick, publish } = fixture()
  const url = reason === 'origin' ? 'https://other.example.org' + path : origin + path + (reason === 'path' ? '/other' : '')
  const response = source(url, reason === 'type' ? 'application/json' : undefined, reason === 'permission' ? 403 : 200)
  if (reason === 'redirect') Object.defineProperty(response, 'redirected', { value: true })
  fetch.mockResolvedValueOnce(response)
  await start()
  await tick(20_000)
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(publish).toHaveBeenCalledExactlyOnceWith('unavailable')
  expect(vi.getTimerCount()).toBe(0)
})

it.each([event('snapshot', { ...frame, markup: '<p>秘密</p><script>1</script>' }),
  event('frame', frame), event('snapshot') + snapshot, 'data: {\n\n', 'data: ' + ' '.repeat(270_000),
  new Uint8Array([100, 97, 116, 97, 58, 32, 0xff, 10, 10]),
])('fails closed on malformed or over-budget event %#', async wire => {
  const { start, publish, send, tick, fetch } = fixture()
  await start()
  await send(wire)
  await tick(30_000)
  expect(publish).toHaveBeenCalledExactlyOnceWith('ended')
  expect(fetch).toHaveBeenCalledTimes(1)
})

it.each(['visibility', 'network', 'pagehide', 'eof', 'timeout'])('clears on %s before reauthorization', async reason => {
  const { fetch, start, publish, responses, send, tick, signal, hide } = fixture()
  await start()
  await send(snapshot)
  expect(publish).toHaveBeenCalledExactlyOnceWith(active)
  if (reason === 'network') signal('offline')
  if (reason === 'visibility') hide(true)
  if (reason === 'pagehide') signal('pagehide')
  if (reason === 'eof') responses[0]!.close()
  if (reason === 'timeout') {
    await tick(11_000)
    await send(': heartbeat\n\n')
    await tick(11_000)
    expect(fetch).toHaveBeenCalledTimes(1)
    await tick(1_000)
  }
  await tick()
  expect(fetch.mock.calls[0]![1].signal?.aborted).toBe(true)
  const status = reason === 'network' ? 'offline' : ['eof', 'timeout'].includes(reason) ? 'reconnecting' : 'connecting'
  expect(publish).toHaveBeenLastCalledWith(status)
  expect(fetch).toHaveBeenCalledTimes(1)
  fetch.mockResolvedValueOnce(new Response(null, { status: 403 }))
  if (reason === 'network') signal('online')
  if (reason === 'visibility') hide(false)
  if (reason === 'pagehide') signal('pageshow')
  await tick(500)
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(publish).toHaveBeenLastCalledWith('unavailable')
  expect(publish.mock.calls.slice(1).every(([state]) => typeof state === 'string')).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
})

it('ignores late data from a disconnected attempt and releases every timer and reader on unmount', async () => {
  const { fetch, source, start, send, publish, tick, signal, cancel } = fixture()
  const late = Promise.withResolvers<Response>()
  const delayed = source()
  fetch.mockReturnValueOnce(late.promise)
  await start()
  signal('offline')
  signal('online')
  await tick()
  late.resolve(delayed)
  await tick()
  expect(publish.mock.calls).toEqual([['offline'], ['connecting']])
  await send(snapshot)
  expect(publish).toHaveBeenLastCalledWith(active)
  dispose!()
  await tick()
  expect(cancel).toHaveBeenCalledTimes(2)
  expect(vi.getTimerCount()).toBe(0)
})

it('exhausts a bounded reconnect budget even when the endpoint repeatedly disconnects', async () => {
  const { fetch, start, tick, publish } = fixture()
  fetch.mockRejectedValue(Error('unreachable'))
  await start()
  await tick(32_000)
  expect(fetch).toHaveBeenCalledTimes(8)
  expect(publish).toHaveBeenLastCalledWith('disconnected')
  expect(vi.getTimerCount()).toBe(0)
})

it('enforces the absolute lifetime even if all heartbeats arrive', async () => {
  const { fetch, start, tick, send, publish } = fixture()
  await start()
  await send(snapshot)
  for (let i = 0; i < 39; i++) {
    await tick(3000)
    await send(': heartbeat\n\n')
  }
  await tick(3000)
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(publish).toHaveBeenLastCalledWith('ended')
  expect(vi.getTimerCount()).toBe(0)
})

it('keeps waiting for a delayed first frame while the stream is healthy', async () => {
  const { start, send, publish, tick, fetch } = fixture()
  await start()
  await send(event('snapshot'))
  for (let i = 0; i < 5; i++) {
    await tick(3000)
    await send(': heartbeat\n\n')
  }
  expect(publish).toHaveBeenCalledExactlyOnceWith('waiting')
  await send(event('frame', frame))
  expect(publish).toHaveBeenLastCalledWith(active)
  expect(fetch).toHaveBeenCalledTimes(1)
})

it('keeps a refused preview closed until the original card is opened again', async () => {
  const { fetch, tick, signal, hide, send } = fixture()
  fetch.mockResolvedValueOnce(new Response(null, { status: 403 }))
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.querySelector('main')!)
  dispose = () => root.unmount()
  const open = (key: string) => act(async () => root.render(createElement(PreviewSidebar, { key, id })))
  await open('first')
  expect(document.body.textContent).toContain('原会话的本题回复重新打开')
  expect(document.body.textContent).not.toMatch(/预览已结束|失效|重新发起|终稿/)
  expect(document.querySelector('iframe, button, a')).toBeFalsy()
  hide(true)
  hide(false)
  signal('offline')
  signal('online')
  signal('pageshow')
  await tick(125_000)
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(0)
  await open('second')
  await act(async () => send(snapshot))
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(document.querySelector('iframe')!.title).toBe(frame.markup)
})
