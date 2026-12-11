import { describe, expect, it } from 'vitest'
import {
  buildGroupedChats,
  countGroupedChatsByTab,
  extractShortRoleName,
  filterGroupedChats,
} from '../src/views/groups-grouping-model.js'
import type {
  BotRecord,
  CollabTeamConfig,
  CollabTeamGroupBinding,
  GroupView,
} from '../src/types.js'

function makeBot(id: string, name: string): BotRecord {
  return {
    id,
    name,
    enabled: true,
    avatarUrl: '',
  } as unknown as BotRecord
}

function makeGroupView(
  botId: string,
  botName: string,
  chatId: string,
  chatName: string,
  opts: {
    enabled?: boolean
    inChat?: boolean
    configured?: boolean
    workspace?: string
    activeSessionCount?: number
    manualCollab?: boolean
  } = {},
): GroupView {
  return {
    key: `${botId}:${chatId}`,
    botId,
    botName,
    chatId,
    chatName,
    description: '',
    configured: opts.configured ?? true,
    inChat: opts.inChat ?? true,
    effectiveWorkspaceName: opts.workspace ?? 'workspace-a',
    effectiveWorkingDir: '/tmp/workspace-a',
    runtimeSource: 'bot',
    effectiveAgentPreset: 'standard',
    activeSessionCount: opts.activeSessionCount ?? 0,
    inboundTotal: 0,
    config: {
      key: `${botId}:${chatId}`,
      botId,
      chatId,
      chatName,
      description: '',
      enabled: opts.enabled ?? true,
      workingDir: '',
      workspaceName: '',
      runtimeMode: 'inherit',
      agentPreset: '',
      model: '',
      reasoningEffort: '',
      replyMode: 'inherit',
      sessionMode: 'inherit',
      mentionTriggerMode: 'inherit',
      receivedReactionEmoji: 'inherit',
      intermediateMessages: 'inherit',
      replyFormat: 'inherit',
      dshSessionLinkInCard: 'inherit',
      sessionLinkGuestReadOnly: 'inherit',
      replyFooterModel: 'inherit',
      signatureMode: 'inherit',
      signature: '',
      role: { mode: 'inherit', name: '', systemPrompt: '' },
      listener: { enabled: false } as GroupView['config']['listener'],
      ...(opts.manualCollab
        ? { collab: { enabled: true, maxHops: 4, multiMentionWaitSec: 8, peers: [] } }
        : {}),
    },
  }
}

describe('groups-grouping-model (two-level collaboration space tree)', () => {
  const bots = [
    makeBot('bot_nova', 'Nova'),
    makeBot('bot_forge', 'Forge'),
    makeBot('bot_iris', 'Iris'),
    makeBot('bot_echo', 'Echo'),
  ]

  const team: CollabTeamConfig = {
    id: 'team_dev',
    name: '研发交付小队',
    description: '三权分立',
    defaultWorkingDir: '/tmp/team-ws',
    defaultWorkspaceName: 'team-ws',
    sharedPrompt: '',
    coordinatorMemberId: 'm_lead',
    maxHops: 6,
    multiMentionWaitSec: 8,
    members: [
      {
        memberId: 'm_lead',
        botId: 'bot_nova',
        roleName: 'Leader · 主控',
        roleSummary: '统筹',
        roleInheritanceMode: 'append',
        rolePrompt: '',
        allowHandoff: true,
        allowAsk: true,
      },
      {
        memberId: 'm_dev',
        botId: 'bot_forge',
        roleName: 'Builder · 执行',
        roleSummary: '开发',
        roleInheritanceMode: 'append',
        rolePrompt: '',
        allowHandoff: true,
        allowAsk: true,
      },
      {
        memberId: 'm_qa',
        botId: 'bot_iris',
        roleName: 'Verifier · 验收',
        roleSummary: '验收',
        roleInheritanceMode: 'append',
        rolePrompt: '',
        allowHandoff: true,
        allowAsk: true,
      },
    ],
    createdAtMs: 1,
    updatedAtMs: 1,
  }

  const binding: CollabTeamGroupBinding = {
    chatId: 'chat_pay',
    teamId: 'team_dev',
    enabled: true,
    workingDir: '/tmp/pay-gateway',
    workspaceName: 'pay-gateway',
    sharedPrompt: '',
    coordinatorMemberId: 'm_dev',
    maxHops: 8,
    replyModeOverride: 'inherit',
    sessionModeOverride: 'inherit',
    memberOverrides: {},
    externalPeers: [],
    resolvedPeerOpenIds: {},
    createdAtMs: 1,
    updatedAtMs: 1,
  }

  it('aggregates groups by chatId, sorts coordinator first, and surfaces missing team members', () => {
    expect(extractShortRoleName('Builder · 执行')).toBe('Builder')

    const groups: GroupView[] = [
      // chat_pay: bound to team_dev; Nova & Forge + non-team Echo are in chat; Iris is missing!
      makeGroupView('bot_echo', 'Echo', 'chat_pay', '支付架构群', { enabled: false }),
      makeGroupView('bot_nova', 'Nova', 'chat_pay', '支付架构群', {
        enabled: true,
        activeSessionCount: 2,
      }),
      makeGroupView('bot_forge', 'Forge', 'chat_pay', '支付架构群', {
        enabled: true,
        activeSessionCount: 1,
      }),
      // chat_manual: unbound, manual collab
      makeGroupView('bot_nova', 'Nova', 'chat_manual', '值班告警群', {
        enabled: true,
        manualCollab: true,
      }),
      // chat_idle: unbound, disabled
      makeGroupView('bot_echo', 'Echo', 'chat_idle', '静默存档群', {
        enabled: false,
        configured: false,
      }),
    ]

    const grouped = buildGroupedChats({
      groups,
      bots,
      collabTeams: [team],
      collabTeamBindings: [binding],
    })

    // Bound active team chat sorts first.
    expect(grouped.map((c) => c.chatId)).toEqual(['chat_pay', 'chat_manual', 'chat_idle'])

    const pay = grouped[0]!
    expect(pay.team?.id).toBe('team_dev')
    expect(pay.enabledCount).toBe(2)
    expect(pay.totalPresentCount).toBe(3)
    expect(pay.missingMemberCount).toBe(1)
    expect(pay.activeSessionCount).toBe(3)
    expect(pay.effectiveWorkspaceSummary).toBe('pay-gateway')
    expect(pay.maxHops).toBe(8)

    // Row ordering inside chat_pay: group coordinator (Forge) -> active team member (Nova) -> non-team (Echo) -> missing team member (Iris).
    expect(pay.rows.map((r) => `${r.kind}:${r.botId}`)).toEqual([
      'present:bot_forge',
      'present:bot_nova',
      'present:bot_echo',
      'missing:bot_iris',
    ])
    expect(pay.rows[0]?.kind === 'present' && pay.rows[0].isCoordinator).toBe(true)

    const manual = grouped[1]!
    expect(manual.manualCollab).toBe(true)

    // Tab counts.
    expect(countGroupedChatsByTab(grouped)).toEqual({
      all: 3,
      team: 1,
      enabled: 2,
    })

    // Filtering by tab, botId, and keyword (team name, role name, bot name, chatId).
    expect(
      filterGroupedChats(grouped, { filterTab: 'team', botId: '', query: '' }).map((c) => c.chatId),
    ).toEqual(['chat_pay'])
    expect(
      filterGroupedChats(grouped, { filterTab: 'enabled', botId: '', query: '' }).map(
        (c) => c.chatId,
      ),
    ).toEqual(['chat_pay', 'chat_manual'])

    // Filtering by botId narrows child rows to that bot (including missing team members).
    const irisFiltered = filterGroupedChats(grouped, {
      filterTab: 'all',
      botId: 'bot_iris',
      query: '',
    })
    expect(irisFiltered).toHaveLength(1)
    expect(irisFiltered[0]?.rows.map((r) => `${r.kind}:${r.botId}`)).toEqual(['missing:bot_iris'])

    // Searching by role name matches the specific member row.
    const roleFiltered = filterGroupedChats(grouped, {
      filterTab: 'all',
      botId: '',
      query: 'Verifier',
    })
    expect(roleFiltered).toHaveLength(1)
    expect(roleFiltered[0]?.rows.map((r) => r.botId)).toEqual(['bot_iris'])

    // Searching by team name matches the entire bound chat.
    const teamFiltered = filterGroupedChats(grouped, {
      filterTab: 'all',
      botId: '',
      query: '研发交付',
    })
    expect(teamFiltered).toHaveLength(1)
    expect(teamFiltered[0]?.rows).toHaveLength(4)
  })
})
