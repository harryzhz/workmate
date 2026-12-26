import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { LarkBotConfig } from '@workmate/channel-lark'
import { describe, expect, it, vi } from 'vitest'
import type { LarkBridgeManager } from '../src/bridge-manager.js'
import { dispatchLarkApiRequest } from '../src/http-api.js'
import { liveReminder, liveScope } from '../src/live.js'
import { TurnFinalReplyTracker } from '../src/turn-stream-collector.js'

const bot = { id: 'test', enabled: true, groupAccessMode: 'all_joined', experimental: { live: true } } as LarkBotConfig
const id = 'test-session'

describe('Live admission and delivery', () => {
  it('only offers the data contract on enabled direct turns and scopes it to the bound session', () => {
    const hint = liveReminder(bot, id, 'mention')
    expect(hint).toContain(liveScope(bot, id))
    expect(hint).not.toContain(id)
    expect(liveReminder(bot, id, 'peer-collab')).toEqual(hint)
    expect(liveScope(bot, id)).not.toBe(liveScope(bot, 'other'))
    expect(liveReminder(bot, id, 'peer-ask')).toBeUndefined()
    expect(liveReminder({ ...bot, enabled: false }, id, 'p2p')).toBeUndefined()
    expect(liveReminder({ ...bot, experimental: { ...bot.experimental, live: false } }, id, 'active-thread')).toBeUndefined()
  })

  it('requires Owner access and rechecks the current bot and ownership on every read', async () => {
    const store = {
      getBindingBySessionId: vi.fn(() => ({ sessionId: id, botId: bot.id, chatId: 'room' })),
      getManagedSession: vi.fn(() => ({ sessionId: id, botId: bot.id, chatId: 'room' })),
      getBot: vi.fn(() => bot),
    }
    const manager = { recordApiTiming: vi.fn(), store } as unknown as LarkBridgeManager
    const read = (kind: 'owner' | 'cli' | 'lark-viewer') => dispatchLarkApiRequest({} as Context, manager, {
      method: 'GET', path: '/sessions/test-session/live', principalKind: kind, isCliAuthenticated: kind === 'cli',
    })
    expect((await read('cli')).status).toBe(403)
    expect((await read('lark-viewer')).status).toBe(403)
    expect(store.getBot).not.toHaveBeenCalled()
    expect((await read('owner')).payload).toEqual({ ok: true, scope: liveScope(bot, id, { botId: bot.id, chatId: 'room', chatType: 'group' }) })
    store.getBot.mockReturnValueOnce({ ...bot, enabled: false })
    expect((await read('owner')).payload).toEqual({ ok: true, scope: null })
    store.getManagedSession.mockReturnValueOnce({ sessionId: id, botId: 'other', chatId: 'room' })
    expect((await read('owner')).payload).toEqual({ ok: true, scope: null })
  })

  it('retains the conclusion when indented example lines arrive in separate blocks', async () => {
    const send = vi.fn()
    const tracker = new TurnFinalReplyTracker({ onIntermediate: send, onStandaloneReply: send })
    const parts = ['示例', '    ```workmate-live', '    占位', '保留结论', '```workmate-history', 'private']
    tracker.onEvent({ type: 'assistant/message', data: { turn: 1, message: {
      content: parts.map(text => ({ type: 'text', text })),
    } } } as unknown as SessionEvent)
    await tracker.flush()
    expect(tracker.result()).toBe(parts.slice(0, 4).join('\n'))
    expect(send).not.toHaveBeenCalled()
  })

  it('joins split private blocks before intermediate dispatch, including recovery replay', async () => {
    const send = vi.fn()
    const tracker = new TurnFinalReplyTracker({ onIntermediate: send, onStandaloneReply: send })
    tracker.onEvent({ type: 'assistant/message', data: { turn: 1, message: {
      content: ['一条摘要', '```workmate-live', '{"v":1}', '```'].map(text => ({ type: 'text', text })),
    } } } as unknown as SessionEvent)
    await tracker.flush()
    expect(tracker.result()).toBe('一条摘要')
    expect(send).not.toHaveBeenCalled()
  })
})
