import { describe, expect, it } from 'vitest'
import {
  LarkBotConfigSchema,
  LarkGroupConfigSchema,
  composeTurnPrompt,
  decideLarkRouting,
  extractPureUserIntent,
  formatCotToolTitle,
  parseSlashCommand,
  resolveCotToolMeta,
  shouldRunTriage,
  type InboundLarkMessage,
  type LarkBotConfig,
  type RoutingDecision,
} from '../src/index.js'

function createBot(overrides: Partial<LarkBotConfig> = {}): LarkBotConfig {
  return LarkBotConfigSchema.parse({
    id: 'bot_demo',
    name: 'DemoBot',
    larkAppId: 'cli_demo_app',
    larkAppSecret: 'sec_demo',
    defaultWorkingDir: '/workspace/demo',
    agentPreset: 'agy',
    ...overrides,
  })
}

function createMsg(overrides: Partial<InboundLarkMessage> = {}): InboundLarkMessage {
  return {
    botId: 'bot_demo',
    larkAppId: 'cli_demo_app',
    botOpenId: 'ou_bot',
    messageId: 'om_msg_1',
    chatId: 'oc_group_1',
    chatType: 'group',
    msgType: 'text',
    senderOpenId: 'ou_user_1',
    senderType: 'user',
    text: '',
    rawContent: '{}',
    mentions: [],
    imageKeys: [],
    createTimeMs: 1_700_000_000_000,
    ...overrides,
  }
}

describe('Feishu /swarm routing, triage bypass, leading-slash prompt, and CoT mapping', () => {
  it('parses /swarm commands and routes control vs one-shot task across P2P, @mention, and active-thread', () => {
    expect(parseSlashCommand('/swarm')).toEqual({ name: 'swarm', args: '' })
    expect(parseSlashCommand('/swarm status')).toEqual({ name: 'swarm', args: 'status' })
    expect(parseSlashCommand('/swarm on')).toEqual({ name: 'swarm', args: 'on' })
    expect(parseSlashCommand('/swarm 重构 auth 模块')).toEqual({
      name: 'swarm',
      args: '重构 auth 模块',
    })

    const bot = createBot()
    const group = LarkGroupConfigSchema.parse({
      key: 'bot_demo:oc_group_1',
      botId: 'bot_demo',
      chatId: 'oc_group_1',
      enabled: true,
    })
    const idleRuntime = {
      groupConfig: group,
      hasActiveSessionForRoute: () => false,
    }

    // 1. P2P control commands vs one-shot task
    expect(
      decideLarkRouting(bot, createMsg({ chatType: 'p2p', chatId: 'oc_p2p', text: '/swarm' }), idleRuntime),
    ).toMatchObject({ action: 'command', command: { name: 'swarm', args: '' } })
    expect(
      decideLarkRouting(bot, createMsg({ chatType: 'p2p', chatId: 'oc_p2p', text: '/swarm ON' }), idleRuntime),
    ).toMatchObject({ action: 'command', command: { name: 'swarm', args: 'ON' } })
    expect(
      decideLarkRouting(
        bot,
        createMsg({ chatType: 'p2p', chatId: 'oc_p2p', text: '/swarm 调研方案 A 和 B' }),
        idleRuntime,
      ),
    ).toMatchObject({
      action: 'agent',
      trigger: 'p2p',
      swarmMode: 'one-shot',
      userText: '调研方案 A 和 B',
      allowSilentEmptyReply: false,
    })

    // 2. Group @mention control vs task
    const mention = [{ key: '@_user_1', openId: 'ou_bot', name: 'DemoBot' }]
    expect(
      decideLarkRouting(
        bot,
        createMsg({ text: '@_user_1 /swarm status', mentions: mention }),
        idleRuntime,
      ),
    ).toMatchObject({ action: 'command', command: { name: 'swarm', args: 'status' } })
    expect(
      decideLarkRouting(
        bot,
        createMsg({ text: '@_user_1 /swarm 并行检查三个模块', mentions: mention }),
        idleRuntime,
      ),
    ).toMatchObject({
      action: 'agent',
      trigger: 'mention',
      swarmMode: 'one-shot',
      userText: '并行检查三个模块',
    })

    // 3. Thread parentId === rootId trap: bare `/swarm` inside a native thread queries status (`command`),
    //    whereas explicit mid-thread quote (`parentId !== rootId`) runs one-shot task.
    const threadRouteKey = 'cli_demo_app:oc_group_1:om_root_1'
    const activeThreadRuntime = {
      groupConfig: group,
      hasActiveSessionForRoute: (k: string) => k === threadRouteKey,
      getRouteTrigger: () => 'mention',
    }
    expect(
      decideLarkRouting(
        bot,
        createMsg({
          text: '/swarm',
          threadId: 'omt_1',
          rootId: 'om_root_1',
          parentId: 'om_root_1',
        }),
        activeThreadRuntime,
      ),
    ).toMatchObject({ action: 'command', command: { name: 'swarm', args: '' } })

    expect(
      decideLarkRouting(
        bot,
        createMsg({
          text: '/swarm',
          threadId: 'omt_1',
          rootId: 'om_root_1',
          parentId: 'om_mid_2',
        }),
        activeThreadRuntime,
      ),
    ).toMatchObject({
      action: 'agent',
      trigger: 'active-thread',
      swarmMode: 'one-shot',
      userText: '[引用任务]',
      allowSilentEmptyReply: false,
    })

    // 4. Main-stream quote reply + `@Bot /swarm` runs one-shot task
    expect(
      decideLarkRouting(
        bot,
        createMsg({
          text: '@_user_1 /swarm',
          mentions: mention,
          rootId: 'om_orig',
          parentId: 'om_orig',
        }),
        idleRuntime,
      ),
    ).toMatchObject({
      action: 'agent',
      trigger: 'mention',
      swarmMode: 'one-shot',
      userText: '[引用任务]',
    })

    // 5. With autoSteerRunningTurn enabled, ordinary turns get steerMode: 'auto' across P2P,
    //    group @mention, and active-thread, whereas explicit `/swarm <task>` NEVER gets auto-steered.
    const autoSteerBot = createBot({ autoSteerRunningTurn: true })
    const autoSteerGroup = LarkGroupConfigSchema.parse({
      key: 'bot_demo:oc_group_1',
      botId: 'bot_demo',
      chatId: 'oc_group_1',
      enabled: true,
      autoSteerRunningTurn: 'on',
    })
    const autoSteerIdleRuntime = {
      groupConfig: autoSteerGroup,
      hasActiveSessionForRoute: () => false,
    }
    const autoSteerActiveThreadRuntime = {
      groupConfig: autoSteerGroup,
      hasActiveSessionForRoute: (k: string) => k === threadRouteKey,
      getRouteTrigger: () => 'mention',
    }

    const p2pNormal = decideLarkRouting(
      autoSteerBot,
      createMsg({ chatType: 'p2p', chatId: 'oc_p2p', text: '普通追问' }),
      autoSteerIdleRuntime,
    )
    expect(p2pNormal).toMatchObject({ action: 'agent', steerMode: 'auto' })
    const p2pSwarm = decideLarkRouting(
      autoSteerBot,
      createMsg({ chatType: 'p2p', chatId: 'oc_p2p', text: '/swarm 并行排查问题' }),
      autoSteerIdleRuntime,
    )
    expect(p2pSwarm).toMatchObject({ action: 'agent', swarmMode: 'one-shot' })
    expect(p2pSwarm.action === 'agent' ? p2pSwarm.steerMode : undefined).toBeUndefined()

    const mentionNormal = decideLarkRouting(
      autoSteerBot,
      createMsg({ text: '@_user_1 补充一下日志', mentions: mention }),
      autoSteerIdleRuntime,
    )
    expect(mentionNormal).toMatchObject({ action: 'agent', steerMode: 'auto' })
    const mentionSwarm = decideLarkRouting(
      autoSteerBot,
      createMsg({ text: '@_user_1 /swarm 并行排查问题', mentions: mention }),
      autoSteerIdleRuntime,
    )
    expect(mentionSwarm).toMatchObject({ action: 'agent', swarmMode: 'one-shot' })
    expect(mentionSwarm.action === 'agent' ? mentionSwarm.steerMode : undefined).toBeUndefined()

    const threadNormal = decideLarkRouting(
      autoSteerBot,
      createMsg({ text: '再看下这里', threadId: 'omt_1', rootId: 'om_root_1', parentId: 'om_root_1' }),
      autoSteerActiveThreadRuntime,
    )
    expect(threadNormal).toMatchObject({ action: 'agent', steerMode: 'auto' })
    const threadSwarm = decideLarkRouting(
      autoSteerBot,
      createMsg({
        text: '/swarm 并行排查话题问题',
        threadId: 'omt_1',
        rootId: 'om_root_1',
        parentId: 'om_root_1',
      }),
      autoSteerActiveThreadRuntime,
    )
    expect(threadSwarm).toMatchObject({ action: 'agent', swarmMode: 'one-shot' })
    expect(threadSwarm.action === 'agent' ? threadSwarm.steerMode : undefined).toBeUndefined()
  })

  it('bypasses Smart Triage when swarmMode is one-shot', () => {
    const decision: Extract<RoutingDecision, { action: 'agent' }> = {
      action: 'agent',
      trigger: 'mention',
      routeKey: 'cli_demo:oc_1:om_1',
      workingDir: '/workspace/demo',
      workspaceName: 'demo',
      agentPreset: 'agy',
      sessionMode: 'thread',
      replyMode: 'new-topic',
      useCard: true,
      sendIntermediateMessages: false,
      allowSilentEmptyReply: false,
      autoCloseAfterCompletion: false,
      turnReminders: [],
      userText: '重构鉴权',
      promptText: '重构鉴权',
      swarmMode: 'one-shot',
    }

    expect(
      shouldRunTriage(decision, {
        enabled: true,
        provider: 'openai',
        model: 'gpt-4o-mini',
        scope: 'all_group',
        bypass: { senderTypes: [], msgTypes: [], keywords: [] },
        timeoutMs: 4000,
        maxTriageImages: 5,
        systemPrompt: '',
        recentMessageCount: 6,
        contextTtlMinutes: 30,
        includeLastReply: true,
        coalesceQueuedMessages: true,
        tierRouting: {
          enabled: true,
          presetKey: '',
          bypassTier: 'default',
          tiers: { lite: { prompt: '', targets: [] }, standard: { prompt: '', targets: [] }, heavy: { prompt: '', targets: [] } },
        },
      }),
    ).toBe(false)
  })

  it('composes index-0 leading /swarm prompt before <system_reminder> and strips /swarm in extractPureUserIntent', () => {
    const prompt = composeTurnPrompt(
      ['<lark_context bot_id="b1" />'],
      '分析三个服务的内存瓶颈',
      { leadingSlashCommand: '/swarm' },
    )
    expect(prompt.startsWith('/swarm 分析三个服务的内存瓶颈\n\n<system_reminder>')).toBe(true)
    expect(prompt).toContain('<lark_context bot_id="b1" />')
    expect(extractPureUserIntent(prompt)).toBe('分析三个服务的内存瓶颈')

    // Must not duplicate `/swarm /swarm`
    const noDup = composeTurnPrompt(['<lark_context bot_id="b1" />'], '/swarm 分析瓶颈', {
      leadingSlashCommand: '/swarm',
    })
    expect(noDup.startsWith('/swarm 分析瓶颈\n\n<system_reminder>')).toBe(true)
    expect(noDup.startsWith('/swarm /swarm')).toBe(false)
  })

  it('maps Swarm and Agent Team tools to task icon with concise Chinese labels and deduplicated titles', () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['swarm', '蜂群协作'],
      ['read_board', '读取蜂群看板'],
      ['post_message', '同步蜂群看板'],
      ['swarm_wait', '等待蜂群汇报'],
      ['send_message', '团队消息'],
      ['list_agents', '查看团队成员'],
      ['task_stop', '中止子任务'],
      ['interrupt_agent', '中止子任务'],
      ['wait_agent', '等待子智能体'],
      ['monitor', '监听后台进度'],
      ['subagent_activity', '子智能体动态'],
      ['team_task_create', '团队任务'],
      ['team_task_update', '团队任务'],
    ]
    for (const [toolName, expectedLabel] of cases) {
      expect(resolveCotToolMeta(toolName)).toEqual({ icon: 'task', label: expectedLabel })
    }

    expect(formatCotToolTitle('swarm', 'add worker ×3')).toBe('蜂群协作 · add worker ×3')
    expect(formatCotToolTitle('read_board', '')).toBe('读取蜂群看板')
    expect(formatCotToolTitle('read_board', '读取蜂群看板')).toBe('读取蜂群看板')
  })
})
