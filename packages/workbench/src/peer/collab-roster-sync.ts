import {
  MIN_ACTIVE_COLLAB_TEAM_MEMBERS,
  type AutoLocalCollabPeerInput,
  type CollabPeerEntry,
  type GroupCollabCandidate,
  type GroupCollabConfig,
  type LarkBotConfig,
  type LarkBotStatus,
  type LarkChatMember,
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
  sourceOpenId: string
  readonly isSourceBot: boolean
  readonly isAutoLocal?: boolean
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
  targetCachedOpenIds?: Readonly<Record<string, string>>,
  allowSourceFallback = true,
): string {
  const previousCachedOpenId = participant.localBotId
    ? targetCachedOpenIds?.[participant.localBotId]
    : undefined
  const resolved = resolveBotOpenIdInViewerMembers({
    target: {
      ...(participant.localBotId ? { localBotId: participant.localBotId } : {}),
      name: participant.name,
      ...(participant.larkAppId ? { larkAppId: participant.larkAppId } : {}),
      sourceOpenId: participant.sourceOpenId,
    },
    viewerBotMembers: targetBotMembers,
    viewerExistingPeers: existingTargetPeers,
    ...(previousCachedOpenId ? { previousCachedOpenId } : {}),
  })
  if (resolved) return resolved
  if (!allowSourceFallback && participant.localBotId) {
    return `local:${participant.localBotId}`
  }
  return participant.sourceOpenId.trim()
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
  if (!boundTeam) return false
  const uniqueBotIds = new Set(boundTeam.members.map((m) => m.botId.trim()).filter(Boolean))
  if (uniqueBotIds.size < MIN_ACTIVE_COLLAB_TEAM_MEMBERS) return false
  const selfMember = boundTeam.members.find((m) => m.botId === sourceBotId)
  if (!selfMember) return false
  return teamBinding.memberOverrides[selfMember.memberId]?.enabled !== false
}

function appendAutoLocalSyncParticipants(
  participants: SyncParticipant[],
  hasParticipant: (query: {
    readonly openId?: string
    readonly localBotId?: string
    readonly larkAppId?: string
  }) => boolean,
  input: {
    readonly sourceBotId: string
    readonly bots: readonly LarkBotConfig[]
    readonly autoLocalPeers: readonly AutoLocalCollabPeerInput[]
    readonly cachedSourceOpenIds?: Readonly<Record<string, string>>
  },
): void {
  const { sourceBotId, bots, autoLocalPeers, cachedSourceOpenIds } = input
  for (const localPeer of autoLocalPeers) {
    if (localPeer.id === sourceBotId) continue
    const cached = cachedSourceOpenIds?.[localPeer.id]?.trim()
    const peerSourceOpenId =
      cached && !isPlaceholderLocalOpenId(cached) ? cached : `local:${localPeer.id}`
    if (
      hasParticipant({
        openId: peerSourceOpenId,
        localBotId: localPeer.id,
        larkAppId: localPeer.larkAppId,
      })
    ) {
      continue
    }
    const botRecord = bots.find((b) => b.id === localPeer.id)
    const roleSummary =
      localPeer.roleSummary?.trim() || (botRecord ? summarizeBotRole(botRecord) : '')
    participants.push({
      sourceOpenId: peerSourceOpenId,
      isSourceBot: false,
      isAutoLocal: true,
      entry: {
        openId: peerSourceOpenId,
        name: localPeer.name || botRecord?.name || localPeer.id,
        larkAppId: localPeer.larkAppId,
        localBotId: localPeer.id,
        roleSummary,
        allowHandoff: true,
        allowAsk: true,
      },
      localBotId: localPeer.id,
      larkAppId: localPeer.larkAppId,
    })
  }
}

function cacheResolvedParticipantOpenIds(
  store: LarkBridgeStore,
  viewerBotId: string,
  chatId: string,
  participants: readonly SyncParticipant[],
  viewerBotMembers: readonly LarkChatMember[],
  options?: { readonly updateSourceOpenId?: boolean },
): void {
  if (viewerBotMembers.length === 0) return
  const resolvedForCache: Record<string, string> = {}
  for (const participant of participants) {
    if (!participant.localBotId || participant.localBotId === viewerBotId) continue
    const resolved = resolveBotOpenIdInViewerMembers({
      target: {
        localBotId: participant.localBotId,
        name: participant.entry.name,
        ...(participant.larkAppId ? { larkAppId: participant.larkAppId } : {}),
      },
      viewerBotMembers,
    })
    if (resolved && !isPlaceholderLocalOpenId(resolved)) {
      if (options?.updateSourceOpenId) {
        participant.sourceOpenId = resolved
      }
      resolvedForCache[participant.localBotId] = resolved
    }
  }
  if (
    Object.keys(resolvedForCache).length > 0 &&
    typeof store.mergeLocalPeerOpenIds === 'function'
  ) {
    store.mergeLocalPeerOpenIds(viewerBotId, chatId, resolvedForCache)
  }
}

function collectSyncParticipants(input: {
  readonly sourceBot: LarkBotConfig
  readonly sourceOpenId: string
  readonly sourceCollab: GroupCollabConfig
  readonly statuses: readonly LarkBotStatus[]
  readonly bots: readonly LarkBotConfig[]
  readonly autoLocalPeers: readonly AutoLocalCollabPeerInput[]
  readonly cachedSourceOpenIds?: Readonly<Record<string, string>>
}): SyncParticipant[] {
  const {
    sourceBot,
    sourceOpenId,
    sourceCollab,
    statuses,
    bots,
    autoLocalPeers,
    cachedSourceOpenIds,
  } = input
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
      isAutoLocal: false,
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

  appendAutoLocalSyncParticipants(participants, hasParticipant, {
    sourceBotId: sourceBot.id,
    bots,
    autoLocalPeers,
    ...(cachedSourceOpenIds ? { cachedSourceOpenIds } : {}),
  })

  if (
    !hasParticipant({
      ...(sourceOpenId ? { openId: sourceOpenId } : {}),
      localBotId: sourceBot.id,
      larkAppId: sourceBot.larkAppId,
    })
  ) {
    participants.push({
      sourceOpenId: sourceOpenId || `local:${sourceBot.id}`,
      isSourceBot: true,
      isAutoLocal: sourceCollab.autoLocalPeers !== false && sourceCollab.peers.length === 0,
      entry: {
        openId: sourceOpenId || `local:${sourceBot.id}`,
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

function matchCoordinatorParticipant(
  rawCoordOpenId: string,
  sourceBotId: string,
  sourceOpenId: string,
  participants: readonly SyncParticipant[],
): SyncParticipant | undefined {
  if (!rawCoordOpenId) return undefined
  if ((sourceOpenId && rawCoordOpenId === sourceOpenId) || rawCoordOpenId === `local:${sourceBotId}`) {
    return participants.find((p) => p.isSourceBot)
  }
  if (isPlaceholderLocalOpenId(rawCoordOpenId)) {
    const coordBotId = rawCoordOpenId.slice('local:'.length).trim()
    return coordBotId ? participants.find((p) => p.localBotId === coordBotId) : undefined
  }
  return participants.find((p) => p.sourceOpenId && p.sourceOpenId === rawCoordOpenId)
}

async function resolveCoordinatorParticipantForSync(
  deps: PeerRosterSyncDeps,
  input: {
    readonly sourceBotId: string
    readonly chatId: string
    readonly sourceOpenId: string
    readonly rawCoordOpenId: string
    readonly participants: readonly SyncParticipant[]
    readonly statuses: readonly LarkBotStatus[]
    readonly bots: readonly LarkBotConfig[]
  },
): Promise<SyncParticipant | undefined> {
  const { sourceBotId, chatId, sourceOpenId, rawCoordOpenId, participants, statuses, bots } = input
  if (!rawCoordOpenId) return undefined

  const direct = matchCoordinatorParticipant(rawCoordOpenId, sourceBotId, sourceOpenId, participants)
  if (direct) return direct

  const hasUnresolvedLocalParticipant = participants.some(
    (p) => !p.isSourceBot && p.localBotId && isPlaceholderLocalOpenId(p.sourceOpenId),
  )
  if (hasUnresolvedLocalParticipant && typeof deps.connections.listGroupMembers === 'function') {
    const sourceMembers =
      (await withTimeout(
        deps.connections
          .listGroupMembers(sourceBotId, chatId, { includeAvatars: false })
          // Non-critical lookup: degrade to local bot fallback if member API fails.
          .catch(() => []),
        PROFILE_FETCH_TIMEOUT_MS,
      )) ?? []
    const sourceBotMembers = sourceMembers.filter((m) => m.memberType === 'bot')
    if (sourceBotMembers.length > 0) {
      cacheResolvedParticipantOpenIds(deps.store, sourceBotId, chatId, participants, sourceBotMembers, {
        updateSourceOpenId: true,
      })
      const afterLookup = matchCoordinatorParticipant(
        rawCoordOpenId,
        sourceBotId,
        sourceOpenId,
        participants,
      )
      if (afterLookup) return afterLookup
    }
  }

  // Fallback when UI candidate list fell back to a local peer's own botOpenId.
  const localByCoord = findLocalBotByPeer({ openId: rawCoordOpenId }, statuses, bots)
  return localByCoord
    ? participants.find((p) => p.localBotId === localByCoord.bot.id)
    : undefined
}

function buildMirroredPeersForTarget(
  participants: readonly SyncParticipant[],
  targetBot: LarkBotConfig,
  targetOpenId: string,
  targetBotMembers: readonly LarkChatMember[],
  existingTargetPeers: readonly CollabPeerEntry[],
  targetCachedOpenIds?: Readonly<Record<string, string>>,
  allowSourceFallback = true,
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
      targetCachedOpenIds,
      allowSourceFallback && !participant.isAutoLocal,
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
  allowRawFallback: boolean,
): string {
  if (!rawCoordOpenId) return ''
  if (!coordParticipant) return allowRawFallback ? rawCoordOpenId : ''
  const isTargetCoordinator =
    coordParticipant.localBotId === targetBot.id ||
    (coordParticipant.larkAppId && coordParticipant.larkAppId === targetBot.larkAppId)
  if (isTargetCoordinator) {
    return targetOpenId || `local:${targetBot.id}`
  }
  const mapped = resolvedOpenIdByParticipant.get(coordParticipant)
  if (mapped) return mapped
  if (coordParticipant.localBotId) return `local:${coordParticipant.localBotId}`
  return allowRawFallback ? rawCoordOpenId : ''
}

async function syncSingleLocalPeerGroup(
  deps: PeerRosterSyncDeps,
  params: {
    readonly chatId: string
    readonly sourceChatName: string
    readonly sourceCollab: GroupCollabConfig
    readonly isPureAutoLocalSync: boolean
    readonly sourceExcludedSet: ReadonlySet<string>
    readonly participants: readonly SyncParticipant[]
    readonly rawCoordOpenId: string
    readonly coordParticipant?: SyncParticipant
    readonly targetBot: LarkBotConfig
    readonly targetStatus?: LarkBotStatus
  },
): Promise<void> {
  const { targetBot, chatId, sourceCollab, isPureAutoLocalSync, sourceExcludedSet } = params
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
            // Fallback to existing peers / cached openIds when member discovery fails.
            .catch(() => []),
          PROFILE_FETCH_TIMEOUT_MS,
        )) ?? []
      : []
  const targetBotMembers = targetMembers.filter((m) => m.memberType === 'bot')
  cacheResolvedParticipantOpenIds(
    deps.store,
    targetBot.id,
    chatId,
    params.participants,
    targetBotMembers,
  )

  const targetCachedOpenIds = deps.store.getLocalPeerOpenIds?.(targetBot.id, chatId)
  const { mirroredPeers, resolvedOpenIdByParticipant } = buildMirroredPeersForTarget(
    params.participants,
    targetBot,
    targetOpenId,
    targetBotMembers,
    existingTargetPeers,
    targetCachedOpenIds,
    !isPureAutoLocalSync,
  )
  const mirroredCoordinatorOpenId = resolveMirroredCoordinatorOpenId(
    params.rawCoordOpenId,
    params.coordParticipant,
    targetBot,
    targetOpenId,
    resolvedOpenIdByParticipant,
    !isPureAutoLocalSync,
  )

  const syncedLocalIds = new Set(
    params.participants
      .map((p) => p.localBotId?.trim() || '')
      .filter((id) => id && id !== targetBot.id),
  )
  const nextPeers = isPureAutoLocalSync
    ? existingTargetPeers.filter((p) => {
        const id = p.localBotId?.trim()
        return !id || !sourceExcludedSet.has(id)
      })
    : mirroredPeers
  const mergedExcluded = Array.from(
    new Set(
      [
        ...(existingTarget?.collab?.excludedLocalBotIds ?? []),
        ...(sourceCollab.excludedLocalBotIds ?? []),
      ]
        .map((id) => id.trim())
        .filter((id) => id && id !== targetBot.id && !syncedLocalIds.has(id)),
    ),
  )
  const mirroredCollab: GroupCollabConfig = {
    enabled: sourceCollab.enabled,
    autoLocalPeers: sourceCollab.autoLocalPeers !== false,
    excludedLocalBotIds: mergedExcluded,
    coordinatorOpenId: mirroredCoordinatorOpenId,
    maxHops: sourceCollab.maxHops,
    multiMentionWaitSec: sourceCollab.multiMentionWaitSec,
    peers: nextPeers,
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

  const sourceExcludedSet = new Set(
    (sourceCollab.excludedLocalBotIds ?? []).map((id) => id.trim()).filter(Boolean),
  )
  const autoLocalPeers =
    sourceCollab.autoLocalPeers !== false && typeof deps.store.listAutoLocalPeersInChat === 'function'
      ? deps.store
          .listAutoLocalPeersInChat(sourceBotId, chatId)
          .filter((lp) => !sourceExcludedSet.has(lp.id))
      : []
  const cachedSourceOpenIds = deps.store.getLocalPeerOpenIds?.(sourceBotId, chatId)
  const participants = collectSyncParticipants({
    sourceBot,
    sourceOpenId,
    sourceCollab,
    statuses,
    bots,
    autoLocalPeers,
    ...(cachedSourceOpenIds ? { cachedSourceOpenIds } : {}),
  })
  const rawCoordOpenId = sourceCollab.coordinatorOpenId?.trim() || ''
  const coordParticipant = await resolveCoordinatorParticipantForSync(deps, {
    sourceBotId,
    chatId,
    sourceOpenId,
    rawCoordOpenId,
    participants,
    statuses,
    bots,
  })

  const isPureAutoLocalSync = sourceCollab.autoLocalPeers !== false && sourceCollab.peers.length === 0
  const syncedBotIds: string[] = []
  const seenTargetBotIds = new Set<string>()
  for (const participant of participants) {
    if (participant.isSourceBot || !participant.localBotId) continue
    const targetBotId = participant.localBotId
    if (targetBotId === sourceBotId || seenTargetBotIds.has(targetBotId)) continue
    const targetBot = bots.find((b) => b.id === targetBotId)
    if (!targetBot || isTeamManagedMember(deps.store, chatId, targetBot.id)) continue
    seenTargetBotIds.add(targetBotId)
    const targetStatus = statuses.find((s) => s.botId === targetBotId)

    await syncSingleLocalPeerGroup(deps, {
      chatId,
      sourceChatName: sourceGroup?.chatName || '',
      sourceCollab,
      isPureAutoLocalSync,
      sourceExcludedSet,
      participants,
      rawCoordOpenId,
      ...(coordParticipant ? { coordParticipant } : {}),
      targetBot,
      ...(targetStatus ? { targetStatus } : {}),
    })
    syncedBotIds.push(targetBotId)
  }

  return syncedBotIds
}
