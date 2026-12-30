import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import {
  MIN_ACTIVE_COLLAB_TEAM_MEMBERS,
  buildGroupKey,
  isGroupEnabled,
  resolveEffectiveAgentRuntime,
  resolveEffectiveGroupConfig,
  type AutoLocalCollabPeerInput,
  type CollabTeamConfig,
  type CollabTeamGroupBinding,
  type DiscoveredLarkChat,
  type EffectiveGroupInspection,
  type InboundLarkMessage,
  type LarkBotConfig,
  type LarkBotStatus,
  type LarkGroupConfig,
  type LarkMemoryEntry,
  type LarkReminderItem,
  type ListenerTemplate,
  type PeerCollabEventRecord,
  type ResolveEffectiveGroupResult,
  type SeenMessageEntry,
} from '@workmate/channel-lark'
import { terminateHandoff, trackHandoff, type HandoffIdentity } from './storage/topic-handoffs.js'
import { readTopicWork, type TopicKey } from './storage/topic-evidence.js'
import { revokeUnavailableOrigins, type AppsMessageOrigin } from './apps/message-origin.js'
import { recallWrites } from './storage/recall-writes.js'
import { summarizeBotRole } from './peer/helpers.js'
import { LocalPeerOpenIdCache } from './peer/local-peer-openid-cache.js'
import { inferErrorCodeFromSummary } from './observability-event-parsers.js'
import type {
  ObservabilityWindow,
  TelemetrySenderProfileRecord,
  TelemetrySilenceSource,
  TelemetryUsageEventInput,
} from './observability-types.js'
import {
  ChatTargetResolver,
  formatChatDisplayName,
  isInternalChatId,
  isReadableChatName,
  type ChatTargetHints,
  type ResolvedChatTarget,
} from './storage/chat-target-resolver.js'
import { CockpitProjector } from './storage/cockpit-projector.js'
import {
  queryCollabTaskDetail,
  queryCollabTasks,
  type CollabTaskDetail,
  type CollabTaskRuntimeSnapshot,
  type ListCollabTasksOptions,
  type ListCollabTasksResult,
} from './storage/collab-task-query.js'
import {
  CollabTaskRepo,
  type CollabTaskSessionRecord,
  type PromoteCollabTaskAnchorResult,
  type UpsertCollabTaskSessionInput,
} from './storage/collab-task-repo.js'
import { CollabTeamRepo } from './storage/collab-team-repo.js'
import { ConfigRepo } from './storage/config-repo.js'
import {
  BridgeDatabase,
  DB_FILENAME,
  ensureWorkmateDbFilename,
  type AutoVacuumInfo,
  type DatabasePerfSnapshot,
  type EnsureIncrementalAutoVacuumResult,
  type IntegrityCheckResult,
  type StorageStats,
  type WalCheckpointMode,
  type WalCheckpointResult,
} from './storage/database.js'
import {
  migrateLegacyJsonToSqlite,
  type MigrationVerificationReport,
} from './storage/legacy-migrator.js'
import {
  MemoryRepo,
  type MemoryFacets,
  type MemoryPageResult,
  type MemoryQueryOptions,
  type MemorySupersedeManyOutcome,
  type MemorySupersedeOutcome,
  type MemoryUpdateInput,
  type MemoryUpsertInput,
  type MemoryUpsertOutcome,
} from './storage/memory-repo.js'
import {
  ObservabilityRepo,
  TRIAGE_AGENT_KEY,
  type ObservabilityRepoAggregate,
} from './storage/observability-repo.js'
import {
  PeerCollabRepo,
  type ListPeerCollabEventsOptions,
  type PeerCollabRouteAgg,
  type PeerCollabSummaryTotals,
  type RecordPeerCollabEventInput,
  type SummarizePeerCollabOptions,
} from './storage/peer-collab-repo.js'
import { purgeExpiredPendingAuthMeta } from './identity/identity-repo.js'
import { RuntimeRepo, type BindingDelivery, type DeliveredThread } from './storage/runtime-repo.js'
import {
  pruneExpiredSessionDirs,
  resolveDshSessionsRoot,
  type PruneExpiredSessionDirsResult,
} from './storage/session-disk-pruner.js'
import { TelemetryRepo } from './storage/telemetry-repo.js'
import { TopicBoardRepo } from './storage/topic-board-repo.js'
import { TopicRepo } from './storage/topic-repo.js'
import { OutboundCardRepo } from './storage/outbound-card-repo.js'
import type {
  DreamSessionWatermark,
  LarkAuditEvent,
  LarkCockpitPayload,
  LarkDreamRunState,
  LarkDreamSession,
  LarkGroupView,
  LarkManagedSession,
  LarkPendingTurn,
  LarkScheduleBinding,
  LarkSessionBinding,
  LarkTriageSession,
} from './types.js'

/**
 * Facade over SQLite WAL storage repositories (`ConfigRepo`, `RuntimeRepo`,
 * `TelemetryRepo`) and `CockpitProjector`. Preserves full backwards compatibility
 * with existing service/test consumers while eliminating full-file JSON write amplification.
 */
export class LarkBridgeStore {
  readonly db: BridgeDatabase
  readonly configRepo: ConfigRepo
  readonly collabTeamRepo: CollabTeamRepo
  readonly runtimeRepo: RuntimeRepo
  readonly memoryRepo: MemoryRepo
  readonly telemetryRepo: TelemetryRepo
  readonly observabilityRepo: ObservabilityRepo
  readonly peerCollabRepo: PeerCollabRepo
  readonly collabTaskRepo: CollabTaskRepo
  readonly topicRepo: TopicRepo
  readonly topicBoardRepo: TopicBoardRepo
  readonly outboundCardRepo: OutboundCardRepo
  private readonly recallWrites
  readonly targetResolver: ChatTargetResolver
  readonly projector: CockpitProjector
  private lastMigrationReport?: MigrationVerificationReport
  private botOpenIdProvider?: (botId: string) => string | undefined
  private previewAccess?: { recheck(): void; detach(): void }
  private readonly localPeerOpenIdCache = new LocalPeerOpenIdCache()

  constructor(
    private readonly dataDir: string,
    maxAuditEvents = 10_000,
  ) {
    ensureWorkmateDbFilename(dataDir)
    this.lastMigrationReport = migrateLegacyJsonToSqlite(dataDir, {
      onWarn: (msg) => console.warn(msg),
    })
    this.db = new BridgeDatabase(join(dataDir, DB_FILENAME))
    this.configRepo = new ConfigRepo(this.db, dataDir)
    this.collabTeamRepo = new CollabTeamRepo(this.db, () => this.configRepo.scheduleConfigSnapshot())
    this.configRepo.attachCollabTeamHooks({
      removeBotReferences: (botId) => {
        this.collabTeamRepo.removeBotReferences(botId)
      },
      listTeams: () => this.collabTeamRepo.listTeams(),
      listBindings: () => this.collabTeamRepo.listBindings(),
    })
    this.runtimeRepo = new RuntimeRepo(this.db)
    this.recallWrites = recallWrites(this.db)
    this.recallWrites.topics.onChange = topic => this.notifyTopicWork(topic)
    this.memoryRepo = new MemoryRepo(this.db)
    this.telemetryRepo = new TelemetryRepo(this.db, this.configRepo, maxAuditEvents)
    this.targetResolver = new ChatTargetResolver(this.db, this.configRepo)
    this.observabilityRepo = new ObservabilityRepo(
      this.db,
      this.configRepo,
      this.targetResolver,
      (botId) => this.getBotOpenId(botId),
    )
    this.peerCollabRepo = new PeerCollabRepo(this.db)
    this.collabTaskRepo = new CollabTaskRepo(this.db)
    this.topicRepo = new TopicRepo(this.db)
    this.topicBoardRepo = new TopicBoardRepo(this.db)
    this.outboundCardRepo = new OutboundCardRepo(this.db)
    this.projector = new CockpitProjector(
      this.configRepo,
      this.runtimeRepo,
      this.telemetryRepo,
      this.observabilityRepo,
      this.targetResolver,
      this.collabTeamRepo,
      (botId, chatId) => this.resolveEffectiveGroupWithInspection(botId, chatId),
    )
    if (!this.db.getMeta('observability_v7_installed_at_ms')) {
      this.db.setMeta('observability_v7_installed_at_ms', String(Date.now()))
    }
    this.runtimeRepo.recoverInterruptedDreamSessions()
  }

  // ── Lifecycle, Backup & Introspection ────────────────────────────────────

  get isOpen(): boolean {
    return this.db.isOpen
  }

  // Observe each write synchronously: an off/on sequence between heartbeats
  // must still permanently revoke the original draft.
  watchPreviewAccess(signal: AbortSignal, observer: { recheck(): void; dispose(): void }): void {
    if (signal.aborted) return
    // During a hot swap the replacement can start before the previous manager shuts down.
    this.previewAccess?.detach()
    const detach = () => {
      signal.removeEventListener('abort', detach)
      this.previewAccess = undefined
      observer.dispose()
      // A hot replacement can detach the manager without closing the database.
      this.recallWrites.pending_turns.flush()
      this.recallWrites.source.flush()
      this.recallWrites.previews.flush()
      this.outboundCardRepo.flushRecalls()
    }
    this.previewAccess = { recheck: () => observer.recheck(), detach }
    signal.addEventListener('abort', detach, { once: true })
  }

  close(): void {
    this.topicWorkListeners.clear()
    this.previewAccess?.detach()
    this.localPeerOpenIdCache.clear()
    for (const queue of Object.values(this.recallWrites)) queue.close()
    this.outboundCardRepo.close()
    this.configRepo.dispose()
    this.db.close({ checkpoint: true })
  }

  flushConfigSnapshot(): void {
    this.configRepo.flushConfigSnapshot()
  }

  getStorageStats(): StorageStats {
    return this.db.getStats()
  }

  checkpointWal(options?: {
    readonly mode?: WalCheckpointMode
    readonly truncateAboveBytes?: number
  }): WalCheckpointResult {
    return this.db.checkpointWal(options)
  }

  getAutoVacuumInfo(): AutoVacuumInfo {
    return this.db.getAutoVacuumInfo()
  }

  ensureIncrementalAutoVacuumIfNeeded(
    minFreelistBytes?: number,
  ): EnsureIncrementalAutoVacuumResult {
    return this.db.ensureIncrementalAutoVacuumIfNeeded(minFreelistBytes)
  }

  pruneManagedSessions(nowMs = Date.now()): number {
    return this.runtimeRepo.pruneManagedSessions(nowMs)
  }

  purgeExpiredPendingAuthMeta(nowMs = Date.now()): number {
    return purgeExpiredPendingAuthMeta(this.db, nowMs)
  }

  pruneExpiredSessionDirs(
    options: {
      readonly activeSessionIds?: ReadonlySet<string>
      readonly nowMs?: number
      readonly internalTtlMs?: number
      readonly humanTtlMs?: number
      readonly maxDeletePerRun?: number
    } = {},
  ): PruneExpiredSessionDirsResult {
    return pruneExpiredSessionDirs({
      sessionsRoot: resolveDshSessionsRoot(this.dataDir),
      db: this.db,
      ...options,
    })
  }

  getDatabasePerfSnapshot(): DatabasePerfSnapshot {
    return this.db.getPerfSnapshot()
  }

  getCachedIntegrityCheck(): IntegrityCheckResult | undefined {
    return this.db.getCachedIntegrityCheck()
  }

  runIntegrityCheck(options?: { readonly force?: boolean; readonly maxAgeMs?: number }): IntegrityCheckResult {
    return this.db.integrityCheck(options)
  }

  hasDreamSession(sessionId: string): boolean {
    return this.runtimeRepo.hasDreamSession(sessionId)
  }

  findReminderOriginBySessionId(
    sessionId: string,
  ): { readonly botId: string; readonly chatId?: string } | undefined {
    return this.runtimeRepo.findReminderOriginBySessionId(sessionId)
  }

  backupTo(destPath: string): void {
    this.db.backupTo(destPath)
  }

  getMigrationReport(): MigrationVerificationReport | undefined {
    if (this.lastMigrationReport) return this.lastMigrationReport
    const raw = this.db.getMeta('migration_report_json')
    if (!raw) return undefined
    try {
      return JSON.parse(raw) as MigrationVerificationReport
    } catch {
      return undefined
    }
  }

  // ── Seen Messages ────────────────────────────────────────────────────────

  listSeenMessages(now = Date.now()): SeenMessageEntry[] {
    return this.runtimeRepo.listSeenMessages(now)
  }

  rememberSeenMessage(
    key: string,
    seenAtMs = Date.now(),
    _options: { readonly persist?: boolean } = {},
  ): void {
    this.runtimeRepo.rememberSeenMessage(key, seenAtMs)
  }

  flushSeenMessages(): void {
    this.runtimeRepo.pruneSeenMessages(Date.now())
  }

  // ── Secrets & Configuration ──────────────────────────────────────────────

  getViewerTicketSecret(): string {
    return this.configRepo.getViewerTicketSecret()
  }

  rotateViewerTicketSecret(): string {
    return this.configRepo.rotateViewerTicketSecret()
  }

  listBots(): LarkBotConfig[] {
    return this.configRepo.listBots()
  }

  getBot(id: string): LarkBotConfig | undefined {
    return this.configRepo.getBot(id)
  }

  upsertBot(
    raw: unknown,
    options?: { readonly preserveUninitializedAdmins?: boolean },
  ): LarkBotConfig {
    const bot = this.configRepo.upsertBot(raw, options)
    revokeUnavailableOrigins(this, bot.id)
    this.previewAccess?.recheck()
    return bot
  }

  updateBotAvatar(botId: string, avatarUrl: string): void {
    this.configRepo.updateBotProfile(botId, { avatarUrl })
  }

  updateBotProfile(
    botId: string,
    patch: { readonly avatarUrl?: string; readonly description?: string },
    options: { readonly preserveNonEmptyDescription?: boolean } = {},
  ): void {
    this.configRepo.updateBotProfile(botId, patch, options)
  }

  deleteBot(id: string): boolean {
    // Deleting a bot removes its work in bulk, even for topics owned by another bot.
    const work = this.topicWorkListeners.size ? readTopicWork(this.db, undefined, { botId: id }) : []
    const deleted = this.configRepo.deleteBot(id)
    if (deleted) {
      this.localPeerOpenIdCache.deleteBot(id)
      revokeUnavailableOrigins(this, id)
      this.previewAccess?.recheck()
      for (const topic of work) this.notifyTopicWork(topic)
    }
    return deleted
  }

  listListenerTemplates(): ListenerTemplate[] {
    return this.configRepo.listListenerTemplates()
  }

  resetListenerTemplates(): ListenerTemplate[] {
    return this.configRepo.resetListenerTemplates()
  }

  listGroups(botId?: string): LarkGroupConfig[] {
    return this.configRepo.listGroups(botId)
  }

  attachBotOpenIdProvider(provider: (botId: string) => string | undefined): void {
    this.botOpenIdProvider = provider
  }

  getBotOpenId(botId: string): string | undefined {
    return this.botOpenIdProvider?.(botId)?.trim() || undefined
  }

  getGroup(botId: string, chatId: string): LarkGroupConfig | undefined {
    return this.configRepo.getGroup(botId, chatId)
  }

  hasSyncedChatsForBot(botId: string): boolean {
    return this.configRepo.hasSyncedChatsForBot(botId)
  }

  /**
   * Computes whether `botId` is currently considered present in `chatId`:
   * uses Feishu `discoveredChats` as ground truth once `syncJoinedChats` has run for
   * that bot, falling back to `discovered || configuredGroup` during cold startup.
   */
  isBotInChat(botId: string, chatId: string): boolean {
    const key = buildGroupKey(botId, chatId)
    const discovered = this.configRepo.getDiscoveredChats()
    if (this.configRepo.hasSyncedChatsForBot(botId)) {
      return discovered.has(key)
    }
    return discovered.has(key) || Boolean(this.configRepo.getGroup(botId, chatId))
  }

  hasOtherGroupBot(bot: LarkBotConfig, chatId: string): boolean {
    // Independent listeners can share a group even when collaboration is disabled.
    return this.configRepo.listBots().some(other =>
      other.id !== bot.id && other.enabled && other.larkAppId !== bot.larkAppId &&
      this.isBotInChat(other.id, chatId) && isGroupEnabled(other, this.configRepo.getGroup(other.id, chatId)))
  }

  getLocalPeerOpenIds(
    viewerBotId: string,
    chatId: string,
  ): Readonly<Record<string, string>> | undefined {
    return this.localPeerOpenIdCache.get(viewerBotId, chatId)
  }

  mergeLocalPeerOpenIds(
    viewerBotId: string,
    chatId: string,
    resolved: Readonly<Record<string, string>>,
  ): Readonly<Record<string, string>> | undefined {
    return this.localPeerOpenIdCache.merge(viewerBotId, chatId, resolved)
  }

  private collectActiveManagedTeamBotIds(
    team: CollabTeamConfig | undefined,
    binding: CollabTeamGroupBinding | undefined,
  ): ReadonlySet<string> | undefined {
    if (!binding?.enabled || !team) return undefined
    const unique = new Set<string>()
    for (const m of team.members) {
      const id = m.botId.trim()
      if (id) unique.add(id)
    }
    return unique.size >= MIN_ACTIVE_COLLAB_TEAM_MEMBERS ? unique : undefined
  }

  /**
   * Evaluates all 6 admission rules for automatically including same-chat local
   * peer bots into unmanaged group collaboration (single source of truth shared
   * by effective group resolution and UI candidate eligibility).
   */
  listAutoLocalPeersInChat(
    viewerBotId: string,
    chatId: string,
    overrides?: {
      readonly team?: CollabTeamConfig
      readonly binding?: CollabTeamGroupBinding
    },
  ): AutoLocalCollabPeerInput[] {
    const viewerBot = this.configRepo.getBot(viewerBotId)
    if (!viewerBot || !viewerBot.enabled || !this.isBotInChat(viewerBotId, chatId)) return []
    const viewerRawGroup = this.configRepo.getGroup(viewerBotId, chatId)
    if (!isGroupEnabled(viewerBot, viewerRawGroup)) return []
    const binding = overrides?.binding ?? this.collabTeamRepo.getBindingByChatId(chatId)
    const team =
      overrides?.team ?? (binding ? this.collabTeamRepo.getTeam(binding.teamId) : undefined)
    let activeTeamBotIds: ReadonlySet<string> | undefined
    if (binding && team) {
      if (!binding.enabled) return []
      activeTeamBotIds = this.collectActiveManagedTeamBotIds(team, binding)
      if (activeTeamBotIds) {
        const selfMember = team.members.find((m) => m.botId === viewerBotId)
        if (selfMember && binding.memberOverrides[selfMember.memberId]?.enabled === false) {
          return []
        }
      }
    }
    const viewerAppId = viewerBot.larkAppId.trim()
    const peers: AutoLocalCollabPeerInput[] = []

    for (const otherBot of this.configRepo.listBots()) {
      if (otherBot.id === viewerBotId || !otherBot.enabled) continue
      if (!this.isBotInChat(otherBot.id, chatId)) continue
      const otherRawGroup = this.configRepo.getGroup(otherBot.id, chatId)
      if (!isGroupEnabled(otherBot, otherRawGroup)) continue
      const otherCollab = otherRawGroup?.collab
      if (otherCollab?.enabled === false) continue
      if (otherCollab?.excludedLocalBotIds?.includes(viewerBotId)) continue
      if (otherCollab?.autoLocalPeers === false) {
        const listsViewer = otherCollab.peers.some(
          (p) =>
            p.localBotId?.trim() === viewerBotId ||
            (viewerAppId && p.larkAppId?.trim() === viewerAppId),
        )
        if (!listsViewer) continue
      }
      if (activeTeamBotIds?.has(otherBot.id)) continue

      const roleSummary = summarizeBotRole(otherBot)
      peers.push({
        id: otherBot.id,
        name: otherBot.name,
        larkAppId: otherBot.larkAppId,
        ...(roleSummary ? { roleSummary } : {}),
      })
    }

    return peers
  }

  resolveEffectiveGroupWithInspection(
    botId: string,
    chatId: string,
    overrides?: {
      readonly team?: CollabTeamConfig
      readonly binding?: CollabTeamGroupBinding
    },
  ): ResolveEffectiveGroupResult | undefined {
    const bot = this.configRepo.getBot(botId)
    if (!bot) return undefined
    const rawGroup = this.configRepo.getGroup(botId, chatId)
    const binding = overrides?.binding ?? this.collabTeamRepo.getBindingByChatId(chatId)
    const team =
      overrides?.team ?? (binding ? this.collabTeamRepo.getTeam(binding.teamId) : undefined)
    const chatName = this.configRepo.resolveChatName(botId, chatId)
    const bots = this.configRepo.listBots()
    const teamBotsById = new Map(bots.map((b) => [b.id, b]))
    const inChatBotIds = new Set<string>()
    if (team) {
      for (const m of team.members) {
        if (this.isBotInChat(m.botId, chatId)) {
          inChatBotIds.add(m.botId)
        }
      }
    }
    if (this.isBotInChat(botId, chatId)) {
      inChatBotIds.add(botId)
    }
    const selfBotOpenId = this.botOpenIdProvider?.(botId)?.trim() || undefined
    const localPeerBotsInChat = this.listAutoLocalPeersInChat(botId, chatId, {
      ...(team ? { team } : {}),
      ...(binding ? { binding } : {}),
    })
    const resolvedLocalPeerOpenIds = this.localPeerOpenIdCache.get(botId, chatId)
    return resolveEffectiveGroupConfig({
      bot,
      ...(rawGroup ? { rawGroup } : {}),
      chatId,
      ...(chatName ? { chatName } : {}),
      ...(team ? { team } : {}),
      ...(binding ? { binding } : {}),
      teamBotsById,
      inChatBotIds,
      ...(selfBotOpenId ? { selfBotOpenId } : {}),
      ...(localPeerBotsInChat.length > 0 ? { localPeerBotsInChat } : {}),
      ...(resolvedLocalPeerOpenIds ? { resolvedLocalPeerOpenIds } : {}),
    })
  }

  getEffectiveGroup(botId: string, chatId: string): LarkGroupConfig | undefined {
    const resolved = this.resolveEffectiveGroupWithInspection(botId, chatId)
    return resolved ? resolved.group : this.configRepo.getGroup(botId, chatId)
  }

  inspectEffectiveGroup(botId: string, chatId: string): EffectiveGroupInspection | undefined {
    return this.resolveEffectiveGroupWithInspection(botId, chatId)?.inspection
  }

  listCollabTeams(): CollabTeamConfig[] {
    return this.collabTeamRepo.listTeams()
  }

  getCollabTeam(teamId: string): CollabTeamConfig | undefined {
    return this.collabTeamRepo.getTeam(teamId)
  }

  listCollabTeamsForBot(botId: string): CollabTeamConfig[] {
    return this.collabTeamRepo.listTeamsForBot(botId)
  }

  upsertCollabTeam(raw: unknown): CollabTeamConfig {
    return this.collabTeamRepo.upsertTeam(raw)
  }

  deleteCollabTeam(teamId: string): boolean {
    return this.collabTeamRepo.deleteTeam(teamId)
  }

  listCollabTeamBindings(): CollabTeamGroupBinding[] {
    return this.collabTeamRepo.listBindings()
  }

  getCollabTeamBinding(chatId: string): CollabTeamGroupBinding | undefined {
    return this.collabTeamRepo.getBindingByChatId(chatId)
  }

  listCollabTeamBindingsByTeam(teamId: string): CollabTeamGroupBinding[] {
    return this.collabTeamRepo.listBindingsByTeamId(teamId)
  }

  upsertCollabTeamBinding(raw: unknown): CollabTeamGroupBinding {
    return this.collabTeamRepo.upsertBinding(raw)
  }

  deleteCollabTeamBinding(chatId: string): boolean {
    return this.collabTeamRepo.deleteBinding(chatId)
  }

  upsertGroup(raw: unknown): LarkGroupConfig {
    const group = this.configRepo.upsertGroup(raw)
    revokeUnavailableOrigins(this, group.botId, group.chatId)
    this.previewAccess?.recheck()
    return group
  }

  disableChatTopicBoard(chatId: string): void {
    this.configRepo.disableChatTopicBoard(chatId)
  }

  deleteGroup(botId: string, chatId: string): boolean {
    const deleted = this.configRepo.deleteGroup(botId, chatId)
    this.localPeerOpenIdCache.deleteGroup(botId, chatId)
    if (deleted) {
      revokeUnavailableOrigins(this, botId, chatId)
      this.previewAccess?.recheck()
    }
    return deleted
  }

  mergeDiscoveredChats(botId: string, chats: readonly DiscoveredLarkChat[]): void {
    this.configRepo.mergeDiscoveredChats(botId, chats)
  }

  resolveChatName(botId: string, chatId: string): string | undefined {
    return this.configRepo.resolveChatName(botId, chatId)
  }

  resolveChatTarget(
    botId: string,
    chatId: string,
    hints?: ChatTargetHints,
  ): ResolvedChatTarget {
    return this.targetResolver.resolveChatTarget(botId, chatId, hints)
  }

  resolveSenderName(botId: string, senderId: string): string | undefined {
    return this.targetResolver.resolveSenderName(botId, senderId)
  }

  listScheduleBindings(): LarkScheduleBinding[] {
    return this.configRepo.listScheduleBindings()
  }

  getScheduleBinding(scheduleId: string): LarkScheduleBinding | undefined {
    return this.configRepo.getScheduleBinding(scheduleId)
  }

  upsertScheduleBinding(raw: unknown): LarkScheduleBinding {
    return this.configRepo.upsertScheduleBinding(raw)
  }

  deleteScheduleBinding(scheduleId: string): boolean {
    return this.configRepo.deleteScheduleBinding(scheduleId)
  }

  getRuntimeConcurrencyLimits(): Record<string, number> {
    return this.configRepo.getRuntimeConcurrencyLimits()
  }

  setRuntimeConcurrencyLimit(runtimeKey: string, limit: number | null): Record<string, number> {
    return this.configRepo.setRuntimeConcurrencyLimit(runtimeKey, limit)
  }

  // ── Runtime State (Bindings, Sessions, Dreaming, Reminders, Pending) ─────

  listBindings(): LarkSessionBinding[] {
    return this.projector.listBindings()
  }

  getBinding(routeKey: string): LarkSessionBinding | undefined {
    return this.runtimeRepo.getBinding(routeKey)
  }

  getBindingBySessionId(sessionId: string): LarkSessionBinding | undefined {
    return this.runtimeRepo.getBindingBySessionId(sessionId)
  }

  upsertExternalSessionLink(
    externalId: string,
    sessionId: string,
    driver = '',
    updatedAtMs = Date.now(),
  ): void {
    this.runtimeRepo.upsertExternalSessionLink(externalId, sessionId, driver, updatedAtMs)
  }

  resolveSessionIdByExternalId(externalId: string): string | undefined {
    return this.runtimeRepo.resolveSessionIdByExternalId(externalId)
  }

  hasExternalSessionLinkForSession(sessionId: string): boolean {
    return this.runtimeRepo.hasExternalSessionLinkForSession(sessionId)
  }

  listExternalSessionLinks(options?: { readonly sinceMs?: number; readonly limit?: number }): Array<{
    readonly externalId: string
    readonly sessionId: string
    readonly driver: string
    readonly updatedAtMs: number
  }> {
    return this.runtimeRepo.listExternalSessionLinks(options)
  }

  upsertBinding(binding: LarkSessionBinding, deliveredMessageId?: string): void {
    this.runtimeRepo.upsertBinding(binding, deliveredMessageId)
    this.previewAccess?.recheck()
  }

  takeOverThread(binding: LarkSessionBinding, deliveredId: string, thread: DeliveredThread) {
    const result = this.runtimeRepo.takeOverThread(binding, deliveredId, thread)
    this.previewAccess?.recheck()
    return result
  }

  bindRouteAlias(routeKey: string, aliasRouteKey: string): boolean {
    return this.runtimeRepo.bindRouteAlias(routeKey, aliasRouteKey)
  }

  promoteBindingRoute(
    oldRouteKey: string,
    newPrimaryRouteKey: string,
  ): LarkSessionBinding | undefined {
    return this.runtimeRepo.promoteBindingRoute(oldRouteKey, newPrimaryRouteKey)
  }

  touchBinding(routeKey: string, now = Date.now()): void {
    this.runtimeRepo.touchBinding(routeKey, now)
  }

  markBindingReplied(routeKey: string, now = Date.now(), delivery?: BindingDelivery): void {
    this.runtimeRepo.markBindingReplied(routeKey, now, delivery)
  }

  deleteBinding(routeKey: string): LarkSessionBinding | undefined {
    const removed = this.runtimeRepo.deleteBinding(routeKey)
    if (removed) this.previewAccess?.recheck()
    return removed
  }

  getManagedSession(sessionId: string): LarkManagedSession | undefined {
    return this.runtimeRepo.getManagedSession(sessionId)
  }

  upsertManagedSession(entry: LarkManagedSession, origin?: AppsMessageOrigin): void {
    this.runtimeRepo.upsertManagedSession(entry, origin)
    this.previewAccess?.recheck()
  }

  touchManagedSession(sessionId: string, now = Date.now()): void {
    this.runtimeRepo.touchManagedSession(sessionId, now)
    this.collabTaskRepo.touchSessionActivity(sessionId, now)
  }

  markSessionArchived(sessionId: string, now = Date.now()): void {
    this.runtimeRepo.markSessionArchived(sessionId, now)
    this.previewAccess?.recheck()
    this.collabTaskRepo.markSessionArchived(sessionId, now)
  }

  listActiveManagedSessions(): LarkManagedSession[] {
    return this.runtimeRepo.listActiveManagedSessions()
  }

  listExpiredManagedSessions(now = Date.now()): LarkManagedSession[] {
    return this.runtimeRepo.listExpiredManagedSessions(now)
  }

  listManagedSessionsForBot(botId: string): LarkManagedSession[] {
    return this.runtimeRepo.listManagedSessionsForBot(botId)
  }

  listAllManagedSessions(limit = 600): LarkManagedSession[] {
    return this.runtimeRepo.listAllManagedSessions(limit)
  }

  getDreamState(botId: string): LarkDreamRunState | undefined {
    return this.runtimeRepo.getDreamState(botId)
  }

  upsertDreamState(state: LarkDreamRunState): LarkDreamRunState {
    return this.runtimeRepo.upsertDreamState(state)
  }

  listDreamSessions(botId?: string): LarkDreamSession[] {
    return this.projector.listDreamSessions(botId)
  }

  upsertDreamSession(entry: LarkDreamSession): LarkDreamSession {
    return this.runtimeRepo.upsertDreamSession(entry)
  }

  deleteDreamSession(sessionId: string): boolean {
    return this.runtimeRepo.deleteDreamSession(sessionId)
  }

  listDreamSessionWatermarks(botId: string): DreamSessionWatermark[] {
    return this.runtimeRepo.listDreamSessionWatermarks(botId)
  }

  upsertDreamSessionWatermarks(entries: readonly DreamSessionWatermark[]): void {
    this.runtimeRepo.upsertDreamSessionWatermarks(entries)
  }

  deleteDreamSessionWatermarksForBot(botId: string): number {
    return this.runtimeRepo.deleteDreamSessionWatermarksForBot(botId)
  }

  listTriageSessions(botId?: string): LarkTriageSession[] {
    return this.projector.listTriageSessions(botId)
  }

  upsertTriageSession(entry: LarkTriageSession): LarkTriageSession {
    return this.runtimeRepo.upsertTriageSession(entry)
  }

  linkTriageHandoffSession(triageSessionId: string, handoffSessionId: string): boolean {
    return this.runtimeRepo.linkTriageHandoffSession(triageSessionId, handoffSessionId)
  }

  deleteTriageSession(sessionId: string): boolean {
    return this.runtimeRepo.deleteTriageSession(sessionId)
  }

  clearTriageSessions(botId?: string): number {
    return this.runtimeRepo.clearTriageSessions(botId)
  }

  listReminders(filter: 'active' | 'archived' | 'all' = 'all'): LarkReminderItem[] {
    return this.runtimeRepo
      .listReminders(filter)
      .map((item) => this.targetResolver.enrichReminderOrigin(item))
  }

  getReminder(id: string): LarkReminderItem | undefined {
    return this.runtimeRepo.getReminder(id)
  }

  private readonly topicWorkListeners = new Set<(topic: TopicKey, failed?: boolean) => void>()

  onTopicWorkChanged(listener: (topic: TopicKey, failed?: boolean) => void): () => void {
    this.topicWorkListeners.add(listener)
    return () => this.topicWorkListeners.delete(listener)
  }

  private notifyTopicWork(topic: TopicKey, failed?: boolean): void {
    for (const listener of this.topicWorkListeners) listener(topic, failed)
  }

  // Capture the old link before removal. Re-evaluate only affected roots, including
  // when a reminder is moved or a persisted queue entry is claimed.
  private changeTopicWork<T>(
    source: { turnId: string } | { reminderId: string }, write: () => T,
    failed = false,
  ): T {
    if (!failed && !this.topicWorkListeners.size) return write()
    const [before] = readTopicWork(this.db, undefined, source)
    // Archive and retain the error together, even while the sender is still unwinding.
    const result = failed && before ? this.db.transaction(() => {
      const saved = write()
      this.topicRepo.recordFailedFollowUp(before)
      return saved
    }) : write()
    const [after] = readTopicWork(this.db, undefined, source)
    if (before?.chatId === after?.chatId && before?.topicAnchor === after?.topicAnchor) return result
    if (before) this.notifyTopicWork(before, failed)
    if (after) this.notifyTopicWork(after)
    return result
  }

  upsertReminder(raw: unknown): LarkReminderItem {
    const input = raw as Partial<LarkReminderItem> | null
    if (!input?.id) return this.runtimeRepo.upsertReminder(raw)
    const failed = input.status === 'archived' && input.resolution === 'error'
    return this.changeTopicWork({ reminderId: input.id }, () => this.runtimeRepo.upsertReminder(raw), failed)
  }

  deleteReminder(id: string): boolean {
    return this.changeTopicWork({ reminderId: id }, () => this.runtimeRepo.deleteReminder(id))
  }

  listPendingTurns(scope?: Pick<LarkPendingTurn, 'botId' | 'chatId'>): LarkPendingTurn[] {
    this.recallWrites.pending_turns.flush()
    this.recallWrites.source.flush()
    this.recallWrites.previews.flush()
    const pending: LarkPendingTurn[] = []
    for (const turn of this.runtimeRepo.listPendingTurns(scope)) {
      if (this.recallWrites.pending_turns.has(turn.id)) continue
      const current = this.recallWrites.previews.reconcile(turn)
      if (current) pending.push(current)
    }
    return pending
  }

  countPendingTurns(): number {
    return this.runtimeRepo.countPendingTurns()
  }

  upsertPendingTurn(turn: LarkPendingTurn): LarkPendingTurn {
    const current = this.recallWrites.previews.reconcile(turn)
    if (!current) return turn
    const saved = this.changeTopicWork({ turnId: turn.id }, () => this.runtimeRepo.upsertPendingTurn(current))
    this.recallWrites.previews.forget(turn.id)
    return saved
  }

  hasPendingTurn(id: string): boolean {
    if (this.recallWrites.previews.withdrawn(id)) return false
    if (!this.recallWrites.pending_turns.has(id)) return this.runtimeRepo.hasPendingTurn(id)
    this.recallWrites.pending_turns.flush()
    return false
  }

  retireAppsTurn(id: string): void {
    // Never queue a pre-registration event or an already claimed delivery.
    if (this.recallWrites.previews.withdrawn(id)) return this.recallWrites.previews.flush()
    if (this.runtimeRepo.hasPendingTurn(id)) this.recallWrites.pending_turns.apply([id])
  }

  recallPendingApps(confirmed: readonly string[], undecided: readonly string[]): void {
    if (confirmed.length) this.recallWrites.pending_turns.apply(confirmed)
    if (undecided.length) this.recallWrites.source.apply(undecided)
  }

  pendingAppsSourceRecalled(id: string): boolean {
    if (this.recallWrites.previews.withdrawn(id) || this.recallWrites.pending_turns.has(id) ||
        this.recallWrites.source.has(id)) return true
    return this.runtimeRepo.pendingAppsSourceRecalled(id)
  }

  deletePendingTurn(id: string, outcome?: 'interrupted'): boolean {
    if (this.recallWrites.previews.withdrawn(id)) {
      this.recallWrites.previews.flush()
      return false
    }
    if (this.recallWrites.pending_turns.has(id)) {
      this.recallWrites.pending_turns.flush()
      return false
    }
    const remove = () => this.runtimeRepo.deletePendingTurn(id)
    const deleted = this.changeTopicWork({ turnId: id }, () => {
      if (outcome !== 'interrupted') return remove()
      return this.db.transaction(() => {
        this.topicRepo.interruptAdmission(id)
        return remove()
      })
    })
    this.recallWrites.previews.forget(id)
    return deleted
  }

  resolvePrimaryRouteKey(routeKey: string): string {
    return this.runtimeRepo.resolvePrimaryRouteKey(routeKey)
  }

  loadTriageContextScopes(minUpdatedAtMs = 0) {
    return this.runtimeRepo.loadTriageContextScopes(minUpdatedAtMs)
  }

  upsertTriageContextScope(
    scopeKey: string,
    kind: 'history' | 'worker_reply' | 'ephemeral_thread',
    payloadJson: string,
    updatedAtMs: number,
  ): void {
    this.runtimeRepo.upsertTriageContextScope(scopeKey, kind, payloadJson, updatedAtMs)
  }

  deleteTriageContextScope(
    scopeKey: string,
    kind?: 'history' | 'worker_reply' | 'ephemeral_thread',
  ): number {
    return this.runtimeRepo.deleteTriageContextScope(scopeKey, kind)
  }

  pruneTriageContextScopes(cutoffMs: number): number {
    return this.runtimeRepo.pruneTriageContextScopes(cutoffMs)
  }

  // ── Memory (Runtime-Agnostic Long-Term Memory) ───────────────────────────

  getMemoryEntry(id: string): LarkMemoryEntry | undefined {
    return this.memoryRepo.get(id)
  }

  getMemoryEntries(ids: readonly string[]): {
    readonly entries: readonly LarkMemoryEntry[]
    readonly missingIds: readonly string[]
  } {
    return this.memoryRepo.getMany(ids)
  }

  listMemoryPredecessors(entryId: string): LarkMemoryEntry[] {
    return this.memoryRepo.listPredecessors(entryId)
  }

  listMemoryEntries(options: MemoryQueryOptions = {}): LarkMemoryEntry[] {
    return this.memoryRepo.list(options)
  }

  listMemoryEntriesPage(options: MemoryQueryOptions = {}): MemoryPageResult {
    return this.memoryRepo.listPage(options)
  }

  listActiveMemoryForContext(
    context: Parameters<MemoryRepo['listActiveForContext']>[0],
    maxRows?: number,
  ): LarkMemoryEntry[] {
    return this.memoryRepo.listActiveForContext(context, maxRows)
  }

  listAllActiveMemoryForBot(
    botId: string,
    maxRows?: number,
    trustedPeerScopes?: Parameters<MemoryRepo['listAllActiveForBot']>[2],
  ): LarkMemoryEntry[] {
    return this.memoryRepo.listAllActiveForBot(botId, maxRows, trustedPeerScopes)
  }

  getMemoryFacets(
    botId?: string,
    topTagLimit?: number,
    trustedPeerScopes?: Parameters<MemoryRepo['getFacets']>[2],
  ): MemoryFacets {
    return this.memoryRepo.getFacets(botId, topTagLimit, trustedPeerScopes)
  }

  countActiveMemoryByBot(): Map<string, number> {
    return this.memoryRepo.countActiveByBot()
  }

  countActiveMemoryForBot(botId: string): number {
    return this.memoryRepo.countActiveForBot(botId)
  }

  upsertMemoryEntry(input: MemoryUpsertInput, nowMs = Date.now()): MemoryUpsertOutcome {
    return this.memoryRepo.upsert(input, nowMs)
  }

  updateMemoryEntry(
    id: string,
    patch: MemoryUpdateInput,
    nowMs = Date.now(),
  ): LarkMemoryEntry | undefined {
    return this.memoryRepo.update(id, patch, nowMs)
  }

  supersedeMemoryEntry(
    oldId: string,
    input: Parameters<MemoryRepo['supersede']>[1],
    nowMs = Date.now(),
  ): MemorySupersedeOutcome | undefined {
    return this.memoryRepo.supersede(oldId, input, nowMs)
  }

  supersedeMemoryEntries(
    oldIds: readonly string[],
    input: Parameters<MemoryRepo['supersedeMany']>[1],
    nowMs = Date.now(),
  ): MemorySupersedeManyOutcome {
    return this.memoryRepo.supersedeMany(oldIds, input, nowMs)
  }

  pruneHistoricalMemories(retentionDays = 90, nowMs = Date.now()): number {
    return this.memoryRepo.pruneHistoricalMemories(retentionDays, nowMs)
  }

  optimizeMemoryFts(): void {
    this.memoryRepo.optimizeFts()
  }

  archiveMemoryEntry(id: string, reason?: string, nowMs = Date.now()): LarkMemoryEntry | undefined {
    return this.memoryRepo.archive(id, reason, nowMs)
  }

  deleteMemoryEntryHard(id: string): LarkMemoryEntry | undefined {
    return this.memoryRepo.deleteHard(id)
  }

  recordMemoryRecalls(ids: readonly string[], nowMs = Date.now()): void {
    this.memoryRepo.recordRecalls(ids, nowMs)
  }

  verifyMemoryEntries(
    ids: readonly string[],
    options: Parameters<MemoryRepo['verifyEntries']>[1] = {},
    nowMs = Date.now(),
  ): {
    readonly verifiedIds: readonly string[]
    readonly missingIds: readonly string[]
    readonly touchedBotIds: readonly string[]
  } {
    return this.memoryRepo.verifyEntries(ids, options, nowMs)
  }

  getMemorySummaryStats(botId?: string): {
    readonly activeCount: number
    readonly pinnedCount: number
    readonly totalRecalls: number
  } {
    return this.memoryRepo.getSummaryStats(botId)
  }

  getMemoryObservabilityDetail(options: {
    readonly botId?: string
    readonly fromMs: number
    readonly toMs: number
    readonly topLimit?: number
  }) {
    return this.memoryRepo.getObservabilityDetail(options)
  }

  // ── Telemetry, Audit & View Projections ──────────────────────────────────

  getObservabilityInstalledAtMs(): number {
    const raw = this.db.getMeta('observability_v7_installed_at_ms')
    const parsed = raw ? Number(raw) : NaN
    return Number.isFinite(parsed) && parsed > 0 ? parsed : Date.now()
  }

  recordUsageEvent(input: TelemetryUsageEventInput): boolean {
    return this.observabilityRepo.recordUsageEvent(input)
  }

  recordUsageEventsBatch(events: readonly TelemetryUsageEventInput[]): number {
    return this.observabilityRepo.recordUsageEventsBatch(events)
  }

  upsertSenderProfile(profile: TelemetrySenderProfileRecord): boolean {
    return this.observabilityRepo.upsertSenderProfile(profile)
  }

  upsertSenderProfilesBatch(profiles: readonly TelemetrySenderProfileRecord[]): number {
    return this.observabilityRepo.upsertSenderProfilesBatch(profiles)
  }

  getSenderProfile(botId: string, openId: string): TelemetrySenderProfileRecord | undefined {
    return this.observabilityRepo.getSenderProfile(botId, openId)
  }

  findHumanSenderByUnionId(
    botId: string,
    unionId: string,
  ): { readonly openId: string; readonly name?: string } | undefined {
    return this.observabilityRepo.findHumanSenderByUnionId(botId, unionId)
  }

  listSenderProfiles(): TelemetrySenderProfileRecord[] {
    return this.observabilityRepo.listSenderProfiles()
  }

  queryObservabilityAggregate(options: {
    readonly window?: ObservabilityWindow
    readonly botId?: string
    readonly chatId?: string
    readonly senderId?: string
    readonly nowMs?: number
    readonly managedBotOpenIds?: readonly string[]
  }): ObservabilityRepoAggregate {
    return this.observabilityRepo.queryAggregate(options)
  }

  queryObservabilityActivityMatrix(options: {
    readonly month?: string
    readonly botId?: string
    readonly nowMs?: number
  } = {}) {
    return this.observabilityRepo.queryActivityMatrix(options)
  }

  queryWeeklyListenerComparison(botId: string, nowMs?: number) {
    return this.observabilityRepo.queryWeeklyListenerComparison(botId, nowMs)
  }

  recordMetric(input: {
    readonly botId: string
    readonly chatId?: string
    readonly chatName?: string
    readonly chatType?: string
    readonly sessionId?: string
    readonly senderId?: string
    readonly senderName?: string
    readonly senderType?: 'user' | 'bot'
    readonly trigger?: string
    readonly listenerName?: string
    readonly silenceSource?: TelemetrySilenceSource
    readonly agentPreset?: string
    readonly provider?: string
    readonly model?: string
    readonly errorCode?: string
    readonly errorSummary?: string
    readonly kind: 'inbound' | 'replied' | 'listener' | 'silent_skip' | 'ignored' | 'error'
    readonly latencyMs?: number
    readonly queueWaitMs?: number
    readonly execMs?: number
    readonly now?: number
  }): void {
    this.telemetryRepo.recordMetric(input)
    if (input.kind === 'listener') return
    const ts = input.now ?? Date.now()
    const normalizedChatType: 'group' | 'p2p' | 'internal' | '' =
      input.chatType === 'p2p' || input.trigger === 'p2p'
        ? 'p2p'
        : input.chatType === 'internal'
          ? 'internal'
          : input.chatId
            ? 'group'
            : ''
    const recordKind =
      input.kind === 'inbound' || input.kind === 'ignored'
        ? 'inbound'
        : input.trigger === 'schedule' || input.trigger === 'reminder' || input.trigger === 'dreaming'
          ? 'proactive'
          : 'turn'
    const outcome =
      input.kind === 'inbound'
        ? 'received'
        : input.kind === 'replied'
          ? 'replied'
          : input.kind === 'silent_skip'
            ? 'silent_skip'
            : input.kind === 'ignored'
              ? 'ignored'
              : 'error'

    let agentPreset = input.agentPreset?.trim() ?? ''
    let provider = input.provider?.trim() ?? ''
    let model = input.model?.trim() ?? ''
    if (
      (recordKind === 'turn' || recordKind === 'proactive') &&
      agentPreset !== TRIAGE_AGENT_KEY &&
      (!agentPreset || !model)
    ) {
      if (input.sessionId) {
        const binding = this.runtimeRepo.getBindingBySessionId(input.sessionId)
        if (binding) {
          if (!agentPreset && binding.agentPreset) agentPreset = binding.agentPreset
          if (!model && binding.model) model = binding.model
        }
      }
      if ((!agentPreset || !model || !provider) && input.botId && input.botId !== 'system') {
        const bot = this.configRepo.getBot(input.botId)
        if (bot) {
          const group = input.chatId ? this.getEffectiveGroup(input.botId, input.chatId) : undefined
          const eff = resolveEffectiveAgentRuntime(bot, group)
          if (!agentPreset && eff.agentPreset) agentPreset = eff.agentPreset
          if (!provider && eff.provider) provider = eff.provider
          if (!model && eff.model) model = eff.model
        }
      }
    }

    const resolvedErrorCode =
      outcome === 'error'
        ? input.errorCode?.trim() ||
          (input.errorSummary?.trim()
            ? inferErrorCodeFromSummary(input.errorSummary)
            : 'turn_error')
        : input.errorCode?.trim() || ''

    this.observabilityRepo.recordUsageEvent({
      id: `metric:${ts}:${randomUUID()}`,
      timestampMs: ts,
      recordKind,
      botId: input.botId,
      ...(input.chatId ? { chatId: input.chatId } : {}),
      ...(normalizedChatType ? { chatType: normalizedChatType } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.senderId ? { senderId: input.senderId } : {}),
      ...(input.senderName ? { senderName: input.senderName } : {}),
      ...(input.senderType ? { senderType: input.senderType } : {}),
      ...(input.trigger ? { trigger: input.trigger } : {}),
      ...(input.listenerName ? { listenerName: input.listenerName } : {}),
      ...(input.silenceSource ? { silenceSource: input.silenceSource } : {}),
      ...(agentPreset ? { agentPreset } : {}),
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      ...(resolvedErrorCode ? { errorCode: resolvedErrorCode } : {}),
      outcome,
      ...(input.latencyMs !== undefined ? { latencyMs: input.latencyMs } : {}),
      ...(input.queueWaitMs !== undefined ? { queueWaitMs: input.queueWaitMs } : {}),
      ...(input.execMs !== undefined ? { execMs: input.execMs } : {}),
    })
  }

  recordEvent(input: Omit<LarkAuditEvent, 'id' | 'timestampMs'>): LarkAuditEvent {
    return this.telemetryRepo.recordEvent(input)
  }

  listEvents(limit = 100): LarkAuditEvent[] {
    return this.telemetryRepo.listEvents(limit)
  }

  listEventsByTrace(traceId: string): LarkAuditEvent[] {
    return this.telemetryRepo.listEventsByTrace(traceId)
  }

  endPeerHandoff(topic: TopicKey, msg: InboundLarkMessage, sender: string): void {
    const matched = this.db.transaction(() => terminateHandoff(this.db, topic, msg, sender))
    if (matched) this.notifyTopicWork(topic)
  }

  recordPeerCollabEvent(input: RecordPeerCollabEventInput & HandoffIdentity) {
    if (input.kind !== 'handoff' || input.status !== 'ok') return this.peerCollabRepo.recordEvent(input)
    const { record, topic } = this.db.transaction(() => {
      const record = this.peerCollabRepo.recordEvent(input)
      return { record, topic: trackHandoff(this.db, this.topicRepo, record, input) }
    })
    if (topic) this.notifyTopicWork(topic)
    return record
  }

  listPeerCollabEvents(options?: ListPeerCollabEventsOptions) {
    return this.peerCollabRepo.listEvents(options)
  }

  summarizePeerCollab(options: SummarizePeerCollabOptions = {}): {
    readonly totals: PeerCollabSummaryTotals
    readonly enabledGroupCount: number
    readonly routes: readonly (PeerCollabRouteAgg & {
      readonly fromBotName?: string
      readonly toBotName?: string
    })[]
    readonly recent: readonly (PeerCollabEventRecord & {
      readonly fromBotName?: string
      readonly toBotName?: string
      readonly chatName?: string
    })[]
  } {
    const summary = this.peerCollabRepo.summarizeEvents(options)
    const bots = this.configRepo.listBots()
    const botNameById = new Map(bots.map((b) => [b.id, b.name]))
    const groups = this.configRepo.listGroups()
    const peerNameByOpenId = new Map<string, string>()
    const enabledChatIds = new Set<string>()
    const filterBotId = options.botId?.trim() || ''
    const filterChatId = options.chatId?.trim() || ''
    const candidatePairs = new Map<string, { readonly botId: string; readonly chatId: string }>()

    const recordPair = (botId: string, chatId: string): void => {
      const cleanBotId = botId.trim()
      const cleanChatId = chatId.trim()
      if (!cleanBotId || !cleanChatId) return
      if (filterBotId && cleanBotId !== filterBotId) return
      if (filterChatId && cleanChatId !== filterChatId) return
      const key = buildGroupKey(cleanBotId, cleanChatId)
      if (!candidatePairs.has(key)) {
        candidatePairs.set(key, { botId: cleanBotId, chatId: cleanChatId })
      }
    }

    const collectPeerNames = (peers: readonly { readonly openId: string; readonly name: string }[] | undefined) => {
      for (const peer of peers ?? []) {
        const oid = peer.openId.trim()
        const name = peer.name.trim()
        if (oid && name && !peerNameByOpenId.has(oid)) {
          peerNameByOpenId.set(oid, name)
        }
      }
    }

    for (const g of groups) {
      collectPeerNames(g.collab?.peers)
      recordPair(g.botId, g.chatId)
    }
    for (const disc of this.configRepo.getDiscoveredChats().values()) {
      recordPair(disc.botId, disc.chatId)
    }
    for (const binding of this.collabTeamRepo.listBindings()) {
      if (!binding.enabled) continue
      const team = this.collabTeamRepo.getTeam(binding.teamId)
      if (!team) continue
      for (const member of team.members) {
        recordPair(member.botId, binding.chatId)
      }
    }
    for (const { botId, chatId } of candidatePairs.values()) {
      const resolved = this.resolveEffectiveGroupWithInspection(botId, chatId)
      collectPeerNames(resolved?.group?.collab?.peers)
      if (resolved?.inspection.collabEnabled && resolved.group?.collab?.enabled) {
        enabledChatIds.add(chatId)
      }
    }
    const enabledGroupCount = enabledChatIds.size

    const resolvePeerBotName = (
      scopeBotId: string,
      peerBotId?: string,
      peerOpenId?: string,
    ): string | undefined => {
      if (peerBotId) {
        const byId = botNameById.get(peerBotId)
        if (byId) return byId
      }
      if (peerOpenId) {
        const byPeer = peerNameByOpenId.get(peerOpenId)
        if (byPeer) return byPeer
        if (scopeBotId) {
          const profileName =
            this.getSenderProfile(scopeBotId, peerOpenId)?.name ??
            this.targetResolver.resolveSenderName(scopeBotId, peerOpenId)
          if (profileName && isReadableChatName(profileName, peerOpenId)) {
            return profileName.trim()
          }
        }
      }
      return undefined
    }

    const resolveEventChatName = (botId: string, chatId: string): string | undefined => {
      if (!chatId || isInternalChatId(chatId)) return undefined
      const direct = this.resolveChatName(botId, chatId)
      if (isReadableChatName(direct, chatId)) return direct!.trim()
      const resolved = this.targetResolver.resolveChatTarget(botId, chatId)
      return formatChatDisplayName(resolved)
    }

    const routes = summary.routes.map((r) => {
      const fromBotName = resolvePeerBotName(
        r.toBotId ?? r.fromBotId,
        r.fromBotId || undefined,
        r.fromOpenId,
      )
      const toBotName = resolvePeerBotName(r.fromBotId || r.toBotId || '', r.toBotId, r.toOpenId)
      return {
        ...r,
        ...(fromBotName ? { fromBotName } : {}),
        ...(toBotName ? { toBotName } : {}),
      }
    })

    const recent = summary.recent.map((ev) => {
      const fromBotName = resolvePeerBotName(
        ev.toBotId ?? ev.fromBotId,
        ev.fromBotId || undefined,
        ev.fromOpenId,
      )
      const toBotName = resolvePeerBotName(
        ev.fromBotId || ev.toBotId || '',
        ev.toBotId,
        ev.toOpenId,
      )
      const chatName = resolveEventChatName(ev.fromBotId || ev.toBotId || '', ev.chatId)
      return {
        ...ev,
        ...(fromBotName ? { fromBotName } : {}),
        ...(toBotName ? { toBotName } : {}),
        ...(chatName ? { chatName } : {}),
      }
    })

    return {
      totals: summary.totals,
      enabledGroupCount,
      routes,
      recent,
    }
  }

  pruneOldPeerCollabEvents(cutoffMs: number): number {
    return this.peerCollabRepo.pruneOlderThan(cutoffMs)
  }

  backfillPeerCollabTargetSession(
    input: Parameters<PeerCollabRepo['backfillTargetSessionId']>[0],
  ): number {
    return this.peerCollabRepo.backfillTargetSessionId(input)
  }

  isCollabTaskSessionAdmitted(input: {
    readonly chatId: string
    readonly chatType?: 'group' | 'p2p'
    readonly taskAnchor?: string
    readonly groupConfig?: LarkGroupConfig
    readonly trigger?: string
    readonly isNeverRepliedListener?: boolean
  }): boolean {
    if (input.chatType !== 'group' || input.isNeverRepliedListener) return false
    const chatId = input.chatId.trim()
    if (!chatId || isInternalChatId(chatId)) return false
    if (input.trigger === 'peer-collab' || input.trigger === 'peer-ask') return true
    if (input.groupConfig?.collab?.enabled && input.groupConfig.collab.peers.length > 0) return true
    const teamBinding = this.collabTeamRepo.getBindingByChatId(chatId)
    if (teamBinding?.enabled) return true
    if (input.taskAnchor?.trim() && this.peerCollabRepo.hasEventsForTask(chatId, input.taskAnchor)) {
      return true
    }
    return false
  }

  upsertCollabTaskSession(input: UpsertCollabTaskSessionInput): boolean {
    return this.collabTaskRepo.upsertSession(input)
  }

  promoteCollabTaskAnchor(
    chatId: string,
    oldAnchor: string,
    newThreadId: string,
  ): PromoteCollabTaskAnchorResult {
    return this.collabTaskRepo.promoteAnchor(chatId, oldAnchor, newThreadId)
  }

  updateCollabTaskTitleBySessionId(sessionId: string, title: string): number {
    return this.collabTaskRepo.updateTitleBySessionId(sessionId, title)
  }

  touchCollabTaskSessionActivity(sessionId: string, nowMs = Date.now(), taskAnchor?: string): number {
    return this.collabTaskRepo.touchSessionActivity(sessionId, nowMs, taskAnchor)
  }

  markCollabTaskSessionArchived(sessionId: string, nowMs = Date.now()): number {
    return this.collabTaskRepo.markSessionArchived(sessionId, nowMs)
  }

  findCollabTaskAnchorBySession(sessionId: string, chatId?: string): string | undefined {
    return this.collabTaskRepo.findLatestAnchorBySessionId(sessionId, chatId)?.taskAnchor
  }

  findLatestCollabBotSessionInThread(
    botId: string,
    chatId: string,
    anchors: readonly string[],
    options?: { readonly excludeSessionId?: string },
  ): CollabTaskSessionRecord | undefined {
    return this.collabTaskRepo.findLatestBotSessionInThread(botId, chatId, anchors, options)
  }

  pruneOldCollabTaskSessions(cutoffMs: number): number {
    return this.collabTaskRepo.pruneOlderThan(cutoffMs)
  }

  listCollabTasks(
    options: ListCollabTasksOptions = {},
    runtime?: CollabTaskRuntimeSnapshot,
  ): ListCollabTasksResult {
    return queryCollabTasks(
      {
        db: this.db,
        configRepo: this.configRepo,
        collabTeamRepo: this.collabTeamRepo,
        collabTaskRepo: this.collabTaskRepo,
        peerCollabRepo: this.peerCollabRepo,
        targetResolver: this.targetResolver,
      },
      options,
      runtime,
    )
  }

  getCollabTaskDetail(
    taskKey: string,
    runtime?: CollabTaskRuntimeSnapshot,
  ): CollabTaskDetail | undefined {
    return queryCollabTaskDetail(
      {
        db: this.db,
        configRepo: this.configRepo,
        collabTeamRepo: this.collabTeamRepo,
        collabTaskRepo: this.collabTaskRepo,
        peerCollabRepo: this.peerCollabRepo,
        targetResolver: this.targetResolver,
      },
      taskKey,
      runtime,
    )
  }

  listGroupViews(filterBotId?: string): LarkGroupView[] {
    return this.projector.listGroupViews(filterBotId)
  }

  resolveBotWorkspaceName(bot: LarkBotConfig): string {
    return this.projector.resolveBotWorkspaceName(bot)
  }

  resolveGroupWorkspaceName(
    bot: LarkBotConfig,
    group?: LarkGroupConfig,
    fallbackChatName?: string,
  ): string {
    return this.projector.resolveGroupWorkspaceName(bot, group, fallbackChatName)
  }

  buildCockpit(
    statuses: readonly LarkBotStatus[],
    sessionUrlBuilder: (sessionId: string) => string,
    now = Date.now(),
  ): LarkCockpitPayload {
    return this.projector.buildCockpit(statuses, sessionUrlBuilder, now)
  }
}
