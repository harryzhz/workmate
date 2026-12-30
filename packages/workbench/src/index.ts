import { homedir, networkInterfaces } from 'node:os'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-workspace'
import z from '@deepseek-ai/schemastery'
import { applyWorkmateBrandHost } from '@workmate/brand'
import { LarkBridgeManager } from './bridge-manager.js'
import {
  LARK_BRIDGE_RPC_PATH,
  createLarkConnectionRpcHandler,
  createLarkHttpHandler,
  createLarkNavigationRequestHandler,
} from './http-api.js'
import { LIVE_PAGE } from './routes/live-page.js'
import { LarkBridgeStore } from './store.js'
import { WORKMATE_CHAT_BOARD_PATH, WORKMATE_CHAT_TASKS_PATH } from './topics/topic-board-viewer.js'
import type { LarkBridgeConfig } from './types.js'

export const name = 'workmate'

export const inject = ['agents', 'sessions', 'llm'] as const

function defaultDataDir(): string {
  const workmateHome =
    process.env.WORKMATE_HOME?.trim() ||
    process.env.DSH_HOME?.trim() ||
    join(homedir(), '.workmate')
  return join(workmateHome, 'workmate')
}

export function detectDefaultPublicBaseUrl(defaultPort = 3980): string {
  const ifaces = networkInterfaces()
  for (const list of Object.values(ifaces)) {
    for (const addr of list ?? []) {
      if (addr.family === 'IPv4' && !addr.internal) {
        return `http://${addr.address}:${defaultPort}`
      }
    }
  }
  return `http://127.0.0.1:${defaultPort}`
}

export const Config: z<Partial<LarkBridgeConfig>, LarkBridgeConfig> = z.object({
  dataDir: z.string().default(''),
  publicBaseUrl: z.string().default(''),
  idleSweepIntervalMs: z.number().min(0).default(5 * 60_000),
  maxAuditEvents: z.number().min(20).max(50_000).default(10_000),
  autoInstallCliAndSkill: z.boolean().default(true),
  syncGlobalCliAndSkill: z.boolean(),
  maxConcurrentTurnsPerRuntime: z.number().min(0).max(32).default(3),
}) as z<Partial<LarkBridgeConfig>, LarkBridgeConfig>

const HELP_OR_VERSION_FLAGS = new Set(['-h', '--help', '-V', '--version'])

function hasHelpOrVersionToken(tokens: readonly unknown[]): boolean {
  for (const token of tokens) {
    if (typeof token !== 'string') continue
    if (token === '--') break
    if (HELP_OR_VERSION_FLAGS.has(token)) return true
  }
  return false
}

/**
 * Detects host CLI `--help` / `--version` invocations (e.g. `dsh --profile web --help`),
 * where the launcher still boots the profile plugin tree before printing help and
 * disposing. Skipping WorkMate startup prevents grabbing `bridge.lock`, opening SQLite,
 * or dialing Feishu WebSockets during a short-lived help/version query.
 */
export function isHostCliHelpOrVersionInvocation(
  argv: readonly string[] = process.argv,
  cmdlineArgs?: unknown,
): boolean {
  if (hasHelpOrVersionToken(argv.slice(2))) return true
  if (Array.isArray(cmdlineArgs)) {
    return hasHelpOrVersionToken(cmdlineArgs)
  }
  if (cmdlineArgs && typeof cmdlineArgs === 'object') {
    const nested = (cmdlineArgs as { readonly argv?: unknown; readonly args?: unknown })
    if (Array.isArray(nested.argv) && hasHelpOrVersionToken(nested.argv)) return true
    if (Array.isArray(nested.args) && hasHelpOrVersionToken(nested.args)) return true
  }
  return false
}

export async function apply(ctx: Context, rawConfig: LarkBridgeConfig): Promise<void> {
  const cmdlineArgs = (ctx as unknown as { get?: (name: string) => unknown }).get?.('cmdlineArgs')
  if (isHostCliHelpOrVersionInvocation(process.argv, cmdlineArgs)) {
    return
  }

  applyWorkmateBrandHost(ctx)

  const config: LarkBridgeConfig = {
    ...rawConfig,
    dataDir: rawConfig.dataDir?.trim() || defaultDataDir(),
    publicBaseUrl: rawConfig.publicBaseUrl?.trim() || '',
  }

  const store = new LarkBridgeStore(config.dataDir, config.maxAuditEvents)
  const manager = new LarkBridgeManager(ctx, config, store)

  ctx.effect(
    () => async () => {
      try {
        await manager.stop()
      } finally {
        store.close()
      }
    },
    'workmate.lifecycle',
  )

  // Acquire the per-dataDir instance lock BEFORE mounting HTTP/RPC routes or writing
  // `cli-endpoint.json` so a conflicting secondary process (e.g. Desktop + Web sharing
  // the same `WORKMATE_HOME`) never overwrites the live instance's CLI endpoint metadata.
  await manager.acquireInstanceLock()

  // 1. Register carrier-independent `/api/workmate-rpc` exact Fetch route on Connection
  //    so both Web and Electron Desktop UI (`file://` + `__DSH_TRANSPORT__`) communicate
  //    through the authenticated owner channel without CORS or origin issues.
  ctx.inject(['connection'], (connCtx) => {
    const fetchRegistry = connCtx.connection?.fetch
    if (!fetchRegistry || typeof fetchRegistry.register !== 'function') return
    const rpcFetch = createLarkConnectionRpcHandler(connCtx, manager)
    connCtx.effect(
      () =>
        fetchRegistry.register({
          path: LARK_BRIDGE_RPC_PATH,
          methods: ['POST'],
          requestBody: 'buffered',
          fetch: rpcFetch,
        }),
      'workmate.connection-rpc',
    )
  })

  // 2. Register `/api/workmate` HTTP route for `workmate` CLI (Bearer token), loopback
  //    Desktop session handoff (`/api/workmate/open`), and sync the live listener origin
  //    (including Desktop's OS-assigned port) into `cli-endpoint.json`.
  ctx.inject(['webServer', 'connection'], (webCtx) => {
    const mountHttpSurface = (routeCtx: typeof webCtx): void => {
      try {
        const origin = routeCtx.webServer.getOrigin()
        if (origin) manager.bindLiveWebOrigin(origin, routeCtx.connection, routeCtx.webServer)
      } catch {
        // Listener may not expose an origin on unusual bind addresses.
      }

      // DSH 0.2.3-alpha.2+: handle GET/HEAD top-level navigations (`/open`, `/console-login`)
      // in `webserver/request` before outer `webserver/authorize` rejects cross-site clicks from
      // Feishu Web (`Sec-Fetch-Site: cross-site`). No-op on 0.2.2-rc.5 where the event does not fire.
      const navigationInterceptor = createLarkNavigationRequestHandler(routeCtx.connection, manager)
      const routeCtxEvents = routeCtx as unknown as {
        on?: (
          event: string,
          listener: (
            req: IncomingMessage,
            res: ServerResponse,
            next: () => Promise<void>,
          ) => Promise<void>,
        ) => void
      }
      routeCtxEvents.on?.('webserver/request', navigationInterceptor)

      const handler = createLarkHttpHandler(routeCtx, routeCtx.connection, manager)
      // DSH 0.2.3-alpha.2+ defaults route auth to `'required'`, which enforces DSH browser cookie
      // auth before entering plugin handlers and blocks CLI Bearer / Operator tokens with HTTP 401.
      // Declaring `auth: 'anonymous'` preserves outer Host/Origin trust checks while delegating
      // fail-closed credential verification (`cliAuth` / `operatorAuth` / `connection.admit`) to the plugin.
      const route = {
        kind: 'prefix',
        path: '/api/workmate',
        auth: 'anonymous',
        handler,
      } as WebRoute
      const chatBoardRoute = {
        kind: 'exact',
        path: WORKMATE_CHAT_BOARD_PATH,
        auth: 'anonymous',
        handler,
      } as WebRoute
      routeCtx.effect(
        () => {
          const disposeApi = routeCtx.webServer.register(route)
          const disposeBoard = routeCtx.webServer.register(chatBoardRoute)
          const disposeTasks = routeCtx.webServer.register({ ...chatBoardRoute, path: WORKMATE_CHAT_TASKS_PATH } as WebRoute)
          const disposeLive = routeCtx.webServer.register({ ...chatBoardRoute, path: LIVE_PAGE } as WebRoute)
          return () => {
            disposeLive()
            disposeTasks()
            disposeBoard()
            disposeApi()
          }
        },
        'workmate.http-api',
      )
    }

    // DSH 0.2.3-alpha.2+ splits credential verification into Cordis sub-service `connection.authentication`.
    // Calling `connection.admit(req)` through the Cordis service proxy reads `this.authentication`,
    // which throws under Cordis 4.2 unless `connection.authentication` is explicitly declared in `inject`.
    if (webCtx.get('connection.authentication' as never) !== undefined) {
      ;(webCtx.inject as (deps: readonly string[], cb: (subCtx: typeof webCtx) => void) => void)(
        ['webServer', 'connection', 'connection.authentication'],
        (authCtx) => {
          mountHttpSurface(authCtx)
        },
      )
    } else {
      mountHttpSurface(webCtx)
    }
  })

  await manager.start()
}

export { LarkBridgeManager, type AgentCliSendInput } from './bridge-manager.js'
export {
  DEFAULT_APPROVAL_TIMEOUT_MS,
  FeishuApprovalService,
  isOperatorAuthorizedForApproval,
  type ApprovalBridgeOutcome,
  type ApprovalCardActionResult,
  type FeishuApprovalServiceHost,
  type PendingToolApprovalView,
  type ResolvedFeishuApprovalOrigin,
  type ResolvedToolApprovalView,
} from './approval-service.js'
export {
  DEFAULT_ASK_USER_TIMEOUT_MS,
  FeishuAskUserService,
  normalizeAskUserQuestions,
  type FeishuAskUserServiceHost,
  type PendingUserQuestionView,
  type ResolvedUserQuestionView,
} from './ask-user-service.js'
export { AgentToolFacade, type AgentToolFacadeHost } from './agent-tool-facade.js'
export {
  BotConnectionPool,
  type BotConnectionPoolHost,
  type ManagedTransport,
} from './bot-connection-pool.js'
export {
  InboundPipeline,
  type ActiveTurnRecord,
  type InboundPipelineHost,
} from './inbound-pipeline.js'
export {
  DEFAULT_MAX_CONCURRENT_TURNS_PER_RUNTIME,
  MAX_CONCURRENT_TURNS_PER_RUNTIME,
  MIN_CONCURRENT_TURNS_PER_RUNTIME,
  RUNTIME_CONCURRENCY_KEY_SEP,
  RuntimeConcurrencyLimiter,
  buildRuntimeConcurrencyKey,
  normalizeRuntimeConcurrencyKey,
  parseRuntimeConcurrencyLimit,
  sanitizeRuntimeConcurrencyLimits,
  type ConcurrencyAcquireOptions,
  type ConcurrencyLease,
  type ConcurrencyPriority,
  type RuntimeConcurrencyBucketStats,
  type RuntimeConcurrencyConfigSnapshot,
  type RuntimeConcurrencyStats,
} from './runtime-concurrency.js'
export {
  DEFAULT_MAX_DEBOUNCE_BATCH,
  ListenerDebounceBuffer,
  MAX_DEBOUNCE_WINDOW_CAP_MS,
  type DebouncedListenerEntry,
} from './listener-debounce.js'
export {
  SessionActor,
  SessionCoordinator,
  type AcquiredAgent,
  type AgentDecision,
  type SessionActorState,
  type SessionCoordinatorHost,
} from './session-coordinator.js'
export { SessionTitleGuard } from './session-title-guard.js'
export {
  OPERATOR_TOKEN_FILENAME,
  OPERATOR_TOKEN_HEADER,
  buildCliWrapperContent,
  ensureCliAuthEndpoint,
  ensureOperatorAuth,
  installLocalCliAndSkill,
  isDefaultDshHomeDataDir,
  resolveBundledAssetPaths,
  type BundledAssetPaths,
  type CliAuthEndpoint,
  type EnsureCliAuthOptions,
  type InstallLocalCliOptions,
  type OperatorAuthToken,
} from './cli-support.js'
export {
  DreamingAlreadyRunningError,
  DreamingUnavailableError,
  DreamingService,
  clearRepoDiffCache,
  type DreamCancelResult,
  type DreamRunOptions,
  type DreamStartResult,
  type DreamingHost,
} from './dreaming-service.js'
export * from './identity/index.js'
export { MemoryService, type MemoryMutationTracker } from './memory-service.js'
export {
  MANAGED_PLUGINS,
  PluginUpdateService,
  RUNNING_BRIDGE_VERSION,
  classifySourceSpec,
  compareSemver,
  ensureProfilePnpmWorkspaceConfig,
  findLockfileEntriesMissingTarballIntegrity,
  holdClientModulesDuringSwap,
  isMissingTarballIntegrityError,
  isNewerVersion,
  normalizeVersion,
  parseSemver,
  parseSha256Sums,
  patchLockfileTarballIntegrities,
  recordManagedPackageMove,
  relocateStaleModuleUrl,
  resetGlobalPluginUpdateStateForTest,
  type FetchLike,
  type HostBundleInfoLike,
  type HostChangeResultLike,
  type HostHmrLike,
  type HostPluginManagerLike,
  type HostProfileContextLike,
  type ManagedPluginId,
  type ManagedPluginSpec,
  type ManagedPluginStatus,
  type PluginSourceKind,
  type PluginUpdateFailureCode,
  type PluginUpdateItemResult,
  type PluginUpdateLifecycleHost,
  type PluginUpdateOpStatus,
  type PluginUpdateOperation,
  type PluginUpdateServiceOptions,
  type PluginUpdatesOverview,
  type ReleaseInfo,
  type StartPluginUpdateOptions,
} from './plugin-updater.js'
export {
  MemoryRepo,
  type MemoryFacets,
  type MemoryPageResult,
  type MemoryQueryOptions,
  type MemoryScopeFacet,
  type MemorySupersedeOutcome,
  type MemoryUpdateInput,
  type MemoryUpsertInput,
  type MemoryUpsertOutcome,
} from './storage/memory-repo.js'
export {
  parseMemorySearchQuery,
  type MemoryFilterOptions,
  type MemorySortBy,
  type ParsedMemorySearchQuery,
} from './storage/memory-search.js'
export {
  browseHostDirectories,
  createHostSubdirectory,
  type DirectoryBrowseResult,
  type DirectoryCrumb,
} from './fs-browser.js'
export {
  LARK_BRIDGE_RPC_ENDPOINT,
  LARK_BRIDGE_RPC_PATH,
  MIN_HTTP_HEADERS_TIMEOUT_MS,
  MIN_HTTP_KEEP_ALIVE_TIMEOUT_MS,
  createLarkConnectionRpcHandler,
  createLarkHttpHandler,
  createLarkNavigationRequestHandler,
  dispatchLarkApiRequest,
  ensureHttpServerKeepAlive,
  type ConnectionAdmitter,
  type LarkApiRequest,
  type LarkApiResponse,
} from './http-api.js'
export {
  ProactiveReminderService,
  parseReminderTargetIso,
  type CreateReminderInput,
  type ReminderServiceHost,
  type UpdateReminderInput,
} from './reminder-service.js'
export {
  EXTERNAL_LAUNCH_RECORD_TYPE,
  RuntimeCatalog,
  type AgentLaunchInput,
  type ExposedExternalPresetSummary,
  type ExternalLaunchRecord,
  type ExternalRuntimeAuthMethod,
  type ExternalRuntimeSummary,
  type ResolvedAgentLaunch,
  type RuntimeOption,
  type RuntimeProfileCapabilities,
  type RuntimeProfileInput,
  type RuntimeProfileSummary,
} from './runtime-catalog.js'
export { ScheduleNotifier, formatScheduleRuleSummary } from './schedule-notifier.js'
export {
  DEFAULT_CONSOLE_LOGIN_TTL_MS,
  LARK_CONSOLE_LOGIN_PATH,
  ConsoleLoginHandoff,
  handleConsoleLogin,
  renderConsoleLoginConfirmHtml,
  renderConsoleLoginDeniedHtml,
  type ConsoleLoginTicket,
  type IssuedConsoleLoginLink,
} from './console-login.js'
export {
  LARK_SESSION_OPEN_PATH,
  LoopbackSessionHandoff,
  focusDesktopApp,
  handleLoopbackSessionOpen,
  handleSessionOpen,
  isLoopbackHostname,
  isLoopbackOrigin,
  isLoopbackRemoteAddress,
  renderDesktopOpenedHtml,
  renderSessionBounceHtml,
  renderViewerDeniedHtml,
  type DesktopOpenCommand,
  type LoopbackConnectionAuth,
  type SessionViewerRenderer,
} from './session-handoff.js'
export {
  LARK_VIEWER_GLOBAL_ROLE,
  LARK_VIEWER_PRINCIPAL_KIND,
  LARK_VIEWER_SESSION_READ_ROLE,
  LARK_VIEWER_WORKSPACE_ROLE,
  LARK_VIEW_RPC_PATH,
  LARK_VIEW_STREAM_PATH,
  LarkSessionViewerService,
  renderViewerCarrierScript,
  transformViewerIndexHtml,
  type LarkViewerPrincipal,
  type ViewerCarrierScriptOptions,
} from './session-viewer.js'
export {
  buildBridgeDiagnostics,
  buildDiagnosticAlerts,
  isNodeVersionSqliteReady,
  runOfflineDoctor,
  type BotDiagnosticItem,
  type BridgeDiagnosticsPayload,
  type OfflineDoctorReport,
} from './diagnostics.js'
export {
  INSTANCE_LOCK_FILENAME,
  InstanceLock,
  InstanceLockConflictError,
  type CoordinationBackend,
  type InstanceLockPayload,
  type InstanceLockStatus,
} from './instance-lock.js'
export { SplitBrainDetector, type SplitBrainAlert } from './split-brain-detector.js'
export { LarkBridgeStore } from './store.js'
export {
  CollabTaskRepo,
  DEFAULT_COLLAB_TASK_RETENTION_MS,
  DEFAULT_MAX_COLLAB_TASK_SESSIONS,
  buildCollabTaskKey,
  deriveInitialCollabTaskTitle,
  extractNativeThreadFromBinding,
  parseCollabTaskKey,
  resolveCanonicalTaskAnchor,
  type CollabTaskRoleKind,
  type CollabTaskSessionRecord,
  type CollabTaskSessionScope,
  type PromoteCollabTaskAnchorResult,
  type UpsertCollabTaskSessionInput,
} from './storage/collab-task-repo.js'
export {
  queryCollabTaskDetail,
  queryCollabTasks,
  windowToDurationMs,
  type CollabTaskDetail,
  type CollabTaskEventItem,
  type CollabTaskParticipantSummary,
  type CollabTaskQueryDeps,
  type CollabTaskRuntimeSnapshot,
  type CollabTaskStatus,
  type CollabTaskSummary,
  type ListCollabTasksOptions,
  type ListCollabTasksResult,
} from './storage/collab-task-query.js'
export {
  BridgeDatabase,
  CONFIG_SNAPSHOT_FILENAME,
  DB_FILENAME,
  LEGACY_STATE_FILENAME,
  type AppliedMigrationRecord,
  type IntegrityCheckResult,
  type StorageStats,
} from './storage/database.js'
export {
  exportDbToV3Json,
  migrateLegacyJsonToSqlite,
  parseLegacyStatePayload,
  rollbackDbFromJson,
  verifyDbAgainstJson,
  type CrossVerifyReport,
  type MigrationVerificationReport,
  type PersistedStateV3,
  type RollbackResult,
} from './storage/legacy-migrator.js'
export { runDbCliCommand, inspectInstanceLockFile, type ActiveLockSummary, type DbCliResult } from './storage/db-cli.js'
export {
  claimDetachedAgentHandle,
  clearBridgeHotReloadSwap,
  clearHotReloadRecoveryReport,
  formatHotReloadSuccessMessage,
  getHotReloadRecoveryReport,
  isBridgeHotReloadSwapping,
  listDetachedSessionIds,
  markBridgeHotReloadSwap,
  recordHotReloadRecoveryReport,
  resetGlobalHotReloadHandoffForTest,
  resolveHostAgentPresets,
  resolveHostAgents,
  stashDetachedAgentHandle,
  sweepUnclaimedDetachedHandles,
  updateHotReloadRecoveryReport,
  type HotReloadRecoveryDelta,
  type HotReloadRecoveryReport,
} from './hot-reload-handoff.js'
export {
  DEFAULT_RESUME_RETRY_DELAYS_MS,
  classifyResumeError,
  isFallbackToNewSessionAllowed,
  resolveExistingBindingDecision,
  retryResumeOnOwnershipConflict,
  shouldUnbindExistingBinding,
  type ResumeErrorKind,
} from './session-resume-policy.js'
export {
  MAX_AUTO_RESUME_AGE_MS,
  MAX_AUTO_RESUME_ATTEMPTS,
  MAX_AUTO_RESUME_TOTAL_AGE_MS,
  MAX_GRACEFUL_AUTO_RESUME_ATTEMPTS,
  canAutoResumePendingTurn,
  composeRestartRecoveryReminder,
  inspectPersistedTurnCompletion,
  type AutoResumeEligibilityOptions,
  type InspectPersistedTurnOptions,
  type PersistedTurnInspection,
} from './turn-recovery.js'
export {
  atomicWritePrivateFile,
  atomicWriteTextFile,
  type AtomicWriteOptions,
} from './atomic-fs.js'
export {
  BackgroundTaskScope,
  type BackgroundTaskScopeOptions,
  type DisposableHandle,
} from './lifecycle/background-task-scope.js'
export {
  formatSwarmCapabilityLabel,
  formatUnsupportedSwarmMessage,
  getLatestTeamModeEventSeq,
  getUserTeamModeToggleEpoch,
  isExternalAgentLike,
  isSessionTeamModeEnabled,
  readSessionTeamMode,
  setSessionTeamModeEnabled,
  type ExternalSwarmAgentLike,
  type SetSessionTeamModeOptions,
} from './swarm-mode.js'
export type {
  RuntimeSwarmCapability,
  SwarmActivationStrategy,
} from './runtime-catalog.js'
export {
  TurnAbortedError,
  TurnFinalReplyTracker,
  detectRuntimeExecutorErrorBanner,
  isSilenceCliToolCallEvent,
  reattachTurnAndCollectReply,
  runTurnAndCollectReply,
  type ReattachTurnOptions,
  type ReattachTurnResult,
  type RunTurnOptions,
  type TurnAbortKind,
  type TurnReplyTrackerOptions,
} from './turn-runner.js'
export {
  LARK_ORIGIN_RECORD_TYPE,
  type ActiveTurnSummary,
  type BridgeLifecyclePhase,
  type BridgeLifecycleStatus,
  type LarkAuditEvent,
  type LarkBridgeConfig,
  type LarkCockpitPayload,
  type LarkCockpitSummary,
  type LarkDreamRunState,
  type LarkDreamSession,
  type LarkGroupView,
  type LarkManagedSession,
  type LarkOriginRecord,
  type LarkPendingTurn,
  type LarkScheduleBinding,
  type LarkScheduleView,
  type LarkSessionBinding,
  type PendingTurnInterruptKind,
  type PendingTurnStatus,
} from './types.js'
export {
  TopicBoardRepo,
  type ChatTopicBoardRecord,
  type TopicBoardPinnedMode,
  type UpsertChatTopicBoardInput,
} from './storage/topic-board-repo.js'
export {
  DEFAULT_BOARD_DEBOUNCE_MS,
  DEFAULT_BOARD_ROLL_AGE_MS,
  DEFAULT_CHAT_TAB_NAME,
  TopicBoardService,
  type TopicBoardServiceHost,
  type TopicBoardSyncResult,
  type TopicChatTabSyncResult,
} from './topics/topic-board-service.js'
export {
  TopicBoardViewerService,
  WORKMATE_CHAT_BOARD_PATH,
  WORKMATE_CHAT_TASKS_PATH,
  WORKMATE_PUBLIC_CHAT_BOARD_API_PATH,
  type TopicBoardViewerRequestOptions,
} from './topics/topic-board-viewer.js'
export type { PublicTopicBoardItem, PublicTopicBoardPayload } from './topics/topic-board-html.js'
