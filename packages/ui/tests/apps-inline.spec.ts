import { createWindow } from '@mixmark-io/domino'
import { act, createElement, type ComponentType } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { APPS_FORMAT, type AppsResponse } from '@workmate/apps'
import { bridgeApi } from '../src/api.js'
import { appsQuestion, installAppsAnswers } from '../src/host-compat/apps-answer.js'

// The real sandbox and its private channel are exercised in sandbox-apps.
vi.mock('../src/apps/SandboxApps.js', () => ({
  SandboxApps: ({ frame, html }: { frame?: { markup: string }; html?: string }) =>
    createElement('iframe', { title: html ?? frame?.markup, 'data-mode': frame ? 'draft' : 'ready' }),
}))

const draft = (generation = 'first', ms = 60_000): AppsResponse => ({
  pending: true, generation, expires: Date.now() + ms,
  draft: { kind: 'streaming', markup: '<div>草稿</div>', styles: '', hasScriptPending: true },
})
const published = (generation = 'first'): AppsResponse => ({
  generation, apps: { html: '<p>终稿</p>', format: APPS_FORMAT, expires: Date.now() + 60_000 },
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
  const events = vi.fn()
  const hidden: string[] = []
  let Tail!: ComponentType<any>
  let props!: object
  installAppsAnswers({
    inject: (_, install) => install({ uiConversation: { events: { register: events } } }),
    slots: {
      inject: (_, install) => install(),
      register(slot, component) {
        if (slot.name === 'conversation.chat.markdown.fence') hidden.push(String(slot.key))
        if (slot.name === 'conversation.chat.turnTail') {
          Tail = component
          props = (slot.inject as (id: string) => object)('session')
        }
      },
    },
  }, readOnly)
  return { Tail, props, hidden, events }
}

async function mount(first = draft()) {
  vi.useFakeTimers()
  const win = createWindow('<html><body><main></main></body></html>')
  vi.stubGlobal('document', win.document)
  vi.stubGlobal('window', win)
  vi.stubGlobal('navigator', { userAgent: 'test', onLine: true })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(win, 'innerHeight', { value: 800 })
  Object.defineProperty(win.HTMLElement.prototype, 'getBoundingClientRect', {
    configurable: true, value: () => ({ top: 0, bottom: 90 }),
  })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.querySelector('main')!)
  dispose = () => root.unmount()
  const { Tail, props } = slots()
  const scope = vi.spyOn(bridgeApi, 'appsScope').mockResolvedValue({ scope: 'owner', answers: [42] })
  const read = vi.spyOn(bridgeApi, 'appsAnswer').mockResolvedValue(first)
  function answer(seq = 42, allowed = true, patch = {}) {
    const node = { kind: 'assistant', turn: 2, step: 1, seq, messageId: 'final',
      get blocks() { throw Error('must never inspect the message body') }, ...patch }
    const closing = { turn: 2, step: 1, status: 'settled', finalNode: node }
    const turn = { turn: 2, status: 'closed', end: { data: { reason: { kind: 'completed' } } },
      data: new Map([['turn-tail', { closing }]]) }
    return createElement(Tail, { ...props, key: seq, turn, seq,
      useAccess: (key: string) => allowed && key === 'session/prompt' })
  }
  return {
    read, scope, answer, win,
    render: (...nodes: ReturnType<typeof answer>[]) => act(async () => root.render(nodes)),
    frame: () => document.querySelector('iframe'),
    tick: (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) }),
  }
}

it('hides historical source for guests and never subscribes to assistant content', () => {
  const { Tail, hidden, events } = slots(true)
  expect(Tail).toBeUndefined()
  expect(hidden).toContain('workmate-page')
  expect(events).not.toHaveBeenCalled()
  expect(slots().events).not.toHaveBeenCalled()
  const body = '示例 <workmate_apps> 原样保留'
  const raw = '<system_reminder>\n<workmate_apps>hint</workmate_apps>\n<lark_context />\n</system_reminder>\n\n<user_message>\n' + body + '\n</user_message>'
  expect(appsQuestion(raw, 0)?.data.display).toBe(body)
  const plain = raw.replace('<workmate_apps>hint</workmate_apps>\n', '')
  expect(appsQuestion(plain, 0)?.data.display).toBe(body)
  expect(appsQuestion(plain.replace('<lark_context />', 'plain text'), 0)).toBeUndefined()
  expect(appsQuestion(body, 0)).toBeUndefined()
  expect(appsQuestion(raw, 1)).toBeUndefined()
})

it('only reads completed, indexed answers with prompt access and never inspects their text', async () => {
  const { render, scope, read, answer } = await mount()
  await render(answer(42, false), answer(43, true, { interrupted: true }), answer(44, true, { seq: 42 }))
  expect(scope).not.toHaveBeenCalled()
  await render(answer(34), answer(42), answer(43))
  expect(scope).toHaveBeenCalledTimes(1)
  expect(read).toHaveBeenCalledExactlyOnceWith('session', 42, { op: 'read' }, expect.any(AbortSignal))
  expect(document.querySelectorAll('iframe')).toHaveLength(1)
  await render(answer(42, false))
  expect(document.querySelector('iframe')).toBeFalsy()
  expect(vi.getTimerCount()).toBe(0)
})

it('shows pending before draft and only preserves a continuously mounted authorized generation', async () => {
  const { render, answer, read, tick, frame } = await mount({ pending: true, generation: 'first' })
  await render(answer())
  expect(document.body.textContent).toContain('正在生成 Apps')
  expect(frame()).toBeFalsy()
  read.mockResolvedValueOnce(draft())
  await tick(1000)
  const first = frame()
  expect(first?.title).toContain('草稿')
  expect(document.querySelector('button')).toBeFalsy()
  read.mockResolvedValueOnce(draft('repaired'))
  await tick(1000)
  const second = frame()
  expect(second).not.toBe(first)
  read.mockResolvedValueOnce(published('repaired'))
  await tick(1000)
  expect(frame()).toBe(second)
  expect(second?.title).toContain('终稿')
  expect(document.body.textContent).toContain('重置')
  read.mockResolvedValueOnce({ unavailable: true })
  await tick(4000)
  expect(read).toHaveBeenLastCalledWith('session', 42, { op: 'check' }, expect.any(AbortSignal))
  expect(frame()).toBeFalsy()
})

it('removes an expired draft before a delayed final read and starts fresh even in the same generation', async () => {
  const { render, answer, read, tick, frame } = await mount(draft('first', 1300))
  await render(answer())
  const first = frame()
  expect(first).toBeTruthy()
  const late = Promise.withResolvers<AppsResponse>()
  read.mockReturnValueOnce(late.promise)
  await tick(1400)
  expect(frame()).toBeFalsy()
  await act(async () => late.resolve(published()))
  expect(frame()).not.toBe(first)
  expect(frame()?.title).toContain('终稿')
})

it.each(['permission', 'offline', 'visibility', 'revoked'])('discards late responses on %s loss', async reason => {
  const { render, answer, read, tick, frame, win, scope } = await mount()
  await render(answer())
  const late = Promise.withResolvers<AppsResponse>()
  read.mockReturnValueOnce(late.promise)
  await tick(1000)
  expect(frame()).toBeTruthy()
  if (reason === 'permission') await render(answer(42, false))
  if (reason === 'offline') await act(async () => { win.dispatchEvent(new win.Event('offline')) })
  if (reason === 'visibility') await act(async () => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true })
    document.dispatchEvent(new win.Event('visibilitychange'))
  })
  if (reason === 'revoked') {
    scope.mockResolvedValueOnce({ scope: 'owner', answers: [] })
    await tick(3000)
  }
  expect(frame()).toBeFalsy()
  expect(read.mock.calls.at(-1)![3].aborted).toBe(true)
  await act(async () => late.resolve(published()))
  expect(frame()).toBeFalsy()
})

it.each([
  { ...draft(), generation: '' },
  { ...draft(), expires: undefined },
  { ...draft(), ...published() },
  { ...draft(), draft: { ...draft().draft!, markup: '<script>bad()</script>' } },
  { ...published(), draft: draft().draft },
  { ...published(), error: 'private details' },
])('rejects a mixed, malformed or untrusted response %#', async result => {
  const { render, frame, answer } = await mount(result)
  await render(answer())
  expect(frame()).toBeFalsy()
  expect(document.body.textContent).not.toContain('private details')
})
