import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { LarkBotConfig } from '@workmate/channel-lark'
import { describe, expect, it, vi } from 'vitest'
import type { LarkBridgeManager } from '../src/bridge-manager.js'
import { dispatchLarkApiRequest } from '../src/http-api.js'
import { appsReminder, appsScope } from '../src/apps.js'
import { inspectPersistedTurnCompletion } from '../src/turn-recovery.js'
import { TurnFinalReplyTracker } from '../src/turn-stream-collector.js'

const bot = { id: 'test', enabled: true, groupAccessMode: 'all_joined', experimental: { apps: true } } as LarkBotConfig
const id = 'test-session'

describe('Apps admission and delivery', () => {
  it('keeps the main answer prose-only and does not grant a generator to peers or ordinary chat', () => {
    for (const text of ['/apps 二分查找', '先给我设计任务页，确认后再开发']) {
      const hint = appsReminder(bot, id, 'mention', text)
      expect(hint).toContain('独立')
      expect(hint).not.toMatch(/workmate-page|<script>|<style>|workmate apps check/)
      expect(appsReminder(bot, id, 'peer-collab', text)).toBeUndefined()
      expect(appsReminder({ ...bot, enabled: false }, id, 'p2p', text)).toBeUndefined()
    }
    expect(appsReminder(bot, id, 'p2p', '普通问题')).toBeUndefined()
    expect(appsReminder(bot, id, 'mention', '/apps')).toContain('请在 /apps 后')
  })

  it('requires Owner access and rechecks the current bot and ownership on every read', async () => {
    const store = {
      getBindingBySessionId: vi.fn(() => ({ sessionId: id, botId: bot.id, chatId: 'room' })),
      getManagedSession: vi.fn(() => ({ sessionId: id, botId: bot.id, chatId: 'room' })),
      getBot: vi.fn(() => bot),
    }
    const manager = { recordApiTiming: vi.fn(), appsAnswers: { answers: () => [] }, store } as unknown as LarkBridgeManager
    const read = (kind: 'owner' | 'cli' | 'lark-viewer') => dispatchLarkApiRequest({} as Context, manager, {
      method: 'GET', path: '/sessions/test-session/apps', principalKind: kind, isCliAuthenticated: kind === 'cli',
    })
    expect((await read('cli')).status).toBe(403)
    expect((await read('lark-viewer')).status).toBe(403)
    expect(store.getBot).not.toHaveBeenCalled()
    expect((await read('owner')).payload).toEqual({ ok: true, answers: [], scope: appsScope(bot, id, { botId: bot.id, chatId: 'room', chatType: 'group' }) })
    store.getBot.mockReturnValueOnce({ ...bot, enabled: false })
    expect((await read('owner')).payload).toEqual({ ok: true, answers: [], scope: null })
    store.getManagedSession.mockReturnValueOnce({ sessionId: id, botId: 'other', chatId: 'room' })
    expect((await read('owner')).payload).toEqual({ ok: true, answers: [], scope: null })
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
    expect(tracker.answerRef()).toEqual({ seq: 42, redacted: true, usedTools: true })
    emit(['重试结论', '```workmate-li', 've-jsx\n私有内容'])
    await tracker.flush()
    expect(send.mock.calls).toEqual([['工具进度'], ['公开结论']])
    expect(tracker.result()).toBe('重试结论')
    expect(tracker.answerRef()).toEqual({ seq: 42, redacted: true, usedTools: true })
  })

  it.each([
    { parts: ['```workmate-pa', 'ge v=2\nprivate'], protected: true },
    { parts: ['```workmate-page\n<button>private</button>\n```'], protected: true },
    { parts: ['```workmate-live-j', 'sx v=2\nprivate'], protected: true },
    { parts: ['```workmate-live', '-jsx\nprivate'], protected: true },
    { parts: ['```workmate-live-jsx\nprivate'], protected: true },
    { parts: ['```workmate-live\nprivate\n```'], protected: true },
    { parts: ['````md', '```workmate-live-j', 'sx v=2', '```', '````'], protected: false },
  ])('tracks the apps boundary during completed recovery for $parts', async ({ parts, protected: protectedReply }) => {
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
    expect(!!recovered.appsDetected).toBe(protectedReply)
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
