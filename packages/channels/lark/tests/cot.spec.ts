import { describe, expect, it } from 'vitest'
import {
  COT_MAX_TEXT_CHARS,
  COT_TEXT_CHUNK_CHARS,
  LarkBotConfigSchema,
  LarkGroupConfigSchema,
  buildCotFinishEvents,
  buildCotPrologueEvents,
  buildCotReasoningMessageEvents,
  buildCotToolCallEvents,
  buildCotToolResultEvents,
  buildGroupKey,
  decideLarkRouting,
  extractCotToolSubject,
  formatCotToolTitle,
  isCotAlreadyTerminalResponse,
  parseSlashCommand,
  resolveCotPlacement,
  resolveCotResultLanguage,
  resolveCotToolMeta,
  resolveEffectiveCotConfig,
  splitCotTextChunks,
  type InboundLarkMessage,
} from '../src/index.js'

function createBot(overrides: Record<string, unknown> = {}) {
  return LarkBotConfigSchema.parse({
    id: 'cot-bot',
    name: 'CoT-Bot',
    larkAppId: 'cli_cot_demo',
    larkAppSecret: 'sec_demo',
    agentPreset: 'codex',
    defaultWorkingDir: '~',
    groupAccessMode: 'all_joined',
    ...overrides,
  })
}

function createMessage(partial: Partial<InboundLarkMessage> = {}): InboundLarkMessage {
  return {
    botId: 'cot-bot',
    larkAppId: 'cli_cot_demo',
    botOpenId: 'ou_bot_demo',
    messageId: 'om_msg_1',
    chatId: 'oc_chat_1',
    chatType: 'group',
    msgType: 'text',
    senderOpenId: 'ou_user_1',
    senderType: 'user',
    text: '@_user_1 排查构建失败原因',
    rawContent: '{"text":"@_user_1 排查构建失败原因"}',
    mentions: [{ key: '@_user_1', openId: 'ou_bot_demo', name: 'CoT-Bot' }],
    imageKeys: [],
    createTimeMs: Date.now(),
    ...partial,
  }
}

describe('Feishu native CoT protocol helpers', () => {
  it('extracts concise subjects from valid JSON, truncated JSON, argv arrays, and apply_patch', () => {
    expect(extractCotToolSubject(JSON.stringify({ command: 'pnpm test --run' })).display).toBe(
      'pnpm test --run',
    )
    expect(
      extractCotToolSubject(JSON.stringify({ cmd: ['bash', '-lc', 'pnpm test --run'] })).display,
    ).toBe('pnpm test --run')
    expect(
      extractCotToolSubject(JSON.stringify({ cmd: ['git', 'status', '-sb'] })).display,
    ).toBe('git status -sb')
    expect(
      extractCotToolSubject(JSON.stringify({ path: 'packages/lark-core/src/cot.ts' })).display,
    ).toBe('packages/lark-core/src/cot.ts')
    expect(
      extractCotToolSubject('{"pattern":"resolveCotPlacement","path":"packages/').display,
    ).toBe('resolveCotPlacement')
    expect(
      extractCotToolSubject(
        '*** Begin Patch\n*** Update File: packages/lark-core/src/router.ts\n@@\n+ok',
      ).display,
    ).toBe('packages/lark-core/src/router.ts')
  })

  it('maps tool names to Feishu icons, readable labels, and whitelisted result languages', () => {
    expect(resolveCotToolMeta('bash')).toEqual({ icon: 'bash', label: '执行命令' })
    expect(resolveCotToolMeta('read_file')).toEqual({ icon: 'read', label: '读取文件' })
    expect(resolveCotToolMeta('apply_patch')).toEqual({ icon: 'write', label: '编辑文件' })
    expect(resolveCotToolMeta('grep_search')).toEqual({ icon: 'search', label: '检索信息' })
    expect(resolveCotToolMeta('subagent_task')).toEqual({ icon: 'task', label: '执行任务' })
    expect(resolveCotToolMeta('mcp__github__list_prs')).toEqual({
      icon: 'default',
      label: 'mcp__github__list_prs',
    })

    expect(formatCotToolTitle('bash', 'pnpm build')).toBe('执行命令 · pnpm build')
    expect(resolveCotResultLanguage('bash', undefined)).toBe('bash')
    expect(resolveCotResultLanguage('read_file', 'src/index.ts')).toBe('typescript')
    expect(resolveCotResultLanguage('read_file', 'config/settings.yaml')).toBe('yaml')
    expect(resolveCotResultLanguage('read_file', 'data/raw.unknownext')).toBeUndefined()
  })

  it('chunks long reasoning text and builds AG-UI prologue, tool, result, and finish events', () => {
    const oversized = 'A'.repeat(COT_MAX_TEXT_CHARS + 500)
    const chunks = splitCotTextChunks(oversized)
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks[0]!.length).toBe(COT_TEXT_CHUNK_CHARS)
    expect(chunks.join('').length).toBe(COT_MAX_TEXT_CHARS)

    const prologue = buildCotPrologueEvents('thread-1', 'run-1', 'r-1', 1000)
    expect(prologue.map((e) => e.event_type)).toEqual(['RUN_STARTED', 'REASONING_START'])

    const reasoning = buildCotReasoningMessageEvents('r-1', '先检查目录', 1001)
    expect(reasoning.map((e) => e.event_type)).toEqual([
      'REASONING_MESSAGE_START',
      'REASONING_MESSAGE_CONTENT',
      'REASONING_MESSAGE_END',
    ])

    const toolCall = buildCotToolCallEvents({
      toolCallId: 'call-1',
      toolName: 'bash',
      args: JSON.stringify({ command: 'pnpm test' }),
      parentMessageId: 'r-1',
      timestamp: 1002,
    })
    expect(toolCall.resultLanguage).toBe('bash')
    expect(toolCall.events.map((e) => e.event_type)).toEqual([
      'TOOL_CALL_START',
      'TOOL_CALL_ARGS',
      'TOOL_CALL_END',
    ])
    const startPayload = JSON.parse(toolCall.events[0]!.content) as Record<string, unknown>
    expect(startPayload.title).toBe('执行命令 · pnpm test')
    expect(startPayload.parentMessageId).toBe('r-1')

    // When includeResult=false, emit minimal completion marker instead of leaking output payload
    const suppressedResult = buildCotToolResultEvents({
      toolCallId: 'call-1',
      result: 'sensitive output',
      includeResult: false,
      isError: false,
    })
    expect(suppressedResult).toHaveLength(1)
    const suppressedOuter = JSON.parse(suppressedResult[0]!.content) as { content: string }
    expect(JSON.parse(suppressedOuter.content)).toEqual({ type: 'text', text: '已完成' })

    const codeResult = buildCotToolResultEvents({
      toolCallId: 'call-1',
      result: 'ok 42 tests',
      includeResult: true,
      isError: false,
      language: 'bash',
    })
    expect(codeResult).toHaveLength(1)
    expect(codeResult[0]!.event_type).toBe('TOOL_CALL_RESULT')
    const resultOuter = JSON.parse(codeResult[0]!.content) as { content: string }
    expect(JSON.parse(resultOuter.content)).toEqual({
      type: 'code',
      language: 'bash',
      code: 'ok 42 tests',
    })

    const finishDone = buildCotFinishEvents({
      threadId: 'thread-1',
      runId: 'run-1',
      lastReasoningId: 'r-1',
      status: 'done',
      timestamp: 1005,
    })
    expect(finishDone.map((e) => e.event_type)).toEqual(['REASONING_END', 'RUN_FINISHED'])
    expect(JSON.parse(finishDone[1]!.content)).toMatchObject({ status: 'done' })

    // Interrupted finish emits notice + REASONING_END + RUN_FINISHED(status: 'interrupted')
    // per Feishu native CoT stop protocol so the bubble renders as interrupted.
    const finishInterrupted = buildCotFinishEvents({
      threadId: 'thread-1',
      runId: 'run-1',
      lastReasoningId: 'r-1',
      status: 'interrupted',
      interruptedNotice: '任务已手动停止',
      timestamp: 1006,
    })
    expect(finishInterrupted.map((e) => e.event_type)).toEqual([
      'REASONING_MESSAGE_START',
      'REASONING_MESSAGE_CONTENT',
      'REASONING_MESSAGE_END',
      'REASONING_END',
      'RUN_FINISHED',
    ])
    expect(JSON.parse(finishInterrupted[4]!.content)).toMatchObject({
      threadId: 'thread-1',
      runId: 'run-1',
      status: 'interrupted',
    })

    // Genuine error finish appends notice + REASONING_END without RUN_FINISHED
    // (explicit complete endpoint closes as error / failed).
    const finishError = buildCotFinishEvents({
      threadId: 'thread-1',
      runId: 'run-1',
      lastReasoningId: 'r-1',
      status: 'error',
      interruptedNotice: '执行超时',
      timestamp: 1007,
    })
    expect(finishError.map((e) => e.event_type)).toEqual([
      'REASONING_MESSAGE_START',
      'REASONING_MESSAGE_CONTENT',
      'REASONING_MESSAGE_END',
      'REASONING_END',
    ])
  })

  it('resolves CoT bubble placement across P2P, group reply, new-topic, and existing threads', () => {
    expect(
      resolveCotPlacement({ chatType: 'p2p', replyMode: 'reply', messageId: 'om_p2p_1' }),
    ).toEqual({})

    expect(
      resolveCotPlacement({ chatType: 'group', replyMode: 'reply', messageId: 'om_grp_1' }),
    ).toEqual({ originMessageId: 'om_grp_1' })

    expect(
      resolveCotPlacement({ chatType: 'group', replyMode: 'new-topic', messageId: 'om_grp_1' }),
    ).toEqual({ originMessageId: 'om_grp_1', replyInThread: true })

    expect(
      resolveCotPlacement({
        chatType: 'group',
        replyMode: 'reply',
        messageId: 'om_reply_2',
        rootId: 'om_root_1',
        threadId: 'omt_topic_1',
      }),
    ).toEqual({ originMessageId: 'om_root_1', replyInThread: true })

    // Guard against non-om_ IDs (Feishu API rejects non-om_ origin_message_id)
    expect(
      resolveCotPlacement({ chatType: 'group', replyMode: 'new-topic', messageId: 'synthetic_1' }),
    ).toEqual({})
  })

  it('detects Feishu already-terminal CoT responses', () => {
    expect(isCotAlreadyTerminalResponse({ code: 230099, msg: 'COT already in terminal state' })).toBe(
      true,
    )
    expect(isCotAlreadyTerminalResponse({ code: 230001, msg: 'COT already in terminal state.' })).toBe(
      true,
    )
    expect(isCotAlreadyTerminalResponse({ code: 99991663, msg: 'invalid token' })).toBe(false)
  })
})

describe('CoT toggle resolution, routing propagation, and /cot slash command parsing', () => {
  it('resolves bot defaults and group overrides cleanly', () => {
    const defaultBot = createBot()
    expect(defaultBot.cotEnabled).toBe(false)
    expect(defaultBot.cotToolResultEnabled).toBe(true)
    expect(resolveEffectiveCotConfig(defaultBot)).toEqual({
      enabled: false,
      toolResultEnabled: true,
      source: 'bot',
    })

    const enabledBot = createBot({ cotEnabled: true, cotToolResultEnabled: false })
    expect(resolveEffectiveCotConfig(enabledBot)).toEqual({
      enabled: true,
      toolResultEnabled: false,
      source: 'bot',
    })

    const groupOverrideOff = LarkGroupConfigSchema.parse({
      key: buildGroupKey('cot-bot', 'oc_chat_1'),
      botId: 'cot-bot',
      chatId: 'oc_chat_1',
      cotEnabled: 'off',
      cotToolResultEnabled: 'on',
    })
    expect(resolveEffectiveCotConfig(enabledBot, groupOverrideOff)).toEqual({
      enabled: false,
      toolResultEnabled: true,
      source: 'group',
    })

    const groupOverrideOn = LarkGroupConfigSchema.parse({
      key: buildGroupKey('cot-bot', 'oc_chat_2'),
      botId: 'cot-bot',
      chatId: 'oc_chat_2',
      cotEnabled: 'on',
      cotToolResultEnabled: 'inherit',
    })
    expect(resolveEffectiveCotConfig(defaultBot, groupOverrideOn)).toEqual({
      enabled: true,
      toolResultEnabled: true,
      source: 'group',
    })
  })

  it('propagates CoT flags to interactive decisions and suppresses CoT on silent listener turns', () => {
    const bot = createBot({ cotEnabled: true, cotToolResultEnabled: true })
    const group = LarkGroupConfigSchema.parse({
      key: buildGroupKey('cot-bot', 'oc_chat_1'),
      botId: 'cot-bot',
      chatId: 'oc_chat_1',
      enabled: true,
      cotEnabled: 'inherit',
      cotToolResultEnabled: 'off',
      listener: {
        enabled: true,
        name: '巡检监听',
        prompt: '监控告警',
        allowSilentEmptyReply: true,
      },
    })

    const runtime = {
      groupConfig: group,
      hasActiveSessionForRoute: () => false,
    }

    // Mention turn inherits bot cotEnabled=true and group cotToolResultEnabled=off.
    const mentionDecision = decideLarkRouting(bot, createMessage(), runtime)
    expect(mentionDecision.action).toBe('agent')
    if (mentionDecision.action === 'agent') {
      expect(mentionDecision.cotEnabled).toBe(true)
      expect(mentionDecision.cotToolResultEnabled).toBe(false)
    }

    // Group-level CoT override=on enables CoT even if bot default CoT is off.
    const botCotOff = createBot({ cotEnabled: false })
    const groupCotOn = LarkGroupConfigSchema.parse({
      key: buildGroupKey('cot-bot', 'oc_chat_on'),
      botId: 'cot-bot',
      chatId: 'oc_chat_on',
      enabled: true,
      cotEnabled: 'on',
    })
    const overrideOnDecision = decideLarkRouting(
      botCotOff,
      createMessage({ chatId: 'oc_chat_on' }),
      { groupConfig: groupCotOn, hasActiveSessionForRoute: () => false },
    )
    expect(overrideOnDecision.action).toBe('agent')
    if (overrideOnDecision.action === 'agent') {
      expect(overrideOnDecision.cotEnabled).toBe(true)
    }

    // Passive listener with allowSilentEmptyReply still inherits bot/group CoT so active
    // investigations display progress; turning CoT off at group/bot level still disables it.
    const listenerDecision = decideLarkRouting(
      bot,
      createMessage({ text: '系统告警：延迟飙升', mentions: [] }),
      runtime,
    )
    expect(listenerDecision.action).toBe('agent')
    if (listenerDecision.action === 'agent') {
      expect(listenerDecision.trigger).toBe('listener')
      expect(listenerDecision.allowSilentEmptyReply).toBe(true)
      expect(listenerDecision.cotEnabled).toBe(true)
    }

    const listenerGroupCotOff = LarkGroupConfigSchema.parse({
      ...group,
      cotEnabled: 'off',
    })
    const listenerCotOffDecision = decideLarkRouting(
      bot,
      createMessage({ text: '系统告警：延迟飙升', mentions: [] }),
      { ...runtime, groupConfig: listenerGroupCotOff },
    )
    expect(listenerCotOffDecision.action).toBe('agent')
    if (listenerCotOffDecision.action === 'agent') {
      expect(listenerCotOffDecision.trigger).toBe('listener')
      expect(listenerCotOffDecision.cotEnabled).toBe(false)
    }

    // Active-thread follow-up from a listener thread also preserves CoT for normal follow-ups
    // while still suppressing CoT when explicitly @mentioning another peer.
    const listenerActiveThreadRuntime = {
      groupConfig: group,
      hasActiveSessionForRoute: () => true,
      getRouteTrigger: () => 'listener' as const,
      hasRouteReplied: () => true,
    }
    const listenerFollowupDecision = decideLarkRouting(
      bot,
      createMessage({
        text: '帮忙继续看下这个发布依赖',
        rootId: 'om_root_listener',
        threadId: 'omt_thread_listener',
        mentions: [],
      }),
      listenerActiveThreadRuntime,
    )
    expect(listenerFollowupDecision.action).toBe('agent')
    if (listenerFollowupDecision.action === 'agent') {
      expect(listenerFollowupDecision.trigger).toBe('active-thread')
      expect(listenerFollowupDecision.allowSilentEmptyReply).toBe(true)
      expect(listenerFollowupDecision.cotEnabled).toBe(true)
    }

    const listenerFollowupPeerMention = decideLarkRouting(
      bot,
      createMessage({
        text: '@_user_2 这个你确认一下',
        rootId: 'om_root_listener',
        threadId: 'omt_thread_listener',
        mentions: [{ key: '@_user_2', openId: 'ou_peer_1', name: 'Alex' }],
      }),
      listenerActiveThreadRuntime,
    )
    expect(listenerFollowupPeerMention.action).toBe('agent')
    if (listenerFollowupPeerMention.action === 'agent') {
      expect(listenerFollowupPeerMention.trigger).toBe('active-thread')
      expect(listenerFollowupPeerMention.cotEnabled).toBe(false)
    }

    // Active-thread follow-up from a mention thread keeps CoT for normal follow-ups,
    // but suppresses CoT when the unmentioned message explicitly @mentions another peer.
    const activeThreadRuntime = {
      groupConfig: group,
      hasActiveSessionForRoute: () => true,
      getRouteTrigger: () => 'mention' as const,
      hasRouteReplied: () => true,
    }
    const normalActiveThreadDecision = decideLarkRouting(
      bot,
      createMessage({
        text: '继续帮我看下第二项方案',
        rootId: 'om_root_1',
        threadId: 'omt_thread_1',
        mentions: [],
      }),
      activeThreadRuntime,
    )
    expect(normalActiveThreadDecision.action).toBe('agent')
    if (normalActiveThreadDecision.action === 'agent') {
      expect(normalActiveThreadDecision.trigger).toBe('active-thread')
      expect(normalActiveThreadDecision.cotEnabled).toBe(true)
    }

    const peerMentionActiveThreadDecision = decideLarkRouting(
      bot,
      createMessage({
        text: '@_user_2 这有道理吗，你觉得怎么看',
        rootId: 'om_root_1',
        threadId: 'omt_thread_1',
        mentions: [{ key: '@_user_2', openId: 'ou_peer_1', name: 'Alex' }],
      }),
      activeThreadRuntime,
    )
    expect(peerMentionActiveThreadDecision.action).toBe('agent')
    if (peerMentionActiveThreadDecision.action === 'agent') {
      expect(peerMentionActiveThreadDecision.trigger).toBe('active-thread')
      expect(peerMentionActiveThreadDecision.cotEnabled).toBe(false)
    }

    const postAllMentionActiveThreadDecision = decideLarkRouting(
      bot,
      createMessage({
        msgType: 'post',
        text: '@所有人 同步一下进展',
        rawContent: JSON.stringify({
          content: [[{ tag: 'at', user_id: 'all' }, { tag: 'text', text: ' 同步一下进展' }]],
        }),
        rootId: 'om_root_1',
        threadId: 'omt_thread_1',
        mentions: [],
      }),
      activeThreadRuntime,
    )
    expect(postAllMentionActiveThreadDecision.action).toBe('agent')
    if (postAllMentionActiveThreadDecision.action === 'agent') {
      expect(postAllMentionActiveThreadDecision.trigger).toBe('active-thread')
      expect(postAllMentionActiveThreadDecision.cotEnabled).toBe(false)
    }
  })

  it('parses /cot and /stop slash commands (including invisible characters) and ignores peer-targeted commands', () => {
    expect(parseSlashCommand('/cot on')).toEqual({ name: 'cot', args: 'on' })
    expect(parseSlashCommand('/cot status')).toEqual({ name: 'cot', args: 'status' })
    expect(parseSlashCommand('/cot inherit')).toEqual({ name: 'cot', args: 'inherit' })
    expect(parseSlashCommand('/cot')).toEqual({ name: 'cot', args: '' })
    expect(parseSlashCommand('/stop')).toEqual({ name: 'stop', args: '' })
    expect(parseSlashCommand('\u200b /STOP \ufeff')).toEqual({ name: 'stop', args: '' })

    const bot = createBot({ cotEnabled: true })
    const group = LarkGroupConfigSchema.parse({
      key: buildGroupKey('cot-bot', 'oc_chat_1'),
      botId: 'cot-bot',
      chatId: 'oc_chat_1',
      enabled: true,
      listener: {
        enabled: true,
        name: '巡检监听',
        prompt: '监控告警',
        mentionFilter: 'all',
        allowSilentEmptyReply: true,
      },
    })
    const activeThreadRuntime = {
      groupConfig: group,
      hasActiveSessionForRoute: () => true,
      getRouteTrigger: () => 'mention' as const,
      hasRouteReplied: () => true,
    }

    // Group @bot /stop routes directly to command instead of agent
    const directStop = decideLarkRouting(
      bot,
      createMessage({
        text: '@_user_1 /stop',
        rawContent: '{"text":"@_user_1 /stop"}',
        rootId: 'om_root_1',
        threadId: 'omt_thread_1',
      }),
      activeThreadRuntime,
    )
    expect(directStop).toMatchObject({
      action: 'command',
      command: { name: 'stop', args: '' },
    })

    // P2P /stop routes directly to command
    const p2pStop = decideLarkRouting(
      bot,
      createMessage({
        chatType: 'p2p',
        text: '/stop',
        rawContent: '{"text":"/stop"}',
        mentions: [],
      }),
      { hasActiveSessionForRoute: () => true },
    )
    expect(p2pStop).toMatchObject({
      action: 'command',
      command: { name: 'stop', args: '' },
    })

    // Bare /stop inside an active thread routes to command
    const threadBareStop = decideLarkRouting(
      bot,
      createMessage({
        text: '/stop',
        rawContent: '{"text":"/stop"}',
        rootId: 'om_root_1',
        threadId: 'omt_thread_1',
        mentions: [],
      }),
      activeThreadRuntime,
    )
    expect(threadBareStop).toMatchObject({
      action: 'command',
      command: { name: 'stop', args: '' },
    })

    // @OtherBot /stop inside a multi-bot active thread is ignored by peer bots
    const peerStopInThread = decideLarkRouting(
      bot,
      createMessage({
        text: '@_user_2 /stop',
        rawContent: '{"text":"@_user_2 /stop"}',
        rootId: 'om_root_1',
        threadId: 'omt_thread_1',
        mentions: [{ key: '@_user_2', openId: 'ou_peer_bot', name: 'OtherBot' }],
      }),
      activeThreadRuntime,
    )
    expect(peerStopInThread).toEqual({ action: 'ignore', reason: 'no_matching_rule' })

    // @OtherBot /stop outside active thread also does not wake up passive listeners
    const peerStopTopLevel = decideLarkRouting(
      bot,
      createMessage({
        text: '@_user_2 /stop',
        rawContent: '{"text":"@_user_2 /stop"}',
        mentions: [{ key: '@_user_2', openId: 'ou_peer_bot', name: 'OtherBot' }],
      }),
      { groupConfig: group, hasActiveSessionForRoute: () => false },
    )
    expect(peerStopTopLevel).toEqual({ action: 'ignore', reason: 'no_matching_rule' })
  })
})
