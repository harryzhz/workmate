import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { Client } from '@larksuiteoapi/node-sdk'
import {
  type InboundLarkMessage,
  LarkBotTransport,
  type LarkHistoryMessage,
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
    async *listPeerCollabHistoryPages() {
      yield { complete: true, messages: options.history ?? [] }
    },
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

  it('gates schedule LocalPeerBus peer-ask delegation behind explicit delegateCreatorIdentity opt-in with scheduled_peer_delegated audit source', async () => {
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
    const tVerifier = makeMockTransport({
      botOpenId: 'ou_bot_verifier',
      history: [
        {
          messageId: 'om_prev_human',
          senderOpenId: 'ou_verifier_alice',
          senderType: 'user',
          senderName: 'Alex Chen',
          msgType: 'text',
          text: 'Earlier human message in thread',
          createTimeMs: Date.now() - 10_000,
          resources: [],
        },
      ],
    })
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
    mgr.identity.ensureMember({ unionId: 'on_disabled', displayName: 'Disabled User', status: 'disabled' })
    mgr.identity.markGrantAuthorized({
      unionIdOrSlug: 'on_disabled',
      toolName: 'corp-cli',
      accountLabel: 'disabled-profile',
    })

    const origGetSchedCtx = mgr.schedules.getScheduleIdentityContext.bind(mgr.schedules)
    vi.spyOn(mgr.schedules, 'getScheduleIdentityContext').mockImplementation((sid: string) => {
      if (sid === 'sess-sched-default-off') {
        return {
          kind: 'schedule',
          scheduleId: 'sched-default-off',
          botId: 'bot-leader',
          chatId: 'oc_team',
          creatorUnionId: 'on_alice',
          creatorName: 'Alex Chen',
        }
      }
      if (sid === 'sess-sched-opt-in') {
        return {
          kind: 'schedule',
          scheduleId: 'sched-opt-in',
          botId: 'bot-leader',
          chatId: 'oc_team',
          creatorUnionId: 'on_alice',
          creatorName: 'Alex Chen',
          delegateCreatorIdentity: true,
        }
      }
      if (sid === 'sess-sched-disabled') {
        return {
          kind: 'schedule',
          scheduleId: 'sched-disabled',
          botId: 'bot-leader',
          chatId: 'oc_team',
          creatorUnionId: 'on_alice',
          runAsUnionId: 'on_disabled',
          delegateCreatorIdentity: true,
        }
      }
      if (sid === 'sess-sched-unowned') {
        return {
          kind: 'schedule',
          scheduleId: 'sched-orphan',
          botId: 'bot-leader',
          chatId: 'oc_team',
          delegateCreatorIdentity: true,
        }
      }
      return origGetSchedCtx(sid)
    })

    // Case 1: Default OFF (delegateCreatorIdentity omitted) -> MUST fail closed even with creator and thread history
    const askOff = mgr.localPeerBus.executePeerAsk({
      sessionId: 'sess-sched-default-off',
      botId: 'bot-leader',
      chatId: 'oc_team',
      to: 'Verifier',
      question: '默认关闭时发起咨询',
    })
    await waitUntil(() => fixture.liveTurns.length === 1)
    const askTurnOff = fixture.liveTurns[0]!
    const identityOff = await mgr.identity.resolveForExecution({
      toolName: 'corp-cli',
      sessionId: askTurnOff.sessionId,
    })
    expect(identityOff.allowed).toBe(false)
    expect(identityOff.code).toBe('non_human_turn_denied')
    askTurnOff.complete('拒绝访问')
    await askOff

    // Case 2: Explicit opt-in (delegateCreatorIdentity: true) -> delegates creator with source === scheduled_peer_delegated
    const askOn = mgr.localPeerBus.executePeerAsk({
      sessionId: 'sess-sched-opt-in',
      botId: 'bot-leader',
      chatId: 'oc_team',
      to: 'Verifier',
      question: '显式开启白名单后发起咨询',
    })
    await waitUntil(() => fixture.liveTurns.length === 2)
    const askTurnOn = fixture.liveTurns[1]!
    const identityOn = await mgr.identity.resolveForExecution({
      toolName: 'corp-cli',
      sessionId: askTurnOn.sessionId,
    })
    expect(identityOn.allowed).toBe(true)
    expect(identityOn.source).toBe('scheduled_peer_delegated')
    expect(identityOn.member?.unionId).toBe('on_alice')
    const auditRows = store.db
      .prepare('SELECT reason, outcome, union_id FROM identity_audit_events WHERE session_id = ?')
      .all(askTurnOn.sessionId) as Array<{ reason: string; outcome: string; union_id: string }>
    expect(auditRows.some((r) => r.outcome === 'allowed' && r.reason === 'scheduled_peer_delegated' && r.union_id === 'on_alice')).toBe(true)
    askTurnOn.complete('已复核')
    await askOn

    // Case 3: Disabled member -> refused even with delegateCreatorIdentity: true
    const askDisabled = mgr.localPeerBus.executePeerAsk({
      sessionId: 'sess-sched-disabled',
      botId: 'bot-leader',
      chatId: 'oc_team',
      to: 'Verifier',
      question: '禁用成员不应被透传',
    })
    await waitUntil(() => fixture.liveTurns.length === 3)
    const askTurnDisabled = fixture.liveTurns[2]!
    const identityDisabled = await mgr.identity.resolveForExecution({
      toolName: 'corp-cli',
      sessionId: askTurnDisabled.sessionId,
    })
    expect(identityDisabled.allowed).toBe(false)
    expect(identityDisabled.code).toBe('non_human_turn_denied')
    askTurnDisabled.complete('无法访问凭证')
    await askDisabled

    // Case 4: Unowned schedule (no creator/runAs) even with delegateCreatorIdentity: true -> MUST NOT escalate to bot admin
    const askUnowned = mgr.localPeerBus.executePeerAsk({
      sessionId: 'sess-sched-unowned',
      botId: 'bot-leader',
      chatId: 'oc_team',
      to: 'Verifier',
      question: '无主定时任务发起咨询',
    })
    await waitUntil(() => fixture.liveTurns.length === 4)
    const askTurnUnowned = fixture.liveTurns[3]!
    const identityUnowned = await mgr.identity.resolveForExecution({
      toolName: 'corp-cli',
      sessionId: askTurnUnowned.sessionId,
    })
    expect(identityUnowned.allowed).toBe(false)
    expect(identityUnowned.code).toBe('non_human_turn_denied')
    askTurnUnowned.complete('无法访问凭证')
    await askUnowned

    await mgr.stop()
    store.close()
  })

  function seedCollabPair(storeV1: LarkBridgeStore, dir: string) {
    storeV1.upsertBot({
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
    seedCollabVerifierBot(storeV1, dir)
    storeV1.upsertGroup({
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
    storeV1.upsertSenderProfile({
      botId: 'bot-leader',
      openId: 'ou_leader_alice',
      unionId: 'on_alice',
      name: 'Alex Chen',
      senderType: 'user',
    })
    storeV1.upsertSenderProfile({
      botId: 'bot-leader',
      openId: 'ou_leader_bob',
      unionId: 'on_bob',
      name: 'Bob',
      senderType: 'user',
    })
  }

  async function expireQuestions(mgr: LarkBridgeManager, sessions: string[]) {
    vi.useFakeTimers()
    try {
      const pending = sessions.map(sessionId => mgr.agentAskUser({
        sessionId, timeoutMs: 5000, questions: [{ id: 'color', question: '颜色？' }],
      }))
      await vi.advanceTimersByTimeAsync(5000)
      expect(await Promise.all(pending)).toMatchObject(sessions.map(() => ({ status: 'pending' })))
    } finally { vi.useRealTimers() }
  }

  async function answerTwice(mgr: LarkBridgeManager, sessionId: string, operatorOpenId: string) {
    const card = mgr.questions.listPending().find(q => q.sessionId === sessionId)!
    expect(card.requesterOpenId).toBe(operatorOpenId)
    const click = {
      botId: card.botId, larkAppId: mgr.store.getBot(card.botId)!.larkAppId,
      chatId: card.chatId, messageId: card.cardMessageId, operatorOpenId,
      actionValue: { kind: 'dsh_ask_user', questionId: card.id, mode: 'form' },
      formValue: { custom_0: '青色' },
    }
    await Promise.all([mgr.questions.handleCardAction(click), mgr.questions.handleCardAction(click)])
  }

  it.each([
    'timeout', 'api-error', 'empty', 'wrong-open', 'wrong-open-no-union', 'cached', 'swapped', 'no-union', 'formal',
  ] as const)('checks the SDK response before using a late-answer tool grant (%s)', async scenario => {
    const dir = makeTempDir()
    const fixture = createPersistentHostFixture()
    const store = new LarkBridgeStore(dir)
    seedCollabVerifierBot(store, dir)
    const mgr = new LarkBridgeManager(fixture.makePluginCtx(), {
      dataDir: dir, publicBaseUrl: '', idleSweepIntervalMs: 0, maxAuditEvents: 100,
      autoInstallCliAndSkill: false, enableInstanceLock: false,
    }, store)
    const bot = store.getBot('bot-verifier')!
    const { transport } = makeMockTransport({ botOpenId: 'ou_bot_verifier' })
    mgr.connections.transports.set(bot.id, { config: bot, transport })
    configureSandbox(mgr)
    const openId = 'ou_original'
    const temporary = 'open:ou_original'
    if (scenario !== 'formal') {
      mgr.identity.ensureMember({ unionId: temporary })
      mgr.identity.markGrantAuthorized({ unionIdOrSlug: temporary, toolName: 'corp-cli' })
    }
    if (!['formal', 'wrong-open', 'cached'].includes(scenario)) mgr.identity.resetMember('on_bob', 'corp-cli')
    mgr.questions.start()
    vi.spyOn(mgr.facade, 'sendOriginCard').mockResolvedValue({ messageId: 'om_card' })
    vi.spyOn(mgr.facade, 'patchOriginCard').mockResolvedValue(undefined)
    try {
      const inbound = mgr.inbound.handleInbound(bot.id, transport, makePeerCollabMsg({
        localBusSynthetic: false, messageId: 'om_human', senderType: 'user', senderOpenId: openId,
      }))
      await waitUntil(() => fixture.liveTurns.length === 1)
      const first = fixture.liveTurns[0]!
      const { sessionId } = first
      await expireQuestions(mgr, [sessionId])
      first.complete('请在原卡回答')
      await inbound
      await answerTwice(mgr, sessionId, openId)
      await waitUntil(() => fixture.liveTurns.length === 2)
      expect(fixture.liveTurns[1]!.sessionId).toBe(sessionId)
      expect(mgr.questions.listRecent()).toMatchObject([{ status: 'answered' }])

      // Use the real directory and its caches, with only the SDK request stubbed.
      const directory = new LarkBotTransport(bot, { onMessage: () => {} })
      const client = (directory as unknown as { client: Client }).client
      const get = vi.spyOn(client.contact.user, 'get')
      mgr.connections.transports.set(bot.id, { config: bot, transport: directory })
      if (scenario === 'cached') {
        get.mockResolvedValueOnce({ code: 0, data: { user: { open_id: openId, union_id: 'on_bob' } } })
        await directory.resolveUserSummary(openId)
        get.mockClear()
      }
      get.mockImplementation(async () => {
        if (scenario === 'timeout' || scenario === 'cached') throw new Error('timeout')
        if (scenario === 'empty') return { code: 0 }
        if (scenario === 'swapped') {
          mgr.connections.transports.set(bot.id, { config: { ...bot, larkAppId: 'cli_other' }, transport: directory })
        }
        const user = {
          open_id: scenario.startsWith('wrong-open') ? 'ou_other' : openId,
          ...(scenario.endsWith('no-union') ? {} : { union_id: 'on_bob' }),
        }
        return { code: scenario === 'api-error' ? 41050 : 0, data: { user } }
      })
      const inspect = () => mgr.identity.inspectSessionIdentity({ sessionId })
      const execute = () => mgr.identity.resolveForExecution({ sessionId, toolName: 'corp-cli' })
      const valid = scenario === 'formal' || scenario === 'no-union'
      const unionId = scenario === 'formal' ? 'on_bob' : temporary
      const expected = valid ? { resolved: true, unionId, source: 'question_reply' } : { resolved: false }
      if (['api-error', 'wrong-open', 'cached', 'formal'].includes(scenario)) {
        expect(await inspect()).toMatchObject(expected)
      }
      expect(await execute()).toMatchObject(valid
        ? { allowed: true, member: { unionId }, source: 'question_reply' }
        : { allowed: false, code: 'missing_sender_identity' })
      expect(await inspect()).toMatchObject(expected)
      expect(get).toHaveBeenCalledWith({ path: { user_id: openId }, params: { user_id_type: 'open_id' } })
      expect(get).toHaveBeenCalledTimes(scenario === 'no-union' ? 2 : 1)
      expect(store.getSenderProfile(bot.id, openId)?.unionId).toBeUndefined()
      expect(fixture.liveAgents.get(sessionId)?.followupCalls).toBe(2)
      if (scenario === 'no-union') {
        get.mockResolvedValue({ code: 0, data: { user: { open_id: openId, union_id: 'on_bob' } } })
        expect(await execute()).toMatchObject({ allowed: false, code: 'auth_required', member: { unionId: 'on_bob' } })
        expect(await inspect()).toMatchObject({ resolved: true, unionId: 'on_bob' })
        expect(get).toHaveBeenCalledTimes(3)
      }
    } finally {
      mgr.connections.transports.set(bot.id, { config: bot, transport })
      fixture.liveTurns[1]?.complete('已确认')
      await mgr.stop()
      store.close()
    }
  })

  it('resumes both a direct and a LocalBus question under the same member, once per original session', async () => {
    const dir = makeTempDir()
    const fixture = createPersistentHostFixture()
    const store = new LarkBridgeStore(dir)
    seedCollabPair(store, dir)
    const mgr = new LarkBridgeManager(fixture.makePluginCtx(), {
      dataDir: dir, publicBaseUrl: '', idleSweepIntervalMs: 0, maxAuditEvents: 100,
      autoInstallCliAndSkill: false, enableInstanceLock: false,
    }, store)
    const source = store.getBot('bot-verifier')!
    const target = store.getBot('bot-leader')!
    const { transport } = makeMockTransport({ botOpenId: 'ou_bot_verifier' })
    mgr.connections.transports.set(source.id, { config: source, transport })
    mgr.connections.transports.set(target.id, {
      config: target, transport: makeMockTransport({ botOpenId: 'ou_bot_leader' }).transport,
    })
    configureSandbox(mgr)
    mgr.questions.start()
    vi.spyOn(mgr.facade, 'sendOriginCard').mockImplementation(async origin => ({ messageId: 'om_card_' + origin.botId }))
    vi.spyOn(mgr.facade, 'patchOriginCard').mockResolvedValue(undefined)
    const msg = makePeerCollabMsg({
      localBusSynthetic: false, messageId: 'om_human', senderType: 'user',
      senderOpenId: 'ou_verifier_bob', senderUnionId: 'on_bob',
    })
    const inbound = mgr.inbound.handleInbound(source.id, transport, msg)
    await waitUntil(() => fixture.liveTurns.length === 1)
    const direct = fixture.liveTurns[0]!
    await mgr.localPeerBus.dispatchLocalHandoff({
      bot: source, transport, msg, decision: { replyMode: 'new-topic' },
      pending: {
        targetOpenId: 'ou_bot_leader', targetName: target.name, targetLocalBotId: target.id,
        targetAppId: target.larkAppId, mode: 'local', summary: '请确认颜色',
        artifacts: [], files: [], stagedAtMs: Date.now(),
      },
      traceId: 'tr-color', sessionId: direct.sessionId, deliveredRouteKey: 'cli_test_verifier:oc_team:om_root_1',
      replyText: '收到', hopIndex: 0,
    })
    await waitUntil(() => fixture.liveTurns.length === 2)
    const delegated = fixture.liveTurns[1]!
    const cases = [
      { turn: direct, operatorOpenId: 'ou_verifier_bob' },
      { turn: delegated, operatorOpenId: 'ou_leader_bob' },
    ]
    await expireQuestions(mgr, cases.map(({ turn }) => turn.sessionId))
    for (const { turn } of cases) turn.complete('请在原卡回答')
    await inbound
    await waitUntil(() => cases.every(({ turn }) => !mgr.inbound.getExecutingTurnContext(turn.sessionId)))

    for (const { turn, operatorOpenId } of cases) {
      const { sessionId } = turn
      await answerTwice(mgr, sessionId, operatorOpenId)
      await waitUntil(() => fixture.liveTurns.some(t => t.sessionId === sessionId && t !== turn))
      const resumed = mgr.inbound.getExecutingTurnContext(sessionId)!
      expect(classifyExecutingTurnActor(resumed).kind).toBe('non_human')
      expect(await mgr.identity.inspectSessionIdentity({ sessionId })).toMatchObject({
        resolved: true, source: 'question_reply', unionId: 'on_bob',
      })
      expect(await mgr.identity.resolveForExecution({ sessionId, toolName: 'corp-cli' })).toMatchObject({
        allowed: true, source: 'question_reply', member: { unionId: 'on_bob' },
      })
      fixture.liveTurns.at(-1)!.complete('已确认青色')
      await waitUntil(() => !mgr.inbound.getExecutingTurnContext(sessionId))
      expect(fixture.liveAgents.get(sessionId)?.followupCalls).toBe(2)
    }
    expect(mgr.questions.listRecent().map(q => q.status)).toEqual(['answered', 'answered'])
    expect(fixture.liveTurns).toHaveLength(4)
    await mgr.stop()
    store.close()
  })

  it('preserves scheduled_peer_delegated across hot-reload reattach and multi-hop handoffs, resets on real human reply, and blocks recovery thread-history scraping when opt-in is off', async () => {
    const dir = makeTempDir('wm-peer-sched-cont-')
    const fixture = createPersistentHostFixture()
    const storeV1 = new LarkBridgeStore(dir)

    seedCollabPair(storeV1, dir)

    const ctxV1 = fixture.makePluginCtx()
    const tLeaderV1 = makeMockTransport({ botOpenId: 'ou_bot_leader' })
    const tVerifierV1 = makeMockTransport({ botOpenId: 'ou_bot_verifier' })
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
    mgrV1.connections.transports.set('bot-leader', {
      config: storeV1.getBot('bot-leader')!,
      transport: tLeaderV1.transport,
    })
    mgrV1.connections.transports.set('bot-verifier', {
      config: storeV1.getBot('bot-verifier')!,
      transport: tVerifierV1.transport,
    })
    configureSandbox(mgrV1)
    mgrV1.identity.ensureMember({ unionId: 'on_bob', displayName: 'Bob' })
    mgrV1.identity.markGrantAuthorized({
      unionIdOrSlug: 'on_bob',
      toolName: 'corp-cli',
      accountLabel: 'bob-profile',
    })

    // Part A: Hop 1 receives scheduled delegated origin -> persists in pending_turns -> hot-reload reattach preserves scheduled_peer_delegated
    const pHop1 = mgrV1.inbound.handleInbound(
      'bot-verifier',
      tVerifierV1.transport,
      makePeerCollabMsg({
        messageId: 'local_handoff_sched_on_1',
        localBusAutomationOrigin: true,
      }),
      {
        localHandoffOriginHuman: {
          openId: 'ou_verifier_alice',
          unionId: 'on_alice',
          name: 'Alex Chen',
          delegatedFromSchedule: true,
        },
      },
    )
    await waitUntil(() => fixture.liveTurns.length === 1)
    const hop1Turn = fixture.liveTurns[0]!
    const beforeSwap = await mgrV1.identity.resolveForExecution({
      toolName: 'corp-cli',
      sessionId: hop1Turn.sessionId,
    })
    expect(beforeSwap.allowed).toBe(true)
    expect(beforeSwap.source).toBe('scheduled_peer_delegated')
    expect(beforeSwap.member?.unionId).toBe('on_alice')

    // Trigger lossless hot-reload swap while hop 1 is running
    markBridgeHotReloadSwap(dir, 'upd_sched_deleg')
    await mgrV1.stop()
    ctxV1.disposePluginFiber()
    await pHop1
    storeV1.close()

    // Boot V2 manager and reattach the live turn
    const storeV2 = new LarkBridgeStore(dir)
    const ctxV2 = fixture.makePluginCtx()
    const tLeaderV2 = makeMockTransport({ botOpenId: 'ou_bot_leader' })
    const tVerifierV2 = makeMockTransport({
      botOpenId: 'ou_bot_verifier',
      history: [
        {
          messageId: 'om_stranger_earlier',
          senderOpenId: 'ou_verifier_bob',
          senderType: 'user',
          senderName: 'Bob',
          msgType: 'text',
          text: 'Unrelated earlier human',
          createTimeMs: Date.now() - 20_000,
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
    mgrV2.connections.transports.set('bot-leader', {
      config: storeV2.getBot('bot-leader')!,
      transport: tLeaderV2.transport,
    })
    mgrV2.connections.transports.set('bot-verifier', {
      config: storeV2.getBot('bot-verifier')!,
      transport: tVerifierV2.transport,
    })

    await mgrV2.inbound.recoverStalePendingTurns()
    await waitUntil(() => Boolean(mgrV2.inbound.getExecutingTurnContext(hop1Turn.sessionId)))

    const afterSwap = await mgrV2.identity.resolveForExecution({
      toolName: 'corp-cli',
      sessionId: hop1Turn.sessionId,
    })
    expect(afterSwap.allowed).toBe(true)
    expect(afterSwap.source).toBe('scheduled_peer_delegated')
    expect(afterSwap.member?.unionId).toBe('on_alice')

    // Multi-hop (hop 2): Verifier (recovered scheduled_peer_delegated turn) hands off to Leader -> preserves scheduled_peer_delegated
    const hop2Dispatch = await mgrV2.localPeerBus.dispatchLocalHandoff({
      bot: storeV2.getBot('bot-verifier')!,
      transport: tVerifierV2.transport,
      msg: makePeerCollabMsg({
        messageId: 'local_handoff_sched_on_1',
        localBusAutomationOrigin: true,
      }),
      decision: { replyMode: 'new-topic' },
      pending: {
        targetOpenId: 'ou_bot_leader',
        targetName: 'Leader',
        targetLocalBotId: 'bot-leader',
        targetAppId: 'cli_test_leader',
        mode: 'local',
        summary: '二跳交棒给 Leader',
        artifacts: [],
        files: [],
        stagedAtMs: Date.now(),
      },
      traceId: 'tr-hop2-sched',
      sessionId: hop1Turn.sessionId,
      deliveredRouteKey: 'cli_test_verifier:oc_team:om_root_1',
      sentReply: { messageId: 'om_verifier_done_1', rootId: 'om_root_1', threadId: 'omt_thread_1' },
      replyText: '复核通过',
      hopIndex: 1,
    })
    expect(hop2Dispatch.delivered).toBe(true)
    await waitUntil(() => fixture.liveTurns.length === 2)
    const hop2Turn = fixture.liveTurns[1]!
    const hop2Identity = await mgrV2.identity.resolveForExecution({
      toolName: 'corp-cli',
      sessionId: hop2Turn.sessionId,
    })
    expect(hop2Identity.allowed).toBe(true)
    expect(hop2Identity.source).toBe('scheduled_peer_delegated')
    expect(hop2Identity.member?.unionId).toBe('on_alice')

    hop1Turn.complete('hop1 done')
    hop2Turn.complete('hop2 done')
    await waitUntil(() => !mgrV2.inbound.getExecutingTurnContext(hop1Turn.sessionId))
    await waitUntil(() => !mgrV2.inbound.getExecutingTurnContext(hop2Turn.sessionId))

    // Once a real human (Bob) replies in the same thread, attribution resets to human_turn (and its handoff becomes peer_delegated)
    const pHuman = mgrV2.inbound.handleInbound('bot-verifier', tVerifierV2.transport, {
      botId: 'bot-verifier',
      larkAppId: 'cli_test_verifier',
      botOpenId: 'ou_bot_verifier',
      messageId: 'om_bob_human_override',
      chatId: 'oc_team',
      chatType: 'group',
      rootId: 'om_root_1',
      threadId: 'omt_thread_1',
      msgType: 'text',
      senderOpenId: 'ou_verifier_bob',
      senderUnionId: 'on_bob',
      senderType: 'user',
      text: '@_user_1 我来亲自确认并继续',
      rawContent: '{"text":"@_user_1 我来亲自确认并继续"}',
      mentions: [{ key: '@_user_1', openId: 'ou_bot_verifier', name: 'Verifier' }],
      imageKeys: [],
      createTimeMs: Date.now(),
    })
    await waitUntil(() => fixture.liveTurns.length === 3)
    const humanTurn = fixture.liveTurns[2]!
    const humanIdentity = await mgrV2.identity.resolveForExecution({
      toolName: 'corp-cli',
      sessionId: humanTurn.sessionId,
    })
    expect(humanIdentity.allowed).toBe(true)
    expect(humanIdentity.source).toBe('human_turn')
    expect(humanIdentity.member?.unionId).toBe('on_bob')

    // Handoff from that real human turn resolves as regular peer_delegated (NOT scheduled_peer_delegated)
    await mgrV2.localPeerBus.dispatchLocalHandoff({
      bot: storeV2.getBot('bot-verifier')!,
      transport: tVerifierV2.transport,
      msg: {
        botId: 'bot-verifier',
        larkAppId: 'cli_test_verifier',
        botOpenId: 'ou_bot_verifier',
        messageId: 'om_bob_human_override',
        chatId: 'oc_team',
        chatType: 'group',
        rootId: 'om_root_1',
        threadId: 'omt_thread_1',
        msgType: 'text',
        senderOpenId: 'ou_verifier_bob',
        senderUnionId: 'on_bob',
        senderType: 'user',
        text: '@_user_1 我来亲自确认并继续',
        rawContent: '{}',
        mentions: [],
        imageKeys: [],
        createTimeMs: Date.now(),
      },
      decision: { replyMode: 'new-topic' },
      pending: {
        targetOpenId: 'ou_bot_leader',
        targetName: 'Leader',
        targetLocalBotId: 'bot-leader',
        targetAppId: 'cli_test_leader',
        mode: 'local',
        summary: '人工接管后的交棒',
        artifacts: [],
        files: [],
        stagedAtMs: Date.now(),
      },
      traceId: 'tr-human-override-handoff',
      sessionId: humanTurn.sessionId,
      deliveredRouteKey: 'cli_test_verifier:oc_team:om_root_1',
      sentReply: { messageId: 'om_verifier_bob_done', rootId: 'om_root_1', threadId: 'omt_thread_1' },
      replyText: '已收到 Bob 指示',
      hopIndex: 0,
    })
    await waitUntil(() => fixture.liveTurns.length === 4)
    const humanHandoffTurn = fixture.liveTurns[3]!
    const humanHandoffIdentity = await mgrV2.identity.resolveForExecution({
      toolName: 'corp-cli',
      sessionId: humanHandoffTurn.sessionId,
    })
    expect(humanHandoffIdentity.allowed).toBe(true)
    expect(humanHandoffIdentity.source).toBe('peer_delegated')
    expect(humanHandoffIdentity.member?.unionId).toBe('on_bob')

    humanTurn.complete('human turn done')
    humanHandoffTurn.complete('human handoff done')
    await pHuman
    await mgrV2.stop()
    ctxV2.disposePluginFiber()
    storeV2.close()

    // Part B: Automation-origin LocalBus handoff with delegateCreatorIdentity=false (NO originHuman)
    // MUST NOT scrape unrelated thread history even across hot-reload recovery!
    const dirOff = makeTempDir('wm-peer-sched-off-rec-')
    const fixtureOff = createPersistentHostFixture()
    const storeOff1 = new LarkBridgeStore(dirOff)
    seedCollabVerifierBot(storeOff1, dirOff)
    const ctxOff1 = fixtureOff.makePluginCtx()
    const tOff1 = makeMockTransport({ botOpenId: 'ou_bot_verifier' })
    const mgrOff1 = new LarkBridgeManager(
      ctxOff1,
      {
        dataDir: dirOff,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      storeOff1,
    )
    mgrOff1.connections.transports.set('bot-verifier', {
      config: storeOff1.getBot('bot-verifier')!,
      transport: tOff1.transport,
    })
    configureSandbox(mgrOff1)

    const pOff = mgrOff1.inbound.handleInbound(
      'bot-verifier',
      tOff1.transport,
      makePeerCollabMsg({
        messageId: 'local_handoff_sched_off_1',
        localBusAutomationOrigin: true,
      }),
    )
    await waitUntil(() => fixtureOff.liveTurns.length === 1)
    const offTurn = fixtureOff.liveTurns[0]!
    const offBeforeSwap = await mgrOff1.identity.resolveForExecution({
      toolName: 'corp-cli',
      sessionId: offTurn.sessionId,
    })
    expect(offBeforeSwap.allowed).toBe(false)
    expect(offBeforeSwap.code).toBe('non_human_turn_denied')

    markBridgeHotReloadSwap(dirOff, 'upd_sched_off')
    await mgrOff1.stop()
    ctxOff1.disposePluginFiber()
    await pOff
    storeOff1.close()

    const storeOff2 = new LarkBridgeStore(dirOff)
    const ctxOff2 = fixtureOff.makePluginCtx()
    const tOff2 = makeMockTransport({
      botOpenId: 'ou_bot_verifier',
      history: [
        {
          messageId: 'om_unrelated_human',
          senderOpenId: 'ou_verifier_alice',
          senderType: 'user',
          senderName: 'Alex Chen',
          msgType: 'text',
          text: 'Earlier human in thread',
          createTimeMs: Date.now() - 10_000,
          resources: [],
        },
      ],
    })
    const mgrOff2 = new LarkBridgeManager(
      ctxOff2,
      {
        dataDir: dirOff,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      storeOff2,
    )
    mgrOff2.connections.transports.set('bot-verifier', {
      config: storeOff2.getBot('bot-verifier')!,
      transport: tOff2.transport,
    })

    await mgrOff2.inbound.recoverStalePendingTurns()
    await waitUntil(() => Boolean(mgrOff2.inbound.getExecutingTurnContext(offTurn.sessionId)))

    const offAfterSwap = await mgrOff2.identity.resolveForExecution({
      toolName: 'corp-cli',
      sessionId: offTurn.sessionId,
    })
    expect(offAfterSwap.allowed).toBe(false)
    expect(offAfterSwap.code).toBe('non_human_turn_denied')

    offTurn.complete('done')
    await mgrOff2.stop()
    ctxOff2.disposePluginFiber()
    storeOff2.close()
  })
})
