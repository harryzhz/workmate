import { describe, expect, it, vi } from 'vitest'
import {
  LarkBotConfigSchema,
  LarkGroupConfigSchema,
  formatTopLevelPeerCollabAnchor,
  type InboundLarkMessage,
  type LarkBotTransport,
} from '@workmate/channel-lark'
import { resolveFeishuApprovalOrigin } from '../src/approval-policy.js'
import { InboundPipeline } from '../src/inbound-pipeline.js'
import {
  buildExecutingTurnContext,
  canSilenceTurnByControl,
  isEligibleForNativeCot,
  type InboundPipelineHost,
} from '../src/inbound/turn-state-registry.js'
import { PeerCollabService } from '../src/peer/collab-service.js'
import { PeerHopTracker } from '../src/peer/hop-tracker.js'

function makeBot() {
  return LarkBotConfigSchema.parse({
    id: 'bot-alpha',
    name: 'Alpha',
    larkAppId: 'cli_alpha',
    larkAppSecret: 'sec_alpha',
    defaultWorkingDir: '/Users/demo/project',
    groupAccessMode: 'all_joined',
    cotEnabled: true,
    adminUsers: ['ou_admin'],
  })
}

function makeGroup(collabOverrides: Record<string, unknown> = {}) {
  return LarkGroupConfigSchema.parse({
    key: 'bot-alpha:oc_team',
    botId: 'bot-alpha',
    chatId: 'oc_team',
    chatName: '研发群',
    enabled: true,
    collab: collabOverrides,
  })
}

function makeMsg(overrides: Partial<InboundLarkMessage> = {}): InboundLarkMessage {
  return {
    botId: 'bot-alpha',
    larkAppId: 'cli_alpha',
    botOpenId: 'ou_alpha',
    messageId: 'om_msg_1',
    chatId: 'oc_team',
    chatType: 'group',
    msgType: 'post',
    senderOpenId: 'ou_beta',
    senderType: 'bot',
    text: '@_user_1 请复核方案',
    rawContent: '{"zh_cn":{"content":[[{"tag":"md","text":"<at user_id=\\"ou_alpha\\">Alpha</at> 请复核方案"}]]}}',
    mentions: [{ key: '@_user_1', openId: 'ou_alpha', name: 'Alpha' }],
    imageKeys: [],
    createTimeMs: 1_700_000_000_000,
    ...overrides,
  }
}

describe('PeerHopTracker & InboundPipeline peer-collab guard', () => {
  it('tracks hops per chat thread (shared across bots), resets idempotently by human messageId, and bounds memory', () => {
    const tracker = new PeerHopTracker(2, 60_000)

    expect(tracker.getHopCount('oc_1', 'om_root_1', 1_000)).toBe(0)
    expect(tracker.recordPeerHop('oc_1', 'om_root_1', 1_000)).toBe(1)
    expect(tracker.recordPeerHop('oc_1', 'om_root_1', 2_000)).toBe(2)

    // Human message referencing either rootId or threadId clears the thread hop count
    tracker.recordHumanMessage(
      'oc_1',
      {
        messageId: 'om_human_1',
        rootId: 'om_root_1',
        threadId: 'omt_1',
      },
      2_500,
    )
    expect(tracker.getHopCount('oc_1', 'om_root_1', 3_000)).toBe(0)

    // Bounded LRU eviction
    tracker.recordPeerHop('oc_1', 'om_1', 10_000)
    tracker.recordPeerHop('oc_1', 'om_2', 11_000)
    tracker.recordPeerHop('oc_1', 'om_3', 12_000)
    expect(tracker.size).toBe(2)
    expect(tracker.getHopCount('oc_1', 'om_1', 12_000)).toBe(0)

    // TTL expiration
    expect(tracker.getHopCount('oc_1', 'om_3', 12_000 + 60_001)).toBe(0)
  })

  it('prevents delayed duplicate human WS delivery from rolling back hops while staying immune to dual clock skew', () => {
    const tracker = new PeerHopTracker(50, 60_000, 5_000)
    const now = 100_000

    // 1. Bot A sees human message om_H1 -> resets to 0
    tracker.recordHumanMessage(
      'oc_team',
      { messageId: 'om_H1', rootId: 'om_root_1', threadId: 'omt_1' },
      now,
    )
    expect(tracker.getHopCount('oc_team', 'om_root_1', now)).toBe(0)

    // 2. Bot A hands off to Bot B -> hop count becomes 1
    expect(tracker.recordPeerHop('oc_team', 'om_root_1', now + 100)).toBe(1)

    // 3. Bot C receives delayed duplicate WS event for the SAME om_H1 300ms later -> must NOT roll back!
    tracker.recordHumanMessage(
      'oc_team',
      { messageId: 'om_H1', rootId: 'om_root_1', threadId: 'omt_1' },
      now + 400,
    )
    expect(tracker.getHopCount('oc_team', 'om_root_1', now + 400)).toBe(1)

    // 4. New human message om_H2 arrives (even if Feishu createTimeMs lagged local clock by 5s):
    // reset is strictly by messageId and immediately clears hopCount to 0.
    tracker.recordHumanMessage(
      'oc_team',
      { messageId: 'om_H2', rootId: 'om_root_1', threadId: 'omt_1' },
      now + 500,
    )
    expect(tracker.getHopCount('oc_team', 'om_root_1', now + 500)).toBe(0)

    // 5. Top-level fallback anchor uses short TTL and resets on human message
    const topAnchor = formatTopLevelPeerCollabAnchor('oc_team')
    expect(tracker.recordPeerHop('oc_team', topAnchor, now + 1_000)).toBe(1)
    expect(tracker.recordPeerHop('oc_team', topAnchor, now + 2_000)).toBe(2)
    expect(tracker.getHopCount('oc_team', topAnchor, now + 2_000 + 5_001)).toBe(0)

    // 6. Bounded recentHumanMessageIds (cap 32) never grows unboundedly
    for (let i = 0; i < 40; i += 1) {
      tracker.recordHumanMessage(
        'oc_team',
        { messageId: `om_seq_${i}`, rootId: 'om_root_cap' },
        now + 10_000 + i,
      )
    }
    expect(tracker.recordPeerHop('oc_team', 'om_root_cap', now + 11_000)).toBe(1)
    // Most recent messageId (`om_seq_39`) is still deduplicated
    tracker.recordHumanMessage(
      'oc_team',
      { messageId: 'om_seq_39', rootId: 'om_root_cap' },
      now + 11_100,
    )
    expect(tracker.getHopCount('oc_team', 'om_root_cap', now + 11_100)).toBe(1)
  })

  it('enforces chat-wide maxHops across a 4-bot circular handoff loop and top-level non-thread mentions, and tolerates clock skew on human reset', async () => {
    const bots = [
      LarkBotConfigSchema.parse({
        id: 'bot-a',
        name: 'Alpha',
        larkAppId: 'cli_a',
        larkAppSecret: 'sec_a',
        defaultWorkingDir: '/Users/demo/project',
        groupAccessMode: 'all_joined',
      }),
      LarkBotConfigSchema.parse({
        id: 'bot-b',
        name: 'Beta',
        larkAppId: 'cli_b',
        larkAppSecret: 'sec_b',
        defaultWorkingDir: '/Users/demo/project',
        groupAccessMode: 'all_joined',
      }),
      LarkBotConfigSchema.parse({
        id: 'bot-c',
        name: 'Gamma',
        larkAppId: 'cli_c',
        larkAppSecret: 'sec_c',
        defaultWorkingDir: '/Users/demo/project',
        groupAccessMode: 'all_joined',
      }),
      LarkBotConfigSchema.parse({
        id: 'bot-d',
        name: 'Delta',
        larkAppId: 'cli_d',
        larkAppSecret: 'sec_d',
        defaultWorkingDir: '/Users/demo/project',
        groupAccessMode: 'all_joined',
      }),
    ]
    const openIdByBot = new Map([
      ['bot-a', 'ou_a'],
      ['bot-b', 'ou_b'],
      ['bot-c', 'ou_c'],
      ['bot-d', 'ou_d'],
    ])
    const groupsByBot = new Map(
      bots.map((b) => [
        b.id,
        LarkGroupConfigSchema.parse({
          key: `${b.id}:oc_team`,
          botId: b.id,
          chatId: 'oc_team',
          chatName: '研发群',
          enabled: true,
          collab: {
            enabled: true,
            maxHops: 4,
            peers: bots
              .filter((other) => other.id !== b.id)
              .map((other) => ({
                openId: openIdByBot.get(other.id)!,
                name: other.name,
                larkAppId: other.larkAppId,
                localBotId: other.id,
                allowHandoff: true,
              })),
          },
        }),
      ]),
    )

    const recordedDecisions: Array<{ botId: string; hopCount?: number; finalRound?: boolean }> = []
    const blockedEvents: string[] = []
    const acquireAgent = vi.fn(async (bot: { id: string }, _msg: unknown, decision: { peerCollab?: { hopCount: number; finalRound: boolean } }) => {
      recordedDecisions.push({
        botId: bot.id,
        ...(decision.peerCollab ? { hopCount: decision.peerCollab.hopCount, finalRound: decision.peerCollab.finalRound } : {}),
      })
      throw new Error('stop_after_acquire')
    })

    const host: InboundPipelineHost = {
      ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as unknown as InboundPipelineHost['ctx'],
      store: {
        getBot: vi.fn((id: string) => bots.find((b) => b.id === id)),
        getGroup: vi.fn((botId: string) => groupsByBot.get(botId)),
        getBinding: vi.fn(() => undefined),
        resolveChatName: vi.fn(() => '研发群'),
        resolveGroupWorkspaceName: vi.fn(() => 'WorkMate'),
        resolveBotWorkspaceName: vi.fn(() => 'WorkMate'),
        listSeenMessages: vi.fn(() => []),
        rememberSeenMessage: vi.fn(),
        upsertPendingTurn: vi.fn(),
        deletePendingTurn: vi.fn(),
        listPendingTurns: vi.fn(() => []),
        recordEvent: vi.fn((ev) => {
          if (ev.kind === 'ignored' && ev.summary.includes('peer_collab_hop_limit')) {
            blockedEvents.push(`${ev.botId}:${ev.summary}`)
          }
        }),
        recordPeerCollabEvent: vi.fn(),
        recordMetric: vi.fn(),
      } as unknown as InboundPipelineHost['store'],
      runtimes: { list: vi.fn(async () => []) } as unknown as InboundPipelineHost['runtimes'],
      connections: {
        getTransport: vi.fn(() => undefined),
        isActiveTransport: vi.fn(() => true),
        listBotStatuses: vi.fn(() => []),
        resolveGroupMemberProfile: vi.fn(async () => undefined),
      } as unknown as InboundPipelineHost['connections'],
      sessions: { acquireAgent } as unknown as InboundPipelineHost['sessions'],
      titleGuard: { ensureCleanSessionTitle: vi.fn() } as unknown as InboundPipelineHost['titleGuard'],
      shutdownSignal: new AbortController().signal,
      isDisposed: () => false,
      sessionWebUrl: (sid) => `http://127.0.0.1/sessions/${sid}`,
    }

    const transportFor = (botId: string) =>
      ({
        state: { botOpenId: openIdByBot.get(botId) },
        resolveUserSummary: vi.fn(async () => undefined),
        addReaction: vi.fn(async () => undefined),
        removeReaction: vi.fn(async () => {}),
        sendReply: vi.fn(async () => ({})),
      }) as unknown as LarkBotTransport

    const pipeline = new InboundPipeline(host)

    // Initial human message om_H1 arrives at Bot A
    await pipeline.handleInbound(
      'bot-a',
      transportFor('bot-a'),
      makeMsg({
        botId: 'bot-a',
        larkAppId: 'cli_a',
        botOpenId: 'ou_a',
        messageId: 'om_H1',
        rootId: 'om_root_ring',
        threadId: 'omt_ring',
        senderOpenId: 'ou_human',
        senderType: 'user',
        mentions: [],
        text: '请四位评审',
      }),
    )

    const sendHop = async (seq: number, fromId: string, toId: string) => {
      const toBot = bots.find((b) => b.id === toId)!
      await pipeline.handleInbound(
        toId,
        transportFor(toId),
        makeMsg({
          botId: toId,
          larkAppId: toBot.larkAppId,
          botOpenId: openIdByBot.get(toId)!,
          messageId: `om_ring_hop_${seq}`,
          rootId: 'om_root_ring',
          threadId: 'omt_ring',
          senderOpenId: openIdByBot.get(fromId)!,
          senderType: 'bot',
          localBusSynthetic: true,
          mentions: [{ key: '@_user_1', openId: openIdByBot.get(toId)!, name: toBot.name }],
          text: `@_user_1 接力第 ${seq} 跳`,
        }),
      )
    }

    // Hop 1: A -> B
    await sendHop(1, 'bot-a', 'bot-b')

    // Delayed duplicate WS delivery of om_H1 to Bot C must NOT roll back hop count from 1 to 0!
    await pipeline.handleInbound(
      'bot-c',
      transportFor('bot-c'),
      makeMsg({
        botId: 'bot-c',
        larkAppId: 'cli_c',
        botOpenId: 'ou_c',
        messageId: 'om_H1',
        rootId: 'om_root_ring',
        threadId: 'omt_ring',
        senderOpenId: 'ou_human',
        senderType: 'user',
        mentions: [],
        text: '请四位评审',
      }),
    )

    // Hop 2: B -> C, Hop 3: C -> D, Hop 4: D -> A (finalRound=true!), Hop 5: A -> B (BLOCKED!)
    await sendHop(2, 'bot-b', 'bot-c')
    await sendHop(3, 'bot-c', 'bot-d')
    await sendHop(4, 'bot-d', 'bot-a')
    await sendHop(5, 'bot-a', 'bot-b')

    expect(recordedDecisions).toEqual([
      { botId: 'bot-b', hopCount: 1, finalRound: false },
      { botId: 'bot-c', hopCount: 2, finalRound: false },
      { botId: 'bot-d', hopCount: 3, finalRound: false },
      { botId: 'bot-a', hopCount: 4, finalRound: true },
    ])
    expect(blockedEvents).toHaveLength(1)
    expect(blockedEvents[0]).toContain('bot-b')

    // New human message om_H2 with Feishu createTimeMs 5 seconds behind local clock still resets immediately!
    await pipeline.handleInbound(
      'bot-a',
      transportFor('bot-a'),
      makeMsg({
        botId: 'bot-a',
        larkAppId: 'cli_a',
        botOpenId: 'ou_a',
        messageId: 'om_H2',
        rootId: 'om_root_ring',
        threadId: 'omt_ring',
        senderOpenId: 'ou_human',
        senderType: 'user',
        mentions: [],
        text: '补充指令，继续下一轮',
        createTimeMs: Date.now() - 5_000,
      }),
    )
    await sendHop(6, 'bot-a', 'bot-b')
    expect(recordedDecisions[4]).toEqual({ botId: 'bot-b', hopCount: 1, finalRound: false })

    // Top-level (no rootId / no threadId) bot-to-bot mentions also obey chat-wide maxHops = 4
    const beforeTopCount = recordedDecisions.length
    for (let i = 1; i <= 5; i += 1) {
      const fromId = i % 2 === 1 ? 'bot-a' : 'bot-b'
      const toId = i % 2 === 1 ? 'bot-b' : 'bot-a'
      const toBot = bots.find((b) => b.id === toId)!
      await pipeline.handleInbound(
        toId,
        transportFor(toId),
        makeMsg({
          botId: toId,
          larkAppId: toBot.larkAppId,
          botOpenId: openIdByBot.get(toId)!,
          messageId: `om_top_loop_${i}`,
          rootId: undefined,
          threadId: undefined,
          senderOpenId: openIdByBot.get(fromId)!,
          senderType: 'bot',
          mentions: [{ key: '@_user_1', openId: openIdByBot.get(toId)!, name: toBot.name }],
          text: `@_user_1 顶层互推 ${i}`,
        }),
      )
    }
    expect(recordedDecisions.slice(beforeTopCount)).toEqual([
      { botId: 'bot-b', hopCount: 1, finalRound: false },
      { botId: 'bot-a', hopCount: 2, finalRound: false },
      { botId: 'bot-b', hopCount: 3, finalRound: false },
      { botId: 'bot-a', hopCount: 4, finalRound: true },
    ])
    expect(blockedEvents).toHaveLength(2)
  })

  it('normalizes cli_* app_ids inside PeerCollabService.resolveInboundCollabSnapshot', async () => {
    const botA = LarkBotConfigSchema.parse({
      id: 'bot-a',
      name: 'Alpha',
      larkAppId: 'cli_a',
      larkAppSecret: 'sec_a',
      defaultWorkingDir: '/Users/demo/project',
      groupAccessMode: 'all_joined',
    })
    const groupA = LarkGroupConfigSchema.parse({
      key: 'bot-a:oc_team',
      botId: 'bot-a',
      chatId: 'oc_team',
      enabled: true,
      collab: {
        enabled: true,
        maxHops: 4,
        peers: [
          { openId: 'ou_beta', larkAppId: 'cli_b', localBotId: 'bot-b', name: 'Beta' },
          { openId: 'ou_gamma', larkAppId: 'cli_c', localBotId: 'bot-c', name: 'Gamma' },
        ],
      },
    })
    const svc = new PeerCollabService({
      ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never,
      store: { listBots: () => [botA] } as never,
      connections: { listBotStatuses: () => [] } as never,
      getFacade: () => ({}) as never,
      getInbound: () => ({}) as never,
    })
    const transport = {
      state: { botOpenId: 'ou_alpha' },
      listMessages: vi.fn(async () => [
        { messageId: 'om_h1', senderType: 'user', senderOpenId: 'ou_human', senderName: 'Alex', msgType: 'text' },
        { messageId: 'om_a1', senderType: 'bot', senderOpenId: 'cli_a', msgType: 'interactive' },
        { messageId: 'om_b1', senderType: 'bot', senderOpenId: 'cli_b', msgType: 'interactive' },
        { messageId: 'om_c1', senderType: 'bot', senderOpenId: 'cli_c', msgType: 'text' },
      ]),
    } as unknown as LarkBotTransport

    const snap = await svc.resolveInboundCollabSnapshot(
      botA,
      transport,
      makeMsg({
        botId: 'bot-a',
        larkAppId: 'cli_a',
        botOpenId: 'ou_alpha',
        messageId: 'om_c1',
        rootId: 'om_h1',
        threadId: 'omt_1',
        senderOpenId: 'ou_gamma',
        senderType: 'bot',
      }),
      groupA,
    )
    expect(snap.remotePriorHops).toBe(2)
    expect(snap.originHuman).toEqual({ openId: 'ou_human', name: 'Alex' })
  })

  it('recovers 30 prior handoffs across hosts when each turn emitted multiple messages', async () => {
    const bot = makeBot()
    const group = makeGroup({ maxHops: 30, peers: [{ openId: 'ou_beta' }] })
    const history = Array.from({ length: 31 }, (_, i) =>
      ['interactive', 'interactive', 'text'].map((msgType, j) => ({
        messageId: `om_turn_${i}_${j}`, senderType: 'bot',
        senderOpenId: i % 2 === 0 ? 'ou_beta' : 'ou_alpha', msgType,
      })),
    ).flat()
    const transport = {
      state: { botOpenId: 'ou_alpha' },
      listMessages: async ({ limit }: { limit: number }) => history.slice(-limit),
    } as unknown as LarkBotTransport
    const svc = new PeerCollabService({
      ctx: {} as never,
      store: { listBots: () => [bot] } as never,
      connections: { listBotStatuses: () => [] } as never,
      getFacade: () => ({}) as never,
      getInbound: () => ({}) as never,
    })
    const msg = makeMsg({ messageId: history.at(-1)!.messageId, threadId: 'omt_long' })
    expect((await svc.resolveInboundCollabSnapshot(bot, transport, msg, group)).remotePriorHops).toBe(30)
  })

  it.each([2, 30])('enforces %i peer hops and resets on human input', async (maxHops) => {
    const bot = makeBot()
    let group = makeGroup({ enabled: false })
    const events: Array<{ kind: string; summary: string }> = []
    const acquireAgent = vi.fn(async () => {
      throw new Error('stop_after_acquire_check')
    })

    const host: InboundPipelineHost = {
      ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as unknown as InboundPipelineHost['ctx'],
      store: {
        getBot: vi.fn(() => bot),
        getGroup: vi.fn(() => group),
        getBinding: vi.fn(() => undefined),
        resolveChatName: vi.fn(() => '研发群'),
        resolveGroupWorkspaceName: vi.fn(() => 'WorkMate'),
        resolveBotWorkspaceName: vi.fn(() => 'WorkMate'),
        listSeenMessages: vi.fn(() => []),
        rememberSeenMessage: vi.fn(),
        upsertPendingTurn: vi.fn(),
        deletePendingTurn: vi.fn(),
        listPendingTurns: vi.fn(() => []),
        recordEvent: vi.fn((ev) => {
          events.push({ kind: ev.kind, summary: ev.summary })
        }),
        recordMetric: vi.fn(),
      } as unknown as InboundPipelineHost['store'],
      runtimes: { list: vi.fn(async () => []) } as unknown as InboundPipelineHost['runtimes'],
      connections: {
        getTransport: vi.fn(() => undefined),
        isActiveTransport: vi.fn(() => true),
        listBotStatuses: vi.fn(() => []),
        resolveGroupMemberProfile: vi.fn(async () => undefined),
      } as unknown as InboundPipelineHost['connections'],
      sessions: { acquireAgent } as unknown as InboundPipelineHost['sessions'],
      titleGuard: { ensureCleanSessionTitle: vi.fn() } as unknown as InboundPipelineHost['titleGuard'],
      shutdownSignal: new AbortController().signal,
      isDisposed: () => false,
      sessionWebUrl: (sid) => `http://127.0.0.1/sessions/${sid}`,
    }

    const transport = {
      state: { botOpenId: 'ou_alpha' },
      resolveUserSummary: vi.fn(async () => undefined),
      addReaction: vi.fn(async () => undefined),
      removeReaction: vi.fn(async () => {}),
      sendReply: vi.fn(async () => ({})),
    } as never

    const pipeline = new InboundPipeline(host)

    // 1. Default group (collab disabled): bot @bot is blocked before acquiring agent
    await pipeline.handleInbound(bot.id, transport, makeMsg({ messageId: 'om_blocked_1' }))
    expect(acquireAgent).not.toHaveBeenCalled()
    expect(events.some((e) => e.kind === 'ignored' && e.summary.includes('bot_mention_blocked'))).toBe(true)

    group = makeGroup({
      enabled: true,
      maxHops,
      peers: [{ openId: 'ou_beta', name: 'Beta', allowHandoff: true }],
    })
    const thread = { rootId: 'om_root_hop', threadId: 'omt_hop' }
    for (let hop = 1; hop <= maxHops; hop++) {
      await pipeline.handleInbound(bot.id, transport, makeMsg({ ...thread, messageId: `om_hop_${hop}` }))
      expect(acquireAgent.mock.calls[hop - 1]?.[2]).toMatchObject({
        trigger: 'peer-collab',
        peerCollab: { hopCount: hop, maxHops, finalRound: hop === maxHops },
      })
    }
    expect((transport as { resolveUserSummary: ReturnType<typeof vi.fn> }).resolveUserSummary).not.toHaveBeenCalled()

    await pipeline.handleInbound(bot.id, transport, makeMsg({ ...thread, messageId: 'om_over_limit' }))
    expect(acquireAgent).toHaveBeenCalledTimes(maxHops)
    expect(events.some((e) => e.kind === 'ignored' && e.summary.includes('peer_collab_hop_limit'))).toBe(true)

    // Human message in the same thread (even unmentioned / ignored) resets hop counter
    await pipeline.handleInbound(
      bot.id,
      transport,
      makeMsg({
        messageId: 'om_human_reset',
        rootId: 'om_root_hop',
        threadId: 'omt_hop',
        senderOpenId: 'ou_alex',
        senderType: 'user',
        mentions: [],
        text: '继续按方案 B 推进',
      }),
    )

    // Next peer message is accepted again as hop 1.
    await pipeline.handleInbound(
      bot.id,
      transport,
      makeMsg({ messageId: 'om_hop_after_reset', rootId: 'om_root_hop', threadId: 'omt_hop' }),
    )
    expect(acquireAgent).toHaveBeenCalledTimes(maxHops + 1)
    expect(acquireAgent.mock.calls[maxHops]?.[2]).toMatchObject({
      trigger: 'peer-collab',
      peerCollab: { hopCount: 1, maxHops, finalRound: false },
    })
  })

  it('allows control-plane silence while preserving native CoT for peer-collab, and never sets bot sender as approval requester', () => {
    const bot = makeBot()
    const peerMsg = makeMsg({ senderOpenId: 'ou_beta', senderType: 'bot', rootId: 'om_root', threadId: 'omt_1' })
    const peerDecision = {
      action: 'agent' as const,
      trigger: 'peer-collab' as const,
      routeKey: 'cli_alpha:oc_team:om_root',
      workingDir: '/Users/demo/project',
      workspaceName: 'WorkMate',
      agentPreset: 'codex',
      sessionMode: 'thread' as const,
      replyMode: 'new-topic' as const,
      useCard: true,
      cotEnabled: true,
      cotToolResultEnabled: true,
      sendIntermediateMessages: false,
      allowSilentEmptyReply: false,
      autoCloseAfterCompletion: false,
      turnReminders: [],
      userText: '请复核方案',
      promptText: '请复核方案',
    }

    expect(canSilenceTurnByControl(peerDecision)).toBe(true)
    expect(isEligibleForNativeCot(peerDecision)).toBe(true)

    const execCtx = buildExecutingTurnContext(bot, peerMsg, peerDecision, '研发群', 'Beta')
    const resolved = resolveFeishuApprovalOrigin(
      {
        store: {
          getBot: () => bot,
          resolveChatName: () => '研发群',
          listBindings: () => [],
          listReminders: () => [],
        } as never,
        getExecutingTurnContext: () => execCtx,
      },
      'session-peer-1',
    )
    expect(resolved).not.toBeNull()
    expect(resolved?.requesterOpenId).toBeUndefined()
    expect(resolved?.requesterName).toBeUndefined()
  })
})
