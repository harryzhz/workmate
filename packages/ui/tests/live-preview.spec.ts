import { createWindow } from '@mixmark-io/domino'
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
let dispose: (() => void) | undefined
afterEach(async () => {
  if (dispose) await act(dispose)
  dispose = undefined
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
  const read = vi.spyOn(bridgeApi, 'liveAnswer').mockResolvedValue({
    page: { format: 'html-sandbox-v1', html: '<p>已授权终稿</p>', expires: Date.now() + 60_000 },
  })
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
    const useAccess = (name: string) => name === 'session/prompt' && allowed
    await act(async () => root.render([
      node && createElement(seat.component, { key: node.key, ...seat.props, node, useAccess }),
      turn.status === 'closed' && createElement(tail.component, { key: 'tail', ...tail.props, turn, seq: step.finalNode.seq, useAccess }),
    ]))
    expect(document.querySelectorAll('iframe').length).toBeLessThanOrEqual(1)
    return document.querySelector('iframe')
  }
  return { emit, read, scope, step, win }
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
  const { emit, read } = await mount()
  read.mockResolvedValue({ unavailable: true })
  expect(await emit('assistant/live-chunk')).toBeTruthy()
  await emit('assistant/message', complete)
  expect(await emit('turn/end', complete)).toBeFalsy()
  expect(document.querySelector('.wm-program')).toBeFalsy()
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
