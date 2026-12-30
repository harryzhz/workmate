import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { InboundLarkMessage, LarkBotTransport } from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LarkBridgeManager } from '../src/bridge-manager.js'
import {
  attemptMidTurnSteer,
  STEER_ACK_REACTION_EMOJI,
  STEER_QUEUED_REACTION_EMOJI,
  trySteerLiveAgent,
} from '../src/inbound/turn-steer.js'
import { LarkBridgeStore } from '../src/store.js'

const tempDirs: string[] = []

function makeTempDir(prefix = 'workmate-steer-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function extractText(msg: UserMessage): string {
  return msg.content
    .map((b) => (b.type === 'text' ? b.text : ''))
    .filter(Boolean)
    .join('\n')
}

function createSteerHarness(options: {
  readonly agentMode?: 'external' | 'native'
  readonly steerResult?: 'steered' | 'fallback'
} = {}) {
  const dir = makeTempDir()
  const store = new LarkBridgeStore(dir)
  const listeners = new Set<(session: Session, event: SessionEvent) => void>()
  const submittedPrompts: string[] = []
  const steeredPrompts: string[] = []
  const pendingTurnResolvers: Array<(replyText: string) => void> = []
  let turnSeq = 0
  let onTurnStarted: (() => void) | undefined

  const emit = (session: Session, event: SessionEvent) => {
    for (const fn of [...listeners]) fn(session, event)
  }

  const agents = new Map<string, Record<string, unknown>>()

  const ctx = {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    get: (key: string) => {
      if (key === 'workspaceRegistry') {
        return {
          list: () => [],
          archivedSessionIds: [] as string[],
          create: async (_cwd: string, title?: string) => ({
            id: 'ws-1',
            title: title ?? 'demo',
            cwd: dir,
            sessionIds: [] as string[],
            setTitle: vi.fn(),
            attachSession: vi.fn(),
          }),
          archiveSession: vi.fn().mockReturnValue(true),
        }
      }
      if (key === 'externalRuntimes') {
        return {
          list: () => [
            {
              id: 'codex',
              displayName: 'Codex',
              description: 'Codex',
              providerId: 'codex-cli',
              defaultModel: 'gpt-6.1-sol',
            },
          ],
          get: (id: string) =>
            id === 'codex'
              ? {
                  id: 'codex',
                  displayName: 'Codex',
                  description: 'Codex',
                  providerId: 'codex-cli',
                  defaultModel: 'gpt-6.1-sol',
                }
              : undefined,
          listModelsForProvider: async () => [{ id: 'gpt-6.1-sol', name: 'GPT-6.1' }],
        }
      }
      return undefined
    },
    inject: vi.fn(),
    effect: () => () => {},
    on: (name: string, fn: (session: Session, event: SessionEvent) => void) => {
      if (name === 'session/event') listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
    sessions: {
      get: (id: string) => (agents.get(id) as { session?: Session } | undefined)?.session,
    },
    agents: {
      get: (id: string) => agents.get(id),
      create: async (opts: { sessionId: string; meta: { cwd: string; agentPreset: string } }) => {
        const session = {
          id: opts.sessionId,
          header: { cwd: opts.meta.cwd, agentPreset: opts.meta.agentPreset },
          snapshotEvents: () => [],
        } as unknown as Session
        const nextStep: UserMessage[] = []
        const agent: Record<string, unknown> = {
          id: opts.sessionId,
          session,
          status: 'idle',
          model: { current: () => undefined, select: vi.fn() },
          inbox: {
            get nextStep() {
              return nextStep
            },
            remove: (id: string) => {
              const idx = nextStep.findIndex((m) => m.id === id)
              if (idx >= 0) {
                nextStep.splice(idx, 1)
                return true
              }
              return false
            },
          },
          followup: (userMsg: UserMessage) => {
            const turn = ++turnSeq
            agent.status = 'running'
            submittedPrompts.push(extractText(userMsg))
            emit(session, { type: 'turn/start', data: { turn } } as unknown as SessionEvent)
            emit(session, {
              type: 'user/message',
              data: { id: userMsg.id, turn },
            } as unknown as SessionEvent)
            onTurnStarted?.()
            pendingTurnResolvers.push((replyText: string) => {
              agent.status = 'idle'
              emit(session, {
                type: 'assistant/message',
                data: {
                  turn,
                  message: { role: 'assistant', content: [{ type: 'text', text: replyText }] },
                },
              } as unknown as SessionEvent)
              emit(session, {
                type: 'turn/end',
                data: { turn, reason: { kind: 'completed' } },
              } as unknown as SessionEvent)
            })
          },
          steer: (userMsg: UserMessage) => {
            nextStep.push(userMsg)
            steeredPrompts.push(extractText(userMsg))
          },
          ...(options.agentMode !== 'native'
            ? {
                trySteerActiveTurn: async (userMsg: UserMessage) => {
                  const res = options.steerResult ?? 'steered'
                  if (res === 'steered') {
                    steeredPrompts.push(extractText(userMsg))
                  }
                  return res
                },
              }
            : {}),
        }
        agents.set(opts.sessionId, agent)
        return {
          agent,
          dispose: async () => {
            agents.delete(opts.sessionId)
          },
        }
      },
      resume: async () => {
        throw new Error('resume not expected')
      },
    },
  } as unknown as Context

  const manager = new LarkBridgeManager(
    ctx,
    {
      dataDir: dir,
      publicBaseUrl: 'http://127.0.0.1:3880',
      idleSweepIntervalMs: 0,
      maxAuditEvents: 200,
      autoInstallCliAndSkill: false,
      enableInstanceLock: false,
    },
    store,
  )

  return {
    dir,
    ctx,
    store,
    manager,
    submittedPrompts,
    steeredPrompts,
    waitForNextTurnStart: () =>
      new Promise<void>((resolve) => {
        onTurnStarted = () => {
          onTurnStarted = undefined
          resolve()
        }
      }),
    finishNextTurn: (replyText: string) => {
      const fn = pendingTurnResolvers.shift()
      if (!fn) throw new Error('no pending turn')
      fn(replyText)
    },
  }
}

function makeFakeTransport() {
  let replySeq = 0
  let reactionSeq = 0
  const sentReplies: Array<Record<string, unknown>> = []
  const addedReactions: Array<{ messageId: string; emoji: string; reactionId: string }> = []
  const removedReactions: Array<{ messageId: string; reactionId: string }> = []

  const transport = {
    state: { botOpenId: 'ou_bot', connected: true },
    resolveUserSummary: vi.fn().mockResolvedValue({ openId: 'ou_alex', name: 'Alex' }),
    addReaction: vi.fn().mockImplementation(async (messageId: string, emoji: string) => {
      const reactionId = `rx_${++reactionSeq}`
      addedReactions.push({ messageId, emoji, reactionId })
      return reactionId
    }),
    removeReaction: vi.fn().mockImplementation(async (messageId: string, reactionId: string) => {
      removedReactions.push({ messageId, reactionId })
    }),
    sendReply: vi.fn().mockImplementation(async (opts: Record<string, unknown>) => {
      sentReplies.push(opts)
      return {
        messageId: `om_reply_${++replySeq}`,
        rootId: opts.replyToMessageId,
        threadId: 'omt_1',
      }
    }),
    downloadMessageImage: vi.fn(),
  } as unknown as LarkBotTransport

  return { transport, sentReplies, addedReactions, removedReactions }
}

function makeGroupMsg(overrides: Partial<InboundLarkMessage> = {}): InboundLarkMessage {
  return {
    botId: 'bot1', larkAppId: 'cli_test',
    messageId: 'om_1',
    chatId: 'oc_team',
    chatType: 'group',
    msgType: 'text',
    rawContent: '{}',
    text: '@Bot 第一条任务',
    imageKeys: [],
    mentions: [{ key: '@_user_1', openId: 'ou_bot', name: 'Bot' }],
    botOpenId: 'ou_bot',
    senderOpenId: 'ou_alex',
    senderType: 'user',
    createTimeMs: Date.now(),
    ...overrides,
  }
}

describe('Mid-turn steering (/steer & autoSteerRunningTurn)', () => {
  it('steers an actively running turn immediately via /steer without queuing, acknowledges with OK reaction, and settles cleanly', async () => {
    const h = createSteerHarness()
    const { transport, sentReplies, addedReactions, removedReactions } = makeFakeTransport()

    h.store.upsertBot({
      id: 'bot1',
      name: 'Bot',
      larkAppId: 'cli_test',
      larkAppSecret: 'sec_test',
      defaultWorkingDir: h.dir,
      groupAccessMode: 'all_joined',
      autoSteerRunningTurn: false,
      useInteractiveCard: false,
      cotEnabled: false,
    })
    const handleInbound = h.manager.inbound.handleInbound.bind(h.manager.inbound)

    const turn1Started = h.waitForNextTurnStart()
    const p1 = handleInbound('bot1', transport, makeGroupMsg({ messageId: 'om_root_1' }))
    await turn1Started

    // While turn 1 is still running, send explicit /steer in the active thread
    await handleInbound(
      'bot1',
      transport,
      makeGroupMsg({
        messageId: 'om_steer_1',
        rootId: 'om_root_1',
        threadId: 'omt_1',
        mentions: [],
        text: '/steer 顺便附带回归单测结果',
      }),
    )

    // Steered immediately into turn 1 (not queued as turn 2!) with ONLY the plain user message (no XML/system_reminder bloat)
    expect(h.submittedPrompts).toHaveLength(1)
    expect(h.steeredPrompts).toHaveLength(1)
    expect(h.steeredPrompts[0]).toBe('顺便附带回归单测结果')
    expect(h.steeredPrompts[0]).not.toContain('<system_reminder>')
    expect(h.steeredPrompts[0]).not.toContain('<lark_context')
    expect(h.steeredPrompts[0]).not.toContain('<user_message>')

    // OnIt reaction on om_steer_1 was swapped to OK ack immediately, and no orphan pending turn remains for om_steer_1
    expect(addedReactions.some((r) => r.messageId === 'om_steer_1' && r.emoji === STEER_ACK_REACTION_EMOJI)).toBe(true)
    expect(removedReactions.some((r) => r.messageId === 'om_steer_1')).toBe(true)
    expect(h.store.listPendingTurns().some((p) => p.messageId === 'om_steer_1')).toBe(false)

    // Finish turn 1 -> single combined reply delivered
    h.finishNextTurn('已完成任务并附带回归单测结果')
    await p1

    expect(sentReplies).toHaveLength(1)
    expect(sentReplies[0]!.text).toContain('已完成任务并附带回归单测结果')
    expect(
      h.store.listEvents().some((ev) => ev.kind === 'inbound' && ev.summary.includes('中途补充（/steer）')),
    ).toBe(true)
  })

  it('queues regular follow-up by default (autoSteerRunningTurn=false), steers when enabled in thread mode, and keeps shared chat mode queued', async () => {
    const h = createSteerHarness()
    const { transport } = makeFakeTransport()

    h.store.upsertBot({
      id: 'bot1',
      name: 'Bot',
      larkAppId: 'cli_test',
      larkAppSecret: 'sec_test',
      defaultWorkingDir: h.dir,
      groupAccessMode: 'all_joined',
      autoSteerRunningTurn: false,
      useInteractiveCard: false,
      cotEnabled: false,
    })
    const handleInbound = h.manager.inbound.handleInbound.bind(h.manager.inbound)

    // 1. Default off -> regular message waits in queue until turn 1 ends
    const t1Start = h.waitForNextTurnStart()
    const p1 = handleInbound('bot1', transport, makeGroupMsg({ messageId: 'om_q_root' }))
    await t1Start

    const t2Start = h.waitForNextTurnStart()
    const p2 = handleInbound(
      'bot1',
      transport,
      makeGroupMsg({
        messageId: 'om_q_follow',
        rootId: 'om_q_root',
        threadId: 'omt_q',
        mentions: [],
        text: '普通追问先排队',
      }),
    )
    await new Promise((r) => setTimeout(r, 20))
    expect(h.steeredPrompts).toHaveLength(0)
    expect(h.submittedPrompts).toHaveLength(1)

    h.finishNextTurn('第一轮完成')
    await p1
    await t2Start
    expect(h.submittedPrompts).toHaveLength(2)
    h.finishNextTurn('第二轮完成')
    await p2

    // 2. Enable autoSteerRunningTurn on bot -> regular follow-up in thread auto-steers
    h.store.upsertBot({
      ...h.store.getBot('bot1')!,
      autoSteerRunningTurn: true,
    })
    const t3Start = h.waitForNextTurnStart()
    const p3 = handleInbound('bot1', transport, makeGroupMsg({ messageId: 'om_auto_root' }))
    await t3Start

    await handleInbound(
      'bot1',
      transport,
      makeGroupMsg({
        messageId: 'om_auto_follow',
        rootId: 'om_auto_root',
        threadId: 'omt_auto',
        mentions: [],
        text: '开启自动补充后立刻注入',
      }),
    )
    expect(h.steeredPrompts).toHaveLength(1)
    expect(h.steeredPrompts[0]).toBe('开启自动补充后立刻注入')
    h.finishNextTurn('自动补充已完成')
    await p3

    // 3. Group shared `chat` mode MUST stay queued even with autoSteerRunningTurn enabled
    h.store.upsertGroup({
      key: 'bot1:oc_shared_chat',
      botId: 'bot1',
      chatId: 'oc_shared_chat',
      enabled: true,
      sessionMode: 'chat',
      autoSteerRunningTurn: 'on',
    })
    const t4Start = h.waitForNextTurnStart()
    const p4 = handleInbound(
      'bot1',
      transport,
      makeGroupMsg({ chatId: 'oc_shared_chat', messageId: 'om_sh_1', text: '@Bot 任务A' }),
    )
    await t4Start

    const t5Start = h.waitForNextTurnStart()
    const p5 = handleInbound(
      'bot1',
      transport,
      makeGroupMsg({ chatId: 'oc_shared_chat', messageId: 'om_sh_2', text: '@Bot 任务B' }),
    )
    await new Promise((r) => setTimeout(r, 20))
    expect(h.steeredPrompts).toHaveLength(1) // unchanged!

    h.finishNextTurn('任务A完成')
    await p4
    await t5Start
    h.finishNextTurn('任务B完成')
    await p5
  })

  it('falls back cleanly to a normal queued turn when driver steer returns fallback or session is idle, and prints usage for bare /steer', async () => {
    const h = createSteerHarness({ steerResult: 'fallback' })
    const { transport, sentReplies, addedReactions, removedReactions } = makeFakeTransport()

    h.store.upsertBot({
      id: 'bot1',
      name: 'Bot',
      larkAppId: 'cli_test',
      larkAppSecret: 'sec_test',
      defaultWorkingDir: h.dir,
      groupAccessMode: 'all_joined',
      useInteractiveCard: false,
      cotEnabled: false,
    })
    const handleInbound = h.manager.inbound.handleInbound.bind(h.manager.inbound)

    // 1. Bare /steer shows usage hint
    await handleInbound(
      'bot1',
      transport,
      makeGroupMsg({ messageId: 'om_bare', text: '@Bot /steer' }),
    )
    expect(sentReplies).toHaveLength(1)
    expect(String(sentReplies[0]!.text)).toContain('用法：/steer')

    // 2. /steer when idle executes normally without losing content
    const tIdleStart = h.waitForNextTurnStart()
    const pIdle = handleInbound(
      'bot1',
      transport,
      makeGroupMsg({ messageId: 'om_idle_steer', text: '@Bot /steer 空闲时直接跑' }),
    )
    await tIdleStart
    expect(h.submittedPrompts[0]).toContain('空闲时直接跑')

    // 3. While running, driver returns 'fallback' -> message queues cleanly as turn 2
    const tFallbackStart = h.waitForNextTurnStart()
    const pFallback = handleInbound(
      'bot1',
      transport,
      makeGroupMsg({
        messageId: 'om_fb_steer',
        rootId: 'om_idle_steer',
        threadId: 'omt_1',
        mentions: [],
        text: '/steer 降级排队不丢消息',
      }),
    )
    await new Promise((r) => setTimeout(r, 20))
    h.finishNextTurn('第一轮完成')
    await pIdle

    await tFallbackStart
    expect(h.submittedPrompts[1]).toContain('降级排队不丢消息')
    const queuedReaction = addedReactions.find(
      (r) => r.messageId === 'om_fb_steer' && r.emoji === STEER_QUEUED_REACTION_EMOJI,
    )
    expect(queuedReaction).toBeDefined()
    expect(
      h.store
        .listEvents()
        .filter((ev) => ev.kind === 'lifecycle' && ev.summary.includes('中途补充（/steer）已转排队')),
    ).toHaveLength(1)
    expect(
      h.store
        .listEvents()
        .some(
          (ev) =>
            ev.kind === 'lifecycle' &&
            ev.summary.includes('当前运行时不支持中途注入或本轮即将结束'),
        ),
    ).toBe(true)
    h.finishNextTurn('降级轮次完成')
    await pFallback
    expect(sentReplies).toHaveLength(3)
    expect(
      removedReactions.some(
        (r) => r.messageId === 'om_fb_steer' && r.reactionId === queuedReaction!.reactionId,
      ),
    ).toBe(true)
  })

  it('steers native DSH ReactLoopAgent via agent.steer() while running', async () => {
    const h = createSteerHarness({ agentMode: 'native' })
    const { transport } = makeFakeTransport()

    h.store.upsertBot({
      id: 'bot1',
      name: 'Bot',
      larkAppId: 'cli_test',
      larkAppSecret: 'sec_test',
      defaultWorkingDir: h.dir,
      groupAccessMode: 'all_joined',
      useInteractiveCard: false,
      cotEnabled: false,
    })
    const handleInbound = h.manager.inbound.handleInbound.bind(h.manager.inbound)

    const t1Start = h.waitForNextTurnStart()
    const p1 = handleInbound('bot1', transport, makeGroupMsg({ messageId: 'om_nat_1' }))
    await t1Start

    await handleInbound(
      'bot1',
      transport,
      makeGroupMsg({
        messageId: 'om_nat_steer',
        rootId: 'om_nat_1',
        threadId: 'omt_nat',
        mentions: [],
        text: '/steer 原生引擎补充',
      }),
    )
    expect(h.steeredPrompts).toHaveLength(1)
    expect(h.steeredPrompts[0]).toBe('原生引擎补充')

    h.finishNextTurn('原生引擎已完成')
    await p1
  })

  it('includes an unseen quoted message cleanly as plain blockquote on mid-turn steer without XML wrappers', async () => {
    const h = createSteerHarness()
    const { transport } = makeFakeTransport()
    transport.getMessageDetail = vi.fn().mockResolvedValue({
      messageId: 'om_unseen_quote',
      msgType: 'text',
      senderName: 'Alex Chen',
      senderType: 'user',
      text: '深色模式底色用 #121212',
      imageKeys: [],
      resources: [],
    })

    h.store.upsertBot({
      id: 'bot1',
      name: 'Bot',
      larkAppId: 'cli_test',
      larkAppSecret: 'sec_test',
      defaultWorkingDir: h.dir,
      groupAccessMode: 'all_joined',
      useInteractiveCard: false,
      cotEnabled: false,
    })
    const handleInbound = h.manager.inbound.handleInbound.bind(h.manager.inbound)

    const t1Start = h.waitForNextTurnStart()
    const p1 = handleInbound('bot1', transport, makeGroupMsg({ messageId: 'om_q_steer_root' }))
    await t1Start

    await handleInbound(
      'bot1',
      transport,
      makeGroupMsg({
        messageId: 'om_q_steer_child',
        rootId: 'om_q_steer_root',
        parentId: 'om_unseen_quote',
        threadId: 'omt_q_steer',
        mentions: [],
        text: '/steer 黑、暖白两种背景都看下',
      }),
    )

    expect(h.steeredPrompts).toHaveLength(1)
    expect(h.steeredPrompts[0]).toBe('> Alex Chen: 深色模式底色用 #121212\n\n黑、暖白两种背景都看下')
    expect(h.steeredPrompts[0]).not.toContain('<system_reminder>')
    expect(h.steeredPrompts[0]).not.toContain('<lark_context')
    expect(h.steeredPrompts[0]).not.toContain('<user_message>')

    h.finishNextTurn('已补充两种背景')
    await p1
  })

  it('returns fallback instead of invoking native inbox steer on a legacy ExternalAgent lacking trySteerActiveTurn', async () => {
    const steerSpy = vi.fn()
    const legacyExternalAgent = {
      status: 'running',
      disposeExternal: vi.fn(),
      steer: steerSpy,
      inbox: { nextStep: [], remove: vi.fn() },
    }
    const msg = {
      id: 'msg-legacy-1',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: '补充信息' }],
    } as unknown as UserMessage

    const outcome = await trySteerLiveAgent(
      legacyExternalAgent as unknown as Parameters<typeof trySteerLiveAgent>[0],
      msg,
    )
    expect(outcome).toBe('fallback')
    expect(steerSpy).not.toHaveBeenCalled()
  })

  it('clears ExecutingTurnContext cleanly after a steered turn completes (no stale context leak)', async () => {
    const h = createSteerHarness()
    const { transport } = makeFakeTransport()
    h.store.upsertBot({
      id: 'bot1',
      name: 'Bot',
      larkAppId: 'cli_test',
      larkAppSecret: 'sec_test',
      defaultWorkingDir: h.dir,
      groupAccessMode: 'all_joined',
      useInteractiveCard: false,
      cotEnabled: false,
    })

    const handleInbound = h.manager.inbound.handleInbound.bind(h.manager.inbound)
    const t1Start = h.waitForNextTurnStart()
    const p1 = handleInbound('bot1', transport, makeGroupMsg({ messageId: 'om_leak_root' }))
    await t1Start

    const sessionId = h.store.listBindings()[0]!.sessionId
    expect(h.manager.inbound.getExecutingTurnContext(sessionId)).toBeDefined()

    // Mid-turn steer taints the ExecutingTurnContext with a cloned record.
    await handleInbound(
      'bot1',
      transport,
      makeGroupMsg({
        messageId: 'om_leak_steer',
        rootId: 'om_leak_root',
        threadId: 'omt_leak_1',
        senderOpenId: 'ou_user_2',
        mentions: [],
        text: '/steer 补充一条排查条件',
      }),
    )
    expect(h.steeredPrompts).toHaveLength(1)
    expect(h.manager.inbound.getExecutingTurnContext(sessionId)?.batchSenderOpenIds).toEqual([
      'ou_alex',
      'ou_user_2',
    ])

    h.finishNextTurn('排查已完成')
    await p1

    // Even after cloning/tainting during steer, teardown MUST delete the executing context.
    expect(h.manager.inbound.getExecutingTurnContext(sessionId)).toBeUndefined()
    await h.manager.stop()
    h.store.close()
  })

  it('forbids silencing an active-thread turn after explicit /steer and clears stale silence on auto-steer', async () => {
    const h = createSteerHarness()
    const { transport, sentReplies } = makeFakeTransport()
    h.store.upsertBot({
      id: 'bot1',
      name: 'Bot',
      larkAppId: 'cli_test',
      larkAppSecret: 'sec_test',
      defaultWorkingDir: h.dir,
      groupAccessMode: 'all_joined',
      autoSteerRunningTurn: true,
      useInteractiveCard: false,
      cotEnabled: false,
    })
    h.store.upsertGroup({
      botId: 'bot1',
      chatId: 'oc_team',
      chatName: '测试群',
      enabled: true,
    })

    const handleInbound = h.manager.inbound.handleInbound.bind(h.manager.inbound)

    // Seed active thread with initial mention.
    const seedStart = h.waitForNextTurnStart()
    const seedP = handleInbound('bot1', transport, makeGroupMsg({ messageId: 'om_st_root' }))
    await seedStart
    h.finishNextTurn('已开启话题')
    await seedP

    const sessionId = h.store.listBindings()[0]!.sessionId

    // Case A: Active-thread turn receives explicit `/steer` -> subsequent `workmate silence` MUST be rejected
    // and `<no_reply/>` MUST NOT silently drop the reply.
    const tAStart = h.waitForNextTurnStart()
    const tAP = handleInbound(
      'bot1',
      transport,
      makeGroupMsg({
        messageId: 'om_st_active_a',
        rootId: 'om_st_root',
        threadId: 'omt_st_1',
        mentions: [],
        text: '我看下日志',
      }),
    )
    await tAStart

    await handleInbound(
      'bot1',
      transport,
      makeGroupMsg({
        messageId: 'om_st_explicit_steer',
        rootId: 'om_st_root',
        threadId: 'omt_st_1',
        mentions: [],
        text: '/steer 顺便把结论直接发群里',
      }),
    )
    const deniedAfterSteer = h.manager.agentSilenceTurn({
      sessionId,
      reason: '尝试静默被 /steer 补充的活跃话题轮次',
    })
    expect(deniedAfterSteer.silenced).toBe(false)

    h.finishNextTurn('已整理结论并发送')
    await tAP
    expect(sentReplies.map((r) => r.text)).toEqual(['已开启话题', '已整理结论并发送'])

    // Case B: Active-thread turn already called `workmate silence`, then receives a new auto-steered
    // active-thread follow-up before `turn/end` -> stale silence MUST be cleared so the reply is delivered.
    const tBStart = h.waitForNextTurnStart()
    const tBP = handleInbound(
      'bot1',
      transport,
      makeGroupMsg({
        messageId: 'om_st_active_b',
        rootId: 'om_st_root',
        threadId: 'omt_st_1',
        mentions: [],
        text: '同事间旁白',
      }),
    )
    await tBStart

    const preSteerSilence = h.manager.agentSilenceTurn({
      sessionId,
      reason: '旁白无需回复',
    })
    expect(preSteerSilence.silenced).toBe(true)

    await handleInbound(
      'bot1',
      transport,
      makeGroupMsg({
        messageId: 'om_st_auto_followup',
        rootId: 'om_st_root',
        threadId: 'omt_st_1',
        mentions: [],
        text: '改吧',
      }),
    )
    h.finishNextTurn('已按新指令完成修改')
    await tBP

    expect(sentReplies.map((r) => r.text)).toEqual([
      '已开启话题',
      '已整理结论并发送',
      '已按新指令完成修改',
    ])

    await h.manager.stop()
    h.store.close()
  })

  it('records lifecycle audit, swaps reaction to OneSecond, and sends notice when explicit /steer is deferred by cross-sender isolation', async () => {
    const recordEvent = vi.fn()
    const persistActiveTurn = vi.fn()
    const recordSentLarkMessage = vi.fn()
    const trySteerActiveTurn = vi.fn(async () => 'steered' as const)
    const { transport, sentReplies, addedReactions, removedReactions } = makeFakeTransport()

    const executingTurnBySession = new Map([
      [
        'sess-iso-1',
        {
          executionId: 'exec-1',
          botId: 'bot1',
          chatId: 'oc_team',
          trigger: 'mention',
          senderOpenId: 'ou_alice',
          senderUnionId: 'on_alice',
          senderType: 'user' as const,
          batchAllHuman: true,
          batchSenderOpenIds: ['ou_alice'],
          batchSenderUnionIds: ['on_alice'],
        },
      ],
    ])
    const activeTurn = {
      id: 'pt-bob-1',
      settled: false,
      reactionRemoved: false,
      reactionId: 'rx_initial_onit',
    }
    const registry = {
      executingTurnBySession,
      activeTurns: new Map([['pt-bob-1', activeTurn]]),
      persistActiveTurn,
    } as never
    const host = {
      identity: {
        getConfig: () => ({ enabled: true, splitBatchBySender: true }),
        resolveCanonicalMemberId: ({ unionId, openId }: { unionId?: string; openId?: string }) => ({
          unionId: unionId ?? openId,
        }),
      },
      sessions: { getActor: vi.fn(() => ({ state: 'running' })) },
      store: { recordEvent },
      isDisposed: () => false,
    } as never
    const hydrator = {
      buildMidTurnSteerContent: vi.fn(),
      recordSentLarkMessage,
    } as never
    const bot = { id: 'bot1', name: 'Bot', larkAppId: 'cli_test' } as never
    const acquired = {
      sessionId: 'sess-iso-1',
      isNew: false,
      agent: { status: 'running', session: { id: 'sess-iso-1' }, trySteerActiveTurn },
    } as never
    const baseDecision = {
      action: 'agent' as const,
      trigger: 'active-thread' as const,
      routeKey: 'cli_test:oc_team:om_root',
      replyMode: 'new-topic' as const,
      sessionMode: 'thread' as const,
      workingDir: '/Users/demo/project',
      workspaceName: 'project',
      agentPreset: 'agy',
      receivedReactionEmoji: 'OnIt',
      turnReminders: [],
      userText: '补充一条核查条件',
      promptText: '补充一条核查条件',
      useCard: false,
      sendIntermediateMessages: false,
      allowSilentEmptyReply: false,
      autoCloseAfterCompletion: false,
    }

    // 1. Explicit cross-sender /steer inside native thread -> lifecycle audit + OneSecond reaction + persisted reactionId + thread notice
    const bobThreadMsg = makeGroupMsg({
      messageId: 'om_bob_steer',
      rootId: 'om_root',
      threadId: 'omt_1',
      senderOpenId: 'ou_bob',
      senderUnionId: 'on_bob',
      mentions: [],
      text: '/steer 补充一条核查条件',
    })
    const steered = await attemptMidTurnSteer({
      host,
      registry,
      hydrator,
      bot,
      transport,
      msg: bobThreadMsg,
      decision: { ...baseDecision, steerMode: 'explicit' },
      acquired,
      selfItem: { traceId: 'tr_bob', msg: bobThreadMsg, decision: baseDecision } as never,
      activeTurn: activeTurn as never,
      resolvedChatName: '示例群',
      isRecovery: false,
    })
    expect(steered).toBe(false)
    expect(trySteerActiveTurn).not.toHaveBeenCalled()
    expect(recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'lifecycle',
        sessionId: 'sess-iso-1',
        traceId: 'tr_bob',
        summary: expect.stringContaining('中途补充（/steer）已转排队：跨成员身份隔离'),
      }),
    )
    expect(removedReactions).toEqual([{ messageId: 'om_bob_steer', reactionId: 'rx_initial_onit' }])
    expect(addedReactions).toEqual([
      { messageId: 'om_bob_steer', emoji: STEER_QUEUED_REACTION_EMOJI, reactionId: 'rx_1' },
    ])
    expect(activeTurn.reactionId).toBe('rx_1')
    expect(persistActiveTurn).toHaveBeenCalledWith(activeTurn)
    expect(sentReplies).toHaveLength(1)
    expect(sentReplies[0]).toMatchObject({
      chatId: 'oc_team',
      replyToMessageId: 'om_bob_steer',
      replyMode: 'new-topic',
      text: expect.stringContaining('/stop'),
    })
    expect(recordSentLarkMessage).toHaveBeenCalledWith('sess-iso-1', { id: 'sess-iso-1' }, 'om_reply_1')

    // 2. Main-stream quote (no threadId) with new-topic replyMode -> downgrades notice to 'reply' to avoid forking an extra topic
    const mainStreamMsg = makeGroupMsg({
      messageId: 'om_bob_quote',
      rootId: 'om_root',
      senderOpenId: 'ou_bob',
      senderUnionId: 'on_bob',
      text: '@Bot /steer 补充一下',
    })
    await attemptMidTurnSteer({
      host,
      registry,
      hydrator,
      bot,
      transport,
      msg: mainStreamMsg,
      decision: { ...baseDecision, steerMode: 'explicit' },
      acquired,
      selfItem: { traceId: 'tr_bob_q', msg: mainStreamMsg, decision: baseDecision } as never,
      activeTurn: { id: 'pt-other', settled: false, reactionRemoved: false } as never,
      isRecovery: false,
    })
    expect(sentReplies[1]?.replyMode).toBe('reply')

    // 3. Auto-steer cross-sender deferral stays completely silent (no audit spam, no reaction swap, no reply)
    recordEvent.mockClear()
    const reactionsBeforeAuto = addedReactions.length
    const repliesBeforeAuto = sentReplies.length
    const autoSteered = await attemptMidTurnSteer({
      host,
      registry,
      hydrator,
      bot,
      transport,
      msg: bobThreadMsg,
      decision: { ...baseDecision, steerMode: 'auto' },
      acquired,
      selfItem: { traceId: 'tr_bob_auto', msg: bobThreadMsg, decision: baseDecision } as never,
      activeTurn: { id: 'pt-auto', settled: false, reactionRemoved: false } as never,
      isRecovery: false,
    })
    expect(autoSteered).toBe(false)
    expect(recordEvent).not.toHaveBeenCalled()
    expect(addedReactions).toHaveLength(reactionsBeforeAuto)
    expect(sentReplies).toHaveLength(repliesBeforeAuto)

    // 4. Settled race while addReaction('OneSecond') is in flight -> immediately cleans up orphan reaction & skips notice
    const raceTurn = { id: 'pt-race', settled: false, reactionRemoved: false, reactionId: 'rx_race_old' }
    const raceRemoved: string[] = []
    const raceSendReply = vi.fn()
    const raceTransport = {
      removeReaction: vi.fn(async (_msgId: string, rxId: string) => {
        raceRemoved.push(rxId)
      }),
      addReaction: vi.fn(async () => {
        raceTurn.settled = true
        return 'rx_race_orphan'
      }),
      sendReply: raceSendReply,
    } as unknown as LarkBotTransport
    await attemptMidTurnSteer({
      host,
      registry,
      hydrator,
      bot,
      transport: raceTransport,
      msg: bobThreadMsg,
      decision: { ...baseDecision, steerMode: 'explicit' },
      acquired,
      selfItem: { traceId: 'tr_race', msg: bobThreadMsg, decision: baseDecision } as never,
      activeTurn: raceTurn as never,
      isRecovery: false,
    })
    expect(raceRemoved).toEqual(['rx_race_old', 'rx_race_orphan'])
    expect(raceSendReply).not.toHaveBeenCalled()

    // 5. Running actor without ExecutingTurnContext -> records turn_not_steerable lifecycle event without text notice spam
    recordEvent.mockClear()
    const repliesBeforeNotSteerable = sentReplies.length
    executingTurnBySession.clear()
    await attemptMidTurnSteer({
      host,
      registry,
      hydrator,
      bot,
      transport,
      msg: bobThreadMsg,
      decision: { ...baseDecision, steerMode: 'explicit' },
      acquired,
      selfItem: { traceId: 'tr_ns', msg: bobThreadMsg, decision: baseDecision } as never,
      activeTurn: { id: 'pt-ns', settled: false, reactionRemoved: false } as never,
      isRecovery: false,
    })
    expect(recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'lifecycle',
        summary: '中途补充（/steer）已转排队：当前轮次暂不可中途注入',
      }),
    )
    expect(sentReplies).toHaveLength(repliesBeforeNotSteerable)
  })
})
