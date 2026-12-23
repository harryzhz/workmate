export interface RuntimeProfileAuthMethod {
  id: string
  name?: string
  description?: string
}

export interface RuntimeProfileCapabilities {
  supportsCliProfile: boolean
  supportsConfigFile: boolean
  configFileHint?: string
  supportsEnv: boolean
  envHints?: string[]
  supportsArgs: boolean
  supportsAuthMethod: boolean
  authMethods?: RuntimeProfileAuthMethod[]
  supportsExposeAsPreset: boolean
}

export interface RuntimeProfileSummary {
  id: string
  runtimeId: string
  name: string
  description?: string
  source: 'discovered' | 'config' | 'user'
  cliProfile?: string
  configFile?: string
  env?: Record<string, string>
  secretEnvKeys?: string[]
  args?: string[]
  argsMode?: 'append' | 'prepend' | 'replace'
  authMethodId?: string
  defaultModel?: string
  defaultReasoningEffort?: string
  exposeAsPreset?: boolean
  presetId?: string
  providerId?: string
}

export interface RuntimeProfileInput {
  id?: string
  runtimeId: string
  name: string
  description?: string
  cliProfile?: string
  configFile?: string
  env?: Record<string, string>
  removeEnvKeys?: string[]
  args?: string[]
  argsMode?: 'append' | 'prepend' | 'replace'
  authMethodId?: string
  defaultModel?: string
  defaultReasoningEffort?: string
  exposeAsPreset?: boolean
}

export interface ExposedRuntimePreset {
  presetId: string
  runtimeId: string
  profileId: string
  displayName: string
  description: string
  providerId: string
  defaultModel: string
  defaultReasoningEffort?: string
  swarmCapability?: RuntimeSwarmCapability
}

export interface RuntimeConcurrencyConfig {
  defaultLimit: number
  maxLimit: number
  limits: Record<string, number>
}

export interface RuntimeCatalogPayload {
  runtimes: RuntimeOption[]
  exposedPresets: ExposedRuntimePreset[]
  concurrency?: RuntimeConcurrencyConfig
}

export interface RuntimeTierTargetRecommendation {
  weight: number
  model: string
  reasoningEffort: string
}

export interface RuntimeNewBotPreference {
  priority: number
  defaultModel?: string
  reasoningEffort?: string
}

export type SwarmActivationStrategy =
  | 'dsh-agent-team'
  | 'native-slash'
  | 'acp-session-meta'
  | 'app-server-config'

export interface RuntimeSwarmCapability {
  supported: boolean
  strategy?: SwarmActivationStrategy
  requiresLeadingSlashPrompt?: boolean
  injectsOrchestrationGuidance?: boolean
}

/** One agent runtime (DSH preset) the bridge can route a conversation to. */
export interface RuntimeOption {
  id: string
  name: string
  description: string
  kind: 'external' | 'native'
  group?: 'builtin' | 'custom'
  providerId?: string
  defaultModel?: string
  supportsReasoningEffort: boolean
  fallbackEffortsByModel?: Record<string, readonly string[]>
  supportsProfiles?: boolean
  profileCapabilities?: RuntimeProfileCapabilities
  profiles?: RuntimeProfileSummary[]
  cliCommandAliases?: string[]
  ambientSessionEnvKeys?: string[]
  autoAuthMethodByEnv?: Record<string, string>
  preferredForNewBot?: RuntimeNewBotPreference
  recommendedTierRouting?: Record<'lite' | 'standard' | 'heavy', RuntimeTierTargetRecommendation>
  skillDirs?: string[]
  swarmCapability?: RuntimeSwarmCapability
  isDefault: boolean
  broken?: string
}

export interface CatalogModelItem {
  id: string
  name: string
  reasoningEfforts?: string[]
  defaultEffort?: string
  isDefault?: boolean
}

export interface ModelGroup {
  provider: string
  name?: string
  isExternal?: boolean
  models: CatalogModelItem[]
}

export interface ScheduleTarget {
  botId: string
  chatId: string
  chatType?: 'group' | 'p2p'
  chatName?: string
  userOpenId?: string
  userName?: string
}

export type ScheduleDeliveryMode = 'chat' | 'thread'
export type ScheduleNotifyOn = 'non_empty' | 'always' | 'error_only'

export interface ScheduleBinding {
  scheduleId: string
  enabled: boolean
  targets: ScheduleTarget[]
  deliveryMode: ScheduleDeliveryMode
  notifyOn: ScheduleNotifyOn
  sendIntermediateMessages?: boolean
  skipNonWorkdays?: boolean
  createdByUnionId?: string
  createdByName?: string
  runAsUnionId?: string
  delegateCreatorIdentity?: boolean
}

export interface IdentityMemberSummary {
  unionId: string
  slug: string
  displayName: string
  status: 'active' | 'disabled'
}

export interface ScheduleOriginHint {
  botId: string
  botName: string
  chatType?: 'group' | 'p2p'
  chatId: string
  chatName: string
  userOpenId?: string
  userName?: string
  replyToMessageId?: string
}

export type ScheduleTimingInput =
  | { readonly kind: 'cron'; readonly cron: { readonly expression: string; readonly time_zone: string } }
  | { readonly kind: 'weekly'; readonly weekly: { readonly time: string; readonly time_zone: string; readonly weekdays: readonly number[] } }
  | { readonly kind: 'daily'; readonly daily: { readonly time: string; readonly time_zone: string } }
  | { readonly kind: 'every'; readonly every_seconds: number }
  | { readonly kind: 'after'; readonly after_seconds: number }
  | { readonly kind: 'at'; readonly at: string | { readonly date: string; readonly time: string; readonly time_zone: string } }
  | { readonly kind: 'rrule'; readonly rrule: string }

export type ScheduleTargetSpec =
  | { readonly kind: 'session'; readonly sessionId: string }
  | {
      readonly kind: 'new_once'
      readonly sessionId?: string
      readonly create?: { readonly cwd?: string; readonly agentPreset?: string }
    }
  | {
      readonly kind: 'new'
      readonly create?: { readonly cwd?: string; readonly agentPreset?: string }
    }

export interface ScheduleDeliveryRecord {
  scheduledAt: string
  deliveredAt: string
  messageId: string
  targetSessionId: string
  prompt?: string
}

export interface ScheduleHistoryPage {
  id: string
  records: ScheduleDeliveryRecord[]
  earlierRecordsUnavailable: boolean
  earlierRecordsPruned: boolean
  retention: { days: number; records: number }
  nextBefore?: string
}

export interface ScheduleView {
  id: string
  title: string
  prompt: string
  kind: string
  ruleSummary: string
  status: 'active' | 'paused' | 'ended'
  scheduledAt: string
  executionActive: boolean
  time?: string
  timeZone?: string
  weekdays?: number[]
  everySeconds?: number
  afterSeconds?: number
  expression?: string
  rrule?: string
  target?: ScheduleTargetSpec
  updatedAt?: string
  deliveryFloorEndsAt?: string
  lastDeliveredAt?: string
  lastTargetSessionId?: string
  lastDeliveryMessageId?: string
  inferredOrigin?: ScheduleOriginHint
  configured: boolean
  binding: ScheduleBinding
}

export type ManagedPluginId = 'workmate'

export type PluginSourceKind =
  | 'github-release'
  | 'registry'
  | 'local-link'
  | 'local-file'
  | 'git'
  | 'unknown'
  | 'not-installed'

export interface PluginReleaseInfo {
  version: string
  tagName: string
  publishedAt?: string
  releaseUrl: string
  tarballUrl: string
  assetName: string
  expectedSha256?: string
  checksumUrl?: string
  releaseNotes?: string
  source: 'github-api' | 'github-redirect' | 'mirror'
}

export interface ManagedPluginStatus {
  id: ManagedPluginId
  displayName: string
  packageName: string
  installedPackageName?: string
  githubRepo: string
  installed: boolean
  enabled: boolean
  installedVersion?: string
  runningVersion?: string
  sourceKind: PluginSourceKind
  sourceLabel: string
  latest?: PluginReleaseInfo
  updateAvailable: boolean
  hotReloadSupported: boolean
  updateBlockedReason?: string
  checkError?: string
  checkedAtMs?: number
}

export type PluginUpdateOpStatus =
  | 'queued'
  | 'verifying'
  | 'draining'
  | 'removing'
  | 'installing'
  | 'restoring'
  | 'succeeded'
  | 'failed'
  | 'rolled_back'

export interface PluginUpdateItemResult {
  id: ManagedPluginId
  displayName: string
  packageName: string
  fromVersion?: string
  toVersion: string
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'rolled_back'
  hotReloaded: boolean
  restartRequired: boolean
  restartReason?: string
  error?: string
  rolledBack?: boolean
}

export type PluginUpdateFailureCode =
  | 'drain_timeout'
  | 'verify_failed'
  | 'install_failed'
  | 'unknown'

export interface HotReloadRecoveryReport {
  recordedAtMs: number
  reattachedCount: number
  completedDuringSwapCount: number
  resumedSameSessionCount: number
  fallbackNewSessionCount: number
  failedCount: number
  queuedFollowupCount: number
  details?: string[]
}

export interface PluginUpdateOperation {
  operationId: string
  status: PluginUpdateOpStatus
  message: string
  startedAtMs: number
  updatedAtMs: number
  finishedAtMs?: number
  targetSelector?: ManagedPluginId | 'all'
  currentTarget?: ManagedPluginId
  forced?: boolean
  failureCode?: PluginUpdateFailureCode
  items: PluginUpdateItemResult[]
  hotReloaded: boolean
  restartRequired: boolean
  preservedTurns?: number
  seamlessBridgeSwap?: boolean
  recoveryReport?: HotReloadRecoveryReport
  error?: string
}

export interface PluginUpdatesOverview {
  ok: true
  profileName?: string
  hmrAvailable: boolean
  pluginManagerAvailable: boolean
  hotReloadSupported: boolean
  hotReloadUnavailableReason?: string
  checkedAtMs?: number
  inFlightTurns?: number
  activeExternalAgents?: number
  bridgeSeamlessReload?: boolean
  updatableCount: number
  plugins: ManagedPluginStatus[]
  operation?: PluginUpdateOperation
}

