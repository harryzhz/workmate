import { createWindow } from '@mixmark-io/domino'
import { act, createElement } from 'react'
import { expect, it, vi } from 'vitest'

vi.mock('../src/live/SandboxPage.js', () => ({
  SandboxPage: ({ frame }: { frame: { markup: string } }) => createElement('iframe', { title: frame.markup }),
}))

it('isolates card opens, scrubbed history entries, delayed reads and direct answer links', async () => {
  vi.useFakeTimers()
  const win = createWindow('<html><body><main></main></body></html>')
  const location = new URL('https://example.org/workmate-live')
  const replaceState = vi.fn((_state, _title, url) => { location.href = new URL(url, location).href })
  vi.stubGlobal('window', win)
  vi.stubGlobal('document', win.document)
  vi.stubGlobal('location', location)
  vi.stubGlobal('history', { replaceState })
  vi.stubGlobal('navigator', { onLine: true, userAgent: 'test' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(win, 'innerHeight', { value: 800 })
  Object.defineProperty(win.HTMLElement.prototype, 'getBoundingClientRect', { value: () => ({ top: 0, bottom: 100 }) })
  const id = 'p'.repeat(32)
  const final = 'a'.repeat(32)
  const preview = '#preview.' + id
  const late = Promise.withResolvers<Response>()
  const answer = () => Response.json({ snapshot: { tree: '正式页' }, expires: Date.now() + 60_000 })
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    const { op, id: target } = JSON.parse(String(init.body))
    if (op === 'follow') return Response.json({})
    if (op === 'read') return target === final ? answer() : late.promise
    const frame = { kind: 'streaming', markup: '<div>草稿</div>', styles: '', hasScriptPending: false }
    const wire = 'data: ' + JSON.stringify({ type: 'snapshot', frame }) + '\n\n'
    const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(wire)) } })
    const response = new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
    return Object.defineProperty(response, 'url', { value: location.origin + location.pathname })
  })
  vi.stubGlobal('fetch', fetch)
  const requests = () => fetch.mock.calls.map(([, init]) => JSON.parse(String(init.body)))
  const fire = (name: string) => win.dispatchEvent(new win.Event(name))
  const navigate = (hash: string, ...events: string[]) => act(async () => {
    location.hash = hash
    for (const event of events) fire(event)
  })
  const status = () => document.querySelector('[role=status]')?.textContent
  try {
    await act(async () => { await import('../src/live/page.js') })
    expect(status()).toContain('原会话的本题回复')
    expect(fetch).not.toHaveBeenCalled()
    await navigate(preview, 'popstate', 'hashchange')
    expect(location.hash).toBe('')
    expect(replaceState).toHaveBeenCalledWith(null, '', location.pathname)
    expect(requests()).toEqual([{ op: 'stream', id }])
    expect(document.querySelector('iframe')).toBeTruthy()
    await navigate(preview, 'hashchange')
    expect(fetch.mock.calls[0]![1].signal?.aborted).toBe(true)
    expect(fetch).toHaveBeenCalledTimes(2)
    await navigate('', 'popstate')
    expect(fetch.mock.calls[1]![1].signal?.aborted).toBe(true)
    expect(document.querySelector('iframe')).toBeFalsy()
    expect(status()).toContain('重新打开')
    await navigate('', 'popstate')
    await navigate('#~unused', 'hashchange')
    expect(fetch).toHaveBeenCalledTimes(2)
    await navigate('#' + 'b'.repeat(32), 'popstate', 'hashchange')
    await navigate(preview, 'popstate', 'hashchange')
    expect(fetch.mock.calls[2]![1].signal?.aborted).toBe(true)
    await act(async () => late.resolve(answer()))
    expect(document.querySelector('iframe')).toBeTruthy()
    expect(document.body.textContent).not.toContain('正式页')
    await act(async () => { fire('pagehide') })
    expect(document.querySelector('iframe')).toBeFalsy()
    await act(async () => { win.dispatchEvent(Object.assign(new win.Event('pageshow'), { persisted: true })) })
    expect(status()).toContain('重新打开')
    expect(fetch).toHaveBeenCalledTimes(4)
    await navigate('#' + final + '~once', 'popstate', 'hashchange')
    expect(location.hash).toBe('#' + final)
    expect(requests().slice(-2)).toEqual([{ op: 'follow', id: final, ticket: 'once' }, { op: 'read', id: final }])
    await navigate('', 'popstate', 'hashchange')
    await navigate('#' + final, 'popstate', 'hashchange')
    expect(fetch).toHaveBeenCalledTimes(7)
    expect(requests().at(-1)).toEqual({ op: 'read', id: final })
    expect(document.body.textContent).toContain('正式页')
    expect(JSON.stringify(replaceState.mock.calls)).not.toContain(id)
    expect(JSON.stringify(replaceState.mock.calls)).not.toContain('once')
  } finally {
    await act(async () => { fire('pagehide') })
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
