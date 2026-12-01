import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import type { LarkBridgeManager } from '../src/bridge-manager.js'
import { dispatchLarkApiRequest } from '../src/http-api.js'
import {
  clampPreviewMaxEvents,
  projectSessionEventsToPreview,
  readSessionPreview,
} from '../src/session-preview.js'

function makeSampleEvents(): SessionEvent[] {
  return [
    {
      type: 'session/title',
      seq: 0,
      time: 1000,
      data: { title: 'Dreaming · 阶段二 深度睡眠 (2026-12-01)' },
    },
    { type: 'turn/start', seq: 1, time: 1100, data: { turn: 1 } },
    {
      type: 'user/message',
      seq: 2,
      time: 1100,
      surfaceOp: 'append',
      data: {
        id: 'u1',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: '请执行阶段二深度记忆验真与合并。' }],
      },
    },
    {
      type: 'assistant/message',
      seq: 3,
      time: 2000,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        usage: { inputTokens: 800, outputTokens: 150, cacheReadTokens: 200 },
        stream: [],
        message: {
          id: 'a1',
          role: 'assistant',
          source: { kind: 'model', provider: 'demo-cli', model: 'demo-model-pro' },
          content: [
            { type: 'reasoning', text: '先读取 MEMORY.md 与体检报告。' },
            {
              type: 'tool-call',
              id: 'call-1',
              name: 'read_file',
              arguments: '{"path":"/Users/demo/MEMORY.md"}',
            },
          ],
        },
      },
    },
    {
      type: 'tool/call',
      seq: 4,
      time: 2010,
      data: {
        turn: 1,
        step: 1,
        callId: 'call-1',
        name: 'read_file',
        arguments: '{"path":"/Users/demo/MEMORY.md"}',
      },
    },
    {
      type: 'tool/result',
      seq: 5,
      time: 2200,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        message: {
          id: 'tr1',
          role: 'tool',
          toolCallId: 'call-1',
          source: { kind: 'tool', callId: 'call-1' },
          content: [{ type: 'text', text: '# MEMORY\n- mem-01: 发布规范' }],
          isError: false,
        },
      },
    },
    {
      type: 'tool/call',
      seq: 6,
      time: 2400,
      data: {
        turn: 1,
        step: 2,
        callId: 'call-2',
        name: 'run_command',
        arguments: '{"cmd":"workmate memory verify mem-01"}',
      },
    },
    {
      type: 'tool/result',
      seq: 7,
      time: 2500,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 2,
        error: { name: 'CommandError', code: 'EXIT_1', reason: 'not found' },
        message: {
          id: 'tr2',
          role: 'tool',
          toolCallId: 'call-2',
          source: { kind: 'tool', callId: 'call-2' },
          content: [{ type: 'text', text: 'exit code 1' }],
          isError: true,
        },
      },
    },
    {
      type: 'assistant/message',
      seq: 8,
      time: 4100,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 3,
        usage: { inputTokens: 1000, outputTokens: 250, totalTokens: 1250 },
        stream: [],
        message: {
          id: 'a2',
          role: 'assistant',
          source: { kind: 'model', provider: 'demo-cli', model: 'demo-model-pro' },
          content: [{ type: 'text', text: '## 阶段二结论\n- 已核验 1 条记忆\n- 无失效路径' }],
        },
      },
    },
    { type: 'turn/end', seq: 9, time: 4200, data: { turn: 1, reason: { kind: 'completed' } } },
  ] as unknown as SessionEvent[]
}

describe('session preview projection and HTTP routes', () => {
  it('deduplicates tool calls, pairs tool results, preserves reasoning & final markdown, and aggregates stats', () => {
    const preview = projectSessionEventsToPreview(makeSampleEvents(), {
      sessionId: 'sess-dream-s2',
      live: false,
      createdAtMs: 1000,
      cwd: '/Users/demo/repo',
      agentPreset: 'codex',
    })

    expect(preview.found).toBe(true)
    expect(preview.live).toBe(false)
    expect(preview.title).toBe('Dreaming · 阶段二 深度睡眠 (2026-12-01)')
    expect(preview.model).toBe('demo-model-pro')
    expect(preview.agentPreset).toBe('codex')
    expect(preview.stats).toEqual({
      turns: 1,
      toolCalls: 2,
      toolErrors: 1,
      totalTokens: 800 + 150 + 200 + 1250,
      durationMs: 3200,
    })

    expect(preview.items.map((it) => it.kind)).toEqual([
      'user',
      'assistant',
      'tool',
      'tool',
      'assistant',
    ])
    expect(preview.items[1]?.reasoning).toBe('先读取 MEMORY.md 与体检报告。')
    expect(preview.items[2]?.tool).toMatchObject({
      callId: 'call-1',
      name: 'read_file',
      result: '# MEMORY\n- mem-01: 发布规范',
    })
    expect(preview.items[3]?.tool).toMatchObject({
      callId: 'call-2',
      name: 'run_command',
      isError: true,
      errorMessage: 'not found',
      result: 'exit code 1',
    })
    expect(preview.items[4]?.text).toContain('## 阶段二结论')
  })

  it('extracts plain-string or wrapped user/message payloads and preserves up to 24k chars', () => {
    const longInput = '甲'.repeat(18_000)
    const events = [
      {
        type: 'user/message',
        seq: 1,
        time: 1000,
        data: { content: longInput, source: { kind: 'user' } },
      },
      {
        type: 'user/message',
        seq: 2,
        time: 2000,
        data: {
          message: {
            content: [{ type: 'text', text: '注入上下文提示' }],
            source: { kind: 'system-inject' },
          },
        },
      },
    ] as unknown as SessionEvent[]

    const preview = projectSessionEventsToPreview(events, { sessionId: 'sess-user-variants', live: false })
    expect(preview.items).toHaveLength(2)
    expect(preview.items[0]?.text).toBe(longInput)
    expect(preview.items[0]?.synthetic).toBeUndefined()
    expect(preview.items[1]?.text).toBe('注入上下文提示')
    expect(preview.items[1]?.synthetic).toBe(true)
  })

  it('reads live snapshots first and falls back to paginated cold persistence with bounded truncation', async () => {
    const events = makeSampleEvents()
    const liveCtx = {
      sessions: {
        get: vi.fn(() => ({
          header: { createdAt: 1000, cwd: '/Users/demo/live', agentPreset: 'agy' },
          snapshotEvents: () => events,
        })),
      },
    } as unknown as Context

    const liveRes = await readSessionPreview(liveCtx, 'sess-live-1')
    expect(liveRes.found).toBe(true)
    expect(liveRes.live).toBe(true)
    expect(liveRes.cwd).toBe('/Users/demo/live')
    expect(liveRes.items).toHaveLength(5)

    // Cold persistence with paging and handle close
    const closeSpy = vi.fn(async () => {})
    const persistedEvents = Array.from({ length: 120 }, (_, idx) => ({
      type: 'user/message',
      seq: idx,
      time: 1000 + idx * 10,
      surfaceOp: 'append',
      data: {
        id: `u-${idx}`,
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: `msg-${idx}` }],
      },
    })) as unknown as SessionEvent[]

    const coldCtx = {
      get: vi.fn((key: string) => {
        if (key !== 'sessionPersistence') return undefined
        return {
          open: vi.fn(async () => ({
            header: { createdAt: 1000, cwd: '/Users/demo/cold', agentPreset: 'codex' },
            read: vi.fn(async (offset: number, limit: number) => ({
              events: persistedEvents.slice(offset, offset + limit),
            })),
            close: closeSpy,
          })),
        }
      }),
    } as unknown as Context

    const coldRes = await readSessionPreview(coldCtx, 'sess-cold-1', { maxEvents: 100 })
    expect(coldRes.found).toBe(true)
    expect(coldRes.live).toBe(false)
    expect(coldRes.truncated).toBe(true)
    expect(coldRes.totalEvents).toBe(100)
    expect(closeSpy).toHaveBeenCalledTimes(1)

    // Missing session returns found: false cleanly
    const missingCtx = {
      get: vi.fn(() => ({
        open: vi.fn(async () => {
          throw new Error('ENOENT')
        }),
      })),
    } as unknown as Context
    const missingRes = await readSessionPreview(missingCtx, 'sess-missing')
    expect(missingRes.found).toBe(false)
    expect(missingRes.items).toEqual([])
    expect(clampPreviewMaxEvents(10)).toBe(100)
    expect(clampPreviewMaxEvents(99999)).toBe(3000)
  })

  it('serves GET /dream-sessions and owner-only GET /sessions/:sessionId/preview via declarative router', async () => {
    const events = makeSampleEvents()
    const ctx = {
      sessions: {
        get: vi.fn((sid: string) =>
          sid === 'sess-dream-s2'
            ? {
                header: { createdAt: 1000, cwd: '/Users/demo/repo', agentPreset: 'agy' },
                snapshotEvents: () => events,
              }
            : undefined,
        ),
      },
    } as unknown as Context

    const manager = {
      recordApiTiming: vi.fn(),
      sessionWebUrl: vi.fn((sid: string) => `http://127.0.0.1:3980/#session=${sid}`),
      store: {
        listDreamSessions: vi.fn((botId?: string) =>
          [
            {
              sessionId: 'sess-dream-s2',
              botId: 'bot-a',
              botName: '研发助手',
              workspaceName: 'repo',
              workingDir: '/Users/demo/repo',
              agentPreset: 'agy',
              status: 'succeeded',
              dateKey: '2026-12-01',
              processedCount: 4,
              createdAtMs: 1000,
              lastActivityMs: 4200,
            },
          ].filter((s) => !botId || s.botId === botId),
        ),
      },
    } as unknown as LarkBridgeManager

    const listRes = await dispatchLarkApiRequest(ctx, manager, {
      method: 'GET',
      path: '/dream-sessions?botId=bot-a',
      isCliAuthenticated: false,
      principalKind: 'owner',
    })
    expect(listRes.status).toBe(200)
    const listPayload = listRes.payload as { ok: boolean; dreamSessions: Array<{ sessionId: string; sessionUrl: string }> }
    expect(listPayload.ok).toBe(true)
    expect(listPayload.dreamSessions).toHaveLength(1)
    expect(listPayload.dreamSessions[0]?.sessionUrl).toContain('#session=sess-dream-s2')

    const ownerPreview = await dispatchLarkApiRequest(ctx, manager, {
      method: 'GET',
      path: '/sessions/sess-dream-s2/preview',
      isCliAuthenticated: false,
      principalKind: 'owner',
    })
    expect(ownerPreview.status).toBe(200)
    expect((ownerPreview.payload as { preview?: { found?: boolean; title?: string } }).preview).toMatchObject({
      found: true,
      title: 'Dreaming · 阶段二 深度睡眠 (2026-12-01)',
    })

    // CLI and non-owner viewer must be rejected (fail-closed)
    const cliPreview = await dispatchLarkApiRequest(ctx, manager, {
      method: 'GET',
      path: '/sessions/sess-dream-s2/preview',
      isCliAuthenticated: true,
      principalKind: 'cli',
    })
    expect(cliPreview.status).toBe(403)
  })
})
