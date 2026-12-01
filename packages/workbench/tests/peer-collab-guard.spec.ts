import { describe, expect, it, vi } from 'vitest'
import {
  LarkBotConfigSchema,
  LarkGroupConfigSchema,
  type InboundLarkMessage,
} from '@workmate/channel-lark'
import { resolveFeishuApprovalOrigin } from '../src/approval-policy.js'
import { InboundPipeline } from '../src/inbound-pipeline.js'
import {
  buildExecutingTurnContext,
  canSilenceTurnByControl,
  isEligibleForNativeCot,
  type InboundPipelineHost,
} from '../src/inbound/turn-state-registry.js'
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
  it('tracks hops per thread, resets on human messages across aliases, and bounds memory', () => {
    const tracker = new PeerHopTracker(2, 60_000)

    expect(tracker.getHopCount('bot-a', 'oc_1', 'om_root_1', 1_000)).toBe(0)
    expect(tracker.recordPeerHop('bot-a', 'oc_1', 'om_root_1', 1_000)).toBe(1)
    expect(tracker.recordPeerHop('bot-a', 'oc_1', 'om_root_1', 2_000)).toBe(2)

    // Human message referencing either rootId or threadId clears the thread hop count
    tracker.recordHumanMessage('bot-a', 'oc_1', {
      messageId: 'om_human_1',
      rootId: 'om_root_1',
      threadId: 'omt_1',
    })
    expect(tracker.getHopCount('bot-a', 'oc_1', 'om_root_1', 3_000)).toBe(0)

    // Bounded LRU eviction
    tracker.recordPeerHop('bot-a', 'oc_1', 'om_1', 10_000)
    tracker.recordPeerHop('bot-a', 'oc_1', 'om_2', 11_000)
    tracker.recordPeerHop('bot-a', 'oc_1', 'om_3', 12_000)
    expect(tracker.size).toBe(2)
    expect(tracker.getHopCount('bot-a', 'oc_1', 'om_1', 12_000)).toBe(0)

    // TTL expiration
    expect(tracker.getHopCount('bot-a', 'oc_1', 'om_3', 12_000 + 60_001)).toBe(0)
  })

  it('blocks unauthorized bot mentions in InboundPipeline and enforces maxHops with human reset', async () => {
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

    // 2. Enable collab with maxHops = 2 for ou_beta
    group = makeGroup({
      enabled: true,
      maxHops: 2,
      peers: [{ openId: 'ou_beta', name: 'Beta', allowHandoff: true }],
    })

    await pipeline.handleInbound(
      bot.id,
      transport,
      makeMsg({ messageId: 'om_root_hop', rootId: 'om_root_hop', threadId: 'omt_hop' }),
    )
    expect(acquireAgent).toHaveBeenCalledTimes(1)
    expect((transport as { resolveUserSummary: ReturnType<typeof vi.fn> }).resolveUserSummary).not.toHaveBeenCalled()
    expect(acquireAgent.mock.calls[0]?.[2]).toMatchObject({
      trigger: 'peer-collab',
      peerCollab: { hopCount: 1, maxHops: 2, finalRound: false },
    })

    await pipeline.handleInbound(
      bot.id,
      transport,
      makeMsg({ messageId: 'om_hop_2', rootId: 'om_root_hop', threadId: 'omt_hop' }),
    )
    expect(acquireAgent).toHaveBeenCalledTimes(2)
    expect(acquireAgent.mock.calls[1]?.[2]).toMatchObject({
      trigger: 'peer-collab',
      peerCollab: { hopCount: 2, maxHops: 2, finalRound: true },
    })

    // 3rd consecutive peer hop in same thread is blocked
    await pipeline.handleInbound(
      bot.id,
      transport,
      makeMsg({ messageId: 'om_hop_3', rootId: 'om_root_hop', threadId: 'omt_hop' }),
    )
    expect(acquireAgent).toHaveBeenCalledTimes(2)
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

    // Next peer message is accepted again as hop 1/2
    await pipeline.handleInbound(
      bot.id,
      transport,
      makeMsg({ messageId: 'om_hop_after_reset', rootId: 'om_root_hop', threadId: 'omt_hop' }),
    )
    expect(acquireAgent).toHaveBeenCalledTimes(3)
    expect(acquireAgent.mock.calls[2]?.[2]).toMatchObject({
      trigger: 'peer-collab',
      peerCollab: { hopCount: 1, maxHops: 2, finalRound: false },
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
