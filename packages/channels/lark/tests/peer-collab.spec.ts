import { describe, expect, it } from 'vitest'
import {
  LarkBotConfigSchema,
  LarkGroupConfigSchema,
  composeCollabPeersFollowupNote,
  composeCollabPeersReminder,
  composeLarkContextReminder,
  composeMultiMentionCoordinatorReminder,
  composePeerAskPrompt,
  countPriorPeerCollabHops,
  decideLarkRouting,
  findLastHumanSenderInHistory,
  formatFeishuHandoffMessageText,
  formatPeerArtifactLine,
  hasInjectedPromptMarkup,
  isBareCollabCancelMessage,
  isPurePoliteClosingText,
  matchesSingleAgentStopTarget,
  parseBareCollabCancelCommand,
  resolveMentionedStopCommand,
  resolveMultiMentionCoordinator,
  type InboundLarkMessage,
} from '../src/index.js'

function makeBot() {
  return LarkBotConfigSchema.parse({
    id: 'bot-a',
    name: 'Alpha',
    larkAppId: 'cli_a',
    larkAppSecret: 'sec_a',
    defaultWorkingDir: '/tmp/demo',
    groupAccessMode: 'all_joined',
  })
}

function makeGroup(collabEnabled: boolean) {
  return LarkGroupConfigSchema.parse({
    key: 'bot-a:oc_team',
    botId: 'bot-a',
    chatId: 'oc_team',
    chatName: '协作群',
    enabled: true,
    collab: {
      enabled: collabEnabled,
      maxHops: 4,
      peers: [
        { openId: 'ou_beta', name: 'Beta', roleSummary: '后端开发' },
      ],
    },
  })
}

function makeMsg(overrides: Partial<InboundLarkMessage> = {}): InboundLarkMessage {
  return {
    botId: 'bot-a',
    larkAppId: 'cli_a',
    botOpenId: 'ou_alpha',
    messageId: 'om_msg_1',
    chatId: 'oc_team',
    chatType: 'group',
    msgType: 'text',
    senderOpenId: 'ou_human_1',
    senderType: 'user',
    text: '/cancel',
    rawContent: '{"text":"/cancel"}',
    mentions: [],
    imageKeys: [],
    rootId: 'om_root_1',
    threadId: 'omt_1',
    createTimeMs: 1_700_000_000_000,
    ...overrides,
  }
}

describe('peer-collab protocol helpers', () => {
  it('identifies pure polite acknowledgements while preserving substantive messages', () => {
    expect(isPurePoliteClosingText('收到')).toBe(true)
    expect(isPurePoliteClosingText('好的，辛苦了！')).toBe(true)
    expect(isPurePoliteClosingText('<at user_id="ou_alpha">Alpha</at> 同意 👍')).toBe(true)
    expect(isPurePoliteClosingText('@_user_1 LGTM!')).toBe(true)
    expect(isPurePoliteClosingText('   ')).toBe(true)

    expect(isPurePoliteClosingText('收到，但这里有个并发竞态问题需要修改')).toBe(false)
    expect(isPurePoliteClosingText('好的，下一步谁负责？')).toBe(false)
    expect(isPurePoliteClosingText('PR #42 已提交')).toBe(false)
    expect(isPurePoliteClosingText('https://example.com/doc/1')).toBe(false)
    expect(isPurePoliteClosingText('收到', { hasImages: true })).toBe(false)
  })

  it('collapses consecutive same-bot messages into one speaker turn and resets on human messages', () => {
    const allowedForBeta = new Set(['ou_alpha', 'ou_gamma'])
    const allowedForGamma = new Set(['ou_alpha', 'ou_beta'])
    const history = [
      { messageId: 'om_h1', senderType: 'user' as const, senderOpenId: 'ou_human', msgType: 'text' },
      // Turn 1: Bot A emits CoT card + reply card + file attachment + text handoff
      { messageId: 'om_a1', senderType: 'bot' as const, senderOpenId: 'ou_alpha', msgType: 'interactive' },
      { messageId: 'om_a2', senderType: 'bot' as const, senderOpenId: 'ou_alpha', msgType: 'file' },
      { messageId: 'om_a3', senderType: 'bot' as const, senderOpenId: 'ou_alpha', msgType: 'text' },
      // Turn 2: Bot B replies + hands off to Gamma
      { messageId: 'om_b1', senderType: 'bot' as const, senderOpenId: 'ou_beta', msgType: 'interactive' },
      { messageId: 'om_b2', senderType: 'bot' as const, senderOpenId: 'ou_beta', msgType: 'text' },
    ]

    // First handoff from Alpha to Beta: only Alpha spoke -> 0 prior hops
    expect(
      countPriorPeerCollabHops(history.slice(0, 4), {
        currentMessageId: 'om_a3',
        currentSenderOpenId: 'ou_alpha',
        allowedPeerOpenIds: allowedForBeta,
        selfBotOpenId: 'ou_beta',
      }),
    ).toBe(0)

    // Second handoff from Beta to Gamma: Alpha then Beta -> 1 prior hop
    expect(
      countPriorPeerCollabHops(history, {
        currentMessageId: 'om_b2',
        currentSenderOpenId: 'ou_beta',
        allowedPeerOpenIds: allowedForGamma,
        selfBotOpenId: 'ou_gamma',
      }),
    ).toBe(1)

    // After a new human message, counter resets to 0
    const afterHuman = [
      ...history,
      { messageId: 'om_h2', senderType: 'user' as const, senderOpenId: 'ou_human', msgType: 'text' },
      { messageId: 'om_g1', senderType: 'bot' as const, senderOpenId: 'ou_gamma', msgType: 'text' },
    ]
    expect(
      countPriorPeerCollabHops(afterHuman, {
        currentMessageId: 'om_g1',
        currentSenderOpenId: 'ou_gamma',
        allowedPeerOpenIds: new Set(['ou_beta', 'ou_gamma']),
        selfBotOpenId: 'ou_alpha',
      }),
    ).toBe(0)
  })

  it('finds the most recent human sender from thread history', () => {
    const found = findLastHumanSenderInHistory([
      { senderType: 'user', senderOpenId: 'ou_u1', senderName: 'Alice' },
      { senderType: 'bot', senderOpenId: 'ou_b1', senderName: 'Alpha' },
      { senderType: 'user', senderOpenId: 'ou_u2', senderName: 'Bob' },
      { senderType: 'bot', senderOpenId: 'ou_b2', senderName: 'Beta' },
    ])
    expect(found).toEqual({ openId: 'ou_u2', name: 'Bob' })

    expect(
      findLastHumanSenderInHistory([
        { senderType: 'bot', senderOpenId: 'ou_b1', senderName: 'Alpha' },
      ]),
    ).toBeUndefined()
  })

  it('formats native Feishu text handoff message with <at user_id> and artifact links', () => {
    const text = formatFeishuHandoffMessageText({
      targetOpenId: 'ou_beta',
      targetName: 'Beta',
      summary: '方案评审已定稿，请实现 API 与单测',
      artifacts: [
        { kind: 'doc', value: 'https://example.feishu.cn/docx/abc' },
        { kind: 'pr', value: 'https://github.com/org/repo/pull/99', label: '实现 PR' },
        { kind: 'branch', value: 'feat/demo' },
      ],
    })
    expect(text).toBe(
      [
        '<at user_id="ou_beta">Beta</at> 方案评审已定稿，请实现 API 与单测',
        '• 文档：https://example.feishu.cn/docx/abc',
        '• 实现 PR：https://github.com/org/repo/pull/99',
        '• 分支：feat/demo',
      ].join('\n'),
    )
  })

  it('routes human bare /cancel inside collab-enabled group threads with silentIfIdle', () => {
    const bot = makeBot()
    const collabGroup = makeGroup(true)
    const plainGroup = makeGroup(false)

    expect(isBareCollabCancelMessage(makeMsg())).toBe(true)
    expect(isBareCollabCancelMessage(makeMsg({ rootId: undefined, threadId: undefined }))).toBe(false)
    expect(isBareCollabCancelMessage(makeMsg({ senderType: 'bot' }))).toBe(false)
    expect(
      isBareCollabCancelMessage(
        makeMsg({ mentions: [{ key: '@_user_1', openId: 'ou_alpha', name: 'Alpha' }] }),
      ),
    ).toBe(false)

    const runtimeBase = { hasActiveSessionForRoute: () => false }
    const allowed = decideLarkRouting(bot, makeMsg(), { ...runtimeBase, groupConfig: collabGroup })
    expect(allowed.action).toBe('command')
    if (allowed.action === 'command') {
      expect(allowed.command.name).toBe('cancel')
      expect(allowed.silentIfIdle).toBe(true)
    }

    const ignoredPlain = decideLarkRouting(bot, makeMsg(), { ...runtimeBase, groupConfig: plainGroup })
    expect(ignoredPlain.action).toBe('ignore')

    const ignoredTopLevel = decideLarkRouting(
      bot,
      makeMsg({ rootId: undefined, threadId: undefined }),
      { ...runtimeBase, groupConfig: collabGroup },
    )
    expect(ignoredTopLevel.action).toBe('ignore')
  })

  it('elects multi-@ coordinator by configured coordinatorOpenId first, then mention order', () => {
    const collab = LarkGroupConfigSchema.parse({
      key: 'bot-a:oc_team',
      botId: 'bot-a',
      chatId: 'oc_team',
      enabled: true,
      collab: {
        enabled: true,
        coordinatorOpenId: 'ou_beta',
        peers: [
          { openId: 'ou_beta', name: 'Beta' },
          { openId: 'ou_gamma', name: 'Gamma' },
        ],
      },
    }).collab!

    // Single mention -> not a multi-mention
    expect(
      resolveMultiMentionCoordinator({
        msg: makeMsg({
          mentions: [{ key: '@_user_1', openId: 'ou_alpha', name: 'Alpha' }],
        }),
        collab,
        selfBotOpenId: 'ou_alpha',
        selfBotName: 'Alpha',
      }),
    ).toBeUndefined()

    // Alpha mentioned first, Beta is configured coordinator -> Beta wins
    const coordBeta = resolveMultiMentionCoordinator({
      msg: makeMsg({
        mentions: [
          { key: '@_user_1', openId: 'ou_alpha', name: 'Alpha' },
          { key: '@_user_2', openId: 'ou_beta', name: 'Beta' },
        ],
      }),
      collab,
      selfBotOpenId: 'ou_alpha',
      selfBotName: 'Alpha',
    })
    expect(coordBeta?.coordinatorOpenId).toBe('ou_beta')
    expect(coordBeta?.isSelfCoordinator).toBe(false)

    // Beta NOT mentioned, Alpha & Gamma mentioned -> first mentioned (Alpha) wins
    const coordAlpha = resolveMultiMentionCoordinator({
      msg: makeMsg({
        mentions: [
          { key: '@_user_1', openId: 'ou_alpha', name: 'Alpha' },
          { key: '@_user_2', openId: 'ou_gamma', name: 'Gamma' },
        ],
      }),
      collab,
      selfBotOpenId: 'ou_alpha',
      selfBotName: 'Alpha',
    })
    expect(coordAlpha?.coordinatorOpenId).toBe('ou_alpha')
    expect(coordAlpha?.isSelfCoordinator).toBe(true)

    expect(
      composeMultiMentionCoordinatorReminder([{ openId: 'ou_gamma', name: 'Gamma' }]),
    ).toContain('<peer_collab_coordinator>')
    expect(
      composePeerAskPrompt({
        fromBotName: 'Alpha',
        question: '核查缓存一致策略',
        artifacts: [{ kind: 'branch', value: 'feat/cache' }],
      }),
    ).toContain('<peer_ask')
  })

  it('supports targeted single-agent stop via bare /stop <target>, /stop @Bot, and @Lead /stop @Worker without double replies', () => {
    const botAlpha = makeBot()
    const botBeta = LarkBotConfigSchema.parse({
      id: 'bot-b',
      name: 'Beta',
      larkAppId: 'cli_b',
      larkAppSecret: 'sec_b',
      defaultWorkingDir: '/tmp/demo',
      groupAccessMode: 'all_joined',
    })
    const collabGroup = makeGroup(true)
    const runtimeBase = { hasActiveSessionForRoute: () => false }

    // 1. Bare /stop and /cancel parse cleanly
    expect(parseBareCollabCancelCommand(makeMsg({ text: '/stop' }))).toEqual({ mode: 'all' })
    expect(parseBareCollabCancelCommand(makeMsg({ text: '/stop Beta' }))).toEqual({
      mode: 'target',
      target: 'Beta',
    })
    expect(
      matchesSingleAgentStopTarget('beta', { botId: 'bot-b', botName: 'Beta', botOpenId: 'ou_beta' }),
    ).toBe(true)
    expect(
      matchesSingleAgentStopTarget('Alpha', { botId: 'bot-b', botName: 'Beta', botOpenId: 'ou_beta' }),
    ).toBe(false)

    // 2. Bare `/stop Alpha` stops only Alpha (non-cascade) and ignores Beta
    const alphaSelf = decideLarkRouting(botAlpha, makeMsg({ text: '/stop Alpha' }), {
      ...runtimeBase,
      groupConfig: collabGroup,
    })
    expect(alphaSelf.action).toBe('command')
    if (alphaSelf.action === 'command') {
      expect(alphaSelf.command).toEqual({ name: 'stop', args: '' })
      expect(alphaSelf.silentIfIdle).toBeUndefined()
    }
    const betaIgnored = decideLarkRouting(
      botBeta,
      makeMsg({ botId: 'bot-b', larkAppId: 'cli_b', botOpenId: 'ou_beta', text: '/stop Alpha' }),
      { ...runtimeBase, groupConfig: { ...collabGroup, botId: 'bot-b', key: 'bot-b:oc_team' } },
    )
    expect(betaIgnored).toEqual({ action: 'ignore', reason: 'bare_stop_other_target' })

    // 3. `@Alpha /stop @Beta`: Alpha delegates target `ou_beta`, Beta ignores duplicate delivery
    const multiStopMentions = [
      { key: '@_user_1', openId: 'ou_alpha', name: 'Alpha' },
      { key: '@_user_2', openId: 'ou_beta', name: 'Beta' },
    ]
    const alphaDelegate = decideLarkRouting(
      botAlpha,
      makeMsg({ text: '@_user_1 /stop @_user_2', mentions: multiStopMentions }),
      { ...runtimeBase, groupConfig: collabGroup },
    )
    expect(alphaDelegate.action).toBe('command')
    if (alphaDelegate.action === 'command') {
      expect(alphaDelegate.command).toEqual({ name: 'stop', args: 'ou_beta' })
    }
    const betaDedup = decideLarkRouting(
      botBeta,
      makeMsg({
        botId: 'bot-b',
        larkAppId: 'cli_b',
        botOpenId: 'ou_beta',
        text: '@_user_1 /stop @_user_2',
        mentions: multiStopMentions,
      }),
      { ...runtimeBase, groupConfig: { ...collabGroup, botId: 'bot-b', key: 'bot-b:oc_team' } },
    )
    expect(betaDedup).toEqual({ action: 'ignore', reason: 'peer_targeted_stop_delegated' })

    // 4. `/stop @Beta` (single mention) stops Beta directly without touching Alpha
    expect(
      resolveMentionedStopCommand({
        msg: makeMsg({
          botOpenId: 'ou_beta',
          text: '/stop @_user_1',
          mentions: [{ key: '@_user_1', openId: 'ou_beta', name: 'Beta' }],
        }),
        commandArgs: '',
        selfBotOpenId: 'ou_beta',
      }),
    ).toEqual({ role: 'self' })
  })

  it('composes first-turn <collab_peers> roster, follow-up anchor, and redacts context_file from Feishu handoff text', () => {
    const roster = {
      selfRole: 'coordinator' as const,
      maxHops: 8,
      peers: [
        {
          name: 'Builder',
          openId: 'ou_beta',
          localBotId: 'bot-b',
          roleSummary: '负责编码实现、单测自测、分支与MR交付及缺陷修复',
          mode: 'local' as const,
          allowHandoff: true,
          allowAsk: true,
        },
        {
          name: 'RemoteQA',
          openId: 'ou_gamma',
          roleSummary: '负责跨机回归测试与发布验收',
          mode: 'feishu' as const,
          allowHandoff: true,
          allowAsk: true,
        },
      ],
    }

    const firstTurn = composeCollabPeersReminder(roster)
    expect(firstTurn).toContain('<collab_peers role="coordinator" max_hops="8">')
    expect(firstTurn).toContain('你是本群统筹主控；单话题最多自动接力 8 轮')
    expect(firstTurn).toContain('- Builder（同机在线，支持 handoff / ask）：负责编码实现')
    expect(firstTurn).toContain('- RemoteQA（跨机飞书，支持 handoff）：负责跨机回归测试')
    expect(firstTurn).toContain('--context-file <路径>')
    expect(firstTurn).toContain('workmate peer ask')
    expect(firstTurn).toContain('单点口径确认/轻量只读查核')
    expect(firstTurn).toContain('120s')
    expect(firstTurn).toContain('多步线上复核/独立验收')
    expect(firstTurn).toContain('workmate peer handoff')

    // Member role cites coordinator and omits handoff instruction on finalRound
    const memberFinal = composeCollabPeersReminder({
      selfRole: 'member',
      coordinatorName: 'Leader',
      maxHops: 4,
      finalRound: true,
      peers: [
        {
          name: 'Leader',
          openId: 'ou_alpha',
          mode: 'local',
          allowHandoff: true,
          allowAsk: true,
          isCoordinator: true,
          roleSummary: '统筹规划',
        },
      ],
    })
    expect(memberFinal).toContain('<collab_peers role="member" max_hops="4" coordinator="Leader">')
    expect(memberFinal).toContain('主控：Leader')
    expect(memberFinal).not.toContain('协作指引：')

    // Empty peers returns empty string
    expect(composeCollabPeersReminder({ selfRole: 'member', maxHops: 4, peers: [] })).toBe('')

    // Follow-up note is single-line, compact, and renders inside <lark_context>
    const followup = composeCollabPeersFollowupNote(roster)
    expect(followup).toContain('协作伙伴：Builder（')
    expect(followup).toContain('RemoteQA（负责跨机回归测试与发布验收）')
    expect(followup).toContain('workmate peer handoff / ask')
    expect(followup).toContain('多步复核')
    expect(followup.includes('\n')).toBe(false)

    const ctxBlock = composeLarkContextReminder({
      bot: makeBot(),
      botOpenId: 'ou_alpha',
      msg: makeMsg({ text: '按方案 B 执行' }),
      trigger: 'active-thread',
      includeFullGuide: false,
      collabFollowupNote: followup,
    })
    expect(ctxBlock).toContain(followup)

    // Title guard recognizes new collaboration XML tags
    expect(hasInjectedPromptMarkup('<collab_peers role="coordinator">')).toBe(true)
    expect(hasInjectedPromptMarkup('<peer_collab_coordinator>')).toBe(true)
    expect(hasInjectedPromptMarkup('<peer_ask from="Alpha">')).toBe(true)

    // context_file formats locally but is stripped from public Feishu handoff messages
    expect(
      formatPeerArtifactLine({
        kind: 'context_file',
        label: '排查快照',
        value: '/tmp/demo/report.md',
      }),
    ).toBe('• 排查快照：/tmp/demo/report.md')
    expect(
      formatPeerArtifactLine({
        kind: 'context_file',
        value: '/tmp/demo/report.md',
      }),
    ).toBe('• 本地上下文：/tmp/demo/report.md')

    const feishuText = formatFeishuHandoffMessageText({
      targetOpenId: 'ou_gamma',
      targetName: 'RemoteQA',
      summary: '请复核',
      artifacts: [
        { kind: 'context_file', value: '/tmp/demo/secret-host-path.md' },
        { kind: 'doc', value: 'https://example.com/doc/1' },
      ],
    })
    expect(feishuText).not.toContain('/tmp/demo/secret-host-path.md')
    expect(feishuText).toContain('• 文档：https://example.com/doc/1')
  })
})
