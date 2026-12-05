import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type {
  InboundLarkMessage,
  LarkBotTransport,
  LarkHistoryMessage,
} from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { classifyExecutingTurnActor } from '../src/identity/turn-actor.js'
import {
  mergeOriginHuman,
  resolveBatchOriginHuman,
} from '../src/inbound/origin-human.js'
import {
  TurnStateRegistry,
  buildExecutingTurnContext,
} from '../src/inbound/turn-state-registry.js'
import {
  LarkBridgeManager,
  LarkBridgeStore,
  markBridgeHotReloadSwap,
  resetGlobalHotReloadHandoffForTest,
} from '../src/index.js'

const tempDirs: string[] = []

function makeTempDir(prefix = 'wm-peer-id-'): string {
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
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`)
}

interface ControllableLiveTurn {
  readonly sessionId: string
  readonly turn: number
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
      followupCalls: number
    }
  >()
  const liveTurns: ControllableLiveTurn[] = []
  let seqCounter = 0

  const emitEvent = (session: Session, event: SessionEvent) => {
    const entry = liveAgents.get(String(session.id))
    if (entry) entry.events.push(event)
    for (const fn of [...listeners]) fn(session, event)
  }

  const createAgentRecord = (sessionId: string, cwd: string, agentPreset: string): AgentHandle => {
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

    const record = {
      agent: undefined as unknown as Agent & { status: string; followup: (msg: unknown) => void },
      events,
      disposeSpy,
      followupCalls: 0,
    }

    const baseFollowup = (rawMsg: unknown) => {
      const userMsg = rawMsg as { id?: string; content?: Array<{ type: string; text?: string }> }
      record.followupCalls += 1
      record.agent.status = 'running'
      const turn = ++turnCounter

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
        complete: (finalText: string) => {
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

    record.agent = {
      id: sessionId,
      session,
      status: 'idle',
      inbox: { hasPending: false },
      followup: baseFollowup,
      cancel: vi.fn(),
      whenIdle: async () => {},
    } as unknown as Agent & { status: string; followup: (msg: unknown) => void }

    liveAgents.set(sessionId, record)
    return { agent: record.agent, dispose: disposeSpy }
  }

  const agentsApi = {
    get: (id: string) => liveAgents.get(String(id))?.agent,
    list: () => [...liveAgents.values()].map((e) => e.agent),
    create: async (opts: { sessionId: string; meta: { cwd: string; agentPreset: string } }) =>
      createAgentRecord(String(opts.sessionId), opts.meta.cwd, opts.meta.agentPreset),
    resume: async (opts: { resumeSessionId: string }) => {
      const existing = liveAgents.get(String(opts.resumeSessionId))
      if (existing) return { agent: existing.agent, dispose: existing.disposeSpy }
      return createAgentRecord(String(opts.resumeSessionId), '/Users/demo/project', 'standard')
    },
  }

  const makePluginCtx = () => {
    const localListeners = new Set<(session: Session, event: SessionEvent) => void>()
    const localDisposers: Array<() => void> = []
    const ctx = {
      root: { get: (key: string) => (key === 'agents' ? agentsApi : undefined) },
      agents: agentsApi,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      get: (key: string) => {
        if (key === 'workspaceRegistry') {
          return {
            list: () => [],
            archivedSessionIds: [] as string[],
            create: async (cwd: string, title?: string) => ({
              id: 'ws-collab',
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
        return () => {}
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
      disposePluginFiber: () => {
        for (const fn of localListeners) listeners.delete(fn)
        localListeners.clear()
        for (const dispose of localDisposers.splice(0)) dispose()
      },
    }
    return ctx as unknown as Context & { disposePluginFiber: () => void }
  }

  return { liveAgents, liveTurns, makePluginCtx }
}

function makeMockTransport(options: {
  readonly botOpenId: string
  readonly history?: readonly LarkHistoryMessage[]
}) {
  const sentReplies: Array<{ readonly text?: string }> = []
  const transport = {
    state: { connected: true, botOpenId: options.botOpenId },
    addReaction: vi.fn(async () => 'rx_1'),
    removeReaction: vi.fn(async () => {}),
    sendReply: vi.fn(async (input: { readonly text?: string }) => {
      sentReplies.push({ ...(input.text ? { text: input.text } : {}) })
      return { messageId: `om_reply_${sentReplies.length}`, threadId: 'omt_thread_1' }
    }),
    getCachedUserName: vi.fn(() => undefined),
    getCachedUserProfile: vi.fn(() => undefined),
    resolveUserName: vi.fn(async () => undefined),
    resolveUserSummary: vi.fn(async () => undefined),
    listMessages: vi.fn(async () => [...(options.history ?? [])]),
  } as unknown as LarkBotTransport
  return { transport, sentReplies }
}

function seedCollabVerifierBot(store: LarkBridgeStore, dir: string) {
  store.upsertBot({
    id: 'bot-verifier',
    name: 'Verifier',
    description: 'Code verifier',
    larkAppId: 'cli_test_verifier',
    larkAppSecret: 'sec_verifier',
    enabled: true,
    defaultWorkingDir: dir,
    agentPreset: 'standard',
    useInteractiveCard: false,
    sendIntermediateMessages: false,
    p2pSessionMode: 'chat',
    groupSessionMode: 'thread',
    groupReplyMode: 'new-topic',
    mentionTriggerMode: 'mention_and_active_thread',
    adminUsers: ['on_admin'],
  })
  store.upsertGroup({
    botId: 'bot-verifier',
    chatId: 'oc_team',
    chatName: 'Delivery Squad',
    enabled: true,
    collab: {
      enabled: true,
      coordinatorOpenId: 'ou_bot_leader',
      maxHops: 4,
      multiMentionWaitSec: 8,
      peers: [
        {
          openId: 'ou_bot_leader',
          name: 'Leader',
          larkAppId: 'cli_test_leader',
          localBotId: 'bot-leader',
          roleSummary: 'Coordinator',
          allowHandoff: true,
          allowAsk: true,
        },
      ],
    },
  })
  store.upsertSenderProfile({
    botId: 'bot-verifier',
    openId: 'ou_verifier_alice',
    unionId: 'on_alice',
    name: 'Alex Chen',
    senderType: 'user',
  })
  store.upsertSenderProfile({
    botId: 'bot-verifier',
    openId: 'ou_verifier_bob',
    unionId: 'on_bob',
    name: 'Bob',
    senderType: 'user',
  })
}

function makePeerCollabMsg(overrides: Partial<InboundLarkMessage> = {}): InboundLarkMessage {
  return {
    botId: 'bot-verifier',
    larkAppId: 'cli_test_verifier',
    botOpenId: 'ou_bot_verifier',
    messageId: 'local_handoff_1',
    replyAnchorMessageId: 'om_root_1',
    localBusSynthetic: true,
    chatId: 'oc_team',
    chatType: 'group',
    rootId: 'om_root_1',
    threadId: 'omt_thread_1',
    msgType: 'text',
    senderOpenId: 'ou_bot_leader',
    senderType: 'bot',
    text: '@_user_1 请对 MR 做独立复核',
    rawContent: '{"text":"@_user_1 请对 MR 做独立复核"}',
    mentions: [{ key: '@_user_1', openId: 'ou_bot_verifier', name: 'Verifier' }],
    imageKeys: [],
    createTimeMs: Date.now(),
    ...overrides,
  }
}

function configureSandbox(mgr: LarkBridgeManager) {
  mgr.identity.updateConfig({ enabled: true, splitBatchBySender: true })
  mgr.identity.upsertTool({
    name: 'corp-cli',
    enabled: true,
    mode: 'profile-env',
    profileEnvKey: 'CORP_CLI_PROFILE',
    isolateHome: true,
    requireAuth: true,
  })
  mgr.identity.ensureMember({ unionId: 'on_alice', displayName: 'Alex Chen' })
  mgr.identity.markGrantAuthorized({
    unionIdOrSlug: 'on_alice',
    toolName: 'corp-cli',
    accountLabel: 'Alex Chen',
  })
  mgr.identity.ensureMember({ unionId: 'on_bob', displayName: 'Bob' })
  mgr.identity.markGrantAuthorized({
    unionIdOrSlug: 'on_bob',
    toolName: 'corp-cli',
    accountLabel: 'Bob',
  })
}

describe('peer-collab member identity continuity', () => {
  it('preserves peer-collab originHuman across consecutive lossless hot-reloads', async () => {
    const dir = makeTempDir('wm-peer-hot-')
    const fixture = createPersistentHostFixture()

    const bootManager = () => {
      const store = new LarkBridgeStore(dir)
      const ctx = fixture.makePluginCtx()
      const mockT = makeMockTransport({ botOpenId: 'ou_bot_verifier' })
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
      const bot = store.getBot('bot-verifier')
      if (bot) {
        mgr.connections.transports.set('bot-verifier', { config: bot, transport: mockT.transport })
      }
      return { store, ctx, mockT, mgr }
    }

    const v1 = bootManager()
    seedCollabVerifierBot(v1.store, dir)
    v1.mgr.connections.transports.set('bot-verifier', {
      config: v1.store.getBot('bot-verifier')!,
      transport: v1.mockT.transport,
    })
    configureSandbox(v1.mgr)

    const p1 = v1.mgr.inbound.handleInbound('bot-verifier', v1.mockT.transport, makePeerCollabMsg(), {
      localHandoffOriginHuman: {
        openId: 'ou_verifier_alice',
        unionId: 'on_alice',
        name: 'Alex Chen',
      },
    })
    await waitUntil(() => fixture.liveTurns.length === 1)
    const liveTurn = fixture.liveTurns[0]!

    // Verify v1 resolves peer_delegated identity and persists originHuman in SQLite
    const meV1 = await v1.mgr.identity.inspectSessionIdentity({ sessionId: liveTurn.sessionId })
    expect(meV1.resolved).toBe(true)
    expect(meV1.source).toBe('peer_delegated')
    expect(meV1.unionId).toBe('on_alice')

    const persistedV1 = v1.store.listPendingTurns()
    expect(persistedV1).toHaveLength(1)
    expect(persistedV1[0]?.originHuman).toEqual({
      openId: 'ou_verifier_alice',
      unionId: 'on_alice',
      name: 'Alex Chen',
    })

    // Lossless hot-reload #1: v1 -> v2
    markBridgeHotReloadSwap(dir, 'upd_peer_1')
    await v1.mgr.stop()
    v1.ctx.disposePluginFiber()
    await p1
    v1.store.close()

    const v2 = bootManager()
    await v2.mgr.inbound.recoverStalePendingTurns()
    await waitUntil(() => Boolean(v2.mgr.inbound.getExecutingTurnContext(liveTurn.sessionId)))

    const meV2 = await v2.mgr.identity.inspectSessionIdentity({ sessionId: liveTurn.sessionId })
    expect(meV2.resolved).toBe(true)
    expect(meV2.source).toBe('peer_delegated')
    expect(meV2.unionId).toBe('on_alice')

    const toolResV2 = await v2.mgr.identity.resolveForExecution({
      toolName: 'corp-cli',
      sessionId: liveTurn.sessionId,
    })
    expect(toolResV2.allowed).toBe(true)
    expect(toolResV2.source).toBe('peer_delegated')
    expect(toolResV2.member?.unionId).toBe('on_alice')

    // Lossless hot-reload #2: v2 -> v3 (originHuman must survive repeated reloads)
    markBridgeHotReloadSwap(dir, 'upd_peer_2')
    await v2.mgr.stop()
    v2.ctx.disposePluginFiber()
    await v2.mgr.inbound.waitForRecoveries()
    v2.store.close()

    const v3 = bootManager()
    await v3.mgr.inbound.recoverStalePendingTurns()
    await waitUntil(() => Boolean(v3.mgr.inbound.getExecutingTurnContext(liveTurn.sessionId)))

    const toolResV3 = await v3.mgr.identity.resolveForExecution({
      toolName: 'corp-cli',
      sessionId: liveTurn.sessionId,
    })
    expect(toolResV3.allowed).toBe(true)
    expect(toolResV3.source).toBe('peer_delegated')
    expect(toolResV3.member?.unionId).toBe('on_alice')

    liveTurn.complete('复核完成并已发布评论')
    await waitUntil(() => v3.mockT.sentReplies.length === 1)
    expect(v3.mockT.sentReplies[0]?.text).toBe('复核完成并已发布评论')
    expect(v3.store.listPendingTurns()).toHaveLength(0)

    await v3.mgr.stop()
    v3.store.close()
  })

  it('backfills originHuman from thread history when reattaching a legacy pending peer-collab turn', async () => {
    const dir = makeTempDir('wm-peer-legacy-')
    const fixture = createPersistentHostFixture()

    const storeV1 = new LarkBridgeStore(dir)
    seedCollabVerifierBot(storeV1, dir)
    const ctxV1 = fixture.makePluginCtx()
    const tV1 = makeMockTransport({ botOpenId: 'ou_bot_verifier' })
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
    mgrV1.connections.transports.set('bot-verifier', {
      config: storeV1.getBot('bot-verifier')!,
      transport: tV1.transport,
    })
    configureSandbox(mgrV1)

    const p1 = mgrV1.inbound.handleInbound('bot-verifier', tV1.transport, makePeerCollabMsg(), {
      localHandoffOriginHuman: {
        openId: 'ou_verifier_alice',
        unionId: 'on_alice',
        name: 'Alex Chen',
      },
    })
    await waitUntil(() => fixture.liveTurns.length === 1)
    const liveTurn = fixture.liveTurns[0]!

    markBridgeHotReloadSwap(dir, 'upd_legacy')
    await mgrV1.stop()
    ctxV1.disposePluginFiber()
    await p1

    // Simulate a pre-migration-022 pending_turn row with NULL origin_human_json
    storeV1.db.prepare('UPDATE pending_turns SET origin_human_json = NULL').run()
    storeV1.close()

    const storeV2 = new LarkBridgeStore(dir)
    const ctxV2 = fixture.makePluginCtx()
    const tV2 = makeMockTransport({
      botOpenId: 'ou_bot_verifier',
      history: [
        {
          messageId: 'om_human_origin',
          senderOpenId: 'ou_verifier_alice',
          senderType: 'user',
          senderName: 'Alex Chen',
          msgType: 'text',
          text: '@Leader 请组织复核',
          createTimeMs: Date.now() - 10_000,
          resources: [],
        },
        {
          messageId: 'om_leader_reply',
          senderOpenId: 'ou_bot_leader',
          senderType: 'bot',
          msgType: 'text',
          text: '交棒给 Verifier',
          createTimeMs: Date.now() - 5_000,
          resources: [],
        },
      ],
    })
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
    mgrV2.connections.transports.set('bot-verifier', {
      config: storeV2.getBot('bot-verifier')!,
      transport: tV2.transport,
    })

    await mgrV2.inbound.recoverStalePendingTurns()
    await waitUntil(() => Boolean(mgrV2.inbound.getExecutingTurnContext(liveTurn.sessionId)))

    const toolRes = await mgrV2.identity.resolveForExecution({
      toolName: 'corp-cli',
      sessionId: liveTurn.sessionId,
    })
    expect(toolRes.allowed).toBe(true)
    expect(toolRes.source).toBe('peer_delegated')
    expect(toolRes.member?.unionId).toBe('on_alice')

    liveTurn.complete('兼容升级续接完成')
    await waitUntil(() => tV2.sentReplies.length === 1)
    await mgrV2.stop()
    storeV2.close()
  })

  it('preserves peer-collab originHuman across full restart replay recovery', async () => {
    const dir = makeTempDir('wm-peer-replay-')
    const fixture = createPersistentHostFixture()

    const storeV1 = new LarkBridgeStore(dir)
    seedCollabVerifierBot(storeV1, dir)
    const ctxV1 = fixture.makePluginCtx()
    const tV1 = makeMockTransport({ botOpenId: 'ou_bot_verifier' })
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
    mgrV1.connections.transports.set('bot-verifier', {
      config: storeV1.getBot('bot-verifier')!,
      transport: tV1.transport,
    })
    configureSandbox(mgrV1)

    const p1 = mgrV1.inbound.handleInbound('bot-verifier', tV1.transport, makePeerCollabMsg(), {
      localHandoffOriginHuman: {
        openId: 'ou_verifier_alice',
        unionId: 'on_alice',
        name: 'Alex Chen',
      },
    })
    await waitUntil(() => fixture.liveTurns.length === 1)

    await mgrV1.stop()
    ctxV1.disposePluginFiber()
    await p1
    storeV1.close()

    // Full host restart: live agents are gone -> must replay into the persisted session
    fixture.liveAgents.clear()
    await resetGlobalHotReloadHandoffForTest(dir)

    const storeV2 = new LarkBridgeStore(dir)
    const ctxV2 = fixture.makePluginCtx()
    const tV2 = makeMockTransport({ botOpenId: 'ou_bot_verifier' })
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
    mgrV2.connections.transports.set('bot-verifier', {
      config: storeV2.getBot('bot-verifier')!,
      transport: tV2.transport,
    })

    await mgrV2.inbound.recoverStalePendingTurns()
    await waitUntil(() => fixture.liveTurns.length === 2)
    const replayedTurn = fixture.liveTurns[1]!

    const me = await mgrV2.identity.inspectSessionIdentity({ sessionId: replayedTurn.sessionId })
    expect(me.resolved).toBe(true)
    expect(me.source).toBe('peer_delegated')
    expect(me.unionId).toBe('on_alice')

    const toolRes = await mgrV2.identity.resolveForExecution({
      toolName: 'corp-cli',
      sessionId: replayedTurn.sessionId,
    })
    expect(toolRes.allowed).toBe(true)
    expect(toolRes.source).toBe('peer_delegated')
    expect(toolRes.member?.unionId).toBe('on_alice')

    replayedTurn.complete('重启重放完成')
    await mgrV2.inbound.waitForRecoveries()
    expect(tV2.sentReplies.map((r) => r.text)).toEqual(['重启重放完成'])

    await mgrV2.stop()
    storeV2.close()
  })

  it('isolates same-bot peer-collab turns by originHuman and fails closed on conflicting origins', async () => {
    // Unit-level batch aggregation checks
    expect(
      resolveBatchOriginHuman([
        { unionId: 'on_alice', name: 'Alex Chen' },
        { openId: 'ou_verifier_alice' },
      ], (o) => (o.openId === 'ou_verifier_alice' ? 'on_alice' : undefined)),
    ).toEqual({
      originHuman: { openId: 'ou_verifier_alice', unionId: 'on_alice', name: 'Alex Chen' },
      conflict: false,
    })

    expect(
      resolveBatchOriginHuman([
        { unionId: 'on_alice', name: 'Alex Chen' },
        { unionId: 'on_bob', name: 'Bob' },
      ]),
    ).toEqual({ conflict: true })

    expect(
      resolveBatchOriginHuman([{ unionId: 'on_alice' }, undefined]),
    ).toEqual({ conflict: true })

    expect(
      mergeOriginHuman({ openId: 'ou_1' }, { unionId: 'on_1', name: 'Alex Chen' }),
    ).toEqual({ openId: 'ou_1', unionId: 'on_1', name: 'Alex Chen' })

    // Pipeline-level coalescing isolation: queued peer-collab turns for Alice vs Bob must NOT coalesce
    const dir = makeTempDir('wm-peer-split-')
    const fixture = createPersistentHostFixture()
    const store = new LarkBridgeStore(dir)
    seedCollabVerifierBot(store, dir)
    const ctx = fixture.makePluginCtx()
    const mockT = makeMockTransport({ botOpenId: 'ou_bot_verifier' })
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
    mgr.connections.transports.set('bot-verifier', {
      config: store.getBot('bot-verifier')!,
      transport: mockT.transport,
    })
    configureSandbox(mgr)

    // Turn 1 occupies the thread session slot
    const p1 = mgr.inbound.handleInbound(
      'bot-verifier',
      mockT.transport,
      makePeerCollabMsg({ messageId: 'local_handoff_a1', text: '@_user_1 任务 1' }),
      { localHandoffOriginHuman: { openId: 'ou_verifier_alice', unionId: 'on_alice', name: 'Alex Chen' } },
    )
    await waitUntil(() => fixture.liveTurns.length === 1)

    // While Turn 1 is running, enqueue two peer-collab handoffs from the SAME bot for Alice and Bob
    const p2 = mgr.inbound.handleInbound(
      'bot-verifier',
      mockT.transport,
      makePeerCollabMsg({ messageId: 'local_handoff_a2', text: '@_user_1 任务 2（Alice）' }),
      { localHandoffOriginHuman: { openId: 'ou_verifier_alice', unionId: 'on_alice', name: 'Alex Chen' } },
    )
    const p3 = mgr.inbound.handleInbound(
      'bot-verifier',
      mockT.transport,
      makePeerCollabMsg({ messageId: 'local_handoff_b1', text: '@_user_1 任务 3（Bob）' }),
      { localHandoffOriginHuman: { openId: 'ou_verifier_bob', unionId: 'on_bob', name: 'Bob' } },
    )
    await new Promise((r) => setTimeout(r, 40))

    fixture.liveTurns[0]!.complete('任务 1 完成')
    await waitUntil(() => fixture.liveTurns.length === 2)
    const turn2 = fixture.liveTurns[1]!
    const res2 = await mgr.identity.resolveForExecution({
      toolName: 'corp-cli',
      sessionId: turn2.sessionId,
    })
    expect(res2.allowed).toBe(true)
    expect(res2.member?.unionId).toBe('on_alice')

    turn2.complete('任务 2 完成')
    await waitUntil(() => fixture.liveTurns.length === 3)
    const turn3 = fixture.liveTurns[2]!
    const res3 = await mgr.identity.resolveForExecution({
      toolName: 'corp-cli',
      sessionId: turn3.sessionId,
    })
    expect(res3.allowed).toBe(true)
    expect(res3.member?.unionId).toBe('on_bob')

    turn3.complete('任务 3 完成')
    await Promise.all([p1, p2, p3])
    await mgr.stop()
    store.close()
  })

  it('preserves peer_delegated identity when the originating human steers, while failing closed for other actors', () => {
    const registry = new TurnStateRegistry({
      identity: {
        resolveCanonicalMemberId: (input: { readonly openId?: string; readonly unionId?: string }) => ({
          ...(input.unionId
            ? { unionId: input.unionId }
            : input.openId === 'ou_verifier_alice'
              ? { unionId: 'on_alice' }
              : input.openId === 'ou_verifier_bob'
                ? { unionId: 'on_bob' }
                : {}),
        }),
      },
    } as never)

    const peerCtx = buildExecutingTurnContext(
      { id: 'bot-verifier', larkAppId: 'cli_test_verifier' } as never,
      makePeerCollabMsg(),
      { trigger: 'peer-collab', routeKey: 'r-peer', replyMode: 'new-topic' } as never,
      'Delivery Squad',
      'Leader',
      { openId: 'ou_verifier_alice', unionId: 'on_alice', name: 'Alex Chen' },
    )
    registry.registerExecutingTurnContext('sess-steer', peerCtx)

    // 1. Same originating human steers -> remains attributed to Alex Chen without bot open_id taint
    const rollbackSame = registry.taintExecutingTurnForSteer('sess-steer', {
      senderType: 'user',
      senderOpenId: 'ou_verifier_alice',
      senderUnionId: 'on_alice',
    })
    const afterSame = classifyExecutingTurnActor(registry.getExecutingTurnContext('sess-steer')!)
    expect(afterSame).toEqual({
      kind: 'human',
      source: 'peer_delegated',
      botId: 'bot-verifier',
      unionId: 'on_alice',
      openId: 'ou_verifier_alice',
      displayName: 'Alex Chen',
    })

    // 2. A second steer from a different human -> must fail closed as ambiguous_batch
    const rollbackOther = registry.taintExecutingTurnForSteer('sess-steer', {
      senderType: 'user',
      senderOpenId: 'ou_verifier_bob',
      senderUnionId: 'on_bob',
    })
    expect(classifyExecutingTurnActor(registry.getExecutingTurnContext('sess-steer')!)).toEqual({
      kind: 'ambiguous_batch',
    })

    // Rollback restores the clean single-human state cleanly
    rollbackOther()
    expect(classifyExecutingTurnActor(registry.getExecutingTurnContext('sess-steer')!).kind).toBe(
      'human',
    )
    rollbackSame()
    expect(classifyExecutingTurnActor(registry.getExecutingTurnContext('sess-steer')!).kind).toBe(
      'human',
    )

    // 3. Another bot steering into a peer-collab turn -> must fail closed as ambiguous_batch
    registry.taintExecutingTurnForSteer('sess-steer', {
      senderType: 'bot',
      senderOpenId: 'ou_bot_other',
    })
    expect(classifyExecutingTurnActor(registry.getExecutingTurnContext('sess-steer')!)).toEqual({
      kind: 'ambiguous_batch',
    })
  })

  it('propagates explicit schedule/reminder creator human attribution through LocalPeerBus without escalating unowned automation', async () => {
    const dir = makeTempDir('wm-peer-auto-')
    const fixture = createPersistentHostFixture()
    const store = new LarkBridgeStore(dir)

    store.upsertBot({
      id: 'bot-leader',
      name: 'Leader',
      description: 'Lead',
      larkAppId: 'cli_test_leader',
      larkAppSecret: 'sec_leader',
      enabled: true,
      defaultWorkingDir: dir,
      agentPreset: 'standard',
      useInteractiveCard: false,
      sendIntermediateMessages: false,
      p2pSessionMode: 'chat',
      groupSessionMode: 'thread',
      groupReplyMode: 'new-topic',
      mentionTriggerMode: 'mention_and_active_thread',
      adminUsers: ['on_admin'],
    })
    seedCollabVerifierBot(store, dir)
    store.upsertGroup({
      botId: 'bot-leader',
      chatId: 'oc_team',
      chatName: 'Delivery Squad',
      enabled: true,
      collab: {
        enabled: true,
        coordinatorOpenId: 'ou_bot_leader',
        maxHops: 4,
        multiMentionWaitSec: 8,
        peers: [
          {
            openId: 'ou_bot_verifier',
            name: 'Verifier',
            larkAppId: 'cli_test_verifier',
            localBotId: 'bot-verifier',
            roleSummary: 'Verifier',
            allowHandoff: true,
            allowAsk: true,
          },
        ],
      },
    })

    const ctx = fixture.makePluginCtx()
    const tLeader = makeMockTransport({ botOpenId: 'ou_bot_leader' })
    const tVerifier = makeMockTransport({ botOpenId: 'ou_bot_verifier' })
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
    mgr.connections.transports.set('bot-leader', {
      config: store.getBot('bot-leader')!,
      transport: tLeader.transport,
    })
    mgr.connections.transports.set('bot-verifier', {
      config: store.getBot('bot-verifier')!,
      transport: tVerifier.transport,
    })
    configureSandbox(mgr)

    // Case 1: Schedule with explicit creator -> peer ask inherits creator's identity
    store.upsertScheduleBinding({
      scheduleId: 'sched-patrol',
      enabled: true,
      targets: [{ botId: 'bot-leader', chatId: 'oc_team' }],
      deliveryMode: 'chat',
      notifyOn: 'non_empty',
      createdByUnionId: 'on_alice',
      createdByName: 'Alex Chen',
    })
    store.upsertManagedSession({
      sessionId: 'sess-sched-owned',
      botId: 'bot-leader',
      chatId: 'oc_team',
      routeKey: 'schedule:sched-patrol',
      trigger: 'schedule',
      createdAtMs: Date.now(),
      lastActivityMs: Date.now(),
    })
    const origGetSchedCtx = mgr.schedules.getScheduleIdentityContext.bind(mgr.schedules)
    vi.spyOn(mgr.schedules, 'getScheduleIdentityContext').mockImplementation((sid: string) => {
      if (sid === 'sess-sched-owned') {
        return {
          kind: 'schedule',
          scheduleId: 'sched-patrol',
          botId: 'bot-leader',
          chatId: 'oc_team',
          creatorUnionId: 'on_alice',
          creatorName: 'Alex Chen',
        }
      }
      if (sid === 'sess-sched-unowned') {
        return {
          kind: 'schedule',
          scheduleId: 'sched-orphan',
          botId: 'bot-leader',
          chatId: 'oc_team',
        }
      }
      return origGetSchedCtx(sid)
    })

    const askPromise1 = mgr.localPeerBus.executePeerAsk({
      sessionId: 'sess-sched-owned',
      botId: 'bot-leader',
      chatId: 'oc_team',
      to: 'Verifier',
      question: '请检查定时任务发现的异常',
    })
    await waitUntil(() => fixture.liveTurns.length === 1)
    const askTurn1 = fixture.liveTurns[0]!
    const askIdentity1 = await mgr.identity.resolveForExecution({
      toolName: 'corp-cli',
      sessionId: askTurn1.sessionId,
    })
    expect(askIdentity1.allowed).toBe(true)
    expect(askIdentity1.source).toBe('peer_delegated')
    expect(askIdentity1.member?.unionId).toBe('on_alice')
    askTurn1.complete('已复核')
    await askPromise1

    // Case 2: Unowned schedule (no creator/runAs) -> peer ask MUST NOT escalate to bot admin
    const askPromise2 = mgr.localPeerBus.executePeerAsk({
      sessionId: 'sess-sched-unowned',
      botId: 'bot-leader',
      chatId: 'oc_team',
      to: 'Verifier',
      question: '无主定时任务发起咨询',
    })
    await waitUntil(() => fixture.liveTurns.length === 2)
    const askTurn2 = fixture.liveTurns[1]!
    const askIdentity2 = await mgr.identity.resolveForExecution({
      toolName: 'corp-cli',
      sessionId: askTurn2.sessionId,
    })
    expect(askIdentity2.allowed).toBe(false)
    expect(askIdentity2.code).toBe('non_human_turn_denied')
    askTurn2.complete('无法访问凭证')
    await askPromise2

    await mgr.stop()
    store.close()
  })
})
