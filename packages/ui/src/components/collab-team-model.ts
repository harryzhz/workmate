import type {
  BotRecord,
  CollabPeerEntry,
  CollabTeamMemberMode,
  CollabTeamRoleTemplate,
  CollabTeamTemplate,
  CreateCollabTeamInput,
  CreateCollabTeamMemberInput,
  GroupCollabCandidate,
  GroupCollabConfig,
} from '../types.js'

export const MIN_COLLAB_HOPS = 1
export const MAX_COLLAB_HOPS = 200
export const DEFAULT_TEAM_MAX_HOPS = 30

export function clampCollabMaxHops(value: number, fallback = DEFAULT_TEAM_MAX_HOPS): number {
  const hops = Number.isFinite(value) ? value : fallback
  return Math.min(MAX_COLLAB_HOPS, Math.max(MIN_COLLAB_HOPS, Math.floor(hops)))
}

export interface TeamMemberDraft {
  readonly roleKey: string
  readonly nameSuffix: string
  readonly roleName: string
  readonly mode: CollabTeamMemberMode
  readonly existingBotId: string
  readonly name: string
  readonly nameEdited: boolean
  readonly description: string
  readonly roleSummary: string
  readonly systemPrompt: string
  readonly isCoordinator: boolean
}

export interface ApplyCollabTemplateDraftResult {
  readonly config: GroupCollabConfig
  readonly matchedCount: number
  readonly totalOtherRoles: number
  readonly coordinatorName?: string
}

export function formatTeamMemberName(prefix: string, suffix: string): string {
  const cleanPrefix = prefix.trim()
  const cleanSuffix = suffix.trim()
  if (!cleanPrefix) return cleanSuffix
  if (!cleanSuffix) return cleanPrefix
  return `${cleanPrefix} · ${cleanSuffix}`
}

function roleMatchScore(name: string, role: CollabTeamRoleTemplate): number {
  const lower = name.trim().toLowerCase()
  if (!lower) return 0
  if (lower.includes(role.key.toLowerCase()) || lower.includes(role.nameSuffix.toLowerCase())) {
    return 3
  }
  for (const kw of role.matchKeywords) {
    if (lower.includes(kw.toLowerCase())) return 2
  }
  return 0
}

export function applyCollabTeamTemplateToDraft(input: {
  readonly template: CollabTeamTemplate
  readonly currentConfig: GroupCollabConfig
  readonly selfBot?: { readonly name: string; readonly openId?: string }
  readonly candidates: readonly GroupCollabCandidate[]
}): ApplyCollabTemplateDraftResult {
  const { template, currentConfig, selfBot, candidates } = input
  const roles = template.roles
  let selfRoleIndex = roles.findIndex((r) => r.isCoordinator)
  if (selfRoleIndex < 0) selfRoleIndex = 0

  if (selfBot?.name) {
    let bestScore = 0
    for (let i = 0; i < roles.length; i += 1) {
      const score = roleMatchScore(selfBot.name, roles[i]!)
      if (score > bestScore) {
        bestScore = score
        selfRoleIndex = i
      }
    }
  }

  const remainingRoles = roles.filter((_, idx) => idx !== selfRoleIndex)
  const usedOpenIds = new Set<string>()
  const assigned = new Map<string, GroupCollabCandidate>()

  for (const role of remainingRoles) {
    let bestCand: GroupCollabCandidate | undefined
    let bestScore = 0
    for (const cand of candidates) {
      if (usedOpenIds.has(cand.openId)) continue
      const score = roleMatchScore(cand.name, role)
      if (score > bestScore) {
        bestScore = score
        bestCand = cand
      }
    }
    if (bestCand && bestScore > 0) {
      usedOpenIds.add(bestCand.openId)
      assigned.set(role.key, bestCand)
    }
  }

  const unmatchedCandidates = [
    ...candidates.filter((c) => !usedOpenIds.has(c.openId) && c.isLocal !== false),
    ...candidates.filter((c) => !usedOpenIds.has(c.openId) && c.isLocal === false),
  ]
  for (const role of remainingRoles) {
    if (assigned.has(role.key)) continue
    const nextCand = unmatchedCandidates.shift()
    if (!nextCand) break
    usedOpenIds.add(nextCand.openId)
    assigned.set(role.key, nextCand)
  }

  const peers: CollabPeerEntry[] = []
  let coordinatorOpenId: string | undefined
  let coordinatorName: string | undefined

  const selfRole = roles[selfRoleIndex]
  if (selfRole?.isCoordinator && selfBot?.openId?.trim()) {
    coordinatorOpenId = selfBot.openId.trim()
    coordinatorName = selfBot.name
  }

  for (const role of remainingRoles) {
    const cand = assigned.get(role.key)
    if (!cand) continue
    peers.push({
      openId: cand.openId,
      name: cand.name,
      ...(cand.larkAppId ? { larkAppId: cand.larkAppId } : {}),
      ...(cand.localBotId ? { localBotId: cand.localBotId } : {}),
      roleSummary: role.roleSummary,
      allowHandoff: true,
      allowAsk: true,
    })
    if (role.isCoordinator && !coordinatorOpenId) {
      coordinatorOpenId = cand.openId
      coordinatorName = cand.name
    }
  }

  const assignedLocalBotIds = new Set(
    peers.map((p) => p.localBotId?.trim() ?? '').filter(Boolean),
  )
  const nextExcludedLocalBotIds = (currentConfig.excludedLocalBotIds ?? []).filter(
    (id) => !assignedLocalBotIds.has(id.trim()),
  )

  return {
    config: {
      ...currentConfig,
      enabled: true,
      excludedLocalBotIds: nextExcludedLocalBotIds,
      maxHops: template.defaultMaxHops,
      multiMentionWaitSec: template.defaultMultiMentionWaitSec,
      ...(coordinatorOpenId ? { coordinatorOpenId } : { coordinatorOpenId: undefined }),
      peers: peers.length > 0 ? peers : currentConfig.peers,
    },
    matchedCount: peers.length,
    totalOtherRoles: remainingRoles.length,
    ...(coordinatorName ? { coordinatorName } : {}),
  }
}

export function buildInitialTeamDraftMembers(
  template: CollabTeamTemplate,
  teamPrefix: string,
): TeamMemberDraft[] {
  return template.roles.map((role, idx) => ({
    roleKey: role.key,
    nameSuffix: role.nameSuffix,
    roleName: role.roleName,
    mode: 'auto_create',
    existingBotId: '',
    name: formatTeamMemberName(teamPrefix, role.nameSuffix),
    nameEdited: false,
    description: role.description,
    roleSummary: role.roleSummary,
    systemPrompt: role.systemPrompt,
    isCoordinator: role.isCoordinator === true || idx === 0 && !template.roles.some((r) => r.isCoordinator),
  }))
}

export function applyTeamPrefixToDraftMembers(
  members: readonly TeamMemberDraft[],
  teamPrefix: string,
): TeamMemberDraft[] {
  return members.map((m) =>
    m.mode === 'auto_create' && !m.nameEdited
      ? { ...m, name: formatTeamMemberName(teamPrefix, m.nameSuffix) }
      : m,
  )
}

export function switchMemberDraftSource(
  members: readonly TeamMemberDraft[],
  index: number,
  sourceValue: string,
  teamPrefix: string,
  bots: readonly BotRecord[],
): TeamMemberDraft[] {
  return members.map((m, i) => {
    if (i !== index) return m
    if (!sourceValue || sourceValue === '__auto_create__') {
      return {
        ...m,
        mode: 'auto_create',
        existingBotId: '',
        name: m.nameEdited ? m.name : formatTeamMemberName(teamPrefix, m.nameSuffix),
      }
    }
    const existing = bots.find((b) => b.id === sourceValue)
    return {
      ...m,
      mode: 'existing',
      existingBotId: sourceValue,
      name: existing?.name || m.name,
    }
  })
}

export function buildCreateCollabTeamPayload(input: {
  readonly template: CollabTeamTemplate
  readonly teamPrefix: string
  readonly maxHops?: number
  readonly defaultWorkingDir: string
  readonly agentPreset: string
  readonly runtimeProfileId: string
  readonly model: string
  readonly reasoningEffort: string
  readonly bindChatId: string
  readonly members: readonly TeamMemberDraft[]
}): CreateCollabTeamInput {
  const members: CreateCollabTeamMemberInput[] = input.members.map((m) => ({
    roleKey: m.roleKey,
    mode: m.mode,
    ...(m.mode === 'existing' && m.existingBotId ? { existingBotId: m.existingBotId } : {}),
    name: m.name.trim(),
    description: m.description,
    roleName: m.roleName,
    roleSummary: m.roleSummary.trim(),
    systemPrompt: m.systemPrompt,
    isCoordinator: m.isCoordinator,
    applyRoleToExisting: false,
  }))
  return {
    templateId: input.template.id,
    teamName: input.teamPrefix.trim() || input.template.name,
    ...(input.defaultWorkingDir.trim() ? { defaultWorkingDir: input.defaultWorkingDir.trim() } : {}),
    ...(input.agentPreset.trim() ? { agentPreset: input.agentPreset.trim() } : {}),
    ...(input.runtimeProfileId.trim() ? { runtimeProfileId: input.runtimeProfileId.trim() } : {}),
    ...(input.model.trim() ? { model: input.model.trim() } : {}),
    ...(input.reasoningEffort.trim() ? { reasoningEffort: input.reasoningEffort.trim() } : {}),
    maxHops: input.maxHops ?? input.template.defaultMaxHops,
    multiMentionWaitSec: input.template.defaultMultiMentionWaitSec,
    ...(input.bindChatId.trim() ? { bindChatId: input.bindChatId.trim() } : {}),
    members,
  }
}
