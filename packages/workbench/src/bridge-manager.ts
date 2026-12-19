import { networkInterfaces } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { pluginRecordOf, type Session, type SessionId } from '@deepseek-ai/dsh-session'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import {
  LarkPlatformManager,
  extractRouteScope,
  type DiscoveredLarkChat,
  type InboundLarkMessage,
  type LarkBaselineEventSyncOptions,
  type LarkBaselineEventSyncResult,
  type LarkBotConfig,
  type LarkBotProfile,
  type LarkBotStatus,
  type LarkCardCallbackStatus,
  type LarkBotTransport,
  type LarkChatMember,
  type LarkHistoryMessage,
  type LarkMessageDetail,
  type LarkQrJobView,
  type LarkUserSearchHit,
  type SubstituteTarget,
} from '@workmate/channel-lark'
import {
  AgentToolFacade,
  SessionIdentityError,
  type AgentCliSendInput,
  type ResolvedCliSessionIdentity,
} from './agent-tool-facade.js'
import { FeishuApprovalService } from './approval-service.js'
import { FeishuAskUserService, normalizeAskUserQuestions } from './ask-user-service.js'
import { BotConnectionPool, type SeedDefaultCreatorAdminOptions } from './bot-connection-pool.js'
import {
  ensureCliAuthEndpoint,
  ensureOperatorAuth,
  installLocalCliAndSkill,
  type CliAuthEndpoint,
  type OperatorAuthToken,
} from './cli-support.js'
import {
  ConsoleLoginHandoff,
  DEFAULT_CONSOLE_LOGIN_TTL_MS,
  type IssuedConsoleLoginLink,
} from './console-login.js'
import { buildBridgeDiagnostics, type BridgeDiagnosticsPayload } from './diagnostics.js'
import { LarkDirectoryEnricher } from './directory-enrichment.js'
import { DreamingService } from './dreaming-service.js'
import {
  clearBridgeHotReloadSwap,
  getHotReloadRecoveryReport,
  isBridgeHotReloadSwapping,
  markBridgeHotReloadSwap,
  sweepUnclaimedDetachedHandles,
} from './hot-reload-handoff.js'
import { MemberIdentityService } from './identity/identity-service.js'
import { resolveScheduledDelegatedOriginHuman } from './identity/schedule-delegation.js'
import { InboundPipeline } from './inbound-pipeline.js'
import { normalizeOriginHuman } from './inbound/origin-human.js'
import { InstanceLock } from './instance-lock.js'
import { MemoryService } from './memory-service.js'
import { ObservabilityService } from './observability-service.js'
import type { ObservabilityPayload, ObservabilityWindow } from './observability-types.js'
import { CrossHostBackoffCoordinator } from './peer/backoff-coordinator.js'
import { PeerCollabService } from './peer/collab-service.js'
import { LocalPeerBus } from './peer/local-bus.js'
import { CollabTeamBuilderService } from './peer/team-builder.js'
import { CollabTeamService } from './peer/team-service.js'
import { PluginUpdateService } from './plugin-updater.js'
import {
  PromptGeneratorService,
  type GeneratePromptInput,
  type GeneratePromptOutput,
} from './prompt-generator-service.js'
import { ProactiveReminderService } from './reminder-service.js'
import { RuntimeCatalog } from './runtime-catalog.js'
import {
  DEFAULT_MAX_CONCURRENT_TURNS_PER_RUNTIME,
  RuntimeConcurrencyLimiter,
  parseRuntimeConcurrencyLimit,
  type RuntimeConcurrencyConfigSnapshot,
} from './runtime-concurrency.js'
import { ScheduleNotifier, type ScheduleCreateInputLike } from './schedule-notifier.js'
import { SessionCoordinator } from './session-coordinator.js'
import { LoopbackSessionHandoff, isLoopbackOrigin } from './session-handoff.js'
import { SessionTitleGuard } from './session-title-guard.js'
import { LarkSessionViewerService } from './session-viewer.js'
import type { SplitBrainDetector } from './split-brain-detector.js'
import type { LarkBridgeStore } from './store.js'
import type {
  CollabTaskDetail,
  CollabTaskRuntimeSnapshot,
  ListCollabTasksOptions,
  ListCollabTasksResult,
} from './storage/collab-task-query.js'
import { DEFAULT_COLLAB_TASK_RETENTION_MS } from './storage/collab-task-repo.js'
import type { ChatTopicRecord } from './storage/topic-repo.js'
import { TopicBoardService } from './topics/topic-board-service.js'
import { TopicBoardViewerService } from './topics/topic-board-viewer.js'
import { DEFAULT_PEER_COLLAB_RETENTION_MS } from './storage/peer-collab-repo.js'
import { TriageSessionRecorder } from './triage-session-recorder.js'
import { LlmTriageService } from './triage-service.js'
import { TopicService } from './topics/topic-service.js'
import { runTurnAndCollectReply } from './turn-runner.js'
import type {
  BridgeLifecyclePhase,
  BridgeLifecycleStatus,
  LarkBridgeConfig,
  LarkScheduleDeliveryMode,
  LarkScheduleNotifyOn,
  LarkScheduleTarget,
} from './types.js'
import { WorkspaceGrouping } from './workspace-grouping.js'

const SHUTDOWN_DISPOSE_BUDGET_MS = 2_500
const EXTERNAL_BINDING_RECORD_TYPE = 'plugin:external-agent/binding'
const WAL_PASSIVE_CHECKPOINT_THRESHOLD_BYTES = 2 * 1024 * 1024
const WAL_IDLE_TRUNCATE_THRESHOLD_BYTES = 4 * 1024 * 1024
const WAL_PERIODIC_CHECKPOINT_INTERVAL_MS = 15 * 60_000

export {
  SessionIdentityError,
  type AgentCliSendInput,
  type ResolvedCliSessionIdentity,
} from './agent-tool-facade.js'

async function withShutdownBudget(work: Promise<unknown>, budgetMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, budgetMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Thin lifecycle coordinator & public facade assembling:
 * - `BotConnectionPool` (Lark WSClient pool, serialized syncBot, split-brain detector)
 * - `SessionCoordinator` (per-session `SessionActor` 5-state lifecycle & mailbox)
 * - `InboundPipeline` (dedup, traceId, routing, prompt synthesis, reply delivery, silence control)
 * - `AgentToolFacade` (CLI/HTTP agent endpoints & proactive schedule/reminder delivery)
 * - `SessionTitleGuard` (isolated DSH host title sanitization & historical reconciliation)
 */
export interface LiveConnectionLike {
  readonly authenticatedUrl?: (baseUrl: string) => string
  readonly fetch?: unknown
}

export class LarkBridgeManager {
  readonly runtimes: RuntimeCatalog
  readonly schedules: ScheduleNotifier
  readonly memory: MemoryService
  readonly identity: MemberIdentityService
  readonly dreaming: DreamingService
  readonly reminders: ProactiveReminderService
  readonly approvals: FeishuApprovalService
  readonly questions: FeishuAskUserService
  readonly platform: LarkPlatformManager
  readonly cliAuth: CliAuthEndpoint
  readonly operatorAuth: OperatorAuthToken
  readonly sessionHandoff = new LoopbackSessionHandoff()
  readonly consoleLogin = new ConsoleLoginHandoff()
  readonly sessionViewer: LarkSessionViewerService
  readonly topicBoardViewer: TopicBoardViewerService
  readonly connections: BotConnectionPool
  readonly sessions: SessionCoordinator
  readonly runtimeLimiter: RuntimeConcurrencyLimiter
  readonly triage: LlmTriageService
  readonly peerCollab: PeerCollabService
  readonly localPeerBus: LocalPeerBus
  readonly collabTeamService: CollabTeamService
  readonly collabTeams: CollabTeamBuilderService
  readonly backoffCoordinator = new CrossHostBackoffCoordinator()
  readonly inbound: InboundPipeline
  readonly topics: TopicService
  readonly topicBoard: TopicBoardService
  readonly facade: AgentToolFacade
  readonly titleGuard: SessionTitleGuard
  readonly splitBrain: SplitBrainDetector
  readonly pluginUpdater: PluginUpdateService
  readonly promptGenerator: PromptGeneratorService
  readonly observability: ObservabilityService

  private readonly instanceLock: InstanceLock
  private readonly directoryEnricher: LarkDirectoryEnricher
  private readonly workspaces: WorkspaceGrouping
  private readonly shutdownController = new AbortController()
  private readonly disposers: Array<() => void> = []
  private readonly drainWaiters = new Set<() => void>()
  private readonly startedAtMs = Date.now()
  private liveWebOrigin = ''
  private liveConnection?: LiveConnectionLike
  private liveWebServer?: unknown
  private idleTimer: ReturnType<typeof setInterval> | null = null
  private lastWalCheckpointAtMs = 0
  private phase: BridgeLifecyclePhase = 'starting'
  private drainRequestedAtMs?: number
  private drainReason?: string
  private disposed = false

  constructor(
    private readonly ctx: Context,
    private readonly config: LarkBridgeConfig,
    readonly store: LarkBridgeStore,
  ) {
    this.instanceLock = new InstanceLock(config.dataDir)
    this.runtimes = new RuntimeCatalog(ctx)
    this.workspaces = new WorkspaceGrouping(ctx, store)
    this.platform = new LarkPlatformManager(config.dataDir)
    this.sessionViewer = new LarkSessionViewerService(ctx, store)
    this.topicBoardViewer = new TopicBoardViewerService(store, () => this.sessionViewer)
    this.directoryEnricher = new LarkDirectoryEnricher(this.platform, () => this.store.listBots())
    this.cliAuth = ensureCliAuthEndpoint(config.dataDir, config.publicBaseUrl, { deferWrite: true })
    this.operatorAuth = ensureOperatorAuth(config.dataDir)
    const notifyActivityChange = () => this.notifyDrainWaitersIfQuiescent()

    this.connections = new BotConnectionPool({
      ctx,
      store,
      runtimes: this.runtimes,
      workspaces: this.workspaces,
      platform: this.platform,
      directoryEnricher: this.directoryEnricher,
      isDisposed: () => this.disposed,
      isDraining: () => this.phase === 'draining' || this.phase === 'stopping',
      onInboundMessage: (botId, transport, msg) =>
        this.inbound.handleInbound(botId, transport, msg),
      onMessageRecalled: (botId, transport, event) =>
        this.inbound.handleMessageRecalled(botId, transport, event),
      onMessageReactionCreated: (_botId, _transport, event) => {
        this.backoffCoordinator.observeReaction(event)
      },
      onCardAction: async (action) => {
        const approvalResult = await this.approvals.handleCardAction(action.actionValue, {
          ...(action.operatorOpenId ? { operatorOpenId: action.operatorOpenId } : {}),
          botId: action.botId,
          ...(action.messageId ? { messageId: action.messageId } : {}),
        })
        if (approvalResult !== undefined) {
          return approvalResult
        }
        const askUserResult = await this.questions.handleCardAction(action)
        if (askUserResult !== undefined) {
          return askUserResult
        }
        const topicBoardResult = await this.topicBoard?.handleCardAction(action)
        if (topicBoardResult !== undefined) {
          return topicBoardResult
        }
        const toast = await this.reminders.handleCardAction(action.actionValue, {
          ...(action.operatorOpenId ? { operatorOpenId: action.operatorOpenId } : {}),
        })
        return toast ? { toast } : undefined
      },
      onBotReady: (botId) => {
        if (this.phase === 'draining' || this.disposed) return
        void this.inbound.recoverStalePendingTurns(botId).catch((err) => {
          this.ctx.logger.warn(
            `[workmate] bot "${botId}" pending turn recovery warning: ${err instanceof Error ? err.message : String(err)}`,
          )
        })
      },
      onChatsSynced: (_botId, chats) => {
        if (this.disposed || chats.length === 0) return
        const chatIds = chats.map((c) => c.chatId)
        void this.collabTeamService?.refreshBindingsForChats(chatIds).catch(() => {})
        void this.peerCollab?.refreshLocalPeerOpenIdsForChats(chatIds).catch(() => {})
      },
    })
    store.attachBotOpenIdProvider(
      (botId) => this.connections.getTransport(botId)?.state?.botOpenId,
    )
    this.splitBrain = this.connections.splitBrain

    this.sessions = new SessionCoordinator({
      ctx,
      dataDir: config.dataDir,
      store,
      runtimes: this.runtimes,
      workspaces: this.workspaces,
      instrumentAgent: (agent) => this.schedules.instrumentAgent(agent),
      disposeReminderHandle: async (sessionId) => {
        this.approvals.clearSessionGrants(sessionId)
        await this.reminders.disposeSessionHandle(sessionId)
      },
    })

    const persistedConcurrencyLimits =
      typeof store.getRuntimeConcurrencyLimits === 'function'
        ? store.getRuntimeConcurrencyLimits()
        : undefined
    this.runtimeLimiter = new RuntimeConcurrencyLimiter(
      config.maxConcurrentTurnsPerRuntime ?? DEFAULT_MAX_CONCURRENT_TURNS_PER_RUNTIME,
      persistedConcurrencyLimits,
    )

    this.topics = new TopicService({
      ctx,
      store,
      getTransport: (botId) => this.connections.getTransport(botId),
      getExecutingTurnContext: (sessionId) => this.inbound?.getExecutingTurnContext(sessionId),
      claimActiveTurnReaction: (input) => this.inbound?.claimActiveTurnReaction(input),
      hasPendingInteractionForSession: (sessionId) =>
        Boolean(
          this.approvals?.listPending().some((p) => p.sessionId === sessionId) ||
            this.questions?.listPending().some((q) => q.sessionId === sessionId),
        ),
      isDisposed: () => this.disposed,
    })

    this.topicBoard = new TopicBoardService({
      ctx,
      store,
      topics: this.topics,
      getTransport: (botId) => this.connections.getTransport(botId),
      getAdvertisedWebOrigin: () => this.getAdvertisedWebOrigin(),
      sessionWebUrl: (sid) => this.sessionWebUrl(sid),
      buildPublicBoardUrl: (origin, chatId) => this.topicBoardViewer.buildBoardUrl(origin, chatId),
      verifyBoardTicket: (chatId, ticket, nowMs) =>
        this.topicBoardViewer.verifyTicket(chatId, ticket, nowMs),
      listChatMembers: (botId, chatId) =>
        this.listGroupMembers(botId, chatId, { includeAvatars: false }),
      unbindTopicSession: (topic) => this.unbindTopicSession(topic),
      isDisposed: () => this.disposed,
    })

    this.titleGuard = new SessionTitleGuard(
      ctx,
      store,
      this.workspaces,
      (sid) => this.sessions.archiveManagedSession(sid),
      (sid, cleanTitle) => {
        this.topics.syncGeneratedTitle(sid, cleanTitle)
      },
    )

    const triageRecorder = new TriageSessionRecorder(ctx, store, this.workspaces)
    const triagePersistence =
      typeof store.loadTriageContextScopes === 'function'
        ? {
            loadTriageContextScopes: (minUpdatedAtMs?: number) =>
              store.loadTriageContextScopes(minUpdatedAtMs),
            upsertTriageContextScope: (
              scopeKey: string,
              kind: 'history' | 'worker_reply' | 'ephemeral_thread',
              payloadJson: string,
              updatedAtMs: number,
            ) => store.upsertTriageContextScope(scopeKey, kind, payloadJson, updatedAtMs),
            deleteTriageContextScope: (
              scopeKey: string,
              kind?: 'history' | 'worker_reply' | 'ephemeral_thread',
            ) => store.deleteTriageContextScope(scopeKey, kind),
            pruneTriageContextScopes: (cutoffMs: number) =>
              store.pruneTriageContextScopes(cutoffMs),
          }
        : undefined
    this.triage = new LlmTriageService(ctx, this.runtimes, triageRecorder, {
      ...(triagePersistence ? { persistence: triagePersistence } : {}),
      ...(typeof store.resolvePrimaryRouteKey === 'function'
        ? { resolvePrimaryRouteKey: (routeKey) => store.resolvePrimaryRouteKey(routeKey) }
        : {}),
      onActivityChange: notifyActivityChange,
    })
    this.memory = new MemoryService(config.dataDir, store)

    this.peerCollab = new PeerCollabService({
      ctx,
      store,
      connections: this.connections,
      getFacade: () => this.facade,
      getInbound: () => this.inbound,
      getSchedules: () => this.schedules,
    })

    this.localPeerBus = new LocalPeerBus({
      ctx,
      store,
      connections: this.connections,
      sessions: this.sessions,
      runtimes: this.runtimes,
      memory: this.memory,
      triage: this.triage,
      shutdownSignal: this.shutdownController.signal,
      getFacade: () => this.facade,
      getInbound: () => this.inbound,
      getCollabService: () => this.peerCollab,
      resolveAutomationOriginHuman: (sessionId) => {
        const reminderCtx = this.reminders?.getReminderIdentityContext(sessionId)
        if (reminderCtx) {
          return normalizeOriginHuman({
            ...(reminderCtx.creatorUnionId ? { unionId: reminderCtx.creatorUnionId } : {}),
            ...(reminderCtx.creatorOpenId ? { openId: reminderCtx.creatorOpenId } : {}),
            ...(reminderCtx.creatorName ? { name: reminderCtx.creatorName } : {}),
          })
        }
        const scheduleCtx = this.schedules?.getScheduleIdentityContext(sessionId)
        if (scheduleCtx) {
          return resolveScheduledDelegatedOriginHuman({
            delegateCreatorIdentity: scheduleCtx.delegateCreatorIdentity,
            runAsUnionId: scheduleCtx.runAsUnionId,
            creatorUnionId: scheduleCtx.creatorUnionId,
            creatorName: scheduleCtx.creatorName,
            findMember: (key) => this.identity?.findMember(key),
          })
        }
        return undefined
      },
      isAutomationSession: (sessionId) =>
        Boolean(
          this.reminders?.getReminderIdentityContext(sessionId) ||
            this.schedules?.getScheduleIdentityContext(sessionId) ||
            this.dreaming?.getDreamingIdentityContext(sessionId),
        ),
    })
    this.peerCollab.attachLocalBus(this.localPeerBus)
    this.peerCollab.attachBackoffCoordinator(this.backoffCoordinator)
    this.collabTeamService = new CollabTeamService({
      store,
      connections: this.connections,
      syncGroupWorkspace: (botId, chatId) => this.syncGroupWorkspace(botId, chatId),
      invalidateSessionViewer: () => this.sessionViewer?.invalidateAccess(),
    })
    this.collabTeams = new CollabTeamBuilderService({
      store,
      platform: this.platform,
      connections: this.connections,
      peerCollab: this.peerCollab,
      teamService: this.collabTeamService,
      syncGroupWorkspace: (botId, chatId) => this.syncGroupWorkspace(botId, chatId),
    })

    this.identity = new MemberIdentityService({
      dataDir: config.dataDir,
      endpointFile: this.cliAuth.endpointFile,
      db: store.db,
      logger: ctx.logger,
      resolveCliSessionIdentity: (rawSessionId, extSessionId) =>
        this.facade.resolveCliSessionIdentity(rawSessionId, extSessionId),
      getExecutingTurnContext: (sessionId) => this.inbound.getExecutingTurnContext(sessionId),
      resolveAutomationSessionContext: (sessionId) =>
        this.reminders?.getReminderIdentityContext(sessionId) ??
        this.schedules?.getScheduleIdentityContext(sessionId) ??
        this.dreaming?.getDreamingIdentityContext(sessionId),
      getBotAdminUsers: (botId) => {
        const bot = this.store.getBot(botId)
        return bot ? { botName: bot.name, adminUsers: bot.adminUsers } : undefined
      },
      resolveUserUnionId: async (botId, openId) => {
        const bot = this.store.getBot(botId)
        if (!bot) return undefined
        const transport = this.connections.getTransport(bot.id) ?? this.connections.transportFor(bot)
        const cached = transport.getCachedUserProfile?.(openId)
        if (cached?.unionId?.trim()) {
          this.store.upsertSenderProfile?.({
            botId: bot.id,
            openId,
            unionId: cached.unionId.trim(),
            ...(cached.name?.trim() ? { name: cached.name.trim() } : {}),
            ...(cached.avatarUrl ? { avatarUrl: cached.avatarUrl } : {}),
            senderType: 'user',
          })
          return {
            unionId: cached.unionId.trim(),
            ...(cached.name?.trim() ? { displayName: cached.name.trim() } : {}),
          }
        }
        const summary = await transport.resolveUserSummary?.(openId).catch(() => undefined)
        if (summary?.unionId?.trim()) {
          this.store.upsertSenderProfile?.({
            botId: bot.id,
            openId,
            unionId: summary.unionId.trim(),
            ...(summary.name?.trim() ? { name: summary.name.trim() } : {}),
            ...(summary.avatarUrl ? { avatarUrl: summary.avatarUrl } : {}),
            senderType: 'user',
          })
          return {
            unionId: summary.unionId.trim(),
            ...(summary.name?.trim() ? { displayName: summary.name.trim() } : {}),
          }
        }
        return undefined
      },
      resolveLarkAppCredentials: (botId) => {
        const bot =
          (botId ? this.store.getBot(botId) : undefined) ??
          this.store.listBots().find((b) => b.enabled && b.larkAppId && b.larkAppSecret) ??
          this.store.listBots().find((b) => b.larkAppId && b.larkAppSecret)
        if (!bot?.larkAppId || !bot?.larkAppSecret) return undefined
        return {
          appId: bot.larkAppId,
          appSecret: bot.larkAppSecret,
          brand: 'feishu',
        }
      },
    })

    this.inbound = new InboundPipeline({
      ctx,
      dataDir: config.dataDir,
      store,
      runtimes: this.runtimes,
      connections: this.connections,
      sessions: this.sessions,
      runtimeLimiter: this.runtimeLimiter,
      listenerDebounceEnabled: config.idleSweepIntervalMs > 0,
      ...(config.listenerDebounceOverrideMs !== undefined
        ? { listenerDebounceOverrideMs: config.listenerDebounceOverrideMs }
        : {}),
      memory: this.memory,
      identity: this.identity,
      triage: this.triage,
      peerCollab: this.peerCollab,
      topics: this.topics,
      topicBoard: this.topicBoard,
      titleGuard: this.titleGuard,
      shutdownSignal: this.shutdownController.signal,
      isDisposed: () => this.disposed,
      isDraining: () => this.phase === 'draining' || this.phase === 'stopping',
      onActivityChange: notifyActivityChange,
      onHotReloadRecoveryUpdated: (report) => this.pluginUpdater?.applyRecoveryReport(report),
      onTriageRecorded: (input) => this.observability?.recordTriageEvaluation(input),
      sessionWebUrl: (sid) => this.sessionWebUrl(sid),
      issueConsoleLoginLink: (input) => this.issueConsoleLoginLink(input),
    })

    this.facade = new AgentToolFacade({
      ctx,
      store,
      connections: this.connections,
      sessions: this.sessions,
      inbound: this.inbound,
      getSchedules: () => this.schedules,
      getReminders: () => this.reminders,
      sessionWebUrl: (sid) => this.sessionWebUrl(sid),
      resolveExternalSessionId: (extId) => this.resolveExternalSessionId(extId),
      resolveCanonicalMemberId: (input) => this.identity.resolveCanonicalMemberId(input),
      resolveMemberUnionId: (unionIdOrSlug) => this.identity.findMember(unionIdOrSlug)?.unionId,
    })

    this.schedules = new ScheduleNotifier({
      ctx,
      store,
      workspaces: this.workspaces,
      memory: this.memory,
      peerCollab: this.peerCollab,
      findIdentityMember: (key) => this.identity.findMember(key),
      getBotOpenId: (botId) => this.connections.getTransport(botId)?.state.botOpenId,
      getCachedUserName: (botId, openId) =>
        this.connections.getTransport(botId)?.getCachedUserName?.(openId),
      sendScheduleMessage: (input) => this.facade.sendScheduleMessage(input),
    })

    this.dreaming = new DreamingService({
      ctx,
      dataDir: config.dataDir,
      store,
      memory: this.memory,
      getReminders: () => this.reminders,
      runtimes: this.runtimes,
      workspaces: this.workspaces,
      runtimeLimiter: this.runtimeLimiter,
      shutdownSignal: this.shutdownController.signal,
      onActivityChange: notifyActivityChange,
      runTurn: (agent, content, options) =>
        runTurnAndCollectReply(this.ctx, agent, content, {
          signal: this.shutdownController.signal,
          ...(options?.cancelSignal ? { cancelSignal: options.cancelSignal } : {}),
        }),
    })

    this.reminders = new ProactiveReminderService({
      ctx,
      store,
      runtimes: this.runtimes,
      workspaces: this.workspaces,
      memory: this.memory,
      runtimeLimiter: this.runtimeLimiter,
      shutdownSignal: this.shutdownController.signal,
      dispatchStaggerMs:
        config.reminderDispatchStaggerMs ?? (config.idleSweepIntervalMs > 0 ? 3_000 : 0),
      onActivityChange: notifyActivityChange,
      getExecutingTurnContext: (sessionId) => this.inbound.getExecutingTurnContext(sessionId),
      resolveCanonicalMemberId: (input) => this.identity.resolveCanonicalMemberId(input),
      resolveMemberName: (botId, chatId, openId) =>
        this.facade.resolveMemberName(botId, chatId, openId),
      listRecentMessages: (botId, opts) =>
        this.connections.getTransport(botId)?.listMessages(opts) ?? Promise.resolve([]),
      runTurn: (agent, content) =>
        runTurnAndCollectReply(this.ctx, agent, content, {
          signal: this.shutdownController.signal,
          onSilenceInvalidated: () => {
            this.reminders.clearSessionSilent(String(agent.session.id))
          },
          onUnsentSubstantiveChange: (text) => {
            this.reminders.setSessionUnsentSubstantiveReply(String(agent.session.id), text)
          },
        }),
      sendOriginCard: (origin, card) => this.facade.sendOriginCard(origin, card),
      patchOriginCard: (botId, messageId, card) =>
        this.facade.patchOriginCard(botId, messageId, card),
      deliverReminderOutput: (input) => this.facade.deliverReminderOutput(input),
    })

    const interactiveHost = {
      ctx,
      store,
      sessionWebUrl: (sid: string) => this.sessionWebUrl(sid),
      getExecutingTurnContext: (sid: string) => this.inbound.getExecutingTurnContext(sid),
      getActiveScheduleContext: (sid: string) => {
        const sc = this.schedules.getActiveSessionContext(sid)
        const target = sc?.targets[0]
        if (!sc || !target) return undefined
        return {
          botId: target.botId,
          chatId: target.chatId,
          deliveryMode: sc.deliveryMode,
        }
      },
      sendOriginCard: (origin: Parameters<typeof this.facade.sendOriginCard>[0], card: Record<string, unknown>) =>
        this.facade.sendOriginCard(origin, card),
      patchOriginCard: (botId: string, messageId: string, card: Record<string, unknown>) =>
        this.facade.patchOriginCard(botId, messageId, card),
      resolveMemberName: (botId: string, chatId: string, openId: string) =>
        this.facade.resolveMemberName(botId, chatId, openId),
      onInteractionPending: (input: {
        readonly sessionId: string
        readonly botId: string
        readonly chatId: string
        readonly chatType: 'p2p' | 'group'
        readonly replyToMessageId?: string
        readonly kind: 'approval' | 'ask_user'
      }) => {
        void this.topics
          .markWaitingBySession({
            sessionId: input.sessionId,
            botId: input.botId,
            chatId: input.chatId,
            chatType: input.chatType,
            ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
            reason: input.kind,
          })
          .catch((err) => {
            // Non-fatal topic waiting status sync error must never block approval/question flow.
            this.ctx.logger.warn(
              `[workmate][topics] markWaitingBySession failed: ${err instanceof Error ? err.message : String(err)}`,
            )
          })
      },
      onInteractionSettled: (input: {
        readonly sessionId: string
        readonly botId: string
        readonly chatId: string
        readonly chatType: 'p2p' | 'group'
        readonly replyToMessageId?: string
        readonly kind: 'approval' | 'ask_user'
      }) => {
        void this.topics
          .markActiveAfterInteractionBySession({
            sessionId: input.sessionId,
            chatId: input.chatId,
            chatType: input.chatType,
            ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
          })
          .catch((err) => {
            // Non-fatal topic active status sync error must never block approval/question settlement.
            this.ctx.logger.warn(
              `[workmate][topics] markActiveAfterInteractionBySession failed: ${err instanceof Error ? err.message : String(err)}`,
            )
          })
      },
      onHumanWaitChanged: (input: {
        readonly sessionId: string
        readonly interactionId: string
        readonly waiting: boolean
        readonly kind: 'approval' | 'ask_user'
      }) => {
        if (input.waiting) {
          this.localPeerBus.beginSessionHumanWait(input.sessionId, input.interactionId)
        } else {
          this.localPeerBus.endSessionHumanWait(input.sessionId, input.interactionId)
        }
      },
    }
    this.approvals = new FeishuApprovalService(interactiveHost)
    this.questions = new FeishuAskUserService(interactiveHost)

    this.pluginUpdater = new PluginUpdateService({
      ctx,
      dataDir: config.dataDir,
      lifecycle: {
        getLifecycleStatus: () => this.getLifecycleStatus(),
        beginDrain: (opts) => this.beginDrain(opts),
        waitForDrain: (timeoutMs, signal) => this.waitForDrain(timeoutMs, signal),
        cancelDrain: () => this.cancelDrain(),
        prepareHotReloadSwap: (operationId) => {
          markBridgeHotReloadSwap(config.dataDir, operationId)
        },
        finishHotReloadSwap: (operationId, opts) => {
          clearBridgeHotReloadSwap(config.dataDir, operationId)
          if (opts?.disposeDetached) {
            void sweepUnclaimedDetachedHandles(config.dataDir, { forceAll: true }).catch(() => {})
          }
        },
        countActiveExternalAgents: () => {
          try {
            const extSvc = this.ctx.get('externalRuntimes' as never) as
              | {
                  list?: () => readonly { id: string }[]
                  listExposedPresets?: () => readonly { presetId: string }[]
                }
              | undefined
            if (!extSvc) return 0
            const externalIds = new Set<string>([
              ...(extSvc.list?.().map((r) => r.id) ?? []),
              ...(extSvc.listExposedPresets?.().map((p) => p.presetId) ?? []),
            ])
            if (externalIds.size === 0) return 0
            const agents = this.ctx.agents?.list?.() ?? []
            return agents.filter((agent) => {
              if (agent.status === 'idle') return false
              const preset = (agent.session?.header as { agentPreset?: string } | undefined)
                ?.agentPreset
              return typeof preset === 'string' && externalIds.has(preset)
            }).length
          } catch {
            return 0
          }
        },
        recordUpdateEvent: (summary, isError) => {
          try {
            this.store.recordEvent({
              botId: 'system',
              kind: isError ? 'error' : 'lifecycle',
              summary,
            })
          } catch {
            // Ignore audit error during teardown/reload.
          }
        },
      },
    })

    this.promptGenerator = new PromptGeneratorService({
      ctx,
      store,
      runtimes: this.runtimes,
      workspaces: this.workspaces,
      runtimeLimiter: this.runtimeLimiter,
      shutdownSignal: this.shutdownController.signal,
    })

    this.observability = new ObservabilityService({
      ctx,
      dataDir: config.dataDir,
      store,
      startedAtMs: this.startedAtMs,
      enableBackgroundTimers: config.idleSweepIntervalMs > 0,
      listBotStatuses: () => this.listBotStatuses(),
      getTransportDiagnostics: (botId) => this.connections.getDiagnosticsSnapshot(botId),
      getCachedUserProfile: (botId, openId) =>
        this.connections.getTransport(botId)?.getCachedUserProfile?.(openId),
      syncGroupMemberProfiles: async (botId, chatId) => {
        const res = await this.connections.ensureGroupMembersSynced(botId, chatId, {
          includeAvatars: false,
        })
        return res.updatedProfiles
      },
      listSplitBrainAlerts: () => this.splitBrain.listAlerts(),
      getLifecycleStatus: () => this.getLifecycleStatus(),
      getConcurrencyStats: () => {
        const sessionStats = this.sessions.getRuntimeConcurrencyStats()
        const limiterStats = this.runtimeLimiter.getStats()
        return {
          activeActors: sessionStats.activeActors,
          queuedTurns: sessionStats.queuedTurns + limiterStats.queued,
        }
      },
      getDiagnosticAlerts: () => this.getDiagnostics().alerts,
      getConfiguredScheduleCount: () =>
        this.store.listScheduleBindings().filter((s) => s.enabled).length,
      readExternalUsageLedger: (runtimeId, externalId, opts) =>
        this.runtimes.readExternalUsageLedger(runtimeId, externalId, opts),
    })
  }

  // Test-compatible accessors preserving direct delegation without duplicating state.
  private get transports() {
    return this.connections.transports
  }

  private get inFlightTurns() {
    return this.sessions.inFlightTurns
  }

  private handleInbound(
    botId: string,
    transport: LarkBotTransport,
    msg: InboundLarkMessage,
  ): Promise<void> {
    return this.inbound.handleInbound(botId, transport, msg)
  }

  /**
   * Acquires the per-dataDir instance lock (idempotent). Called before binding
   * HTTP routes or mutating `cli-endpoint.json` so a conflicting secondary
   * process never overwrites the live instance's CLI endpoint file.
   */
  async acquireInstanceLock(): Promise<void> {
    if (this.config.enableInstanceLock === false || this.instanceLock.status().held) {
      return
    }
    const lockStatus = await this.instanceLock.acquireAsync({
      ...(this.config.instanceLockWaitMs !== undefined
        ? { waitMs: this.config.instanceLockWaitMs }
        : {}),
    })
    if (lockStatus.recoveredStaleLock) {
      this.ctx.logger.warn(
        `[workmate] recovered stale instance lock from PID=${lockStatus.recoveredStaleLock.pid} (${lockStatus.recoveredStaleLock.host})`,
      )
    }
  }

  syncLocalCliAndSkill(): void {
    if (this.config.autoInstallCliAndSkill === false) return
    installLocalCliAndSkill(this.config.dataDir, this.cliAuth.endpointFile, {
      logger: this.ctx.logger,
      extraSkillDirs: this.runtimes.listSkillDirs(),
      ...(this.config.syncGlobalCliAndSkill !== undefined
        ? { syncGlobalPaths: this.config.syncGlobalCliAndSkill }
        : {}),
    })
    this.identity.syncShims()
  }

  async start(): Promise<void> {
    this.phase = 'starting'
    await this.acquireInstanceLock()
    this.persistCliEndpointIfReady()

    this.sessionViewer.attachToHost()
    this.syncLocalCliAndSkill()
    if (typeof this.ctx.inject === 'function') {
      let runtimeSyncDisposed = false
      const runtimeFork = this.ctx.inject(['externalRuntimes' as never], () => {
        if (runtimeSyncDisposed || this.disposed) return
        this.persistCliEndpointIfReady()
        this.syncLocalCliAndSkill()
      })
      this.disposers.push(() => {
        runtimeSyncDisposed = true
        try {
          ;(runtimeFork as { dispose?: () => void } | undefined)?.dispose?.()
        } catch {
          // Ignore fork dispose errors during shutdown.
        }
      })
    }

    this.disposers.push(this.workspaces.install())
    this.disposers.push(this.observability.install())
    this.disposers.push(this.installExternalBindingPersistence())
    this.approvals.start()
    this.questions.start()
    this.schedules.start()
    this.dreaming.start(this.config.idleSweepIntervalMs > 0 ? 60_000 : 0)
    await this.reminders.recoverStaleRunningReminders().catch((err) => {
      this.ctx.logger.warn(
        `[workmate] stale reminder recovery warning: ${err instanceof Error ? err.message : String(err)}`,
      )
    })
    this.disposers.push(this.titleGuard.install())
    await this.workspaces.reconcileBindings()

    await this.connections.startAllEnabled()
    if (!this.disposed) {
      this.reminders.start(this.config.idleSweepIntervalMs > 0 ? 30_000 : 0)
    }
    this.phase = 'running'

    await this.inbound.recoverStalePendingTurns().catch((err) => {
      this.ctx.logger.warn(
        `[workmate] stale pending turn recovery warning: ${err instanceof Error ? err.message : String(err)}`,
      )
    })
    const hotReloadReport = getHotReloadRecoveryReport(this.config.dataDir, this.startedAtMs - 180_000)
    if (hotReloadReport) {
      this.pluginUpdater.applyRecoveryReport(hotReloadReport)
    }
    clearBridgeHotReloadSwap(this.config.dataDir)
    void sweepUnclaimedDetachedHandles(this.config.dataDir).catch(() => {})

    void this.schedules.refreshScheduleContextCache().catch((err) => {
      if (this.disposed || this.store.isOpen === false) return
      this.ctx.logger.warn(
        `[workmate] schedule context cache refresh warning: ${err instanceof Error ? err.message : String(err)}`,
      )
    })
    void this.backfillExternalSessionLinks().catch((err) => {
      this.ctx.logger.warn(
        `[workmate] external session link backfill warning: ${err instanceof Error ? err.message : String(err)}`,
      )
    })
    void this.titleGuard.reconcileHistoricalSessions().catch((err) => {
      this.ctx.logger.warn(
        `[workmate] historical session reconciliation warning: ${err instanceof Error ? err.message : String(err)}`,
      )
    })
    queueMicrotask(() => {
      if (this.disposed || this.store.isOpen === false) return
      this.triage.context.prunePersisted()
      try {
        this.store.purgeExpiredPendingAuthMeta?.()
      } catch {
        // Best-effort startup cleanup.
      }
    })

    if (this.config.idleSweepIntervalMs > 0) {
      this.idleTimer = setInterval(
        () => {
          if (this.phase === 'draining' || this.disposed) return
          void this.sweepIdleBindings()
            .then(() =>
              this.workspaces.reconcileBindings().catch((err) => {
                if (this.disposed || this.store.isOpen === false) return
                this.ctx.logger.warn(
                  `[workmate] periodic workspace reconciliation warning: ${err instanceof Error ? err.message : String(err)}`,
                )
              }),
            )
            .catch((err) => {
              if (this.disposed || this.store.isOpen === false) return
              this.ctx.logger.warn(
                `[workmate] idle binding sweep warning: ${err instanceof Error ? err.message : String(err)}`,
              )
            })
            .finally(() => {
              if (this.disposed || this.store.isOpen === false) return
              try {
                this.triage.context.prunePersisted()
                this.store.purgeExpiredPendingAuthMeta?.()
                this.store.pruneOldPeerCollabEvents?.(
                  Date.now() - DEFAULT_PEER_COLLAB_RETENTION_MS,
                )
                this.store.pruneOldCollabTaskSessions?.(
                  Date.now() - DEFAULT_COLLAB_TASK_RETENTION_MS,
                )
              } catch {
                // Best-effort retention pruning.
              }
              this.maybeCheckpointWal()
            })
        },
        this.config.idleSweepIntervalMs,
      )
      this.idleTimer.unref?.()
    }
  }

  getLifecycleStatus(): BridgeLifecycleStatus {
    const activeTurns = this.inbound.listActiveTurnSummaries()
    const activeTurnsCount = this.inbound.getActiveCount()
    const activeTriageCount = this.triage.getActiveCount()
    const activeRemindersCount = this.reminders.getActiveCount()
    const activeDreamingCount = this.dreaming.getActiveCount()
    const totalInFlight =
      activeTurnsCount + activeTriageCount + activeRemindersCount + activeDreamingCount
    const persistedPendingTurns =
      this.store.isOpen === false
        ? 0
        : typeof this.store.countPendingTurns === 'function'
          ? this.store.countPendingTurns()
          : this.store.listPendingTurns().length
    return {
      phase: this.phase,
      draining: this.phase === 'draining',
      ...(this.drainRequestedAtMs ? { drainRequestedAtMs: this.drainRequestedAtMs } : {}),
      ...(this.drainReason ? { drainReason: this.drainReason } : {}),
      drained: totalInFlight === 0,
      activeTurns,
      activeTriageCount,
      activeRemindersCount,
      activeDreamingCount,
      totalInFlight,
      persistedPendingTurns,
      pid: process.pid,
      startedAtMs: this.startedAtMs,
    }
  }

  /**
   * Enters graceful maintenance drain: pauses inbound Feishu WSClient intake and
   * background reminder/dreaming dispatches while keeping REST clients alive so
   * every currently running turn can complete and deliver its final reply cleanly.
   */
  async beginDrain(options: { readonly reason?: string } = {}): Promise<BridgeLifecycleStatus> {
    if (this.disposed) return this.getLifecycleStatus()
    if (this.phase !== 'draining') {
      this.phase = 'draining'
      this.drainRequestedAtMs = Date.now()
      this.drainReason = options.reason?.trim() || 'operator_drain'
      this.reminders.pauseDispatch()
      this.dreaming.pauseDispatch()
      this.inbound.flushListenerDebounce()
      await this.connections.pauseAllInbound()
      this.store.recordEvent({
        botId: 'system',
        kind: 'lifecycle',
        summary: `已进入优雅排空模式（停止接入新消息，等待在途任务完成：${this.drainReason}）`,
      })
    }
    return this.getLifecycleStatus()
  }

  /** Waits until all in-flight turns, triage calls, reminders and dreaming runs complete or timeout. */
  async waitForDrain(timeoutMs = 120_000, signal?: AbortSignal): Promise<BridgeLifecycleStatus> {
    const clampedTimeoutMs = Math.max(0, Math.min(timeoutMs, 15 * 60_000))
    const initial = this.getLifecycleStatus()
    if (initial.drained || clampedTimeoutMs === 0 || signal?.aborted) {
      return initial
    }

    await new Promise<void>((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(timeoutTimer)
        clearInterval(pollTimer)
        this.drainWaiters.delete(check)
        signal?.removeEventListener('abort', done)
        resolve()
      }
      const check = () => {
        if (this.disposed || this.getLifecycleStatus().drained) {
          done()
        }
      }
      const timeoutTimer = setTimeout(done, clampedTimeoutMs)
      timeoutTimer.unref?.()
      const pollTimer = setInterval(check, 250)
      pollTimer.unref?.()
      this.drainWaiters.add(check)
      signal?.addEventListener('abort', done, { once: true })
      check()
    })

    return this.getLifecycleStatus()
  }

  /** Exits graceful drain and resumes Feishu WSClient intake & background schedulers. */
  async cancelDrain(): Promise<BridgeLifecycleStatus> {
    if (this.disposed || this.phase !== 'draining') return this.getLifecycleStatus()
    this.phase = 'running'
    this.drainRequestedAtMs = undefined
    this.drainReason = undefined
    this.reminders.resumeDispatch()
    this.dreaming.resumeDispatch()
    await this.connections.resumeAllInbound()
    this.store.recordEvent({
      botId: 'system',
      kind: 'lifecycle',
      summary: '已取消排空模式并恢复飞书消息接入',
    })
    return this.getLifecycleStatus()
  }

  async stop(): Promise<void> {
    this.phase = 'stopping'
    this.disposed = true
    this.identity.dispose()
    const preserveLiveAgents = isBridgeHotReloadSwapping(this.config.dataDir)
    // 1. Snapshot recoverable in-flight turns to SQLite BEFORE aborting handles so
    //    no turn is prematurely failed or stripped of its Feishu reaction. During a
    //    `workmate` hot-reload swap, active host agents are kept alive for
    //    seamless event-stream reattachment by the reloaded instance.
    await this.inbound.suspendActiveTurnsForShutdown({ preserveLiveAgents })
    // Mark background proactive services as stopping BEFORE aborting `shutdownController`
    // so in-flight reminders interrupted by the abort stay `running` for startup recovery
    // instead of racing into `archived/error` before `reminders.stop()` runs.
    this.reminders.prepareShutdown()
    this.dreaming.prepareShutdown()
    this.collabTeams.dispose()
    this.localPeerBus.dispose()
    this.backoffCoordinator.dispose()
    this.approvals.dispose()
    this.questions.dispose()
    this.topicBoard.dispose()
    this.topics.dispose()
    this.runtimeLimiter.dispose()
    this.shutdownController.abort()
    this.sessionHandoff.dispose()
    this.consoleLogin.dispose()
    this.sessionViewer.dispose()
    this.schedules.stop()
    while (this.disposers.length > 0) {
      this.disposers.pop()?.()
    }
    if (this.idleTimer) {
      clearInterval(this.idleTimer)
      this.idleTimer = null
    }
    // 2. Dispose WS connections, agent handles and reminders in parallel within a
    //    strict 2.5s budget so SQLite WAL checkpoint and bridge.lock release always
    //    complete inside DSH host's 5s process shutdown grace window.
    await withShutdownBudget(
      Promise.allSettled([
        this.connections.stopAll(),
        this.sessions.disposeAll({ preserveActiveForHotReload: preserveLiveAgents }),
        this.reminders.stop(),
        this.dreaming.stop(),
      ]),
      SHUTDOWN_DISPOSE_BUDGET_MS,
    )
    this.triage.context.flushPersisted()
    this.triage.context.prunePersisted()
    this.store.flushSeenMessages?.()
    this.store.flushConfigSnapshot?.()
    this.instanceLock.release()
    this.phase = 'stopped'
    this.notifyDrainWaitersIfQuiescent(true)
  }

  private notifyDrainWaitersIfQuiescent(force = false): void {
    if (this.drainWaiters.size === 0) return
    if (!force && (this.disposed || this.store.isOpen === false)) return
    if (force || this.getLifecycleStatus().drained) {
      for (const wake of [...this.drainWaiters]) {
        wake()
      }
    }
  }

  // ── Diagnostics & Split-Brain ────────────────────────────────────────────

  getDiagnostics(): BridgeDiagnosticsPayload {
    return buildBridgeDiagnostics({
      store: this.store,
      botStatuses: this.listBotStatuses(),
      getTransportDiagnostics: (botId) => this.connections.getDiagnosticsSnapshot(botId),
      splitBrainAlerts: this.splitBrain.listAlerts(),
      instanceLock: this.instanceLock.status(),
      startedAtMs: this.startedAtMs,
    })
  }

  getObservability(options: {
    readonly window?: ObservabilityWindow
    readonly botId?: string
    readonly chatId?: string
    readonly senderId?: string
    readonly refreshStorage?: boolean
  } = {}): Promise<ObservabilityPayload> {
    return this.observability.getPayload(options)
  }

  getObservabilityActivityMatrix(options: {
    readonly month?: string
    readonly botId?: string
    readonly nowMs?: number
  } = {}) {
    return this.observability.getActivityMatrix(options)
  }

  getRuntimeSubscriptionQuotas(options?: {
    readonly refresh?: boolean
    readonly signal?: AbortSignal
  }) {
    return this.runtimes.listSubscriptionQuotas(options)
  }

  private buildCollabTaskRuntimeSnapshot(): CollabTaskRuntimeSnapshot {
    const runningSessionIds = this.sessions.listBusySessionIds()
    for (const turn of this.inbound.listActiveTurnSummaries()) {
      if (turn.sessionId) runningSessionIds.add(turn.sessionId)
    }
    const activeAsks = this.localPeerBus.listActiveAsks()
    for (const ask of activeAsks) {
      if (ask.ephemeralSessionId) runningSessionIds.add(ask.ephemeralSessionId)
    }
    const botAvatarById = new Map<string, string>()
    for (const status of this.listBotStatuses()) {
      if (status.avatarUrl?.trim()) {
        botAvatarById.set(status.botId, status.avatarUrl.trim())
      }
    }
    return {
      runningSessionIds,
      activeAsks,
      botAvatarById,
      sessionUrl: (sid) => this.sessionWebUrl(sid, { allowGuestViewer: false }),
    }
  }

  listCollabTasks(options: ListCollabTasksOptions = {}): ListCollabTasksResult {
    return this.store.listCollabTasks(options, this.buildCollabTaskRuntimeSnapshot())
  }

  getCollabTaskDetail(taskKey: string): CollabTaskDetail | undefined {
    return this.store.getCollabTaskDetail(taskKey, this.buildCollabTaskRuntimeSnapshot())
  }

  getPeerCollabObservability(options: {
    readonly window?: ObservabilityWindow
    readonly botId?: string
    readonly chatId?: string
    readonly limit?: number
  } = {}) {
    const window: ObservabilityWindow = options.window ?? '24h'
    const durationMs =
      window === '90d'
        ? 90 * 24 * 60 * 60_000
        : window === '30d'
          ? 30 * 24 * 60 * 60_000
          : window === '7d'
            ? 7 * 24 * 60 * 60_000
            : 24 * 60 * 60_000
    const sinceMs = Date.now() - durationMs
    const summary = this.store.summarizePeerCollab({
      sinceMs,
      ...(options.botId ? { botId: options.botId } : {}),
      ...(options.chatId ? { chatId: options.chatId } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
    })
    return {
      window,
      sinceMs,
      generatedAtMs: Date.now(),
      ...summary,
    }
  }

  recordApiTiming(route: string, durationMs: number): void {
    this.observability.recordApiTiming(route, durationMs)
  }

  getRuntimeConcurrencyConfig(): RuntimeConcurrencyConfigSnapshot {
    return this.runtimeLimiter.getConfigSnapshot()
  }

  /**
   * Persist and hot-apply a concurrency limit override for a runtime or launch profile.
   * Passing `maxConcurrent: null` removes the override so it inherits parent/default.
   */
  setRuntimeConcurrencyLimit(input: {
    readonly runtimeId: string
    readonly profileId?: string
    readonly maxConcurrent: number | null
  }): { readonly runtimeKey: string; readonly concurrency: RuntimeConcurrencyConfigSnapshot } {
    const cleanRuntimeId = input.runtimeId.trim()
    if (!cleanRuntimeId) {
      throw new Error('runtimeId is required')
    }
    if (cleanRuntimeId.includes('::')) {
      throw new Error('runtimeId must not contain "::"')
    }
    const cleanProfileId = input.profileId?.trim() || undefined
    if (cleanProfileId?.includes('::')) {
      throw new Error('profileId must not contain "::"')
    }
    const parsedLimit = parseRuntimeConcurrencyLimit(input.maxConcurrent)
    const runtimeKey = this.runtimes.resolveConcurrencyKey(cleanRuntimeId, cleanProfileId)
    this.store.setRuntimeConcurrencyLimit?.(runtimeKey, parsedLimit)
    this.runtimeLimiter.setOverride(runtimeKey, parsedLimit)
    return {
      runtimeKey,
      concurrency: this.runtimeLimiter.getConfigSnapshot(),
    }
  }

  clearSplitBrainAlert(botId: string): boolean {
    return this.splitBrain.clearAlert(botId)
  }

  // ── Bot Connection & Directory Facade ────────────────────────────────────

  listBotStatuses(): LarkBotStatus[] {
    return this.connections.listBotStatuses()
  }

  async syncBot(
    botId: string,
    options: { readonly preserveLocalDescription?: boolean } = {},
  ): Promise<void> {
    this.inbound.cancelDisabledTurns(botId)
    await this.connections.syncBot(botId, options)
  }

  cancelDisabledTurns(botId: string, chatId?: string): number {
    return this.inbound.cancelDisabledTurns(botId, chatId)
  }

  ensureBotProfileHydrated(botId: string): Promise<void> {
    return this.connections.ensureBotProfileHydrated(botId)
  }

  syncBotProfile(botId: string): Promise<LarkBotProfile | undefined> {
    return this.connections.syncBotProfile(botId)
  }

  syncBotBaselineEvents(
    botId: string,
    options?: LarkBaselineEventSyncOptions,
  ): Promise<{
    readonly bot: LarkBotConfig
    readonly result: LarkBaselineEventSyncResult
    readonly cardCallback?: LarkCardCallbackStatus
  }> {
    return this.connections.syncBotBaselineEvents(botId, options)
  }

  ensureDefaultCreatorAdmin(
    botId: string,
    options?: SeedDefaultCreatorAdminOptions,
  ): Promise<boolean> {
    return this.connections.ensureDefaultCreatorAdmin(botId, options)
  }

  hydrateAllowedUserProfiles(bot: LarkBotConfig): Promise<SubstituteTarget[]> {
    return this.connections.hydrateAllowedUserProfiles(bot)
  }

  hydrateAdminUserProfiles(bot: LarkBotConfig): Promise<SubstituteTarget[]> {
    return this.connections.hydrateAdminUserProfiles(bot)
  }

  hydrateSubstituteSenderProfiles(bot: LarkBotConfig): Promise<SubstituteTarget[]> {
    return this.connections.hydrateSubstituteSenderProfiles(bot)
  }

  listGroupMembers(
    botId: string,
    chatId: string,
    options: { readonly includeAvatars?: boolean } = {},
  ): Promise<LarkChatMember[]> {
    return this.connections.listGroupMembers(botId, chatId, options)
  }

  searchUsers(botId: string, query: string): Promise<LarkUserSearchHit[]> {
    return this.connections.searchUsers(botId, query)
  }

  syncJoinedChats(targetBotId?: string): Promise<DiscoveredLarkChat[]> {
    return this.connections.syncJoinedChats(targetBotId)
  }

  startAutoCreateBot(rawBody: Record<string, unknown>): Promise<LarkQrJobView> {
    return this.connections.startAutoCreateBot(rawBody)
  }

  importExistingOpenPlatformBot(
    rawBody: Record<string, unknown>,
  ): Promise<{ readonly bot: LarkBotConfig; readonly eventSync?: LarkBaselineEventSyncResult }> {
    return this.connections.importExistingOpenPlatformBot(rawBody)
  }

  generatePrompt(input: GeneratePromptInput): Promise<GeneratePromptOutput> {
    return this.promptGenerator.generate(input)
  }

  async syncGroupWorkspace(botId: string, chatId: string): Promise<void> {
    await this.workspaces.syncGroup(botId, chatId)
    await this.workspaces.reconcileBindings()
  }

  // ── Session Lifecycle Facade ─────────────────────────────────────────────

  unbindRoute(routeKey: string, options: { archive?: boolean } = {}): Promise<boolean> {
    this.triage.context.clearRoute(routeKey)
    return this.sessions.unbindRoute(routeKey, options)
  }

  sweepIdleBindings(now = Date.now()): Promise<number> {
    return this.sessions.sweepIdleBindings(now)
  }

  /**
   * Periodically flushes SQLite WAL frames in non-blocking PASSIVE mode during idle sweeps
   * and opportunistically truncates bloated WAL files when zero turns/tasks are in flight.
   */
  maybeCheckpointWal(now = Date.now()): boolean {
    if (this.disposed || this.phase === 'draining' || typeof this.store.checkpointWal !== 'function') {
      return false
    }
    try {
      const stats = this.store.getStorageStats()
      const elapsedMs = now - this.lastWalCheckpointAtMs
      const dueBySize = stats.walBytes >= WAL_PASSIVE_CHECKPOINT_THRESHOLD_BYTES
      const dueByTime = stats.walBytes > 0 && elapsedMs >= WAL_PERIODIC_CHECKPOINT_INTERVAL_MS
      if (!dueBySize && !dueByTime) return false

      const isIdle = this.getLifecycleStatus().totalInFlight === 0
      const result = this.store.checkpointWal({
        mode: 'PASSIVE',
        ...(isIdle ? { truncateAboveBytes: WAL_IDLE_TRUNCATE_THRESHOLD_BYTES } : {}),
      })
      this.lastWalCheckpointAtMs = now
      if (result.truncated && result.beforeWalBytes > result.afterWalBytes) {
        this.ctx.logger.info(
          `[workmate] periodic WAL checkpoint truncated ${Math.round(result.beforeWalBytes / 1024)} KB -> ${Math.round(result.afterWalBytes / 1024)} KB`,
        )
      }
      return true
    } catch (err) {
      this.ctx.logger.warn(
        `[workmate] periodic WAL checkpoint warning: ${err instanceof Error ? err.message : String(err)}`,
      )
      return false
    }
  }

  recoverStalePendingTurns(botId?: string, nowMs = Date.now()): Promise<number> {
    return this.inbound.recoverStalePendingTurns(botId, nowMs)
  }

  listArchivedSessionIds(): string[] {
    return this.workspaces.listArchivedSessionIds()
  }

  async unbindTopicSession(topic: ChatTopicRecord): Promise<void> {
    const routeKeys = new Set<string>()
    if (topic.latestSessionId) {
      const bySession = this.store.getBindingBySessionId?.(topic.latestSessionId)
      if (bySession && bySession.chatId === topic.chatId) {
        routeKeys.add(bySession.routeKey)
      }
    }
    const anchors = new Set(
      [topic.topicAnchor, topic.threadId, topic.rootMessageId].filter(
        (v): v is string => Boolean(v?.trim()),
      ),
    )
    for (const binding of this.store.listBindings()) {
      if (binding.chatId !== topic.chatId) continue
      const scopes = [
        extractRouteScope(binding.routeKey),
        ...(binding.aliasRouteKeys ?? []).map((k) => extractRouteScope(k)),
      ]
      if (scopes.some((s) => anchors.has(s))) {
        routeKeys.add(binding.routeKey)
      }
    }
    for (const routeKey of routeKeys) {
      await this.sessions.unbindRoute(routeKey, { archive: true }).catch(() => {})
    }
  }

  // ── Web Origin & Session Handoff ─────────────────────────────────────────

  bindLiveWebOrigin(
    origin: string,
    connection?: LiveConnectionLike,
    webServer?: unknown,
  ): void {
    const clean = origin.trim().replace(/\/+$/, '')
    if (!clean) return
    this.liveWebOrigin = clean
    if (connection) {
      this.liveConnection = connection
    }
    if (webServer !== undefined) {
      this.liveWebServer = webServer
    }
    this.persistCliEndpointIfReady()
  }

  private persistCliEndpointIfReady(): void {
    if (this.config.enableInstanceLock !== false && !this.instanceLock.status().held) {
      return
    }
    // Prefer the live local listener origin so local `workmate` CLI calls talk
    // directly to this process without detouring through an external reverse proxy.
    const targetBase = this.liveWebOrigin || this.config.publicBaseUrl.trim()
    if (targetBase) {
      this.cliAuth.updateBaseUrl(targetBase, {
        ambientSessionEnvKeys: this.runtimes.listAmbientSessionEnvKeys(),
      })
    }
  }

  private isAuthenticatedEntryUrl(candidateUrl: string, baseUrl: string): boolean {
    try {
      const candidate = new URL(candidateUrl)
      if (candidate.protocol !== 'http:' && candidate.protocol !== 'https:') return false
      if (candidate.searchParams.has('token') && candidate.searchParams.get('token')?.trim()) {
        return true
      }
      const base = new URL(baseUrl)
      return candidate.href !== base.href && Boolean(candidate.search)
    } catch {
      return false
    }
  }

  /**
   * Checks whether this host can mint an authenticated entry URL without invoking
   * `connection.authenticatedUrl` prematurely on DSH 0.2.2-rc.5.
   */
  canResolveAuthenticatedEntryUrl(baseUrl: string): boolean {
    const conn =
      this.liveConnection ??
      (this.ctx.get('connection' as never) as { authenticatedUrl?: (url: string) => string } | undefined)
    if (typeof conn?.authenticatedUrl === 'function') return true
    return Boolean(this.resolveAuthenticatedEntryUrl(baseUrl))
  }

  /**
   * Resolves a DSH authenticated entry URL across both:
   * - DSH 0.2.2-rc.5 (`connection.authenticatedUrl(baseUrl)`)
   * - DSH 0.2.3-alpha.2+ (`ctx.emit(webServer, 'webserver/entry-url', baseUrl, entries)`)
   */
  resolveAuthenticatedEntryUrl(baseUrl: string): string | undefined {
    const cleanBase = baseUrl.trim()
    if (!cleanBase) return undefined

    const conn =
      this.liveConnection ??
      (this.ctx.get('connection' as never) as { authenticatedUrl?: (url: string) => string } | undefined)
    if (typeof conn?.authenticatedUrl === 'function') {
      try {
        const direct = conn.authenticatedUrl(cleanBase)
        if (typeof direct === 'string' && direct.trim()) {
          return direct.trim()
        }
      } catch {
        // Fall through to event-based lookup.
      }
    }

    const webServer = this.liveWebServer ?? this.ctx.get('webServer' as never)
    const emitFn = (this.ctx as unknown as { emit?: (...args: unknown[]) => void }).emit
    if (typeof emitFn === 'function') {
      const entries: Array<{ readonly label?: string; readonly url?: string; readonly open?: boolean }> = []
      try {
        if (webServer !== undefined) {
          emitFn.call(this.ctx, webServer, 'webserver/entry-url', cleanBase, entries)
        } else {
          emitFn.call(this.ctx, 'webserver/entry-url', cleanBase, entries)
        }
      } catch {
        // Ignore emitter errors and fail closed below.
      }
      const preferred =
        entries.find(
          (entry) =>
            entry?.open !== false &&
            typeof entry?.url === 'string' &&
            this.isAuthenticatedEntryUrl(entry.url.trim(), cleanBase),
        ) ??
        entries.find(
          (entry) =>
            typeof entry?.url === 'string' &&
            this.isAuthenticatedEntryUrl(entry.url.trim(), cleanBase),
        )
      if (preferred?.url) {
        return preferred.url.trim()
      }
    }

    return undefined
  }

  getLiveWebOrigin(): string {
    return this.liveWebOrigin
  }

  getAdvertisedWebOrigin(): string {
    return this.resolveWebBaseUrl()
  }

  sessionWebUrl(
    sessionId: string,
    options: { readonly allowGuestViewer?: boolean } = {},
  ): string {
    const base = this.resolveWebBaseUrl()
    if (this.shouldUseLoopbackSessionHandoff(base)) {
      return this.sessionHandoff.buildUrl(base, sessionId)
    }
    if (
      options.allowGuestViewer !== false &&
      !isLoopbackOrigin(base) &&
      this.sessionViewer.canViewSession(sessionId)
    ) {
      return this.sessionViewer.buildViewerUrl(base, sessionId)
    }
    return `${base}/#session=${encodeURIComponent(sessionId)}`
  }

  issueConsoleLoginLink(input: {
    readonly botId: string
    readonly botName: string
    readonly adminOpenId: string
  }): IssuedConsoleLoginLink | undefined {
    const base = this.resolveWebBaseUrl()
    if (!base) return undefined
    if (!this.canResolveAuthenticatedEntryUrl(`${base}/`)) return undefined
    const ticket = this.consoleLogin.issue({
      ...input,
      ttlMs: DEFAULT_CONSOLE_LOGIN_TTL_MS,
    })
    return {
      url: this.consoleLogin.buildUrl(base, ticket.code),
      origin: base,
      expiresInSec: Math.round((ticket.expiresAtMs - ticket.createdAtMs) / 1000),
      expiresAtMs: ticket.expiresAtMs,
    }
  }

  // ── External Session Binding Persistence (durable ext:<id> -> sessionId) ─

  private resolveExternalSessionId(externalId: string): string | undefined {
    const clean = externalId.trim()
    if (!clean) return undefined
    const live = this.runtimes.resolveSessionIdByExternalId(clean)
    if (live) {
      if (typeof this.store.upsertExternalSessionLink === 'function') {
        try {
          this.store.upsertExternalSessionLink(clean, live)
        } catch {
          // Best-effort read-through cache into SQLite.
        }
      }
      return live
    }
    if (typeof this.store.resolveSessionIdByExternalId === 'function') {
      return this.store.resolveSessionIdByExternalId(clean)
    }
    return undefined
  }

  private recordExternalBindingEvent(sessionId: string, event: unknown): void {
    const rec = pluginRecordOf(event as never) as
      | { type?: string; data?: unknown; payload?: unknown }
      | undefined
    if (rec?.type !== EXTERNAL_BINDING_RECORD_TYPE) return
    const data = (rec.data ?? rec.payload) as { driver?: unknown; externalId?: unknown } | undefined
    const externalId = typeof data?.externalId === 'string' ? data.externalId.trim() : ''
    if (!externalId) return
    const driver = typeof data?.driver === 'string' ? data.driver.trim() : ''
    if (typeof this.store.upsertExternalSessionLink === 'function') {
      try {
        this.store.upsertExternalSessionLink(externalId, sessionId, driver)
      } catch {
        // Ignore persistence failures during shutdown/teardown.
      }
    }
  }

  private installExternalBindingPersistence(): () => void {
    if (typeof this.ctx.on !== 'function') return () => {}
    return this.ctx.on(
      'session/event' as never,
      ((session: Session, event: unknown) => {
        if (!session?.id) return
        this.recordExternalBindingEvent(String(session.id), event)
      }) as never,
    )
  }

  private async backfillExternalSessionLinks(): Promise<void> {
    if (
      typeof this.store.upsertExternalSessionLink !== 'function' ||
      typeof this.store.hasExternalSessionLinkForSession !== 'function'
    ) {
      return
    }
    const candidateIds = new Set<string>()
    for (const binding of this.store.listBindings()) {
      if (binding.sessionId) candidateIds.add(binding.sessionId)
    }
    for (const rem of this.store.listReminders('active')) {
      if (rem.lastSessionId) candidateIds.add(rem.lastSessionId)
    }
    if (candidateIds.size === 0) return

    const liveSessions = this.ctx.sessions as unknown as {
      get?: (id: SessionId) => Session | undefined
    }
    const persistence =
      typeof this.ctx.get === 'function'
        ? (this.ctx.get('sessionPersistence' as never) as SessionPersistence | undefined)
        : undefined

    for (const sid of candidateIds) {
      if (this.disposed) return
      if (this.store.hasExternalSessionLinkForSession(sid)) continue
      const live = liveSessions?.get?.(brandString<SessionId>(sid))
      if (live && typeof live.snapshotEvents === 'function') {
        for (const ev of live.snapshotEvents()) {
          this.recordExternalBindingEvent(sid, ev)
        }
        if (this.store.hasExternalSessionLinkForSession(sid)) continue
      }
      if (!persistence || typeof persistence.open !== 'function') continue
      try {
        const handle = await persistence.open(brandString<SessionId>(sid), 'read')
        try {
          const res = await handle.read(0, 60)
          for (const ev of res.events) {
            this.recordExternalBindingEvent(sid, ev)
          }
        } finally {
          await handle.close().catch(() => {})
        }
      } catch {
        // Ignore unreadable/archived sessions.
      }
    }
  }

  // ── Agent CLI Tool Facade ────────────────────────────────────────────────

  resolveCliSessionId(sessionId?: string): string | undefined {
    return this.facade.canonicalizeSessionId(sessionId)
  }

  resolveCliSessionIdentity(
    sessionId?: string,
    externalSessionId?: string,
  ): ResolvedCliSessionIdentity {
    return this.facade.resolveCliSessionIdentity(sessionId, externalSessionId)
  }

  resolveAgentContext(sessionId?: string, externalSessionId?: string) {
    return this.facade.resolveAgentContext(sessionId, externalSessionId)
  }

  agentSilenceTurn(input: {
    readonly sessionId?: string
    readonly externalSessionId?: string
    readonly reason?: string
    readonly force?: boolean
  }) {
    return this.facade.agentSilenceTurn(input)
  }

  async agentRequestApproval(
    input: {
      readonly sessionId?: string
      readonly externalSessionId?: string
      readonly toolName: string
      readonly reason?: string
      readonly timeoutMs?: number
      readonly signal?: AbortSignal
    },
    options?: { readonly enforceCliScope?: boolean },
  ) {
    const identity = this.facade.resolveCliSessionIdentity(
      input.sessionId,
      input.externalSessionId,
    )
    const canonicalSessionId = identity.canonicalSessionId
    if (!canonicalSessionId) {
      throw new SessionIdentityError(
        'approval_missing_session',
        '请求高危操作审批必须关联当前飞书会话（缺少有效会话标识）',
        400,
      )
    }
    if (options?.enforceCliScope && input.sessionId?.trim() && input.externalSessionId) {
      const headerIdentity = this.facade.resolveCliSessionIdentity(
        undefined,
        input.externalSessionId,
      )
      if (
        headerIdentity.canonicalSessionId &&
        headerIdentity.canonicalSessionId !== canonicalSessionId
      ) {
        throw new SessionIdentityError(
          'approval_cross_session_forbidden',
          '禁止跨会话代发高危操作审批请求',
          403,
        )
      }
    }
    const origin = this.approvals.resolveFeishuOrigin(canonicalSessionId)
    if (!origin) {
      throw new SessionIdentityError(
        'approval_unbound_session',
        '当前会话未绑定飞书群聊或私聊，无法发送飞书交互审批卡片',
        400,
      )
    }
    return await this.approvals.requestForSession({
      sessionId: canonicalSessionId,
      toolName: input.toolName,
      ...(input.reason ? { reason: input.reason } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    })
  }

  async agentAskUser(
    input: {
      readonly sessionId?: string
      readonly externalSessionId?: string
      readonly questions: readonly unknown[]
      readonly timeoutMs?: number
      readonly signal?: AbortSignal
    },
    options?: { readonly enforceCliScope?: boolean },
  ) {
    const identity = this.facade.resolveCliSessionIdentity(
      input.sessionId,
      input.externalSessionId,
    )
    const canonicalSessionId = identity.canonicalSessionId
    if (!canonicalSessionId) {
      throw new SessionIdentityError(
        'ask_user_missing_session',
        '发起交互提问必须关联当前飞书会话（缺少有效会话标识）',
        400,
      )
    }
    if (options?.enforceCliScope && input.sessionId?.trim() && input.externalSessionId) {
      const headerIdentity = this.facade.resolveCliSessionIdentity(
        undefined,
        input.externalSessionId,
      )
      if (
        headerIdentity.canonicalSessionId &&
        headerIdentity.canonicalSessionId !== canonicalSessionId
      ) {
        throw new SessionIdentityError(
          'ask_user_cross_session_forbidden',
          '禁止跨会话代发交互提问卡片',
          403,
        )
      }
    }
    const normalized = normalizeAskUserQuestions(input.questions)
    if (!normalized.ok) {
      throw new Error(normalized.error)
    }
    const origin = this.questions.resolveFeishuOrigin(canonicalSessionId)
    if (!origin) {
      throw new SessionIdentityError(
        'ask_user_unbound_session',
        '当前会话未绑定飞书群聊或私聊，无法发送飞书交互提问卡片',
        400,
      )
    }
    return await this.questions.requestForSession({
      sessionId: canonicalSessionId,
      questions: normalized.questions,
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    })
  }

  agentSend(input: AgentCliSendInput) {
    return this.facade.agentSend(input)
  }

  agentHistory(input: {
    readonly sessionId?: string
    readonly externalSessionId?: string
    readonly botId?: string
    readonly chatId?: string
    readonly threadId?: string
    readonly limit?: number
  }): Promise<{
    readonly botId: string
    readonly chatId: string
    readonly threadId?: string
    readonly messages: readonly LarkHistoryMessage[]
  }> {
    return this.facade.agentHistory(input)
  }

  agentGetMessage(input: {
    readonly sessionId?: string
    readonly externalSessionId?: string
    readonly botId?: string
    readonly messageId: string
    readonly downloadResources?: boolean
    readonly includeRaw?: boolean
  }): Promise<LarkMessageDetail | undefined> {
    return this.facade.agentGetMessage(input)
  }

  agentCreateSchedule(input: {
    readonly sessionId?: string
    readonly externalSessionId?: string
    readonly title: string
    readonly prompt: string
    readonly timing: ScheduleCreateInputLike['timing']
    readonly cwd?: string
    readonly agentPreset?: string
    readonly botId?: string
    readonly chatId?: string
    readonly deliveryMode?: LarkScheduleDeliveryMode
    readonly notifyOn?: LarkScheduleNotifyOn
    readonly skipNonWorkdays?: boolean
    readonly runAsUnionId?: string
    readonly allowExplicitRunAs?: boolean
    readonly delegateCreatorIdentity?: boolean
    readonly bypassCliScope?: boolean
  }) {
    return this.facade.agentCreateSchedule(input)
  }

  assertCliScheduleScope(
    scheduleId: string,
    options?: {
      readonly sessionId?: string
      readonly externalSessionId?: string
      readonly nextTargets?: readonly LarkScheduleTarget[]
    },
  ) {
    return this.facade.assertCliScheduleScope(scheduleId, options)
  }

  assertCliReminderScope(
    reminderId: string,
    options?: {
      readonly sessionId?: string
      readonly externalSessionId?: string
    },
  ) {
    return this.facade.assertCliReminderScope(reminderId, options)
  }

  agentUpdateSchedule(
    scheduleId: string,
    input: {
      readonly sessionId?: string
      readonly externalSessionId?: string
      readonly title?: string
      readonly prompt?: string
      readonly timing?: ScheduleCreateInputLike['timing']
      readonly cwd?: string
      readonly agentPreset?: string
      readonly active?: boolean
    },
    options?: { readonly enforceCliScope?: boolean },
  ) {
    return this.facade.agentUpdateSchedule(scheduleId, input, options)
  }

  agentDeleteSchedule(
    scheduleId: string,
    options?: {
      readonly sessionId?: string
      readonly externalSessionId?: string
      readonly enforceCliScope?: boolean
    },
  ) {
    return this.facade.agentDeleteSchedule(scheduleId, options)
  }

  private shouldUseLoopbackSessionHandoff(base: string): boolean {
    if (!this.liveWebOrigin || !isLoopbackOrigin(base) || !isLoopbackOrigin(this.liveWebOrigin)) {
      return false
    }
    try {
      if (new URL(base).origin !== new URL(this.liveWebOrigin).origin) return false
    } catch {
      return false
    }
    return this.canResolveAuthenticatedEntryUrl(this.liveWebOrigin)
  }

  private resolveWebBaseUrl(): string {
    const explicit = this.config.publicBaseUrl.trim()
    if (explicit) return explicit.replace(/\/+$/, '')
    const webApp = this.ctx.get('webApp' as never) as { getAdvertisedUrl?: () => string } | undefined
    const advertised = webApp?.getAdvertisedUrl?.()?.trim()
    if (advertised) return advertised.replace(/\/+$/, '')
    const webServer = this.ctx.get('webServer' as never) as { getOrigin?: () => string } | undefined
    try {
      const origin = webServer?.getOrigin?.()?.trim()
      if (origin) return origin.replace(/\/+$/, '')
    } catch {
      // Listener may not be bound yet.
    }
    if (this.liveWebOrigin) return this.liveWebOrigin
    for (const list of Object.values(networkInterfaces())) {
      for (const addr of list ?? []) {
        if (addr.family === 'IPv4' && !addr.internal) {
          return `http://${addr.address}:3980`
        }
      }
    }
    return 'http://127.0.0.1:3980'
  }
}
