import { describe, expect, it } from 'vitest'
import {
  DEFAULT_GROUP_COLLAB_CONFIG,
  LarkBotConfigSchema,
  LarkGroupConfigSchema,
  buildTriageSystemPrompt,
  composeLarkContextReminder,
  decideLarkRouting,
  hasInjectedPromptMarkup,
  parseTriageVerdict,
  resolveEffectiveRouterConfig,
  shouldFastBypassTriage,
  shouldRunTriage,
  type InboundLarkMessage,
  type LarkBotConfig,
  type LarkGroupConfig,
} from '../src/index.js'

function createBot(overrides: Record<string, unknown> = {}): LarkBotConfig {
  return LarkBotConfigSchema.parse({
    id: 'bot-alpha',
    name: 'Alpha',
    larkAppId: 'cli_alpha',
    larkAppSecret: 'sec_alpha',
    defaultWorkingDir: '/Users/demo/workmate',
    groupAccessMode: 'all_joined',
    ...overrides,
  })
}

function createGroup(overrides: Record<string, unknown> = {}): LarkGroupConfig {
  return LarkGroupConfigSchema.parse({
    key: 'bot-alpha:oc_team',
    botId: 'bot-alpha',
    chatId: 'oc_team',
    chatName: '研发群',
    enabled: true,
    ...overrides,
  })
}

function createBotMentionMessage(overrides: Partial<InboundLarkMessage> = {}): InboundLarkMessage {
  return {
    botId: 'bot-alpha',
    larkAppId: 'cli_alpha',
    botOpenId: 'ou_alpha',
    messageId: 'om_peer_1',
    chatId: 'oc_team',
    chatType: 'group',
    msgType: 'post',
    senderOpenId: 'ou_beta',
    senderType: 'bot',
    text: '@_user_1 请看下方案第 3 节',
    rawContent: '{"zh_cn":{"content":[[{"tag":"md","text":"<at user_id=\\"ou_alpha\\">Alpha</at> 请看下方案第 3 节"}]]}}',
    mentions: [{ key: '@_user_1', openId: 'ou_alpha', name: 'Alpha' }],
    imageKeys: [],
    createTimeMs: 1_700_000_000_000,
    ...overrides,
  }
}

describe('Peer-collab bot direct-mention guard (Step 0)', () => {
  it('defaults LarkGroupConfig.collab to B1 auto-local enabled while keeping Step 0 fail-closed when peers are empty', () => {
    const group = createGroup()
    expect(group.collab).toEqual(DEFAULT_GROUP_COLLAB_CONFIG)
    expect(group.collab.enabled).toBe(true)
    expect(group.collab.autoLocalPeers).toBe(true)
    expect(group.collab.excludedLocalBotIds).toEqual([])
    expect(group.collab.peers).toEqual([])
    expect(group.collab.maxHops).toBe(4)
  })

  it('blocks bot-to-bot direct @mentions by default to stop post/text mention loops', () => {
    const bot = createBot()
    const group = createGroup()

    const decision = decideLarkRouting(bot, createBotMentionMessage(), {
      groupConfig: group,
      hasActiveSessionForRoute: () => false,
    })

    expect(decision).toEqual({ action: 'ignore', reason: 'bot_mention_blocked' })

    // Also blocks unconfigured groups under groupAccessMode=all_joined
    const unconfiguredDecision = decideLarkRouting(bot, createBotMentionMessage(), {
      hasActiveSessionForRoute: () => false,
    })
    expect(unconfiguredDecision).toEqual({ action: 'ignore', reason: 'bot_mention_blocked' })
  })

  it('keeps external bot alert listeners working when group explicitly listens to bot senders', () => {
    const bot = createBot()
    const alertGroup = createGroup({
      listener: {
        enabled: true,
        name: '告警排查',
        prompt: '排查 P0 告警',
        senderTypes: ['bot'],
        includeKeywords: ['CRITICAL'],
        scope: 'top_level',
        replyMode: 'new-topic',
        sessionMode: 'thread',
      },
    })

    const matchedAlert = decideLarkRouting(
      bot,
      createBotMentionMessage({
        senderOpenId: 'ou_alert_bot',
        text: '@_user_1 CRITICAL 线上 500 飙升',
      }),
      { groupConfig: alertGroup, hasActiveSessionForRoute: () => false },
    )
    expect(matchedAlert.action).toBe('agent')
    if (matchedAlert.action === 'agent') {
      expect(matchedAlert.trigger).toBe('listener')
      expect(matchedAlert.listenerName).toBe('告警排查')
    }

    const unmatchedAlert = decideLarkRouting(
      bot,
      createBotMentionMessage({
        senderOpenId: 'ou_alert_bot',
        text: '@_user_1 常规巡检正常',
      }),
      { groupConfig: alertGroup, hasActiveSessionForRoute: () => false },
    )
    expect(unmatchedAlert).toEqual({ action: 'ignore', reason: 'listener_keyword_miss' })
  })

  it('allows whitelisted collab peers up to maxHops, tags final round, and blocks over limit', () => {
    const bot = createBot()
    const collabGroup = createGroup({
      collab: {
        enabled: true,
        maxHops: 2,
        peers: [{ openId: 'ou_beta', name: 'Beta', allowHandoff: true }],
      },
    })

    // Hop 1 (0 -> 1 of 2): allowed, not final round
    const hop1 = decideLarkRouting(bot, createBotMentionMessage(), {
      groupConfig: collabGroup,
      hasActiveSessionForRoute: () => false,
      getPeerCollabHopCount: () => 0,
    })
    expect(hop1.action).toBe('agent')
    if (hop1.action === 'agent') {
      expect(hop1.trigger).toBe('peer-collab')
      expect(hop1.allowSilentEmptyReply).toBe(false)
      expect(hop1.peerCollab).toEqual({
        peerOpenId: 'ou_beta',
        peerName: 'Beta',
        hopCount: 1,
        maxHops: 2,
        finalRound: false,
      })
      expect(hop1.promptText).toContain('<peer_collab hop="1" max_hops="2"')
      expect(hop1.promptText).not.toContain('final_round="true"')
    }

    // Hop 2 (1 -> 2 of 2): allowed, tagged as final round
    const hop2 = decideLarkRouting(bot, createBotMentionMessage({ messageId: 'om_peer_2', rootId: 'om_peer_1', threadId: 'omt_1' }), {
      groupConfig: collabGroup,
      hasActiveSessionForRoute: () => true,
      getPeerCollabHopCount: () => 1,
    })
    expect(hop2.action).toBe('agent')
    if (hop2.action === 'agent') {
      expect(hop2.trigger).toBe('peer-collab')
      expect(hop2.peerCollab?.finalRound).toBe(true)
      expect(hop2.promptText).toContain('final_round="true"')
      expect(hop2.promptText).toContain('末轮收敛约束')
      expect(hop2.promptText).toContain('禁止继续交棒')
      expect(hop2.promptText).toContain('人类发起人')
      expect(hop2.promptText).not.toContain('拍板')
      expect(hop2.promptText).not.toContain('小队暂停')
    }

    // Hop 3 (already at 2/2): hard blocked
    const hop3 = decideLarkRouting(bot, createBotMentionMessage({ messageId: 'om_peer_3', rootId: 'om_peer_1', threadId: 'omt_1' }), {
      groupConfig: collabGroup,
      hasActiveSessionForRoute: () => true,
      getPeerCollabHopCount: () => 2,
    })
    expect(hop3).toEqual({ action: 'ignore', reason: 'peer_collab_hop_limit' })
  })

  it('rejects non-whitelisted or handoff-disabled bots and forbids bot slash commands', () => {
    const bot = createBot()
    const collabGroup = createGroup({
      collab: {
        enabled: true,
        maxHops: 4,
        peers: [
          { openId: 'ou_beta', name: 'Beta', allowHandoff: true },
          { openId: 'ou_gamma', name: 'Gamma', allowHandoff: false },
        ],
      },
    })

    expect(
      decideLarkRouting(bot, createBotMentionMessage({ senderOpenId: 'ou_stranger_bot' }), {
        groupConfig: collabGroup,
        hasActiveSessionForRoute: () => false,
      }),
    ).toEqual({ action: 'ignore', reason: 'peer_collab_sender_not_allowed' })

    expect(
      decideLarkRouting(bot, createBotMentionMessage({ senderOpenId: 'ou_gamma' }), {
        groupConfig: collabGroup,
        hasActiveSessionForRoute: () => false,
      }),
    ).toEqual({ action: 'ignore', reason: 'peer_collab_sender_not_allowed' })

    // Whitelisted bot sending `/new` must NOT execute slash command `/new`
    const slashAttempt = decideLarkRouting(
      bot,
      createBotMentionMessage({ senderOpenId: 'ou_beta', text: '@_user_1 /new' }),
      {
        groupConfig: collabGroup,
        hasActiveSessionForRoute: () => true,
      },
    )
    expect(slashAttempt.action).toBe('agent')
    if (slashAttempt.action === 'agent') {
      expect(slashAttempt.trigger).toBe('peer-collab')
      expect(slashAttempt.userText).toBe('/new')
    }
  })

  it('excludes registered collab peers from passive listener rules to prevent double triggers', () => {
    const bot = createBot()
    const group = createGroup({
      collab: {
        enabled: true,
        peers: [{ openId: 'ou_beta', name: 'Beta', allowHandoff: true }],
      },
      listener: {
        enabled: true,
        name: '机器人监听',
        prompt: '监听消息',
        senderTypes: ['bot'],
        scope: 'all',
      },
    })

    // Unmentioned message from collab peer must NOT trigger passive listener
    const decision = decideLarkRouting(
      bot,
      createBotMentionMessage({
        senderOpenId: 'ou_beta',
        mentions: [],
        text: '我已完成自测',
      }),
      { groupConfig: group, hasActiveSessionForRoute: () => false },
    )
    expect(decision).toEqual({ action: 'ignore', reason: 'listener_collab_peer_excluded' })
  })

  it('enforces peer-collab triage invariants (exempt from bot fast-bypass, allow silent, block quick_reply)', () => {
    const bot = createBot({
      router: {
        enabled: true,
        scope: 'passive_only',
        bypass: { senderTypes: ['bot'], msgTypes: [], keywords: [] },
      },
    })
    const routerConfig = resolveEffectiveRouterConfig(bot)
    const msg = createBotMentionMessage()
    const decision = decideLarkRouting(
      bot,
      msg,
      {
        groupConfig: createGroup({
          collab: { enabled: true, peers: [{ openId: 'ou_beta', name: 'Beta' }] },
        }),
        hasActiveSessionForRoute: () => false,
      },
    )
    expect(decision.action).toBe('agent')
    if (decision.action !== 'agent') return

    expect(shouldRunTriage(decision, routerConfig, { hasActiveWorker: false })).toBe(true)
    expect(shouldFastBypassTriage(msg, decision, routerConfig.bypass)).toEqual({ bypass: false })

    const sysPrompt = buildTriageSystemPrompt({
      botName: 'Alpha',
      hasActiveWorker: false,
      trigger: 'peer-collab',
    })
    expect(sysPrompt).toContain('多智能体协作')
    expect(sysPrompt).toContain('禁止使用 `quick_reply`')

    // Silent is permitted for peer-collab (unlike explicit human mention)
    expect(
      parseTriageVerdict({
        text: JSON.stringify({ action: 'silent', reason: '纯客套确认收尾' }),
        hasActiveWorker: false,
        trigger: 'peer-collab',
      }),
    ).toEqual({ action: 'silent', reason: '纯客套确认收尾' })

    // quick_reply is escalated to handoff
    expect(
      parseTriageVerdict({
        text: JSON.stringify({ action: 'quick_reply', reason: '简单回复', reply_text: '好的' }),
        hasActiveWorker: false,
        trigger: 'peer-collab',
      }),
    ).toMatchObject({ action: 'handoff' })

    // Reminder and title sanitization recognize peer_collab
    const larkReminder = composeLarkContextReminder({
      bot,
      botOpenId: 'ou_alpha',
      msg,
      trigger: 'peer-collab',
    })
    expect(larkReminder).toContain('trigger="peer-collab"')
    expect(larkReminder).toContain('workmate silence')
    expect(hasInjectedPromptMarkup('<peer_collab hop="1" max_hops="4">')).toBe(true)
  })
})
