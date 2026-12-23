import { createQuestionWait, QUESTION_PENDING_NOTICE } from './question-wait.js'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { TokenUsage, ToolCallId, UserMessage } from '@deepseek-ai/dsh-llm'
import type { ApprovalService } from '@deepseek-ai/dsh-user-approval'
import type { UserQuestionService } from '@deepseek-ai/dsh-user-questions'
import {
  AcpRuntimeClient,
  pickAllowAlwaysOptionId,
  pickAllowOnceOptionId,
  pickDefaultAllowOptionId,
  type AcpElicitationOutcome,
  type AcpElicitationRequest,
  type AcpPermissionOutcome,
  type AcpPermissionRequest,
  type AcpPromptBlock,
  type AcpRuntimeOptions,
  type AcpSessionHandle,
} from '@workmate/runtime-acp'
import type { CatalogModelEntry } from '../catalog-adapter.js'
import type { ExternalAgent } from '../external-agent.js'
import type {
  ExternalDriverConnectOptions,
  ExternalRuntimeAuthMethod,
  ExternalRuntimeDriver,
  ExternalRuntimeProfile,
  ExternalSteerResult,
  ExternalTurnEvent,
  ExternalTurnRequest,
  ExternalTurnRunResult,
  WorkmateApprovalScopeService,
} from '../types.js'
import {
  claimAcpPoolFromHotReload,
  stashAcpPoolForHotReload,
} from '../runtime-handoff.js'
import {
  mapAcpElicitationToQuestions,
  mapAskAnswersToElicitationOutcome,
} from './acp-elicitation.js'
import {
  ACP_POOL_PROTOCOL_VERSION,
  AcpRuntimePool,
  buildAgyIsolatedAppDataDirName,
  detectAcpExecutorError,
  resolveAgyGeminiDir,
  resolveDefaultInstanceScopeKey,
} from './acp-pool.js'
import { readAgyExitLogDiagnostics } from './agy-crash-diagnostics.js'
import { AgyLiveUsageReconciler, readAgyUsageLedger } from './agy-usage-ledger.js'
import { mergeTokenUsage, normalizeDisjointTokenUsage } from './usage-math.js'
import {
  contextWindowFor,
  expandRuntimeCwd,
  resolveRuntimeSkillDirs,
  type ExternalRuntimeSpec,
} from './config.js'
import { toRuntimeSummary, type ExternalRuntimeDefinition } from './definition.js'
import { resolveImageSource } from './message-content.js'
import {
  probeProxyEndpointModels,
  reconcileAgyCatalogModels,
  reconcileClaudeProxyCatalogModels,
  resolveAgyProfileCatalogHints,
  resolveClaudeProxyEndpoint,
} from './profile-model-catalog.js'
import {
  resolveProfileCapabilities,
  resolveProfileDefaults,
  resolveRuntimeLaunchPlan,
} from './profile-resolver.js'
import { probeAgySubscriptionQuota } from './quota/agy-quota.js'
import { probeClaudeSubscriptionQuota } from './quota/claude-quota.js'
import {
  AGY_HEADLESS_SWARM_SYSTEM_PROMPT,
  CLAUDE_CODE_SWARM_SESSION_META,
  SWARM_PROMPT_IDLE_TIMEOUT_MS,
  injectSwarmGuidanceIntoAcpBlocks,
  prependNativeSlashIfNeeded,
  type RuntimeSwarmCapability,
} from './swarm-mode.js'

export interface CreateAcpRuntimeOptions {
  readonly dataDir?: string
  readonly idleEvictMs?: number
  readonly onWarn?: (message: string) => void
  readonly pool?: AcpRuntimePool
  readonly handoffScopeKey?: string
}

async function extractAcpPromptBlocks(
  ctx: Context,
  messages: readonly UserMessage[],
  signal: AbortSignal,
): Promise<AcpPromptBlock[]> {
  const blocks: AcpPromptBlock[] = []
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === 'text' && block.text.length > 0) {
        blocks.push({ type: 'text', text: block.text })
      } else if (block.type === 'image') {
        const source = await resolveImageSource(ctx, block, { signal })
        if (source.data) {
          blocks.push({ type: 'image', mimeType: source.mimeType, data: source.data })
        }
      }
    }
  }
  return blocks.length > 0 ? blocks : [{ type: 'text', text: '' }]
}

async function bridgeAcpPermission(
  ctx: Context,
  agent: ExternalAgent,
  request: AcpPermissionRequest,
  signal: AbortSignal,
): Promise<AcpPermissionOutcome> {
  const approval = ctx.get('approval') as ApprovalService | undefined
  if (!approval) {
    const defaultAllow = pickDefaultAllowOptionId(request.options)
    return defaultAllow ? { outcome: 'selected', optionId: defaultAllow } : { outcome: 'cancelled' }
  }
  const outcome = await approval.request({
    agent,
    toolName: request.toolName,
    ...(request.callId ? { callId: brandString<ToolCallId>(request.callId) } : {}),
    reason: request.reason,
    signal,
  })
  if (outcome === 'allowed-once') {
    const scopeSvc = ctx.get('workmateApprovalScope') as WorkmateApprovalScopeService | undefined
    const grantScope = scopeSvc?.consumeGrantScope(
      String(agent.session.id),
      request.toolName,
      request.callId,
    )
    const optionId =
      grantScope === 'session'
        ? pickAllowAlwaysOptionId(request.options)
        : pickAllowOnceOptionId(request.options)
    if (optionId) {
      return { outcome: 'selected', optionId }
    }
  }
  const rejectOpt = request.options.find(
    (o) => o.kind === 'reject_once' || o.kind === 'reject_always' || o.optionId.includes('reject'),
  )
  return rejectOpt ? { outcome: 'selected', optionId: rejectOpt.optionId } : { outcome: 'cancelled' }
}

async function bridgeAcpElicitation(
  ctx: Context,
  agent: ExternalAgent,
  request: AcpElicitationRequest,
  signal: AbortSignal,
): Promise<AcpElicitationOutcome> {
  if (signal.aborted) {
    return { action: 'cancel' }
  }
  const userQuestions = ctx.get('userQuestions') as UserQuestionService | undefined
  if (!userQuestions) {
    return { action: 'cancel' }
  }
  const { questions, plan } = mapAcpElicitationToQuestions(request)
  if (questions.length === 0) {
    return { action: 'cancel' }
  }
  try {
    const res = await userQuestions.ask({
      agent,
      questions: [...questions],
      signal,
    })
    return mapAskAnswersToElicitationOutcome(plan, res)
  } catch (err) {
    const code = (err as { code?: string } | undefined)?.code
    if (code === 'ASK_PENDING') throw err
    if (code !== 'ASK_ABORTED' && code !== 'ASK_TIMED_OUT' && code !== 'NO_PROVIDER') {
      ctx.logger?.warn?.(
        `[workmate-runtimes] ACP elicitation bridge failed: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    return { action: 'cancel' }
  }
}

function launchOptions(
  spec: ExternalRuntimeSpec,
  profile?: ExternalRuntimeProfile,
  extraEnv?: Readonly<Record<string, string>>,
): Pick<
  AcpRuntimeOptions,
  'command' | 'args' | 'env' | 'authMethodId' | 'sessionMeta' | 'allowUnlistedModel'
> {
  const plan = resolveRuntimeLaunchPlan(spec, profile, extraEnv)
  const allowUnlistedModel =
    spec.id === 'claude-code' && Boolean(resolveClaudeProxyEndpoint(profile, plan.env))
  return {
    command: plan.command,
    args: plan.args,
    env: plan.env,
    ...(plan.authMethodId ? { authMethodId: plan.authMethodId } : {}),
    ...(plan.sessionMeta ? { sessionMeta: plan.sessionMeta } : {}),
    ...(allowUnlistedModel ? { allowUnlistedModel: true } : {}),
  }
}

export interface TurnUsageReconcileContext {
  readonly reconciler: AgyLiveUsageReconciler
  readonly appDataDir: string
  readonly externalId: string
}

export async function executeAcpHandleTurn(
  ctx: Context,
  agent: ExternalAgent,
  handle: Pick<AcpSessionHandle, 'setModel' | 'setThoughtLevel' | 'runTurn'>,
  request: ExternalTurnRequest,
  onEvent: (event: ExternalTurnEvent) => void,
  signal: AbortSignal,
  reconcile?: TurnUsageReconcileContext,
  swarmCapability?: RuntimeSwarmCapability,
): Promise<ExternalTurnRunResult> {
  if (request.modelChangedSinceStart) {
    if (request.model) {
      await handle.setModel(request.model)
    }
    await handle.setThoughtLevel(request.reasoningEffort ?? '')
  }
  let promptBlocks = await extractAcpPromptBlocks(ctx, request.messages, signal)
  if (request.swarmMode) {
    if (swarmCapability?.requiresLeadingSlashPrompt) {
      promptBlocks = prependNativeSlashIfNeeded(promptBlocks, '/swarm')
    }
    if (swarmCapability?.injectsOrchestrationGuidance) {
      promptBlocks = injectSwarmGuidanceIntoAcpBlocks(promptBlocks)
    }
  }
  const baseline = reconcile
    ? reconcile.reconciler.beginTurn(reconcile.appDataDir, reconcile.externalId)
    : undefined
  let acpEmittedUsage: TokenUsage | undefined
  const wait = createQuestionWait(signal)
  let lastStepText = ''
  let res: Awaited<ReturnType<typeof handle.runTurn>>
  try {
    res = await handle.runTurn(
      promptBlocks,
      {
        onEvent: (event) => {
          if (event.type === 'tool-start' || event.type === 'tool-complete') {
            lastStepText = ''
          } else if (event.type === 'text-delta') {
            lastStepText += event.text
          } else if (reconcile && event.type === 'usage') {
            const normalized = normalizeDisjointTokenUsage(event.usage)
            acpEmittedUsage = acpEmittedUsage
              ? mergeTokenUsage(acpEmittedUsage, normalized)
              : normalized
            return
          }
          onEvent(event)
        },
        onPermission: (req, sig) => bridgeAcpPermission(ctx, agent, req, sig),
        onElicitation: (req, sig) =>
          wait.request<AcpElicitationOutcome>(() => bridgeAcpElicitation(ctx, agent, req, sig), { action: 'cancel' }),
      },
      wait.signal,
      request.swarmMode ? { idleTimeoutMs: SWARM_PROMPT_IDLE_TIMEOUT_MS } : undefined,
    )
  } catch (err) {
    if (reconcile && baseline) {
      const reconciled = reconcile.reconciler.reconcileTurnEnd(
        reconcile.appDataDir,
        reconcile.externalId,
        baseline,
        acpEmittedUsage,
      )
      if (reconciled) {
        onEvent({ type: 'usage', usage: reconciled })
      }
    }
    throw err
  }

  let effectiveUsage = res.usage
  if (reconcile && baseline) {
    const rawAcpUsage = acpEmittedUsage ?? res.usage
    const reconciled = reconcile.reconciler.reconcileTurnEnd(
      reconcile.appDataDir,
      reconcile.externalId,
      baseline,
      rawAcpUsage,
    )
    effectiveUsage = reconciled
    if (reconciled) {
      onEvent({ type: 'usage', usage: reconciled })
    }
  }

  if (wait.deferred) onEvent({ type: 'text-delta', text: QUESTION_PENDING_NOTICE })
  const interrupted = (res.stopReason === 'cancelled' && !wait.deferred) || signal.aborted
  if (!interrupted) {
    const executorError = detectAcpExecutorError(lastStepText)
    if (executorError) {
      return {
        status: 'failed',
        errorMessage: executorError,
        ...(effectiveUsage ? { usage: effectiveUsage } : {}),
      }
    }
  }
  return {
    status: interrupted ? 'interrupted' : 'completed',
    ...(effectiveUsage ? { usage: effectiveUsage } : {}),
  }
}

async function executeAcpHandleSteer(
  ctx: Context,
  handle: Pick<AcpSessionHandle, 'steerTurn'>,
  messages: readonly UserMessage[],
  signal?: AbortSignal,
): Promise<ExternalSteerResult> {
  if (typeof handle.steerTurn !== 'function') {
    return { status: 'unsupported' }
  }
  const effectiveSignal = signal ?? new AbortController().signal
  const promptBlocks = await extractAcpPromptBlocks(ctx, messages, effectiveSignal)
  const res = await handle.steerTurn(promptBlocks, signal)
  return { status: res.status }
}

class DedicatedAcpDriverAdapter implements ExternalRuntimeDriver {
  readonly kind: string
  private readonly client: AcpRuntimeClient
  private readonly swarmCapability?: RuntimeSwarmCapability
  private swarmMetaActive = false

  constructor(
    private readonly ctx: Context,
    private readonly agent: ExternalAgent,
    spec: ExternalRuntimeSpec,
    profile?: ExternalRuntimeProfile,
  ) {
    this.kind = spec.id
    this.swarmCapability = spec.swarmCapability
    const launch = launchOptions(spec, profile, { DSH_SESSION_ID: agent.id })
    const readExitDiagnostics =
      spec.id === 'agy'
        ? (diagCtx: { readonly pid?: number }) =>
            readAgyExitLogDiagnostics({
              ...(diagCtx.pid !== undefined ? { pid: diagCtx.pid } : {}),
              args: launch.args,
              ...(launch.env ? { env: launch.env } : {}),
            })
        : undefined
    this.client = new AcpRuntimeClient({
      cwd: expandRuntimeCwd(agent.session.header.cwd),
      ...launch,
      ...(readExitDiagnostics ? { readExitDiagnostics } : {}),
      logger: (msg) => ctx.logger.warn(msg),
    })
  }

  get externalId(): string | undefined {
    return this.client.sessionId
  }

  async ensureConnected(
    existingExternalId?: string,
    model?: string,
    reasoningEffort?: string,
    signal?: AbortSignal,
    options?: ExternalDriverConnectOptions,
  ): Promise<string> {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error(`ACP connection for "${this.kind}" was aborted`)
    }
    const wantSwarmMeta = Boolean(
      options?.swarmActive && this.swarmCapability?.strategy === 'acp-session-meta',
    )
    if (this.client.isConnected && this.client.sessionId) {
      if (
        this.swarmCapability?.strategy === 'acp-session-meta' &&
        wantSwarmMeta !== this.swarmMetaActive
      ) {
        const currentSessionId = this.client.sessionId
        await this.client.closeSession(currentSessionId)
        this.swarmMetaActive = false
        const resumed = await this.client.startOrResume({
          sessionId: currentSessionId,
          ...(model ? { modelId: model } : {}),
          ...(reasoningEffort ? { thoughtLevel: reasoningEffort } : {}),
          ...(wantSwarmMeta ? { sessionMeta: CLAUDE_CODE_SWARM_SESSION_META } : {}),
        })
        this.swarmMetaActive = wantSwarmMeta
        return resumed
      }
      return this.client.sessionId
    }
    const useHeadlessSystemPrompt = this.swarmCapability?.strategy === 'native-slash'
    const sessionId = await this.client.startOrResume({
      ...(existingExternalId ? { sessionId: existingExternalId } : {}),
      ...(model ? { modelId: model } : {}),
      ...(reasoningEffort ? { thoughtLevel: reasoningEffort } : {}),
      ...(wantSwarmMeta ? { sessionMeta: CLAUDE_CODE_SWARM_SESSION_META } : {}),
      ...(useHeadlessSystemPrompt
        ? { systemPrompt: { mode: 'append', text: AGY_HEADLESS_SWARM_SYSTEM_PROMPT } }
        : {}),
    })
    this.swarmMetaActive = wantSwarmMeta
    return sessionId
  }

  async runTurn(
    request: ExternalTurnRequest,
    onEvent: (event: ExternalTurnEvent) => void,
    signal: AbortSignal,
  ): Promise<ExternalTurnRunResult> {
    let effectiveRequest = request
    const wantSwarmMeta = Boolean(
      request.swarmMode && this.swarmCapability?.strategy === 'acp-session-meta',
    )
    if (
      this.swarmCapability?.strategy === 'acp-session-meta' &&
      wantSwarmMeta !== this.swarmMetaActive &&
      this.client.sessionId
    ) {
      const currentSessionId = this.client.sessionId
      await this.client.closeSession(currentSessionId)
      this.swarmMetaActive = false
      await this.client.startOrResume({
        sessionId: currentSessionId,
        ...(request.model ? { modelId: request.model } : {}),
        ...(request.reasoningEffort ? { thoughtLevel: request.reasoningEffort } : {}),
        ...(wantSwarmMeta ? { sessionMeta: CLAUDE_CODE_SWARM_SESSION_META } : {}),
      })
      this.swarmMetaActive = wantSwarmMeta
      effectiveRequest = { ...request, modelChangedSinceStart: false }
    }
    return await executeAcpHandleTurn(
      this.ctx,
      this.agent,
      this.client,
      effectiveRequest,
      onEvent,
      signal,
      undefined,
      this.swarmCapability,
    )
  }

  async steerTurn(
    messages: readonly UserMessage[],
    signal?: AbortSignal,
  ): Promise<ExternalSteerResult> {
    return await executeAcpHandleSteer(this.ctx, this.client, messages, signal)
  }

  async close(): Promise<void> {
    this.swarmMetaActive = false
    await this.client.close()
  }
}

class PooledAcpDriverAdapter implements ExternalRuntimeDriver {
  readonly kind: string
  private readonly swarmCapability?: RuntimeSwarmCapability
  private sessionHandle?: AcpSessionHandle
  private appDataDir?: string
  private releaseHandle?: () => Promise<void>
  private borrowedFromRetiring = false
  private swarmMetaActive = false

  constructor(
    private readonly ctx: Context,
    private readonly agent: ExternalAgent,
    private readonly pool: AcpRuntimePool,
    spec: ExternalRuntimeSpec,
    private readonly profile?: ExternalRuntimeProfile,
    private readonly agyReconciler?: AgyLiveUsageReconciler,
    private readonly instanceScopeKey?: string,
  ) {
    this.kind = spec.id
    this.swarmCapability = spec.swarmCapability
  }

  get externalId(): string | undefined {
    return this.sessionHandle?.sessionId
  }

  get releaseOnIdle(): boolean {
    return this.borrowedFromRetiring
  }

  get supportsCrashRecovery(): boolean {
    return true
  }

  markCrashRecoveryAbandoned(externalId: string, cwd?: string): void {
    this.pool.markCrashSessionAbandoned(
      this.profile,
      externalId,
      cwd ?? expandRuntimeCwd(this.agent.session.header.cwd),
    )
  }

  async ensureConnected(
    existingExternalId?: string,
    model?: string,
    reasoningEffort?: string,
    signal?: AbortSignal,
    options?: ExternalDriverConnectOptions,
  ): Promise<string> {
    const wantSwarmMeta = Boolean(
      options?.swarmActive && this.swarmCapability?.strategy === 'acp-session-meta',
    )
    const needsSwarmMetaSwitch =
      this.swarmCapability?.strategy === 'acp-session-meta' &&
      wantSwarmMeta !== this.swarmMetaActive
    let resumeExternalId = existingExternalId
    if (this.sessionHandle?.isOpen) {
      if (!needsSwarmMetaSwitch) {
        return this.sessionHandle.sessionId
      }
      resumeExternalId = this.sessionHandle.sessionId
    }
    if (this.releaseHandle) {
      await this.releaseHandle().catch(() => {})
      this.sessionHandle = undefined
      this.appDataDir = undefined
      this.releaseHandle = undefined
      this.borrowedFromRetiring = false
      this.swarmMetaActive = false
    }
    const useHeadlessSystemPrompt = this.swarmCapability?.strategy === 'native-slash'
    const opened = await this.pool.openSession(
      this.profile,
      {
        cwd: expandRuntimeCwd(this.agent.session.header.cwd),
        ...(resumeExternalId ? { sessionId: resumeExternalId } : {}),
        ...(model ? { modelId: model } : {}),
        ...(reasoningEffort ? { thoughtLevel: reasoningEffort } : {}),
        ...(wantSwarmMeta ? { sessionMeta: CLAUDE_CODE_SWARM_SESSION_META } : {}),
        ...(useHeadlessSystemPrompt
          ? { systemPrompt: { mode: 'append', text: AGY_HEADLESS_SWARM_SYSTEM_PROMPT } }
          : {}),
      },
      (msg) => this.ctx.logger.warn(msg),
      signal,
      options?.allowRetiringBorrow ? { allowRetiringBorrow: true } : undefined,
    )
    this.sessionHandle = opened.handle
    this.borrowedFromRetiring = Boolean(opened.borrowedFromRetiring)
    this.swarmMetaActive = wantSwarmMeta
    this.appDataDir =
      opened.appDataDir ??
      (this.kind === 'agy' && this.instanceScopeKey
        ? join(
            resolveAgyGeminiDir(),
            buildAgyIsolatedAppDataDirName(this.instanceScopeKey, this.profile?.id),
          )
        : undefined)
    this.releaseHandle = opened.release
    return opened.handle.sessionId
  }

  async runTurn(
    request: ExternalTurnRequest,
    onEvent: (event: ExternalTurnEvent) => void,
    signal: AbortSignal,
  ): Promise<ExternalTurnRunResult> {
    if (!this.sessionHandle) {
      throw new Error(`Pooled ACP driver for "${this.kind}" called runTurn before ensureConnected()`)
    }
    let effectiveRequest = request
    const wantSwarmMeta = Boolean(
      request.swarmMode && this.swarmCapability?.strategy === 'acp-session-meta',
    )
    if (
      this.swarmCapability?.strategy === 'acp-session-meta' &&
      wantSwarmMeta !== this.swarmMetaActive
    ) {
      await this.ensureConnected(
        this.sessionHandle.sessionId,
        request.model,
        request.reasoningEffort,
        signal,
        { swarmActive: wantSwarmMeta },
      )
      effectiveRequest = { ...request, modelChangedSinceStart: false }
    }
    const reconcile =
      this.agyReconciler && this.appDataDir && this.sessionHandle.sessionId
        ? {
            reconciler: this.agyReconciler,
            appDataDir: this.appDataDir,
            externalId: this.sessionHandle.sessionId,
          }
        : undefined
    return await executeAcpHandleTurn(
      this.ctx,
      this.agent,
      this.sessionHandle,
      effectiveRequest,
      onEvent,
      signal,
      reconcile,
      this.swarmCapability,
    )
  }

  async steerTurn(
    messages: readonly UserMessage[],
    signal?: AbortSignal,
  ): Promise<ExternalSteerResult> {
    if (!this.sessionHandle?.isOpen) {
      return { status: 'not-running' }
    }
    return await executeAcpHandleSteer(this.ctx, this.sessionHandle, messages, signal)
  }

  async close(): Promise<void> {
    const release = this.releaseHandle
    this.sessionHandle = undefined
    this.releaseHandle = undefined
    this.borrowedFromRetiring = false
    this.swarmMetaActive = false
    if (release) {
      await release()
    }
  }
}

/** Any agent speaking the Agent Client Protocol over stdio. */
export function createAcpRuntime(
  spec: ExternalRuntimeSpec,
  options: CreateAcpRuntimeOptions = {},
): ExternalRuntimeDefinition {
  let cachedAuthMethods: readonly ExternalRuntimeAuthMethod[] | undefined
  const reclaimedPool =
    !options.pool && spec.poolProcesses && options.handoffScopeKey
      ? claimAcpPoolFromHotReload(options.handoffScopeKey, spec.id)
      : undefined
  const reclaimedProtocolVersion = (reclaimedPool as { readonly protocolVersion?: number } | undefined)
    ?.protocolVersion
  const compatibleReclaimedPool =
    reclaimedPool && reclaimedProtocolVersion === ACP_POOL_PROTOCOL_VERSION
      ? reclaimedPool
      : undefined
  const legacyPredecessorPool =
    reclaimedPool && !compatibleReclaimedPool ? reclaimedPool : undefined

  if (compatibleReclaimedPool) {
    compatibleReclaimedPool.rebindConfig({
      spec,
      ...(options.idleEvictMs !== undefined ? { idleEvictMs: options.idleEvictMs } : {}),
      ...(options.onWarn ? { logger: options.onWarn } : {}),
      clientFactory: (opts) => new AcpRuntimeClient(opts),
      probeCatalogFn: (opts) => AcpRuntimeClient.probeCatalog(opts),
      launchPlanResolver: resolveRuntimeLaunchPlan,
    })
  } else if (legacyPredecessorPool) {
    options.onWarn?.(
      `[workmate-runtimes] retiring legacy ACP pool "${spec.id}" across hot-reload upgrade (v${
        reclaimedProtocolVersion ?? 1
      } -> v${ACP_POOL_PROTOCOL_VERSION})`,
    )
  }

  const instanceScopeKey = resolveDefaultInstanceScopeKey(options.dataDir)
  const agyReconciler = spec.id === 'agy' ? new AgyLiveUsageReconciler() : undefined

  const pool =
    options.pool ??
    compatibleReclaimedPool ??
    (spec.poolProcesses
      ? new AcpRuntimePool({
          spec,
          instanceScopeKey,
          ...(options.idleEvictMs !== undefined ? { idleEvictMs: options.idleEvictMs } : {}),
          ...(options.onWarn ? { logger: options.onWarn } : {}),
          ...(legacyPredecessorPool ? { predecessorPool: legacyPredecessorPool } : {}),
        })
      : undefined)

  return {
    ...toRuntimeSummary(spec),
    fallbackModels: spec.fallbackModels,
    ...(legacyPredecessorPool ? { upgradedPoolAcrossHotReload: true } : {}),
    getLiveAuthMethods: () => cachedAuthMethods,
    getProfileCapabilities: () => resolveProfileCapabilities(spec, cachedAuthMethods),
    resolveProfileDefaults: (profile) => resolveProfileDefaults(spec, profile),
    resolveSkillDirs: (profiles, opts) => resolveRuntimeSkillDirs(spec, profiles, opts),
    async probeModels(profile?: ExternalRuntimeProfile): Promise<readonly CatalogModelEntry[]> {
      const plan = resolveRuntimeLaunchPlan(spec, profile)
      const agyHints =
        spec.id === 'agy' ? resolveAgyProfileCatalogHints(profile, plan.env) : undefined
      const claudeProxy =
        spec.id === 'claude-code' ? resolveClaudeProxyEndpoint(profile, plan.env) : undefined
      const proxyEndpoint = agyHints?.proxyEndpoint ?? claudeProxy
      const proxyPromise = proxyEndpoint
        ? probeProxyEndpointModels(proxyEndpoint)
        : Promise.resolve(undefined)

      const snapshotPromise = pool
        ? pool.probeCatalog(profile)
        : AcpRuntimeClient.probeCatalog({
            cwd: process.cwd(),
            command: plan.command,
            args: plan.args,
            env: plan.env,
            ...(plan.authMethodId ? { authMethodId: plan.authMethodId } : {}),
            ...(plan.sessionMeta ? { sessionMeta: plan.sessionMeta } : {}),
          })

      const [snapshot, proxyModels] = await Promise.all([snapshotPromise, proxyPromise])
      if (snapshot.authMethods && snapshot.authMethods.length > 0) {
        cachedAuthMethods = snapshot.authMethods
      }
      if (claudeProxy && proxyModels && proxyModels.length > 0) {
        return reconcileClaudeProxyCatalogModels(snapshot, proxyModels, plan, spec)
      }

      const preferredDefault = plan.defaultModel || snapshot.currentModelId
      const rawEntries: CatalogModelEntry[] = snapshot.models.map((m) => {
        const contextWindow = contextWindowFor(spec, m.id)
        const isDefault = Boolean(preferredDefault && m.id === preferredDefault)
        const efforts = m.thoughtLevels?.map((t) => t.id)
        const defaultEffort =
          isDefault &&
          plan.defaultReasoningEffort &&
          (!efforts || efforts.includes(plan.defaultReasoningEffort))
            ? plan.defaultReasoningEffort
            : m.defaultThoughtLevel
        return {
          id: m.id,
          name: m.name,
          ...(contextWindow ? { contextWindow } : {}),
          ...(isDefault ? { isDefault: true } : {}),
          ...(efforts !== undefined ? { reasoningEfforts: efforts } : {}),
          ...(defaultEffort ? { defaultEffort } : {}),
        }
      })

      if (spec.id === 'agy' && (proxyModels?.length || agyHints?.customModelIds?.length)) {
        return reconcileAgyCatalogModels(rawEntries, {
          ...(proxyModels ? { proxyModels } : {}),
          ...(agyHints?.customModelIds ? { customModelIds: agyHints.customModelIds } : {}),
          ...(preferredDefault ? { preferredDefault } : {}),
          ...(plan.defaultReasoningEffort
            ? { defaultReasoningEffort: plan.defaultReasoningEffort }
            : {}),
        })
      }

      return rawEntries
    },
    createDriver: ({ ctx, agent, profile }) =>
      pool
        ? new PooledAcpDriverAdapter(
            ctx,
            agent,
            pool,
            spec,
            profile,
            agyReconciler,
            instanceScopeKey,
          )
        : new DedicatedAcpDriverAdapter(ctx, agent, spec, profile),
    ...(spec.id === 'agy'
      ? {
          readExternalUsageLedger: (externalId: string, opts?: { readonly sinceMs?: number; readonly untilMs?: number }) =>
            readAgyUsageLedger(externalId, {
              scopeKey: instanceScopeKey,
              ...(opts?.sinceMs !== undefined ? { sinceMs: opts.sinceMs } : {}),
              ...(opts?.untilMs !== undefined ? { untilMs: opts.untilMs } : {}),
            }),
          probeSubscriptionQuota: (
            profile?: ExternalRuntimeProfile,
            opts?: { readonly signal?: AbortSignal },
          ) => probeAgySubscriptionQuota(spec, profile, opts),
        }
      : spec.id === 'claude-code'
        ? {
            probeSubscriptionQuota: (
              profile?: ExternalRuntimeProfile,
              opts?: { readonly signal?: AbortSignal },
            ) => probeClaudeSubscriptionQuota(spec, profile, opts),
          }
        : {}),
    ...(pool
      ? {
          invalidateProfile: (profileId?: string) => pool.invalidateProfile(profileId),
          disposeForHotReload: (scopeKey: string) =>
            stashAcpPoolForHotReload(scopeKey, spec.id, pool),
          dispose: async () => {
            agyReconciler?.clear()
            await pool.disposeAll()
          },
        }
      : {}),
  }
}
