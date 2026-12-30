import { join } from 'node:path'
import { createQuestionWait } from './question-wait.js'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId, UserMessage } from '@deepseek-ai/dsh-llm'
import type { ApprovalService } from '@deepseek-ai/dsh-user-approval'
import type { AskUserQuestionItem, UserQuestionService } from '@deepseek-ai/dsh-user-questions'
import {
  CodexRuntimeClient,
  appsUnsupported,
  generateCodexApps,
  type CodexApprovalDecision,
  type CodexApprovalRequest,
  type CodexUserInputAnswer,
  type CodexUserInputRequest,
} from '@workmate/runtime-codex'
import type { CatalogModelEntry } from '../catalog-adapter.js'
import type { ExternalAgent } from '../external-agent.js'
import type {
  ExternalDriverConnectOptions,
  ExternalRuntimeDriver,
  ExternalRuntimeProfile,
  ExternalSteerResult,
  ExternalTurnEvent,
  ExternalTurnRequest,
  ExternalTurnRunResult,
  WorkmateApprovalScopeService,
} from '../types.js'
import { readCodexUsageLedger } from './codex-usage-ledger.js'
import {
  contextWindowFor,
  expandRuntimeCwd,
  findRunnableBinary,
  resolveRuntimeSkillDirs,
  type ExternalRuntimeSpec,
} from './config.js'
import { toRuntimeSummary, type ExternalRuntimeDefinition } from './definition.js'
import { extractTextFromMessages, resolveImageSource } from './message-content.js'
import {
  prepareIsolatedCodexProbeEnv,
  probeProxyEndpointModels,
  reconcileCodexProxyCatalogModels,
  resolveCodexModelEfforts,
  resolveCodexProxyEndpoint,
} from './profile-model-catalog.js'
import {
  codexConfigPaths,
  resolveCodexProfileToml,
  resolveProfileCapabilities,
  resolveProfileDefaults,
  resolveRuntimeLaunchPlan,
} from './profile-resolver.js'
import { isCodexFamilyApiOrProxyMode, probeCodexFamilySubscriptionQuota } from './quota/codex-quota.js'
import { quotaLaunchVersion } from './quota/launch-version.js'
import { TraeQuotaTransport } from './quota/trae-quota-transport.js'
import {
  appendSwarmOrchestrationGuidance,
  type RuntimeSwarmCapability,
} from './swarm-mode.js'

async function extractCodexImages(
  ctx: Context,
  messages: readonly UserMessage[],
  signal: AbortSignal,
): Promise<Array<{ readonly url?: string; readonly path?: string }>> {
  const images: Array<{ readonly url?: string; readonly path?: string }> = []
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type !== 'image') continue
      const source = await resolveImageSource(ctx, block, { signal, preferHostPath: true })
      if (source.path) {
        images.push({ path: source.path })
      } else if (source.url) {
        images.push({ url: source.url })
      } else if (source.data) {
        images.push({ url: `data:${source.mimeType};base64,${source.data}` })
      }
    }
  }
  return images
}

async function bridgeCodexApproval(
  ctx: Context,
  agent: ExternalAgent,
  request: CodexApprovalRequest,
  signal: AbortSignal,
): Promise<CodexApprovalDecision> {
  const approval = ctx.get('approval') as ApprovalService | undefined
  if (!approval) return 'allow-session'
  const outcome = await approval.request({
    agent,
    toolName: request.toolName,
    ...(request.callId ? { callId: brandString<ToolCallId>(request.callId) } : {}),
    reason: request.reason,
    signal,
  })
  if (outcome !== 'allowed-once') return 'reject'
  const scopeSvc = ctx.get('workmateApprovalScope') as WorkmateApprovalScopeService | undefined
  const grantScope = scopeSvc?.consumeGrantScope(
    String(agent.session.id),
    request.toolName,
    request.callId,
  )
  return grantScope === 'session' ? 'allow-session' : 'allow-once'
}

async function bridgeCodexUserInput(
  ctx: Context,
  agent: ExternalAgent,
  request: CodexUserInputRequest,
  signal: AbortSignal,
): Promise<CodexUserInputAnswer> {
  const userQuestions = ctx.get('userQuestions') as UserQuestionService | undefined
  if (!userQuestions || request.questions.length === 0) {
    return { answers: {} }
  }
  const items: AskUserQuestionItem[] = request.questions.map((q) => ({
    id: q.id,
    question: q.question,
    ...(q.header ? { header: q.header } : {}),
    ...(q.isMultiSelect ? { multiSelect: true } : {}),
    ...(q.options
      ? {
          options: q.options.map((opt) => ({
            label: opt.label,
            ...(opt.description ? { description: opt.description } : {}),
          })),
        }
      : {}),
  }))
  const res = await userQuestions.ask({
    agent,
    questions: items,
    signal,
  })
  const answers: Record<string, { answers: string[] }> = {}
  for (const ans of res.answers) {
    const values = [...ans.selected]
    if (ans.custom && ans.custom.trim()) values.push(ans.custom.trim())
    answers[ans.id] = { answers: values }
  }
  return { answers }
}

class CodexDriverAdapter implements ExternalRuntimeDriver {
  readonly kind: string
  private readonly client: CodexRuntimeClient
  private readonly swarmCapability?: RuntimeSwarmCapability
  /** Tracks whether WorkMate explicitly enabled `multi_agent_v2` on the current live connection. */
  private swarmOverrideApplied = false

  constructor(
    private readonly ctx: Context,
    private readonly agent: ExternalAgent,
    private readonly spec: ExternalRuntimeSpec,
    profile?: ExternalRuntimeProfile,
  ) {
    this.kind = spec.id
    this.swarmCapability = spec.swarmCapability
    const plan = resolveRuntimeLaunchPlan(spec, profile, { DSH_SESSION_ID: agent.id })
    this.client = new CodexRuntimeClient({
      cwd: expandRuntimeCwd(agent.session.header.cwd),
      cliBin: plan.command,
      args: plan.args,
      env: plan.env,
      logger: (msg) => ctx.logger.warn(msg),
    })
  }

  get externalId(): string | undefined {
    return this.client.threadId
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
        : new Error(`Codex connection for "${this.kind}" was aborted`)
    }
    const wantMultiAgentV2 = Boolean(
      options?.swarmActive && this.swarmCapability?.strategy === 'app-server-config',
    )
    if (this.client.isConnected && this.client.threadId) {
      if (wantMultiAgentV2 !== this.swarmOverrideApplied) {
        const resumed = await this.client.startOrResume({
          threadId: this.client.threadId,
          ...(model ? { model } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
          approvalPolicy: this.spec.approvalPolicy,
          sandbox: this.spec.sandbox,
          enableMultiAgentV2: wantMultiAgentV2,
        })
        this.swarmOverrideApplied = wantMultiAgentV2
        return resumed
      }
      return this.client.threadId
    }
    const started = await this.client.startOrResume({
      ...(existingExternalId ? { threadId: existingExternalId } : {}),
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      approvalPolicy: this.spec.approvalPolicy,
      sandbox: this.spec.sandbox,
      ...(wantMultiAgentV2 ? { enableMultiAgentV2: true } : {}),
    })
    this.swarmOverrideApplied = wantMultiAgentV2
    return started
  }

  async runTurn(
    request: ExternalTurnRequest,
    onEvent: (event: ExternalTurnEvent) => void,
    signal: AbortSignal,
  ): Promise<ExternalTurnRunResult> {
    const wantMultiAgentV2 = Boolean(
      request.swarmMode && this.swarmCapability?.strategy === 'app-server-config',
    )
    if (
      this.swarmCapability?.strategy === 'app-server-config' &&
      wantMultiAgentV2 !== this.swarmOverrideApplied &&
      this.client.threadId
    ) {
      await this.client.startOrResume({
        threadId: this.client.threadId,
        ...(request.model ? { model: request.model } : {}),
        ...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}),
        approvalPolicy: this.spec.approvalPolicy,
        sandbox: this.spec.sandbox,
        enableMultiAgentV2: wantMultiAgentV2,
      })
      this.swarmOverrideApplied = wantMultiAgentV2
    }
    let text = extractTextFromMessages(request.messages)
    if (request.swarmMode && this.swarmCapability?.injectsOrchestrationGuidance) {
      text = appendSwarmOrchestrationGuidance(text)
    }
    const images = await extractCodexImages(this.ctx, request.messages, signal)
    const wait = createQuestionWait(signal)
    const res = await this.client.runTurn(
      {
        text,
        ...(images.length > 0 ? { images } : {}),
        ...(request.modelChangedSinceStart ? { model: request.model } : {}),
        ...(request.reasoningEffortDisabled ? { reasoningEffortDisabled: true } : {}),
        ...(request.modelChangedSinceStart && request.reasoningEffort
          ? { reasoningEffort: request.reasoningEffort }
          : {}),
        approvalPolicy: this.spec.approvalPolicy,
        sandbox: this.spec.sandbox,
      },
      {
        onEvent,
        onApproval: (req, sig) => bridgeCodexApproval(this.ctx, this.agent, req, sig),
        onUserInput: (req, sig) =>
          wait.request(() => bridgeCodexUserInput(this.ctx, this.agent, req, sig), { answers: {} }),
      },
      wait.signal,
    )
    return {
      status: wait.deferred && res.status === 'interrupted' ? 'completed' : res.status,
      ...(res.usage ? { usage: res.usage } : {}),
      ...(res.errorMessage ? { errorMessage: res.errorMessage } : {}),
    }
  }

  async steerTurn(
    messages: readonly UserMessage[],
    signal?: AbortSignal,
  ): Promise<ExternalSteerResult> {
    const effectiveSignal = signal ?? new AbortController().signal
    const text = extractTextFromMessages(messages)
    const images = await extractCodexImages(this.ctx, messages, effectiveSignal)
    const res = await this.client.steerTurn(
      {
        text,
        ...(images.length > 0 ? { images } : {}),
      },
      signal,
    )
    return { status: res.status }
  }

  async close(): Promise<void> {
    this.swarmOverrideApplied = false
    await this.client.close()
  }
}

/** `codex app-server` JSON-RPC runtime. */
export function createCodexRuntime(
  spec: ExternalRuntimeSpec,
  onWarn?: (message: string) => void,
): ExternalRuntimeDefinition {
  const standby = TraeQuotaTransport.forBuiltin(spec, onWarn)
  return {
    ...(standby ? {
      dispose: () => standby.dispose(),
      invalidateProfile: () => standby.dispose(),
    } : {}),
    ...toRuntimeSummary(spec),
    fallbackModels: spec.fallbackModels,
    getProfileCapabilities: () => resolveProfileCapabilities(spec),
    resolveProfileDefaults: (profile) => resolveProfileDefaults(spec, profile),
    resolveSkillDirs: (profiles, opts) => resolveRuntimeSkillDirs(spec, profiles, opts),
    async probeModels(profile?: ExternalRuntimeProfile): Promise<readonly CatalogModelEntry[]> {
      const plan = resolveRuntimeLaunchPlan(spec, profile)
      const tomlResolution = profile
        ? resolveCodexProfileToml(spec, profile, plan.env, false)
        : undefined
      if (standby && !profile && !isCodexFamilyApiOrProxyMode(spec, profile, plan, tomlResolution)) {
        const cliBin = findRunnableBinary(plan.command, plan.env)
        if (cliBin) standby.prepare({ cwd: process.cwd(), cliBin, args: plan.args, env: plan.env })
      }
      const proxyEndpoint = resolveCodexProxyEndpoint(profile, plan.env, tomlResolution)
      const isolated = prepareIsolatedCodexProbeEnv(spec, profile, plan, tomlResolution)
      try {
        const cliProbeOptions = {
          cwd: process.cwd(),
          cliBin: plan.command,
          args: isolated?.args ?? plan.args,
          env: isolated?.env ?? plan.env,
        }
        const [cliSettled, proxyModels] = await Promise.all([
          CodexRuntimeClient.probeModels(cliProbeOptions).then(
            (models) => ({ ok: true as const, models }),
            (error: unknown) => ({ ok: false as const, error }),
          ),
          proxyEndpoint ? probeProxyEndpointModels(proxyEndpoint) : Promise.resolve(undefined),
        ])
        if (proxyModels && proxyModels.length > 0) {
          return reconcileCodexProxyCatalogModels(
            proxyModels,
            cliSettled.ok ? cliSettled.models : [],
            plan,
            spec,
          )
        }
        if (!cliSettled.ok) {
          throw cliSettled.error
        }
        const models = cliSettled.models
        const hasPlanDefault = Boolean(
          plan.defaultModel && models.some((m) => m.id === plan.defaultModel),
        )
        return models.map((m) => {
          const contextWindow = m.contextWindow ?? contextWindowFor(spec, m.id)
          const isDefault = hasPlanDefault ? m.id === plan.defaultModel : Boolean(m.isDefault)
          return {
            id: m.id,
            name: m.name,
            ...(contextWindow ? { contextWindow } : {}),
            ...(isDefault ? { isDefault: true } : {}),
            ...resolveCodexModelEfforts(spec, m, isDefault ? plan.defaultReasoningEffort : undefined),
          }
        })
      } finally {
        isolated?.cleanup()
      }
    },
    // Other app-server implementations cannot attest to the same isolation contract.
    generateApps: spec.id !== 'codex' ? undefined : async (input, profile) => {
      if (profile?.args?.length || profile?.argsMode === 'replace') throw appsUnsupported()
      const plan = resolveRuntimeLaunchPlan(spec, profile)
      const requiredEnv = [...Object.keys(spec.env), ...Object.keys(profile?.env ?? {})]
      return generateCodexApps({ ...plan, requiredEnv }, { ...input, model: input.model || plan.defaultModel || spec.defaultModel })
    },
    createDriver: ({ ctx, agent, profile }) => new CodexDriverAdapter(ctx, agent, spec, profile),
    readExternalUsageLedger: (externalId, opts) =>
      readCodexUsageLedger(externalId, {
        ...(opts?.sinceMs !== undefined ? { sinceMs: opts.sinceMs } : {}),
        ...(opts?.untilMs !== undefined ? { untilMs: opts.untilMs } : {}),
      }),
    subscriptionQuotaVersion: profile => quotaLaunchVersion(spec, profile, env => {
      const { homeDir, mainConfigPath, standalonePath } = codexConfigPaths(spec, env, profile?.cliProfile)
      const files = [join(homeDir, 'auth.json'), mainConfigPath]
      if (standalonePath && !profile?.configFile) files.push(standalonePath)
      return files
    }),
    probeSubscriptionQuota: (profile, opts) =>
      probeCodexFamilySubscriptionQuota(spec, profile, opts, { standby }),
  }
}
