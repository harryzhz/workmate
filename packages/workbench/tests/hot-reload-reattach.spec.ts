import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { InboundLarkMessage, LarkBotTransport } from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  LarkBridgeManager,
  LarkBridgeStore,
  markBridgeHotReloadSwap,
  resetGlobalHotReloadHandoffForTest,
  resolveHostAgentPresets,
  resolveHostAgents,
  stashDetachedAgentHandle,
  sweepUnclaimedDetachedHandles,
} from '../src/index.js'
import {
  deliverRecoveredCompletedTurn,
  runLiveTurnReattach,
} from '../src/inbound/recovery-live-reattach.js'
import { UNEXPECTED_SILENT_SENTINEL_FALLBACK } from '../src/inbound/reply-delivery.js'
import type { InboundPayloadHydrator } from '../src/inbound/payload-hydrator.js'
import type { InboundPipelineHost } from '../src/inbound/turn-state-registry.js'
import type { LarkPendingTurn } from '../src/types.js'
import { loopbackCliEnv } from './loopback-cli-env.js'

const execFileAsync = promisify(execFile)
const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const CLI_ENTRY_PATH = resolve(THIS_DIR, '../../cli/bin/workmate.mjs')

const tempDirs: string[] = []

function makeTempDir(prefix = 'dsh-lark-reattach-'): string {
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

function makeMsg(overrides: Partial<InboundLarkMessage> = {}): InboundLarkMessage {
  return {
    botId: 'bot-hot',
    larkAppId: 'cli_hot_1',
    botOpenId: 'ou_bot_hot',
    messageId: 'om_hot_1',
    chatId: 'oc_hot_group',
    chatType: 'group',
    msgType: 'text',
    senderOpenId: 'ou_alice',
    senderType: 'user',
    text: '@_bot 帮我跑个长任务',
    rawContent: '{}',
    mentions: [{ key: '@_bot', openId: 'ou_bot_hot', name: 'HotBot' }],
    imageKeys: [],
    createTimeMs: Date.now(),
    ...overrides,
  }
}

interface ControllableLiveTurn {
  readonly sessionId: string
  readonly turn: number
  readonly userMessageId?: string
  readonly emitIntermediate: (text: string) => void
  readonly emitReasoning: (text: string) => void
  readonly emitToolCall: (callId: string, name: string, args: unknown) => void
  readonly emitToolResult: (callId: string, text: string, isError?: boolean) => void
  readonly emitSilenceToolCall: () => void
  readonly complete: (finalText: string) => void
}

function createPersistentHostFixture() {
  const listeners = new Set<(session: Session, event: SessionEvent) => void>()
  const liveAgents = new Map<
    string,
    {
      agent: Agent & { status: string; followup: (msg: unknown) => void }
      events: SessionEvent[]
      disposeSpy: ReturnType<typeof vi.fn>
      cancelSpy: ReturnType<typeof vi.fn>
      followupCalls: number
      originalFollowup: (msg: unknown) => void
    }
  >()
  const submittedPrompts: Array<{ readonly sessionId: string; readonly turn: number; readonly text: string }> = []
  const liveTurns: ControllableLiveTurn[] = []
  let seqCounter = 0

  const emitEvent = (session: Session, event: SessionEvent) => {
    const entry = liveAgents.get(String(session.id))
    if (entry) entry.events.push(event)
    for (const fn of [...listeners]) {
      fn(session, event)
    }
  }

  const createAgentRecord = (sessionId: string, cwd: string, agentPreset: string): AgentHandle => {
    const events: SessionEvent[] = []
    let turnCounter = 0
    const session = {
      id: sessionId,
      header: { cwd, agentPreset },
      snapshotEvents: () => [...events],
    } as unknown as Session

    const cancelSpy = vi.fn()
    const disposeSpy = vi.fn(async () => {
      liveAgents.delete(sessionId)
    })

    const record: {
      agent: Agent & { status: string; followup: (msg: unknown) => void }
      events: SessionEvent[]
      disposeSpy: ReturnType<typeof vi.fn>
      cancelSpy: ReturnType<typeof vi.fn>
      followupCalls: number
      originalFollowup: (msg: unknown) => void
    } = {
      agent: undefined as unknown as Agent & { status: string; followup: (msg: unknown) => void },
      events,
      disposeSpy,
      cancelSpy,
      followupCalls: 0,
      originalFollowup: () => {},
    }

    const baseFollowup = (rawMsg: unknown) => {
      const userMsg = rawMsg as { id?: string; content?: Array<{ type: string; text?: string }> }
      record.followupCalls += 1
      record.agent.status = 'running'
      const turn = ++turnCounter
      const text = (userMsg.content ?? []).map((b) => b.text ?? '').join('\n')
      submittedPrompts.push({ sessionId, turn, text })

      emitEvent(session, {
        type: 'turn/start',
        seq: ++seqCounter,
        time: Date.now(),
        data: { turn },
      } as unknown as SessionEvent)
      emitEvent(session, {
        type: 'user/message',
        seq: ++seqCounter,
        time: Date.now(),
        data: {
          id: userMsg.id,
          turn,
          content: userMsg.content ?? [],
        },
      } as unknown as SessionEvent)

      liveTurns.push({
        sessionId,
        turn,
        ...(userMsg.id ? { userMessageId: userMsg.id } : {}),
        emitIntermediate: (stepText: string) => {
          emitEvent(session, {
            type: 'assistant/message',
            seq: ++seqCounter,
            time: Date.now(),
            data: {
              turn,
              message: {
                role: 'assistant',
                content: [
                  { type: 'text', text: stepText },
                  { type: 'tool-call', id: `tc_${seqCounter}`, name: 'bash', arguments: '{}' },
                ],
              },
            },
          } as unknown as SessionEvent)
        },
        emitReasoning: (text: string) => {
          emitEvent(session, {
            type: 'assistant/message',
            seq: ++seqCounter,
            time: Date.now(),
            data: {
              turn,
              message: {
                role: 'assistant',
                content: [{ type: 'reasoning', text }],
              },
            },
          } as unknown as SessionEvent)
        },
        emitToolCall: (callId: string, name: string, args: unknown) => {
          emitEvent(session, {
            type: 'tool/call',
            seq: ++seqCounter,
            time: Date.now(),
            data: {
              turn,
              callId,
              name,
              arguments: typeof args === 'string' ? args : JSON.stringify(args),
            },
          } as unknown as SessionEvent)
        },
        emitToolResult: (callId: string, text: string, isError = false) => {
          emitEvent(session, {
            type: 'tool/result',
            seq: ++seqCounter,
            time: Date.now(),
            data: {
              turn,
              message: {
                role: 'tool',
                toolCallId: callId,
                isError,
                content: [{ type: 'text', text }],
              },
            },
          } as unknown as SessionEvent)
        },
        emitSilenceToolCall: () => {
          emitEvent(session, {
            type: 'tool/call',
            seq: ++seqCounter,
            time: Date.now(),
            data: {
              turn,
              name: 'bash',
              arguments: JSON.stringify({ command: 'lark-bridge silence --reason "背景已闭环"' }),
            },
          } as unknown as SessionEvent)
        },
        complete: (finalText: string) => {
          if (finalText) {
            emitEvent(session, {
              type: 'assistant/message',
              seq: ++seqCounter,
              time: Date.now(),
              data: {
                turn,
                message: {
                  role: 'assistant',
                  content: [{ type: 'text', text: finalText }],
                },
              },
            } as unknown as SessionEvent)
          }
          record.agent.status = 'idle'
          emitEvent(session, {
            type: 'turn/end',
            seq: ++seqCounter,
            time: Date.now(),
            data: { turn, reason: { kind: 'completed' } },
          } as unknown as SessionEvent)
        },
      })
    }

    record.originalFollowup = baseFollowup
    record.agent = {
      id: sessionId,
      session,
      status: 'idle',
      inbox: { hasPending: false },
      followup: baseFollowup,
      cancel: cancelSpy,
      whenIdle: async () => {},
    } as unknown as Agent & { status: string; followup: (msg: unknown) => void }

    liveAgents.set(sessionId, record)
    return {
      agent: record.agent,
      dispose: disposeSpy,
    }
  }

  const agentsApi = {
    get: (id: string) => liveAgents.get(String(id))?.agent,
    list: () => [...liveAgents.values()].map((e) => e.agent),
    create: async (opts: { sessionId: string; meta: { cwd: string; agentPreset: string } }) =>
      createAgentRecord(String(opts.sessionId), opts.meta.cwd, opts.meta.agentPreset),
    resume: async (opts: { resumeSessionId: string }) => {
      const existing = liveAgents.get(String(opts.resumeSessionId))
      if (existing) {
        return { agent: existing.agent, dispose: existing.disposeSpy }
      }
      return createAgentRecord(String(opts.resumeSessionId), '/Users/demo/project', 'standard')
    },
  }

  const makePluginCtx = () => {
    const localListeners = new Set<(session: Session, event: SessionEvent) => void>()
    const localDisposers: Array<() => void> = []
    const ctx = {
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
              id: 'ws-hot',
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
        if (typeof cleanup === 'function') localDisposers.push(cleanup)
        return () => {
          if (typeof cleanup === 'function') {
            const idx = localDisposers.indexOf(cleanup)
            if (idx >= 0) localDisposers.splice(idx, 1)
          }
        }
      },
      on: (name: string, fn: (session: Session, event: SessionEvent) => void) => {
        if (name === 'session/event') {
          listeners.add(fn)
          localListeners.add(fn)
        }
        return () => {
          listeners.delete(fn)
          localListeners.delete(fn)
        }
      },
      llm: {
        listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
        listConfigurableProviders: () => [
          { provider: 'deepseek', displayName: 'DeepSeek', settingsNs: 'llm-deepseek', settingsPath: [] },
        ],
        listModels: async () => [{ provider: 'deepseek', id: 'deepseek-chat', name: 'DeepSeek Chat' }],
        resolveModelInfo: async (provider: string, model: string) => ({ provider, id: model, name: model }),
      },
      sessions: {
        get: (id: string) => liveAgents.get(String(id))?.agent.session,
      },
      agents: agentsApi,
      disposePluginFiber: () => {
        for (const fn of [...localListeners]) listeners.delete(fn)
        localListeners.clear()
        while (localDisposers.length > 0) {
          localDisposers.pop()?.()
        }
      },
    }
    return ctx as unknown as Context & { disposePluginFiber: () => void }
  }

  return {
    makePluginCtx,
    liveAgents,
    liveTurns,
    submittedPrompts,
  }
}

function makeMockTransport() {
  const sentReplies: Array<{
    chatId: string
    replyToMessageId?: string
    text?: string
    post?: { zh_cn?: { content?: Array<Array<{ tag?: string; text?: string }>> } }
    card?: unknown
  }> = []
  const removedReactions: Array<{ messageId: string; reactionId: string }> = []
  const createdCots: Array<Record<string, unknown>> = []
  const appendedCots: Array<{ cotId: string; messageId: string; events: readonly { event_type: string; content: string }[] }> = []
  const completedCots: Array<{ cotId: string; messageId: string; reason: 'done' | 'error' }> = []
  const transport = {
    state: { connected: true, botOpenId: 'ou_bot_hot', botName: 'HotBot' },
    addReaction: vi.fn(async (_message: string, emoji: string) => emoji === 'DONE' ? 'rx_done' : 'rx_hot_1'),
    removeReaction: vi.fn(async (messageId: string, reactionId: string) => {
      removedReactions.push({ messageId, reactionId })
    }),
    sendReply: vi.fn(
      async (input: {
        chatId: string
        replyToMessageId?: string
        text?: string
        post?: { zh_cn?: { content?: Array<Array<{ tag?: string; text?: string }>> } }
        card?: unknown
      }) => {
        sentReplies.push(input)
        return { messageId: `om_reply_${sentReplies.length}`, rootId: input.replyToMessageId }
      },
    ),
    createCotMessage: vi.fn(async (opts: Record<string, unknown>) => {
      createdCots.push(opts)
      return { cotId: `cot_hot_${createdCots.length}`, messageId: `om_cot_hot_${createdCots.length}` }
    }),
    appendCotEvents: vi.fn(
      async (
        cotId: string,
        messageId: string,
        events: readonly { event_type: string; content: string }[],
      ) => {
        appendedCots.push({ cotId, messageId, events })
        return { alreadyTerminal: false }
      },
    ),
    completeCotMessage: vi.fn(async (cotId: string, messageId: string, reason: 'done' | 'error') => {
      completedCots.push({ cotId, messageId, reason })
      return { alreadyTerminal: false }
    }),
    getCachedUserProfile: vi.fn(() => undefined),
    resolveUserSummary: vi.fn(async (openId: string) => ({ openId, name: 'Alice' })),
    stop: vi.fn(async () => {}),
    start: vi.fn(async () => {}),
    pauseInbound: vi.fn(async () => {}),
    resumeInbound: vi.fn(async () => {}),
  } as unknown as LarkBotTransport
  return { transport, sentReplies, removedReactions, createdCots, appendedCots, completedCots }
}

function seedBot(store: LarkBridgeStore, workDir: string) {
  store.upsertBot({
    id: 'bot-hot',
    name: 'HotBot',
    enabled: true,
    larkAppId: 'cli_hot_1',
    larkAppSecret: 'sec_hot_value',
    defaultWorkingDir: workDir,
    agentPreset: 'standard',
    provider: 'deepseek',
    model: 'deepseek-chat',
    useInteractiveCard: false,
    sendIntermediateMessages: true,
    router: {
      enabled: false,
      provider: 'deepseek',
      model: 'deepseek-chat',
      scope: 'passive_only',
      timeoutMs: 5000,
      recentMessageCount: 6,
      contextTtlMinutes: 30,
      includeLastReply: true,
      coalesceQueuedMessages: true,
    },
  })
  store.upsertGroup({
    botId: 'bot-hot',
    chatId: 'oc_hot_group',
    chatName: '热更新测试群',
    enabled: true,
    replyMode: 'reply',
    sessionMode: 'thread',
    intermediateMessages: 'on',
  })
}

async function waitUntil(pred: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pred()) return
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error('Timed out waiting for condition')
}

describe('Seamless hot-reload agent preservation & live turn reattach', () => {
  it('binds agents resolved via resolveHostAgents() to Cordis root fiber so plugin HMR disposal never tears down live agents', async () => {
    class MockAgentsService extends Service {
      constructor(ctx: Context) {
        super(ctx, 'agents')
      }
      create() {
        let disposed = false
        const unfollow = this.ctx.effect(() => () => {
          disposed = true
        })
        return {
          isDisposed: () => disposed,
          dispose: async () => {
            await unfollow()
          },
        }
      }
    }

    const root = new Context()
    await root.plugin(MockAgentsService).await()

    let childOwnedHandle!: { isDisposed: () => boolean; dispose: () => Promise<void> }
    let rootOwnedHandle!: { isDisposed: () => boolean; dispose: () => Promise<void> }

    const pluginFork = root.plugin({
      name: 'bridge-hmr-sim',
      inject: ['agents'],
      apply(ctx) {
        childOwnedHandle = (ctx.agents as unknown as MockAgentsService).create()
        rootOwnedHandle = (resolveHostAgents(ctx) as unknown as MockAgentsService).create()
      },
    })
    await pluginFork.await()

    // Unloading the bridge plugin tears down child-owned handles, but preserves root-owned handles.
    await pluginFork.dispose()
    expect(childOwnedHandle.isDisposed()).toBe(true)
    expect(rootOwnedHandle.isDisposed()).toBe(false)

    // Host process shutdown still cleans up root-owned handles automatically.
    await root.fiber.dispose()
    expect(rootOwnedHandle.isDisposed()).toBe(true)
  })

  it('binds agentPresets resolved via resolveHostAgentPresets() to Cordis root fiber across plugin disposal', async () => {
    class MockAgentPresetsService extends Service {
      constructor(ctx: Context) {
        super(ctx, 'agentPresets')
      }
      mount() {
        let disposed = false
        this.ctx.effect(() => () => {
          disposed = true
        })
        return { isDisposed: () => disposed }
      }
    }

    const root = new Context()
    await root.plugin(MockAgentPresetsService).await()

    let rootMountedPreset!: { isDisposed: () => boolean }
    const pluginFork = root.plugin({
      name: 'bridge-presets-hmr-sim',
      apply(ctx) {
        const presets = resolveHostAgentPresets<MockAgentPresetsService>(ctx)
        expect(presets).toBeDefined()
        rootMountedPreset = presets!.mount()
      },
    })
    await pluginFork.await()

    await pluginFork.dispose()
    expect(rootMountedPreset.isDisposed()).toBe(false)

    await root.fiber.dispose()
    expect(rootMountedPreset.isDisposed()).toBe(true)
  })

  it('resolves root context via Symbol.for("cordis.root") on Cordis 4.2 without touching strict-injected ctx.root', () => {
    const CORDIS_ROOT_SYMBOL = Symbol.for('cordis.root')
    const rootAgents = { create: vi.fn(), get: vi.fn() }
    const childAgents = { create: vi.fn(), get: vi.fn() }
    const rootPresets = { mount: vi.fn() }
    const childPresets = { mount: vi.fn() }

    const rootCtx = {
      get: vi.fn((name: string) => {
        if (name === 'agents') return rootAgents
        if (name === 'agentPresets') return rootPresets
        return undefined
      }),
    }

    // Simulate Cordis 4.2.0-alpha.1 strict inject proxy:
    // - `ctx[Context.root]` (Symbol.for('cordis.root')) returns the root context
    // - `'root' in ctx` is false, and reading `ctx.root` throws without inject
    const cordis42Target: Record<PropertyKey, unknown> = {
      [CORDIS_ROOT_SYMBOL]: rootCtx,
      agents: childAgents,
      get: (name: string) => (name === 'agentPresets' ? childPresets : undefined),
    }
    const cordis42Ctx = new Proxy(cordis42Target, {
      has(target, prop) {
        return Reflect.has(target, prop)
      },
      get(target, prop, receiver) {
        if (typeof prop === 'symbol' || Reflect.has(target, prop)) {
          return Reflect.get(target, prop, receiver)
        }
        throw new Error(`cannot get property "${String(prop)}" without inject`)
      },
    }) as unknown as Context

    expect(resolveHostAgents(cordis42Ctx)).toBe(rootAgents)
    expect(resolveHostAgentPresets(cordis42Ctx)).toBe(rootPresets)

    // When a strict proxy omits `Symbol.for('cordis.root')` as well as `'root'`,
    // both helpers must fall back cleanly instead of throwing `without inject`.
    const strictNoRootTarget: Record<PropertyKey, unknown> = {
      agents: childAgents,
      get: (name: string) => (name === 'agentPresets' ? childPresets : undefined),
    }
    const strictNoRootCtx = new Proxy(strictNoRootTarget, {
      has(target, prop) {
        return Reflect.has(target, prop)
      },
      get(target, prop, receiver) {
        if (typeof prop === 'symbol' || Reflect.has(target, prop)) {
          return Reflect.get(target, prop, receiver)
        }
        throw new Error(`cannot get property "${String(prop)}" without inject`)
      },
    }) as unknown as Context

    expect(resolveHostAgents(strictNoRootCtx)).toBe(childAgents)
    expect(resolveHostAgentPresets(strictNoRootCtx)).toBe(childPresets)
  })

  it('keeps running agent alive across bridge hot-reload, skips already-sent progress, flushes gap progress, and finishes with zero prompt replay', async () => {
    const dir = makeTempDir('dsh-hot-live-')
    const fixture = createPersistentHostFixture()

    // === Generation 1 ===
    const storeV1 = new LarkBridgeStore(dir)
    seedBot(storeV1, dir)
    const ctxV1 = fixture.makePluginCtx()
    const tV1 = makeMockTransport()
    const mgrV1 = new LarkBridgeManager(
      ctxV1,
      {
        dataDir: dir,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      storeV1,
    )
    mgrV1.connections.transports.set('bot-hot', {
      config: storeV1.getBot('bot-hot')!,
      transport: tV1.transport,
    })

    const turnPromiseV1 = mgrV1.inbound.handleInbound('bot-hot', tV1.transport, makeMsg())
    await waitUntil(() => fixture.liveTurns.length === 1)
    const liveTurn = fixture.liveTurns[0]!

    // Emit progress #1 BEFORE hot-reload
    liveTurn.emitIntermediate('进度 1：开始分析代码')
    await waitUntil(() => tV1.sentReplies.length === 1)
    expect(tV1.sentReplies[0]?.text).toBe('进度 1：开始分析代码')

    // Trigger bridge hot-reload swap & stop v1
    markBridgeHotReloadSwap(dir, 'upd_seamless_1')
    await mgrV1.stop()
    ctxV1.disposePluginFiber()
    await turnPromiseV1
    storeV1.close()

    // Verify agent stayed 100% alive, was NEVER cancelled or disposed, reaction stayed intact,
    // and ScheduleNotifier restored original agent.followup without retaining v1 closure.
    const liveEntry = fixture.liveAgents.get(liveTurn.sessionId)!
    expect(liveEntry).toBeDefined()
    expect(liveEntry.cancelSpy).not.toHaveBeenCalled()
    expect(liveEntry.disposeSpy).not.toHaveBeenCalled()
    expect(liveEntry.agent.followup).toBe(liveEntry.originalFollowup)
    expect(tV1.removedReactions).toHaveLength(0)

    // === Reload gap (v1 stopped, v2 not yet started) ===
    // Agent keeps executing in the background and emits progress #2 during the gap!
    liveTurn.emitIntermediate('进度 2：热更空窗期已完成编译')

    // === Generation 2 ===
    const storeV2 = new LarkBridgeStore(dir)
    const ctxV2 = fixture.makePluginCtx()
    const tV2 = makeMockTransport()
    const mgrV2 = new LarkBridgeManager(
      ctxV2,
      {
        dataDir: dir,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      storeV2,
    )
    mgrV2.connections.transports.set('bot-hot', {
      config: storeV2.getBot('bot-hot')!,
      transport: tV2.transport,
    })

    // Check persisted cursor in SQLite before recovery
    const persisted = storeV2.listPendingTurns()
    expect(persisted).toHaveLength(1)
    expect(persisted[0]?.interruptKind).toBe('hot_reload')
    expect(persisted[0]?.targetTurn).toBe(1)
    expect(persisted[0]?.intermediateSentCount).toBe(1)

    await mgrV2.inbound.recoverStalePendingTurns()

    // Gap progress #2 is flushed immediately, while progress #1 is NOT duplicated!
    await waitUntil(() => tV2.sentReplies.length === 1)
    expect(tV2.sentReplies[0]?.text).toBe('进度 2：热更空窗期已完成编译')
    expect(tV2.transport.addReaction).not.toHaveBeenCalledWith('om_hot_1', 'DONE')
    // Zero prompt replay: agent.followup was only ever called once!
    expect(liveEntry.followupCalls).toBe(1)
    expect(fixture.submittedPrompts).toHaveLength(1)

    // Meanwhile, a new inbound Feishu message arrives in the same thread while reattached turn 1 is still running.
    // SessionActor must serialize it behind turn 1 rather than preempting!
    const secondInbound = mgrV2.inbound.handleInbound(
      'bot-hot',
      tV2.transport,
      makeMsg({ messageId: 'om_hot_2', rootId: 'om_hot_1', text: '@HotBot 顺便看下第二项' }),
    )
    await new Promise((r) => setTimeout(r, 40))
    expect(liveEntry.followupCalls).toBe(1)

    // Agent emits live progress #3 and finishes turn 1
    liveTurn.emitIntermediate('进度 3：单测全部通过')
    liveTurn.complete('全部改造完成，结果正常！')

    await waitUntil(() => tV2.sentReplies.length === 3)
    expect(tV2.sentReplies.map((r) => r.text)).toEqual([
      '进度 2：热更空窗期已完成编译',
      '进度 3：单测全部通过',
      '全部改造完成，结果正常！',
    ])
    expect(tV2.sentReplies[0]?.post).toBeUndefined()
    expect(tV2.sentReplies[1]?.post).toBeUndefined()
    const recoveredFooterBlocks = tV2.sentReplies[2]?.post?.zh_cn?.content ?? []
    expect(recoveredFooterBlocks[1]?.[0]).toEqual({ tag: 'hr' })
    expect(recoveredFooterBlocks[2]?.[0]?.text).toMatch(/^> .*AI 可能出错/)
    // Turn 2 was queued during reattachment, so turn 1 must not flash DONE.
    expect(tV2.transport.addReaction).not.toHaveBeenCalledWith('om_hot_1', 'DONE')
    expect(storeV2.topicRepo.getTopic('oc_hot_group', 'om_hot_1')?.statusReactionId).toBe('rx_hot_1')
    expect(tV2.removedReactions).toEqual([])

    // Now the queued second message executes cleanly as turn 2
    await waitUntil(() => fixture.liveTurns.length === 2)
    expect(liveEntry.followupCalls).toBe(2)
    fixture.liveTurns[1]!.complete('第二项也看完了')
    await secondInbound
    expect(tV2.sentReplies.at(-1)?.text).toBe('第二项也看完了')
    expect(storeV2.topicRepo.getTopic('oc_hot_group', 'om_hot_1')?.statusReactionEmoji).toBe('DONE')
    expect(tV2.removedReactions.map((r) => r.messageId).sort()).toEqual(['om_hot_1', 'om_hot_2'])
    expect(storeV2.listPendingTurns()).toHaveLength(0)

    await mgrV2.stop()
    storeV2.close()
  })

  it('flushes gap progress and final reply when the live agent finishes completely during the hot-reload window', async () => {
    const dir = makeTempDir('dsh-hot-done-in-gap-')
    const fixture = createPersistentHostFixture()

    const storeV1 = new LarkBridgeStore(dir)
    seedBot(storeV1, dir)
    const ctxV1 = fixture.makePluginCtx()
    const tV1 = makeMockTransport()
    const mgrV1 = new LarkBridgeManager(
      ctxV1,
      {
        dataDir: dir,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      storeV1,
    )
    mgrV1.connections.transports.set('bot-hot', {
      config: storeV1.getBot('bot-hot')!,
      transport: tV1.transport,
    })

    const p1 = mgrV1.inbound.handleInbound('bot-hot', tV1.transport, makeMsg())
    await waitUntil(() => fixture.liveTurns.length === 1)
    const liveTurn = fixture.liveTurns[0]!
    liveTurn.emitIntermediate('进度 A（热更前已发）')
    await waitUntil(() => tV1.sentReplies.length === 1)

    markBridgeHotReloadSwap(dir, 'upd_gap_done')
    await mgrV1.stop()
    ctxV1.disposePluginFiber()
    await p1
    storeV1.close()

    // Turn emits progress B and finishes completely while bridge is unloaded
    liveTurn.emitIntermediate('进度 B（热更空窗产出）')
    liveTurn.complete('后台在热更新期间已顺利完成')

    const storeV2 = new LarkBridgeStore(dir)
    const ctxV2 = fixture.makePluginCtx()
    const tV2 = makeMockTransport()
    const mgrV2 = new LarkBridgeManager(
      ctxV2,
      {
        dataDir: dir,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      storeV2,
    )
    mgrV2.connections.transports.set('bot-hot', {
      config: storeV2.getBot('bot-hot')!,
      transport: tV2.transport,
    })

    await mgrV2.inbound.recoverStalePendingTurns()
    await mgrV2.inbound.waitForRecoveries()

    // Progress A is skipped, progress B + final reply are delivered, zero prompt replay!
    expect(tV2.sentReplies.map((r) => r.text)).toEqual([
      '进度 B（热更空窗产出）',
      '后台在热更新期间已顺利完成',
    ])
    expect(fixture.liveAgents.get(liveTurn.sessionId)?.followupCalls).toBe(1)
    expect(storeV2.topicRepo.getTopic('oc_hot_group', 'om_hot_1')).toMatchObject({
      status: 'done', statusReason: 'auto_done', statusReactionId: 'rx_done', statusReactionEmoji: 'DONE',
    })
    expect(tV2.removedReactions).toEqual([{ messageId: 'om_hot_1', reactionId: 'rx_hot_1' }])
    expect(storeV2.listPendingTurns()).toHaveLength(0)

    await mgrV2.stop()
    storeV2.close()
  })

  it('respects lark-bridge silence tool calls executed during the hot-reload gap and suppresses reply delivery', async () => {
    const dir = makeTempDir('dsh-hot-silence-')
    const fixture = createPersistentHostFixture()

    const storeV1 = new LarkBridgeStore(dir)
    seedBot(storeV1, dir)
    storeV1.upsertGroup({
      botId: 'bot-hot',
      chatId: 'oc_hot_group',
      chatName: '热更新测试群',
      enabled: true,
      replyMode: 'reply',
      sessionMode: 'thread',
      listener: {
        enabled: true,
        name: '观察监听',
        prompt: '必要时静默',
        allowSilentEmptyReply: true,
        sessionMode: 'thread',
      },
    })
    const ctxV1 = fixture.makePluginCtx()
    const tV1 = makeMockTransport()
    const mgrV1 = new LarkBridgeManager(
      ctxV1,
      {
        dataDir: dir,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      storeV1,
    )
    mgrV1.connections.transports.set('bot-hot', {
      config: storeV1.getBot('bot-hot')!,
      transport: tV1.transport,
    })

    const p1 = mgrV1.inbound.handleInbound(
      'bot-hot',
      tV1.transport,
      makeMsg({ text: '普通巡检消息', mentions: [] }),
    )
    await waitUntil(() => fixture.liveTurns.length === 1)
    const liveTurn = fixture.liveTurns[0]!

    markBridgeHotReloadSwap(dir, 'upd_silence')
    await mgrV1.stop()
    ctxV1.disposePluginFiber()
    await p1
    storeV1.close()

    // During reload gap, agent invokes `lark-bridge silence` and emits explanatory text
    liveTurn.emitSilenceToolCall()
    liveTurn.complete('已静默，无需打扰群聊。')

    const storeV2 = new LarkBridgeStore(dir)
    const ctxV2 = fixture.makePluginCtx()
    const tV2 = makeMockTransport()
    const mgrV2 = new LarkBridgeManager(
      ctxV2,
      {
        dataDir: dir,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      storeV2,
    )
    mgrV2.connections.transports.set('bot-hot', {
      config: storeV2.getBot('bot-hot')!,
      transport: tV2.transport,
    })

    await mgrV2.inbound.recoverStalePendingTurns()
    await mgrV2.inbound.waitForRecoveries()

    expect(tV2.sentReplies).toHaveLength(0)
    expect(storeV2.listPendingTurns()).toHaveLength(0)

    await mgrV2.stop()
    storeV2.close()
  })

  it('keeps the CoT bubble alive without Task failed across hot reload and clears stale pre-schedule silence', async () => {
    const dir = makeTempDir('dsh-hot-cot-schedule-')
    const fixture = createPersistentHostFixture()

    const storeV1 = new LarkBridgeStore(dir)
    seedBot(storeV1, dir)
    storeV1.upsertBot({
      ...storeV1.getBot('bot-hot')!,
      cotEnabled: true,
      sendIntermediateMessages: false,
      mentionTriggerMode: 'mention_and_active_thread',
    })
    const ctxV1 = fixture.makePluginCtx()
    const tV1 = makeMockTransport()
    const mgrV1 = new LarkBridgeManager(
      ctxV1,
      {
        dataDir: dir,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      storeV1,
    )
    mgrV1.connections.transports.set('bot-hot', {
      config: storeV1.getBot('bot-hot')!,
      transport: tV1.transport,
    })

    // Seed an active thread with an initial @mention turn
    const pSeed = mgrV1.inbound.handleInbound(
      'bot-hot',
      tV1.transport,
      makeMsg({ messageId: 'om_root_1', text: '@HotBot 开始优化' }),
    )
    await waitUntil(() => fixture.liveTurns.length === 1)
    fixture.liveTurns[0]!.complete('初始方案已就绪')
    await pSeed

    // Active-thread follow-up (unmentioned) where silence is permitted by control plane
    const p2 = mgrV1.inbound.handleInbound(
      'bot-hot',
      tV1.transport,
      makeMsg({
        messageId: 'om_followup_2',
        rootId: 'om_root_1',
        parentId: 'om_root_1',
        threadId: 'omt_hot_1',
        text: '继续跑完评测和压测',
        mentions: [],
      }),
    )
    await waitUntil(() => fixture.liveTurns.length === 2)
    const turn2 = fixture.liveTurns[1]!

    // Agent starts thinking (creates CoT bubble), then mistakenly calls workmate silence alongside schedule timer
    turn2.emitReasoning('正在执行代码修改与压测')
    await waitUntil(() => tV1.createdCots.length === 1)
    turn2.emitToolCall('c_sched_wait', 'schedule', { DurationSeconds: 120, Prompt: 'Check eval' })
    mgrV1.inbound.markSessionTurnSilent(turn2.sessionId, 'waiting for eval timer')
    turn2.emitToolCall('c_sil_wait', 'bash', {
      command: 'workmate silence --reason "waiting for eval timer"',
    })
    turn2.emitToolResult(
      'c_sil_wait',
      JSON.stringify({ output: '{"ok":true,"silenced":true,"reason":"waiting for eval timer"}', exit_code: 0 }),
    )
    // Timer wakes up the same turn -> stale silence invalidated before hot reload
    turn2.emitToolResult('c_sched_wait', 'completed')

    // Trigger lossless hot reload while Turn 2 is still running
    markBridgeHotReloadSwap(dir, 'upd_cot_handoff')
    await mgrV1.stop()
    ctxV1.disposePluginFiber()
    await p2
    storeV1.close()

    // V1 must NEVER mark the in-flight CoT bubble as `error` (Task failed) during hot reload
    expect(tV1.completedCots).toHaveLength(0)

    // Boot V2 and reattach live turn
    const storeV2 = new LarkBridgeStore(dir)
    const ctxV2 = fixture.makePluginCtx()
    const tV2 = makeMockTransport()
    const mgrV2 = new LarkBridgeManager(
      ctxV2,
      {
        dataDir: dir,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      storeV2,
    )
    mgrV2.connections.transports.set('bot-hot', {
      config: storeV2.getBot('bot-hot')!,
      transport: tV2.transport,
    })

    await mgrV2.inbound.recoverStalePendingTurns()
    await waitUntil(() =>
      storeV2.listEvents(20).some((e) => e.summary.includes('已无损续接后台运行中的会话')),
    )

    // Emit post-reload tool call and final substantive reply
    turn2.emitToolCall('c_post_1', 'bash', { command: 'echo report_ready' })
    turn2.emitToolResult('c_post_1', 'report_ready')
    turn2.complete('压测与文档更新全部完成')
    await mgrV2.inbound.waitForRecoveries()

    // V2 reused V1's existing cot_hot_1 bubble without creating a duplicate or calling error complete
    expect(tV2.createdCots).toHaveLength(0)
    expect(tV2.completedCots).toHaveLength(0)
    expect(tV2.appendedCots.some((b) => b.cotId === 'cot_hot_1')).toBe(true)
    const v2EventTypes = tV2.appendedCots.flatMap((b) => b.events.map((e) => e.event_type))
    expect(v2EventTypes).toContain('TOOL_CALL_START')
    expect(v2EventTypes.slice(-2)).toEqual(['REASONING_END', 'RUN_FINISHED'])

    // Final reply MUST be delivered (not swallowed by stale pre-schedule silence)
    expect(tV2.sentReplies.map((r) => r.text)).toEqual(['压测与文档更新全部完成'])
    expect(storeV2.listEvents(20).some((e) => e.kind === 'reply')).toBe(true)
    expect(storeV2.listEvents(20).some((e) => e.kind === 'silent_skip')).toBe(false)

    await mgrV2.stop()
    storeV2.close()
  })

  it('does not falsely silence a reattached listener turn when apply_patch or reminder prompt text mentions workmate silence', async () => {
    const dir = makeTempDir('dsh-hot-no-false-silence-')
    const fixture = createPersistentHostFixture()

    const storeV1 = new LarkBridgeStore(dir)
    seedBot(storeV1, dir)
    storeV1.upsertGroup({
      botId: 'bot-hot',
      chatId: 'oc_hot_group',
      chatName: '热更新测试群',
      enabled: true,
      replyMode: 'reply',
      sessionMode: 'thread',
      listener: {
        enabled: true,
        name: '告警排查',
        prompt: '排查告警',
        allowSilentEmptyReply: true,
        sessionMode: 'thread',
      },
    })
    const ctxV1 = fixture.makePluginCtx()
    const tV1 = makeMockTransport()
    const mgrV1 = new LarkBridgeManager(
      ctxV1,
      {
        dataDir: dir,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      storeV1,
    )
    mgrV1.connections.transports.set('bot-hot', {
      config: storeV1.getBot('bot-hot')!,
      transport: tV1.transport,
    })

    const p1 = mgrV1.inbound.handleInbound(
      'bot-hot',
      tV1.transport,
      makeMsg({ messageId: 'om_alert_1', text: '服务告警通知', mentions: [] }),
    )
    await waitUntil(() => fixture.liveTurns.length === 1)
    const liveTurn = fixture.liveTurns[0]!

    markBridgeHotReloadSwap(dir, 'upd_no_false_silence')
    await mgrV1.stop()
    ctxV1.disposePluginFiber()
    await p1
    storeV1.close()

    const storeV2 = new LarkBridgeStore(dir)
    const ctxV2 = fixture.makePluginCtx()
    const tV2 = makeMockTransport()
    const mgrV2 = new LarkBridgeManager(
      ctxV2,
      {
        dataDir: dir,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      storeV2,
    )
    mgrV2.connections.transports.set('bot-hot', {
      config: storeV2.getBot('bot-hot')!,
      transport: tV2.transport,
    })

    await mgrV2.inbound.recoverStalePendingTurns()
    await waitUntil(() =>
      storeV2.listEvents(20).some((e) => e.summary.includes('已无损续接后台运行中的会话')),
    )

    // Post-reattach: writing a reminder prompt mentioning `workmate silence` must NOT trigger silence
    liveTurn.emitToolCall('c_patch', 'apply_patch', {
      input:
        '*** Begin Patch\n*** Add File: /Users/demo/followup-prompt.md\n+无变化时执行 workmate silence。\n*** End Patch',
    })
    liveTurn.emitToolResult('c_patch', 'ok')
    liveTurn.emitToolCall('c_rem', 'bash', {
      command:
        "workmate reminder create --title '复核' --after 600 --prompt '若已闭环则执行 workmate silence 静默'",
    })
    liveTurn.emitToolResult('c_rem', '{"ok":true}')
    liveTurn.complete('止损建议与根因分析报告')
    await mgrV2.inbound.waitForRecoveries()

    expect(tV2.sentReplies.map((r) => r.text)).toEqual(['止损建议与根因分析报告'])
    expect(storeV2.listEvents(20).some((e) => e.kind === 'silent_skip')).toBe(false)

    await mgrV2.stop()
    storeV2.close()
  })

  it('survives back-to-back hot-reloads (v1 -> v2 -> v3) without interrupting or replaying the running turn', async () => {
    const dir = makeTempDir('dsh-hot-twice-')
    const fixture = createPersistentHostFixture()

    const bootManager = () => {
      const store = new LarkBridgeStore(dir)
      const ctx = fixture.makePluginCtx()
      const mockT = makeMockTransport()
      const mgr = new LarkBridgeManager(
        ctx,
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
      mgr.connections.transports.set('bot-hot', {
        config: store.getBot('bot-hot')!,
        transport: mockT.transport,
      })
      return { store, ctx, mockT, mgr }
    }

    const v1 = bootManager()
    seedBot(v1.store, dir)
    v1.mgr.connections.transports.set('bot-hot', {
      config: v1.store.getBot('bot-hot')!,
      transport: v1.mockT.transport,
    })
    const p1 = v1.mgr.inbound.handleInbound('bot-hot', v1.mockT.transport, makeMsg())
    await waitUntil(() => fixture.liveTurns.length === 1)
    const liveTurn = fixture.liveTurns[0]!
    liveTurn.emitIntermediate('步骤 1')
    await waitUntil(() => v1.mockT.sentReplies.length === 1)

    // Hot-reload #1: v1 -> v2
    markBridgeHotReloadSwap(dir, 'upd_1')
    await v1.mgr.stop()
    v1.ctx.disposePluginFiber()
    await p1
    v1.store.close()

    const v2 = bootManager()
    await v2.mgr.inbound.recoverStalePendingTurns()
    liveTurn.emitIntermediate('步骤 2')
    await waitUntil(() => v2.mockT.sentReplies.length === 1)

    // Hot-reload #2: v2 -> v3
    markBridgeHotReloadSwap(dir, 'upd_2')
    await v2.mgr.stop()
    v2.ctx.disposePluginFiber()
    await v2.mgr.inbound.waitForRecoveries()
    v2.store.close()

    const v3 = bootManager()
    await v3.mgr.inbound.recoverStalePendingTurns()
    liveTurn.complete('跨两次热更新后的最终结论')
    await waitUntil(() => v3.mockT.sentReplies.length === 1)

    expect(v3.mockT.sentReplies[0]?.text).toBe('跨两次热更新后的最终结论')
    expect(fixture.liveAgents.get(liveTurn.sessionId)?.followupCalls).toBe(1)
    expect(v3.store.listPendingTurns()).toHaveLength(0)

    await v3.mgr.stop()
    v3.store.close()
  })

  it('falls back to prompt replay when the host process restarted and the live agent no longer exists', async () => {
    const dir = makeTempDir('dsh-hot-fallback-')
    const fixture = createPersistentHostFixture()

    const storeV1 = new LarkBridgeStore(dir)
    seedBot(storeV1, dir)
    const ctxV1 = fixture.makePluginCtx()
    const tV1 = makeMockTransport()
    const mgrV1 = new LarkBridgeManager(
      ctxV1,
      {
        dataDir: dir,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      storeV1,
    )
    mgrV1.connections.transports.set('bot-hot', {
      config: storeV1.getBot('bot-hot')!,
      transport: tV1.transport,
    })

    const p1 = mgrV1.inbound.handleInbound('bot-hot', tV1.transport, makeMsg())
    await waitUntil(() => fixture.liveTurns.length === 1)

    markBridgeHotReloadSwap(dir, 'upd_crash')
    await mgrV1.stop()
    ctxV1.disposePluginFiber()
    await p1
    storeV1.close()

    // Simulate full host restart: all in-memory host agents & detached handles are gone!
    fixture.liveAgents.clear()
    await resetGlobalHotReloadHandoffForTest(dir)

    const storeV2 = new LarkBridgeStore(dir)
    const ctxV2 = fixture.makePluginCtx()
    const tV2 = makeMockTransport()
    const mgrV2 = new LarkBridgeManager(
      ctxV2,
      {
        dataDir: dir,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      storeV2,
    )
    mgrV2.connections.transports.set('bot-hot', {
      config: storeV2.getBot('bot-hot')!,
      transport: tV2.transport,
    })

    await mgrV2.inbound.recoverStalePendingTurns()
    await waitUntil(() => fixture.liveTurns.length === 2)
    expect(fixture.submittedPrompts).toHaveLength(2)
    expect(fixture.submittedPrompts[1]?.text).toContain('<restart_recovery')
    fixture.liveTurns[1]!.complete('重放兜底完成')
    await mgrV2.inbound.waitForRecoveries()

    expect(tV2.sentReplies.map((r) => r.text)).toEqual(['重放兜底完成'])
    await mgrV2.stop()
    storeV2.close()
  })

  it('auto-disposes orphaned detached handles when no reloaded bridge reclaims them', async () => {
    const dir = makeTempDir('dsh-hot-orphan-')
    const disposeSpy = vi.fn(async () => {})
    const fakeHandle = {
      agent: {
        status: 'idle',
        whenIdle: async () => {},
      },
      dispose: disposeSpy,
    } as unknown as AgentHandle

    stashDetachedAgentHandle(dir, 'session-orphan-1', fakeHandle, 40)
    await waitUntil(() => disposeSpy.mock.calls.length === 1, 1000)
    expect(disposeSpy).toHaveBeenCalledTimes(1)

    // Sweep helper disposes idle handles immediately while skipping still-running ones unless forced
    const runningDispose = vi.fn(async () => {})
    stashDetachedAgentHandle(
      dir,
      'session-still-running',
      { agent: { status: 'running' }, dispose: runningDispose } as unknown as AgentHandle,
      60_000,
    )
    expect(await sweepUnclaimedDetachedHandles(dir)).toBe(0)
    expect(runningDispose).not.toHaveBeenCalled()
    expect(await sweepUnclaimedDetachedHandles(dir, { forceAll: true })).toBe(1)
    expect(runningDispose).toHaveBeenCalledTimes(1)
  })

  it('retries CLI requests across transient plain-text 401/404 reload windows, never retries JSON auth/app errors, and permits in-session `plugin update bridge`', async () => {
    let contextHits = 0
    let failJsonHits = 0
    let unauthHits = 0
    let bridgeUpdateHits = 0

    const server = createServer((req, res) => {
      const url = req.url ?? '/'
      if (url.startsWith('/api/workmate/agent/context')) {
        contextHits += 1
        if (contextHits === 1) {
          // DSH 0.2.3+ outer webserver/authorize returns plain-text 401 when `/api/workmate` is briefly unregistered.
          res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('unauthorized')
          return
        }
        if (contextHits === 2) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('not found')
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, sessionId: 'session-live-cli', attempts: contextHits }))
        return
      }
      if (url.startsWith('/api/workmate/memory/')) {
        unauthHits += 1
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'unauthorized' }))
        return
      }
      if (url.startsWith('/api/workmate/groups')) {
        failJsonHits += 1
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'route_not_found' }))
        return
      }
      if (url === '/api/workmate/plugins/update') {
        bridgeUpdateHits += 1
        res.writeHead(202, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            operation: { operationId: 'upd_bridge_in_session', status: 'verifying', items: [] },
          }),
        )
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
    const addr = server.address() as { port: number }
    const dataDir = makeTempDir('dsh-cli-retry-')
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(dataDir, 'operator-token'), 'a'.repeat(48), 'utf8')
    // Simulate an active bridge HMR swap recorded in `plugin-update-status.json` so DSH 0.2.3
    // plain-text 401 from unregistered `/api/workmate` is treated as a transient reload window.
    writeFileSync(
      join(dataDir, 'plugin-update-status.json'),
      JSON.stringify({
        operationId: 'upd_cli_retry',
        status: 'removing',
        currentTarget: 'workmate',
        updatedAtMs: Date.now(),
      }),
      'utf8',
    )

    const baseEnv = loopbackCliEnv({
      WORKMATE_API_URL: `http://127.0.0.1:${addr.port}/api/workmate`,
      WORKMATE_CLI_TOKEN: 'cli_token_retry_test',
      WORKMATE_DATA_DIR: dataDir,
      WORKMATE_CLI_RETRY_MAX_MS: '5000',
    })

    try {
      // 1. Plain-text 401 (DSH 0.2.3) & 404 (DSH 0.2.2) during reload window are retried and succeed on hit #3
      const okRes = await execFileAsync(process.execPath, [CLI_ENTRY_PATH, 'context'], { env: baseEnv })
      expect(JSON.parse(okRes.stdout)).toEqual({
        ok: true,
        sessionId: 'session-live-cli',
        attempts: 3,
      })

      // 2. Structured JSON 404 application error is NOT retried
      await expect(
        execFileAsync(process.execPath, [CLI_ENTRY_PATH, 'chats'], { env: baseEnv }),
      ).rejects.toThrow(/route_not_found/)
      expect(failJsonHits).toBe(1)

      // 3. Structured JSON HTTP 401 from mounted bridge is NEVER retried
      await expect(
        execFileAsync(process.execPath, [CLI_ENTRY_PATH, 'memory', 'get', 'mem-401-check'], {
          env: baseEnv,
        }),
      ).rejects.toThrow(/HTTP 401/)
      expect(unauthHits).toBe(1)

      // 4. Inside an active Agent session, `plugin update workmate --no-wait` forwards to the server
      //    without attaching operator-token (so server enforces Admin CLI + 1A approval), while
      //    `--detached` is blocked in-session to prevent bypassing approval cards.
      const bridgeRes = await execFileAsync(
        process.execPath,
        [CLI_ENTRY_PATH, 'plugin', 'update', 'workmate', '--no-wait', '--data-dir', dataDir],
        { env: { ...baseEnv, DSH_IN_AGENT_SESSION: '1' } },
      )
      expect(JSON.parse(bridgeRes.stdout).operation?.operationId).toBe('upd_bridge_in_session')
      expect(bridgeUpdateHits).toBe(1)

      await expect(
        execFileAsync(
          process.execPath,
          [CLI_ENTRY_PATH, 'plugin', 'update', 'all', '--detached', '--data-dir', dataDir],
          { env: { ...baseEnv, DSH_IN_AGENT_SESSION: '1' } },
        ),
      ).rejects.toThrow(/禁止使用 --detached 绕过管理员审批卡片/)
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
  })

  it('handles 230006 recall cancellation, delivery error metrics, unexpected <no_reply/> fallback, and pendingHandoff dispatch in deliverRecoveredCompletedTurn', async () => {
    const dir = makeTempDir('dsh-hot-deliver-recovered-')
    const store = new LarkBridgeStore(dir)
    seedBot(store, dir)
    const bot = store.getBot('bot-hot')!
    const groupConfig = store.getGroup('bot-hot', 'oc_hot_group')

    const dispatchStagedHandoff = vi.fn(async () => {})
    const host = {
      ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } },
      isDisposed: () => false,
      store,
      sessionWebUrl: (sid: string) => `http://127.0.0.1:3980/#session=${sid}`,
      peerCollab: { dispatchStagedHandoff },
    } as unknown as InboundPipelineHost
    const hydrator = {
      resolveTelemetrySender: () => ({ senderId: 'ou_alice', senderName: 'Alice', senderType: 'user' as const }),
    } as unknown as InboundPayloadHydrator

    const baseTurn = (overrides: Partial<LarkPendingTurn> = {}): LarkPendingTurn => ({
      id: 'pt-rec-1',
      traceId: 'trace-rec-1',
      botId: 'bot-hot',
      chatId: 'oc_hot_group',
      chatName: '热更新测试群',
      messageId: 'om_rec_1',
      routeKey: 'cli_hot_1:oc_hot_group:om_rec_1',
      replyMode: 'reply',
      trigger: 'mention',
      allowSilentEmptyReply: false,
      reactionId: 'rx_rec_1',
      sessionId: 'sess-rec-1',
      startedAtMs: Date.now() - 1_000,
      status: 'interrupted',
      inboundMsg: makeMsg({ messageId: 'om_rec_1' }),
      senderName: 'Alice',
      ...overrides,
    })

    // 1. 230006 target recalled -> cancels delivery without error metric or handoff
    const recalledMock = makeMockTransport()
    ;(recalledMock.transport.sendReply as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      Object.assign(new Error('message recalled'), { code: 230006 }),
    )
    await deliverRecoveredCompletedTurn(host, hydrator, {
      bot,
      transport: recalledMock.transport,
      turn: baseTurn({
        pendingHandoff: {
          toBotId: 'bot-peer',
          toName: 'PeerBot',
          summary: 'should not dispatch on recall',
          createdAtMs: Date.now(),
        },
      }),
      groupConfig,
      replyText: '正常补发正文',
      silencedByTool: false,
      fromHotReload: true,
    })
    expect(store.listEvents(10)[0]).toMatchObject({
      kind: 'lifecycle',
      summary: '目标消息已撤回（230006），已取消补发投递',
    })
    expect(store.telemetryRepo.listBotMetricsMap().get('bot-hot')?.errorTotal ?? 0).toBe(0)
    expect(dispatchStagedHandoff).not.toHaveBeenCalled()

    // 2. A successful intermediate must not mask the failed final delivery or trigger handoff.
    const failMock = makeMockTransport()
    ;(failMock.transport.sendReply as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('network timeout'),
    )
    await deliverRecoveredCompletedTurn(host, hydrator, {
      bot,
      transport: failMock.transport,
      turn: baseTurn({
        id: 'pt-rec-2',
        messageId: 'om_rec_2',
        intermediateSentCount: 1,
        pendingHandoff: {
          toBotId: 'bot-peer',
          toName: 'PeerBot',
          summary: 'should not dispatch on error',
          createdAtMs: Date.now(),
        },
      }),
      groupConfig,
      replyText: '补发正文',
      silencedByTool: false,
      fromHotReload: false,
    })
    expect(store.telemetryRepo.listBotMetricsMap().get('bot-hot')?.errorTotal).toBe(1)
    expect(store.listEvents(10)[0]).toMatchObject({
      kind: 'error',
      summary: '已补发回复投递失败：network timeout',
    })
    expect(dispatchStagedHandoff).not.toHaveBeenCalled()

    // 3. Unexpected <no_reply/> on non-silent turn -> intercepts with fallback and dispatches staged handoff
    const okMock = makeMockTransport()
    const peerTurn = baseTurn({
      id: 'pt-rec-peer',
      messageId: 'om_rec_peer',
      reactionId: 'rx_rec_peer',
      originHuman: { openId: 'ou_alice', name: 'Alice' },
    })
    await deliverRecoveredCompletedTurn(host, hydrator, {
      bot,
      transport: okMock.transport,
      turn: baseTurn({
        id: 'pt-rec-3',
        messageId: 'om_rec_3',
        reactionId: 'rx_rec_3',
        peerCollabHopIndex: 2,
        originHuman: { openId: 'ou_alice', name: 'Alice' },
        pendingHandoff: {
          toBotId: 'bot-peer',
          toName: 'PeerBot',
          summary: '请接力验证',
          createdAtMs: Date.now(),
        },
      }),
      peerTurns: [peerTurn],
      groupConfig,
      replyText: '<no_reply/>',
      silencedByTool: false,
      fromHotReload: true,
    })
    expect(okMock.sentReplies).toHaveLength(1)
    expect(okMock.sentReplies[0]?.text).toBe(UNEXPECTED_SILENT_SENTINEL_FALLBACK)
    expect(okMock.removedReactions).toEqual([
      { messageId: 'om_rec_3', reactionId: 'rx_rec_3' },
      { messageId: 'om_rec_peer', reactionId: 'rx_rec_peer' },
    ])
    expect(dispatchStagedHandoff).toHaveBeenCalledTimes(1)
    expect(dispatchStagedHandoff).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'sess-rec-1',
        hopIndex: 2,
        replyText: UNEXPECTED_SILENT_SENTINEL_FALLBACK,
        originHuman: { openId: 'ou_alice', name: 'Alice' },
      }),
    )

    store.close()
  })

  it('reserves session slot and tracking synchronously before awaiting acquireTurnSlot and closes orphan batch CoT bubbles in runLiveTurnReattach', async () => {
    const dir = makeTempDir('dsh-hot-sync-order-')
    const store = new LarkBridgeStore(dir)
    seedBot(store, dir)
    store.upsertBot({
      ...store.getBot('bot-hot')!,
      cotEnabled: true,
    })
    const bot = store.getBot('bot-hot')!
    const groupConfig = store.getGroup('bot-hot', 'oc_hot_group')
    const mockT = makeMockTransport()

    const order: string[] = []
    let releaseSlotGate!: () => void
    const slotGate = new Promise<void>((resolve) => {
      releaseSlotGate = resolve
    })

    const activeTurns = new Map<string, Record<string, unknown>>()
    const persistedTurns: Array<{ id: string; cotId?: string }> = []
    const createTurnCotController = vi.fn(() => ({
      onEvent: vi.fn(),
      close: vi.fn(async () => {}),
    }))
    const closeBatchCot = vi.fn(async () => {})
    const settleBatchReply = vi.fn(async () => ({ dispose: false, archive: false }))
    const releaseTurnSlotSpy = vi.fn()
    const untrackSpy = vi.fn()
    const unregisterExecSpy = vi.fn()
    const disposeCancelSpy = vi.fn()

    const liveAgent = {
      id: 'sess-sync-1',
      status: 'idle',
      session: {
        id: 'sess-sync-1',
        header: { cwd: dir, agentPreset: 'standard' },
        snapshotEvents: () => [
          { type: 'turn/start', seq: 1, time: Date.now(), data: { turn: 1 } },
          {
            type: 'user/message',
            seq: 2,
            time: Date.now(),
            data: { id: 'um-sync-1', turn: 1, content: [{ type: 'text', text: 'hi' }] },
          },
          {
            type: 'assistant/message',
            seq: 3,
            time: Date.now(),
            data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } },
          },
          { type: 'turn/end', seq: 4, time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } },
        ],
      },
    } as unknown as Agent

    const host = {
      ctx: {
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
        on: () => () => {},
      },
      store,
      isDisposed: () => false,
      sessions: {
        markTurnRegistered: vi.fn(() => {
          order.push('markTurnRegistered')
        }),
        acquireTurnSlot: vi.fn(async () => {
          order.push('acquireTurnSlot:start')
          await slotGate
          return releaseTurnSlotSpy
        }),
        markTurnFinished: vi.fn(() => false),
        disposeEphemeral: vi.fn(async () => {}),
      },
    } as unknown as InboundPipelineHost

    const registry = {
      activeTurns,
      registerActiveTurn: vi.fn((rec: Record<string, unknown>) => {
        activeTurns.set(String(rec.id), rec)
        return rec
      }),
      persistActiveTurn: vi.fn((rec: { id: string; cotId?: string }) => {
        persistedTurns.push({ id: rec.id, ...(rec.cotId ? { cotId: rec.cotId } : {}) })
      }),
      createBatchCancelBinding: vi.fn(() => ({
        signal: new AbortController().signal,
        dispose: disposeCancelSpy,
      })),
      registerExecutingTurnContext: vi.fn(() => {
        order.push('registerExecutingTurnContext')
        return unregisterExecSpy
      }),
      getExecutingTurnContext: vi.fn(() => undefined),
      trackInflightController: vi.fn(() => {
        order.push('trackInflightController')
        return untrackSpy
      }),
      getBatchDisabledScope: vi.fn(() => undefined),
      isBatchUserCancelled: vi.fn(() => false),
      isTurnRecalled: vi.fn(() => false),
      hasUnsettledTurnForSession: vi.fn(() => false),
    }

    const peerMember: LarkPendingTurn = {
      id: 'pt-sync-1',
      traceId: 'trace-sync-1',
      botId: 'bot-hot',
      chatId: 'oc_hot_group',
      messageId: 'om_sync_1',
      routeKey: 'cli_hot_1:oc_hot_group:om_sync_1',
      replyMode: 'reply',
      trigger: 'mention',
      allowSilentEmptyReply: false,
      startedAtMs: Date.now() - 2_000,
      status: 'interrupted',
      inboundMsg: makeMsg({ messageId: 'om_sync_1' }),
      cotId: 'cot_orphan_old',
      cotMessageId: 'om_cot_orphan_old',
      targetTurn: 1,
      userMessageId: 'um-sync-1',
    }
    const leadMember: LarkPendingTurn = {
      ...peerMember,
      id: 'pt-sync-2',
      messageId: 'om_sync_2',
      inboundMsg: makeMsg({ messageId: 'om_sync_2' }),
      cotId: 'cot_latest_keep',
      cotMessageId: 'om_cot_latest_keep',
    }

    const runPromise = runLiveTurnReattach(
      {
        host,
        registry: registry as never,
        hydrator: {} as never,
        delivery: {
          createTurnCotController,
          closeBatchCot,
          settleBatchReply,
          handleBatchFailure: vi.fn(async () => ({ dispose: false, archive: false })),
          deliverInterruptedTurnCleanup: vi.fn(async () => {}),
        } as never,
        onReattachNotFoundReplay: vi.fn(() => true),
      },
      {
        bot,
        transport: mockT.transport,
        liveAgent,
        sessionId: 'sess-sync-1',
        lead: leadMember,
        members: [peerMember, leadMember],
        decision: {
          action: 'reply',
          trigger: 'mention',
          routeKey: leadMember.routeKey,
          replyMode: 'reply',
          sessionMode: 'thread',
          workingDir: dir,
          workspaceName: 'HotBot',
          agentPreset: 'standard',
          allowSilentEmptyReply: false,
          cotEnabled: true,
        } as never,
        groupConfig,
        skipFirstIntermediates: 0,
        nowMs: Date.now(),
      },
    )

    // Before the first await resolves, synchronous reservations must already have run in exact order.
    expect(order).toEqual([
      'markTurnRegistered',
      'registerExecutingTurnContext',
      'trackInflightController',
      'trackInflightController',
      'acquireTurnSlot:start',
    ])

    releaseSlotGate()
    await runPromise

    // Latest CoT bubble is adopted, while earlier orphan CoT bubble is closed & cleared.
    expect(createTurnCotController).toHaveBeenCalledWith(
      expect.objectContaining({
        existingCot: { cotId: 'cot_latest_keep', messageId: 'om_cot_latest_keep' },
      }),
    )
    expect(mockT.completedCots).toEqual([
      { cotId: 'cot_orphan_old', messageId: 'om_cot_orphan_old', reason: 'done' },
    ])
    expect(persistedTurns).toContainEqual({ id: 'pt-sync-1' })
    expect(settleBatchReply).toHaveBeenCalledTimes(1)
    expect(unregisterExecSpy).toHaveBeenCalledTimes(1)
    expect(disposeCancelSpy).toHaveBeenCalledTimes(1)
    expect(releaseTurnSlotSpy).toHaveBeenCalledTimes(1)
    expect(untrackSpy).toHaveBeenCalledTimes(2)

    store.close()
  })
})
