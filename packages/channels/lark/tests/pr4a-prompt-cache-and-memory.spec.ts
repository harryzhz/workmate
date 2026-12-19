import { describe, expect, it } from 'vitest'
import {
  LarkBotConfigSchema,
  LarkGroupConfigSchema,
  MEMORY_LAYER1_MAX_CHARS,
  MEMORY_LAYER1_MAX_ENTRIES,
  buildTriageSystemPrompt,
  buildTriageUserMessage,
  composeCollabPeersFollowupNote,
  composeDreamDeepConsolidationPrompt,
  composeDreamExecutionPrompt,
  composeLarkContextReminder,
  composeMemoryReminder,
  composeReminderTriggerPrompt,
  decideLarkRouting,
  parseTriageVerdict,
  selectQueryMatchedMemories,
  type InboundLarkMessage,
  type LarkBotConfig,
  type LarkGroupConfig,
  type LarkMemoryEntry,
  type LarkReminderItem,
} from '../src/index.js'

const BASE_NOW_MS = Date.parse('2026-12-19T10:00:00+08:00')

function makeBot(overrides: Record<string, unknown> = {}): LarkBotConfig {
  return LarkBotConfigSchema.parse({
    id: 'bot-pr4a',
    name: 'DemoBot',
    larkAppId: 'cli_demo_pr4a',
    larkAppSecret: 'sec_demo_pr4a',
    enabled: true,
    agentPreset: 'codex',
    defaultWorkingDir: '/repos/demo-app',
    workspaceName: 'demo-app',
    role: {
      enabled: true,
      name: '研发助手',
      systemPrompt: '你是研发小队数字伙伴。',
    },
    ...overrides,
  })
}

function makeMemoryEntry(
  id: string,
  title: string,
  content: string,
  overrides: Partial<LarkMemoryEntry> = {},
): LarkMemoryEntry {
  return {
    id,
    botId: 'bot-pr4a',
    scope: 'bot',
    scopeId: '',
    type: 'project',
    title,
    content,
    tags: [],
    confidence: 'high',
    pinned: false,
    status: 'active',
    createdAtMs: BASE_NOW_MS,
    updatedAtMs: BASE_NOW_MS,
    lastVerifiedAtMs: BASE_NOW_MS,
    recallCount: 0,
    ...overrides,
  }
}

describe('PR-4A Module 1: Triage System Prompt cache stability & reminder slimming', () => {
  it('generates 100% byte-identical Triage system prompt across different @peer mentions and still blocks quick_reply hijacking', () => {
    const sharedOpts = {
      botName: 'TriageBot',
      chatName: '研发协作群',
      botRoleName: '架构助手',
      botRoleSummary: '你是架构与排障助手。',
      listenerPrompt: '仅当出现明确线上告警或提问时介入。',
      hasActiveWorker: false,
      trigger: 'listener' as const,
      tierRouting: {
        enabled: true,
        tiers: {
          lite: { prompt: '简单问答', targets: [{ agentPreset: 'codex', model: 'demo-lite' }] },
          standard: { prompt: '日常研发', targets: [{ agentPreset: 'codex', model: 'demo-std' }] },
          heavy: { prompt: '复杂架构', targets: [{ agentPreset: 'codex', model: 'demo-heavy' }] },
        },
      },
    }

    const sysAlex = buildTriageSystemPrompt({ ...sharedOpts, peerMentions: ['Alex'] })
    const sysBob = buildTriageSystemPrompt({ ...sharedOpts, peerMentions: ['Bob', 'PeerBot'] })
    const sysOther = buildTriageSystemPrompt({ ...sharedOpts, peerMentions: ['Charlie'] })

    expect(sysAlex).toBe(sysBob)
    expect(sysAlex).toBe(sysOther)
    expect(sysAlex).not.toContain('Alex')
    expect(sysAlex).not.toContain('Bob')
    expect(sysAlex).not.toContain('PeerBot')

    // Static blocks (`bot_role`, `listener_prompt`, `tier_routing_guide`) precede dynamic branch blocks (`trigger_guide`, `active_session_rule`)
    const idxRole = sysAlex.indexOf('## 智能体角色设定')
    const idxListener = sysAlex.indexOf('<listener_rule>')
    const idxTier = sysAlex.indexOf('## 新会话难度分档')
    const idxTrigger = sysAlex.indexOf('## 触发信号：')
    expect(idxRole).toBeGreaterThan(-1)
    expect(idxListener).toBeGreaterThan(idxRole)
    expect(idxTier).toBeGreaterThan(idxListener)
    expect(idxTrigger).toBeGreaterThan(idxTier)

    // User message carries dynamic peer_mentions cleanly, and parser still blocks quick_reply -> silent
    const userMsg = buildTriageUserMessage({
      botName: 'TriageBot',
      chatName: '研发协作群',
      trigger: 'active-thread',
      senderName: 'Sam',
      senderType: 'user',
      peerMentions: ['Bob'],
      userText: '@Bob 这个单子你跟进一下',
      hasActiveWorker: true,
      recentMessages: [],
    })
    expect(userMsg).toContain('peer_mentions="Bob"')

    const verdict = parseTriageVerdict({
      toolCalls: [
        {
          name: 'route_message',
          arguments: JSON.stringify({
            action: 'quick_reply',
            reason: '顺手回一句',
            reply_text: '我来看',
          }),
        },
      ],
      trigger: 'active-thread',
      peerMentions: ['Bob'],
      allowQuickReply: true,
    })
    expect(verdict.action).toBe('silent')
  })

  it('skips duplicate <no_reply/> boilerplate in <listener> when listener.prompt already declares silence convention', () => {
    const bot = makeBot()
    const baseMsg: InboundLarkMessage = {
      botId: bot.id,
      larkAppId: bot.larkAppId,
      botOpenId: 'ou_bot_demo',
      messageId: 'om_demo_01',
      chatId: 'oc_demo_chat',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_user_demo',
      senderType: 'user',
      text: '告警：接口超时',
      rawContent: '{"text":"告警：接口超时"}',
      mentions: [],
      imageKeys: [],
      createTimeMs: BASE_NOW_MS,
    }
    const groupWithSilence: LarkGroupConfig = LarkGroupConfigSchema.parse({
      key: `${bot.id}:oc_demo_chat`,
      botId: bot.id,
      chatId: 'oc_demo_chat',
      chatName: '测试群',
      enabled: true,
      mentionTrigger: true,
      listener: {
        enabled: true,
        name: '告警监听',
        scope: 'top_level',
        mentionFilter: 'all',
        senderTypes: ['user'],
        senderFilterMode: 'all_except_excluded',
        senderOpenIds: [],
        memberOverrides: {},
        msgTypes: ['text'],
        includeKeywords: [],
        excludeKeywords: [],
        allowSilentEmptyReply: true,
        debounceSeconds: 0,
        sessionMode: 'per_message',
        replyMode: 'reply',
        prompt: '仅针对真实故障排查，否则输出 <no_reply/> 静默跳过。',
      },
    })

    const decisionDedup = decideLarkRouting(bot, baseMsg, {
      groupConfig: groupWithSilence,
      hasActiveSessionForRoute: () => false,
    })
    expect(decisionDedup.action).toBe('agent')
    if (decisionDedup.action === 'agent') {
      const listenerBlock = decisionDedup.turnReminders.find((r) => r.startsWith('<listener'))
      expect(listenerBlock).toBeDefined()
      expect(listenerBlock).not.toContain('静默约定：')
    }

    const groupWithoutSilence: LarkGroupConfig = {
      ...groupWithSilence,
      listener: {
        ...groupWithSilence.listener,
        prompt: '仅针对真实故障排查。',
      },
    }
    const decisionAppend = decideLarkRouting(bot, baseMsg, {
      groupConfig: groupWithoutSilence,
      hasActiveSessionForRoute: () => false,
    })
    expect(decisionAppend.action).toBe('agent')
    if (decisionAppend.action === 'agent') {
      const listenerBlock = decisionAppend.turnReminders.find((r) => r.startsWith('<listener'))
      expect(listenerBlock).toContain('静默约定：')
    }
  })

  it('places static guidance before volatile timestamps in <reminder_trigger> & <dream_job>, and keeps followup reminders compact', () => {
    const reminder: LarkReminderItem = {
      id: 'rem-demo-1',
      title: '复核发版清单',
      status: 'scheduled',
      scheduledAt: '2026-12-19 11:00',
      scheduledAtMs: BASE_NOW_MS + 3_600_000,
      createdAtMs: BASE_NOW_MS,
      updatedAtMs: BASE_NOW_MS,
      prompt: '检查发布流水线状态',
      mentions: [{ openId: 'ou_demo_owner', name: 'Owner' }],
      ccMentions: [],
      origin: {
        botId: 'bot-pr4a',
        chatType: 'group',
        chatId: 'oc_demo',
        chatName: '研发群',
        deliveryMode: 'reply',
        workingDir: '/repos/demo-app',
      },
    } as unknown as LarkReminderItem

    const r1 = composeReminderTriggerPrompt({
      item: reminder,
      currentLocalTimeStr: '2026-12-19 11:00',
    })
    const r2 = composeReminderTriggerPrompt({
      item: reminder,
      currentLocalTimeStr: '2026-12-19 11:05',
    })
    expect(r1).toContain('<reminder_trigger reminder_id="rem-demo-1" title="复核发版清单">')
    expect(r1.indexOf('- 执行准则：')).toBeLessThan(r1.indexOf('- 当前时间：'))
    // Shared prefix up to `- 当前时间：` is byte-identical even as clock ticks
    const prefix1 = r1.slice(0, r1.indexOf('- 当前时间：'))
    const prefix2 = r2.slice(0, r2.indexOf('- 当前时间：'))
    expect(prefix1).toBe(prefix2)

    // Dreaming Stage 1 & Stage 2: static prefix before volatile date/sessions + clear update vs upsert vs multi-supersede guidance
    const bot = makeBot()
    const dream1 = composeDreamExecutionPrompt({
      botName: 'DemoBot',
      botId: 'bot-pr4a',
      currentDateIso: '2026-12-19',
      transcriptDigestPath: '/tmp/dreaming/bot-pr4a/recent-transcripts.md',
      memoryMarkdownPath: '/tmp/memory/bot-pr4a/MEMORY.md',
      sessionCount: 5,
      activeMemoryCount: 20,
      workingDir: '/repos/demo-app',
      activeWorkingDirs: ['/repos/demo-app'],
      config: bot.experimental.dreaming,
      batchIndex: 1,
      totalBatches: 1,
      stagedMode: false,
    })
    const dream2 = composeDreamExecutionPrompt({
      botName: 'DemoBot',
      botId: 'bot-pr4a',
      currentDateIso: '2026-12-20',
      transcriptDigestPath: '/tmp/dreaming/bot-pr4a/recent-transcripts.md',
      memoryMarkdownPath: '/tmp/memory/bot-pr4a/MEMORY.md',
      sessionCount: 12,
      activeMemoryCount: 25,
      workingDir: '/repos/demo-app',
      activeWorkingDirs: ['/repos/demo-app'],
      config: bot.experimental.dreaming,
      batchIndex: 1,
      totalBatches: 1,
      stagedMode: false,
    })
    expect(dream1).toContain('<dream_job agent="DemoBot" bot_id="bot-pr4a" stage="ingest">')
    expect(dream1.slice(0, 120)).toBe(dream2.slice(0, 120))
    expect(dream1).toContain('workmate memory update <id>')
    expect(dream1).toContain('workmate memory supersede <oldId1> [<oldId2> ...]')

    const deepPrompt = composeDreamDeepConsolidationPrompt({
      botName: 'DemoBot',
      botId: 'bot-pr4a',
      currentDateIso: '2026-12-19',
      memoryAuditPath: '/tmp/dreaming/bot-pr4a/memory-audit.md',
      memoryMarkdownPath: '/tmp/memory/bot-pr4a/MEMORY.md',
      activeMemoryCount: 30,
      workingDir: '/repos/demo-app',
      activeWorkingDirs: ['/repos/demo-app'],
      config: bot.experimental.dreaming,
    })
    expect(deepPrompt).toContain(
      '<dream_job agent="DemoBot" bot_id="bot-pr4a" stage="deep_consolidate">',
    )
    expect(deepPrompt).toContain(`Layer 1 前 ${MEMORY_LAYER1_MAX_ENTRIES}`)
    expect(deepPrompt).toContain('严禁')
    expect(deepPrompt).toContain('--into <targetId>')

    // Compact continuation followup notes
    const followup = composeCollabPeersFollowupNote({
      peers: [
        { botId: 'peer-1', name: 'Verifier', mode: 'local', responsibility: '独立审查与测试' },
      ],
    })
    expect(followup).toBeDefined()
    expect(followup!.length).toBeLessThan(150)

    const activeThreadFollowup = composeLarkContextReminder({
      bot: makeBot(),
      botOpenId: 'ou_bot_demo',
      msg: {
        botId: 'bot-pr4a',
        larkAppId: 'cli_demo_pr4a',
        botOpenId: 'ou_bot_demo',
        messageId: 'om_demo_02',
        chatId: 'oc_demo',
        chatType: 'group',
        msgType: 'text',
        senderOpenId: 'ou_user_demo',
        senderType: 'user',
        text: '继续看一下',
        rawContent: '{"text":"继续看一下"}',
        mentions: [],
        imageKeys: [],
        createTimeMs: BASE_NOW_MS,
      },
      trigger: 'active-thread',
      includeFullGuide: false,
    })
    expect(activeThreadFollowup).toContain('活跃话题内免 @ 续聊')
    const constraintLine = activeThreadFollowup
      .split('\n')
      .find((l) => l.startsWith('回复约束：'))
    expect(constraintLine).toBeDefined()
    expect(constraintLine!.length).toBeLessThan(130)
  })
})

describe('PR-4A Module 2.1: Memory Layer 1 capacity (25/2000) & CJK single-bigram guard', () => {
  it('raises Layer 1 limits to 25 entries / 2000 chars and blocks single generic CJK bigram false expansion', () => {
    expect(MEMORY_LAYER1_MAX_ENTRIES).toBe(25)
    expect(MEMORY_LAYER1_MAX_CHARS).toBe(2000)

    const entries: LarkMemoryEntry[] = [
      makeMemoryEntry(
        'mem-generic001',
        '消息队列监控看板配置',
        '线上核心链路监控告警配置与阈值说明。',
        { tags: ['observability', '监控告警'] },
      ),
      makeMemoryEntry(
        'mem-ratelimit1',
        '飞书接口限流退避策略',
        '遇到限流错误码时执行指数退避并暂停重试。',
        { tags: ['限流', 'backoff'] },
      ),
    ]

    // Single generic 2-char CJK bigram ("消息") hitting only title -> MUST NOT expand
    expect(selectQueryMatchedMemories(entries, '消息怎么看')).toHaveLength(0)

    // Two distinct CJK bigrams ("消息" + "监控") -> expands cleanly
    const multiCjk = selectQueryMatchedMemories(entries, '消息队列的监控怎么配')
    expect(multiCjk.map((e) => e.id)).toEqual(['mem-generic001'])

    // Exact tag match ("限流" is an explicit tag on mem-ratelimit1) -> expands cleanly
    const tagHit = selectQueryMatchedMemories(entries, '查一下限流')
    expect(tagHit.map((e) => e.id)).toEqual(['mem-ratelimit1'])

    // >= 4-char ASCII identifier match ("backoff" tag/content or title) -> expands cleanly
    const asciiEntries = [
      makeMemoryEntry('mem-ascii0001', 'SQLite WAL checkpoint 策略', '低峰触发增量回收。'),
    ]
    expect(selectQueryMatchedMemories(asciiEntries, 'checkpoint 怎么配').map((e) => e.id)).toEqual([
      'mem-ascii0001',
    ])

    // Exact memory ID match -> expands cleanly
    expect(selectQueryMatchedMemories(entries, '帮我查 mem-generic001').map((e) => e.id)).toEqual([
      'mem-generic001',
    ])

    // Layer 1 expands up to 25 entries within 2000-char cap
    const manyShortEntries = Array.from({ length: 30 }, (_, i) =>
      makeMemoryEntry(`mem-slot${String(i).padStart(3, '0')}`, `条目 ${i + 1}`, `正文 ${i + 1}`),
    )
    const composed = composeMemoryReminder({
      botId: 'bot-pr4a',
      entries: manyShortEntries,
      totalActiveCount: manyShortEntries.length,
    })
    expect(composed).toBeDefined()
    expect(composed!.includedEntryIds.length).toBe(25)
    expect(composed!.reminder.length).toBeLessThanOrEqual(MEMORY_LAYER1_MAX_CHARS)
  })
})
