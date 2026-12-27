import { createHash } from 'node:crypto'
import { createWindow } from '@mixmark-io/domino'
import { act, createElement, type ComponentType } from 'react'
import { expect, it, vi } from 'vitest'
import { bridgeApi } from '../src/api.js'
import { installLiveAnswers } from '../src/host-compat/live-answer.js'

it.each([
  ['plain', '', ''],
  ['ampersand', '&west', '&amp;west'],
  ['XML characters', `&"'<>`, '&amp;&quot;&apos;&lt;&gt;'],
  ['literal entities', '&amp;&quot;&apos;&lt;&gt;', '&amp;amp;&amp;quot;&amp;apos;&amp;lt;&amp;gt;'],
])('shows a released v1 plan only in its authorized group or private chat (%s)', async (_, raw, encoded) => {
  const win = createWindow('<html><body><main></main></body></html>')
  vi.stubGlobal('window', win)
  vi.stubGlobal('document', win.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('MutationObserver', class { observe() {} disconnect() {} })
  Object.defineProperty(win, 'innerHeight', { value: 800 })
  Object.defineProperty(win.HTMLElement.prototype, 'getBoundingClientRect', { configurable: true, value: () => ({ top: 0, bottom: 90 }) })
  const create = document.createElement.bind(document)
  vi.spyOn(document, 'createElement').mockImplementation(tag => {
    const node = create(tag)
    if (tag === 'canvas') Object.defineProperty(node, 'getContext', { value: () => null })
    return node
  })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.querySelector('main')!)
  const label = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16)
  const sessionId = 'session' + raw
  const botId = 'bot' + raw
  const appId = 'app' + raw
  const chatId = 'room' + raw
  const prior = label(botId, sessionId)
  const current = label(botId, sessionId, chatId)
  const grant = { scope: current, legacy: { scope: prior, botId, appId, chatType: 'group' as const, chatId } }
  const api = vi.spyOn(bridgeApi, 'liveScope').mockResolvedValue(grant)
  const read = vi.spyOn(bridgeApi, 'liveAnswer').mockResolvedValue({ unavailable: true })
  const insertQuote = vi.fn()
  const events = vi.fn()
  let Tail!: ComponentType<any>
  let face: object
  installLiveAnswers({ inject: (_, install) => install({ uiConversation: { events: { register: events } } }), slots: {
    inject: (_, register) => { register() },
    register: (slot, component) => {
      if (slot.name !== 'conversation.chat.turnTail') return
      Tail = component
      face = (slot.inject as (id: string) => object)(sessionId)
    },
  } }, false)
  const context = `<lark_context bot_id="bot${encoded}" app_id="app${encoded}" session_id="session${encoded}" chat_type="group" chat_id="room${encoded}" />`
  const prompt = '<system_reminder>\n<workmate_live>\n{"scope":"' + prior + '"}\n</workmate_live>\n' +
    context + '\n</system_reminder>\n\n<user_message>\n预计何时完成？\n</user_message>'
  async function render(scope = prior, input = prompt, allowed = true, options: {
    node?: object; status?: string; reason?: string; jsx?: boolean
  } = {}) {
    const plan = { v: 1, scope, at: '14:24', backlog: 1800, perGroup: 50, inflow: 30, minutes: 15, groups: 2, cap: null }
    const text = options.jsx
      ? ['可按时完成。', '```workmate-live-jsx', 'function view() {return <button>旧程序</button>}', '```'].join('\n')
      : ['可按时完成。', '```workmate-live', JSON.stringify(plan), '```'].join('\n')
    const node = { kind: 'assistant', turn: 1, step: 1, seq: 8, messageId: 'answer', blocks: [{ kind: 'text', text }], ...options.node }
    const closing = { turn: 1, step: 1, status: 'settled', finalNode: node }
    const turn = { turn: 1, status: options.status ?? 'closed', end: { data: { reason: { kind: options.reason ?? 'completed' } } }, data: { get: () => ({ closing }) } }
    const chat = { locations: { getTurn: () => input ? ['q'] : [] }, nodes: new Map([['q', { kind: 'user', location: { turn },
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: input }] } }]]) }
    await act(async () => root.render(createElement(Tail, { ...face, turn, seq: 8, inputActions: { insertQuote },
      useAccess: (permission: string) => allowed && permission === 'session/prompt',
      useChat: (select: (value: object) => string) => select(chat) })))
    expect(document.querySelectorAll('input, textarea, form, select, [contenteditable], iframe')).toHaveLength(0)
    if (!options.jsx) expect(document.querySelectorAll('button')).toHaveLength(0)
    expect(document.body.textContent).not.toMatch(/交接单|引用到输入框|试算|旧程序/)
    expect(insertQuote).not.toHaveBeenCalled()
    return document.body.textContent
  }
  const refresh = () => act(async () => { win.dispatchEvent(new win.Event('focus')) })
  try {
    expect(events).toHaveBeenCalledTimes(1)
    const preview = events.mock.calls[0]![0]
    const step = { step: 1, turn: 1, status: 'running', blocks: [{ kind: 'text', text: '```workmate-live\n{}' }] }
    const turn = { turn: 1, status: 'open', steps: [{ step: 1, data: new Map([['assistant-step', step]]) }] }
    expect(preview.buildViewNode({ current: new Map(), start: { location: { turn } }, state: { attempt: 1 },
      matches: [{ event: { type: 'assistant/live-chunk', data: { turn: 1, step: 1 } } }] })).toBeNull()
    for (const scope of [prior, current]) {
      const visible = await render(scope)
      expect(visible).toContain('历史推演')
      expect(visible).toContain('2 组')
      expect(visible).toContain('14:24:26')
      expect(document.querySelector('canvas[role=img]')).toBeTruthy()
    }
    expect(read).not.toHaveBeenCalled()
    for (const node of [{ kind: 'user' }, { messageId: undefined }, { interrupted: true },
      { step: 2 }, { turn: 2 }, { seq: 7 }]) {
      expect(await render(prior, prompt, true, { node })).not.toContain('历史推演')
    }
    expect(await render(prior, prompt, true, { status: 'open' })).not.toContain('历史推演')
    expect(await render(prior, prompt, true, { reason: 'aborted' })).not.toContain('历史推演')
    expect(await render(prior, prompt, true, { jsx: true })).not.toContain('历史推演')
    expect(read.mock.calls.map(call => call[1])).toEqual([8])
    read.mockResolvedValue({ snapshot: { tree: '已存快照', summary: '' }, expires: Date.now() + 60_000 })
    expect(await render()).toContain('历史推演')
    expect(await render(prior, prompt, true, { jsx: true })).toContain('已存快照')
    expect(await render()).toContain('历史推演')
    api.mockResolvedValue({ scope: null })
    await refresh()
    expect(document.body.textContent).not.toContain('历史推演')
    api.mockResolvedValue(grant)
    await refresh()
    expect(document.body.textContent).toContain('历史推演')
    expect(await render(prior, prompt, false)).not.toContain('历史推演')
    expect(await render(label('other', sessionId))).not.toContain('历史推演')
    expect(await render(label(botId, 'another'))).not.toContain('历史推演')
    for (const field of ['bot_id', 'app_id', 'session_id', 'chat_id', 'chat_type']) {
      expect(await render(prior, prompt.replace(field + '="', field + '="wrong-'))).not.toContain('历史推演')
    }
    if (raw) {
      expect(await render(prior, prompt.replace(encoded, raw))).not.toContain('历史推演')
      expect(await render(prior, prompt.replace('&amp;', '&amp;amp;'))).not.toContain('历史推演')
    }
    expect(await render(prior, prompt.replace('bot_id=', 'bot_id="other" bot_id='))).not.toContain('历史推演')
    expect(await render(prior, '问题内引用 ' + context)).not.toContain('历史推演')
    expect(await render(current)).toContain('历史推演')
    api.mockResolvedValue({ scope: label(botId, sessionId, 'next'), legacy: { ...grant.legacy, chatId: 'next' } })
    await refresh()
    expect(document.body.textContent).not.toContain('历史推演')
    expect(await render()).not.toContain('历史推演')
    // A rebound private chat has the exact same label as the original v1 group.
    const privatePrompt = prompt.replace('chat_type="group"', 'chat_type="p2p"').replace('chat_id="room', 'chat_id="private')
    const privateGrant = { scope: prior, legacy: { ...grant.legacy, chatType: 'p2p' as const, chatId: 'private' + raw } }
    api.mockResolvedValue(privateGrant)
    await refresh()
    expect(document.body.textContent).not.toContain('历史推演')
    expect(await render(prior, '')).not.toContain('历史推演')
    expect(await render(prior, privatePrompt)).toContain('历史推演')
    expect(await render(prior, privatePrompt, false)).not.toContain('历史推演')
    if (raw) expect(await render(prior, privatePrompt.replace(encoded, raw))).not.toContain('历史推演')
    expect(await render(current, privatePrompt)).not.toContain('历史推演')
    for (const input of [
      '普通问题', '引用 ' + privatePrompt, privatePrompt + 'x'.repeat(65536),
      privatePrompt.replace('chat_id="private', 'chat_id="other'),
      privatePrompt.replace('chat_type="p2p"', 'chat_type="group"'),
      privatePrompt.replace('chat_id=', 'chat_id="other" chat_id='),
      privatePrompt.replace('chat_id=', 'chat_id="other"\tchat_id='),
      privatePrompt.replace(' />', ' chat_id ="other" />'),
      privatePrompt.replace('app_id=', 'missing='), privatePrompt.replace('app_id="app', 'app_id="other'),
      privatePrompt.replace('bot_id="bot', 'bot_id="other'), privatePrompt.replace('session_id="session', 'session_id="other'),
    ]) expect(await render(prior, input)).not.toContain('历史推演')
    expect(await render(prior, privatePrompt)).toContain('历史推演')
    api.mockResolvedValue({ scope: null })
    await refresh()
    expect(document.body.textContent).not.toContain('历史推演')
    api.mockResolvedValue(privateGrant)
    await refresh()
    expect(document.body.textContent).toContain('历史推演')
    api.mockResolvedValue({ ...privateGrant, scope: label(botId, 'another') })
    await refresh()
    expect(document.body.textContent).not.toContain('历史推演')
    api.mockResolvedValue({ scope: prior })
    await refresh()
    expect(document.body.textContent).not.toContain('历史推演')
    api.mockResolvedValue(grant)
    await refresh()
    expect(document.body.textContent).not.toContain('历史推演')
    expect(await render(prior, '')).not.toContain('历史推演')
    expect(await render()).toContain('历史推演')
  } finally {
    await act(async () => root.unmount())
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})
