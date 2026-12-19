import { describe, expect, it } from 'vitest'
import {
  DEFAULT_BOT_ROUTER_CONFIG,
  DEFAULT_GROUP_ROUTER_CONFIG,
  DEFAULT_TRIAGE_SYSTEM_PROMPT,
  LarkBotConfigSchema,
  LarkGroupConfigSchema,
  TRIAGE_PROMPT_VARIABLES,
  buildAttachedRecentContextImageSummaries,
  buildRouteKey,
  buildTriageSystemPrompt,
  buildTriageSystemPromptVars,
  buildTriageUserMessage,
  composeCoalescedUserText,
  composeLarkContextReminder,
  composeRecentContextImagesReminder,
  composeRouterHandoffReminder,
  decideLarkRouting,
  detectImageMediaType,
  extractRecentContextImageMessageIdsFromText,
  parseTriageVerdict,
  renderTriageSystemPrompt,
  resolveEffectiveRouterConfig,
  sanitizeHistoryImageKeys,
  selectRecentContextImages,
  shouldFastBypassTriage,
  shouldRunTriage,
  type AgentRoutingDecision,
  type InboundLarkMessage,
  type LarkBotConfig,
} from '../src/index.js'

function makeBot(overrides: Record<string, unknown> = {}): LarkBotConfig {
  return LarkBotConfigSchema.parse({
    id: 'bot-triage',
    name: 'TriageBot',
    larkAppId: 'cli_triage',
    larkAppSecret: 'sec_triage',
    defaultWorkingDir: '/Users/demo/project',
    groupAccessMode: 'all_joined',
    ...overrides,
  })
}

function makeMsg(overrides: Partial<InboundLarkMessage> = {}): InboundLarkMessage {
  return {
    botId: 'bot-triage',
    larkAppId: 'cli_triage',
    botOpenId: 'ou_bot',
    messageId: 'om_msg_1',
    chatId: 'oc_team',
    chatType: 'group',
    msgType: 'text',
    senderOpenId: 'ou_alex',
    senderType: 'user',
    text: '收到',
    rawContent: '{"text":"收到"}',
    mentions: [],
    imageKeys: [],
    createTimeMs: 1_700_000_000_000,
    ...overrides,
  }
}

function makeDecision(overrides: Partial<AgentRoutingDecision> = {}): AgentRoutingDecision {
  return {
    action: 'agent',
    trigger: 'listener',
    routeKey: 'cli_triage:oc_team:om_msg_1',
    workingDir: '/Users/demo/project',
    workspaceName: 'project',
    agentPreset: 'codex',
    sessionMode: 'thread',
    replyMode: 'new-topic',
    useCard: true,
    sendIntermediateMessages: false,
    allowSilentEmptyReply: true,
    autoCloseAfterCompletion: false,
    turnReminders: [],
    userText: '收到',
    promptText: '<user_message>\n收到\n</user_message>',
    ...overrides,
  }
}

describe('Smart triage config, per-group overrides & protocol', () => {
  it('applies formal defaults, migrates legacy experimental.router & routerMode, and resolves full per-group overrides', () => {
    const defaultBot = makeBot({ experimental: { dreaming: { enabled: false } } })
    expect(defaultBot.router).toEqual(DEFAULT_BOT_ROUTER_CONFIG)

    // Seamless migration from earlier experimental.router placement + legacy customPrompt
    const migratedBot = makeBot({
      experimental: {
        dreaming: { enabled: false },
        router: {
          enabled: true,
          provider: 'deepseek',
          model: 'deepseek-chat',
          scope: 'all_group',
          timeoutMs: 3500,
          customPrompt: '旧版补充规则',
        },
      },
    })
    expect(migratedBot.router.enabled).toBe(true)
    expect(migratedBot.router.provider).toBe('deepseek')
    expect(migratedBot.router.model).toBe('deepseek-chat')
    expect(migratedBot.router.scope).toBe('all_group')
    expect(migratedBot.router.timeoutMs).toBe(3500)
    expect(migratedBot.router.systemPrompt).toContain(DEFAULT_TRIAGE_SYSTEM_PROMPT)
    expect(migratedBot.router.systemPrompt).toContain('旧版补充规则')

    const bot = makeBot({
      router: {
        enabled: true,
        provider: 'deepseek',
        model: 'deepseek-chat',
        scope: 'passive_only',
        timeoutMs: 3500,
        systemPrompt: '你是 {{bot_name}}，群聊 {{chat_name}}。{{active_session_rule}}',
        recentMessageCount: 10,
        contextTtlMinutes: 45,
        includeLastReply: false,
        coalesceQueuedMessages: true,
      },
    })

    const inheritedGroup = LarkGroupConfigSchema.parse({
      key: 'bot-triage:oc_team',
      botId: 'bot-triage',
      chatId: 'oc_team',
    })
    expect(inheritedGroup.router).toEqual(DEFAULT_GROUP_ROUTER_CONFIG)

    const effDefault = resolveEffectiveRouterConfig(bot, inheritedGroup)
    expect(effDefault.source).toBe('bot')
    expect(effDefault.enabled).toBe(true)
    expect(effDefault.scope).toBe('passive_only')
    expect(effDefault.systemPrompt).toBe('你是 {{bot_name}}，群聊 {{chat_name}}。{{active_session_rule}}')
    expect(effDefault.recentMessageCount).toBe(10)
    expect(effDefault.contextTtlMinutes).toBe(45)
    expect(effDefault.includeLastReply).toBe(false)
    expect(effDefault.coalesceQueuedMessages).toBe(true)
    expect(effDefault.bypass).toEqual({ senderTypes: ['bot'], msgTypes: [], keywords: [] })

    // Full per-group override (model, scope, bypass, timeout, coalescing, systemPrompt & context params)
    const customGroup = LarkGroupConfigSchema.parse({
      key: 'bot-triage:oc_custom',
      botId: 'bot-triage',
      chatId: 'oc_custom',
      router: {
        mode: 'override',
        provider: 'arkcli-agent-plan',
        model: 'doubao-seed-2.1-lite',
        scope: 'all_group',
        bypass: {
          senderTypes: [],
          msgTypes: ['interactive'],
          keywords: [' P0 ', 'CRITICAL', 'P0', '  '],
        },
        timeoutMs: 5000,
        systemPrompt: '本群仅处理告警与发布 {{trigger_guide}}',
        recentMessageCount: 12,
        contextTtlMinutes: 60,
        includeLastReply: true,
        coalesceQueuedMessages: false,
      },
    })
    const effCustom = resolveEffectiveRouterConfig(bot, customGroup)
    expect(effCustom).toEqual({
      source: 'group',
      enabled: true,
      provider: 'arkcli-agent-plan',
      model: 'doubao-seed-2.1-lite',
      scope: 'all_group',
      bypass: {
        senderTypes: [],
        msgTypes: ['interactive'],
        keywords: ['P0', 'CRITICAL'],
      },
      timeoutMs: 5000,
      maxTriageImages: 5,
      systemPrompt: '本群仅处理告警与发布 {{trigger_guide}}',
      recentMessageCount: 12,
      contextTtlMinutes: 60,
      includeLastReply: true,
      coalesceQueuedMessages: false,
      tierRouting: {
        enabled: false,
        presetKey: '',
        bypassTier: 'default',
        tiers: {
          lite: { prompt: '', targets: [] },
          standard: { prompt: '', targets: [] },
          heavy: { prompt: '', targets: [] },
        },
      },
    })

    // Group override leaving provider/model blank inherits Bot router model; explicit fields keep schema defaults
    const partialOverrideGroup = LarkGroupConfigSchema.parse({
      key: 'bot-triage:oc_partial',
      botId: 'bot-triage',
      chatId: 'oc_partial',
      router: { mode: 'override', scope: 'all_group' },
    })
    const effPartial = resolveEffectiveRouterConfig(bot, partialOverrideGroup)
    expect(effPartial.provider).toBe('deepseek')
    expect(effPartial.model).toBe('deepseek-chat')
    expect(effPartial.scope).toBe('all_group')
    expect(effPartial.recentMessageCount).toBe(6)
    expect(effPartial.contextTtlMinutes).toBe(30)
    expect(effPartial.includeLastReply).toBe(true)

    // Legacy group customPrompt migration
    const legacyPromptGroup = LarkGroupConfigSchema.parse({
      key: 'bot-triage:oc_legacy_prompt',
      botId: 'bot-triage',
      chatId: 'oc_legacy_prompt',
      router: { mode: 'override', customPrompt: '群级旧补充规则' },
    })
    expect(legacyPromptGroup.router.systemPrompt).toContain(DEFAULT_TRIAGE_SYSTEM_PROMPT)
    expect(legacyPromptGroup.router.systemPrompt).toContain('群级旧补充规则')

    // Legacy group routerMode migration
    const migratedGroup = LarkGroupConfigSchema.parse({
      key: 'bot-triage:oc_legacy',
      botId: 'bot-triage',
      chatId: 'oc_legacy',
      routerMode: 'all_group',
    })
    expect(migratedGroup.router.mode).toBe('override')
    expect(migratedGroup.router.scope).toBe('all_group')

    const disabledGroup = LarkGroupConfigSchema.parse({
      key: 'bot-triage:oc_off',
      botId: 'bot-triage',
      chatId: 'oc_off',
      router: { mode: 'off' },
    })
    const effOff = resolveEffectiveRouterConfig(bot, disabledGroup)
    expect(effOff.source).toBe('group')
    expect(effOff.enabled).toBe(false)
    expect(effOff.coalesceQueuedMessages).toBe(false)

    // Group can enable smart triage even when Bot default is off
    const offBot = makeBot({ router: { enabled: false } })
    expect(resolveEffectiveRouterConfig(offBot, customGroup).enabled).toBe(true)
  })

  it('suppresses inherited bot tierRouting when a group overrides its primary runtime unless group router explicitly overrides', () => {
    const tierBot = makeBot({
      router: {
        enabled: true,
        scope: 'all_group',
        tierRouting: {
          enabled: true,
          presetKey: 'recommended',
          bypassTier: 'heavy',
          tiers: {
            lite: {
              prompt: '',
              targets: [{ id: 'lite-agy', agentPreset: 'agy', weight: 100, enabled: true }],
            },
            standard: {
              prompt: '',
              targets: [{ id: 'std-agy', agentPreset: 'agy', weight: 100, enabled: true }],
            },
            heavy: {
              prompt: '',
              targets: [{ id: 'heavy-agy', agentPreset: 'agy', weight: 100, enabled: true }],
            },
          },
        },
      },
    })

    const runtimeInheritGroup = LarkGroupConfigSchema.parse({
      key: 'bot-triage:oc_inherit_rt',
      botId: 'bot-triage',
      chatId: 'oc_inherit_rt',
      runtimeMode: 'inherit',
      router: { mode: 'inherit' },
    })
    expect(resolveEffectiveRouterConfig(tierBot, runtimeInheritGroup).tierRouting.enabled).toBe(true)

    const runtimeOverrideGroup = LarkGroupConfigSchema.parse({
      key: 'bot-triage:oc_override_rt',
      botId: 'bot-triage',
      chatId: 'oc_override_rt',
      runtimeMode: 'override',
      agentPreset: 'codex',
      model: 'gpt-5.2-codex',
      reasoningEffort: 'xhigh',
      router: { mode: 'inherit' },
    })
    const effOverrideRt = resolveEffectiveRouterConfig(tierBot, runtimeOverrideGroup)
    expect(effOverrideRt.enabled).toBe(true)
    expect(effOverrideRt.scope).toBe('all_group')
    expect(effOverrideRt.tierRouting.enabled).toBe(false)

    // Explicit per-group router override can still opt into group-specific tier routing
    const explicitGroupTier = LarkGroupConfigSchema.parse({
      key: 'bot-triage:oc_explicit_tier',
      botId: 'bot-triage',
      chatId: 'oc_explicit_tier',
      runtimeMode: 'override',
      agentPreset: 'codex',
      router: {
        mode: 'override',
        scope: 'all_group',
        tierRouting: {
          enabled: true,
          presetKey: 'custom',
          bypassTier: 'default',
          tiers: {
            lite: {
              prompt: '',
              targets: [{ id: 'lite-codex', agentPreset: 'codex', weight: 100, enabled: true }],
            },
            standard: {
              prompt: '',
              targets: [{ id: 'std-codex', agentPreset: 'codex', weight: 100, enabled: true }],
            },
            heavy: {
              prompt: '',
              targets: [{ id: 'heavy-codex', agentPreset: 'codex', weight: 100, enabled: true }],
            },
          },
        },
      },
    })
    expect(resolveEffectiveRouterConfig(tierBot, explicitGroupTier).tierRouting.enabled).toBe(true)
  })

  it('enforces passive_only, active_thread_only, and all_group scope boundaries and excludes p2p', () => {
    const passiveCfg = {
      source: 'bot' as const,
      ...DEFAULT_BOT_ROUTER_CONFIG,
      enabled: true,
      scope: 'passive_only' as const,
    }
    const activeThreadOnlyCfg = {
      source: 'bot' as const,
      ...DEFAULT_BOT_ROUTER_CONFIG,
      enabled: true,
      scope: 'active_thread_only' as const,
    }
    const allGroupCfg = {
      source: 'bot' as const,
      ...DEFAULT_BOT_ROUTER_CONFIG,
      enabled: true,
      scope: 'all_group' as const,
    }

    expect(shouldRunTriage(makeDecision({ trigger: 'p2p' }), allGroupCfg)).toBe(false)
    expect(shouldRunTriage(makeDecision({ trigger: 'mention' }), passiveCfg)).toBe(false)
    expect(shouldRunTriage(makeDecision({ trigger: 'substitute' }), passiveCfg)).toBe(false)
    expect(shouldRunTriage(makeDecision({ trigger: 'listener' }), passiveCfg)).toBe(true)
    expect(shouldRunTriage(makeDecision({ trigger: 'active-thread' }), passiveCfg)).toBe(true)

    expect(shouldRunTriage(makeDecision({ trigger: 'p2p' }), activeThreadOnlyCfg)).toBe(false)
    expect(shouldRunTriage(makeDecision({ trigger: 'mention' }), activeThreadOnlyCfg)).toBe(false)
    expect(shouldRunTriage(makeDecision({ trigger: 'substitute' }), activeThreadOnlyCfg)).toBe(false)
    expect(shouldRunTriage(makeDecision({ trigger: 'listener' }), activeThreadOnlyCfg)).toBe(false)
    expect(shouldRunTriage(makeDecision({ trigger: 'active-thread' }), activeThreadOnlyCfg)).toBe(
      true,
    )

    expect(shouldRunTriage(makeDecision({ trigger: 'mention' }), allGroupCfg)).toBe(true)
    expect(shouldRunTriage(makeDecision({ trigger: 'substitute' }), allGroupCfg)).toBe(true)
  })

  it('bypasses triage for non-image binary media, configurable image bypass/cap, and declarative rules (senderTypes / msgTypes / keywords)', () => {
    const emptyBypass = { senderTypes: [], msgTypes: [], keywords: [] }
    // Images now participate in multimodal triage by default (subject to model vision capability & maxTriageImages)
    expect(
      shouldFastBypassTriage(
        makeMsg({ imageKeys: ['img_1'] }),
        makeDecision({ trigger: 'mention' }),
        emptyBypass,
        { maxTriageImages: 5 },
      ).bypass,
    ).toBe(false)
    // Explicit `image` msgType bypass or exceeding `maxTriageImages` (including quoted images) bypasses triage
    expect(
      shouldFastBypassTriage(
        makeMsg({ imageKeys: ['img_1'] }),
        makeDecision({ trigger: 'listener' }),
        { senderTypes: [], msgTypes: ['image'], keywords: [] },
      ).bypass,
    ).toBe(true)
    expect(
      shouldFastBypassTriage(
        makeMsg({ imageKeys: ['img_1', 'img_2', 'img_3'] }),
        makeDecision({ trigger: 'listener' }),
        emptyBypass,
        { maxTriageImages: 5, extraImageCount: 3 },
      ).bypass,
    ).toBe(true)
    expect(
      shouldFastBypassTriage(
        makeMsg({ msgType: 'image', imageKeys: ['img_1'] }),
        makeDecision({ trigger: 'listener' }),
        emptyBypass,
        { maxTriageImages: 0 },
      ).bypass,
    ).toBe(true)
    expect(
      shouldFastBypassTriage(
        makeMsg({ msgType: 'file' }),
        makeDecision({ trigger: 'listener' }),
        emptyBypass,
      ).bypass,
    ).toBe(true)
    expect(
      shouldFastBypassTriage(
        makeMsg({ msgType: 'media' }),
        makeDecision({ trigger: 'mention' }),
        emptyBypass,
      ).bypass,
    ).toBe(true)
    expect(
      shouldFastBypassTriage(
        makeMsg({ msgType: 'merge_forward' }),
        makeDecision({ trigger: 'mention' }),
        emptyBypass,
      ).bypass,
    ).toBe(true)
    // Long text and fenced code blocks are NO LONGER bypassed
    expect(
      shouldFastBypassTriage(
        makeMsg(),
        makeDecision({ trigger: 'mention', userText: '看下报错：\n```ts\nthrow new Error()\n```' }),
        DEFAULT_BOT_ROUTER_CONFIG.bypass,
      ).bypass,
    ).toBe(false)
    expect(
      shouldFastBypassTriage(
        makeMsg({ msgType: 'text' }),
        makeDecision({ trigger: 'mention', userText: 'A'.repeat(2500) }),
        DEFAULT_BOT_ROUTER_CONFIG.bypass,
      ).bypass,
    ).toBe(false)
    expect(
      shouldFastBypassTriage(
        makeMsg({ msgType: 'interactive', senderType: 'user' }),
        makeDecision({ trigger: 'listener', userText: 'A'.repeat(1200) }),
        DEFAULT_BOT_ROUTER_CONFIG.bypass,
      ).bypass,
    ).toBe(false)

    // Default bypass: senderTypes=['bot'] routes bot/app alerts directly to main runtime,
    // except unmentioned active-thread follow-ups which still go through triage to prevent bot loops.
    const botHit = shouldFastBypassTriage(
      makeMsg({ senderType: 'bot', msgType: 'interactive' }),
      makeDecision({ trigger: 'listener', userText: '[P1] API 延迟飙升' }),
      DEFAULT_BOT_ROUTER_CONFIG.bypass,
    )
    expect(botHit.bypass).toBe(true)
    expect(botHit.reason).toContain('应用/机器人')

    expect(
      shouldFastBypassTriage(
        makeMsg({ senderType: 'bot', msgType: 'interactive' }),
        makeDecision({ trigger: 'active-thread', userText: '其他机器人回复卡片' }),
        DEFAULT_BOT_ROUTER_CONFIG.bypass,
      ).bypass,
    ).toBe(false)

    // Clearing senderTypes lets bot messages go through triage
    expect(
      shouldFastBypassTriage(
        makeMsg({ senderType: 'bot', msgType: 'text' }),
        makeDecision({ trigger: 'listener', userText: '日常构建完成' }),
        emptyBypass,
      ).bypass,
    ).toBe(false)

    // msgTypes bypass
    const cardHit = shouldFastBypassTriage(
      makeMsg({ senderType: 'user', msgType: 'interactive' }),
      makeDecision({ trigger: 'listener', userText: '卡片通知' }),
      { senderTypes: [], msgTypes: ['interactive'], keywords: [] },
    )
    expect(cardHit.bypass).toBe(true)
    expect(cardHit.reason).toContain('interactive')

    // Case-insensitive keyword bypass
    const kwHit = shouldFastBypassTriage(
      makeMsg({ senderType: 'user', msgType: 'text' }),
      makeDecision({ trigger: 'listener', userText: '线上 critical 接口超时了' }),
      { senderTypes: [], msgTypes: [], keywords: ['P0', 'CRITICAL'] },
    )
    expect(kwHit.bypass).toBe(true)
    expect(kwHit.reason).toContain('CRITICAL')

    expect(
      shouldFastBypassTriage(
        makeMsg({ senderType: 'user', msgType: 'text' }),
        makeDecision({ trigger: 'listener', userText: '中午吃啥' }),
        { senderTypes: [], msgTypes: [], keywords: ['P0', 'CRITICAL'] },
      ).bypass,
    ).toBe(false)
  })

  it('renders customizable System Prompt {{variables}}, preserves unknown placeholders, and falls back to default when empty', () => {
    expect(TRIAGE_PROMPT_VARIABLES.map((v) => v.key)).toEqual([
      'bot_name',
      'bot_role',
      'chat_name',
      'trigger',
      'trigger_guide',
      'active_session_rule',
      'listener_name',
      'listener_prompt',
      'tier_routing_guide',
    ])

    const vars = buildTriageSystemPromptVars({
      botName: 'TriageBot',
      botRoleName: '值班架构师',
      botRoleSummary: '专注稳定性与发布护航，不遗漏关键告警',
      chatName: '稳定性告警群',
      hasActiveWorker: true,
      trigger: 'listener',
      listenerName: '核心告警监听',
      listenerPrompt: '仅在 P0/P1 故障时介入，P3 提醒静默',
    })

    const custom = renderTriageSystemPrompt(
      'Bot={{bot_name}} Chat={{ chat_name }} Trigger={{trigger}} Rule={{listener_name}}\n\n{{listener_prompt}}\n\n{{bot_role}}\n\n{{active_session_rule}}\n\n{{trigger_guide}}\n\n保留={{unknown_var}}',
      vars,
    )
    expect(custom).toContain('Bot=TriageBot Chat=稳定性告警群 Trigger=群主动监听 Rule=核心告警监听')
    expect(custom).toContain('<listener_rule>\n仅在 P0/P1 故障时介入，P3 提醒静默\n</listener_rule>')
    expect(custom).toContain('值班架构师')
    expect(custom).toContain('has_active_session=true')
    expect(custom).toContain('触发信号：群主动监听（旁听）')
    expect(custom).toContain('保留={{unknown_var}}')

    // Empty template falls back to DEFAULT_TRIAGE_SYSTEM_PROMPT and collapses blank lines from empty vars
    const fallbackVars = buildTriageSystemPromptVars({
      botName: 'TriageBot',
      hasActiveWorker: false,
      trigger: 'mention',
    })
    const renderedDefault = renderTriageSystemPrompt('   ', fallbackVars)
    expect(renderedDefault).toContain('「TriageBot」')
    expect(renderedDefault).toContain('has_active_session=false')
    expect(renderedDefault).not.toMatch(/\n{3,}/)
  })

  it('parses tool calls and JSON fallback, enforces 2-state invariant for active sessions, and fails open on malformed output', () => {
    // 1. Structured tool call
    const v1 = parseTriageVerdict({
      toolCalls: [{ name: 'route_message', arguments: '{"action":"silent","reason":"纯确认语"}' }],
      hasActiveWorker: false,
    })
    expect(v1).toEqual({ action: 'silent', reason: '纯确认语' })

    // 2. Active session forbids quick_reply -> upgrades to handoff
    const v2 = parseTriageVerdict({
      toolCalls: [
        {
          name: 'route_message',
          arguments: '{"action":"quick_reply","reason":"礼貌回应","reply_text":"好的明白"}',
        },
      ],
      hasActiveWorker: true,
    })
    expect(v2.action).toBe('handoff')
    expect(v2.reason).toContain('已有活跃会话')

    // 3. JSON fallback when model does not emit a tool call
    const v3 = parseTriageVerdict({
      text: '```json\n{"action":"quick_reply","reason":"打招呼","reply_text":"你好，有什么需要帮忙？"}\n```',
      hasActiveWorker: false,
    })
    expect(v3).toEqual({
      action: 'quick_reply',
      reason: '打招呼',
      replyText: '你好，有什么需要帮忙？',
    })

    // 4. Empty quick_reply text or garbage -> Fail-Open to handoff
    expect(
      parseTriageVerdict({
        text: '{"action":"quick_reply","reason":"空回复"}',
        hasActiveWorker: false,
      }),
    ).toMatchObject({ action: 'handoff', fallback: true })

    expect(
      parseTriageVerdict({
        text: 'sorry I cannot decide',
        hasActiveWorker: false,
      }),
    ).toMatchObject({ action: 'handoff', fallback: true })
  })

  it('builds untruncated UserMessage with configurable recentMessageCount & includeLastReply, plus handoff & coalesced prompts', () => {
    const sys = buildTriageSystemPrompt({
      botName: 'TriageBot',
      hasActiveWorker: true,
      trigger: 'active-thread',
      systemPromptTemplate: `${DEFAULT_TRIAGE_SYSTEM_PROMPT}\n\n涉及发布必须移交`,
    })
    expect(sys).toContain('has_active_session=true')
    expect(sys).toContain('禁止使用 `quick_reply`')
    expect(sys).toContain('涉及发布必须移交')

    const sysWithPeerMentions = buildTriageSystemPrompt({
      botName: 'TriageBot',
      chatName: '研发群',
      hasActiveWorker: true,
      trigger: 'active-thread',
      peerMentions: ['Alex'],
    })
    expect(sysWithPeerMentions).toContain('严防错认 @ 对象')
    expect(sysWithPeerMentions).toContain('peer_mentions')
    expect(sysWithPeerMentions).not.toContain('Alex')
    expect(sysWithPeerMentions).toContain('优先选择 `silent`')
    expect(sysWithPeerMentions).toContain('即便位于活跃话题中或附带截图')
    expect(sysWithPeerMentions).toContain('若面向本智能体的消息、引用消息或 `<recent_context>` 附带图片')

    const longIncoming = `超长日志正文-${'X'.repeat(4000)}-TAIL_MARKER`
    const longLastReply = `上一轮完整回复-${'Y'.repeat(1200)}-LAST_REPLY_END`
    const longHistory = `历史长消息-${'Z'.repeat(1000)}-HISTORY_END`

    const user = buildTriageUserMessage({
      botName: 'TriageBot',
      chatName: '研发群',
      trigger: 'active-thread',
      senderName: 'Alex',
      senderType: 'user',
      userText: longIncoming,
      hasActiveWorker: true,
      workerBusy: false,
      lastWorkerReply: longLastReply,
      recentMessages: [
        { role: 'user', senderName: 'Sam', text: '较早消息 1', timestampMs: 1 },
        { role: 'worker', text: '主回复 2', timestampMs: 2 },
        { role: 'user', senderName: 'Alex', text: longHistory, timestampMs: 3 },
      ],
      recentMessageCount: 2,
      includeLastReply: true,
    })
    expect(user).toContain('has_active_session=true')
    expect(user).toContain('session_busy=false')
    expect(user).toContain('<last_reply>')
    expect(user).toContain('LAST_REPLY_END')
    expect(user).toContain('HISTORY_END')
    expect(user).toContain('TAIL_MARKER')
    expect(user).toContain('- [智能体] 主回复 2')
    expect(user).not.toContain('较早消息 1')

    // Disable recent context and last reply via config
    const strippedUser = buildTriageUserMessage({
      botName: 'TriageBot',
      chatName: '研发群',
      trigger: 'active-thread',
      senderName: 'Alex',
      senderType: 'user',
      userText: '短回复',
      hasActiveWorker: true,
      lastWorkerReply: longLastReply,
      recentMessages: [{ role: 'user', senderName: 'Alex', text: '历史', timestampMs: 1 }],
      recentMessageCount: 0,
      includeLastReply: false,
    })
    expect(strippedUser).not.toContain('<last_reply>')
    expect(strippedUser).not.toContain('<recent_context>')
    expect(strippedUser).toContain('<incoming_message>\n短回复\n</incoming_message>')

    const handoff = composeRouterHandoffReminder([
      { senderName: 'Alex', userText: '在吗', routerReply: '在的，有什么需要帮忙？', timestampMs: 1 },
    ])
    expect(handoff).toContain('<triage_handoff_context>')
    expect(handoff).toContain('在吗')

    const batch = composeCoalescedUserText([
      { messageId: 'om_2', senderName: 'Alex', text: '补充报错接口 /v1/login', timestampMs: 1 },
      { messageId: 'om_3', senderName: 'Sam', text: '还有 timeout=5000ms', timestampMs: 2 },
    ])
    expect(batch).toContain('以下 2 条消息')
    expect(batch).toContain('[1] Alex (message_id="om_2"): 补充报错接口 /v1/login')
    expect(batch).toContain('[2] Sam (message_id="om_3"): 还有 timeout=5000ms')
  })

  it('routes active-thread followups on ephemeral router quick-reply threads without a Worker binding', () => {
    const bot = makeBot({ mentionTriggerMode: 'mention_and_active_thread' })
    const routeKey = buildRouteKey('cli_triage', 'oc_team', 'om_root_1')
    const msg = makeMsg({
      messageId: 'om_follow_2',
      rootId: 'om_root_1',
      threadId: 'omt_topic_1',
      text: '帮我查下登录超时代码',
    })

    const decision = decideLarkRouting(bot, msg, {
      hasActiveSessionForRoute: () => false,
      hasEphemeralRouterThread: (key) => key === routeKey,
      getRouteTrigger: (key) => (key === routeKey ? 'mention' : undefined),
      hasRouteReplied: () => true,
    })

    expect(decision.action).toBe('agent')
    if (decision.action === 'agent') {
      expect(decision.trigger).toBe('active-thread')
      expect(decision.routeKey).toBe(routeKey)
      expect(decision.sessionMode).toBe('thread')
    }
  })

  it('detects image MIME types from magic bytes and embeds prefetched quoted messages in triage & lark context prompts', () => {
    expect(detectImageMediaType(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(
      'image/png',
    )
    expect(detectImageMediaType(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg')
    expect(detectImageMediaType(Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]))).toBe(
      'image/gif',
    )
    expect(
      detectImageMediaType(
        Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]),
      ),
    ).toBe('image/webp')
    expect(detectImageMediaType(Uint8Array.from([0x00, 0x01, 0x02]))).toBeUndefined()

    const triageUser = buildTriageUserMessage({
      botName: 'TriageBot',
      trigger: 'listener',
      senderType: 'user',
      msgType: 'post',
      userText: '帮我看下这张报错图',
      quotedMessage: {
        messageId: 'om_quoted_1',
        senderName: 'Alex',
        msgType: 'post',
        text: '线上接口返回 502',
        imageCount: 2,
      },
      attachedImageCount: 2,
      hasActiveWorker: false,
      recentMessages: [],
    })
    expect(triageUser).toContain('msg_type=post')
    expect(triageUser).toContain('images=2')
    expect(triageUser).toContain('<quoted_message message_id="om_quoted_1" msg_type="post" sender="Alex" images=2>')
    expect(triageUser).toContain('线上接口返回 502')

    const ctxReminder = composeLarkContextReminder({
      bot: { id: 'bot-1', name: 'Bot', larkAppId: 'cli_1' },
      msg: makeMsg({ parentId: 'om_quoted_1' }),
      prefetchedQuote: {
        messageId: 'om_quoted_1',
        senderName: 'Alex',
        senderType: 'user',
        msgType: 'post',
        text: '线上接口返回 502',
        imageCount: 2,
        attachedImageCount: 2,
        hasUnfetchedResources: false,
      },
    })
    expect(ctxReminder).toContain('<quoted_message message_id="om_quoted_1"')
    expect(ctxReminder).toContain('线上接口返回 502')
    expect(ctxReminder).toContain('已自动附带 2 张引用图片')
  })

  it('enforces explicit @mention no-silent invariant and blocks listener/active-thread quick_reply hijacking on peer mentions', () => {
    // 1. Explicit @mention: prompt forbids silent, and parseTriageVerdict upgrades accidental silent -> handoff
    const mentionSys = buildTriageSystemPrompt({
      botName: 'TriageBot',
      hasActiveWorker: false,
      trigger: 'mention',
    })
    expect(mentionSys).toContain('严禁选择 `silent`')

    const mentionActiveSys = buildTriageSystemPrompt({
      botName: 'TriageBot',
      hasActiveWorker: true,
      trigger: 'mention',
    })
    expect(mentionActiveSys).toContain('禁止使用 `silent` 与 `quick_reply`')

    const mentionSilentGuarded = parseTriageVerdict({
      toolCalls: [
        {
          name: 'route_message',
          arguments: '{"action":"silent","reason":"吐槽插话无需回应"}',
        },
      ],
      hasActiveWorker: false,
      trigger: 'mention',
    })
    expect(mentionSilentGuarded.action).toBe('handoff')
    expect(mentionSilentGuarded.reason).toContain('显式 @ 智能体禁止静默')
    expect(mentionSilentGuarded.fallback).toBeUndefined()

    // Explicit @mention without active worker still allows quick_reply for lightweight banter
    const mentionQuickReply = parseTriageVerdict({
      toolCalls: [
        {
          name: 'route_message',
          arguments: '{"action":"quick_reply","reason":"轻松打招呼","reply_text":"在的，有什么事？"}',
        },
      ],
      hasActiveWorker: false,
      trigger: 'mention',
    })
    expect(mentionQuickReply).toEqual({
      action: 'quick_reply',
      reason: '轻松打招呼',
      replyText: '在的，有什么事？',
    })

    // 2. Listener / unmentioned active-thread mentioning another peer (e.g. another bot):
    //    prompt carries bot_name + peer_mentions warning and parser intercepts quick_reply -> silent
    const listenerPeerSys = buildTriageSystemPrompt({
      botName: 'TriageBot',
      hasActiveWorker: false,
      trigger: 'listener',
      peerMentions: ['PeerBot'],
    })
    expect(listenerPeerSys).toContain('peer_mentions')
    expect(listenerPeerSys).not.toContain('PeerBot')
    expect(listenerPeerSys).toContain('禁止使用 `quick_reply` 抢答')

    const listenerPeerUser = buildTriageUserMessage({
      botName: 'TriageBot',
      trigger: 'listener',
      senderName: 'Sam',
      senderType: 'user',
      peerMentions: ['PeerBot'],
      userText: '@PeerBot 重生了吗？',
      hasActiveWorker: false,
      recentMessages: [],
    })
    expect(listenerPeerUser).toContain('bot_name="TriageBot"')
    expect(listenerPeerUser).toContain('peer_mentions="PeerBot"')

    const listenerHijackBlocked = parseTriageVerdict({
      toolCalls: [
        {
          name: 'route_message',
          arguments: '{"action":"quick_reply","reason":"轻松寒暄","reply_text":"重生了！"}',
        },
      ],
      hasActiveWorker: false,
      trigger: 'listener',
      peerMentions: ['PeerBot'],
    })
    expect(listenerHijackBlocked.action).toBe('silent')
    expect(listenerHijackBlocked.reason).toContain('仅 @ PeerBot')
    expect(listenerHijackBlocked.reason).toContain('已拦截抢答快回')

    const activeThreadHijackBlocked = parseTriageVerdict({
      toolCalls: [
        {
          name: 'route_message',
          arguments: '{"action":"quick_reply","reason":"轻松寒暄","reply_text":"收到"}',
        },
      ],
      hasActiveWorker: false,
      trigger: 'active-thread',
      peerMentions: ['PeerBot', 'Alex', 'Sam'],
    })
    expect(activeThreadHijackBlocked.action).toBe('silent')
    expect(activeThreadHijackBlocked.reason).toContain('PeerBot、Alex等')

    // Legitimate listener handoff (e.g. delegation followup) and substitute quick_reply remain allowed
    expect(
      parseTriageVerdict({
        toolCalls: [
          {
            name: 'route_message',
            arguments: '{"action":"handoff","reason":"明确行动委派需登记提醒"}',
          },
        ],
        hasActiveWorker: false,
        trigger: 'listener',
        peerMentions: ['Alex'],
      }),
    ).toEqual({ action: 'handoff', reason: '明确行动委派需登记提醒' })

    expect(
      parseTriageVerdict({
        toolCalls: [
          {
            name: 'route_message',
            arguments: '{"action":"quick_reply","reason":"代答简单问候","reply_text":"在的，请讲"}',
          },
        ],
        hasActiveWorker: false,
        trigger: 'substitute',
        peerMentions: ['Alex'],
      }),
    ).toEqual({ action: 'quick_reply', reason: '代答简单问候', replyText: '在的，请讲' })
  })

  it('injects active_chat_listeners into listener triage prompts and parses listener debounceSeconds defaults', () => {
    const systemPrompt = buildTriageSystemPrompt({
      botName: 'TriageBot',
      hasActiveWorker: false,
      trigger: 'listener',
      listenerName: '工作日常',
      listenerPrompt: '关注技术问题',
    })
    expect(systemPrompt).toContain('<active_chat_listeners>')
    expect(systemPrompt).toContain('避免同话题并发重复拉起')

    const userMessage = buildTriageUserMessage({
      botName: 'TriageBot',
      trigger: 'listener',
      senderName: 'Sam',
      senderType: 'user',
      userText: '补一张日志截图',
      hasActiveWorker: false,
      recentMessages: [],
      activeChatListeners: [
        { senderName: 'Alex', preview: '线上节点启动报错，排查模型目录', elapsedSec: 42 },
      ],
    })
    expect(userMessage).toContain('active_chat_listeners=1')
    expect(userMessage).toContain('<active_chat_listeners>')
    expect(userMessage).toContain('[Alex · 已运行 42s] 线上节点启动报错，排查模型目录')

    // Non-listener triggers should not emit active_chat_listeners noise
    const mentionUserMessage = buildTriageUserMessage({
      botName: 'TriageBot',
      trigger: 'mention',
      senderName: 'Sam',
      senderType: 'user',
      userText: '帮我看下报错',
      hasActiveWorker: false,
      recentMessages: [],
      activeChatListeners: [
        { senderName: 'Alex', preview: '另一条旁听讨论', elapsedSec: 12 },
      ],
    })
    expect(mentionUserMessage).not.toContain('active_chat_listeners=')
    expect(mentionUserMessage).not.toContain('<active_chat_listeners>')

    const bot = makeBot()
    const group = LarkGroupConfigSchema.parse({
      key: 'bot-triage:oc_team',
      botId: 'bot-triage',
      chatId: 'oc_team',
      listener: {
        enabled: true,
        name: '工作日常',
        prompt: '排查问题',
        senderTypes: ['user'],
      },
    })
    expect(group.listener.debounceSeconds).toBe(5)

    const topLevelDecision = decideLarkRouting(bot, makeMsg(), {
      groupConfig: group,
      hasActiveSessionForRoute: () => false,
    })
    expect(topLevelDecision.action).toBe('agent')
    if (topLevelDecision.action === 'agent') {
      expect(topLevelDecision.listenerDebounceMs).toBe(5000)
    }

    // Native thread replies bypass listener debounce
    const threadGroup = LarkGroupConfigSchema.parse({
      key: 'bot-triage:oc_team',
      botId: 'bot-triage',
      chatId: 'oc_team',
      listener: {
        enabled: true,
        scope: 'all',
        name: '工作日常',
        prompt: '排查问题',
        senderTypes: ['user'],
      },
    })
    const threadDecision = decideLarkRouting(
      bot,
      makeMsg({ threadId: 'omt_1', rootId: 'om_root' }),
      {
        groupConfig: threadGroup,
        hasActiveSessionForRoute: () => false,
      },
    )
    expect(threadDecision.action).toBe('agent')
    if (threadDecision.action === 'agent') {
      expect(threadDecision.listenerDebounceMs).toBeUndefined()
    }
  })

  it('tightens passive listener prompts while preserving business-screenshot handoff guardrails', () => {
    const listenerPrompt = buildTriageSystemPrompt({
      botName: 'TriageBot',
      hasActiveWorker: false,
      trigger: 'listener',
      listenerName: '项目讨论',
      listenerPrompt: '仅在需要核查代码或故障时介入',
    })
    expect(listenerPrompt).toContain('收紧旁听误触发')
    expect(listenerPrompt).toContain('报错截图、监控图表')
    expect(listenerPrompt).not.toContain('委派事项跟进')

    const mentionPrompt = buildTriageSystemPrompt({
      botName: 'TriageBot',
      hasActiveWorker: false,
      trigger: 'mention',
    })
    expect(mentionPrompt).toContain('纯表情包/梗图/生活趣图')
    expect(mentionPrompt).toContain('业务图表/报错截图')
    expect(mentionPrompt).toContain('严禁因为缺少前文上下文或看不到 `<recent_context>` 中未附带的图片')
  })

  it('selects recent context images with 2-minute window, same-sender priority, mention tail fallback, and prompt annotations', () => {
    const now = 1_700_000_200_000
    expect(sanitizeHistoryImageKeys([' img_1 ', '', 'img_1', 'img_2', 'img_3', 'img_4', 'img_5', 'img_6'])).toEqual([
      'img_1',
      'img_2',
      'img_3',
      'img_4',
      'img_5',
    ])
    expect(sanitizeHistoryImageKeys([])).toBeUndefined()

    const recentMessages = [
      {
        role: 'user' as const,
        senderOpenId: 'ou_alex',
        senderName: 'Alex',
        text: '[image]',
        timestampMs: now - 150_000, // > 2 minutes old -> expired
        messageId: 'om_old',
        imageKeys: ['img_expired'],
      },
      {
        role: 'user' as const,
        senderOpenId: 'ou_alex',
        senderName: 'Alex',
        text: '先发一张旧截图',
        timestampMs: now - 40_000,
        messageId: 'om_a1',
        imageKeys: ['img_a1'],
      },
      {
        role: 'user' as const,
        senderOpenId: 'ou_sam',
        senderName: 'Sam',
        text: '[image]',
        timestampMs: now - 20_000,
        messageId: 'om_s1',
        imageKeys: ['img_s1'],
      },
      {
        role: 'user' as const,
        senderOpenId: 'ou_alex',
        senderName: 'Alex',
        text: '[image]',
        timestampMs: now - 7_000,
        messageId: 'om_a2',
        imageKeys: ['img_a2_1', 'img_a2_2'],
      },
    ]

    // 1. Same sender within 2m: picks newest up to 2 images in chronological order
    const sameSenderPicked = selectRecentContextImages({
      recentMessages,
      nowMs: now,
      trigger: 'listener',
      currentSenderOpenId: 'ou_alex',
      currentSenderName: 'Alex',
      currentHasImages: false,
      hasExplicitQuote: false,
    })
    expect(sameSenderPicked.map((i) => `${i.messageId}:${i.imageKey}`)).toEqual([
      'om_a2:img_a2_1',
      'om_a2:img_a2_2',
    ])

    // 2. Excluding newest message falls back to earlier in-window same-sender image (not expired one)
    const afterExclude = selectRecentContextImages({
      recentMessages,
      nowMs: now,
      trigger: 'listener',
      currentSenderOpenId: 'ou_alex',
      currentHasImages: false,
      hasExplicitQuote: false,
      excludeMessageIds: new Set(['om_a2']),
    })
    expect(afterExclude.map((i) => `${i.messageId}:${i.imageKey}`)).toEqual(['om_a1:img_a1'])

    // 3. Explicit quote or current message already having images skips context image carry-over
    expect(
      selectRecentContextImages({
        recentMessages,
        nowMs: now,
        trigger: 'listener',
        currentSenderOpenId: 'ou_alex',
        currentHasImages: true,
        hasExplicitQuote: false,
      }),
    ).toEqual([])
    expect(
      selectRecentContextImages({
        recentMessages,
        nowMs: now,
        trigger: 'listener',
        currentSenderOpenId: 'ou_alex',
        currentHasImages: false,
        hasExplicitQuote: true,
      }),
    ).toEqual([])

    // 4. Different sender on passive listener does NOT carry over someone else's image
    expect(
      selectRecentContextImages({
        recentMessages,
        nowMs: now,
        trigger: 'listener',
        currentSenderOpenId: 'ou_lee',
        currentSenderName: 'Lee',
        currentHasImages: false,
        hasExplicitQuote: false,
      }),
    ).toEqual([])

    // 5. Different sender on explicit @mention carries over 1 image from trailing 2 messages
    const crossSenderMention = selectRecentContextImages({
      recentMessages,
      nowMs: now,
      trigger: 'mention',
      currentSenderOpenId: 'ou_lee',
      currentSenderName: 'Lee',
      currentHasImages: false,
      hasExplicitQuote: false,
    })
    expect(crossSenderMention.map((i) => `${i.messageId}:${i.imageKey}`)).toEqual(['om_a2:img_a2_1'])

    // 6. Triage user message annotates attached vs unattached images inside <recent_context>
    const triageUser = buildTriageUserMessage({
      botName: 'TriageBot',
      trigger: 'listener',
      senderName: 'Alex',
      senderType: 'user',
      userText: '这个指标是什么意思？',
      hasActiveWorker: false,
      recentMessages,
      attachedImageCount: 1,
      attachedRecentContextImageCounts: new Map([['om_a2', 1]]),
    })
    expect(triageUser).toContain('images=1')
    expect(triageUser).toContain('- [Alex] [image]（已附带 1/2 张图片）')
    expect(triageUser).toContain('- [Sam] [image]（图片未附带）')
    expect(triageUser).toContain('- [Alex] 先发一张旧截图（图片未附带）')

    // 7. Main runtime reminder renders <recent_context_images> and round-trips message IDs for dedup
    const summaries = buildAttachedRecentContextImageSummaries(
      sameSenderPicked,
      new Map([['om_a2', 2]]),
    )
    const reminder = composeRecentContextImagesReminder(summaries)
    expect(reminder).toContain('<recent_context_images>')
    expect(reminder).toContain('以下 2 张图片来自本群紧邻前文消息')
    expect(reminder).toContain('message_id="om_a2"')
    expect(reminder).toContain('已附带 2 张图片')
    expect([...extractRecentContextImageMessageIdsFromText(reminder!)]).toEqual(['om_a2'])
  })
})
