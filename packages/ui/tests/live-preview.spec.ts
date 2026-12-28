import { createWindow } from '@mixmark-io/domino'
import { PAGE_DELIVERY_MS, PAGE_REGISTRATION_MS, type LiveResponse } from '@workmate/live'
import { act, createElement, type ComponentType } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { bridgeApi } from '../src/api.js'
import { installLiveAnswers } from '../src/host-compat/live-answer.js'
import { type PreviewNode, type previewDefinition } from '../src/host-compat/page-preview.js'

// The sandbox itself is exercised by sandbox-page and stream-document. Here
// observe what the actual chat slots hand off, including React node identity.
vi.mock('../src/live/SandboxPage.js', () => ({
  SandboxPage: ({ frame, html }: { frame?: { markup: string }; html?: string }) =>
    createElement('iframe', { title: html ?? frame?.markup, 'data-mode': frame ? 'preview' : 'published' }),
}))

const first = '正文\n```workmate-page\n<div>首帧</div>'
const complete = first + '<p>末帧</p>\n```'
const published = () => ({
  page: { format: 'html-sandbox-v1' as const, html: '<p>已授权终稿</p>', expires: Date.now() + 60_000 },
})

let dispose: (() => void) | undefined
afterEach(async () => {
  if (dispose) await act(dispose)
  dispose = undefined
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function slots(readOnly = false) {
  const renderers = new Map<string, { component: ComponentType<any>; props: object }>()
  const register = vi.fn()
  installLiveAnswers({
    inject: (_, cb) => cb({ uiConversation: { events: { register } } }),
    slots: {
      inject: (_, cb) => cb(),
      register(slot, component) {
        if (typeof slot.inject === 'function') {
          renderers.set(String(slot.name), { component, props: slot.inject('session') })
        }
      },
    },
  }, readOnly)
  return { renderers, definition: register.mock.calls[0]?.[0] as typeof previewDefinition }
}

async function mount() {
  const win = createWindow('<html><body><main></main></body></html>')
  vi.stubGlobal('document', win.document)
  vi.stubGlobal('window', win)
  vi.stubGlobal('navigator', { userAgent: 'test', onLine: true })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(win, 'innerHeight', { value: 800 })
  Object.defineProperty(win.HTMLElement.prototype, 'getBoundingClientRect', { configurable: true, value: () => ({ top: 0, bottom: 90 }) })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.querySelector('main')!)
  dispose = () => root.unmount()
  const scope = vi.spyOn(bridgeApi, 'liveScope').mockResolvedValue({ scope: 'enabled' })
  const read = vi.spyOn(bridgeApi, 'liveAnswer').mockResolvedValue(published())
  const { definition: d, renderers } = slots()
  const seat = renderers.get('conversation.chat.node')!
  const tail = renderers.get('conversation.chat.turnTail')!
  const step = { step: 1, turn: 1, status: 'running', blocks: [] as { kind: string; text: string }[], finalNode: undefined as any }
  const turn = { turn: 1, status: 'open', data: new Map(), steps: [{ step: 1, data: new Map([['assistant-step', step]]) }] }
  const location = { turn }
  let seq = 1
  const start = { event: { type: 'turn/start', seq, data: { turn: 1 } }, location }
  const current = new Map<string, PreviewNode>()
  const context = { key: 'page:1', id: '1', start, state: d.start({}, start), current, matches: [start] }
  async function emit(type: keyof typeof d.match, raw = first, allowed = true) {
    const event = { type, seq: ++seq, data: { turn: 1, step: 1 } }
    const match = { event, location }
    expect(d.match[type](event).id).toBe('1')
    expect(d.publication(match)).toBe(type === 'assistant/live-chunk' ? 'animation-frame' : 'immediate')
    step.blocks = [{ kind: 'text', text: raw }]
    if (type === 'assistant/message') {
      step.status = 'settled'
      step.finalNode = { kind: 'assistant', turn: 1, step: 1, seq, messageId: 'final', blocks: step.blocks }
    }
    if (type === 'turn/end') {
      Object.assign(turn, { status: 'closed', end: { data: { reason: { kind: 'completed' } } } })
      turn.data.set('turn-tail', { closing: step })
    }
    context.matches.push(match)
    context.state = d.update(context, match)
    const handoff = d.buildLocationData(context, 'turn')
    if (handoff) turn.data.set(handoff.key, handoff.value)
    const node = d.buildViewNode(context)
    if (node) current.set('chat', node)
    if (node?.data) expect(JSON.stringify(node.data)).not.toContain('首帧')
    return render(allowed)
  }
  async function render(allowed: boolean) {
    const node = current.get('chat')
    const useAccess = (name: string) => name === 'session/prompt' && allowed
    await act(async () => root.render([
      node && createElement(seat.component, { key: node.key, ...seat.props, node, useAccess }),
      turn.status === 'closed' && createElement(tail.component, { key: 'tail', ...tail.props, turn, seq: step.finalNode.seq, useAccess }),
    ]))
    expect(document.querySelectorAll('iframe').length).toBeLessThanOrEqual(1)
    return document.querySelector('iframe')
  }
  return { emit, read, scope, step, win, render }
}

async function settle() {
  const test = await mount()
  const frame = await test.emit('assistant/live-chunk')
  expect(frame).toBeTruthy()
  expect(await test.emit('assistant/message', complete)).toBe(frame)
  return { ...test, frame }
}

it('registers no preview or tail for read-only sessions and never requests a scope without prompt access', async () => {
  const readOnly = slots(true)
  expect(readOnly.definition).toBeUndefined()
  expect(readOnly.renderers.size).toBe(0)
  const { emit, read, scope } = await mount()
  expect(await emit('assistant/live-chunk', first, false)).toBeFalsy()
  expect(scope).not.toHaveBeenCalled()
  scope.mockResolvedValue({ scope: null })
  expect(await emit('assistant/live-chunk')).toBeFalsy()
  expect(read).not.toHaveBeenCalled()
})

it('retains the last good preview through partial syntax and activates only the published snapshot in the same seat', async () => {
  const { emit, read } = await mount()
  const frame = await emit('assistant/live-chunk')
  expect(frame?.title).toContain('首帧')
  expect(await emit('assistant/live-chunk', first + '<style>div {')).toBe(frame)
  expect(await emit('assistant/live-chunk', first + '<p title="')).toBe(frame)
  expect(await emit('assistant/live-chunk', complete)).toBe(frame)
  expect(await emit('assistant/message', complete)).toBe(frame)
  expect(frame?.title).toContain('末帧')
  expect(read).not.toHaveBeenCalled()
  expect(await emit('turn/end', complete)).toBe(frame)
  expect(frame?.title).toBe('<p>已授权终稿</p>')
  expect(read).toHaveBeenCalledExactlyOnceWith('session', 6, { op: 'read', awaitPublication: true }, expect.any(AbortSignal))
})

it('keeps the mounted preview when a dense draft exceeds the CSS budget, then waits for authorization', async () => {
  const { emit, read } = await mount()
  const rule = '#a:checked~output{display:block}'
  const start = first + '<style>' + rule.repeat(80) + '</style><section><input type="radio" id="a" name="x">' +
    '<output>当前值</output></section>'
  const dense = start + '<div>' + '<i></i>'.repeat(1400) + '</div>'
  const closed = dense + '\n```'
  const frame = await emit('assistant/live-chunk', start)
  expect(frame?.title).toContain('当前值')
  const original = frame!.title
  for (const raw of [dense, closed]) {
    expect(await emit('assistant/live-chunk', raw)).toBe(frame)
    expect(frame?.title).toBe(original)
  }
  expect(await emit('assistant/message', closed)).toBe(frame)
  expect(read).not.toHaveBeenCalled()
  expect(await emit('turn/end', closed)).toBe(frame)
  expect(frame?.title).toBe('<p>已授权终稿</p>')
  expect(read).toHaveBeenCalledTimes(1)
})

it.each(['step/start', 'assistant/attempt', 'llm/retry', 'llm/retry-started'] as const)(
  'retires the old preview at %s before accepting the new attempt', async type => {
    const { emit } = await mount()
    const original = await emit('assistant/live-chunk')
    expect(original).toBeTruthy()
    expect(await emit(type)).toBeFalsy()
    const next = await emit('assistant/live-chunk', first.replace('首帧', '第二次'))
    expect(next).not.toBe(original)
    expect(next?.title).toContain('第二次')
  },
)

it('drops invalid, interrupted and unfinished final answers, including a block correction with no fence', async () => {
  const { emit, step, read } = await mount()
  for (const value of [first + '<input onclick="bad">', first + '字'.repeat(17000), '普通回复', first + '\n```\n多余内容']) {
    expect(await emit('assistant/live-chunk')).toBeTruthy()
    expect(await emit('assistant/live-chunk', value)).toBeFalsy()
  }
  step.status = 'interrupted'
  expect(await emit('assistant/live-chunk')).toBeFalsy()
  step.status = 'running'
  expect(await emit('assistant/live-chunk')).toBeTruthy()
  expect(await emit('assistant/message', first)).toBeFalsy()
  expect(await emit('turn/end', first)).toBeFalsy()
  expect(read).not.toHaveBeenCalled()
})

it('clears on privilege loss, offline and remote revocation, even before the answer is published', async () => {
  const { emit, scope, win } = await mount()
  expect(await emit('assistant/live-chunk')).toBeTruthy()
  expect(await emit('assistant/live-chunk', first, false)).toBeFalsy()
  expect(await emit('assistant/live-chunk')).toBeTruthy()
  await act(async () => { win.dispatchEvent(new win.Event('offline')) })
  expect(document.querySelector('iframe')).toBeFalsy()
  await act(async () => { win.dispatchEvent(new win.Event('online')) })
  expect(document.querySelector('iframe')).toBeTruthy()
  scope.mockResolvedValue({ scope: null })
  await act(async () => { win.dispatchEvent(new win.Event('focus')) })
  expect(document.querySelector('iframe')).toBeFalsy()
})

it('does not keep an executable page or a loading banner if publication is denied', async () => {
  const { emit, read, win } = await mount()
  read.mockResolvedValue({ unavailable: true })
  expect(await emit('assistant/live-chunk')).toBeTruthy()
  await emit('assistant/message', complete)
  expect(await emit('turn/end', complete)).toBeFalsy()
  expect(document.querySelector('.wm-program')).toBeFalsy()
  await act(async () => { win.dispatchEvent(new win.Event('focus')) })
  expect(read).toHaveBeenCalledTimes(1)
})

it('discards a rejected final correction even when settlement and closing arrive in the same flush', async () => {
  const { emit, step, read } = await mount()
  expect(await emit('assistant/live-chunk')).toBeTruthy()
  const invalid = first + '<input onchange="bad">\n```'
  step.status = 'settled'
  step.finalNode = { kind: 'assistant', turn: 1, step: 1, seq: 3, messageId: 'final',
    blocks: [{ kind: 'text', text: invalid }] }
  expect(await emit('turn/end', invalid)).toBeFalsy()
  expect(read).not.toHaveBeenCalled()
})

it('retains the mounted preview only for the uninterrupted first read and drops it on failure', async () => {
  const { emit, read, frame } = await settle()
  const pending = Promise.withResolvers<LiveResponse>()
  read.mockImplementationOnce(() => pending.promise)
  expect(await emit('turn/end', complete)).toBe(frame)
  expect(frame?.getAttribute('data-mode')).toBe('preview')
  const container = document.querySelector('.wm-program')
  await act(async () => { pending.reject(new Error('unreachable')) })
  expect(document.querySelector('iframe')).toBeFalsy()
  const second = Promise.withResolvers<LiveResponse>()
  read.mockImplementationOnce(() => second.promise)
  await act(async () => document.querySelector<HTMLButtonElement>('.wm-live-row button')!.click())
  expect(document.querySelector('.wm-program')).toBe(container)
  expect(document.querySelector('iframe')).toBeFalsy()
  await act(async () => second.resolve(published()))
  expect(document.querySelector('iframe')?.getAttribute('data-mode')).toBe('published')
  expect(read).toHaveBeenCalledTimes(2)
})

it.each(['network', 'permission', 'visibility', 'retry'])(
  'never mounts a completed draft during %s recovery after the authorized page was removed', async reason => {
    const { emit, read, render, win, frame } = await settle()
    expect(await emit('turn/end', complete)).toBe(frame)
    expect(frame?.getAttribute('data-mode')).toBe('published')
    if (reason === 'retry') read.mockRejectedValueOnce(new Error('check failed'))
    else read.mockResolvedValueOnce({ unavailable: true })
    await act(async () => { win.dispatchEvent(new win.Event('focus')) })
    expect(document.querySelector('iframe')).toBeFalsy()
    const next = Promise.withResolvers<LiveResponse>()
    read.mockImplementationOnce(() => next.promise)
    const creates = vi.spyOn(document, 'createElement')
    if (reason === 'retry') {
      await act(async () => document.querySelector<HTMLButtonElement>('.wm-live-row button')!.click())
    } else if (reason === 'network') {
      await act(async () => { win.dispatchEvent(new win.Event('offline')) })
      await act(async () => { win.dispatchEvent(new win.Event('online')) })
    } else if (reason === 'visibility') {
      for (const hidden of [true, false]) {
        Object.defineProperty(document, 'hidden', { configurable: true, value: hidden })
        await act(async () => { document.dispatchEvent(new win.Event('visibilitychange')) })
      }
    } else {
      await render(false)
      await render(true)
    }
    expect(read).toHaveBeenCalledTimes(3)
    expect(document.querySelector('iframe')).toBeFalsy()
    await act(async () => next.resolve({ unavailable: true }))
    expect(document.querySelector('.wm-program')).toBeFalsy()
    expect(creates.mock.calls.some(([tag]) => tag === 'iframe')).toBe(false)
  },
)

it('ignores an old successful read after losing access and waits for the new answer grant', async () => {
  const { emit, read, render, frame } = await settle()
  const stale = Promise.withResolvers<LiveResponse>()
  const fresh = Promise.withResolvers<LiveResponse>()
  read.mockImplementationOnce(() => stale.promise).mockImplementationOnce(() => fresh.promise)
  expect(await emit('turn/end', complete)).toBe(frame)
  await render(false)
  expect(read.mock.calls[0]![3].aborted).toBe(true)
  expect(await render(true)).toBeFalsy()
  await act(async () => stale.resolve(published()))
  expect(document.querySelector('iframe')).toBeFalsy()
  await act(async () => fresh.resolve(published()))
  const activated = document.querySelector('iframe')
  expect(activated).not.toBe(frame)
  expect(activated?.getAttribute('data-mode')).toBe('published')
})

it('requires an authorized read when the seat completed without ever mounting a live preview', async () => {
  const { emit, read } = await mount()
  const pending = Promise.withResolvers<LiveResponse>()
  read.mockImplementationOnce(() => pending.promise)
  expect(await emit('assistant/message', complete, false)).toBeFalsy()
  expect(await emit('turn/end', complete)).toBeFalsy()
  await act(async () => pending.resolve(published()))
  expect(document.querySelector('iframe')?.getAttribute('data-mode')).toBe('published')
  expect(read).toHaveBeenCalledTimes(1)
})

it.each([true, false])('rechecks only once on focus after the registration grace elapsed (published=%s)', async found => {
  const { read, emit, win } = await settle()
  const missing = { unavailable: true, unpublished: true }
  const second = Promise.withResolvers<LiveResponse>()
  const focus = () => act(async () => { win.dispatchEvent(new win.Event('focus')) })
  read.mockResolvedValueOnce(missing).mockImplementationOnce(() => second.promise)
  expect(await emit('turn/end', complete)).toBeFalsy()
  expect(document.querySelector('.wm-program')).toBeFalsy()
  expect(read.mock.calls[0]![2]).toEqual({ op: 'read', awaitPublication: true })
  const creates = vi.spyOn(document, 'createElement')
  await focus()
  await focus()
  expect(read.mock.calls.map(call => call[2])).toEqual([{ op: 'read', awaitPublication: true }, { op: 'read' }])
  expect(creates.mock.calls.some(([tag]) => tag === 'iframe')).toBe(false)
  await act(async () => second.resolve(found ? published() : missing))
  if (found) {
    expect(document.querySelector('iframe')?.getAttribute('data-mode')).toBe('published')
  } else {
    await focus()
    expect(document.querySelector('.wm-program')).toBeFalsy()
    expect(creates.mock.calls.some(([tag]) => tag === 'iframe')).toBe(false)
    expect(read).toHaveBeenCalledTimes(2)
  }
})

it('keeps the same frame through a slow delivery but limits later authority checks to eight seconds', async () => {
  vi.useFakeTimers()
  const { emit, read, win, frame } = await settle()
  const pending = Promise.withResolvers<LiveResponse>()
  const check = Promise.withResolvers<LiveResponse>()
  read.mockImplementationOnce(() => pending.promise).mockImplementationOnce(() => check.promise)
  expect(await emit('turn/end', complete)).toBe(frame)
  await act(async () => { await vi.advanceTimersByTimeAsync(8_800) })
  expect(read).toHaveBeenCalledTimes(1)
  expect(read.mock.calls[0]![3].aborted).toBe(false)
  expect(document.querySelector('iframe')).toBe(frame)
  expect(frame?.getAttribute('data-mode')).toBe('preview')
  await act(async () => pending.resolve(published()))
  expect(document.querySelector('iframe')).toBe(frame)
  expect(frame?.getAttribute('data-mode')).toBe('published')
  await act(async () => { win.dispatchEvent(new win.Event('focus')) })
  expect(read.mock.calls[1]![2]).toEqual({ op: 'check' })
  await act(async () => { await vi.advanceTimersByTimeAsync(7_999) })
  expect(document.querySelector('iframe')).toBe(frame)
  await act(async () => { await vi.advanceTimersByTimeAsync(1) })
  expect(read.mock.calls[1]![3].aborted).toBe(true)
  await act(async () => check.resolve({ expires: Date.now() + 60_000 }))
  expect(document.querySelector('iframe')).toBeFalsy()
  expect(document.querySelector('.wm-live-row button')?.textContent).toBe('重试')
})

it('clears a stalled handoff and ignores its late result after the complete request budget', async () => {
  vi.useFakeTimers()
  const { emit, read, frame } = await settle()
  const pending = Promise.withResolvers<LiveResponse>()
  read.mockImplementationOnce(() => pending.promise)
  expect(await emit('turn/end', complete)).toBe(frame)
  await act(async () => { await vi.advanceTimersByTimeAsync(PAGE_REGISTRATION_MS + PAGE_DELIVERY_MS + 8000) })
  expect(read).toHaveBeenCalledTimes(1)
  expect(read.mock.calls[0]![3].aborted).toBe(true)
  expect(document.querySelector('iframe')).toBeFalsy()
  await act(async () => pending.resolve(published()))
  expect(document.querySelector('iframe')).toBeFalsy()
  expect(document.querySelector('.wm-live-row button')?.textContent).toBe('重试')
})

it('retires the one-off foreground check if the delivery window has already elapsed', async () => {
  vi.useFakeTimers()
  const { emit, read, win } = await settle()
  read.mockResolvedValueOnce({ unavailable: true, unpublished: true })
  expect(await emit('turn/end', complete)).toBeFalsy()
  await act(async () => { await vi.advanceTimersByTimeAsync(PAGE_DELIVERY_MS) })
  await act(async () => { win.dispatchEvent(new win.Event('focus')) })
  expect(read).toHaveBeenCalledTimes(1)
  expect(document.querySelector('.wm-program')).toBeFalsy()
})
