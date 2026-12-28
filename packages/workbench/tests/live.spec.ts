import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { LarkBotConfig } from '@workmate/channel-lark'
import { describe, expect, it, vi } from 'vitest'
import type { LarkBridgeManager } from '../src/bridge-manager.js'
import { dispatchLarkApiRequest } from '../src/http-api.js'
import { liveReminder, liveScope } from '../src/live.js'
import { inspectPersistedTurnCompletion } from '../src/turn-recovery.js'
import { TurnFinalReplyTracker } from '../src/turn-stream-collector.js'

const bot = { id: 'test', enabled: true, groupAccessMode: 'all_joined', experimental: { live: true } } as LarkBotConfig
const id = 'test-session'

describe('Live admission and delivery', () => {
  it('offers only the sandbox contract on admitted turns without exposing legacy scope', () => {
    const hint = liveReminder(bot, id, 'mention')
    expect(hint?.match(/```workmate-page/g)).toHaveLength(1)
    expect(hint).toMatch(/<style>.*主体.*顶层.*<script>/)
    expect(hint).toMatch(/省略 xmlns 和注释.*模块、动态加载/)
    for (const token of ['完整解答问题', '--wm-accent', 'wm:themechange', '320px', '48 KiB', '禁止外链',
      'workmate page check', '直接操作', '示例数据', '不要传入私有内容']) {
      expect(hint).toContain(token)
    }
    expect(hint).not.toMatch(/workmate-live|workmate-history|JSX/)
    expect(hint).not.toContain(liveScope(bot, id))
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

  it('removes split versioned headers before final, tool and retry delivery', async () => {
    const send = vi.fn()
    const tracker = new TurnFinalReplyTracker({ onIntermediate: send, onStandaloneReply: send })
    const emit = (parts: string[], tool = false) => tracker.onEvent({
      type: 'assistant/message', seq: 42, data: { turn: 1, message: { content: [
        ...parts.map(text => ({ type: 'text', text })), ...(tool ? [{ type: 'tool-call' }] : []),
      ] } },
    } as unknown as SessionEvent)
    emit(['工具进度\r', '\n```workmate-live-j', 'sx v=2\n私有内容\n```'], true)
    emit(['公开结论', ...'```workmate-live-jsx', '私有内容', '```'])
    await tracker.flush()
    expect(send.mock.calls).toEqual([['工具进度']])
    expect(tracker.result()).toBe('公开结论')
    expect(tracker.liveProposal()).toEqual({ seq: 42, issue: 'format' })
    emit(['重试结论', '```workmate-li', 've-jsx\n私有内容'])
    await tracker.flush()
    expect(send.mock.calls).toEqual([['工具进度'], ['公开结论']])
    expect(tracker.result()).toBe('重试结论')
    expect(tracker.liveProposal()).toEqual({ seq: 42, issue: 'format' })
  })

  it.each([
    { parts: ['```workmate-pa', 'ge v=2\nprivate'], protected: true },
    { parts: ['```workmate-page\n<button>private</button>\n```'], protected: true },
    { parts: ['```workmate-live-j', 'sx v=2\nprivate'], protected: true },
    { parts: ['```workmate-live', '-jsx\nprivate'], protected: true },
    { parts: ['```workmate-live-jsx\nprivate'], protected: true },
    { parts: ['```workmate-live\nprivate\n```'], protected: true },
    { parts: ['````md', '```workmate-live-j', 'sx v=2', '```', '````'], protected: false },
  ])('tracks the page boundary during completed recovery for $parts', async ({ parts, protected: protectedReply }) => {
    const events = [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'assistant/message', data: { turn: 1, message: {
        content: ['公开正文', ...parts].map(text => ({ type: 'text', text })),
      } } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    const ctx = { sessions: { get: () => ({ snapshotEvents: () => events }) } } as unknown as Context
    const recovered = await inspectPersistedTurnCompletion(ctx, 'session', 'message', { targetTurn: 1 })
    if (recovered.state !== 'completed') throw Error('missing completion')
    expect(!!recovered.pageDetected).toBe(protectedReply)
    expect(JSON.stringify(recovered)).not.toContain('private')
    if (protectedReply) expect(recovered.replyText).toBe('公开正文')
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
