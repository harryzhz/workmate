import { reconcileTopicHistory } from './storage/topic-evidence.js'
import type { Context } from '@deepseek-ai/cordis'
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
  type SessionIdentityErrorCode,
} from './agent-tool-facade.js'
import type { TopicInteraction } from './approval-policy.js'
import { FeishuApprovalService } from './approval-service.js'
import { resolveQuestionMember } from './ask-user-resume.js'
import { LiveService } from './live/service.js'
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
  type IssuedConsoleLoginLink,
} from './console-login.js'
import { buildBridgeDiagnostics, type BridgeDiagnosticsPayload } from './diagnostics.js'
import { LarkDirectoryEnricher } from './directory-enrichment.js'
import { DreamingService } from './dreaming-service.js'
import { ExternalSessionLinkTracker } from './external-session-links.js'
import {
  createBridgeSwapGuard,
  getHotReloadRecoveryReport,
  sweepUnclaimedDetachedHandles,
} from './hot-reload-handoff.js'
import { MemberIdentityService } from './identity/identity-service.js'
import { resolveScheduledDelegatedOriginHuman } from './identity/schedule-delegation.js'
import { InboundPipeline } from './inbound-pipeline.js'
import { normalizeOriginHuman } from './inbound/origin-human.js'
import { InstanceLock } from './instance-lock.js'
import {
  BridgeDrainController,
  runDrainActions,
  withShutdownBudget,
} from './lifecycle/bridge-drain-controller.js'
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
import { RuntimeCatalog, type RuntimeSubscriptionQuotaQueryOptions } from './runtime-catalog.js'
import {
  DEFAULT_MAX_CONCURRENT_TURNS_PER_RUNTIME,
  RuntimeConcurrencyLimiter,
  parseRuntimeConcurrencyLimit,
  type RuntimeConcurrencyConfigSnapshot,
} from './runtime-concurrency.js'
import { ScheduleNotifier, type ScheduleCreateInputLike } from './schedule-notifier.js'
import { SessionCoordinator } from './session-coordinator.js'
import { LoopbackSessionHandoff } from './session-handoff.js'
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
  BridgeLifecycleStatus,
  LarkBridgeConfig,
  LarkScheduleDeliveryMode,
  LarkScheduleNotifyOn,
  LarkScheduleTarget,
} from './types.js'
import { WebOriginResolver, type LiveConnectionLike } from './web-origin-resolver.js'
import { WorkspaceGrouping } from './workspace-grouping.js'

const SHUTDOWN_DISPOSE_BUDGET_MS = 2_500
const WAL_PASSIVE_CHECKPOINT_THRESHOLD_BYTES = 2 * 1024 * 1024
const WAL_IDLE_TRUNCATE_THRESHOLD_BYTES = 4 * 1024 * 1024
const WAL_PERIODIC_CHECKPOINT_INTERVAL_MS = 15 * 60_000

export {
  SessionIdentityError,
  type AgentCliSendInput,
  type ResolvedCliSessionIdentity,
} from './agent-tool-facade.js'
export type { LiveConnectionLike } from './web-origin-resolver.js'

/**
 * Thin lifecycle coordinator & public facade assembling:
 * - `BotConnectionPool` (Lark WSClient pool, serialized syncBot, split-brain detector)
 * - `SessionCoordinator` (per-session `SessionActor` 5-state lifecycle & mailbox)
 * - `InboundPipeline` (dedup, traceId, routing, prompt synthesis, reply delivery, silence control)
 * - `AgentToolFacade` (CLI/HTTP agent endpoints & proactive schedule/reminder delivery)
 * - `SessionTitleGuard` (isolated DSH host title sanitization & historical reconciliation)
 */
export class LarkBridgeManager {
  readonly runtimes: RuntimeCatalog
  readonly schedules: ScheduleNotifier
  readonly memory: MemoryService
  readonly identity: MemberIdentityService
  readonly dreaming: DreamingService
  readonly reminders: ProactiveReminderService
  readonly approvals: FeishuApprovalService
  readonly liveAnswers: LiveService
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
  private readonly webOrigin: WebOriginResolver
  private readonly externalLinks: ExternalSessionLinkTracker
  private readonly drain: BridgeDrainController
  private readonly swap: ReturnType<typeof createBridgeSwapGuard>
  private readonly shutdownController = new AbortController()
  private readonly disposers: Array<() => void> = []
  private idleTimer: ReturnType<typeof setInterval> | null = null
  private lastWalCheckpointAtMs = 0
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
    this.sessionViewer = new LarkSessionViewerService(ctx, store, all => this.liveAnswers?.follow.invalidate(all))
    this.topicBoardViewer = new TopicBoardViewerService(store, () => this.sessionViewer)
    this.directoryEnricher = new LarkDirectoryEnricher(this.platform, () => this.store.listBots())
    this.cliAuth = ensureCliAuthEndpoint(config.dataDir, config.publicBaseUrl, { deferWrite: true })
    this.operatorAuth = ensureOperatorAuth(config.dataDir)
    this.webOrigin = new WebOriginResolver({
      ctx,
      publicBaseUrl: config.publicBaseUrl,
      ...(config.enableInstanceLock !== undefined
        ? { enableInstanceLock: config.enableInstanceLock }
        : {}),
      instanceLock: this.instanceLock,
      cliAuth: this.cliAuth,
      runtimes: this.runtimes,
      sessionHandoff: this.sessionHandoff,
      consoleLogin: this.consoleLogin,
      sessionViewer: this.sessionViewer,
    })
    this.externalLinks = new ExternalSessionLinkTracker({
      ctx,
      store,
      runtimes: this.runtimes,
      isDisposed: () => this.disposed,
    })
    this.drain = new BridgeDrainController({
      isDisposed: () => this.disposed,
      isStoreOpen: () => this.store.isOpen !== false,
      listActiveTurnSummaries: () => this.inbound.listActiveTurnSummaries(),
      getActiveTurnsCount: () => this.inbound.getActiveCount(),
      getActiveTriageCount: () => this.triage.getActiveCount(),
      getActiveRemindersCount: () => this.reminders.getActiveCount(),
      getActiveDreamingCount: () => this.dreaming.getActiveCount(),
      countPendingTurns: () =>
        typeof this.store.countPendingTurns === 'function'
          ? this.store.countPendingTurns()
          : this.store.listPendingTurns().length,
      pauseWorkloads: () => runDrainActions([
        () => this.dreaming.pauseDispatch(),
        () => this.reminders.pauseDispatch(),
        () => this.inbound.flushListenerDebounce(),
        () => this.connections.pauseAllInbound(),
      ], '多个入口暂停失败'),
      resumeWorkloads: () => runDrainActions([
        () => this.dreaming.resumeDispatch(),
        () => this.reminders.resumeDispatch(),
        () => this.connections.resumeAllInbound(),
      ], '多个入口恢复失败'),
      recordLifecycleEvent: (summary) => {
        this.store.recordEvent({ botId: 'system', kind: 'lifecycle', summary })
      },
    })
    const notifyActivityChange = () => this.drain.notifyWaitersIfQuiescent()

    this.liveAnswers = new LiveService({
      store, signal: this.shutdownController.signal,
      origin: () => this.getAdvertisedWebOrigin(),
      follow: {
        secret: () => store.getViewerTicketSecret(),
        canView: id => this.sessionViewer.canViewSession(id),
      },
    })
    this.connections = new BotConnectionPool({
      ctx,
      store,
      runtimes: this.runtimes,
      workspaces: this.workspaces,
      platform: this.platform,
      directoryEnricher: this.directoryEnricher,
      isDisposed: () => this.disposed,
      isDraining: () => this.drain.isDrainingOrStopping(),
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
        // Startup reconciles question submissions before the single global turn recovery pass.
        if (this.drain.phase !== 'running' || this.disposed) return
        this.maintainChatTabs('ready')
        void this.inbound.recoverStalePendingTurns(botId).catch((err) => {
          this.ctx.logger.warn(
            `[workmate] bot "${botId}" pending turn recovery warning: ${err instanceof Error ? err.message : String(err)}`,
          )
        })
      },
      onBotReconnected: () => {
        if (this.drain.phase === 'running' && !this.disposed) this.maintainChatTabs('ready')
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
      retireThreadParticipation: (...args) => this.inbound.retireThreadParticipation(...args),
      dataDir: config.dataDir,
      store,
      runtimes: this.runtimes,
      workspaces: this.workspaces,
      hasPendingQuestion: (sessionId) => this.questions?.hasPending(sessionId),
      cancelQuestions: (sessionId) => this.questions?.cancelMatching({ sessionId }),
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
      getCleanupTransport: (bot) => this.connections.transportFor(bot),
      getExecutingTurnContext: (sessionId) => this.inbound?.getExecutingTurnContext(sessionId),
      isRestoring: () => this.drain.phase === 'starting',
      claimActiveTurnReaction: (input) => this.inbound?.claimActiveTurnReaction(input),
      isDisposed: () => this.disposed,
    })

    this.topicBoard = new TopicBoardService({
      ctx,
      store,
      topics: this.topics,
      getTransport: (botId) => this.connections.getTransport(botId),
      // Do not publish a guessed network interface/port while the listener is still starting.
      getAdvertisedWebOrigin: () => this.getLiveWebOrigin() ? this.getAdvertisedWebOrigin() : '',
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
      resolveQuestionMember: (sessionId, turn) => resolveQuestionMember(store, sessionId, turn),
      resolveAutomationSessionContext: (sessionId) =>
        this.reminders?.getReminderIdentityContext(sessionId) ??
        this.schedules?.getScheduleIdentityContext(sessionId) ??
        this.dreaming?.getDreamingIdentityContext(sessionId),
      getBotAdminUsers: (botId) => {
        const bot = this.store.getBot(botId)
        return bot ? { botName: bot.name, adminUsers: bot.adminUsers } : undefined
      },
      resolveUserUnionId: async (botId, openId, expectedAppId, request) => {
        const bot = this.store.getBot(botId)
        if (!bot) return undefined
        const active = this.connections.transports.get(botId)
        if (expectedAppId) {
          // A new transport would bypass backoff on the connection that received this answer.
          if (!request || bot.larkAppId !== expectedAppId || active?.config.larkAppId !== expectedAppId) {
            throw new Error('提问所属应用连接不可用，无法核对成员身份')
          }
          const verified = await active.transport.verifyUserIdentity(openId, expectedAppId, request)
          if (this.connections.transports.get(botId) !== active || this.store.getBot(botId)?.larkAppId !== expectedAppId) {
            throw new Error('核对成员身份期间提问应用已切换')
          }
          return verified
        }
        const transport = active?.transport ?? this.connections.transportFor(bot)
        const cached = transport.getCachedUserProfile?.(openId)
        const profile = cached?.unionId?.trim() ? cached : await transport.resolveUserSummary?.(openId)
        const unionId = profile?.unionId?.trim()
        if (!profile || !unionId) return undefined
        this.store.upsertSenderProfile?.({
          botId, openId, unionId,
          ...(profile.name?.trim() ? { name: profile.name.trim() } : {}),
          ...(profile.avatarUrl ? { avatarUrl: profile.avatarUrl } : {}),
          senderType: 'user',
        })
        return { unionId, ...(profile.name?.trim() ? { displayName: profile.name.trim() } : {}) }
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
      liveAnswers: this.liveAnswers,
      cancelQuestions: (scope) => this.questions.cancelMatching(scope),
      pendingQuestionForTurn: (sid, turnId) => this.questions.pendingQuestionForTurn(sid, turnId),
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
      isDraining: () => this.drain.isDrainingOrStopping(),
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

    this.swap = createBridgeSwapGuard(config.dataDir)
    this.dreaming = new DreamingService({
      ctx,
      isDispatchBlocked: () => this.disposed || this.swap.isSwapping(),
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
      onInteractionPending: (input: TopicInteraction) => {
        void this.topics
          .markWaitingBySession({ ...input, reason: input.kind })
          .catch((err) => {
            // Non-fatal topic waiting status sync error must never block approval/question flow.
            this.ctx.logger.warn(
              `[workmate][topics] markWaitingBySession failed: ${err instanceof Error ? err.message : String(err)}`,
            )
          })
      },
      onInteractionSettled: (input: TopicInteraction) => {
        void this.topics
          .markActiveAfterInteractionBySession(input)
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
    this.questions = new FeishuAskUserService({
      ...interactiveHost,
      sendOriginCard: (origin, card) => this.facade.sendOriginCard(origin, card, 'preserve-reply'),
      resumeQuestion: (input) => this.inbound.resumeQuestion(input),
      sendQuestionFile: async (origin, fileName, text) => {
        const transport = this.connections.getTransport(origin.botId)
        if (!transport || !origin.chatId) throw new Error('原对话暂不可用')
        const { fileKey } = await transport.uploadFileBuffer(Buffer.from(text, 'utf8'), fileName)
        const sent = await transport.sendProactiveMessage({
          ...(origin.replyToMessageId
            ? { replyToMessageId: origin.replyToMessageId, replyInThread: origin.deliveryMode === 'thread' }
            : { receiveIdType: 'chat_id' as const, receiveId: origin.chatId }),
          msgType: 'file', content: JSON.stringify({ file_key: fileKey }),
        })
        if (!sent.messageId) throw new Error('未收到全文附件的投递回执')
      },
    })

    this.pluginUpdater = new PluginUpdateService({
      ctx,
      dataDir: config.dataDir,
      lifecycle: {
        getLifecycleStatus: () => this.getLifecycleStatus(),
        getDreamingDispatchStatus: () => this.dreaming.getDispatchStatus(),
        beginDrain: (opts) => this.drain.beginDrain(opts),
        waitForDrain: (timeoutMs, signal) => this.waitForDrain(timeoutMs, signal),
        cancelDrain: (updateId) => this.drain.cancelDrain(updateId),
        prepareHotReloadSwap: (operationId) => {
          this.drain.commitHotReloadSwap(operationId)
          this.swap.beginUpdate(operationId)
        },
        finishHotReloadSwap: (operationId, opts) => {
          if (!this.swap.finishUpdate(operationId) || !opts?.disposeDetached) return
          void sweepUnclaimedDetachedHandles(config.dataDir, { forceAll: true }).catch((err) => {
            this.ctx.logger.warn(`[workmate] failed to release detached agents: ${err instanceof Error ? err.message : String(err)}`)
          })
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
      startedAtMs: this.drain.startedAtMs,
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
    this.drain.setPhase('starting')
    await this.acquireInstanceLock()
    this.webOrigin.persistCliEndpointIfReady()

    this.sessionViewer.attachToHost()
    this.syncLocalCliAndSkill()
    if (typeof this.ctx.inject === 'function') {
      let runtimeSyncDisposed = false
      const runtimeFork = this.ctx.inject(['externalRuntimes' as never], () => {
        if (runtimeSyncDisposed || this.disposed) return
        this.webOrigin.persistCliEndpointIfReady()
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
    this.disposers.push(this.externalLinks.install())
    reconcileTopicHistory(this.store.db)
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
    await this.questions.reconcileDispatched()
    this.drain.setPhase('running')
    this.maintainChatTabs()

    await this.inbound.recoverStalePendingTurns().catch((err) => {
      this.ctx.logger.warn(
        `[workmate] stale pending turn recovery warning: ${err instanceof Error ? err.message : String(err)}`,
      )
    })
    if (this.disposed) return
    this.questions.resumeQueued()
    const hotReloadReport = getHotReloadRecoveryReport(this.config.dataDir, this.drain.startedAtMs - 180_000)
    if (hotReloadReport) {
      this.pluginUpdater.applyRecoveryReport(hotReloadReport)
    }
    void this.swap.finishStartup().catch((err) => {
      this.ctx.logger.warn(`[workmate] failed to release unclaimed agents: ${err instanceof Error ? err.message : String(err)}`)
    })

    void this.schedules.refreshScheduleContextCache().catch((err) => {
      if (this.disposed || this.store.isOpen === false) return
      this.ctx.logger.warn(
        `[workmate] schedule context cache refresh warning: ${err instanceof Error ? err.message : String(err)}`,
      )
    })
    void this.externalLinks.backfill().catch((err) => {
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
          if (this.drain.phase === 'draining' || this.disposed) return
          this.maintainChatTabs()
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

  private maintainChatTabs(reason: 'periodic' | 'ready' = 'periodic'): void {
    void this.topicBoard.maintainChatTabs(reason).catch(err => {
      if (!this.disposed) this.ctx.logger.warn(`[workmate] task tab maintenance failed: ${String(err)}`)
    })
  }

  getLifecycleStatus(): BridgeLifecycleStatus {
    return this.drain.getLifecycleStatus()
  }

  /**
   * Enters graceful maintenance drain: pauses inbound Feishu WSClient intake and
   * background reminder/dreaming dispatches while keeping REST clients alive so
   * every currently running turn can complete and deliver its final reply cleanly.
   */
  beginDrain(options: { readonly reason?: string } = {}): Promise<BridgeLifecycleStatus> {
    return this.drain.beginDrain(options)
  }

  /** Waits until all in-flight turns, triage calls, reminders and dreaming runs complete or timeout. */
  waitForDrain(timeoutMs = 120_000, signal?: AbortSignal): Promise<BridgeLifecycleStatus> {
    return this.drain.waitForDrain(timeoutMs, signal)
  }

  /** Exits graceful drain and resumes Feishu WSClient intake & background schedulers. */
  cancelDrain(): Promise<BridgeLifecycleStatus> {
    return this.drain.cancelDrain()
  }

  async stop(): Promise<void> {
    this.drain.setPhase('stopping')
    this.disposed = true
    this.identity.dispose()
    const preserveLiveAgents = this.swap.isSwapping()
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
    this.questions.dispose({ preserveOrdinary: preserveLiveAgents })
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
    this.drain.setPhase('stopped')
    this.drain.notifyWaitersIfQuiescent(true)
  }

  // ── Diagnostics & Split-Brain ────────────────────────────────────────────

  getDiagnostics(): BridgeDiagnosticsPayload {
    return buildBridgeDiagnostics({
      store: this.store,
      botStatuses: this.listBotStatuses(),
      getTransportDiagnostics: (botId) => this.connections.getDiagnosticsSnapshot(botId),
      splitBrainAlerts: this.splitBrain.listAlerts(),
      instanceLock: this.instanceLock.status(),
      startedAtMs: this.drain.startedAtMs,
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

  getRuntimeSubscriptionQuotas(options?: RuntimeSubscriptionQuotaQueryOptions) {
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
    this.questions.cancelInvalid(botId)
    this.inbound.cancelDisabledTurns(botId)
    await this.connections.syncBot(botId, options)
  }

  cancelDisabledTurns(botId: string, chatId?: string): number {
    this.questions.cancelInvalid(botId, chatId)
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
    if (this.disposed || this.drain.phase === 'draining' || typeof this.store.checkpointWal !== 'function') {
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
    // A shared or reused session may already be bound to an unrelated topic.
    // Only the route and its Feishu aliases can identify the thread to archive.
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
      if (!scopes.some(scope => anchors.has(scope))) continue
      const current = this.store.topicRepo.getTopic(topic.chatId, topic.topicAnchor)
      if (current?.status !== 'done' || current.closedAtMs !== topic.closedAtMs) return
      if (this.store.getBinding(binding.routeKey)?.sessionId !== binding.sessionId) continue
      await this.sessions.unbindRoute(binding.routeKey, { archive: true })
    }
  }

  // ── Web Origin & Session Handoff ─────────────────────────────────────────

  bindLiveWebOrigin(
    origin: string,
    connection?: LiveConnectionLike,
    webServer?: unknown,
  ): void {
    this.webOrigin.bindLiveWebOrigin(origin, connection, webServer)
    if (this.drain.phase === 'running') this.maintainChatTabs('ready')
  }

  canResolveAuthenticatedEntryUrl(baseUrl: string): boolean {
    return this.webOrigin.canResolveAuthenticatedEntryUrl(baseUrl)
  }

  resolveAuthenticatedEntryUrl(baseUrl: string): string | undefined {
    return this.webOrigin.resolveAuthenticatedEntryUrl(baseUrl)
  }

  getLiveWebOrigin(): string {
    return this.webOrigin.getLiveWebOrigin()
  }

  getAdvertisedWebOrigin(): string {
    return this.webOrigin.getAdvertisedWebOrigin()
  }

  sessionWebUrl(
    sessionId: string,
    options: { readonly allowGuestViewer?: boolean } = {},
  ): string {
    return this.webOrigin.sessionWebUrl(sessionId, options)
  }

  issueConsoleLoginLink(input: {
    readonly botId: string
    readonly botName: string
    readonly adminOpenId: string
  }): IssuedConsoleLoginLink | undefined {
    return this.webOrigin.issueConsoleLoginLink(input)
  }

  private resolveExternalSessionId(externalId: string): string | undefined {
    return this.externalLinks.resolveExternalSessionId(externalId)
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

  private resolveInteractiveCliSession(
    input: { readonly sessionId?: string; readonly externalSessionId?: string },
    enforceCliScope: boolean | undefined,
    errors: {
      readonly missingCode: SessionIdentityErrorCode
      readonly missingMessage: string
      readonly crossSessionCode: SessionIdentityErrorCode
      readonly crossSessionMessage: string
    },
  ): string {
    const identity = this.facade.resolveCliSessionIdentity(
      input.sessionId,
      input.externalSessionId,
    )
    const canonicalSessionId = identity.canonicalSessionId
    if (!canonicalSessionId) {
      throw new SessionIdentityError(errors.missingCode, errors.missingMessage, 400)
    }
    if (enforceCliScope && input.sessionId?.trim() && input.externalSessionId) {
      const headerIdentity = this.facade.resolveCliSessionIdentity(
        undefined,
        input.externalSessionId,
      )
      if (
        headerIdentity.canonicalSessionId &&
        headerIdentity.canonicalSessionId !== canonicalSessionId
      ) {
        throw new SessionIdentityError(errors.crossSessionCode, errors.crossSessionMessage, 403)
      }
    }
    return canonicalSessionId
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
    const canonicalSessionId = this.resolveInteractiveCliSession(input, options?.enforceCliScope, {
      missingCode: 'approval_missing_session',
      missingMessage: '请求高危操作审批必须关联当前飞书会话（缺少有效会话标识）',
      crossSessionCode: 'approval_cross_session_forbidden',
      crossSessionMessage: '禁止跨会话代发高危操作审批请求',
    })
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
    const canonicalSessionId = this.resolveInteractiveCliSession(input, options?.enforceCliScope, {
      missingCode: 'ask_user_missing_session',
      missingMessage: '发起交互提问必须关联当前飞书会话（缺少有效会话标识）',
      crossSessionCode: 'ask_user_cross_session_forbidden',
      crossSessionMessage: '禁止跨会话代发交互提问卡片',
    })
    const normalized = normalizeAskUserQuestions(input.questions)
    if (!normalized.ok) {
      throw new Error(normalized.error)
    }
    const origin = this.questions.resolveFeishuOrigin(canonicalSessionId, normalized.questions.every((q) => !q.intent))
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
}
