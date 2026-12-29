import { createWindow } from '@mixmark-io/domino'
import { act, createElement } from 'react'
import { expect, it, vi } from 'vitest'

vi.mock('../src/live/SandboxPage.js', () => ({
  SandboxPage: ({ frame }: { frame: { markup: string } }) => createElement('iframe', { title: frame.markup }),
}))

it('isolates the active card from previous streams, delayed reads and cleared entries', async () => {
  vi.useFakeTimers()
  const win = createWindow('<html><body><main></main></body></html>')
  const location = new URL('https://example.org/workmate-live')
  let render!: (hash?: string) => void
  vi.stubGlobal('window', win)
  vi.stubGlobal('document', win.document)
  vi.stubGlobal('location', location)
  vi.stubGlobal('connectWorkMatePage', (mount: typeof render) => { render = mount })
  vi.stubGlobal('navigator', { onLine: true, userAgent: 'test' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(win, 'innerHeight', { value: 800 })
  Object.defineProperty(win.HTMLElement.prototype, 'getBoundingClientRect', { value: () => ({ top: 0, bottom: 100 }) })
  const id = 'p'.repeat(32)
  const final = 'a'.repeat(32)
  const preview = 'preview.' + id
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
  const open = (hash?: string) => act(async () => render(hash))
  const status = () => document.querySelector('[role=status]')?.textContent
  try {
    await act(async () => { await import('../src/live/page.js') })
    await open('')
    expect(status()).toContain('原会话的本题回复')
    expect(fetch).not.toHaveBeenCalled()

    await open(preview)
    expect(requests()).toEqual([{ op: 'stream', id }])
    expect(document.querySelector('iframe')).toBeTruthy()
    await open(preview)
    expect(fetch.mock.calls[0]![1].signal?.aborted).toBe(true)
    expect(fetch).toHaveBeenCalledTimes(2)
    await open('')
    expect(fetch.mock.calls[1]![1].signal?.aborted).toBe(true)
    expect(document.querySelector('iframe')).toBeFalsy()
    expect(status()).toContain('重新打开')
    await open('~unused')
    expect(fetch).toHaveBeenCalledTimes(2)

    await open('b'.repeat(32))
    await open(preview)
    expect(fetch.mock.calls[2]![1].signal?.aborted).toBe(true)
    await act(async () => late.resolve(answer()))
    expect(document.querySelector('iframe')).toBeTruthy()
    expect(document.body.textContent).not.toContain('正式页')
    await open()
    expect(document.querySelector('iframe')).toBeFalsy()
    await open('')
    expect(status()).toContain('重新打开')
    expect(fetch).toHaveBeenCalledTimes(4)

    await open(final + '~once')
    expect(requests().slice(-2)).toEqual([{ op: 'follow', id: final, ticket: 'once' }, { op: 'read', id: final }])
    await open('')
    await open(final)
    expect(fetch).toHaveBeenCalledTimes(7)
    expect(requests().at(-1)).toEqual({ op: 'read', id: final })
    expect(document.body.textContent).toContain('正式页')
  } finally {
    await open()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
