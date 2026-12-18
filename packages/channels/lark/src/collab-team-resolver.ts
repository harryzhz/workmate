import {
  MIN_ACTIVE_COLLAB_TEAM_MEMBERS,
  hasEffectiveRuntimeOverride,
  type CollabTeamConfig,
  type CollabTeamGroupBinding,
  type CollabTeamMember,
  type CollabTeamMemberGroupOverride,
  type CollabTeamRuntimeOverride,
  type ConfigValueSource,
  type EffectiveRoleLayer,
  type UnmanagedTeamReason,
} from './collab-team-types.js'
import {
  buildGroupKey,
  resolveEffectiveAgentRuntime,
  resolveEffectiveWorkingDir,
  resolveEffectiveWorkspaceName,
  type EffectiveAgentRuntime,
} from './effective-config.js'
import {
  DEFAULT_GROUP_COLLAB_CONFIG,
  type CollabPeerEntry,
  type EffectiveCollabSource,
  type GroupCollabConfig,
} from './peer-collab-types.js'
import { isGroupEnabled } from './router.js'
import {
  DEFAULT_NEW_GROUP_CONVERSATION_CONFIG,
  LarkGroupConfigSchema,
  expandWorkingDir,
  leafDirectoryName,
  type GroupReplyMode,
  type GroupSessionMode,
  type LarkBotConfig,
  type LarkGroupConfig,
} from './types.js'

export type TeamPeerBotProfile = Pick<
  LarkBotConfig,
  'id' | 'name' | 'larkAppId' | 'enabled' | 'role'
>

export interface AutoLocalCollabPeerInput {
  readonly id: string
  readonly name: string
  readonly larkAppId: string
  readonly roleSummary?: string
}

export interface ResolveEffectiveGroupInput {
  readonly bot: LarkBotConfig
  readonly rawGroup?: LarkGroupConfig
  readonly chatId: string
  readonly chatName?: string
  readonly team?: CollabTeamConfig
  readonly binding?: CollabTeamGroupBinding
  readonly teamBotsById?: ReadonlyMap<string, TeamPeerBotProfile>
  readonly inChatBotIds?: ReadonlySet<string>
  readonly selfBotOpenId?: string
  readonly localPeerBotsInChat?: readonly AutoLocalCollabPeerInput[]
  readonly resolvedLocalPeerOpenIds?: Readonly<Record<string, string>>
}

export interface EffectiveGroupInspection {
  readonly managed: boolean
  readonly unmanagedReason?: UnmanagedTeamReason
  readonly teamId?: string
  readonly teamName?: string
  readonly memberId?: string
  readonly roleName: string
  readonly isCoordinator: boolean
  readonly inChat: boolean
  readonly workingDir: string
  readonly workspaceName: string
  readonly workingDirSource: ConfigValueSource
  readonly runtimeSource: ConfigValueSource
  readonly effectiveRuntime: EffectiveAgentRuntime
  readonly tierRoutingSuppressed: boolean
  readonly replyMode: GroupReplyMode
  readonly replyModeSource: ConfigValueSource
  readonly sessionMode: GroupSessionMode
  readonly sessionModeSource: ConfigValueSource
  readonly maxHops: number
  readonly multiMentionWaitSec: number
  readonly collabEnabled: boolean
  readonly collabSource: EffectiveCollabSource
  readonly collabPeerCount: number
  readonly activePeerBotIds: readonly string[]
  readonly missingPeerBotIds: readonly string[]
  readonly disabledPeerBotIds: readonly string[]
  readonly roleOverriddenByBotGroup: boolean
  readonly layers: readonly EffectiveRoleLayer[]
  readonly warnings: readonly string[]
}

export interface ResolveEffectiveGroupResult {
  readonly group: LarkGroupConfig | undefined
  readonly inspection: EffectiveGroupInspection
}

function countUniqueBotIds(members: readonly CollabTeamMember[]): number {
  const unique = new Set<string>()
  for (const m of members) {
    const id = m.botId.trim()
    if (id) unique.add(id)
  }
  return unique.size
}

function createSyntheticBaseGroup(
  bot: LarkBotConfig,
  chatId: string,
  chatName?: string,
): LarkGroupConfig {
  return LarkGroupConfigSchema.parse({
    ...DEFAULT_NEW_GROUP_CONVERSATION_CONFIG,
    key: buildGroupKey(bot.id, chatId),
    botId: bot.id,
    chatId,
    chatName: chatName?.trim() || '',
    enabled: bot.groupAccessMode === 'all_joined',
  })
}

function isPlaceholderOpenId(openId: string | undefined): boolean {
  const clean = openId?.trim() ?? ''
  return !clean || clean.startsWith('local:')
}

function extractPlaceholderLocalBotId(openId: string | undefined): string {
  const clean = openId?.trim() ?? ''
  return clean.startsWith('local:') ? clean.slice('local:'.length).trim() : ''
}

function buildDisabledCollab(base: GroupCollabConfig): GroupCollabConfig {
  return {
    enabled: false,
    autoLocalPeers: base.autoLocalPeers !== false,
    excludedLocalBotIds: [...(base.excludedLocalBotIds ?? [])],
    peers: [],
    coordinatorOpenId: '',
    maxHops: base.maxHops,
    multiMentionWaitSec: base.multiMentionWaitSec,
  }
}

interface UnmanagedCollabResolution {
  readonly group: LarkGroupConfig | undefined
  readonly collab: GroupCollabConfig
  readonly collabSource: EffectiveCollabSource
}

function collectExplicitUnmanagedPeers(params: {
  readonly bot: LarkBotConfig
  readonly rawPeers: readonly CollabPeerEntry[]
  readonly initialCoordinatorOpenId: string
  readonly selfOpenId: string
  readonly localById: ReadonlyMap<string, AutoLocalCollabPeerInput>
  readonly localByAppId: ReadonlyMap<string, AutoLocalCollabPeerInput>
  readonly resolvedOpenIds: Readonly<Record<string, string>>
}): {
  readonly peers: CollabPeerEntry[]
  readonly seenOpenIds: Set<string>
  readonly seenLocalBotIds: Set<string>
  readonly seenAppIds: Set<string>
  readonly coordinatorOpenId: string
  readonly hasExternalPeer: boolean
} {
  const { bot, rawPeers, selfOpenId, localById, localByAppId, resolvedOpenIds } = params
  const selfAppId = bot.larkAppId.trim()
  let coordinatorOpenId = params.initialCoordinatorOpenId
  const peers: CollabPeerEntry[] = []
  const seenOpenIds = new Set<string>()
  const seenLocalBotIds = new Set<string>()
  const seenAppIds = new Set<string>()
  let hasExternalPeer = false

  for (const peer of rawPeers) {
    const rawOpenId = peer.openId.trim()
    const rawAppId = peer.larkAppId.trim()
    const inferredLocalId =
      peer.localBotId.trim() ||
      extractPlaceholderLocalBotId(rawOpenId) ||
      (rawAppId ? localByAppId.get(rawAppId)?.id.trim() ?? '' : '')
    if (
      inferredLocalId === bot.id ||
      (rawAppId && selfAppId && rawAppId === selfAppId) ||
      (selfOpenId && rawOpenId === selfOpenId)
    ) {
      continue
    }

    const cachedOpenId = inferredLocalId ? resolvedOpenIds[inferredLocalId]?.trim() : undefined
    const effectiveOpenId =
      inferredLocalId && isPlaceholderOpenId(rawOpenId) && cachedOpenId && !isPlaceholderOpenId(cachedOpenId)
        ? cachedOpenId
        : rawOpenId || (inferredLocalId ? `local:${inferredLocalId}` : '')
    if (!effectiveOpenId) continue

    if (coordinatorOpenId && rawOpenId && coordinatorOpenId === rawOpenId && effectiveOpenId !== rawOpenId) {
      coordinatorOpenId = effectiveOpenId
    }
    if (seenOpenIds.has(effectiveOpenId)) continue
    if (inferredLocalId && seenLocalBotIds.has(inferredLocalId)) continue
    if (rawAppId && seenAppIds.has(rawAppId)) continue

    seenOpenIds.add(effectiveOpenId)
    if (inferredLocalId) seenLocalBotIds.add(inferredLocalId)
    if (rawAppId) seenAppIds.add(rawAppId)
    if (!inferredLocalId) hasExternalPeer = true

    const fallbackAppId = inferredLocalId ? localById.get(inferredLocalId)?.larkAppId.trim() ?? '' : ''
    peers.push({
      ...peer,
      openId: effectiveOpenId,
      larkAppId: rawAppId || fallbackAppId,
      localBotId: inferredLocalId,
    })
  }

  return { peers, seenOpenIds, seenLocalBotIds, seenAppIds, coordinatorOpenId, hasExternalPeer }
}

function collectActiveManagedTeamBotIds(
  reason: UnmanagedTeamReason,
  team: CollabTeamConfig | undefined,
  binding: CollabTeamGroupBinding | undefined,
): ReadonlySet<string> {
  const botIds = new Set<string>()
  if (
    reason !== 'not_team_member' ||
    !binding?.enabled ||
    !team ||
    countUniqueBotIds(team.members) < MIN_ACTIVE_COLLAB_TEAM_MEMBERS
  ) {
    return botIds
  }
  for (const member of team.members) {
    const id = member.botId.trim()
    if (id) botIds.add(id)
  }
  return botIds
}

function appendAutoLocalPeers(params: {
  readonly bot: LarkBotConfig
  readonly localPeers: readonly AutoLocalCollabPeerInput[]
  readonly excludedSet: ReadonlySet<string>
  readonly activeManagedTeamBotIds: ReadonlySet<string>
  readonly resolvedOpenIds: Readonly<Record<string, string>>
  readonly seenOpenIds: Set<string>
  readonly seenLocalBotIds: Set<string>
  readonly seenAppIds: Set<string>
  readonly targetPeers: CollabPeerEntry[]
}): boolean {
  const {
    bot,
    localPeers,
    excludedSet,
    activeManagedTeamBotIds,
    resolvedOpenIds,
    seenOpenIds,
    seenLocalBotIds,
    seenAppIds,
    targetPeers,
  } = params
  const selfAppId = bot.larkAppId.trim()
  let addedAny = false

  for (const lp of localPeers) {
    const peerId = lp.id.trim()
    if (!peerId || peerId === bot.id) continue
    if (excludedSet.has(peerId) || activeManagedTeamBotIds.has(peerId)) continue
    const peerAppId = lp.larkAppId.trim()
    if (peerAppId && selfAppId && peerAppId === selfAppId) continue

    const cachedOpenId = resolvedOpenIds[peerId]?.trim()
    const openId =
      cachedOpenId && !isPlaceholderOpenId(cachedOpenId) ? cachedOpenId : `local:${peerId}`
    if (
      seenLocalBotIds.has(peerId) ||
      (peerAppId && seenAppIds.has(peerAppId)) ||
      seenOpenIds.has(openId)
    ) {
      continue
    }

    seenLocalBotIds.add(peerId)
    if (peerAppId) seenAppIds.add(peerAppId)
    seenOpenIds.add(openId)
    addedAny = true
    targetPeers.push({
      openId,
      larkAppId: peerAppId,
      localBotId: peerId,
      name: lp.name.trim() || peerId,
      roleSummary: lp.roleSummary?.trim() || '',
      allowHandoff: true,
      allowAsk: true,
    })
  }

  return addedAny
}

function healPlaceholderCoordinatorOpenId(
  coordinatorOpenId: string,
  selfBotId: string,
  selfOpenId: string,
  resolvedOpenIds: Readonly<Record<string, string>>,
): string {
  const placeholderBotId = extractPlaceholderLocalBotId(coordinatorOpenId)
  if (!placeholderBotId) return coordinatorOpenId
  if (placeholderBotId === selfBotId && selfOpenId && !isPlaceholderOpenId(selfOpenId)) {
    return selfOpenId
  }
  const resolvedCoord = resolvedOpenIds[placeholderBotId]?.trim()
  return resolvedCoord && !isPlaceholderOpenId(resolvedCoord) ? resolvedCoord : coordinatorOpenId
}

function resolveUnmanagedCollab(
  input: ResolveEffectiveGroupInput,
  reason: UnmanagedTeamReason,
): UnmanagedCollabResolution {
  const { bot, rawGroup, chatId, chatName, team, binding, selfBotOpenId } = input
  const rawCollab = rawGroup?.collab ?? DEFAULT_GROUP_COLLAB_CONFIG

  if (!bot.enabled || !isGroupEnabled(bot, rawGroup)) {
    return { group: rawGroup, collab: buildDisabledCollab(rawCollab), collabSource: 'disabled' }
  }
  if (rawCollab.enabled === false) {
    const disabledCollab = buildDisabledCollab(rawCollab)
    return {
      group: rawGroup ? { ...rawGroup, collab: disabledCollab } : undefined,
      collab: disabledCollab,
      collabSource: 'disabled',
    }
  }

  const selfInChat = input.inChatBotIds ? input.inChatBotIds.has(bot.id) : true
  const suppressAutoLocal =
    !selfInChat || reason === 'binding_disabled' || reason === 'member_disabled_in_group'
  const allowAutoLocal = !suppressAutoLocal && rawCollab.autoLocalPeers !== false
  const localPeers = input.localPeerBotsInChat ?? []
  const resolvedOpenIds = input.resolvedLocalPeerOpenIds ?? {}
  const selfOpenId = selfBotOpenId?.trim() || ''
  const excludedSet = new Set(
    (rawCollab.excludedLocalBotIds ?? []).map((id) => id.trim()).filter(Boolean),
  )

  const localById = new Map<string, AutoLocalCollabPeerInput>()
  const localByAppId = new Map<string, AutoLocalCollabPeerInput>()
  for (const lp of localPeers) {
    const id = lp.id.trim()
    if (!id || id === bot.id) continue
    localById.set(id, lp)
    if (lp.larkAppId.trim()) localByAppId.set(lp.larkAppId.trim(), lp)
  }

  const explicit = collectExplicitUnmanagedPeers({
    bot,
    rawPeers: rawGroup?.collab?.peers ?? [],
    initialCoordinatorOpenId: rawCollab.coordinatorOpenId?.trim() || '',
    selfOpenId,
    localById,
    localByAppId,
    resolvedOpenIds,
  })

  const mergedPeers = [...explicit.peers]
  const hasAutoLocalPeer = allowAutoLocal
    ? appendAutoLocalPeers({
        bot,
        localPeers,
        excludedSet,
        activeManagedTeamBotIds: collectActiveManagedTeamBotIds(reason, team, binding),
        resolvedOpenIds,
        seenOpenIds: explicit.seenOpenIds,
        seenLocalBotIds: explicit.seenLocalBotIds,
        seenAppIds: explicit.seenAppIds,
        targetPeers: mergedPeers,
      })
    : false

  if (mergedPeers.length === 0) {
    const disabledCollab = buildDisabledCollab(rawCollab)
    return {
      group: rawGroup ? { ...rawGroup, collab: disabledCollab } : undefined,
      collab: disabledCollab,
      collabSource: 'disabled',
    }
  }

  const coordinatorOpenId = healPlaceholderCoordinatorOpenId(
    explicit.coordinatorOpenId,
    bot.id,
    selfOpenId,
    resolvedOpenIds,
  )
  const effectiveCollab: GroupCollabConfig = {
    enabled: true,
    autoLocalPeers: rawCollab.autoLocalPeers !== false,
    excludedLocalBotIds: [...(rawCollab.excludedLocalBotIds ?? [])],
    peers: mergedPeers,
    coordinatorOpenId,
    maxHops: rawCollab.maxHops,
    multiMentionWaitSec: rawCollab.multiMentionWaitSec,
  }
  const collabSource: EffectiveCollabSource =
    allowAutoLocal && hasAutoLocalPeer && !explicit.hasExternalPeer ? 'auto_local' : 'manual'
  const baseGroup = rawGroup ?? createSyntheticBaseGroup(bot, chatId, chatName)
  return {
    group: {
      ...baseGroup,
      chatName: baseGroup.chatName || chatName?.trim() || '',
      collab: effectiveCollab,
    },
    collab: effectiveCollab,
    collabSource,
  }
}

function resolveUnmanagedResult(
  input: ResolveEffectiveGroupInput,
  reason: UnmanagedTeamReason,
  selfMember?: CollabTeamMember,
): ResolveEffectiveGroupResult {
  const unmanagedCollab = resolveUnmanagedCollab(input, reason)
  return {
    group: unmanagedCollab.group,
    inspection: resolveUnmanagedInspection(input, reason, unmanagedCollab, selfMember),
  }
}

function resolveUnmanagedInspection(
  input: ResolveEffectiveGroupInput,
  reason: UnmanagedTeamReason,
  unmanagedCollab: UnmanagedCollabResolution,
  selfMember?: CollabTeamMember,
): EffectiveGroupInspection {
  const { bot, rawGroup, team, binding, inChatBotIds } = input
  const inChat = inChatBotIds ? inChatBotIds.has(bot.id) : true
  const effectiveRuntime = resolveEffectiveAgentRuntime(bot, rawGroup)
  const workingDir = resolveEffectiveWorkingDir(bot, rawGroup)
  const workspaceName = resolveEffectiveWorkspaceName(bot, rawGroup)
  const workingDirSource: ConfigValueSource = rawGroup?.workingDir?.trim() ? 'bot_group' : 'bot'
  const runtimeSource: ConfigValueSource = effectiveRuntime.source === 'group' ? 'bot_group' : 'bot'
  const replyMode: GroupReplyMode =
    rawGroup && rawGroup.replyMode !== 'inherit' ? rawGroup.replyMode : bot.groupReplyMode
  const replyModeSource: ConfigValueSource =
    rawGroup && rawGroup.replyMode !== 'inherit' ? 'bot_group' : 'bot'
  const sessionMode: GroupSessionMode =
    rawGroup && rawGroup.sessionMode !== 'inherit' ? rawGroup.sessionMode : bot.groupSessionMode
  const sessionModeSource: ConfigValueSource =
    rawGroup && rawGroup.sessionMode !== 'inherit' ? 'bot_group' : 'bot'

  const layers: EffectiveRoleLayer[] = []
  let roleName = ''
  let roleOverriddenByBotGroup = false

  if (
    rawGroup?.role?.mode === 'override' &&
    (rawGroup.role.name.trim() || rawGroup.role.systemPrompt.trim())
  ) {
    roleOverriddenByBotGroup = true
    roleName = rawGroup.role.name.trim()
    layers.push({
      src: 'bot_group',
      label: '单伙伴群角色覆盖',
      text: rawGroup.role.systemPrompt.trim() || `你的角色是：${roleName}`,
    })
  } else {
    const botActive =
      bot.role.enabled && Boolean(bot.role.systemPrompt.trim() || bot.role.name.trim())
    roleName = rawGroup?.role?.name?.trim() || (botActive ? bot.role.name.trim() : '')
    if (botActive) {
      layers.push({
        src: 'bot',
        label: `伙伴基础人设 · ${bot.name}`,
        text: bot.role.systemPrompt.trim() || `你的角色是：${bot.role.name.trim()}`,
      })
    }
    if (rawGroup?.role?.mode === 'append' && rawGroup.role.systemPrompt.trim()) {
      layers.push({
        src: 'bot_group',
        label: '单伙伴群角色追加',
        text: rawGroup.role.systemPrompt.trim(),
      })
    }
  }

  const collab = unmanagedCollab.collab
  const warnings: string[] = []
  if (reason === 'team_insufficient_members' && team) {
    warnings.push(`小队「${team.name}」有效成员不足 ${MIN_ACTIVE_COLLAB_TEAM_MEMBERS} 人，小队协作已自动暂停`)
  } else if (reason === 'binding_disabled' && team) {
    warnings.push(`小队「${team.name}」在本群已暂停协作`)
  } else if (reason === 'member_disabled_in_group' && team) {
    warnings.push(`该伙伴在本群已停用小队角色，当前沿用单伙伴配置`)
  }

  const tierRoutingSuppressed = Boolean(
    bot.router?.tierRouting?.enabled &&
      (!rawGroup?.router || rawGroup.router.mode === 'inherit') &&
      rawGroup?.runtimeMode === 'override',
  )

  return {
    managed: false,
    unmanagedReason: reason,
    ...(team ? { teamId: team.id, teamName: team.name } : binding ? { teamId: binding.teamId } : {}),
    ...(selfMember ? { memberId: selfMember.memberId } : {}),
    roleName,
    isCoordinator: false,
    inChat,
    workingDir,
    workspaceName,
    workingDirSource,
    runtimeSource,
    effectiveRuntime,
    tierRoutingSuppressed,
    replyMode,
    replyModeSource,
    sessionMode,
    sessionModeSource,
    maxHops: collab.maxHops,
    multiMentionWaitSec: collab.multiMentionWaitSec,
    collabEnabled: Boolean(collab.enabled && collab.peers.length > 0),
    collabSource: unmanagedCollab.collabSource,
    collabPeerCount: collab.enabled ? collab.peers.length : 0,
    activePeerBotIds: collab.enabled ? collab.peers.map((p) => p.localBotId).filter(Boolean) : [],
    missingPeerBotIds: [],
    disabledPeerBotIds: [],
    roleOverriddenByBotGroup,
    layers,
    warnings,
  }
}

function resolveWorkingDirAndWorkspace(
  bot: LarkBotConfig,
  rawGroup: LarkGroupConfig | undefined,
  team: CollabTeamConfig,
  binding: CollabTeamGroupBinding,
): {
  readonly groupWorkingDir: string
  readonly groupWorkspaceName: string
  readonly effectiveWorkingDir: string
  readonly effectiveWorkspaceName: string
  readonly source: ConfigValueSource
} {
  const rawDir = rawGroup?.workingDir?.trim() ?? ''
  const bindingDir = binding.workingDir.trim()
  const teamDir = team.defaultWorkingDir.trim()
  const botDir = bot.defaultWorkingDir.trim()

  let chosenRawDir = botDir
  let groupWorkingDir = ''
  let source: ConfigValueSource = 'bot'

  if (rawDir) {
    chosenRawDir = rawDir
    groupWorkingDir = rawDir
    source = 'bot_group'
  } else if (bindingDir) {
    chosenRawDir = bindingDir
    groupWorkingDir = bindingDir
    source = 'team_group'
  } else if (teamDir) {
    chosenRawDir = teamDir
    groupWorkingDir = teamDir
    source = 'team'
  }

  const effectiveWorkingDir = expandWorkingDir(chosenRawDir) || chosenRawDir
  const rawWs = rawGroup?.workspaceName?.trim() ?? ''
  const bindingWs = binding.workspaceName.trim()
  const teamWs = team.defaultWorkspaceName.trim()
  const botWs = bot.workspaceName.trim()

  let groupWorkspaceName = ''
  let effectiveWorkspaceName = ''

  if (source === 'bot_group') {
    groupWorkspaceName = rawWs
    effectiveWorkspaceName =
      rawWs || leafDirectoryName(effectiveWorkingDir) || botWs || bot.name.trim()
  } else if (source === 'team_group') {
    const derived = rawWs || bindingWs || leafDirectoryName(effectiveWorkingDir)
    groupWorkspaceName = derived
    effectiveWorkspaceName = derived || botWs || bot.name.trim()
  } else if (source === 'team') {
    const derived = rawWs || bindingWs || teamWs || leafDirectoryName(effectiveWorkingDir)
    groupWorkspaceName = derived
    effectiveWorkspaceName = derived || botWs || bot.name.trim()
  } else {
    groupWorkspaceName = rawWs || bindingWs || teamWs
    effectiveWorkspaceName =
      groupWorkspaceName || botWs || leafDirectoryName(effectiveWorkingDir) || bot.name.trim()
  }

  return {
    groupWorkingDir,
    groupWorkspaceName,
    effectiveWorkingDir,
    effectiveWorkspaceName,
    source,
  }
}

function resolveManagedRuntime(
  bot: LarkBotConfig,
  rawGroup: LarkGroupConfig | undefined,
  selfMember: CollabTeamMember,
  selfOverride: CollabTeamMemberGroupOverride | undefined,
): {
  readonly runtimeMode: 'inherit' | 'override'
  readonly agentPreset: string
  readonly runtimeProfileId: string
  readonly model: string
  readonly reasoningEffort: string
  readonly source: ConfigValueSource
} {
  if (rawGroup?.runtimeMode === 'override') {
    return {
      runtimeMode: 'override',
      agentPreset: rawGroup.agentPreset,
      runtimeProfileId: rawGroup.runtimeProfileId,
      model: rawGroup.model,
      reasoningEffort: rawGroup.reasoningEffort,
      source: 'bot_group',
    }
  }

  const applyOverride = (
    ov: CollabTeamRuntimeOverride,
    source: ConfigValueSource,
  ) => ({
    runtimeMode: 'override' as const,
    agentPreset: ov.agentPreset?.trim() ?? '',
    runtimeProfileId: ov.runtimeProfileId?.trim() ?? '',
    model: ov.model?.trim() ?? '',
    reasoningEffort: ov.reasoningEffort?.trim() ?? '',
    source,
  })

  if (hasEffectiveRuntimeOverride(selfOverride?.runtimeOverride)) {
    return applyOverride(selfOverride.runtimeOverride, 'team_group')
  }
  if (hasEffectiveRuntimeOverride(selfMember.runtimeOverride)) {
    return applyOverride(selfMember.runtimeOverride, 'team')
  }
  return {
    runtimeMode: 'inherit',
    agentPreset: '',
    runtimeProfileId: '',
    model: '',
    reasoningEffort: '',
    source: 'bot',
  }
}

function resolveManagedRole(input: {
  readonly bot: LarkBotConfig
  readonly rawGroup?: LarkGroupConfig
  readonly chatId: string
  readonly chatName?: string
  readonly team: CollabTeamConfig
  readonly binding: CollabTeamGroupBinding
  readonly selfMember: CollabTeamMember
  readonly selfOverride?: CollabTeamMemberGroupOverride
}): {
  readonly roleName: string
  readonly roleConfig: LarkGroupConfig['role']
  readonly layers: readonly EffectiveRoleLayer[]
  readonly roleOverriddenByBotGroup: boolean
} {
  const { bot, rawGroup, chatId, chatName, team, binding, selfMember, selfOverride } = input

  if (
    rawGroup?.role?.mode === 'override' &&
    (rawGroup.role.name.trim() || rawGroup.role.systemPrompt.trim())
  ) {
    const title = rawGroup.role.name.trim()
    const body = rawGroup.role.systemPrompt.trim()
    return {
      roleName: title,
      roleConfig: {
        ...rawGroup.role,
        mode: 'override',
        name: title,
        systemPrompt: body,
      },
      layers: [
        {
          src: 'bot_group',
          label: '单伙伴特例覆盖（忽略小队与伙伴人设）',
          text: body || `你的角色是：${title}`,
        },
      ],
      roleOverriddenByBotGroup: true,
    }
  }

  const botActive =
    bot.role.enabled && Boolean(bot.role.systemPrompt.trim() || bot.role.name.trim())
  const roleName =
    rawGroup?.role?.name?.trim() ||
    selfOverride?.roleName?.trim() ||
    selfMember.roleName.trim() ||
    (botActive ? bot.role.name.trim() : '')

  const layers: EffectiveRoleLayer[] = []

  // Layer 1: Bot base persona (only when member chooses `append` and bot.role.enabled)
  if (selfMember.roleInheritanceMode === 'append' && botActive) {
    const botText = bot.role.systemPrompt.trim() || `你的角色是：${bot.role.name.trim()}`
    layers.push({
      src: 'bot',
      label: `伙伴基础人设 · ${bot.name}`,
      text: botText,
    })
  }

  // Layer 2: Team shared charter & role prompt (or per-group member role override/append)
  if (team.sharedPrompt.trim()) {
    layers.push({
      src: 'team',
      label: `小队公共章程 · ${team.name}`,
      text: team.sharedPrompt.trim(),
    })
  }

  const groupMemberPrompt = selfOverride?.rolePrompt?.trim() ?? ''
  if (selfOverride?.roleMode === 'override' && groupMemberPrompt) {
    layers.push({
      src: 'group',
      label: '本群角色覆盖（替换小队角色）',
      text: groupMemberPrompt,
    })
  } else {
    if (selfMember.rolePrompt.trim()) {
      const displayRole = selfOverride?.roleName?.trim() || selfMember.roleName.trim() || bot.name
      layers.push({
        src: 'team',
        label: `小队角色设定 · ${displayRole}`,
        text: selfMember.rolePrompt.trim(),
      })
    }
    if (selfOverride?.roleMode === 'append' && groupMemberPrompt) {
      layers.push({
        src: 'group',
        label: '本群成员微调追加',
        text: groupMemberPrompt,
      })
    }
  }

  // Layer 3: Group-level shared charter
  if (binding.sharedPrompt.trim()) {
    layers.push({
      src: 'group',
      label: `本群公共约定 · ${chatName?.trim() || chatId}`,
      text: binding.sharedPrompt.trim(),
    })
  }

  // Layer 4: Per-bot single-group append escape hatch
  if (rawGroup?.role?.mode === 'append' && rawGroup.role.systemPrompt.trim()) {
    layers.push({
      src: 'bot_group',
      label: '单伙伴特例追加',
      text: rawGroup.role.systemPrompt.trim(),
    })
  }

  const joinedBody = layers.map((l) => l.text).join('\n\n')
  return {
    roleName,
    roleConfig: {
      mode: 'override',
      name: joinedBody || roleName ? roleName : '',
      systemPrompt: joinedBody,
    },
    layers,
    roleOverriddenByBotGroup: false,
  }
}

function resolveManagedCollab(input: {
  readonly bot: LarkBotConfig
  readonly team: CollabTeamConfig
  readonly binding: CollabTeamGroupBinding
  readonly teamBotsById?: ReadonlyMap<string, TeamPeerBotProfile>
  readonly inChatBotIds?: ReadonlySet<string>
  readonly selfBotOpenId?: string
}): {
  readonly collab: GroupCollabConfig
  readonly isCoordinator: boolean
  readonly activePeerBotIds: readonly string[]
  readonly missingPeerBotIds: readonly string[]
  readonly disabledPeerBotIds: readonly string[]
} {
  const { bot, team, binding, teamBotsById, inChatBotIds, selfBotOpenId } = input
  const resolvedMapForViewer = binding.resolvedPeerOpenIds[bot.id] ?? {}

  const peers: CollabPeerEntry[] = []
  const seenOpenIds = new Set<string>()
  const seenBotIds = new Set<string>()
  const activePeerBotIds: string[] = []
  const missingPeerBotIds: string[] = []
  const disabledPeerBotIds: string[] = []

  const isBotInChat = (botId: string): boolean => (inChatBotIds ? inChatBotIds.has(botId) : true)

  for (const member of team.members) {
    if (member.botId === bot.id) continue
    if (seenBotIds.has(member.botId)) continue
    seenBotIds.add(member.botId)

    const memberOv = binding.memberOverrides[member.memberId]
    if (memberOv?.enabled === false) {
      disabledPeerBotIds.push(member.botId)
      continue
    }
    if (!isBotInChat(member.botId)) {
      missingPeerBotIds.push(member.botId)
      continue
    }

    const peerBot = teamBotsById?.get(member.botId)
    const openId = resolvedMapForViewer[member.botId]?.trim() || `local:${member.botId}`
    seenOpenIds.add(openId)
    activePeerBotIds.push(member.botId)

    const effectivePeerRoleName = memberOv?.roleName?.trim() || member.roleName.trim()
    peers.push({
      openId,
      larkAppId: peerBot?.larkAppId ?? '',
      localBotId: member.botId,
      name: peerBot?.name ?? member.botId,
      roleSummary: member.roleSummary.trim() || effectivePeerRoleName,
      allowHandoff: member.allowHandoff !== false,
      allowAsk: member.allowAsk !== false,
    })
  }

  for (const ext of binding.externalPeers) {
    const cleanOpenId = ext.openId.trim()
    if (!cleanOpenId || seenOpenIds.has(cleanOpenId)) continue
    if (ext.localBotId && (ext.localBotId === bot.id || seenBotIds.has(ext.localBotId))) continue
    seenOpenIds.add(cleanOpenId)
    peers.push({ ...ext, openId: cleanOpenId })
  }

  const effectiveCoordMemberId =
    binding.coordinatorMemberId.trim() ||
    team.coordinatorMemberId.trim() ||
    team.members[0]?.memberId ||
    ''
  const coordMember = team.members.find((m) => m.memberId === effectiveCoordMemberId)
  const coordActiveInGroup = Boolean(
    coordMember &&
      binding.memberOverrides[coordMember.memberId]?.enabled !== false &&
      isBotInChat(coordMember.botId),
  )

  let isCoordinator = false
  let coordinatorOpenId = ''
  if (coordMember && coordActiveInGroup) {
    if (coordMember.botId === bot.id) {
      isCoordinator = true
      coordinatorOpenId = selfBotOpenId?.trim() || `local:${bot.id}`
    } else {
      coordinatorOpenId =
        resolvedMapForViewer[coordMember.botId]?.trim() || `local:${coordMember.botId}`
    }
  }

  const maxHops =
    binding.maxHops !== undefined && binding.maxHops > 0 ? binding.maxHops : team.maxHops
  const multiMentionWaitSec =
    binding.multiMentionWaitSec !== undefined && binding.multiMentionWaitSec > 0
      ? binding.multiMentionWaitSec
      : team.multiMentionWaitSec

  return {
    collab: {
      enabled: peers.length >= 1,
      autoLocalPeers: false,
      excludedLocalBotIds: [],
      peers,
      coordinatorOpenId,
      maxHops,
      multiMentionWaitSec,
    },
    isCoordinator,
    activePeerBotIds,
    missingPeerBotIds,
    disabledPeerBotIds,
  }
}

/**
 * Pure SSOT four-layer inheritance resolver:
 * Bot base -> Team charter & role -> Team-in-group binding -> Per-bot group escape hatch.
 * Never mutates `rawGroup` or `bot`.
 */
export function resolveEffectiveGroupConfig(
  input: ResolveEffectiveGroupInput,
): ResolveEffectiveGroupResult {
  const { bot, rawGroup, chatId, chatName, team, binding, teamBotsById, inChatBotIds, selfBotOpenId } =
    input

  if (!binding || !team) {
    return resolveUnmanagedResult(input, 'no_binding')
  }
  if (!binding.enabled) {
    const selfMember = team.members.find((m) => m.botId === bot.id)
    return resolveUnmanagedResult(input, 'binding_disabled', selfMember)
  }
  if (countUniqueBotIds(team.members) < MIN_ACTIVE_COLLAB_TEAM_MEMBERS) {
    const selfMember = team.members.find((m) => m.botId === bot.id)
    return resolveUnmanagedResult(input, 'team_insufficient_members', selfMember)
  }

  const selfMember = team.members.find((m) => m.botId === bot.id)
  if (!selfMember) {
    return resolveUnmanagedResult(input, 'not_team_member')
  }

  const selfOverride = binding.memberOverrides[selfMember.memberId]
  if (selfOverride?.enabled === false) {
    return resolveUnmanagedResult(input, 'member_disabled_in_group', selfMember)
  }

  const baseGroup = rawGroup ?? createSyntheticBaseGroup(bot, chatId, chatName)

  // 1. Working directory & workspace name
  const dirRes = resolveWorkingDirAndWorkspace(bot, rawGroup, team, binding)

  // 2. Runtime / model override
  const runtimeRes = resolveManagedRuntime(bot, rawGroup, selfMember, selfOverride)

  // 3. Reply mode & session mode
  const hasBotGroupReply = Boolean(rawGroup && rawGroup.replyMode !== 'inherit')
  const effectiveGroupReplyField: LarkGroupConfig['replyMode'] = hasBotGroupReply
    ? rawGroup!.replyMode
    : binding.replyModeOverride !== 'inherit'
      ? binding.replyModeOverride
      : 'inherit'
  const effectiveReplyMode: GroupReplyMode =
    effectiveGroupReplyField !== 'inherit' ? effectiveGroupReplyField : bot.groupReplyMode
  const replyModeSource: ConfigValueSource = hasBotGroupReply
    ? 'bot_group'
    : binding.replyModeOverride !== 'inherit'
      ? 'team_group'
      : 'bot'

  const hasBotGroupSession = Boolean(rawGroup && rawGroup.sessionMode !== 'inherit')
  const effectiveGroupSessionField: LarkGroupConfig['sessionMode'] = hasBotGroupSession
    ? rawGroup!.sessionMode
    : binding.sessionModeOverride !== 'inherit'
      ? binding.sessionModeOverride
      : 'inherit'
  const effectiveSessionMode: GroupSessionMode =
    effectiveGroupSessionField !== 'inherit' ? effectiveGroupSessionField : bot.groupSessionMode
  const sessionModeSource: ConfigValueSource = hasBotGroupSession
    ? 'bot_group'
    : binding.sessionModeOverride !== 'inherit'
      ? 'team_group'
      : 'bot'

  // 4. <role> four-layer synthesis
  const roleRes = resolveManagedRole({
    bot,
    ...(rawGroup ? { rawGroup } : {}),
    chatId,
    ...(chatName ? { chatName } : {}),
    team,
    binding,
    selfMember,
    ...(selfOverride ? { selfOverride } : {}),
  })

  // 5. Mutually exclusive managed collab
  const collabRes = resolveManagedCollab({
    bot,
    team,
    binding,
    ...(teamBotsById ? { teamBotsById } : {}),
    ...(inChatBotIds ? { inChatBotIds } : {}),
    ...(selfBotOpenId ? { selfBotOpenId } : {}),
  })

  // 6. Compose derived effective LarkGroupConfig (preserving bot-group owned fields: enabled, listener, router, cards, etc.)
  const derivedGroup: LarkGroupConfig = {
    ...baseGroup,
    chatName: baseGroup.chatName || chatName?.trim() || '',
    workingDir: dirRes.groupWorkingDir,
    workspaceName: dirRes.groupWorkspaceName,
    runtimeMode: runtimeRes.runtimeMode,
    agentPreset: runtimeRes.agentPreset,
    runtimeProfileId: runtimeRes.runtimeProfileId,
    model: runtimeRes.model,
    reasoningEffort: runtimeRes.reasoningEffort,
    replyMode: effectiveGroupReplyField,
    sessionMode: effectiveGroupSessionField,
    role: roleRes.roleConfig,
    collab: collabRes.collab,
  }

  const effectiveRuntime = resolveEffectiveAgentRuntime(bot, derivedGroup)
  const tierRoutingSuppressed = Boolean(
    bot.router?.tierRouting?.enabled &&
      derivedGroup.router.mode === 'inherit' &&
      derivedGroup.runtimeMode === 'override',
  )

  const selfInChat = inChatBotIds ? inChatBotIds.has(bot.id) : true
  const warnings: string[] = []
  if (!selfInChat) {
    warnings.push(`「${bot.name}」尚未拉入本群，拉入并同步群聊后自动激活协作`)
  }
  if (collabRes.missingPeerBotIds.length > 0) {
    const names = collabRes.missingPeerBotIds
      .map((id) => teamBotsById?.get(id)?.name ?? id)
      .join('、')
    warnings.push(`${collabRes.missingPeerBotIds.length} 位队友尚未入群（${names}），已自动从生效白名单跳过`)
  }
  if (!collabRes.collab.enabled) {
    warnings.push('本群暂无其他已入群且启用的协作队友，多智能体协作暂未激活')
  }
  if (roleRes.roleOverriddenByBotGroup) {
    warnings.push('已启用单伙伴群角色强覆盖，当前忽略小队公共章程与小队角色提示词')
  }

  return {
    group: derivedGroup,
    inspection: {
      managed: true,
      teamId: team.id,
      teamName: team.name,
      memberId: selfMember.memberId,
      roleName: roleRes.roleName,
      isCoordinator: collabRes.isCoordinator,
      inChat: selfInChat,
      workingDir: dirRes.effectiveWorkingDir,
      workspaceName: dirRes.effectiveWorkspaceName,
      workingDirSource: dirRes.source,
      runtimeSource: runtimeRes.source,
      effectiveRuntime,
      tierRoutingSuppressed,
      replyMode: effectiveReplyMode,
      replyModeSource,
      sessionMode: effectiveSessionMode,
      sessionModeSource,
      maxHops: collabRes.collab.maxHops,
      multiMentionWaitSec: collabRes.collab.multiMentionWaitSec,
      collabEnabled: collabRes.collab.enabled,
      collabSource: collabRes.collab.enabled ? 'team' : 'disabled',
      collabPeerCount: collabRes.collab.enabled ? collabRes.collab.peers.length : 0,
      activePeerBotIds: collabRes.activePeerBotIds,
      missingPeerBotIds: collabRes.missingPeerBotIds,
      disabledPeerBotIds: collabRes.disabledPeerBotIds,
      roleOverriddenByBotGroup: roleRes.roleOverriddenByBotGroup,
      layers: roleRes.layers,
      warnings,
    },
  }
}

export function inspectEffectiveGroupConfig(
  input: ResolveEffectiveGroupInput,
): EffectiveGroupInspection {
  return resolveEffectiveGroupConfig(input).inspection
}
