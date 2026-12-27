import { describe, expect, it } from 'vitest'
import {
  CollabTeamConfigSchema,
  CollabTeamGroupBindingSchema,
  GroupCollabConfigSchema,
  LarkBotConfigSchema,
  LarkGroupConfigSchema,
  composeMemoryReminder,
  composeRoleReminder,
  resolveEffectiveGroupConfig,
  resolveEffectiveRouterConfig,
  type LarkBotConfig,
} from '../src/index.js'

function makeBot(id: string, name: string, overrides: Partial<LarkBotConfig> = {}): LarkBotConfig {
  return LarkBotConfigSchema.parse({
    id,
    name,
    larkAppId: `app_${id}`,
    larkAppSecret: 'test-secret',
    defaultWorkingDir: `/tmp/${id}-default`,
    workspaceName: `${id}-ws`,
    agentPreset: 'standard',
    model: 'model-bot-default',
    groupReplyMode: 'reply',
    groupSessionMode: 'thread',
    role: {
      enabled: true,
      name: `${name}基础角色`,
      systemPrompt: `这是 ${name} 的全局基础人设`,
    },
    router: {
      enabled: true,
      provider: 'demo',
      model: 'demo-fast',
      tierRouting: {
        enabled: true,
        presetKey: 'balanced',
        bypassTier: 'default',
        tiers: {
          lite: { prompt: '', targets: [] },
          standard: { prompt: '', targets: [] },
          heavy: { prompt: '', targets: [] },
        },
      },
    },
    ...overrides,
  })
}

function makeBaseTeam() {
  return CollabTeamConfigSchema.parse({
    id: 'team_delivery',
    name: '研发交付小队',
    description: '三权分立研发小队',
    defaultWorkingDir: '/tmp/team-default',
    defaultWorkspaceName: 'team-ws',
    sharedPrompt: '小队章程：结论先行，附验证证据。',
    coordinatorMemberId: 'tm_leader',
    maxHops: 6,
    multiMentionWaitSec: 9,
    members: [
      {
        memberId: 'tm_leader',
        botId: 'bot_nova',
        roleName: 'Leader · 主控',
        roleSummary: '拆解任务与最终收口',
        roleInheritanceMode: 'append',
        rolePrompt: '你是主控，负责统筹分工。',
        allowHandoff: true,
        allowAsk: true,
      },
      {
        memberId: 'tm_builder',
        botId: 'bot_forge',
        roleName: 'Builder · 执行',
        roleSummary: '编码实现与单测闭环',
        roleInheritanceMode: 'append',
        rolePrompt: '你是研发执行，在隔离分支完成编码。',
        runtimeOverride: {
          agentPreset: 'codex',
          model: 'gpt-team-builder',
          reasoningEffort: 'high',
        },
        allowHandoff: true,
        allowAsk: true,
      },
      {
        memberId: 'tm_verifier',
        botId: 'bot_iris',
        roleName: 'Verifier · 验收',
        roleSummary: '独立审查与实测验收',
        roleInheritanceMode: 'override',
        rolePrompt: '你是独立验收官，仅使用本小队角色。',
        allowHandoff: true,
        allowAsk: false,
      },
    ],
  })
}

describe('collab-team-resolver (4-layer SSOT inheritance & collab derivation)', () => {
  it('keeps team and group defaults while accepting 1–200 integer hops across all layers', () => {
    const team = { id: 'team_demo', name: 'Demo' }
    const binding = { teamId: team.id, chatId: 'chat_demo' }
    expect(CollabTeamConfigSchema.parse(team).maxHops).toBe(30)
    expect(GroupCollabConfigSchema.parse({}).maxHops).toBe(4)
    for (const maxHops of [undefined, null, 0]) {
      expect(CollabTeamGroupBindingSchema.parse({ ...binding, maxHops }).maxHops).toBeUndefined()
    }
    for (let maxHops = 1; maxHops <= 200; maxHops++) {
      expect(CollabTeamConfigSchema.parse({ ...team, maxHops }).maxHops).toBe(maxHops)
      expect(CollabTeamGroupBindingSchema.parse({ ...binding, maxHops }).maxHops).toBe(maxHops)
      expect(GroupCollabConfigSchema.parse({ maxHops }).maxHops).toBe(maxHops)
    }
    for (const maxHops of [-1, 0, 1.5, 201, '200']) {
      expect(CollabTeamConfigSchema.safeParse({ ...team, maxHops }).success).toBe(false)
      expect(GroupCollabConfigSchema.safeParse({ maxHops }).success).toBe(false)
      expect(CollabTeamGroupBindingSchema.safeParse({ ...binding, maxHops }).success).toBe(maxHops === 0)
    }
  })

  it('applies exact priority matrix across bot, team, team-group, member-group, and bot-group layers', () => {
    const nova = makeBot('bot_nova', 'Nova')
    const forge = makeBot('bot_forge', 'Forge')
    const iris = makeBot('bot_iris', 'Iris')
    const teamBotsById = new Map([
      [nova.id, nova],
      [forge.id, forge],
      [iris.id, iris],
    ])
    const team = makeBaseTeam()
    const binding = CollabTeamGroupBindingSchema.parse({
      chatId: 'chat_pay',
      teamId: team.id,
      enabled: true,
      workingDir: '/tmp/pay-repo',
      workspaceName: 'pay-gateway',
      sharedPrompt: '本群规范：严禁直接执行生产 DDL。',
      coordinatorMemberId: 'tm_verifier',
      maxHops: 8,
      replyModeOverride: 'new-topic',
      sessionModeOverride: 'chat',
      memberOverrides: {
        tm_builder: {
          enabled: true,
          roleName: '支付主程',
          roleMode: 'append',
          rolePrompt: '优先覆盖支付回调幂等测试。',
        },
        tm_verifier: {
          enabled: true,
          roleMode: 'override',
          rolePrompt: '本群仅验收支付风控链路。',
          runtimeOverride: {
            agentPreset: 'antigravity',
            model: 'gemini-group-verifier',
          },
        },
      },
      resolvedPeerOpenIds: {
        bot_forge: {
          bot_nova: 'ou_nova_in_forge_app',
          bot_iris: 'ou_iris_in_forge_app',
        },
        bot_iris: {
          bot_nova: 'ou_nova_in_iris_app',
          bot_forge: 'ou_forge_in_iris_app',
        },
      },
    })
    const inChatBotIds = new Set(['bot_nova', 'bot_forge', 'bot_iris'])

    // 1. Builder: inherits binding workingDir/replyMode/sessionMode, team_member runtimeOverride (suppresses tierRouting),
    //    and synthesizes Layer 1 (bot) + Layer 2 (team shared + role) + Layer 3 (group shared + member append).
    const forgeRes = resolveEffectiveGroupConfig({
      bot: forge,
      chatId: 'chat_pay',
      chatName: '支付架构群',
      team,
      binding,
      teamBotsById,
      inChatBotIds,
      selfBotOpenId: 'ou_forge_self',
    })
    expect(forgeRes.inspection.managed).toBe(true)
    expect(forgeRes.inspection.workingDir).toBe('/tmp/pay-repo')
    expect(forgeRes.inspection.workspaceName).toBe('pay-gateway')
    expect(forgeRes.inspection.workingDirSource).toBe('team_group')
    expect(forgeRes.inspection.runtimeSource).toBe('team')
    expect(forgeRes.inspection.effectiveRuntime).toMatchObject({
      agentPreset: 'codex',
      model: 'gpt-team-builder',
      reasoningEffort: 'high',
      source: 'group',
    })
    expect(forgeRes.inspection.tierRoutingSuppressed).toBe(true)
    // Verify downstream router config genuinely suppresses tierRouting when derived group has runtimeMode: 'override'.
    const effectiveRouter = resolveEffectiveRouterConfig(forge, forgeRes.group)
    expect(effectiveRouter?.tierRouting?.enabled).toBe(false)

    expect(forgeRes.group?.replyMode).toBe('new-topic')
    expect(forgeRes.inspection.replyModeSource).toBe('team_group')
    expect(forgeRes.group?.sessionMode).toBe('chat')
    expect(forgeRes.inspection.sessionModeSource).toBe('team_group')

    expect(forgeRes.inspection.roleName).toBe('支付主程')
    expect(forgeRes.inspection.layers.map((l) => l.src)).toEqual([
      'bot',
      'team',
      'team',
      'group',
      'group',
    ])
    const renderedRole = composeRoleReminder(forge, forgeRes.group)
    expect(renderedRole).toContain('<role name="支付主程">')
    expect(renderedRole).toContain('Forge 的全局基础人设')
    expect(renderedRole).toContain('小队章程')
    expect(renderedRole).toContain('严禁直接执行生产 DDL')
    expect(renderedRole).toContain('优先覆盖支付回调幂等测试')

    // Collab peer list uses viewer-scoped open_id and coordinator points to iris in forge's app scope.
    expect(forgeRes.group?.collab?.enabled).toBe(true)
    expect(forgeRes.group?.collab?.maxHops).toBe(8)
    expect(forgeRes.group?.collab?.coordinatorOpenId).toBe('ou_iris_in_forge_app')
    expect(forgeRes.group?.collab?.peers).toEqual([
      expect.objectContaining({
        openId: 'ou_nova_in_forge_app',
        localBotId: 'bot_nova',
        roleSummary: '拆解任务与最终收口',
        allowHandoff: true,
        allowAsk: true,
      }),
      expect.objectContaining({
        openId: 'ou_iris_in_forge_app',
        localBotId: 'bot_iris',
        roleSummary: '独立审查与实测验收',
        allowHandoff: true,
        allowAsk: false,
      }),
    ])

    // 2. Verifier: roleInheritanceMode === 'override' skips bot base role; group member override replaces rolePrompt
    //    and team_group_member runtimeOverride wins over team_member/bot; isCoordinator === true uses selfBotOpenId.
    const irisRes = resolveEffectiveGroupConfig({
      bot: iris,
      chatId: 'chat_pay',
      team,
      binding,
      teamBotsById,
      inChatBotIds,
      selfBotOpenId: 'ou_iris_self',
    })
    expect(irisRes.inspection.isCoordinator).toBe(true)
    expect(irisRes.group?.collab?.coordinatorOpenId).toBe('ou_iris_self')
    expect(irisRes.inspection.runtimeSource).toBe('team_group')
    expect(irisRes.inspection.effectiveRuntime.model).toBe('gemini-group-verifier')
    expect(irisRes.inspection.layers.some((l) => l.src === 'bot')).toBe(false)
    expect(irisRes.group?.role.systemPrompt).not.toContain('Iris 的全局基础人设')
    expect(irisRes.group?.role.systemPrompt).not.toContain('仅使用本小队角色')
    expect(irisRes.group?.role.systemPrompt).toContain('本群仅验收支付风控链路')
    expect(irisRes.group?.role.systemPrompt).toContain('小队章程')

    // 3. Single bot-group override escape hatches (workingDir, runtime, replyMode, role override/append) take highest precedence.
    const rawGroupOverride = LarkGroupConfigSchema.parse({
      key: 'bot_forge:chat_pay',
      botId: 'bot_forge',
      chatId: 'chat_pay',
      workingDir: '/tmp/hotfix-dir',
      runtimeMode: 'override',
      agentPreset: 'claude-code',
      model: 'claude-hotfix',
      replyMode: 'chat',
      role: {
        mode: 'override',
        name: '临时救火专员',
        systemPrompt: '仅执行紧急止损，忽略小队默认角色。',
      },
    })
    const escapedRes = resolveEffectiveGroupConfig({
      bot: forge,
      rawGroup: rawGroupOverride,
      chatId: 'chat_pay',
      team,
      binding,
      teamBotsById,
      inChatBotIds,
      selfBotOpenId: 'ou_forge_self',
    })
    expect(escapedRes.inspection.workingDir).toBe('/tmp/hotfix-dir')
    expect(escapedRes.inspection.workingDirSource).toBe('bot_group')
    expect(escapedRes.inspection.runtimeSource).toBe('bot_group')
    expect(escapedRes.inspection.effectiveRuntime.model).toBe('claude-hotfix')
    expect(escapedRes.inspection.replyMode).toBe('chat')
    expect(escapedRes.inspection.replyModeSource).toBe('bot_group')
    expect(escapedRes.inspection.roleOverriddenByBotGroup).toBe(true)
    expect(escapedRes.inspection.layers).toEqual([
      {
        src: 'bot_group',
        label: '单伙伴特例覆盖（忽略小队与伙伴人设）',
        text: '仅执行紧急止损，忽略小队默认角色。',
      },
    ])
  })

  it('skips unjoined and disabled teammates, clears invalid coordinator, and pauses when < 2 members or binding disabled', () => {
    const nova = makeBot('bot_nova', 'Nova')
    const forge = makeBot('bot_forge', 'Forge')
    const iris = makeBot('bot_iris', 'Iris')
    const teamBotsById = new Map([
      [nova.id, nova],
      [forge.id, forge],
      [iris.id, iris],
    ])
    const team = makeBaseTeam()

    // Coordinator (tm_leader / bot_nova) is NOT in chat; tm_verifier is disabled in group -> forge has 0 active peers.
    const binding = CollabTeamGroupBindingSchema.parse({
      chatId: 'chat_partial',
      teamId: team.id,
      enabled: true,
      memberOverrides: {
        tm_verifier: { enabled: false, roleMode: 'inherit', rolePrompt: '' },
      },
    })
    const partialRes = resolveEffectiveGroupConfig({
      bot: forge,
      chatId: 'chat_partial',
      team,
      binding,
      teamBotsById,
      inChatBotIds: new Set(['bot_forge', 'bot_iris']),
      selfBotOpenId: 'ou_forge_self',
    })
    expect(partialRes.inspection.managed).toBe(true)
    expect(partialRes.inspection.missingPeerBotIds).toEqual(['bot_nova'])
    expect(partialRes.inspection.disabledPeerBotIds).toEqual(['bot_iris'])
    expect(partialRes.inspection.collabEnabled).toBe(false)
    expect(partialRes.group?.collab?.peers).toEqual([])
    expect(partialRes.group?.collab?.coordinatorOpenId || '').toBe('')
    expect(partialRes.inspection.warnings.some((w) => w.includes('未入群'))).toBe(true)

    // When another bot IS in chat without cached open_id -> falls back to `local:<botId>` cleanly.
    const fallbackRes = resolveEffectiveGroupConfig({
      bot: forge,
      chatId: 'chat_partial',
      team,
      binding,
      teamBotsById,
      inChatBotIds: new Set(['bot_nova', 'bot_forge']),
      selfBotOpenId: 'ou_forge_self',
    })
    expect(fallbackRes.inspection.collabEnabled).toBe(true)
    expect(fallbackRes.group?.collab?.peers[0]?.openId).toBe('local:bot_nova')
    expect(fallbackRes.group?.collab?.coordinatorOpenId).toBe('local:bot_nova')

    // Disabled member in group passes through rawGroup untouched.
    const disabledMemberRes = resolveEffectiveGroupConfig({
      bot: iris,
      chatId: 'chat_partial',
      team,
      binding,
      teamBotsById,
      inChatBotIds: new Set(['bot_nova', 'bot_forge', 'bot_iris']),
    })
    expect(disabledMemberRes.inspection.managed).toBe(false)
    expect(disabledMemberRes.inspection.unmanagedReason).toBe('member_disabled_in_group')

    // Team with < 2 members pauses management automatically.
    const singleMemberTeam = CollabTeamConfigSchema.parse({
      ...team,
      members: [team.members[0]!],
    })
    const insufficientRes = resolveEffectiveGroupConfig({
      bot: nova,
      chatId: 'chat_partial',
      team: singleMemberTeam,
      binding,
      teamBotsById,
      inChatBotIds: new Set(['bot_nova']),
    })
    expect(insufficientRes.inspection.managed).toBe(false)
    expect(insufficientRes.inspection.unmanagedReason).toBe('team_insufficient_members')
  })

  it('injects concise multi-team memory scope guidance within maxChars budget', () => {
    const emptyGuide = composeMemoryReminder({
      botId: 'bot_nova',
      entries: [],
      inMultiTeamContext: true,
    })
    expect(emptyGuide?.reminder).toContain('--scope chat')
    expect(emptyGuide?.reminder).toContain('--scope workspace')
    expect(emptyGuide?.reminder).toContain('--scope bot')

    const populated = composeMemoryReminder({
      botId: 'bot_nova',
      entries: [
        {
          id: 'mem-1',
          botId: 'bot_nova',
          scope: 'chat',
          scopeId: 'chat_pay',
          type: 'project',
          title: '支付发布窗口',
          content: '每周二四晚发布',
          tags: [],
          confidence: 'high',
          pinned: true,
          status: 'active',
          createdAtMs: 1,
          updatedAtMs: 1,
        },
      ],
      inMultiTeamContext: true,
      maxChars: 520,
    })
    expect(populated?.reminder).toContain('--scope chat')
    expect((populated?.reminder.length ?? 0)).toBeLessThanOrEqual(520)

    const nonTeam = composeMemoryReminder({
      botId: 'bot_nova',
      entries: [],
      inMultiTeamContext: false,
    })
    expect(nonTeam?.reminder).not.toContain('当前处于多智能体协作小队群')
  })

  it('resolves Plan B1 unmanaged auto-local collab, single-bot silence, exclusions, and team mutual-exclusion boundaries', () => {
    const nova = makeBot('bot_nova', 'Nova', { groupAccessMode: 'all_joined' })
    const forge = makeBot('bot_forge', 'Forge', { groupAccessMode: 'all_joined' })
    const iris = makeBot('bot_iris', 'Iris', { groupAccessMode: 'configured_only' })
    const localPeers = [
      { id: 'bot_forge', name: 'Forge', larkAppId: 'app_bot_forge', roleSummary: '研发执行' },
      { id: 'bot_echo', name: 'Echo', larkAppId: 'app_bot_echo', roleSummary: '质量保障' },
    ]

    // 1. Single-bot group (no peers): effectiveCollab.enabled === false, group remains undefined if unconfigured
    const soloUnconfigured = resolveEffectiveGroupConfig({
      bot: nova,
      chatId: 'oc_solo',
      inChatBotIds: new Set(['bot_nova']),
    })
    expect(soloUnconfigured.group).toBeUndefined()
    expect(soloUnconfigured.inspection.collabEnabled).toBe(false)
    expect(soloUnconfigured.inspection.collabSource).toBe('disabled')
    expect(soloUnconfigured.inspection.collabPeerCount).toBe(0)

    const soloRawGroup = LarkGroupConfigSchema.parse({
      key: 'bot_nova:oc_solo',
      botId: 'bot_nova',
      chatId: 'oc_solo',
      enabled: true,
    })
    const soloConfigured = resolveEffectiveGroupConfig({
      bot: nova,
      rawGroup: soloRawGroup,
      chatId: 'oc_solo',
      inChatBotIds: new Set(['bot_nova']),
    })
    expect(soloConfigured.group?.collab.enabled).toBe(false)
    expect(soloConfigured.group?.collab.peers).toEqual([])
    expect(soloConfigured.inspection.collabEnabled).toBe(false)
    expect(soloConfigured.inspection.collabSource).toBe('disabled')

    // 2. Unconfigured `all_joined` group with >= 1 eligible local peer: synthesizes group with auto_local peers
    const autoSynth = resolveEffectiveGroupConfig({
      bot: nova,
      chatId: 'oc_auto',
      chatName: '自动协作群',
      inChatBotIds: new Set(['bot_nova']),
      localPeerBotsInChat: localPeers,
      resolvedLocalPeerOpenIds: { bot_forge: 'ou_forge_in_nova' },
    })
    expect(autoSynth.group?.enabled).toBe(true)
    expect(autoSynth.group?.chatName).toBe('自动协作群')
    expect(autoSynth.group?.collab.enabled).toBe(true)
    expect(autoSynth.inspection.collabEnabled).toBe(true)
    expect(autoSynth.inspection.collabSource).toBe('auto_local')
    expect(autoSynth.inspection.collabPeerCount).toBe(2)
    expect(autoSynth.group?.collab.peers).toEqual([
      expect.objectContaining({
        openId: 'ou_forge_in_nova',
        localBotId: 'bot_forge',
        larkAppId: 'app_bot_forge',
        roleSummary: '研发执行',
      }),
      expect.objectContaining({
        openId: 'local:bot_echo',
        localBotId: 'bot_echo',
        larkAppId: 'app_bot_echo',
        roleSummary: '质量保障',
      }),
    ])

    // 3. `configured_only` without rawGroup, disabled bot, or `!inChat` never synthesizes or enables collab
    const configuredOnlyUnconfigured = resolveEffectiveGroupConfig({
      bot: iris,
      chatId: 'oc_auto',
      inChatBotIds: new Set(['bot_iris']),
      localPeerBotsInChat: localPeers,
    })
    expect(configuredOnlyUnconfigured.group).toBeUndefined()
    expect(configuredOnlyUnconfigured.inspection.collabEnabled).toBe(false)
    expect(configuredOnlyUnconfigured.inspection.collabSource).toBe('disabled')

    const notInChat = resolveEffectiveGroupConfig({
      bot: nova,
      chatId: 'oc_auto',
      inChatBotIds: new Set(),
      localPeerBotsInChat: localPeers,
    })
    expect(notInChat.group).toBeUndefined()
    expect(notInChat.inspection.collabEnabled).toBe(false)

    // 4. Explicit opt-out (`collab.enabled = false`) and single-peer exclusion (`excludedLocalBotIds`)
    const optedOut = resolveEffectiveGroupConfig({
      bot: nova,
      rawGroup: LarkGroupConfigSchema.parse({
        key: 'bot_nova:oc_auto',
        botId: 'bot_nova',
        chatId: 'oc_auto',
        enabled: true,
        collab: { enabled: false },
      }),
      chatId: 'oc_auto',
      inChatBotIds: new Set(['bot_nova']),
      localPeerBotsInChat: localPeers,
    })
    expect(optedOut.group?.collab.enabled).toBe(false)
    expect(optedOut.inspection.collabEnabled).toBe(false)
    expect(optedOut.inspection.collabSource).toBe('disabled')

    const excludedOne = resolveEffectiveGroupConfig({
      bot: nova,
      rawGroup: LarkGroupConfigSchema.parse({
        key: 'bot_nova:oc_auto',
        botId: 'bot_nova',
        chatId: 'oc_auto',
        enabled: true,
        collab: { enabled: true, autoLocalPeers: true, excludedLocalBotIds: ['bot_echo'] },
      }),
      chatId: 'oc_auto',
      inChatBotIds: new Set(['bot_nova']),
      localPeerBotsInChat: localPeers,
      resolvedLocalPeerOpenIds: { bot_forge: 'ou_forge_in_nova' },
    })
    expect(excludedOne.inspection.collabSource).toBe('auto_local')
    expect(excludedOne.group?.collab.peers.map((p) => p.localBotId)).toEqual(['bot_forge'])

    // 5. Explicit peer placeholder healing + coordinatorOpenId remapping + cross-host peer marks source as 'manual'
    const mixedExplicit = resolveEffectiveGroupConfig({
      bot: nova,
      rawGroup: LarkGroupConfigSchema.parse({
        key: 'bot_nova:oc_auto',
        botId: 'bot_nova',
        chatId: 'oc_auto',
        enabled: true,
        collab: {
          enabled: true,
          autoLocalPeers: true,
          coordinatorOpenId: 'local:bot_forge',
          peers: [
            { openId: 'local:bot_forge', localBotId: 'bot_forge', name: 'Forge', roleSummary: '自定义分工', allowAsk: false },
            { openId: 'ou_remote_bot', name: 'RemoteQA', roleSummary: '跨机评审' },
          ],
        },
      }),
      chatId: 'oc_auto',
      inChatBotIds: new Set(['bot_nova']),
      localPeerBotsInChat: localPeers,
      resolvedLocalPeerOpenIds: { bot_forge: 'ou_forge_in_nova', bot_echo: 'ou_echo_in_nova' },
    })
    expect(mixedExplicit.inspection.collabSource).toBe('manual')
    expect(mixedExplicit.group?.collab.coordinatorOpenId).toBe('ou_forge_in_nova')
    expect(mixedExplicit.group?.collab.peers).toEqual([
      expect.objectContaining({
        openId: 'ou_forge_in_nova',
        localBotId: 'bot_forge',
        roleSummary: '自定义分工',
        allowAsk: false,
      }),
      expect.objectContaining({ openId: 'ou_remote_bot', name: 'RemoteQA' }),
      expect.objectContaining({ openId: 'ou_echo_in_nova', localBotId: 'bot_echo' }),
    ])

    // 6. Paused team binding & group-disabled member do NOT silently reactivate via auto-local
    const team = makeBaseTeam()
    const pausedBinding = CollabTeamGroupBindingSchema.parse({
      chatId: 'oc_paused_team',
      teamId: team.id,
      enabled: false,
    })
    const pausedRes = resolveEffectiveGroupConfig({
      bot: forge,
      chatId: 'oc_paused_team',
      team,
      binding: pausedBinding,
      inChatBotIds: new Set(['bot_forge', 'bot_nova']),
      localPeerBotsInChat: localPeers,
    })
    expect(pausedRes.inspection.unmanagedReason).toBe('binding_disabled')
    expect(pausedRes.inspection.collabEnabled).toBe(false)
    expect(pausedRes.inspection.collabSource).toBe('disabled')

    const activeBinding = CollabTeamGroupBindingSchema.parse({
      chatId: 'oc_active_team',
      teamId: team.id,
      enabled: true,
      memberOverrides: {
        tm_builder: { enabled: false, roleMode: 'inherit', rolePrompt: '' },
      },
    })
    const disabledMemberRes = resolveEffectiveGroupConfig({
      bot: forge,
      chatId: 'oc_active_team',
      team,
      binding: activeBinding,
      inChatBotIds: new Set(['bot_forge', 'bot_nova', 'bot_iris']),
      localPeerBotsInChat: localPeers,
    })
    expect(disabledMemberRes.inspection.unmanagedReason).toBe('member_disabled_in_group')
    expect(disabledMemberRes.inspection.collabEnabled).toBe(false)

    // Non-team bot in an active team chat never absorbs managed team members via auto-local
    const outsider = makeBot('bot_outsider', 'Outsider', { groupAccessMode: 'all_joined' })
    const outsiderRes = resolveEffectiveGroupConfig({
      bot: outsider,
      chatId: 'oc_active_team',
      team,
      binding: activeBinding,
      inChatBotIds: new Set(['bot_outsider', 'bot_nova', 'bot_forge']),
      localPeerBotsInChat: [
        { id: 'bot_nova', name: 'Nova', larkAppId: 'app_bot_nova' },
        { id: 'bot_forge', name: 'Forge', larkAppId: 'app_bot_forge' },
      ],
    })
    expect(outsiderRes.inspection.unmanagedReason).toBe('not_team_member')
    expect(outsiderRes.inspection.collabEnabled).toBe(false)
    expect(outsiderRes.group).toBeUndefined()
  })
})
