import { randomBytes } from 'node:crypto'
import {
  CollabTeamConfigSchema,
  CollabTeamGroupBindingSchema,
  MAX_COLLAB_TEAM_MEMBERS,
  MIN_ACTIVE_COLLAB_TEAM_MEMBERS,
  buildGroupKey,
  normalizeRuntimeOverride,
  type CollabPeerEntry,
  type CollabTeamConfig,
  type CollabTeamGroupBinding,
  type CollabTeamMember,
  type CollabTeamMemberGroupOverride,
  type CollabTeamRuntimeOverride,
  type EffectiveGroupInspection,
  type LarkBotConfig,
  type LarkChatMember,
  type LarkGroupConfig,
} from '@workmate/channel-lark'
import type { BotConnectionPool } from '../bot-connection-pool.js'
import type { LarkBridgeStore } from '../store.js'
import { PeerCollabError } from './collab-service.js'
import { withTimeout } from './helpers.js'

const MEMBER_LOOKUP_TIMEOUT_MS = 2_000

function summarizeBotRole(bot: Pick<LarkBotConfig, 'role' | 'description'>): string {
  if (bot.role.enabled && bot.role.name.trim()) return bot.role.name.trim()
  const descLine = bot.description
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean)
  if (!descLine) return ''
  return descLine.length > 60 ? `${descLine.slice(0, 59).trim()}…` : descLine
}

export interface CollabTeamServiceHost {
  readonly store: LarkBridgeStore
  readonly connections?: Pick<BotConnectionPool, 'listBotStatuses' | 'listGroupMembers'>
  readonly syncGroupWorkspace?: (botId: string, chatId: string) => Promise<void>
  readonly invalidateSessionViewer?: () => void
}

export interface UpsertCollabTeamMemberInput {
  readonly memberId?: string
  readonly botId: string
  readonly roleName?: string
  readonly roleSummary?: string
  readonly roleInheritanceMode?: 'append' | 'override'
  readonly rolePrompt?: string
  readonly runtimeOverride?: CollabTeamRuntimeOverride | null
  readonly allowHandoff?: boolean
  readonly allowAsk?: boolean
}

export interface UpsertCollabTeamInput {
  readonly id?: string
  readonly name: string
  readonly description?: string
  readonly defaultWorkingDir?: string
  readonly defaultWorkspaceName?: string
  readonly sharedPrompt?: string
  readonly coordinatorMemberId?: string
  readonly maxHops?: number
  readonly multiMentionWaitSec?: number
  readonly members: readonly UpsertCollabTeamMemberInput[]
}

export interface UpsertCollabTeamBindingInput {
  readonly enabled?: boolean
  readonly workingDir?: string
  readonly workspaceName?: string
  readonly sharedPrompt?: string
  readonly coordinatorMemberId?: string
  readonly maxHops?: number | null
  readonly multiMentionWaitSec?: number | null
  readonly replyModeOverride?: 'inherit' | 'new-topic' | 'reply' | 'chat'
  readonly sessionModeOverride?: 'inherit' | 'thread' | 'per_message' | 'chat'
  readonly memberOverrides?: Record<string, Partial<CollabTeamMemberGroupOverride>>
  readonly externalPeers?: readonly CollabPeerEntry[]
  readonly resolvedPeerOpenIds?: Record<string, Record<string, string>>
}

export interface PreviewEffectiveMemberInput {
  readonly teamId?: string
  readonly chatId: string
  readonly memberId?: string
  readonly botId?: string
  readonly draftTeam?: Partial<UpsertCollabTeamInput>
  readonly draftBinding?: UpsertCollabTeamBindingInput
}

export interface PreviewEffectiveMemberResult {
  readonly memberId: string
  readonly botId: string
  readonly botName: string
  readonly chatId: string
  readonly chatName: string
  readonly inspection: EffectiveGroupInspection
  readonly effectiveGroup?: LarkGroupConfig
}

function createShortId(prefix: string): string {
  return `${prefix}_${randomBytes(4).toString('hex')}`
}

function resolveOpenIdInViewerApp(
  targetBot: Pick<LarkBotConfig, 'id' | 'name' | 'larkAppId'>,
  viewerBotMembers: readonly LarkChatMember[],
  viewerExistingPeers: readonly CollabPeerEntry[],
  previousCachedOpenId?: string,
): string | undefined {
  const cleanAppId = targetBot.larkAppId.trim()
  if (cleanAppId) {
    const byApp = viewerBotMembers.find(
      (m) =>
        m.larkAppId?.trim() === cleanAppId &&
        m.openId.trim() &&
        !m.openId.trim().startsWith('local:'),
    )
    if (byApp) return byApp.openId.trim()
  }

  const cleanName = targetBot.name.trim()
  if (cleanName) {
    const sameName = viewerBotMembers.filter(
      (m) =>
        m.name.trim() === cleanName &&
        m.openId.trim() &&
        !m.openId.trim().startsWith('local:') &&
        (!cleanAppId || !m.larkAppId?.trim()),
    )
    if (sameName.length === 1) {
      return sameName[0]!.openId.trim()
    }
  }

  const fromLegacyPeers = viewerExistingPeers.find(
    (p) =>
      ((p.localBotId?.trim() && p.localBotId.trim() === targetBot.id) ||
        (cleanAppId && p.larkAppId?.trim() === cleanAppId)) &&
      p.openId.trim() &&
      !p.openId.trim().startsWith('local:'),
  )
  if (fromLegacyPeers) return fromLegacyPeers.openId.trim()

  const cached = previousCachedOpenId?.trim()
  if (cached && !cached.startsWith('local:')) return cached
  return undefined
}

function areOpenIdMapsEqual(
  a: Record<string, Record<string, string>>,
  b: Record<string, Record<string, string>>,
): boolean {
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const k of keysA) {
    const subA = a[k] ?? {}
    const subB = b[k]
    if (!subB) return false
    const subKeysA = Object.keys(subA)
    const subKeysB = Object.keys(subB)
    if (subKeysA.length !== subKeysB.length) return false
    for (const sk of subKeysA) {
      if (subA[sk] !== subB[sk]) return false
    }
  }
  return true
}

/**
 * Domain service for persistent collaboration teams & 1-to-1 group bindings:
 * - Enforces team member invariants (>= 2 unique existing bots, <= 12 members)
 * - Enforces `chat_id` 1-team hard constraint (409 unless `forceReplace: true`)
 * - Resolves app-scoped cross-bot `open_id`s per bound group
 * - Adopts legacy per-bot manual `group.collab` configurations without mutating `bot.role`
 * - Computes live draft effective-config previews via the shared protocol resolver
 */
export class CollabTeamService {
  constructor(private readonly host: CollabTeamServiceHost) {}

  listTeams(): CollabTeamConfig[] {
    return this.host.store.listCollabTeams()
  }

  getTeam(teamId: string): CollabTeamConfig | undefined {
    return this.host.store.getCollabTeam(teamId)
  }

  listBindings(): CollabTeamGroupBinding[] {
    return this.host.store.listCollabTeamBindings()
  }

  getBindingByChatId(chatId: string): CollabTeamGroupBinding | undefined {
    return this.host.store.getCollabTeamBinding(chatId)
  }

  listBindingsByTeamId(teamId: string): CollabTeamGroupBinding[] {
    return this.host.store.listCollabTeamBindingsByTeam(teamId)
  }

  createTeam(input: UpsertCollabTeamInput): CollabTeamConfig {
    const teamId = input.id?.trim() || createShortId('team')
    if (this.host.store.getCollabTeam(teamId)) {
      throw new PeerCollabError('team_already_exists', `协作小队 "${teamId}" 已存在`, 409)
    }
    const normalized = this.validateAndBuildTeam(teamId, input, undefined)
    return this.host.store.upsertCollabTeam(normalized)
  }

  async updateTeam(teamId: string, input: UpsertCollabTeamInput): Promise<CollabTeamConfig> {
    const cleanId = teamId.trim()
    const existing = this.host.store.getCollabTeam(cleanId)
    if (!existing) {
      throw new PeerCollabError('team_not_found', `未找到协作小队 "${cleanId}"`, 404)
    }
    const normalized = this.validateAndBuildTeam(cleanId, input, existing)
    const saved = this.host.store.upsertCollabTeam(normalized)
    const enabledBindings = this.host.store
      .listCollabTeamBindingsByTeam(saved.id)
      .filter((b) => b.enabled)
    for (const binding of enabledBindings) {
      this.seedMinimalGroupsForBoundMembers(saved, binding)
    }
    if (enabledBindings.length > 0) {
      await Promise.allSettled(
        enabledBindings.map((binding) =>
          this.refreshBindingPeerOpenIds(binding.chatId).catch(() => undefined),
        ),
      )
    }
    await this.syncBoundWorkspacesForTeam(saved)
    this.host.invalidateSessionViewer?.()
    return saved
  }

  deleteTeam(teamId: string): boolean {
    const cleanId = teamId.trim()
    const deleted = this.host.store.deleteCollabTeam(cleanId)
    if (deleted) {
      this.host.invalidateSessionViewer?.()
    }
    return deleted
  }

  async upsertGroupBinding(
    teamId: string,
    chatId: string,
    patch: UpsertCollabTeamBindingInput,
    options: { readonly forceReplace?: boolean } = {},
  ): Promise<CollabTeamGroupBinding> {
    const cleanTeamId = teamId.trim()
    const cleanChatId = chatId.trim()
    if (!cleanChatId) {
      throw new PeerCollabError('missing_chat_id', '缺少目标群聊 ID（chatId）', 400)
    }
    const team = this.host.store.getCollabTeam(cleanTeamId)
    if (!team) {
      throw new PeerCollabError('team_not_found', `未找到协作小队 "${cleanTeamId}"`, 404)
    }

    const existing = this.host.store.getCollabTeamBinding(cleanChatId)
    if (existing && existing.teamId !== cleanTeamId && !options.forceReplace) {
      const otherTeam = this.host.store.getCollabTeam(existing.teamId)
      throw new PeerCollabError(
        'chat_already_bound_to_team',
        `该群已绑定协作小队「${otherTeam?.name ?? existing.teamId}」（单群至多绑定 1 个小队）；如需替换请开启强制覆盖`,
        409,
      )
    }

    const sameTeam = existing && existing.teamId === cleanTeamId
    const validMemberIds = new Set(team.members.map((m) => m.memberId))

    const rawOverrides =
      patch.memberOverrides !== undefined
        ? patch.memberOverrides
        : sameTeam
          ? existing.memberOverrides
          : {}
    const sanitizedOverrides: Record<string, CollabTeamMemberGroupOverride> = {}
    for (const [mid, ov] of Object.entries(rawOverrides)) {
      if (!validMemberIds.has(mid) || !ov) continue
      sanitizedOverrides[mid] = {
        enabled: ov.enabled !== false,
        ...(ov.roleName?.trim() ? { roleName: ov.roleName.trim() } : {}),
        roleMode:
          ov.roleMode === 'append' || ov.roleMode === 'override' ? ov.roleMode : 'inherit',
        rolePrompt: typeof ov.rolePrompt === 'string' ? ov.rolePrompt : '',
        runtimeOverride: normalizeRuntimeOverride(ov.runtimeOverride),
      }
    }

    const rawCoord =
      patch.coordinatorMemberId !== undefined
        ? patch.coordinatorMemberId.trim()
        : sameTeam
          ? existing.coordinatorMemberId
          : ''
    const coordinatorMemberId = rawCoord && validMemberIds.has(rawCoord) ? rawCoord : ''

    const nextBinding = CollabTeamGroupBindingSchema.parse({
      chatId: cleanChatId,
      teamId: cleanTeamId,
      enabled: patch.enabled !== undefined ? patch.enabled : sameTeam ? existing.enabled : true,
      workingDir:
        patch.workingDir !== undefined ? patch.workingDir.trim() : sameTeam ? existing.workingDir : '',
      workspaceName:
        patch.workspaceName !== undefined
          ? patch.workspaceName.trim()
          : sameTeam
            ? existing.workspaceName
            : '',
      sharedPrompt:
        patch.sharedPrompt !== undefined
          ? patch.sharedPrompt
          : sameTeam
            ? existing.sharedPrompt
            : '',
      coordinatorMemberId,
      maxHops:
        patch.maxHops !== undefined ? patch.maxHops : sameTeam ? existing.maxHops : undefined,
      multiMentionWaitSec:
        patch.multiMentionWaitSec !== undefined
          ? patch.multiMentionWaitSec
          : sameTeam
            ? existing.multiMentionWaitSec
            : undefined,
      replyModeOverride:
        patch.replyModeOverride ?? (sameTeam ? existing.replyModeOverride : 'inherit'),
      sessionModeOverride:
        patch.sessionModeOverride ?? (sameTeam ? existing.sessionModeOverride : 'inherit'),
      memberOverrides: sanitizedOverrides,
      externalPeers: patch.externalPeers ?? (sameTeam ? existing.externalPeers : []),
      resolvedPeerOpenIds:
        patch.resolvedPeerOpenIds ?? (sameTeam ? existing.resolvedPeerOpenIds : {}),
      ...(sameTeam ? { createdAtMs: existing.createdAtMs } : {}),
    })

    let saved = this.host.store.upsertCollabTeamBinding(nextBinding)

    // Auto-enable minimal per-group records for in-chat configured_only members without explicit group rows.
    if (saved.enabled) {
      this.seedMinimalGroupsForBoundMembers(team, saved)
    }

    const refreshed = await this.refreshBindingPeerOpenIds(cleanChatId).catch(() => undefined)
    if (refreshed) saved = refreshed

    await this.syncWorkspacesForBinding(team, saved)
    this.host.invalidateSessionViewer?.()
    return saved
  }

  deleteGroupBinding(teamId: string, chatId: string): boolean {
    const cleanTeamId = teamId.trim()
    const cleanChatId = chatId.trim()
    const existing = this.host.store.getCollabTeamBinding(cleanChatId)
    if (!existing || existing.teamId !== cleanTeamId) return false
    const deleted = this.host.store.deleteCollabTeamBinding(cleanChatId)
    if (deleted) {
      this.host.invalidateSessionViewer?.()
    }
    return deleted
  }

  /**
   * Resolves real Feishu app-scoped `open_id`s for each local team member pair in `chatId`
   * and persists the cached lookup table on the binding.
   */
  async refreshBindingPeerOpenIds(chatId: string): Promise<CollabTeamGroupBinding | undefined> {
    const cleanChatId = chatId.trim()
    const binding = this.host.store.getCollabTeamBinding(cleanChatId)
    if (!binding) return undefined
    const team = this.host.store.getCollabTeam(binding.teamId)
    if (!team) return binding

    if (binding.enabled) {
      this.seedMinimalGroupsForBoundMembers(team, binding)
    }

    const listGroupMembers = this.host.connections?.listGroupMembers
    const statuses = new Map(
      (this.host.connections?.listBotStatuses?.() ?? []).map((s) => [s.botId, s]),
    )

    const teamBots = team.members
      .map((m) => this.host.store.getBot(m.botId))
      .filter((b): b is LarkBotConfig => Boolean(b))

    const nextMap: Record<string, Record<string, string>> = {}
    for (const viewerBot of teamBots) {
      const viewerGroup = this.host.store.getGroup(viewerBot.id, cleanChatId)
      const viewerExistingPeers = viewerGroup?.collab?.peers ?? []
      const prevViewerCache = binding.resolvedPeerOpenIds[viewerBot.id] ?? {}
      const viewerStatus = statuses.get(viewerBot.id)
      const canQueryLive =
        Boolean(listGroupMembers) &&
        (!this.host.store.hasSyncedChatsForBot(viewerBot.id) ||
          this.host.store.isBotInChat(viewerBot.id, cleanChatId)) &&
        (viewerStatus === undefined || viewerStatus.connected)

      let viewerBotMembers: LarkChatMember[] = []
      if (canQueryLive && listGroupMembers) {
        const fetched =
          (await withTimeout(
            listGroupMembers(viewerBot.id, cleanChatId, { includeAvatars: false }).catch(() => []),
            MEMBER_LOOKUP_TIMEOUT_MS,
          )) ?? []
        viewerBotMembers = fetched.filter((m) => m.memberType === 'bot')
      }

      const resolvedForViewer: Record<string, string> = {}
      for (const targetBot of teamBots) {
        if (targetBot.id === viewerBot.id) continue
        const resolved = resolveOpenIdInViewerApp(
          targetBot,
          viewerBotMembers,
          viewerExistingPeers,
          prevViewerCache[targetBot.id],
        )
        if (resolved) {
          resolvedForViewer[targetBot.id] = resolved
        }
      }
      if (Object.keys(resolvedForViewer).length > 0) {
        nextMap[viewerBot.id] = resolvedForViewer
      }
    }

    if (areOpenIdMapsEqual(binding.resolvedPeerOpenIds, nextMap)) {
      return binding
    }
    return this.host.store.upsertCollabTeamBinding({
      ...binding,
      resolvedPeerOpenIds: nextMap,
    })
  }

  async refreshBindingsForChats(chatIds: readonly string[]): Promise<void> {
    const unique = new Set(chatIds.map((c) => c.trim()).filter(Boolean))
    for (const chatId of unique) {
      if (!this.host.store.getCollabTeamBinding(chatId)) continue
      try {
        await this.refreshBindingPeerOpenIds(chatId)
      } catch {
        // Non-fatal background cache refresh; must not disrupt chat sync.
      }
    }
  }

  /**
   * Converts an existing group's manual per-bot `group.collab` configuration into a
   * persistent `CollabTeamConfig` + `CollabTeamGroupBinding` without mutating any `bot.role`.
   */
  async adoptGroupAsTeam(input: {
    readonly botId: string
    readonly chatId: string
    readonly teamName?: string
  }): Promise<{ readonly team: CollabTeamConfig; readonly binding: CollabTeamGroupBinding }> {
    const cleanBotId = input.botId.trim()
    const cleanChatId = input.chatId.trim()
    const existingBinding = this.host.store.getCollabTeamBinding(cleanChatId)
    if (existingBinding) {
      const boundTeam = this.host.store.getCollabTeam(existingBinding.teamId)
      throw new PeerCollabError(
        'chat_already_bound_to_team',
        `该群已绑定协作小队「${boundTeam?.name ?? existingBinding.teamId}」，无需重复转存`,
        409,
      )
    }

    const sourceBot = this.host.store.getBot(cleanBotId)
    if (!sourceBot) {
      throw new PeerCollabError('bot_not_found', `未找到数字伙伴 "${cleanBotId}"`, 404)
    }
    const sourceGroup = this.host.store.getGroup(cleanBotId, cleanChatId)
    const sourceCollab = sourceGroup?.collab
    const allBots = this.host.store.listBots()
    const botsById = new Map(allBots.map((b) => [b.id, b]))
    const botsByAppId = new Map(allBots.map((b) => [b.larkAppId, b]))
    const statuses = this.host.connections?.listBotStatuses?.() ?? []
    const statusByBotId = new Map(statuses.map((s) => [s.botId, s]))

    const participantBotIds: string[] = [sourceBot.id]
    const participantRoleSummaries = new Map<string, string>()
    const participantFlags = new Map<string, { allowHandoff: boolean; allowAsk: boolean }>()
    const externalPeers: CollabPeerEntry[] = []
    const seededOpenIds: Record<string, Record<string, string>> = {}

    const resolveLocalPeerBot = (peer: CollabPeerEntry): LarkBotConfig | undefined => {
      if (peer.localBotId && botsById.has(peer.localBotId)) return botsById.get(peer.localBotId)
      if (peer.larkAppId && botsByAppId.has(peer.larkAppId)) return botsByAppId.get(peer.larkAppId)
      const st = statuses.find((s) => s.botOpenId && s.botOpenId === peer.openId)
      return st ? botsById.get(st.botId) : undefined
    }

    for (const peer of sourceCollab?.peers ?? []) {
      const localBot = resolveLocalPeerBot(peer)
      if (!localBot) {
        externalPeers.push({ ...peer })
        continue
      }
      if (localBot.id === sourceBot.id) continue
      if (!participantBotIds.includes(localBot.id)) {
        participantBotIds.push(localBot.id)
      }
      if (peer.roleSummary.trim()) {
        participantRoleSummaries.set(localBot.id, peer.roleSummary.trim())
      }
      participantFlags.set(localBot.id, {
        allowHandoff: peer.allowHandoff !== false,
        allowAsk: peer.allowAsk !== false,
      })
      if (peer.openId.trim() && !peer.openId.trim().startsWith('local:')) {
        seededOpenIds[sourceBot.id] ??= {}
        seededOpenIds[sourceBot.id]![localBot.id] = peer.openId.trim()
      }
    }

    // Also inspect peer bots' existing group configs to capture sourceBot's roleSummary & cross open_ids.
    for (const botId of participantBotIds) {
      if (botId === sourceBot.id) continue
      const peerGroup = this.host.store.getGroup(botId, cleanChatId)
      for (const p of peerGroup?.collab?.peers ?? []) {
        const targetLocal = resolveLocalPeerBot(p)
        if (!targetLocal || targetLocal.id === botId) continue
        if (
          targetLocal.id === sourceBot.id &&
          !participantRoleSummaries.has(sourceBot.id) &&
          p.roleSummary.trim()
        ) {
          participantRoleSummaries.set(sourceBot.id, p.roleSummary.trim())
        }
        if (p.openId.trim() && !p.openId.trim().startsWith('local:')) {
          seededOpenIds[botId] ??= {}
          seededOpenIds[botId]![targetLocal.id] = p.openId.trim()
        }
      }
    }

    if (participantBotIds.length < MIN_ACTIVE_COLLAB_TEAM_MEMBERS) {
      throw new PeerCollabError(
        'insufficient_local_members',
        '当前群至少需要 2 位已配置的本机协作伙伴才能转存为协作小队',
        400,
      )
    }

    const members: CollabTeamMember[] = participantBotIds.map((bid) => {
      const b = botsById.get(bid)!
      const flags = participantFlags.get(bid)
      const roleName = b.role.enabled && b.role.name.trim() ? b.role.name.trim() : b.name
      const roleSummary = participantRoleSummaries.get(bid) || summarizeBotRole(b) || roleName
      return {
        memberId: createShortId('tm'),
        botId: b.id,
        roleName,
        roleSummary,
        roleInheritanceMode: 'append',
        rolePrompt: '',
        runtimeOverride: null,
        allowHandoff: flags?.allowHandoff ?? true,
        allowAsk: flags?.allowAsk ?? true,
      }
    })

    const rawCoordOpenId = sourceCollab?.coordinatorOpenId?.trim() || ''
    let coordBotId = sourceBot.id
    if (rawCoordOpenId) {
      const sourceOpenId = statusByBotId.get(sourceBot.id)?.botOpenId?.trim()
      if (sourceOpenId && rawCoordOpenId === sourceOpenId) {
        coordBotId = sourceBot.id
      } else {
        const matchedPeer = sourceCollab?.peers.find((p) => p.openId.trim() === rawCoordOpenId)
        const matchedLocal = matchedPeer ? resolveLocalPeerBot(matchedPeer) : undefined
        if (matchedLocal && participantBotIds.includes(matchedLocal.id)) {
          coordBotId = matchedLocal.id
        }
      }
    }
    const coordMember = members.find((m) => m.botId === coordBotId) ?? members[0]!
    const chatName = this.host.store.resolveChatName(cleanBotId, cleanChatId) || cleanChatId
    const teamName = input.teamName?.trim() || `${chatName} · 协作小队`

    const team = this.createTeam({
      name: teamName,
      description: `由「${chatName}」手动多体协作转存`,
      coordinatorMemberId: coordMember.memberId,
      maxHops: sourceCollab?.maxHops ?? 4,
      multiMentionWaitSec: sourceCollab?.multiMentionWaitSec ?? 8,
      members,
    })

    const binding = await this.upsertGroupBinding(team.id, cleanChatId, {
      enabled: true,
      workingDir: sourceGroup?.workingDir ?? '',
      workspaceName: sourceGroup?.workspaceName ?? '',
      maxHops: sourceCollab?.maxHops,
      multiMentionWaitSec: sourceCollab?.multiMentionWaitSec,
      externalPeers,
      resolvedPeerOpenIds: seededOpenIds,
    })

    return { team, binding }
  }

  resolveEffectiveGroup(botId: string, chatId: string): LarkGroupConfig | undefined {
    return this.host.store.getEffectiveGroup(botId, chatId)
  }

  /**
   * Computes live effective config + traceable `<role>` layers for a team member in a group,
   * optionally merging unsaved UI draft changes for both the team and group binding.
   */
  previewEffectiveMember(input: PreviewEffectiveMemberInput): PreviewEffectiveMemberResult {
    const cleanChatId = input.chatId.trim()
    if (!cleanChatId) {
      throw new PeerCollabError('missing_chat_id', '缺少目标群聊 ID（chatId）', 400)
    }

    const persistedBinding = this.host.store.getCollabTeamBinding(cleanChatId)
    const resolvedTeamId = input.teamId?.trim() || persistedBinding?.teamId || ''
    const persistedTeam = resolvedTeamId ? this.host.store.getCollabTeam(resolvedTeamId) : undefined

    const effectiveTeam = this.buildDraftTeamForPreview(persistedTeam, input.draftTeam, resolvedTeamId)
    if (!effectiveTeam) {
      throw new PeerCollabError('team_not_found', `未找到协作小队 "${resolvedTeamId}"`, 404)
    }

    const effectiveBinding = this.buildDraftBindingForPreview(
      effectiveTeam.id,
      cleanChatId,
      persistedBinding?.teamId === effectiveTeam.id ? persistedBinding : undefined,
      input.draftBinding,
    )

    const targetMember =
      (input.memberId?.trim()
        ? effectiveTeam.members.find((m) => m.memberId === input.memberId!.trim())
        : undefined) ??
      (input.botId?.trim()
        ? effectiveTeam.members.find((m) => m.botId === input.botId!.trim())
        : undefined) ??
      effectiveTeam.members[0]

    if (!targetMember) {
      throw new PeerCollabError('member_not_found', '当前小队暂无可预览的成员', 400)
    }

    const bot = this.host.store.getBot(targetMember.botId)
    if (!bot) {
      throw new PeerCollabError('bot_not_found', `未找到数字伙伴 "${targetMember.botId}"`, 404)
    }

    const resolved = this.host.store.resolveEffectiveGroupWithInspection(bot.id, cleanChatId, {
      team: effectiveTeam,
      binding: effectiveBinding,
    })
    if (!resolved) {
      throw new PeerCollabError('preview_unavailable', '无法计算生效预览', 500)
    }

    const chatName = this.host.store.resolveChatName(bot.id, cleanChatId) || cleanChatId
    return {
      memberId: targetMember.memberId,
      botId: bot.id,
      botName: bot.name,
      chatId: cleanChatId,
      chatName,
      inspection: resolved.inspection,
      ...(resolved.group ? { effectiveGroup: resolved.group } : {}),
    }
  }

  private validateAndBuildTeam(
    teamId: string,
    input: UpsertCollabTeamInput,
    existing: CollabTeamConfig | undefined,
  ): CollabTeamConfig {
    const name = input.name?.trim() ?? ''
    if (!name) {
      throw new PeerCollabError('invalid_team_name', '协作小队名称不能为空', 400)
    }
    if (!Array.isArray(input.members) || input.members.length < MIN_ACTIVE_COLLAB_TEAM_MEMBERS) {
      throw new PeerCollabError(
        'insufficient_team_members',
        `协作小队至少需要 ${MIN_ACTIVE_COLLAB_TEAM_MEMBERS} 位不同数字伙伴`,
        400,
      )
    }
    if (input.members.length > MAX_COLLAB_TEAM_MEMBERS) {
      throw new PeerCollabError(
        'too_many_team_members',
        `协作小队最多支持 ${MAX_COLLAB_TEAM_MEMBERS} 位成员`,
        400,
      )
    }

    const seenBotIds = new Set<string>()
    const seenMemberIds = new Set<string>()
    const members: CollabTeamMember[] = input.members.map((raw, idx) => {
      const botId = raw.botId?.trim() ?? ''
      if (!botId) {
        throw new PeerCollabError('missing_member_bot_id', `第 ${idx + 1} 位成员缺少关联数字伙伴`, 400)
      }
      if (seenBotIds.has(botId)) {
        throw new PeerCollabError(
          'duplicate_team_member_bot',
          `同一数字伙伴 "${botId}" 在同一小队中至多占 1 个角色槽位`,
          400,
        )
      }
      const bot = this.host.store.getBot(botId)
      if (!bot) {
        throw new PeerCollabError('bot_not_found', `未找到关联数字伙伴 "${botId}"`, 400)
      }
      seenBotIds.add(botId)

      let memberId = raw.memberId?.trim() || createShortId('tm')
      while (seenMemberIds.has(memberId)) {
        memberId = createShortId('tm')
      }
      seenMemberIds.add(memberId)

      return {
        memberId,
        botId,
        roleName: raw.roleName?.trim() || bot.name,
        roleSummary: raw.roleSummary?.trim() ?? '',
        roleInheritanceMode: raw.roleInheritanceMode === 'override' ? 'override' : 'append',
        rolePrompt: typeof raw.rolePrompt === 'string' ? raw.rolePrompt : '',
        runtimeOverride: normalizeRuntimeOverride(raw.runtimeOverride),
        allowHandoff: raw.allowHandoff !== false,
        allowAsk: raw.allowAsk !== false,
      }
    })

    const rawCoord = input.coordinatorMemberId?.trim() ?? existing?.coordinatorMemberId ?? ''
    const coordinatorMemberId = members.some((m) => m.memberId === rawCoord)
      ? rawCoord
      : (members[0]?.memberId ?? '')

    return CollabTeamConfigSchema.parse({
      id: teamId,
      name,
      description: input.description ?? existing?.description ?? '',
      defaultWorkingDir: input.defaultWorkingDir?.trim() ?? existing?.defaultWorkingDir ?? '',
      defaultWorkspaceName:
        input.defaultWorkspaceName?.trim() ?? existing?.defaultWorkspaceName ?? '',
      sharedPrompt: input.sharedPrompt ?? existing?.sharedPrompt ?? '',
      coordinatorMemberId,
      maxHops: input.maxHops ?? existing?.maxHops ?? 4,
      multiMentionWaitSec: input.multiMentionWaitSec ?? existing?.multiMentionWaitSec ?? 8,
      members,
      ...(existing ? { createdAtMs: existing.createdAtMs } : {}),
    })
  }

  private buildDraftTeamForPreview(
    persisted: CollabTeamConfig | undefined,
    draft: Partial<UpsertCollabTeamInput> | undefined,
    fallbackId: string,
  ): CollabTeamConfig | undefined {
    if (!persisted && !draft) return undefined
    const rawMembers = draft?.members ?? persisted?.members ?? []
    const members: CollabTeamMember[] = rawMembers.map((m, idx) => ({
      memberId: m.memberId?.trim() || `draft_tm_${idx + 1}`,
      botId: m.botId.trim(),
      roleName: m.roleName?.trim() ?? '',
      roleSummary: m.roleSummary?.trim() ?? '',
      roleInheritanceMode: m.roleInheritanceMode === 'override' ? 'override' : 'append',
      rolePrompt: m.rolePrompt ?? '',
      runtimeOverride: normalizeRuntimeOverride(m.runtimeOverride),
      allowHandoff: m.allowHandoff !== false,
      allowAsk: m.allowAsk !== false,
    }))
    return CollabTeamConfigSchema.parse({
      id: persisted?.id ?? draft?.id?.trim() ?? (fallbackId || 'draft_team'),
      name: draft?.name?.trim() || persisted?.name || '草稿小队',
      description: draft?.description ?? persisted?.description ?? '',
      defaultWorkingDir: draft?.defaultWorkingDir?.trim() ?? persisted?.defaultWorkingDir ?? '',
      defaultWorkspaceName:
        draft?.defaultWorkspaceName?.trim() ?? persisted?.defaultWorkspaceName ?? '',
      sharedPrompt: draft?.sharedPrompt ?? persisted?.sharedPrompt ?? '',
      coordinatorMemberId:
        draft?.coordinatorMemberId !== undefined
          ? draft.coordinatorMemberId.trim()
          : persisted?.coordinatorMemberId ?? '',
      maxHops: draft?.maxHops ?? persisted?.maxHops ?? 4,
      multiMentionWaitSec: draft?.multiMentionWaitSec ?? persisted?.multiMentionWaitSec ?? 8,
      members,
    })
  }

  private buildDraftBindingForPreview(
    teamId: string,
    chatId: string,
    persisted: CollabTeamGroupBinding | undefined,
    draft: UpsertCollabTeamBindingInput | undefined,
  ): CollabTeamGroupBinding {
    return CollabTeamGroupBindingSchema.parse({
      chatId,
      teamId,
      enabled: draft?.enabled !== undefined ? draft.enabled : persisted?.enabled ?? true,
      workingDir:
        draft?.workingDir !== undefined ? draft.workingDir.trim() : persisted?.workingDir ?? '',
      workspaceName:
        draft?.workspaceName !== undefined
          ? draft.workspaceName.trim()
          : persisted?.workspaceName ?? '',
      sharedPrompt:
        draft?.sharedPrompt !== undefined ? draft.sharedPrompt : persisted?.sharedPrompt ?? '',
      coordinatorMemberId:
        draft?.coordinatorMemberId !== undefined
          ? draft.coordinatorMemberId.trim()
          : persisted?.coordinatorMemberId ?? '',
      maxHops: draft?.maxHops !== undefined ? draft.maxHops : persisted?.maxHops,
      multiMentionWaitSec:
        draft?.multiMentionWaitSec !== undefined
          ? draft.multiMentionWaitSec
          : persisted?.multiMentionWaitSec,
      replyModeOverride: draft?.replyModeOverride ?? persisted?.replyModeOverride ?? 'inherit',
      sessionModeOverride:
        draft?.sessionModeOverride ?? persisted?.sessionModeOverride ?? 'inherit',
      memberOverrides: draft?.memberOverrides ?? persisted?.memberOverrides ?? {},
      externalPeers: draft?.externalPeers ?? persisted?.externalPeers ?? [],
      resolvedPeerOpenIds: draft?.resolvedPeerOpenIds ?? persisted?.resolvedPeerOpenIds ?? {},
    })
  }

  private seedMinimalGroupsForBoundMembers(
    team: CollabTeamConfig,
    binding: CollabTeamGroupBinding,
  ): void {
    if (!binding.enabled) return
    const discovered = this.host.store.configRepo.getDiscoveredChats()
    for (const member of team.members) {
      if (binding.memberOverrides[member.memberId]?.enabled === false) continue
      const bot = this.host.store.getBot(member.botId)
      if (!bot || bot.groupAccessMode !== 'configured_only') continue
      const key = buildGroupKey(bot.id, binding.chatId)
      if (!discovered.has(key)) continue
      if (this.host.store.getGroup(bot.id, binding.chatId)) continue
      this.host.store.upsertGroup({
        botId: bot.id,
        chatId: binding.chatId,
        enabled: true,
      })
    }
  }

  private async syncWorkspacesForBinding(
    team: CollabTeamConfig,
    binding: CollabTeamGroupBinding,
  ): Promise<void> {
    if (!this.host.syncGroupWorkspace) return
    for (const member of team.members) {
      if (!this.host.store.isBotInChat(member.botId, binding.chatId)) continue
      await this.host.syncGroupWorkspace(member.botId, binding.chatId).catch(() => {})
    }
  }

  private async syncBoundWorkspacesForTeam(team: CollabTeamConfig): Promise<void> {
    const bindings = this.host.store.listCollabTeamBindingsByTeam(team.id)
    for (const binding of bindings) {
      await this.syncWorkspacesForBinding(team, binding)
    }
  }
}
