import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { InboundLarkMessage, LarkBotTransport } from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  LarkBridgeManager,
  LarkBridgeStore,
  markBridgeHotReloadSwap,
  resetGlobalHotReloadHandoffForTest,
} from '../src/index.js'
import { inspectPersistedTurnCompletion } from '../src/turn-recovery.js'

const tempDirs: string[] = []

function makeTempDir(prefix = 'wm-standalone-reply-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await resetGlobalHotReloadHandoffForTest()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

async function waitUntil(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition')
    await new Promise((r) => setTimeout(r, 15))
  }
}

interface SentReplyRecord {
  readonly text?: string
  readonly card?: Record<string, unknown>
  readonly replyMode?: string
  readonly replyToMessageId?: string
}

function makeMockTransport() {
  const sentReplies: SentReplyRecord[] = []
  let seq = 0
  const transport = {
    addReaction: vi.fn(async () => `react_${++seq}`),
    removeReaction: vi.fn(async () => {}),
    sendReply: vi.fn(async (opts: SentReplyRecord) => {
      sentReplies.push(opts)
      return {
        messageId: `om_reply_${++seq}`,
        rootId: opts.replyToMessageId ?? 'om_root_1',
        threadId: opts.replyMode === 'new-topic' ? 'omt_topic_1' : undefined,
      }
    }),
    getBotProfile: vi.fn(async () => ({ openId: 'ou_bot_demo', name: 'DemoBot' })),
    getUserName: vi.fn(async () => 'Alex Chen'),
    getChatName: vi.fn(async () => 'Demo Group'),
    createCotMessage: vi.fn(async () => ({ cotId: 'cot_1', messageId: 'om_cot_1' })),
    appendCotEvents: vi.fn(async () => ({ alreadyTerminal: false })),
    completeCotMessage: vi.fn(async () => ({ alreadyTerminal: false })),
  } as unknown as LarkBotTransport
  return { transport, sentReplies }
}

function makeMsg(overrides: Partial<InboundLarkMessage> = {}): InboundLarkMessage {
  return {
    botId: 'bot-demo',
    larkAppId: 'cli_demo_1',
    botOpenId: 'ou_bot_demo',
    messageId: 'om_in_1',
    chatId: 'oc_demo_group',
    chatType: 'group',
    msgType: 'text',
    senderOpenId: 'ou_user_1',
    senderType: 'user',
    text: '@_bot 执行任务并汇报',
    rawContent: '{}',
    mentions: [{ key: '@_bot', openId: 'ou_bot_demo', name: 'DemoBot' }],
    imageKeys: [],
    createTimeMs: Date.now(),
    ...overrides,
  }
}

interface ControlledTurn {
  readonly sessionId: string
  readonly turn: number
  readonly emitToolCommentary: (text: string, callId: string, name?: string) => void
  readonly emitToolResult: (callId: string, text?: string) => void
  readonly emitStandaloneReply: (text: string) => void
  readonly complete: (finalText?: string) => void
}

function createHostFixture() {
  const listeners = new Set<(session: Session, event: SessionEvent) => void>()
  const liveAgents = new Map<
    string,
    { agent: Agent & { status: string }; events: SessionEvent[]; disposeSpy: ReturnType<typeof vi.fn> }
  >()
  const turns: ControlledTurn[] = []
  let seq = 0

  const emit = (session: Session, event: SessionEvent) => {
    const entry = liveAgents.get(String(session.id))
    if (entry) entry.events.push(event)
    for (const fn of [...listeners]) {
      fn(session, event)
    }
  }

  const createAgentHandle = (sessionId: string, cwd: string, agentPreset: string): AgentHandle => {
    const events: SessionEvent[] = []
    let turnCounter = 0
    const session = {
      id: sessionId,
      header: { cwd, agentPreset },
      snapshotEvents: () => [...events],
    } as unknown as Session
    const disposeSpy = vi.fn(async () => {
      liveAgents.delete(sessionId)
    })
    const agent = {
      id: sessionId,
      session,
      status: 'idle',
      inbox: { hasPending: false },
      cancel: vi.fn(),
      whenIdle: async () => {},
      followup(msg: { id?: string; content: unknown }) {
        agent.status = 'running'
        const turn = ++turnCounter
        let step = 0
        emit(session, { type: 'turn/start', seq: ++seq, time: Date.now(), data: { turn } } as unknown as SessionEvent)
        emit(session, {
          type: 'user/message',
          seq: ++seq,
          time: Date.now(),
          data: { id: msg.id, content: msg.content, source: { kind: 'user' } },
        } as unknown as SessionEvent)

        turns.push({
          sessionId,
          turn,
          emitToolCommentary(text: string, callId: string, name = 'bash') {
            step += 1
            emit(session, {
              type: 'assistant/message',
              seq: ++seq,
              time: Date.now(),
              data: {
                turn,
                step,
                message: {
                  content: [
                    ...(text ? [{ type: 'text', text }] : []),
                    { type: 'tool-call', id: callId, name, arguments: '{}' },
                  ],
                },
              },
            } as unknown as SessionEvent)
            emit(session, {
              type: 'tool/call',
              seq: ++seq,
              time: Date.now(),
              data: { turn, step, callId, name, arguments: '{}' },
            } as unknown as SessionEvent)
          },
          emitToolResult(callId: string, text = 'ok') {
            emit(session, {
              type: 'tool/result',
              seq: ++seq,
              time: Date.now(),
              data: {
                turn,
                step,
                message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text }] },
              },
            } as unknown as SessionEvent)
          },
          emitStandaloneReply(text: string) {
            step += 1
            emit(session, {
              type: 'assistant/message',
              seq: ++seq,
              time: Date.now(),
              data: {
                turn,
                step,
                message: { content: [{ type: 'text', text }] },
              },
            } as unknown as SessionEvent)
          },
          complete(finalText?: string) {
            if (finalText !== undefined) {
              step += 1
              emit(session, {
                type: 'assistant/message',
                seq: ++seq,
                time: Date.now(),
                data: {
                  turn,
                  step,
                  message: { content: [{ type: 'text', text: finalText }] },
                },
              } as unknown as SessionEvent)
            }
            agent.status = 'idle'
            emit(session, {
              type: 'turn/end',
              seq: ++seq,
              time: Date.now(),
              data: { turn, reason: { kind: 'completed' } },
            } as unknown as SessionEvent)
          },
        })
      },
    } as unknown as Agent & { status: string }
    liveAgents.set(sessionId, { agent, events, disposeSpy })
    return {
      agent,
      dispose: disposeSpy,
    } as unknown as AgentHandle
  }

  const agentsApi = {
    get: (id: string) => liveAgents.get(String(id))?.agent,
    list: () => [...liveAgents.values()].map((e) => e.agent),
    create: vi.fn(async (opts: { sessionId: string; meta: { cwd: string; agentPreset: string } }) =>
      createAgentHandle(String(opts.sessionId), opts.meta.cwd, opts.meta.agentPreset),
    ),
    resume: vi.fn(async (opts: { resumeSessionId: string; cwd?: string; agentPreset?: string }) => {
      const existing = liveAgents.get(String(opts.resumeSessionId))
      if (existing) {
        return { agent: existing.agent, dispose: existing.disposeSpy }
      }
      return createAgentHandle(
        String(opts.resumeSessionId),
        opts.cwd ?? '/Users/demo/repo',
        opts.agentPreset ?? 'agy',
      )
    }),
  }

  const makeCtx = (): Context =>
    ({
      root: {
        get: (key: string) => (key === 'agents' ? agentsApi : undefined),
      },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      get: (key: string) => {
        if (key === 'workspaceRegistry') {
          return {
            list: () => [],
            archivedSessionIds: [] as string[],
            create: async (cwd: string, title?: string) => ({
              id: 'ws-demo',
              title: title ?? 'demo',
              cwd,
              sessionIds: [] as string[],
              setTitle: vi.fn(),
              attachSession: vi.fn(),
            }),
            archiveSession: vi.fn().mockReturnValue(true),
          }
        }
        return undefined
      },
      inject: vi.fn(),
      effect: (fn: () => void | (() => void)) => {
        const cleanup = fn()
        return () => {
          if (typeof cleanup === 'function') cleanup()
        }
      },
      on(name: string, fn: (session: Session, event: SessionEvent) => void) {
        if (name === 'session/event') listeners.add(fn)
        return () => {
          if (name === 'session/event') listeners.delete(fn)
        }
      },
      llm: {
        listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
        listConfigurableProviders: () => [],
        listModels: async () => [{ provider: 'deepseek', id: 'deepseek-chat', name: 'DeepSeek Chat' }],
        resolveModelInfo: async (provider: string, model: string) => ({ provider, id: model, name: model }),
      },
      sessions: {
        get: (id: string) => liveAgents.get(String(id))?.agent.session,
      },
      sessionPersistence: {
        readEvents: vi.fn(async (id: string) => {
          const entry = liveAgents.get(String(id))
          return entry ? { events: [...entry.events], nextCursor: undefined } : { events: [], nextCursor: undefined }
        }),
      },
      agents: agentsApi,
    }) as unknown as Context

  return { makeCtx, turns, liveAgents }
}

describe('Standalone multi-stage reply delivery (Scheme A, text vs card parity)', () => {
  it('delivers standalone replies as plain text (not cards) when group replyFormat is text even if bot uses cards and sendIntermediateMessages is false', async () => {
    const dir = makeTempDir('wm-text-mode-')
    const fixture = createHostFixture()
    const store = new LarkBridgeStore(dir)
    store.upsertBot({
      id: 'bot-demo',
      name: 'DemoBot',
      enabled: true,
      larkAppId: 'cli_demo_1',
      larkAppSecret: 'sec_demo',
      defaultWorkingDir: dir,
      agentPreset: 'agy',
      useInteractiveCard: true,
      sendIntermediateMessages: false,
      cotEnabled: false,
    })
    store.upsertGroup({
      botId: 'bot-demo',
      chatId: 'oc_demo_group',
      chatName: '文本模式群',
      enabled: true,
      replyMode: 'new-topic',
      replyFormat: 'text',
    })

    const { transport, sentReplies } = makeMockTransport()
    const mgr = new LarkBridgeManager(
      fixture.makeCtx(),
      {
        dataDir: dir,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      store,
    )
    mgr.connections.transports.set('bot-demo', { config: store.getBot('bot-demo')!, transport })

    const p = mgr.inbound.handleInbound('bot-demo', transport, makeMsg())
    await waitUntil(() => fixture.turns.length === 1)
    const turn = fixture.turns[0]!

    // Tool-accompanied commentary must NOT be sent when sendIntermediateMessages is false
    turn.emitToolCommentary('先核对仓库与定时任务状态。', 'call_sched_1', 'schedule')
    // Standalone stage report emitted while schedule is still open -> sent immediately as PLAIN TEXT
    turn.emitStandaloneReply('阶段 1 完整报告：已完成修复与全量门禁校验。')
    await waitUntil(() => sentReplies.length === 1)
    expect(sentReplies[0]!.card).toBeUndefined()
    expect(sentReplies[0]!.text).toBe('阶段 1 完整报告：已完成修复与全量门禁校验。')

    // Schedule wakes up, cleanup tool runs, short final tail arrives -> also sent as PLAIN TEXT
    turn.emitToolResult('call_sched_1', 'completed')
    turn.emitToolCommentary('清理远端分支。', 'call_git_2', 'bash')
    turn.emitToolResult('call_git_2', 'deleted')
    turn.complete('远端分支也已清理完毕。')
    await p

    expect(sentReplies).toHaveLength(2)
    expect(sentReplies.every((r) => r.card === undefined)).toBe(true)
    expect(sentReplies.map((r) => r.text)).toEqual([
      '阶段 1 完整报告：已完成修复与全量门禁校验。',
      '远端分支也已清理完毕。',
    ])

    await mgr.stop()
    store.close()
  })

  it('delivers standalone replies as cards when card mode is enabled, and omits empty placeholder when trailing wakeup tool produces no extra text', async () => {
    const dir = makeTempDir('wm-card-mode-')
    const fixture = createHostFixture()
    const store = new LarkBridgeStore(dir)
    store.upsertBot({
      id: 'bot-demo',
      name: 'DemoBot',
      enabled: true,
      larkAppId: 'cli_demo_1',
      larkAppSecret: 'sec_demo',
      defaultWorkingDir: dir,
      agentPreset: 'agy',
      useInteractiveCard: true,
      sendIntermediateMessages: false,
      cotEnabled: false,
    })
    store.upsertGroup({
      botId: 'bot-demo',
      chatId: 'oc_demo_group',
      chatName: '卡片模式群',
      enabled: true,
      replyMode: 'new-topic',
      replyFormat: 'card',
    })

    const { transport, sentReplies } = makeMockTransport()
    const mgr = new LarkBridgeManager(
      fixture.makeCtx(),
      {
        dataDir: dir,
        publicBaseUrl: 'http://127.0.0.1:3980',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      store,
    )
    mgr.connections.transports.set('bot-demo', { config: store.getBot('bot-demo')!, transport })

    const p = mgr.inbound.handleInbound('bot-demo', transport, makeMsg())
    await waitUntil(() => fixture.turns.length === 1)
    const turn = fixture.turns[0]!

    // Standalone complete report first (no open tools)
    turn.emitStandaloneReply('主报告：所有验证均已通过。')
    // Background wakeup triggers a trailing cleanup tool, then ends silently with NO extra text
    turn.emitToolCommentary('', 'call_clean_1', 'bash')
    await waitUntil(() => sentReplies.length === 1)
    turn.emitToolResult('call_clean_1', 'ok')
    turn.complete()
    await p

    // Exactly 1 card sent (no bogus "（已完成，无文本输出）" fallback!)
    expect(sentReplies).toHaveLength(1)
    expect(sentReplies[0]!.text).toBeUndefined()
    expect(JSON.stringify(sentReplies[0]!.card)).toContain('主报告：所有验证均已通过。')

    await mgr.stop()
    store.close()
  })

  it('recovers missed standalone replies completed during hot reload without duplicating already-sent ones and respects group text format override', async () => {
    const dir = makeTempDir('wm-hot-standalone-')
    const fixture = createHostFixture()
    const storeV1 = new LarkBridgeStore(dir)
    storeV1.upsertBot({
      id: 'bot-demo',
      name: 'DemoBot',
      enabled: true,
      larkAppId: 'cli_demo_1',
      larkAppSecret: 'sec_demo',
      defaultWorkingDir: dir,
      agentPreset: 'agy',
      useInteractiveCard: true,
      sendIntermediateMessages: false,
      cotEnabled: false,
    })
    storeV1.upsertGroup({
      botId: 'bot-demo',
      chatId: 'oc_demo_group',
      chatName: '热更文本覆盖群',
      enabled: true,
      replyMode: 'new-topic',
      replyFormat: 'text',
    })

    const tV1 = makeMockTransport()
    const mgrV1 = new LarkBridgeManager(
      fixture.makeCtx(),
      {
        dataDir: dir,
        publicBaseUrl: 'http://127.0.0.1:3980',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      storeV1,
    )
    mgrV1.connections.transports.set('bot-demo', {
      config: storeV1.getBot('bot-demo')!,
      transport: tV1.transport,
    })

    const p1 = mgrV1.inbound.handleInbound('bot-demo', tV1.transport, makeMsg())
    await waitUntil(() => fixture.turns.length === 1)
    const turn = fixture.turns[0]!

    // Tool commentary (filtered) + Stage 1 standalone reply (sent before reload!)
    turn.emitToolCommentary('工具旁白不应计数', 'call_sched', 'schedule')
    turn.emitStandaloneReply('阶段 1 汇报（热更前已发）')
    await waitUntil(() => tV1.sentReplies.length === 1)
    expect(tV1.sentReplies[0]!.card).toBeUndefined()
    expect(tV1.sentReplies[0]!.text).toBe('阶段 1 汇报（热更前已发）')

    // Trigger lossless hot-reload swap while the turn is still running
    markBridgeHotReloadSwap(dir)
    await mgrV1.stop()
    await p1.catch(() => {})
    storeV1.close()

    // While bridge is swapping, stage 2 standalone reply and final reply complete on the live agent!
    turn.emitStandaloneReply('阶段 2 汇报（热更窗口内产生）')
    turn.emitToolResult('call_sched', 'completed')
    turn.complete('阶段 3 最终收尾')

    // Boot v2 bridge and recover
    const storeV2 = new LarkBridgeStore(dir)
    const tV2 = makeMockTransport()
    const mgrV2 = new LarkBridgeManager(
      fixture.makeCtx(),
      {
        dataDir: dir,
        publicBaseUrl: 'http://127.0.0.1:3980',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      storeV2,
    )
    mgrV2.connections.transports.set('bot-demo', {
      config: storeV2.getBot('bot-demo')!,
      transport: tV2.transport,
    })

    await mgrV2.inbound.recoverStalePendingTurns()
    await mgrV2.inbound.waitForRecoveries()

    // Stage 1 is NOT duplicated; Stage 2 & Stage 3 are both delivered as PLAIN TEXT (respecting group replyFormat='text')!
    expect(tV2.sentReplies).toHaveLength(2)
    expect(tV2.sentReplies.every((r) => r.card === undefined)).toBe(true)
    expect(tV2.sentReplies.map((r) => r.text)).toEqual([
      '阶段 2 汇报（热更窗口内产生）',
      '阶段 3 最终收尾',
    ])

    await mgrV2.stop()
    storeV2.close()
  })

  it('respects bot plain-text config in P2P chats and group card override during recovery', async () => {
    const dir = makeTempDir('wm-p2p-text-group-card-')
    const fixture = createHostFixture()
    const store = new LarkBridgeStore(dir)
    store.upsertBot({
      id: 'bot-demo',
      name: 'DemoBot',
      enabled: true,
      larkAppId: 'cli_demo_1',
      larkAppSecret: 'sec_demo',
      defaultWorkingDir: dir,
      groupAccessMode: 'all_joined',
      agentPreset: 'agy',
      useInteractiveCard: false,
      sendIntermediateMessages: false,
      cotEnabled: false,
    })

    const { transport, sentReplies } = makeMockTransport()
    const mgr = new LarkBridgeManager(
      fixture.makeCtx(),
      {
        dataDir: dir,
        publicBaseUrl: 'http://127.0.0.1:3980',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      store,
    )
    mgr.connections.transports.set('bot-demo', { config: store.getBot('bot-demo')!, transport })

    const p = mgr.inbound.handleInbound(
      'bot-demo',
      transport,
      makeMsg({
        messageId: 'om_p2p_1',
        chatId: 'oc_p2p_demo',
        chatType: 'p2p',
        mentions: [],
        text: '跑两阶段任务',
      }),
    )
    await waitUntil(() => fixture.turns.length === 1)
    const turn = fixture.turns[0]!

    turn.emitToolCommentary('开始调度定时检查。', 'call_p2p_sched', 'schedule')
    turn.emitStandaloneReply('私聊阶段 1 汇报')
    await waitUntil(() => sentReplies.length === 1)
    turn.emitToolResult('call_p2p_sched', 'completed')
    turn.complete('私聊阶段 2 完成')
    await p

    expect(sentReplies).toHaveLength(2)
    expect(sentReplies.every((r) => r.card === undefined)).toBe(true)
    expect(sentReplies.map((r) => r.text)).toEqual(['私聊阶段 1 汇报', '私聊阶段 2 完成'])

    await mgr.stop()
    store.close()
  })

  it('retains a failed mid-turn standalone reply for terminal fallback delivery instead of dropping it silently', async () => {
    const dir = makeTempDir('wm-standalone-retry-fallback-')
    const fixture = createHostFixture()
    const store = new LarkBridgeStore(dir)
    store.upsertBot({
      id: 'bot-demo',
      name: 'DemoBot',
      enabled: true,
      larkAppId: 'cli_demo_1',
      larkAppSecret: 'sec_demo',
      defaultWorkingDir: dir,
      groupAccessMode: 'all_joined',
      agentPreset: 'agy',
      useInteractiveCard: false,
      sendIntermediateMessages: false,
      cotEnabled: false,
    })

    const { transport, sentReplies } = makeMockTransport()
    let failOnce = true
    const baseSendReply = transport.sendReply
    transport.sendReply = vi.fn(async (opts) => {
      if (failOnce) {
        failOnce = false
        throw new Error('transient Feishu timeout')
      }
      return await baseSendReply(opts)
    })

    const mgr = new LarkBridgeManager(
      fixture.makeCtx(),
      {
        dataDir: dir,
        publicBaseUrl: 'http://127.0.0.1:3980',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      store,
    )
    mgr.connections.transports.set('bot-demo', { config: store.getBot('bot-demo')!, transport })

    const p = mgr.inbound.handleInbound('bot-demo', transport, makeMsg({ messageId: 'om_retry_1' }))
    await waitUntil(() => fixture.turns.length === 1)
    const turn = fixture.turns[0]!

    turn.emitToolCommentary('启动后台任务', 'call_bg_retry', 'schedule')
    turn.emitStandaloneReply('这是重要阶段汇报，绝不能因单次超时蒸发')
    await waitUntil(() => (transport.sendReply as ReturnType<typeof vi.fn>).mock.calls.length === 1)
    turn.emitToolResult('call_bg_retry', 'completed')
    // Turn finishes without emitting any new final text: terminal settlement MUST retry the failed standalone reply.
    turn.complete()
    await p

    expect(sentReplies).toHaveLength(1)
    expect(sentReplies[0]!.text).toBe('这是重要阶段汇报，绝不能因单次超时蒸发')

    await mgr.stop()
    store.close()
  })

  it('invalidates prior workmate silence in inspectPersistedTurnCompletion when a mid-turn steered user/message follows', async () => {
    const sessionId = 'session-steer-silence-recovery'
    const events: SessionEvent[] = [
      { type: 'turn/start', data: { turn: 1 } } as unknown as SessionEvent,
      {
        type: 'user/message',
        data: {
          id: 'u-initial-1',
          content: [{ type: 'text', text: '<lark_context message_id="om_in_steer_rec" />\n旁白' }],
        },
      } as unknown as SessionEvent,
      {
        type: 'tool/call',
        data: {
          turn: 1,
          callId: 'call_sil_1',
          name: 'run_command',
          arguments: JSON.stringify({ CommandLine: 'workmate silence --reason "旁白无需回复"' }),
        },
      } as unknown as SessionEvent,
      {
        type: 'tool/result',
        data: {
          turn: 1,
          message: {
            toolCallId: 'call_sil_1',
            isError: false,
            content: [{ type: 'text', text: '{"silenced":true,"reason":"旁白无需回复"}' }],
          },
        },
      } as unknown as SessionEvent,
      {
        type: 'user/message',
        data: {
          id: 'u-steered-2',
          content: [{ type: 'text', text: '改吧' }],
        },
      } as unknown as SessionEvent,
      {
        type: 'assistant/message',
        data: {
          turn: 1,
          message: { role: 'assistant', content: [{ type: 'text', text: '已按追问完成改动' }] },
        },
      } as unknown as SessionEvent,
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } as unknown as SessionEvent,
    ]
    const mockCtx = {
      sessions: {
        get: (id: string) =>
          id === sessionId ? ({ snapshotEvents: () => events } as unknown as Session) : undefined,
      },
      get: () => undefined,
    } as unknown as Context

    const inspection = await inspectPersistedTurnCompletion(mockCtx, sessionId, 'om_in_steer_rec', {
      targetTurn: 1,
      userMessageId: 'u-initial-1',
    })
    expect(inspection.state).toBe('completed')
    if (inspection.state === 'completed') {
      expect(inspection.silencedByTool).toBe(false)
      expect(inspection.replyText).toBe('已按追问完成改动')
    }
  })

  it('records an error event instead of false replied when recovered turn redelivery fails to send', async () => {
    const dir = makeTempDir('wm-recovered-send-fail-')
    const fixture = createHostFixture()
    const storeV1 = new LarkBridgeStore(dir)
    storeV1.upsertBot({
      id: 'bot-demo',
      name: 'DemoBot',
      enabled: true,
      larkAppId: 'cli_demo_1',
      larkAppSecret: 'sec_demo',
      defaultWorkingDir: dir,
      groupAccessMode: 'all_joined',
      agentPreset: 'agy',
      useInteractiveCard: false,
      sendIntermediateMessages: false,
      cotEnabled: false,
    })

    const tV1 = makeMockTransport()
    const mgrV1 = new LarkBridgeManager(
      fixture.makeCtx(),
      {
        dataDir: dir,
        publicBaseUrl: 'http://127.0.0.1:3980',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      storeV1,
    )
    mgrV1.connections.transports.set('bot-demo', {
      config: storeV1.getBot('bot-demo')!,
      transport: tV1.transport,
    })

    const p1 = mgrV1.inbound.handleInbound('bot-demo', tV1.transport, makeMsg({ messageId: 'om_rec_err_1' }))
    await waitUntil(() => fixture.turns.length === 1)
    const turn = fixture.turns[0]!

    markBridgeHotReloadSwap(dir, 'swap-rec-err')
    await mgrV1.stop()
    await p1.catch(() => {})
    storeV1.close()

    turn.complete('热更期间生成的最终回复')

    const storeV2 = new LarkBridgeStore(dir)
    const tV2 = makeMockTransport()
    tV2.transport.sendReply = vi.fn(async () => {
      throw new Error('Feishu API 500 internal error')
    })
    const mgrV2 = new LarkBridgeManager(
      fixture.makeCtx(),
      {
        dataDir: dir,
        publicBaseUrl: 'http://127.0.0.1:3980',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      storeV2,
    )
    mgrV2.connections.transports.set('bot-demo', {
      config: storeV2.getBot('bot-demo')!,
      transport: tV2.transport,
    })

    await mgrV2.inbound.recoverStalePendingTurns()
    await mgrV2.inbound.waitForRecoveries()

    const events = storeV2.listEvents(20)
    expect(events.some((e) => e.kind === 'error' && e.summary.includes('Feishu API 500 internal error'))).toBe(true)
    expect(events.some((e) => e.kind === 'reply' && e.summary.includes('补发'))).toBe(false)

    await mgrV2.stop()
    storeV2.close()
  })
})
