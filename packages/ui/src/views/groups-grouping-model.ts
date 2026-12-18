import type {
  BotRecord,
  CollabTeamConfig,
  CollabTeamGroupBinding,
  CollabTeamMember,
  EffectiveCollabSource,
  GroupView,
} from '../types.js'

export type GroupFilterTab = 'all' | 'team' | 'enabled'

export interface GroupedPresentBotRow {
  readonly kind: 'present'
  readonly botId: string
  readonly botName: string
  readonly avatarUrl?: string
  readonly group: GroupView
  readonly bot?: BotRecord
  readonly teamMember?: CollabTeamMember
  readonly memberActiveInTeam: boolean
  readonly isCoordinator: boolean
  readonly memberDisabledByGroup: boolean
  readonly shortRoleName: string
}

export interface GroupedMissingBotRow {
  readonly kind: 'missing'
  readonly botId: string
  readonly botName: string
  readonly avatarUrl?: string
  readonly teamMember: CollabTeamMember
  readonly isCoordinator: boolean
  readonly shortRoleName: string
}

export type GroupedChatBotRow = GroupedPresentBotRow | GroupedMissingBotRow

export interface GroupedChatAvatarItem {
  readonly id: string
  readonly name: string
  readonly avatarUrl?: string
}

export type GroupedChatCollabMode = 'team' | 'auto_local' | 'manual' | 'none'

export interface GroupedChatItem {
  readonly chatId: string
  readonly chatName: string
  readonly avatar?: string
  readonly team?: CollabTeamConfig
  readonly binding?: CollabTeamGroupBinding
  readonly collabMode: GroupedChatCollabMode
  readonly manualCollab: boolean
  readonly configured: boolean
  readonly enabledCount: number
  readonly totalPresentCount: number
  readonly missingMemberCount: number
  readonly activeSessionCount: number
  readonly effectiveWorkspaceSummary: string
  readonly maxHops?: number
  readonly rows: readonly GroupedChatBotRow[]
  readonly stackBots: readonly GroupedChatAvatarItem[]
}

export interface GroupedChatTabCounts {
  readonly all: number
  readonly team: number
  readonly enabled: number
}

export function extractShortRoleName(roleName: string | undefined): string {
  const trimmed = roleName?.trim() ?? ''
  if (!trimmed) return ''
  const sepIdx = trimmed.indexOf('·')
  return sepIdx > 0 ? trimmed.slice(0, sepIdx).trim() : trimmed
}

function leafWorkspaceFromPath(dir: string | undefined): string {
  const clean = dir?.trim() ?? ''
  if (!clean || clean === '~') return ''
  const parts = clean.split(/[\\/]+/).filter(Boolean)
  return parts[parts.length - 1] ?? ''
}

function resolveChatDisplayName(groups: readonly GroupView[], chatId: string): string {
  for (const g of groups) {
    const trimmed = g.chatName.trim()
    if (trimmed && trimmed !== chatId) return trimmed
  }
  return groups[0]?.chatName.trim() || chatId
}

function hasEffectiveGroupCollab(g: GroupView): boolean {
  if (typeof g.effectiveCollabEnabled === 'boolean') return g.effectiveCollabEnabled
  return Boolean(g.config.collab?.enabled && g.config.collab.peers.length > 0)
}

function getEffectiveCollabSource(g: GroupView): EffectiveCollabSource {
  if (g.collabSource) return g.collabSource
  return hasEffectiveGroupCollab(g) ? 'manual' : 'disabled'
}

function resolveChatCollabMode(
  chatGroups: readonly GroupView[],
  team: CollabTeamConfig | undefined,
  binding: CollabTeamGroupBinding | undefined,
): GroupedChatCollabMode {
  if (team && binding?.enabled) return 'team'
  if (team) return 'none'
  const effective = chatGroups.filter(hasEffectiveGroupCollab)
  if (effective.length === 0) return 'none'
  if (effective.some((g) => getEffectiveCollabSource(g) === 'auto_local')) {
    return 'auto_local'
  }
  if (effective.some((g) => getEffectiveCollabSource(g) === 'manual')) {
    return 'manual'
  }
  return 'none'
}

function resolveWorkspaceSummary(
  presentGroups: readonly GroupView[],
  team: CollabTeamConfig | undefined,
  binding: CollabTeamGroupBinding | undefined,
): string {
  if (binding?.enabled) {
    const bindingWs = binding.workspaceName.trim() || leafWorkspaceFromPath(binding.workingDir)
    if (bindingWs) return bindingWs
    const teamWs = team?.defaultWorkspaceName.trim() || leafWorkspaceFromPath(team?.defaultWorkingDir)
    if (teamWs) return teamWs
  }
  const workspaces = new Set(
    presentGroups
      .map((g) => g.effectiveWorkspaceName.trim())
      .filter(Boolean),
  )
  if (workspaces.size === 1) return [...workspaces][0]!
  const enabledWs = presentGroups.find((g) => g.config.enabled && g.effectiveWorkspaceName.trim())
  if (enabledWs) return enabledWs.effectiveWorkspaceName.trim()
  return [...workspaces][0] ?? ''
}

export function buildGroupedChats(input: {
  readonly groups: readonly GroupView[]
  readonly bots: readonly BotRecord[]
  readonly collabTeams: readonly CollabTeamConfig[]
  readonly collabTeamBindings: readonly CollabTeamGroupBinding[]
}): GroupedChatItem[] {
  const botsById = new Map(input.bots.map((b) => [b.id, b]))
  const teamsById = new Map(input.collabTeams.map((t) => [t.id, t]))
  const bindingsByChatId = new Map(input.collabTeamBindings.map((b) => [b.chatId, b]))

  const groupsByChatId = new Map<string, GroupView[]>()
  for (const g of input.groups) {
    if (!g.chatId) continue
    const list = groupsByChatId.get(g.chatId)
    if (list) list.push(g)
    else groupsByChatId.set(g.chatId, [g])
  }

  const items: GroupedChatItem[] = []

  for (const [chatId, chatGroups] of groupsByChatId.entries()) {
    const binding = bindingsByChatId.get(chatId)
    const team = binding ? teamsById.get(binding.teamId) : undefined
    const effectiveCoordMemberId = binding && team
      ? binding.coordinatorMemberId.trim() || team.coordinatorMemberId.trim()
      : ''
    const memberOrderByBotId = new Map<string, number>()
    const memberByBotId = new Map<string, CollabTeamMember>()
    if (team) {
      team.members.forEach((m, idx) => {
        memberOrderByBotId.set(m.botId, idx)
        memberByBotId.set(m.botId, m)
      })
    }

    const inChatBotIds = new Set(chatGroups.filter((g) => g.inChat).map((g) => g.botId))
    const listedBotIds = new Set(chatGroups.map((g) => g.botId))

    const presentRows: GroupedPresentBotRow[] = chatGroups.map((group) => {
      const bot = botsById.get(group.botId)
      const teamMember = memberByBotId.get(group.botId)
      const memberOverride = teamMember && binding ? binding.memberOverrides[teamMember.memberId] : undefined
      const memberDisabledByGroup = Boolean(team && binding?.enabled && teamMember && memberOverride?.enabled === false)
      const memberActiveInTeam = Boolean(
        team &&
          binding?.enabled &&
          team.members.length >= 2 &&
          teamMember &&
          !memberDisabledByGroup &&
          group.inChat,
      )
      const isCoordinator = Boolean(
        memberActiveInTeam && teamMember && effectiveCoordMemberId === teamMember.memberId,
      )
      const rawRoleName =
        memberOverride?.roleName?.trim() ||
        group.teamMeta?.roleName?.trim() ||
        teamMember?.roleName?.trim() ||
        ''

      return {
        kind: 'present',
        botId: group.botId,
        botName: bot?.name || group.botName || group.botId,
        avatarUrl: bot?.avatarUrl || bot?.status?.avatarUrl,
        group,
        bot,
        teamMember,
        memberActiveInTeam,
        isCoordinator,
        memberDisabledByGroup,
        shortRoleName: extractShortRoleName(rawRoleName),
      }
    })

    presentRows.sort((a, b) => {
      if (a.isCoordinator !== b.isCoordinator) return a.isCoordinator ? -1 : 1
      if (a.memberActiveInTeam !== b.memberActiveInTeam) return a.memberActiveInTeam ? -1 : 1
      const orderA = memberOrderByBotId.get(a.botId)
      const orderB = memberOrderByBotId.get(b.botId)
      if (orderA !== undefined && orderB !== undefined && orderA !== orderB) {
        return orderA - orderB
      }
      if (a.group.inChat !== b.group.inChat) return a.group.inChat ? -1 : 1
      if (a.group.config.enabled !== b.group.config.enabled) {
        return a.group.config.enabled ? -1 : 1
      }
      return a.botName.localeCompare(b.botName, 'zh-CN')
    })

    const missingRows: GroupedMissingBotRow[] = []
    let missingMemberCount = 0
    if (team && binding?.enabled) {
      for (const member of team.members) {
        const override = binding.memberOverrides[member.memberId]
        if (override?.enabled === false) continue
        if (inChatBotIds.has(member.botId)) continue
        missingMemberCount += 1
        if (listedBotIds.has(member.botId)) continue
        const bot = botsById.get(member.botId)
        if (!bot) continue
        missingRows.push({
          kind: 'missing',
          botId: member.botId,
          botName: bot.name,
          avatarUrl: bot.avatarUrl || bot.status?.avatarUrl,
          teamMember: member,
          isCoordinator: effectiveCoordMemberId === member.memberId,
          shortRoleName: extractShortRoleName(override?.roleName || member.roleName),
        })
      }
    }

    const inChatGroups = chatGroups.filter((g) => g.inChat)
    const enabledCount = inChatGroups.filter((g) => g.config.enabled).length
    const totalPresentCount = inChatGroups.length > 0 ? inChatGroups.length : chatGroups.length
    const activeSessionCount = chatGroups.reduce((sum, g) => sum + g.activeSessionCount, 0)
    const collabMode = resolveChatCollabMode(chatGroups, team, binding)
    const manualCollab = collabMode === 'manual'
    const configured = Boolean(team || chatGroups.some((g) => g.configured))
    const maxHops =
      team && binding?.enabled
        ? binding.maxHops || team.maxHops
        : collabMode === 'auto_local' || collabMode === 'manual'
          ? chatGroups.find(hasEffectiveGroupCollab)?.config.collab?.maxHops
          : undefined
    const avatar = chatGroups.find((g) => g.avatar)?.avatar

    items.push({
      chatId,
      chatName: resolveChatDisplayName(chatGroups, chatId),
      ...(avatar ? { avatar } : {}),
      ...(team ? { team } : {}),
      ...(binding ? { binding } : {}),
      collabMode,
      manualCollab,
      configured,
      enabledCount,
      totalPresentCount,
      missingMemberCount,
      activeSessionCount,
      effectiveWorkspaceSummary: resolveWorkspaceSummary(chatGroups, team, binding),
      ...(maxHops ? { maxHops } : {}),
      rows: [...presentRows, ...missingRows],
      stackBots: presentRows.slice(0, 4).map((r) => ({
        id: r.botId,
        name: r.botName,
        ...(r.avatarUrl ? { avatarUrl: r.avatarUrl } : {}),
      })),
    })
  }

  return items.sort((a, b) => {
    const aTeamActive = Boolean(a.team && a.binding?.enabled)
    const bTeamActive = Boolean(b.team && b.binding?.enabled)
    if (aTeamActive !== bTeamActive) return aTeamActive ? -1 : 1
    if (Boolean(a.team) !== Boolean(b.team)) return a.team ? -1 : 1
    if (a.enabledCount > 0 !== b.enabledCount > 0) return a.enabledCount > 0 ? -1 : 1
    if (a.configured !== b.configured) return a.configured ? -1 : 1
    return a.chatName.localeCompare(b.chatName, 'zh-CN')
  })
}

export function countGroupedChatsByTab(chats: readonly GroupedChatItem[]): GroupedChatTabCounts {
  let team = 0
  let enabled = 0
  for (const chat of chats) {
    if (chat.team && chat.binding) team += 1
    if (chat.enabledCount > 0) enabled += 1
  }
  return { all: chats.length, team, enabled }
}

export function filterGroupedChats(
  chats: readonly GroupedChatItem[],
  options: {
    readonly filterTab: GroupFilterTab
    readonly botId: string
    readonly query: string
  },
): GroupedChatItem[] {
  const q = options.query.trim().toLowerCase()
  const filtered: GroupedChatItem[] = []

  for (const chat of chats) {
    if (options.filterTab === 'team' && !(chat.team && chat.binding)) continue
    if (options.filterTab === 'enabled' && chat.enabledCount === 0) continue

    const chatMatchesQuery =
      !q ||
      chat.chatName.toLowerCase().includes(q) ||
      chat.chatId.toLowerCase().includes(q) ||
      (chat.team?.name.toLowerCase().includes(q) ?? false)

    const matchedRows = chat.rows.filter((row) => {
      if (options.botId && row.botId !== options.botId) return false
      if (chatMatchesQuery) return true
      return (
        row.botName.toLowerCase().includes(q) ||
        row.shortRoleName.toLowerCase().includes(q) ||
        (row.teamMember?.roleName.toLowerCase().includes(q) ?? false)
      )
    })

    if (matchedRows.length === 0) continue
    filtered.push({
      ...chat,
      rows: matchedRows,
    })
  }

  return filtered
}
