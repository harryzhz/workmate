import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import {
  decideLarkRouting, parseTriageVerdict, type InboundLarkMessage, type LarkBotTransport, type SendLarkProactiveOptions,
} from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveFeishuApprovalOrigin } from '../src/approval-policy.js'
import { LarkBridgeManager, LarkBridgeStore } from '../src/index.js'
import { routedPeerTrigger } from '../src/inbound/topic-settlement.js'
import { readTopicWork, reconcileTopicHistory } from '../src/storage/topic-evidence.js'
import { taskPage } from '../src/topics/task-service.js'

const tempDirs: string[] = []

function makeTempDir(prefix = 'wm-collab-guards-'): string {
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
  readonly prompt: string
  readonly complete: (finalText: string) => void
}

function createBridgeTestHost() {
  const listeners = new Set<(session: Session, event: SessionEvent) => void>()
  const liveAgents = new Map<
    string,
    {
      agent: Agent & { status: string; followup: (msg: unknown) => void }
      events: SessionEvent[]
      disposeSpy: ReturnType<typeof vi.fn>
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
    }

    record.agent = {
      id: sessionId,
      session,
      status: 'idle',
      inbox: { hasPending: false },
      followup: (rawMsg: unknown) => {
        const userMsg = rawMsg as { id?: string; content?: Array<{ type: string; text?: string }> }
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
          data: { id: userMsg.id, turn, content: userMsg.content ?? [] },
        } as unknown as SessionEvent)
        liveTurns.push({
          sessionId,
          turn,
          prompt: userMsg.content?.map((block) => block.text ?? '').join('') ?? '',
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
      },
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
      fn()
      return () => {}
    },
    on: (name: string, fn: (session: Session, event: SessionEvent) => void) => {
      if (name === 'session/event') listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
  } as unknown as Context

  return { ctx, liveTurns }
}

function makeMockTransport(botOpenId: string) {
  const sentReplies: Array<{ readonly text?: string }> = []
  const transport = {
    state: { connected: true, botOpenId },
    addReaction: vi.fn(async () => 'rx_1'),
    removeReaction: vi.fn(async () => {}),
    sendReply: vi.fn(async (input: { readonly text?: string }) => {
      sentReplies.push({ ...(input.text ? { text: input.text } : {}) })
      return {
        messageId: `om_reply_${botOpenId}_${sentReplies.length}`,
        rootId: 'om_root_0',
        threadId: 'omt_thread_0',
      }
    }),
    getCachedUserName: vi.fn(() => undefined),
    getCachedUserProfile: vi.fn(() => undefined),
    resolveUserName: vi.fn(async () => undefined),
    resolveUserSummary: vi.fn(async () => undefined),
    listMessages: vi.fn(async () => []),
  } as unknown as LarkBotTransport
  return { transport, sentReplies }
}

function createQueuedTeam(maxHops: number) {
  const dataDir = makeTempDir()
  const { ctx, liveTurns } = createBridgeTestHost()
  const store = new LarkBridgeStore(dataDir)
  const manager = new LarkBridgeManager(ctx, {
    dataDir, publicBaseUrl: '', idleSweepIntervalMs: 0, maxAuditEvents: 200,
    autoInstallCliAndSkill: false, enableInstanceLock: false,
  }, store)
  const chatId = 'oc_team'
  const members = ['Alpha', 'Beta'].map((name) => {
    const id = name.toLowerCase()
    const bot = store.upsertBot({
      id, name, larkAppId: `cli_${id}`, larkAppSecret: `sec_${id}`, defaultWorkingDir: dataDir,
      groupAccessMode: 'all_joined', groupSessionMode: 'chat',
      router: { enabled: true, scope: 'passive_only', coalesceQueuedMessages: true },
    })
    store.mergeDiscoveredChats(id, [{ botId: id, botName: name, larkAppId: bot.larkAppId, chatId, name: 'Team' }])
    const { transport } = makeMockTransport(`ou_${id}`)
    manager.connections.transports.set(id, { config: bot, transport })
    return { memberId: id, botId: id, roleName: name }
  })
  store.upsertCollabTeam({ id: 'team', name: 'Team', members, coordinatorMemberId: 'alpha', maxHops })
  store.upsertCollabTeamBinding({
    teamId: 'team', chatId, enabled: true, resolvedPeerOpenIds: { alpha: { beta: 'ou_beta' } },
  })
  const transport = manager.connections.getTransport('alpha')!
  const send = (kind: 'busy' | 'human' | 'peer') => {
    const mentions = [{ key: '@_user_1', openId: 'ou_alpha', name: 'Alpha' }]
    if (kind === 'human') mentions.push({ key: '@_user_2', openId: 'ou_beta', name: 'Beta' })
    const text = {
      busy: '@_user_1 开始核对',
      human: '@_user_1 @_user_2 请说明缺失的行数',
      peer: '@_user_1 字段已复核',
    }[kind]
    return manager.inbound.handleInbound('alpha', transport, {
      botId: 'alpha', larkAppId: 'cli_alpha', botOpenId: 'ou_alpha', messageId: `om_${kind}`,
      chatId, chatType: 'group', msgType: 'text', rootId: 'om_root', threadId: 'omt_team',
      senderType: kind === 'peer' ? 'bot' : 'user', senderOpenId: kind === 'peer' ? 'ou_beta' : 'ou_user',
      localBusSynthetic: kind === 'peer', text, rawContent: '{}', mentions, imageKeys: [], createTimeMs: Date.now(),
    })
  }
  return { manager, store, liveTurns, send }
}

describe('coalesced human multi-mention and peer handoff', () => {
  it.each([
    { humanFirst: true, firstTurn: true, maxHops: 1 },
    { humanFirst: false, firstTurn: true, maxHops: 1 },
    { humanFirst: true, firstTurn: false, maxHops: 1 },
    { humanFirst: false, firstTurn: false, maxHops: 1 },
    { humanFirst: true, firstTurn: false, maxHops: 2 },
  ])('humanFirst=$humanFirst firstTurn=$firstTurn maxHops=$maxHops', async ({ humanFirst, firstTurn, maxHops }) => {
    const { manager, store, liveTurns, send } = createQueuedTeam(maxHops)
    try {
      const busy = send('busy')
      await waitUntil(() => liveTurns.length === 1)
      const acquire = manager.sessions.acquireAgent.bind(manager.sessions)
      vi.spyOn(manager.sessions, 'acquireAgent').mockImplementation(async (...args) => ({
        ...await acquire(...args), isNew: firstTurn,
      }))
      const slots = vi.spyOn(manager.sessions, 'acquireCoalescedTurnSlot')
      const first = send(humanFirst ? 'human' : 'peer')
      await waitUntil(() => slots.mock.calls.length === 1)
      const second = send(humanFirst ? 'peer' : 'human')
      await waitUntil(() => slots.mock.calls.length === 2)
      liveTurns[0]!.complete('核对中')
      await waitUntil(() => liveTurns.length === 2)
      const { prompt, sessionId, complete } = liveTurns[1]!
      expect(prompt.includes('<collab_peers ')).toBe(firstTurn)
      expect(prompt).toContain('请说明缺失的行数')
      expect(prompt).toContain('字段已复核')
      expect(prompt).toContain('同时提及了协作伙伴（Beta）')
      if (maxHops === 1) {
        expect(prompt).toContain('禁止继续交棒')
        expect(prompt).toContain('仅当只差继续接力')
        expect(prompt).not.toMatch(/handoff --to|需要其他伙伴补充|礼貌性互回/)
        for (const immediate of [false, true]) {
          await expect(manager.peerCollab.stageOrDispatchHandoff({
            sessionId, to: 'Beta', summary: '复核行数', immediate, enforceCliScope: true,
          })).rejects.toMatchObject({ code: 'peer_collab_final_round', status: 409 })
        }
      } else {
        expect(prompt).toMatch(/需要其他伙伴补充.*handoff --to/)
        expect(prompt).not.toContain('禁止继续交棒')
      }
      complete('核对完毕')
      await Promise.all([busy, first, second])
      expect(liveTurns).toHaveLength(2)
    } finally {
      await manager.stop()
      store.close()
    }
  })
})

describe('PR-1B end-to-end protocol guards (multi-hop originHuman, synthetic hot-path, mixed-anchor cancel/stop)', () => {
  it('preserves hop-0 originHuman.unionId through hop 3 approval, enforces 4-bot maxHops, and skips listMessages & Smart Triage on localBusSynthetic', async () => {
    const dataDir = makeTempDir()
    const workDir = makeTempDir('wm-cwd-')
    const { ctx, liveTurns } = createBridgeTestHost()
    const store = new LarkBridgeStore(dataDir)
    const manager = new LarkBridgeManager(
      ctx,
      {
        dataDir,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 200,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      store,
    )

    try {
      const botDefs = [
        { id: 'bot-a', name: 'Alpha', appId: 'cli_a', openId: 'ou_a' },
        { id: 'bot-b', name: 'Beta', appId: 'cli_b', openId: 'ou_b' },
        { id: 'bot-c', name: 'Gamma', appId: 'cli_c', openId: 'ou_c' },
        { id: 'bot-d', name: 'Delta', appId: 'cli_d', openId: 'ou_d' },
      ]

      const transports = new Map<string, ReturnType<typeof makeMockTransport>>()
      for (const def of botDefs) {
        store.upsertBot({
          id: def.id,
          name: def.name,
          larkAppId: def.appId,
          larkAppSecret: `sec_${def.id}`,
          defaultWorkingDir: workDir,
          groupAccessMode: 'all_joined',
          // Enable Smart Triage router on every bot to verify localBusSynthetic short-circuits it!
          router: { enabled: true },
        })
        store.upsertGroup({
          botId: def.id,
          chatId: 'oc_team',
          chatName: '协作研发群',
          enabled: true,
          collab: {
            enabled: true,
            maxHops: 4,
            peers: botDefs
              .filter((other) => other.id !== def.id)
              .map((other) => ({
                openId: other.openId,
                name: other.name,
                larkAppId: other.appId,
                localBotId: other.id,
                allowHandoff: true,
                allowAsk: true,
              })),
          },
        })
        const mockT = makeMockTransport(def.openId)
        transports.set(def.id, mockT)
        manager.connections.transports.set(def.id, {
          config: store.getBot(def.id)!,
          transport: mockT.transport,
        })
      }

      // Seed cross-app sender profiles on Bot C & Bot D, while leaving Bot B WITHOUT
      // a profile for Alex so hop 1 -> hop 2 MUST carry tenant-global `unionId`!
      store.upsertSenderProfile({
        botId: 'bot-c',
        openId: 'ou_alex_in_c',
        unionId: 'on_alex_u0',
        name: 'Alex',
        senderType: 'user',
      })
      store.upsertSenderProfile({
        botId: 'bot-d',
        openId: 'ou_alex_in_d',
        unionId: 'on_alex_u0',
        name: 'Alex',
        senderType: 'user',
      })

      // Spy on triage.evaluate to verify localBusSynthetic bypasses Smart Triage
      const triageEvaluateSpy = vi.spyOn(
        (manager as unknown as { triage: { evaluate: (...args: unknown[]) => Promise<unknown> } }).triage,
        'evaluate',
      )

      // Hop 0: Human Alex triggers Bot A
      const hop0Promise = manager.inbound.handleInbound('bot-a', transports.get('bot-a')!.transport, {
        botId: 'bot-a',
        larkAppId: 'cli_a',
        botOpenId: 'ou_a',
        messageId: 'om_root_0',
        chatId: 'oc_team',
        chatType: 'group',
        msgType: 'text',
        senderOpenId: 'ou_alex_in_a',
        senderUnionId: 'on_alex_u0',
        senderType: 'user',
        text: '@_user_1 启动 4-Bot 协作流水线',
        rawContent: '{}',
        mentions: [{ key: '@_user_1', openId: 'ou_a', name: 'Alpha' }],
        imageKeys: [],
        createTimeMs: Date.now(),
      })

      await waitUntil(() => liveTurns.length === 1)
      const turnA = liveTurns[0]!
      await manager.peerCollab.stageOrDispatchHandoff({
        sessionId: turnA.sessionId,
        to: 'Beta',
        summary: '交棒给 Beta（Hop 1）',
        enforceCliScope: true,
      })
      turnA.complete('Alpha 完成架构拆解')
      await hop0Promise

      // Hop 1: Bot B receives localBusSynthetic handoff from Bot A
      await waitUntil(() => liveTurns.length === 2)
      const turnB = liveTurns[1]!
      const execCtxB = manager.inbound.getExecutingTurnContext(turnB.sessionId)
      expect(execCtxB?.originHumanUnionId).toBe('on_alex_u0')

      await manager.peerCollab.stageOrDispatchHandoff({
        sessionId: turnB.sessionId,
        to: 'Gamma',
        summary: '交棒给 Gamma（Hop 2）',
        enforceCliScope: true,
      })
      turnB.complete('Beta 完成开发实现')

      // Hop 2: Bot C receives localBusSynthetic handoff from Bot B -> MUST retain originHuman.unionId!
      await waitUntil(() => liveTurns.length === 3)
      const turnC = liveTurns[2]!
      const execCtxC = manager.inbound.getExecutingTurnContext(turnC.sessionId)
      expect(execCtxC?.originHumanUnionId).toBe('on_alex_u0')
      expect(execCtxC?.originHumanOpenId).toBe('ou_alex_in_c')

      // Hop 2 -> Hop 3: Bot C hands off to Bot D
      await manager.peerCollab.stageOrDispatchHandoff({
        sessionId: turnC.sessionId,
        to: 'Delta',
        summary: '交棒给 Delta（Hop 3）',
        enforceCliScope: true,
      })
      turnC.complete('Gamma 完成对抗审查')

      // Hop 3: Bot D triggers approval backtrace & member identity -> MUST retain hop-0 originHuman!
      await waitUntil(() => liveTurns.length === 4)
      const turnD = liveTurns[3]!
      const execCtxD = manager.inbound.getExecutingTurnContext(turnD.sessionId)
      expect(execCtxD?.originHumanUnionId).toBe('on_alex_u0')
      expect(execCtxD?.originHumanOpenId).toBe('ou_alex_in_d')
      const idHop3 = await manager.identity.inspectSessionIdentity({ sessionId: turnD.sessionId })
      expect(idHop3).toMatchObject({
        resolved: true,
        source: 'peer_delegated',
        unionId: 'on_alex_u0',
      })
      const approvalOriginHop3 = resolveFeishuApprovalOrigin(
        {
          store,
          getExecutingTurnContext: (sid) => manager.inbound.getExecutingTurnContext(sid),
        },
        turnD.sessionId,
      )
      expect(approvalOriginHop3).not.toBeNull()
      expect(approvalOriginHop3?.origin.chatId).toBe('oc_team')
      expect(approvalOriginHop3?.requesterOpenId).toBe('ou_alex_in_d')
      expect(approvalOriginHop3?.requesterName).toBe('Alex')

      // Hop 3 -> Hop 4 (final round, maxHops = 4): Bot D hands off back to Bot A
      await manager.peerCollab.stageOrDispatchHandoff({
        sessionId: turnD.sessionId,
        to: 'Alpha',
        summary: '交棒回 Alpha 收口（Hop 4）',
        enforceCliScope: true,
      })
      turnD.complete('Delta 完成最终验证')

      // Hop 4: Bot A is on finalRound=true -> attempting Hop 5 handoff MUST be rejected (409)!
      await waitUntil(() => liveTurns.length === 5)
      const turnA2 = liveTurns[4]!
      await expect(
        manager.peerCollab.stageOrDispatchHandoff({
          sessionId: turnA2.sessionId,
          to: 'Beta',
          summary: '超限第 5 跳',
          enforceCliScope: true,
        }),
      ).rejects.toMatchObject({ code: 'peer_collab_final_round', status: 409 })
      turnA2.complete('Alpha 收口交付人类拍板')

      await waitUntil(() => manager.inbound.getActiveCount() === 0)

      // Verify localBusSynthetic hot-path speedup:
      // 1. ZERO transport.listMessages calls on synthetic hops (Bot C resolved from DB; Bot B/D had unionId)
      //    Wait: Bot B/D had no DB profile for openId so resolveOriginHumanForTargetBot may check target history
      //    only during dispatchLocalHandoff, whereas inbound pipeline MUST make 0 resolveInboundCollabSnapshot calls.
      //    For Bot C (which has sender profile), listMessages must be 0!
      expect(transports.get('bot-c')!.transport.listMessages).not.toHaveBeenCalled()
      expect(transports.get('bot-d')!.transport.listMessages).not.toHaveBeenCalled()
      // 2. Smart Triage MUST NOT have been invoked for any of the 4 synthetic peer-collab turns!
      expect(triageEvaluateSpy).not.toHaveBeenCalled()
    } finally {
      await manager.stop()
      store.close()
    }
  })

  it('kills in-flight peer ask under mixed omt_/om_ anchors via idle-bot bare /cancel (await + audit) and via @target /stop', async () => {
    const dataDir = makeTempDir()
    const workDir = makeTempDir('wm-cancel-cwd-')
    const { ctx } = createBridgeTestHost()
    const store = new LarkBridgeStore(dataDir)
    const manager = new LarkBridgeManager(
      ctx,
      {
        dataDir,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 200,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      store,
    )

    try {
      const botDefs = [
        { id: 'bot-a', name: 'Alpha', appId: 'cli_a', openId: 'ou_a' },
        { id: 'bot-b', name: 'Beta', appId: 'cli_b', openId: 'ou_b' },
        { id: 'bot-c', name: 'Gamma', appId: 'cli_c', openId: 'ou_c' },
      ]
      const transports = new Map<string, ReturnType<typeof makeMockTransport>>()
      for (const def of botDefs) {
        store.upsertBot({
          id: def.id,
          name: def.name,
          larkAppId: def.appId,
          larkAppSecret: `sec_${def.id}`,
          defaultWorkingDir: workDir,
          groupAccessMode: 'all_joined',
        })
        store.upsertGroup({
          botId: def.id,
          chatId: 'oc_team',
          chatName: '协作群',
          enabled: true,
          collab: {
            enabled: true,
            maxHops: 4,
            peers: botDefs
              .filter((other) => other.id !== def.id)
              .map((other) => ({
                openId: other.openId,
                name: other.name,
                larkAppId: other.appId,
                localBotId: other.id,
                allowHandoff: true,
                allowAsk: true,
              })),
          },
        })
        const mockT = makeMockTransport(def.openId)
        transports.set(def.id, mockT)
        manager.connections.transports.set(def.id, {
          config: store.getBot(def.id)!,
          transport: mockT.transport,
        })
      }

      // Register an active executing context on Bot A in thread (rootId='om_root_mix', threadId='omt_mix')
      const unregisterA = manager.inbound.registerEphemeralExecutingContext('sess_alpha_live', {
        botId: 'bot-a',
        larkAppId: 'cli_a',
        chatId: 'oc_team',
        chatType: 'group',
        trigger: 'mention',
        senderOpenId: 'ou_alex_in_a',
        senderUnionId: 'on_alex_u1',
        senderType: 'user',
        routeKey: 'cli_a:oc_team:om_root_mix',
        messageId: 'om_root_mix',
        rootId: 'om_root_mix',
        threadId: 'omt_mix',
        replyMode: 'new-topic',
        replyToMessageId: 'om_root_mix',
        replyInThread: true,
      })

      // Stub localPeerBus.host.runTurn to hang until cancelSignal aborts
      ;(
        manager.localPeerBus as unknown as {
          host: {
            runTurn?: (
              agent: unknown,
              content: unknown,
              opts: { cancelSignal: AbortSignal },
            ) => Promise<string>
          }
        }
      ).host.runTurn = (_agent, _content, opts) =>
        new Promise<string>((_resolve, reject) => {
          if (opts.cancelSignal.aborted) {
            reject(opts.cancelSignal.reason ?? new Error('aborted'))
            return
          }
          opts.cancelSignal.addEventListener(
            'abort',
            () => reject(opts.cancelSignal.reason ?? new Error('aborted')),
            { once: true },
          )
        })

      // 1. Alpha launches peer ask targeting Beta; idle Gamma receives bare `/cancel` with ONLY rootId='om_root_mix'
      const ask1 = manager.localPeerBus.executePeerAsk({
        sessionId: 'sess_alpha_live',
        to: 'Beta',
        question: '长耗时核查 1',
        enforceCliScope: true,
      })
      await waitUntil(() => manager.localPeerBus.activeAskCount === 1)

      await manager.inbound.handleInbound('bot-c', transports.get('bot-c')!.transport, {
        botId: 'bot-c',
        larkAppId: 'cli_c',
        botOpenId: 'ou_c',
        messageId: 'om_bare_cancel_1',
        rootId: 'om_root_mix',
        chatId: 'oc_team',
        chatType: 'group',
        msgType: 'text',
        senderOpenId: 'ou_alex_in_c',
        senderUnionId: 'on_alex_u1',
        senderType: 'user',
        text: '/cancel',
        rawContent: '{"text":"/cancel"}',
        mentions: [],
        imageKeys: [],
        createTimeMs: Date.now(),
      })

      await expect(ask1).rejects.toMatchObject({ code: 'peer_ask_cancelled' })
      // Idle first-receiver Gamma MUST have awaited cascade cancel, audited it, and replied (NOT stayed silent!)
      expect(transports.get('bot-c')!.sentReplies.some((r) => r.text?.includes('已停止'))).toBe(true)
      const cancelEvents = store.listPeerCollabEvents({ chatId: 'oc_team', kind: 'cancel' })
      expect(cancelEvents.some((e) => e.fromBotId === 'bot-c' && e.summary?.includes('1'))).toBe(true)

      // 2. Alpha launches peer ask targeting Beta; human sends `@Beta /stop` with ONLY threadId='omt_mix'
      const ask2 = manager.localPeerBus.executePeerAsk({
        sessionId: 'sess_alpha_live',
        to: 'Beta',
        question: '长耗时核查 2',
        enforceCliScope: true,
      })
      await waitUntil(() => manager.localPeerBus.activeAskCount === 1)

      await manager.inbound.handleInbound('bot-b', transports.get('bot-b')!.transport, {
        botId: 'bot-b',
        larkAppId: 'cli_b',
        botOpenId: 'ou_b',
        messageId: 'om_stop_beta_1',
        threadId: 'omt_mix',
        chatId: 'oc_team',
        chatType: 'group',
        msgType: 'text',
        senderOpenId: 'ou_alex_in_b',
        senderUnionId: 'on_alex_u1',
        senderType: 'user',
        text: '@_user_1 /stop',
        rawContent: '{"text":"@_user_1 /stop"}',
        mentions: [{ key: '@_user_1', openId: 'ou_b', name: 'Beta' }],
        imageKeys: [],
        createTimeMs: Date.now(),
      })

      await expect(ask2).rejects.toMatchObject({ code: 'peer_ask_cancelled' })
      expect(
        transports.get('bot-b')!.sentReplies.some((r) => r.text?.includes('后台问询')),
      ).toBe(true)

      unregisterA()
    } finally {
      await manager.stop()
      store.close()
    }
  })
})

describe('remote handoff delivery order', () => {
  const thread = { chatId: 'oc_team', rootId: 'om_root_0', threadId: 'omt_thread_0' }
  const key = { chatId: thread.chatId, topicAnchor: thread.rootId }
  const trigger = 'om_handoff'
  const members = ['writer', 'reviewer', 'editor']

  const exits = ['polite', 'triage', 'history', 'hop limit'] as const
  type Exit = typeof exits[number]

  function setup(exit?: Exit, dataDir = makeTempDir()) {
    const summary = exit === 'polite' ? '收到，谢谢' : '请复核'
    const { ctx, liveTurns } = createBridgeTestHost()
    const store = new LarkBridgeStore(dataDir)
    const manager = new LarkBridgeManager(ctx, {
      dataDir, publicBaseUrl: '', idleSweepIntervalMs: 0, maxAuditEvents: 200,
      autoInstallCliAndSkill: false, enableInstanceLock: false,
    }, store)
    const history: InboundLarkMessage[] = []
    for (const id of members) {
      const config = store.upsertBot({
        id, name: id, larkAppId: 'cli_' + id, larkAppSecret: 'sec_test', defaultWorkingDir: dataDir,
        groupAccessMode: 'all_joined', groupSessionMode: 'thread', groupReplyMode: 'new-topic',
        ...(id === 'reviewer' && exit === 'triage' && { router: { enabled: true, scope: 'all_group' } }),
        useInteractiveCard: false, topicStatusReaction: false, topicChatTabEnabled: true,
      })
      store.upsertGroup({
        botId: id, chatId: thread.chatId, enabled: true,
        collab: {
          enabled: true, coordinatorOpenId: 'ou_writer',
          ...(id === 'reviewer' && exit === 'hop limit' && { maxHops: 1 }),
          peers: members.filter(peer => peer !== id).map(peer => ({
            name: peer, openId: 'ou_' + peer, localBotId: peer, larkAppId: 'cli_' + peer, allowHandoff: true,
          })),
        },
      })
      const { transport } = makeMockTransport('ou_' + id)
      Object.assign(transport, {
        stop: vi.fn(),
        async *listPeerCollabHistoryPages() {
          if (exit === 'history') yield { complete: false, messages: [] }
          else yield { complete: true, messages: history }
        },
      })
      manager.connections.transports.set(id, { config, transport })
    }

    // The platform can deliver the mention before the sending API resolves.
    const outbound = Promise.withResolvers<InboundLarkMessage>()
    const receipt = Promise.withResolvers<void>()
    const epoch = Date.now() - 100
    function message(botId: string, messageId: string, offset: number, mention?: string): InboundLarkMessage {
      const text = mention ?? '@_user_1 请核对'
      return {
        ...thread, botId, messageId, larkAppId: 'cli_' + botId, botOpenId: 'ou_' + botId, chatType: 'group',
        replyAnchorMessageId: thread.rootId, msgType: 'text', text, rawContent: JSON.stringify({ text }),
        senderType: mention ? 'bot' : 'user', senderOpenId: mention ? 'ou_writer' : 'ou_user',
        mentions: [{ key: '@_user_1', openId: 'ou_' + botId, name: botId }], imageKeys: [], createTimeMs: epoch + offset,
      }
    }
    const transport = (id: string) => manager.connections.getTransport(id)!
    transport('writer').sendProactiveMessage = vi.fn(async (input: SendLarkProactiveOptions) => {
      expect(input).toMatchObject({ receiveId: thread.chatId, msgType: 'text' })
      const text: string = JSON.parse(input.content).text
      expect(text).toContain('ou_reviewer')
      const mention = text.replace(/<at [^>]+>[^<]*<\/at>/, '@_user_1')
      expect(mention).toBe('@_user_1 ' + summary)
      const msg = message('reviewer', trigger, 1, mention)
      if (exit === 'hop limit') {
        history.push({ ...msg, messageId: 'om_prior', senderOpenId: 'ou_editor', createTimeMs: epoch })
      }
      history.push(msg)
      outbound.resolve(msg)
      await receipt.promise
      return { ...thread, messageId: trigger, larkAppId: 'cli_writer' }
    })
    const receive = (msg: InboundLarkMessage) => manager.inbound.handleInbound(msg.botId, transport(msg.botId), msg)
    async function start(msg: InboundLarkMessage) {
      if (!history.includes(msg)) history.push(msg)
      const index = liveTurns.length
      const done = receive(msg)
      await waitUntil(() => liveTurns.length > index)
      const turn = liveTurns[index]!
      return {
        sessionId: turn.sessionId,
        reply() {
          turn.complete('处理完毕')
          return done
        },
      }
    }
    return { dataDir, manager, store, message, start, receive, outbound, receipt, transport, summary, liveTurns }
  }

  function failDelegation(store: LarkBridgeStore) {
    const now = Date.now()
    const reminder = store.upsertReminder({
      id: 'independent', kind: 'delegation', title: '补齐信息', prompt: '核对附件', status: 'running',
      createdAtMs: now, updatedAtMs: now, scheduledAt: new Date(now + 60_000).toISOString(),
      origin: { botId: 'editor', chatType: 'group', chatId: thread.chatId, deliveryMode: 'thread', replyToMessageId: thread.rootId },
    })
    store.upsertReminder({ ...reminder, status: 'archived', resolution: 'error', archivedAtMs: now })
    const failure = store.topicRepo.taskEvidence(key)!.followUpError
    expect(failure).toBeTruthy()
    return failure
  }

  function checkResult(store: LarkBridgeStore, turnCount: number, failure: string | null, exit?: Exit) {
    const topic = store.topicRepo.getTopic(key.chatId, key.topicAnchor)!
    if (exit && !failure) expect(['failed', 'unverified']).toContain(topic.status)
    else expect(topic.status).toBe(failure ? 'failed' : 'done')
    expect(topic.turnCount).toBe(turnCount)
    expect(store.topicRepo.taskEvidence(key)?.followUpError).toBe(failure)
    expect(store.getStorageStats().tableCounts).toMatchObject({ topic_admissions: 0, topic_delivered_sources: turnCount })
    expect(readTopicWork(store.db, key)).toEqual([])
    return { status: topic.status, turnCount }
  }

  function checkPages(manager: LarkBridgeManager, expected: ReturnType<typeof checkResult>) {
    const owner = taskPage(manager, { view: 'list', limit: 20, offset: 0, offsets: { active: 0, waiting: 0, done: 0 } })
    const group = manager.topicBoardViewer.buildPublicPayload(key.chatId, 'https://example.org')
    expect(owner.tasks).toMatchObject([expected])
    expect(group.items).toMatchObject([expected])
    expect(group.counts).toEqual(owner.counts)
  }

  async function dispatch(f: ReturnType<typeof setup>, sessionId: string) {
    const sending = f.manager.peerCollab.stageOrDispatchHandoff({
      sessionId, to: 'reviewer', summary: f.summary, immediate: true, enforceCliScope: true,
    })
    const handoff = await Promise.race([f.outbound.promise, sending.then(() => { throw Error('Missing mention') })])
    async function acknowledge() {
      f.receipt.resolve()
      expect(await sending).toMatchObject({ dispatched: true, mode: 'feishu', messageIds: [trigger] })
    }
    return { handoff, acknowledge }
  }

  it.each(['listener', 'sender', 'application', 'recipient', 'context', 'other message', 'replay', 'reservation'] as const)(
    'does not extend a live peer decision to a different or unverified %s', async kind => {
      const { manager, store, message, start } = setup()
      try {
        const newer = await start(message('editor', 'om_newer', 2))
        await newer.reply()
        const failure = failDelegation(store)
        const recipient = store.getBot('reviewer')!
        const peer = message('reviewer', trigger, 1, '@_user_1 请复核')
        const route = decideLarkRouting(recipient, peer, {
          groupConfig: store.getGroup(recipient.id, thread.chatId),
          hasActiveSessionForRoute: routeKey => !!store.getBinding(routeKey),
        })
        if (route.action !== 'agent' || route.trigger !== 'peer-collab') throw Error('Expected a routed peer')
        const decision = kind === 'listener' ? { ...route, trigger: 'listener' as const } : route
        const actor = kind === 'application' ? { ...recipient, larkAppId: 'cli_replaced' }
          : kind === 'recipient' ? store.getBot('editor')! : recipient
        const source = kind === 'context' ? { ...peer, unverifiedEventContext: true as const }
          : kind === 'sender' ? { ...peer, senderOpenId: 'ou_other' } : peer
        const turn = manager.topics.beginExecution({
          msg: kind === 'other message' ? { ...source, messageId: 'om_other' } : source,
          routedPeerTrigger: routedPeerTrigger(actor, source, decision),
          sessionMode: 'thread', startedAtMs: Date.now(), recovery: kind === 'replay', reservation: kind === 'reservation',
        })!
        expect(turn.isLive()).toBe(false)
        await turn.finish()
        checkResult(store, 1, failure)
      } finally {
        await manager.stop()
        store.close()
      }
    },
  )

  describe.each(['before admission', 'before reply', 'after reply'])('sender receipt %s', order => {
    it.each(['existing failure', 'newer reply then failure', 'failure after admission', 'no failure'])('%s', async scenario => {
      const f = setup()
      const { dataDir, manager, store, message, start, receive, receipt, transport } = f
      let failure: string | null = null
      const turnCount = scenario === 'newer reply then failure' ? 3 : 2
      try {
        const writer = await start(message('writer', 'om_request', 0))
        if (scenario === 'existing failure') failure = failDelegation(store)
        const { handoff, acknowledge } = await dispatch(f, writer.sessionId)
        if (scenario === 'newer reply then failure') {
          const other = message('editor', 'om_newer', 2)
          const editor = await start(other)
          await editor.reply()
          expect(store.topicRepo.taskEvidence(key)?.sourceTime).toBe(other.createTimeMs)
          failure = failDelegation(store)
        }
        if (order === 'before admission') await acknowledge()
        const reviewer = await start(handoff)
        const pending = store.listPendingTurns().filter(turn => turn.botId === 'reviewer')
        expect(pending).toMatchObject([{ trigger: 'peer-collab', messageId: trigger }])
        // Check the original write before recovery can normalize a legacy retry link.
        const admission = store.db.prepare('SELECT retry_of FROM topic_admissions WHERE pending_id = ?').get(pending[0]!.id)
        if (scenario === 'failure after admission') failure = failDelegation(store)
        if (order === 'before reply') await acknowledge()
        await reviewer.reply()
        if (order === 'after reply') await acknowledge()
        await writer.reply()
        const audit = store.listEvents(100).filter(event => event.botId === 'reviewer')
        expect(audit.filter(event => event.kind === 'inbound')).toHaveLength(1)
        expect(audit.filter(event => event.kind === 'reply')).toHaveLength(1)
        expect(audit.some(event => event.kind === 'error')).toBe(false)
        await receive(handoff)
        expect(transport('reviewer').sendReply).toHaveBeenCalledTimes(1)
        expect(transport('writer').sendReply).toHaveBeenCalledTimes(1)
        expect(store.listPendingTurns()).toEqual([])
        expect.soft(admission).toEqual({ retry_of: null })
        const expected = checkResult(store, turnCount, failure)
        checkPages(manager, expected)
      } finally {
        receipt.resolve()
        await manager.stop()
        store.close()
      }
      const reopened = new LarkBridgeStore(dataDir)
      try {
        reconcileTopicHistory(reopened.db)
        checkResult(reopened, turnCount, failure)
      } finally { reopened.close() }
    })
  })

  function checkPreExecutionExit(store: LarkBridgeStore, exit: Exit) {
    const audit = store.listEvents(100).filter(event => event.botId === 'reviewer').map(event => event.kind)
    expect(audit).not.toContain('error')
    if (exit === 'history' || exit === 'hop limit') {
      const blocks = store.listPeerCollabEvents({ chatId: key.chatId, kind: 'blocked' })
      expect(blocks).toMatchObject([{ fromBotId: 'writer', toBotId: 'reviewer', status: 'cancelled' }])
      expect(blocks[0]!.hopCount).toBe(exit === 'hop limit' ? 1 : undefined)
    } else {
      expect(audit.filter(kind => kind === 'silent_skip')).toHaveLength(1)
      expect(store.listSeenMessages().some(entry => entry.key === 'cli_reviewer:' + trigger)).toBe(true)
      if (exit === 'polite') {
        expect(store.listPeerCollabEvents({ chatId: key.chatId, kind: 'handoff' })).toContainEqual(
          expect.objectContaining({ fromBotId: 'writer', toBotId: 'reviewer', status: 'silenced' }),
        )
      }
    }
  }

  describe.each(['receipt first', 'receiver first', 'writer finished'])('before execution, %s', order => {
    describe.each(exits)('%s', exit => {
      it.each([false, true])('settles only the confirmed target (independent failure=%s)', async failed => {
        const f = setup(exit)
        const { manager, store, transport, receive } = f
        const triage = vi.spyOn(manager.triage, 'evaluate').mockImplementation(async ({ decision, hasActiveWorker }) => {
          expect(decision.trigger).toBe('peer-collab')
          const verdict = parseTriageVerdict({
            trigger: decision.trigger, hasActiveWorker, text: JSON.stringify({ action: 'silent', reason: '无需答复' }),
          })
          expect(verdict.action).toBe('silent')
          return { verdict, durationMs: 1 }
        })
        let failure: string | null = null
        let expected: ReturnType<typeof checkResult>
        try {
          const writer = await f.start(f.message('writer', 'om_request', 0))
          if (failed) failure = failDelegation(store)
          const { handoff, acknowledge } = await dispatch(f, writer.sessionId)
          if (order !== 'receiver first') await acknowledge()
          if (order === 'writer finished') {
            await writer.reply()
            expect(manager.inbound.getActiveCount()).toBe(0)
            expect(store.listPendingTurns()).toEqual([])
            expect(readTopicWork(store.db, key)).toMatchObject([{ handoff: true }])
          }
          await receive(handoff)
          if (order === 'receiver first') await acknowledge()
          if (order !== 'writer finished') await writer.reply()
          expect(triage).toHaveBeenCalledTimes(exit === 'triage' ? 1 : 0)
          checkPreExecutionExit(store, exit)
          expected = checkResult(store, 1, failure, exit)
          checkPages(manager, expected)
          await receive(handoff)
          expect(transport('reviewer').sendReply).not.toHaveBeenCalled()
          expect(transport('writer').sendReply).toHaveBeenCalledOnce()
          expect(f.liveTurns).toHaveLength(1)
          expect(manager.inbound.getActiveCount()).toBe(0)
          expect(store.listPendingTurns()).toEqual([])
          expect(checkResult(store, 1, failure, exit)).toEqual(expected)
        } finally {
          f.receipt.resolve()
          await manager.stop()
          store.close()
        }
        const reopened = new LarkBridgeStore(f.dataDir)
        try {
          reconcileTopicHistory(reopened.db)
          expect(checkResult(reopened, 1, failure, exit)).toEqual(expected)
        } finally { reopened.close() }
      })
    })
  })

  describe.each(['before', 'after'])('sender acknowledges %s a polite exit', order => {
    it.each([
      'other sender', 'other root', 'old app', 'other trigger', 'other target', 'same target', 'newer reply',
    ])('only settles the exact handoff and preserves other work (%s)', async kind => {
      const f = setup('polite')
      try {
        const writer = await f.start(f.message('writer', 'om_request', 0))
        const { handoff, acknowledge } = await dispatch(f, writer.sessionId)
        if (order === 'before') await acknowledge()
        let pending = trigger
        let newerSession: string | undefined
        if (kind === 'old app') {
          f.store.upsertBot({ ...f.store.getBot('reviewer')!, larkAppId: 'cli_replaced' })
        } else if (kind === 'newer reply') {
          const newer = await f.start(f.message('editor', 'om_newer', 2))
          newerSession = newer.sessionId
          await newer.reply()
        } else if (kind === 'other target' || kind === 'same target') {
          const to = kind === 'other target' ? 'editor' : 'reviewer'
          pending = 'om_second'
          vi.mocked(f.transport('writer').sendProactiveMessage).mockImplementationOnce(async input => {
            expect(input.content).toContain('ou_' + to)
            return { ...thread, messageId: pending, larkAppId: 'cli_writer' }
          })
          await f.manager.peerCollab.stageOrDispatchHandoff({
            sessionId: writer.sessionId, to, summary: '请补充', immediate: true, enforceCliScope: true,
          })
        }
        await f.receive({
          ...handoff,
          ...(kind === 'other sender' && { senderOpenId: 'ou_editor' }),
          ...(kind === 'other root' && { rootId: 'om_other' }),
          ...(kind === 'other trigger' && { messageId: 'om_other' }),
        })
        if (order === 'after') await acknowledge()
        await writer.reply()
        expect(f.transport('reviewer').sendReply).not.toHaveBeenCalled()
        if (kind === 'other sender') {
          expect(f.store.listPeerCollabEvents({ chatId: key.chatId, kind: 'handoff' })).toContainEqual(
            expect.objectContaining({ fromBotId: 'editor', toBotId: 'reviewer', status: 'silenced' }),
          )
        }
        const topic = f.store.topicRepo.getTopic(key.chatId, key.topicAnchor)
        if (kind === 'newer reply') {
          checkPages(f.manager, checkResult(f.store, 2, null))
          expect(f.store.topicRepo.taskEvidence(key)?.sourceId).toBe('om_newer')
          expect(topic?.latestSessionId).toBe(newerSession)
        } else {
          const open = f.store.db.prepare('SELECT trigger_id FROM topic_handoffs WHERE received = 0').all()
          expect(open).toEqual([{ trigger_id: pending }])
          expect(topic?.statusReason).toBe('handoff')
          checkPages(f.manager, { status: 'active', turnCount: 1 })
        }
      } finally {
        f.receipt.resolve()
        await f.manager.stop()
        f.store.close()
      }
    })
  })

  it.each(['history', 'hop limit'] as const)('accepts a valid redelivery after restart when the %s block clears', async exit => {
    const f = setup(exit)
    let handoff: InboundLarkMessage
    try {
      const writer = await f.start(f.message('writer', 'om_request', 0))
      const dispatched = await dispatch(f, writer.sessionId)
      handoff = dispatched.handoff
      await dispatched.acknowledge()
      await writer.reply()
      await f.receive(handoff)
      expect(f.transport('reviewer').sendReply).not.toHaveBeenCalled()
      expect(f.store.listPeerCollabEvents({ chatId: key.chatId, kind: 'blocked' })).toHaveLength(1)
      expect(f.store.listSeenMessages().some(entry => entry.key === handoff.larkAppId + ':' + trigger)).toBe(false)
    } finally {
      f.receipt.resolve()
      await f.manager.stop()
      f.store.close()
    }
    const resumed = setup(undefined, f.dataDir)
    try {
      const reviewer = await resumed.start(handoff)
      await reviewer.reply()
      await resumed.receive(handoff)
      expect(resumed.transport('reviewer').sendReply).toHaveBeenCalledOnce()
      checkPages(resumed.manager, checkResult(resumed.store, 2, null))
    } finally {
      await resumed.manager.stop()
      resumed.store.close()
    }
  })
})
