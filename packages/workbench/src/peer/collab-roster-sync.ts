import type {
  CollabPeerEntry,
  GroupCollabCandidate,
  GroupCollabConfig,
  LarkBotConfig,
  LarkBotStatus,
  LarkChatMember,
} from '@workmate/channel-lark'
import type { BotConnectionPool } from '../bot-connection-pool.js'
import type { LarkBridgeStore } from '../store.js'
import {
  PeerCollabError,
  findLocalBotByPeer,
  isPlaceholderLocalOpenId,
  resolveBotOpenIdInViewerMembers,
  summarizeBotRole,
  withTimeout,
} from './helpers.js'

export { summarizeBotRole }

const PROFILE_FETCH_TIMEOUT_MS = 2_000

export interface PeerRosterSyncDeps {
  readonly store: LarkBridgeStore
  readonly connections: BotConnectionPool
}

type CandidateSource = 'member' | 'existing_peer' | 'local_fallback'

interface CandidateLookupQuery {
  readonly openId: string
  readonly localBotId?: string
  readonly larkAppId?: string
  readonly matchNames?: readonly string[]
}

interface RawCandidateInput {
  readonly openId: string
  readonly name: string
  readonly larkAppId?: string
  readonly localBotId?: string
  readonly avatarUrl?: string
  readonly roleSummary?: string
  readonly matchNames?: readonly string[]
}

interface CandidateBuilderContext {
  readonly selfBotId: string
  readonly selfOpenId: string
  readonly selfAppId: string
  readonly statuses: readonly LarkBotStatus[]
  readonly bots: readonly LarkBotConfig[]
  readonly existingPeers: readonly CollabPeerEntry[]
  readonly autoEligibleLocalBotIds?: ReadonlySet<string>
  readonly localBotNameCounts: ReadonlyMap<string, number>
  readonly candidates: Map<string, GroupCollabCandidate>
}

interface SyncParticipant {
  readonly sourceOpenId: string
  readonly isSourceBot: boolean
  readonly entry: CollabPeerEntry
  readonly localBotId?: string
  readonly larkAppId?: string
}

function findMatchingPeerEntry(
  peers: readonly CollabPeerEntry[],
  query: {
    readonly openId?: string
    readonly localBotId?: string
    readonly larkAppId?: string
  },
): CollabPeerEntry | undefined {
  const cleanOpenId = query.openId?.trim() || ''
  if (cleanOpenId) {
    const byOpenId = peers.find((p) => p.openId.trim() === cleanOpenId)
    if (byOpenId) return byOpenId
  }
  const cleanLocalBotId = query.localBotId?.trim() || ''
  if (cleanLocalBotId) {
    const byLocalBot = peers.find((p) => p.localBotId?.trim() === cleanLocalBotId)
    if (byLocalBot) return byLocalBot
  }
  const cleanAppId = query.larkAppId?.trim() || ''
  if (cleanAppId) {
    const byAppId = peers.find((p) => p.larkAppId?.trim() === cleanAppId)
    if (byAppId) return byAppId
  }
  return undefined
}

function resolvePeerOpenIdInTargetApp(
  participant: {
    readonly sourceOpenId: string
    readonly name: string
    readonly localBotId?: string
    readonly larkAppId?: string
  },
  targetBotMembers: readonly LarkChatMember[],
  existingTargetPeers: readonly CollabPeerEntry[],
): string {
  const resolved = resolveBotOpenIdInViewerMembers({
    target: {
      ...(participant.localBotId ? { localBotId: participant.localBotId } : {}),
      name: participant.name,
      ...(participant.larkAppId ? { larkAppId: participant.larkAppId } : {}),
      sourceOpenId: participant.sourceOpenId,
    },
    viewerBotMembers: targetBotMembers,
    viewerExistingPeers: existingTargetPeers,
  })
  return resolved ?? participant.sourceOpenId.trim()
}

async function fetchBotOpenIdWithFallback(
  connections: BotConnectionPool,
  bot: LarkBotConfig,
  cachedOpenId: string,
): Promise<string> {
  if (cachedOpenId || typeof connections.transportFor !== 'function') {
    return cachedOpenId
  }
  const profile = await withTimeout(
    // Non-critical fallback lookup when bot status has not cached botOpenId yet.
    connections.transportFor(bot)?.fetchBotProfile?.().catch(() => undefined) ??
      Promise.resolve(undefined),
    PROFILE_FETCH_TIMEOUT_MS,
  )
  return profile?.openId?.trim() || ''
}

function buildLocalBotNameCounts(
  localBotsInChat: readonly LarkBotConfig[],
  statuses: readonly LarkBotStatus[],
): Map<string, number> {
  const counts = new Map<string, number>()
  for (const otherBot of localBotsInChat) {
    const otherStatus = statuses.find((s) => s.botId === otherBot.id)
    const names = new Set(
      [otherBot.name.trim(), otherStatus?.name?.trim() || ''].filter(Boolean),
    )
    for (const name of names) {
      counts.set(name, (counts.get(name) ?? 0) + 1)
    }
  }
  return counts
}

/**
 * Feishu bot open_ids are strictly app-scoped: the same local bot has a different
 * open_id in `botId`'s member list vs its own `botStatus.botOpenId`. Deduplicate by
 * canonical bot identity (openId -> localBotId -> larkAppId) while always keeping
 * the current bot's app-scoped openId from `listGroupMembers` as primary.
 */
function findExistingCandidateKey(
  candidates: ReadonlyMap<string, GroupCollabCandidate>,
  localBotNameCounts: ReadonlyMap<string, number>,
  query: CandidateLookupQuery,
  source: CandidateSource,
): string | undefined {
  if (candidates.has(query.openId)) return query.openId
  if (query.localBotId) {
    for (const [key, cand] of candidates) {
      if (cand.localBotId === query.localBotId) return key
    }
  }
  if (query.larkAppId) {
    for (const [key, cand] of candidates) {
      if (cand.larkAppId === query.larkAppId) return key
    }
  }
  // When `/members/list` fails and falls back to `/members/bots`, Feishu omits `app_id`;
  // safely match an unidentified bot candidate only on a strict 1-to-1 unique name match.
  if (source !== 'local_fallback' || !query.matchNames || query.matchNames.length === 0) {
    return undefined
  }
  for (const name of query.matchNames) {
    if (localBotNameCounts.get(name) !== 1) continue
    const unidentifiedMatches = [...candidates.entries()].filter(
      ([, cand]) => !cand.localBotId && !cand.larkAppId && cand.name.trim() === name,
    )
    if (unidentifiedMatches.length === 1) {
      return unidentifiedMatches[0]![0]
    }
  }
  return undefined
}

function upsertCollabCandidate(
  ctx: CandidateBuilderContext,
  raw: RawCandidateInput,
  source: CandidateSource,
): void {
  const openId = raw.openId.trim()
  if (!openId) return
  if (ctx.selfOpenId && openId === ctx.selfOpenId) return
  if (raw.larkAppId && ctx.selfAppId && raw.larkAppId.trim() === ctx.selfAppId) return
  if (raw.localBotId && raw.localBotId.trim() === ctx.selfBotId) return

  const local = findLocalBotByPeer(
    {
      ...(raw.localBotId ? { localBotId: raw.localBotId } : {}),
      openId,
      ...(raw.larkAppId ? { larkAppId: raw.larkAppId } : {}),
    },
    ctx.statuses,
    ctx.bots,
  )
  if (local?.bot.id === ctx.selfBotId) return

  const resolvedLocalBotId = local?.bot.id || raw.localBotId?.trim() || undefined
  const initialAppId = raw.larkAppId?.trim() || local?.bot.larkAppId || undefined
  const matchedKey = findExistingCandidateKey(
    ctx.candidates,
    ctx.localBotNameCounts,
    {
      openId,
      ...(resolvedLocalBotId ? { localBotId: resolvedLocalBotId } : {}),
      ...(initialAppId ? { larkAppId: initialAppId } : {}),
      ...(raw.matchNames ? { matchNames: raw.matchNames } : {}),
    },
    source,
  )
  const canonicalOpenId = matchedKey ?? openId
  const prev = matchedKey ? ctx.candidates.get(matchedKey) : undefined
  const finalLocalBotId = local?.bot.id || prev?.localBotId || raw.localBotId?.trim() || undefined
  const resolvedAppId = initialAppId || prev?.larkAppId
  const existingPeer = findMatchingPeerEntry(ctx.existingPeers, {
    openId: canonicalOpenId,
    ...(finalLocalBotId ? { localBotId: finalLocalBotId } : {}),
    ...(resolvedAppId ? { larkAppId: resolvedAppId } : {}),
  })
  const resolvedAvatar =
    prev?.avatarUrl ||
    raw.avatarUrl?.trim() ||
    local?.status?.avatarUrl ||
    local?.bot.avatarUrl?.trim()
  const defaultRoleSummary =
    existingPeer?.roleSummary?.trim() ||
    (source === 'existing_peer' ? raw.roleSummary?.trim() : '') ||
    prev?.defaultRoleSummary ||
    raw.roleSummary?.trim() ||
    (local ? summarizeBotRole(local.bot) : '') ||
    ''
  const prevHasReadableName = Boolean(prev?.name && prev.name !== prev.openId)
  const resolvedName =
    source === 'member'
      ? raw.name.trim() || local?.bot.name || prev?.name || canonicalOpenId
      : (prevHasReadableName ? prev!.name : '') ||
        raw.name.trim() ||
        local?.bot.name ||
        canonicalOpenId
  const isLocal = Boolean(local || prev?.isLocal)
  const connected = local ? Boolean(local.status?.connected) : prev?.connected
  const autoEligible =
    isLocal && finalLocalBotId && ctx.autoEligibleLocalBotIds
      ? ctx.autoEligibleLocalBotIds.has(finalLocalBotId)
      : undefined

  ctx.candidates.set(canonicalOpenId, {
    openId: canonicalOpenId,
    name: resolvedName,
    ...(resolvedAppId ? { larkAppId: resolvedAppId } : {}),
    ...(resolvedAvatar ? { avatarUrl: resolvedAvatar } : {}),
    isLocal,
    ...(finalLocalBotId ? { localBotId: finalLocalBotId } : {}),
    ...(isLocal && connected !== undefined ? { connected } : {}),
    ...(defaultRoleSummary ? { defaultRoleSummary } : {}),
    ...(autoEligible !== undefined ? { autoEligible } : {}),
  })
}

function appendLocalFallbackCandidates(
  ctx: CandidateBuilderContext,
  localBotsInChat: readonly LarkBotConfig[],
): void {
  // Include other local WorkMate bots known to be in the same chat as a fallback
  // when member discovery failed or omitted them (never duplicating matched bots).
  for (const otherBot of localBotsInChat) {
    const otherStatus = ctx.statuses.find((s) => s.botId === otherBot.id)
    const otherOpenId = otherStatus?.botOpenId?.trim()
    if (!otherOpenId) continue
    const matchNames = [
      ...new Set([otherBot.name.trim(), otherStatus?.name?.trim() || ''].filter(Boolean)),
    ]
    upsertCollabCandidate(
      ctx,
      {
        openId: otherOpenId,
        name: otherBot.name,
        larkAppId: otherBot.larkAppId,
        localBotId: otherBot.id,
        ...(otherStatus?.avatarUrl || otherBot.avatarUrl
          ? { avatarUrl: otherStatus?.avatarUrl || otherBot.avatarUrl }
          : {}),
        roleSummary: summarizeBotRole(otherBot),
        matchNames,
      },
      'local_fallback',
    )
  }
}

export async function listGroupCollabCandidates(
  deps: PeerRosterSyncDeps,
  botId: string,
  chatId: string,
): Promise<GroupCollabCandidate[]> {
  const selfBot = deps.store.getBot(botId)
  if (!selfBot) {
    throw new PeerCollabError('bot_not_found', `未找到数字伙伴 "${botId}"`, 404)
  }
  const statuses = deps.connections.listBotStatuses()
  const bots = deps.store.listBots()
  const selfStatus = statuses.find((s) => s.botId === botId)
  const existingPeers = deps.store.getGroup(botId, chatId)?.collab?.peers ?? []
  const members = await deps.connections
    .listGroupMembers(botId, chatId, { includeAvatars: true })
    // Degrade cleanly to existing peers + local fallback when member API fails.
    .catch(() => [])

  const discovered = deps.store.configRepo.getDiscoveredChats()
  const localBotsInChat = bots.filter(
    (otherBot) =>
      otherBot.id !== botId &&
      (Boolean(deps.store.getGroup(otherBot.id, chatId)) ||
        discovered.has(`${otherBot.id}:${chatId}`)),
  )

  // Write back viewer-scoped real open_ids discovered directly from `listGroupMembers`
  // (never from `local_fallback` which uses each peer's own app-scoped botOpenId).
  const botMembers = members.filter((m) => m.memberType === 'bot')
  if (botMembers.length > 0 && typeof deps.store.mergeLocalPeerOpenIds === 'function') {
    const resolvedForCache: Record<string, string> = {}
    for (const otherBot of localBotsInChat) {
      const openId = resolveBotOpenIdInViewerMembers({
        target: otherBot,
        viewerBotMembers: botMembers,
      })
      if (openId && !isPlaceholderLocalOpenId(openId)) {
        resolvedForCache[otherBot.id] = openId
      }
    }
    if (Object.keys(resolvedForCache).length > 0) {
      deps.store.mergeLocalPeerOpenIds(botId, chatId, resolvedForCache)
    }
  }

  const autoEligibleLocalBotIds =
    typeof deps.store.listAutoLocalPeersInChat === 'function'
      ? new Set(deps.store.listAutoLocalPeersInChat(botId, chatId).map((p) => p.id))
      : undefined

  const ctx: CandidateBuilderContext = {
    selfBotId: botId,
    selfOpenId: selfStatus?.botOpenId?.trim() || '',
    selfAppId: selfBot.larkAppId.trim(),
    statuses,
    bots,
    existingPeers,
    ...(autoEligibleLocalBotIds ? { autoEligibleLocalBotIds } : {}),
    localBotNameCounts: buildLocalBotNameCounts(localBotsInChat, statuses),
    candidates: new Map<string, GroupCollabCandidate>(),
  }

  for (const member of members) {
    if (member.memberType !== 'bot') continue
    upsertCollabCandidate(
      ctx,
      {
        openId: member.openId,
        name: member.name,
        ...(member.larkAppId ? { larkAppId: member.larkAppId } : {}),
        ...(member.avatarUrl ? { avatarUrl: member.avatarUrl } : {}),
      },
      'member',
    )
  }

  // Preserve already-saved peers even if transient member discovery omitted them.
  for (const peer of existingPeers) {
    upsertCollabCandidate(
      ctx,
      {
        openId: peer.openId,
        name: peer.name,
        ...(peer.larkAppId ? { larkAppId: peer.larkAppId } : {}),
        ...(peer.localBotId ? { localBotId: peer.localBotId } : {}),
        ...(peer.roleSummary ? { roleSummary: peer.roleSummary } : {}),
      },
      'existing_peer',
    )
  }

  appendLocalFallbackCandidates(ctx, localBotsInChat)

  return [...ctx.candidates.values()].sort((a, b) => {
    if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1
    return a.name.localeCompare(b.name, 'zh-CN')
  })
}

function isTeamManagedMember(store: LarkBridgeStore, chatId: string, sourceBotId: string): boolean {
  const teamBinding = store.getCollabTeamBinding?.(chatId)
  if (!teamBinding?.enabled) return false
  const boundTeam = store.getCollabTeam?.(teamBinding.teamId)
  return Boolean(boundTeam && boundTeam.members.some((m) => m.botId === sourceBotId))
}

function collectSyncParticipants(
  sourceBot: LarkBotConfig,
  sourceOpenId: string,
  sourceCollab: GroupCollabConfig,
  statuses: readonly LarkBotStatus[],
  bots: readonly LarkBotConfig[],
): SyncParticipant[] {
  const participants: SyncParticipant[] = []
  const hasParticipant = (query: {
    readonly openId?: string
    readonly localBotId?: string
    readonly larkAppId?: string
  }): boolean =>
    participants.some(
      (p) =>
        (query.openId && p.sourceOpenId === query.openId) ||
        (query.localBotId && p.localBotId === query.localBotId) ||
        (query.larkAppId && p.larkAppId === query.larkAppId),
    )

  for (const peer of sourceCollab.peers) {
    const id = peer.openId.trim()
    if (!id) continue
    const local = findLocalBotByPeer(peer, statuses, bots)
    if (local?.bot.id === sourceBot.id) continue
    const localBotId = local?.bot.id || peer.localBotId?.trim() || undefined
    const larkAppId = peer.larkAppId?.trim() || local?.bot.larkAppId || undefined
    if (
      hasParticipant({
        openId: id,
        ...(localBotId ? { localBotId } : {}),
        ...(larkAppId ? { larkAppId } : {}),
      })
    ) {
      continue
    }
    participants.push({
      sourceOpenId: id,
      isSourceBot: false,
      entry: {
        ...peer,
        openId: id,
        ...(larkAppId ? { larkAppId } : {}),
        ...(localBotId ? { localBotId } : {}),
      },
      ...(localBotId ? { localBotId } : {}),
      ...(larkAppId ? { larkAppId } : {}),
    })
  }

  if (
    !hasParticipant({
      ...(sourceOpenId ? { openId: sourceOpenId } : {}),
      localBotId: sourceBot.id,
      larkAppId: sourceBot.larkAppId,
    })
  ) {
    participants.push({
      sourceOpenId,
      isSourceBot: true,
      entry: {
        openId: sourceOpenId,
        name: sourceBot.name,
        larkAppId: sourceBot.larkAppId,
        localBotId: sourceBot.id,
        roleSummary: summarizeBotRole(sourceBot),
        allowHandoff: true,
        allowAsk: true,
      },
      localBotId: sourceBot.id,
      larkAppId: sourceBot.larkAppId,
    })
  }

  return participants
}

function buildMirroredPeersForTarget(
  participants: readonly SyncParticipant[],
  targetBot: LarkBotConfig,
  targetOpenId: string,
  targetBotMembers: readonly LarkChatMember[],
  existingTargetPeers: readonly CollabPeerEntry[],
): {
  readonly mirroredPeers: CollabPeerEntry[]
  readonly resolvedOpenIdByParticipant: Map<SyncParticipant, string>
} {
  const mirroredPeers: CollabPeerEntry[] = []
  const resolvedOpenIdByParticipant = new Map<SyncParticipant, string>()
  const seenMirroredOpenIds = new Set<string>()

  for (const participant of participants) {
    const isSelfTarget =
      participant.localBotId === targetBot.id ||
      (participant.larkAppId && participant.larkAppId === targetBot.larkAppId) ||
      (targetOpenId && participant.sourceOpenId === targetOpenId)
    if (isSelfTarget) continue

    const resolvedOpenId = resolvePeerOpenIdInTargetApp(
      {
        sourceOpenId: participant.sourceOpenId,
        name: participant.entry.name,
        ...(participant.localBotId ? { localBotId: participant.localBotId } : {}),
        ...(participant.larkAppId ? { larkAppId: participant.larkAppId } : {}),
      },
      targetBotMembers,
      existingTargetPeers,
    )
    if (!resolvedOpenId || seenMirroredOpenIds.has(resolvedOpenId)) continue
    seenMirroredOpenIds.add(resolvedOpenId)
    resolvedOpenIdByParticipant.set(participant, resolvedOpenId)

    const existingTargetPeer = findMatchingPeerEntry(existingTargetPeers, {
      openId: resolvedOpenId,
      ...(participant.localBotId ? { localBotId: participant.localBotId } : {}),
      ...(participant.larkAppId ? { larkAppId: participant.larkAppId } : {}),
    })
    const preservedRole = existingTargetPeer?.roleSummary?.trim() || ''
    // Preserve target's custom role description for sourceBot (since sourceBot's
    // own peer list does not edit its own roleSummary), while propagating edits
    // for all other peers.
    const roleSummary = participant.isSourceBot
      ? preservedRole || participant.entry.roleSummary.trim()
      : participant.entry.roleSummary.trim() || preservedRole

    mirroredPeers.push({
      ...participant.entry,
      openId: resolvedOpenId,
      roleSummary,
    })
  }

  return { mirroredPeers, resolvedOpenIdByParticipant }
}

function resolveMirroredCoordinatorOpenId(
  rawCoordOpenId: string,
  coordParticipant: SyncParticipant | undefined,
  targetBot: LarkBotConfig,
  targetOpenId: string,
  resolvedOpenIdByParticipant: ReadonlyMap<SyncParticipant, string>,
): string {
  if (!rawCoordOpenId) return ''
  if (!coordParticipant) return rawCoordOpenId
  const isTargetCoordinator =
    coordParticipant.localBotId === targetBot.id ||
    (coordParticipant.larkAppId && coordParticipant.larkAppId === targetBot.larkAppId)
  if (isTargetCoordinator) {
    return targetOpenId || rawCoordOpenId
  }
  return resolvedOpenIdByParticipant.get(coordParticipant) || rawCoordOpenId
}

async function syncSingleLocalPeerGroup(
  deps: PeerRosterSyncDeps,
  params: {
    readonly chatId: string
    readonly sourceChatName: string
    readonly sourceCollab: GroupCollabConfig
    readonly participants: readonly SyncParticipant[]
    readonly rawCoordOpenId: string
    readonly coordParticipant?: SyncParticipant
    readonly targetBot: LarkBotConfig
    readonly targetStatus?: LarkBotStatus
  },
): Promise<void> {
  const { targetBot, chatId, sourceCollab } = params
  const targetOpenId = await fetchBotOpenIdWithFallback(
    deps.connections,
    targetBot,
    params.targetStatus?.botOpenId?.trim() || '',
  )
  const existingTarget = deps.store.getGroup(targetBot.id, chatId)
  const existingTargetPeers = existingTarget?.collab?.peers ?? []
  const targetMembers =
    typeof deps.connections.listGroupMembers === 'function'
      ? (await withTimeout(
          deps.connections
            .listGroupMembers(targetBot.id, chatId, { includeAvatars: false })
            // Fallback to existing peers / source openId when member discovery fails.
            .catch(() => []),
          PROFILE_FETCH_TIMEOUT_MS,
        )) ?? []
      : []
  const targetBotMembers = targetMembers.filter((m) => m.memberType === 'bot')

  const { mirroredPeers, resolvedOpenIdByParticipant } = buildMirroredPeersForTarget(
    params.participants,
    targetBot,
    targetOpenId,
    targetBotMembers,
    existingTargetPeers,
  )
  const mirroredCoordinatorOpenId = resolveMirroredCoordinatorOpenId(
    params.rawCoordOpenId,
    params.coordParticipant,
    targetBot,
    targetOpenId,
    resolvedOpenIdByParticipant,
  )

  const syncedLocalIds = new Set(
    mirroredPeers.map((p) => p.localBotId.trim()).filter(Boolean),
  )
  const preservedExcluded = (existingTarget?.collab?.excludedLocalBotIds ?? []).filter(
    (id) => !syncedLocalIds.has(id.trim()),
  )
  const mirroredCollab: GroupCollabConfig = {
    enabled: sourceCollab.enabled,
    autoLocalPeers: sourceCollab.autoLocalPeers !== false,
    excludedLocalBotIds: preservedExcluded,
    coordinatorOpenId: mirroredCoordinatorOpenId,
    maxHops: sourceCollab.maxHops,
    multiMentionWaitSec: sourceCollab.multiMentionWaitSec,
    peers: mirroredPeers,
  }

  deps.store.upsertGroup({
    ...(existingTarget ?? {
      botId: targetBot.id,
      chatId,
      chatName: params.sourceChatName || deps.store.resolveChatName(targetBot.id, chatId) || '',
      enabled: true,
    }),
    collab: mirroredCollab,
  })
}

export async function syncLocalPeerGroupConfigs(
  deps: PeerRosterSyncDeps,
  sourceBotId: string,
  chatId: string,
  sourceCollab: GroupCollabConfig,
): Promise<string[]> {
  // When this group is managed by a persistent collaboration team, skip per-bot
  // fan-out writes so the team binding remains the single source of truth.
  if (isTeamManagedMember(deps.store, chatId, sourceBotId)) return []
  const sourceBot = deps.store.getBot(sourceBotId)
  if (!sourceBot) return []

  const sourceGroup = deps.store.getGroup(sourceBotId, chatId)
  const statuses = deps.connections.listBotStatuses()
  const bots = deps.store.listBots()
  const sourceOpenId = await fetchBotOpenIdWithFallback(
    deps.connections,
    sourceBot,
    statuses.find((s) => s.botId === sourceBotId)?.botOpenId?.trim() || '',
  )

  const participants = collectSyncParticipants(sourceBot, sourceOpenId, sourceCollab, statuses, bots)
  const rawCoordOpenId = sourceCollab.coordinatorOpenId?.trim() || ''
  const coordParticipant = rawCoordOpenId
    ? sourceOpenId && rawCoordOpenId === sourceOpenId
      ? participants.find((p) => p.isSourceBot)
      : participants.find((p) => p.sourceOpenId === rawCoordOpenId)
    : undefined

  const syncedBotIds: string[] = []
  const seenTargetBotIds = new Set<string>()
  for (const peer of sourceCollab.peers) {
    const local = findLocalBotByPeer(peer, statuses, bots)
    if (!local || local.bot.id === sourceBotId || seenTargetBotIds.has(local.bot.id)) continue
    seenTargetBotIds.add(local.bot.id)

    await syncSingleLocalPeerGroup(deps, {
      chatId,
      sourceChatName: sourceGroup?.chatName || '',
      sourceCollab,
      participants,
      rawCoordOpenId,
      ...(coordParticipant ? { coordParticipant } : {}),
      targetBot: local.bot,
      ...(local.status ? { targetStatus: local.status } : {}),
    })
    syncedBotIds.push(local.bot.id)
  }

  return syncedBotIds
}
