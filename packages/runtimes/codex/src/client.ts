import { basename } from 'node:path'
import { JsonRpcDispatcher, asRecord, asString } from '@workmate/runtime-shared-stdio'
import {
  addCodexTokenUsage,
  extractCodexCumulativeTokenUsage,
  extractCodexTokenUsage,
  isZeroCodexTokenUsage,
  normalizeCodexApprovalRequest,
  normalizeCodexNotification,
  normalizeCodexUserInputRequest,
  subtractCodexTokenUsage,
} from './event-normalizer.js'
import {
  extractCodexNotificationThreadId,
  mapApprovalResponse,
  parseModelList,
  sandboxPolicyForTurn,
  threadEffortOverride,
  type ThreadEffortOverride,
} from './protocol-helpers.js'
import { CodexStdioTransport, resolveSafeCwd } from './stdio-transport.js'
import { summarizeTurnError } from './turn-error.js'
import type {
  CodexAccountQuotaProbeOptions,
  CodexAccountQuotaProbeResult,
  CodexModelInfo,
  CodexRuntimeOptions,
  CodexStartOptions,
  CodexSteerInput,
  CodexSteerResult,
  CodexTokenUsage,
  CodexTransportFactoryOptions,
  CodexTurnHandlers,
  CodexTurnInput,
  CodexTurnResult,
  JsonRpcMessage,
  JsonRpcTransport,
} from './types.js'

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000
const DEFAULT_QUOTA_PROBE_TIMEOUT_MS = 12_000
// A CLI can also report a terminal refusal in stderr while closing its pipes.
const TERMINAL_HANDSHAKE_ERROR =
  /\b(?:401|403|429|unauthorized|unauthenticated|forbidden|auth(?:entication|orization)?[ _-](?:failed|required|denied)|rate[ _-]limit\w*|too many requests|timed?[ _-]?out|aborted|cancell?ed|not logged in|not signed in|login required|token expired|invalid token)\b/i
/** Default inactivity timeout (ms) for an in-flight Codex turn with no open tool calls. */
export const DEFAULT_TURN_IDLE_TIMEOUT_MS = 30 * 60_000
/** Default inactivity timeout (ms) while one or more tool calls or child turns remain open. */
export const DEFAULT_ACTIVE_TOOL_IDLE_TIMEOUT_MS = 2 * 60 * 60_000
const DEFAULT_APP_SERVER_ARGS: readonly string[] = ['app-server', '--stdio']
const MAX_MODEL_LIST_PAGES = 20
const MAX_TRACKED_CHILD_THREADS = 256
const CODEX_RESOURCE_NOT_FOUND_CODE = -32002
const JSON_RPC_METHOD_NOT_FOUND_CODE = -32601
const THREAD_NOT_FOUND_RE =
  /no rollout found|thread\s+\S*\s*not found|session\s+\S*\s*not found|unknown thread/i
const METHOD_NOT_FOUND_RE = /method not found|unknown method|unrecognized method/i

function buildCodexInputBlocks(input: CodexSteerInput): Record<string, unknown>[] {
  const inputBlocks: Record<string, unknown>[] = []
  if (input.text.length > 0) {
    inputBlocks.push({ type: 'text', text: input.text, text_elements: [] })
  }
  for (const image of input.images ?? []) {
    if (image.path) inputBlocks.push({ type: 'localImage', path: image.path })
    else if (image.url) inputBlocks.push({ type: 'image', url: image.url })
  }
  if (inputBlocks.length === 0) {
    inputBlocks.push({ type: 'text', text: '', text_elements: [] })
  }
  return inputBlocks
}

function isSteerMethodUnsupportedError(err: unknown): boolean {
  if (err instanceof CodexRpcError && err.code === JSON_RPC_METHOD_NOT_FOUND_CODE) {
    return true
  }
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  return METHOD_NOT_FOUND_RE.test(message)
}

/** Error returned by a Codex/TRAE app-server JSON-RPC response, preserving its error code and data. */
export class CodexRpcError extends Error {
  readonly method: string
  readonly code?: number
  readonly data?: unknown

  constructor(method: string, error: { readonly code?: number; readonly message?: string; readonly data?: unknown }) {
    super(error.message || JSON.stringify(error))
    this.name = 'CodexRpcError'
    this.method = method
    this.code = error.code
    this.data = error.data
  }
}

/** Error raised when a Codex/TRAE app-server quota RPC fails after subscription identity was confirmed. */
export class CodexQuotaProbeError extends Error {
  readonly stage = 'quota' as const
  readonly mode: 'chatgpt' | 'trae'
  readonly accountRead: unknown
  readonly method: string
  override readonly cause?: unknown

  constructor(
    message: string,
    options: {
      readonly mode: 'chatgpt' | 'trae'
      readonly accountRead: unknown
      readonly method: string
      readonly cause?: unknown
    },
  ) {
    super(message)
    this.name = 'CodexQuotaProbeError'
    this.mode = options.mode
    this.accountRead = options.accountRead
    this.method = options.method
    this.cause = options.cause
  }
}

/** True when `thread/resume` failed because the stored thread/rollout no longer exists. */
export function isThreadNotFoundError(err: unknown): boolean {
  if (err instanceof CodexRpcError && err.code === CODEX_RESOURCE_NOT_FOUND_CODE) {
    return true
  }
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  return THREAD_NOT_FOUND_RE.test(message)
}

interface ActiveTurnState {
  nativeTurnId?: string
  readonly nativeTurnIdReady: Promise<string | undefined>
  readonly resolveNativeTurnId: (id: string | undefined) => void
  cancelRequested?: boolean
  text: string
  currentItemStreamed: boolean
  usage?: CodexTokenUsage
  readonly activeToolCallIds: Set<string>
  pausedApprovalCount: number
  lastActivityLabel?: string
  readonly touchActivity: (label?: string) => void
  readonly pauseIdleTimer: () => void
  readonly resumeIdleTimer: () => void
  readonly handlers: CodexTurnHandlers
  readonly abortController: AbortController
  readonly settle: (result: CodexTurnResult) => void
  readonly fail: (error: Error) => void
}

export class CodexRuntimeClient {
  private readonly cwd: string
  private readonly cliBin: string
  private readonly label: string
  private readonly args: readonly string[]
  private readonly env: NodeJS.ProcessEnv
  private readonly requestTimeoutMs: number
  private readonly turnIdleTimeoutMs: number
  private readonly activeToolIdleTimeoutMs: number
  private readonly clientName: string
  private readonly clientVersion: string
  private readonly logger: (message: string) => void
  private readonly warn: (message: string) => void
  private readonly transportFactory: (options: CodexTransportFactoryOptions) => JsonRpcTransport
  private readonly dispatcher: JsonRpcDispatcher

  private initialized = false
  private closed = false
  private currentThreadId?: string
  private multiAgentV2Enabled = false
  private readonly knownChildThreadIds = new Set<string>()
  private readonly lastObservedTotalUsageByThread = new Map<string, CodexTokenUsage>()
  private readonly activeChildTurns = new Map<string, string>()
  private pendingTurnSelection?: { readonly model?: string; readonly reasoningEffort?: string }
  private threadEffort?: ThreadEffortOverride
  private activeTurn?: ActiveTurnState

  constructor(options: CodexRuntimeOptions) {
    this.cwd = resolveSafeCwd(options.cwd)
    this.cliBin = options.cliBin ?? 'codex'
    this.label = basename(this.cliBin) || 'codex'
    this.args = options.args ?? DEFAULT_APP_SERVER_ARGS
    this.env = options.env ?? process.env
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.turnIdleTimeoutMs = options.turnIdleTimeoutMs ?? DEFAULT_TURN_IDLE_TIMEOUT_MS
    this.activeToolIdleTimeoutMs =
      options.activeToolIdleTimeoutMs ?? DEFAULT_ACTIVE_TOOL_IDLE_TIMEOUT_MS
    this.clientName = options.clientName ?? 'workmate'
    this.clientVersion = options.clientVersion ?? '0.1.0'
    this.logger = options.logger ?? (() => {})
    this.warn = options.logger ?? ((message) => process.emitWarning(message))
    this.transportFactory = options.transportFactory ?? ((opts) => new CodexStdioTransport(opts))
    this.dispatcher = new JsonRpcDispatcher({
      label: this.label,
      defaultTimeoutMs: this.requestTimeoutMs,
      createRpcError: (method, error) => new CodexRpcError(method, error),
    })
  }

  get threadId(): string | undefined {
    return this.currentThreadId
  }

  get isConnected(): boolean {
    return Boolean(this.dispatcher.activeTransport && this.initialized && !this.closed)
  }

  get isMultiAgentV2Enabled(): boolean {
    return this.multiAgentV2Enabled
  }

  async initialize(): Promise<void> {
    return this.connect()
  }

  private async connect(takePrepared?: CodexAccountQuotaProbeOptions['takePreparedTransport']): Promise<void> {
    if (this.initialized && this.dispatcher.activeTransport && !this.closed) return
    this.closed = false
    const options = {
      cliBin: this.cliBin,
      args: this.args,
      cwd: this.cwd,
      env: this.env,
    }
    const prepared = takePrepared?.(options)
    const transport = prepared ?? this.transportFactory(options)
    this.dispatcher.attach(transport)
    transport.onMessage((msg) => this.handleMessage(msg))
    let disconnected: Error | undefined
    transport.onClose((err) => {
      disconnected = err ?? new Error('codex app-server transport closed')
      this.handleTransportClosed(transport, disconnected)
    })

    try {
      await this.request('initialize', {
        clientInfo: { name: this.clientName, version: this.clientVersion },
        capabilities: { experimentalApi: true },
      })
      if (disconnected) throw disconnected
      this.dispatcher.notify('initialized', {}, false)
      if (disconnected) throw disconnected
      this.initialized = true
    } catch (err) {
      if (this.dispatcher.detach(transport)) this.initialized = false
      const interrupted = prepared && err instanceof Error && disconnected === err && !this.closed
      if (interrupted) this.warn('Prepared quota process disconnected during initialization')
      // Cancellation and the overall quota timeout already own the close operation.
      if (!this.closed) {
        try {
          await transport.close()
        } catch {
          this.warn('Failed to close the app server after initialization failed')
        }
      }
      if (
        interrupted && !this.closed && !(err instanceof CodexRpcError) &&
        err.name !== 'AbortError' && err.name !== 'TimeoutError' && !TERMINAL_HANDSHAKE_ERROR.test(err.message)
      ) {
        // Reuse the original deadline. Never retry account or quota requests.
        return this.connect()
      }
      throw err
    }
  }

  async startOrResume(options: CodexStartOptions = {}): Promise<string> {
    await this.initialize()
    const approvalPolicy = options.approvalPolicy ?? 'never'
    const sandbox = options.sandbox ?? 'workspace-write'
    this.pendingTurnSelection = undefined

    if (options.threadId) {
      const params: Record<string, unknown> = {
        threadId: options.threadId,
        cwd: this.cwd,
        approvalPolicy,
        sandbox,
        excludeTurns: true,
      }
      // Preserve persisted {model, provider, reasoning_effort} triple unless explicitly overridden.
      const config: Record<string, unknown> = {}
      if (options.forceModelOverride) {
        if (options.model) config.model = options.model
        if (options.reasoningEffort) config.model_reasoning_effort = options.reasoningEffort
      }
      if (typeof options.enableMultiAgentV2 === 'boolean') {
        config.features = { multi_agent_v2: options.enableMultiAgentV2 }
      }
      if (Object.keys(config).length > 0) params.config = config
      try {
        const res = (await this.request('thread/resume', params)) as {
          thread?: { id?: string; model?: string }
          model?: string
          reasoningEffort?: string
        }
        const nextThreadId = res?.thread?.id || options.threadId
        if (nextThreadId !== this.currentThreadId) {
          this.resetThreadState()
        }
        this.currentThreadId = nextThreadId
        this.threadEffort = threadEffortOverride(res)
        if (typeof options.enableMultiAgentV2 === 'boolean') {
          this.multiAgentV2Enabled = options.enableMultiAgentV2
        }
        if (!options.forceModelOverride) {
          const resumedModel =
            typeof res?.model === 'string' && res.model
              ? res.model
              : typeof res?.thread?.model === 'string' && res.thread.model
                ? res.thread.model
                : undefined
          const resumedEffort =
            typeof res?.reasoningEffort === 'string' && res.reasoningEffort
              ? res.reasoningEffort
              : undefined
          const modelNeedsApply = Boolean(options.model && (!resumedModel || options.model !== resumedModel))
          const effortNeedsApply = Boolean(
            options.reasoningEffort && (!resumedEffort || options.reasoningEffort !== resumedEffort),
          )
          if (modelNeedsApply || effortNeedsApply) {
            this.pendingTurnSelection = {
              ...(options.model ? { model: options.model } : {}),
              ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
            }
          }
        }
        return this.currentThreadId
      } catch (err) {
        if (!isThreadNotFoundError(err)) throw err
        this.logger(
          `${this.label} thread ${options.threadId} not found; starting a new thread`,
        )
      }
    }

    const config: Record<string, unknown> = {}
    if (options.model) config.model = options.model
    if (options.reasoningEffort) config.model_reasoning_effort = options.reasoningEffort
    if (typeof options.enableMultiAgentV2 === 'boolean') {
      config.features = { multi_agent_v2: options.enableMultiAgentV2 }
    }

    const res = (await this.request('thread/start', {
      cwd: this.cwd,
      approvalPolicy,
      sandbox,
      serviceName: options.serviceName ?? this.clientName,
      ephemeral: false,
      persistExtendedHistory: true,
      ...(options.model ? { model: options.model } : {}),
      ...(Object.keys(config).length > 0 ? { config } : {}),
    })) as { thread?: { id?: string } }

    const threadId = res?.thread?.id
    if (!threadId) throw new Error(`${this.label} thread/start returned no thread.id`)
    this.resetThreadState()
    this.currentThreadId = threadId
    this.threadEffort = threadEffortOverride(res, options.reasoningEffort)
    if (typeof options.enableMultiAgentV2 === 'boolean') {
      this.multiAgentV2Enabled = options.enableMultiAgentV2
    }
    return threadId
  }

  async listModels(): Promise<readonly CodexModelInfo[]> {
    await this.initialize()
    const collected: CodexModelInfo[] = []
    const seenCursors = new Set<string>()
    let cursor: string | undefined
    for (let page = 0; page < MAX_MODEL_LIST_PAGES; page += 1) {
      const res = await this.request('model/list', cursor ? { cursor } : {})
      const parsed = parseModelList(res)
      collected.push(...parsed.models)
      if (!parsed.nextCursor || seenCursors.has(parsed.nextCursor)) break
      seenCursors.add(parsed.nextCursor)
      cursor = parsed.nextCursor
    }
    return collected
  }

  async runTurn(
    input: CodexTurnInput,
    handlers: CodexTurnHandlers = {},
    signal?: AbortSignal,
  ): Promise<CodexTurnResult> {
    const threadId = this.currentThreadId
    if (!threadId) {
      throw new Error('CodexRuntimeClient.runTurn called before startOrResume()')
    }
    if (this.activeTurn) {
      throw new Error('CodexRuntimeClient already has an active turn in flight')
    }
    if (signal?.aborted) {
      return { text: '', status: 'interrupted' }
    }

    const turnAbort = new AbortController()
    let resolveNativeTurnId!: (id: string | undefined) => void
    const nativeTurnIdReady = new Promise<string | undefined>((resolve) => {
      resolveNativeTurnId = resolve
    })
    return await new Promise<CodexTurnResult>((resolve, reject) => {
      let settled = false
      let idleTimer: ReturnType<typeof setTimeout> | undefined
      const clearIdleTimer = () => {
        if (idleTimer !== undefined) {
          clearTimeout(idleTimer)
          idleTimer = undefined
        }
      }
      const cleanup = () => {
        clearIdleTimer()
        signal?.removeEventListener('abort', onExternalAbort)
        resolveNativeTurnId(undefined)
        if (this.activeTurn?.abortController === turnAbort) {
          this.activeTurn = undefined
        }
        this.activeChildTurns.clear()
        turnAbort.abort()
      }
      const settle = (result: CodexTurnResult) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(result)
      }
      const fail = (error: Error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }

      const computeEffectiveIdleTimeoutMs = (): number => {
        const baseIdleMs = input.idleTimeoutMs ?? this.turnIdleTimeoutMs
        if (!Number.isFinite(baseIdleMs) || baseIdleMs <= 0) return 0
        if (state.activeToolCallIds.size > 0 || this.activeChildTurns.size > 0) {
          const activeToolIdleMs =
            Number.isFinite(this.activeToolIdleTimeoutMs) && this.activeToolIdleTimeoutMs > 0
              ? this.activeToolIdleTimeoutMs
              : 0
          return Math.max(baseIdleMs, activeToolIdleMs)
        }
        return baseIdleMs
      }

      const armIdleTimer = () => {
        clearIdleTimer()
        if (settled || state.cancelRequested || state.pausedApprovalCount > 0) return
        const timeoutMs = computeEffectiveIdleTimeoutMs()
        if (timeoutMs <= 0) return
        idleTimer = setTimeout(() => {
          if (settled) return
          state.cancelRequested = true
          turnAbort.abort()
          void this.interruptActiveTurn()
          const seconds = Math.max(1, Math.round(timeoutMs / 1000))
          const lastEvent = state.lastActivityLabel ?? 'turn/start'
          fail(
            new Error(
              `${this.label} turn stalled/timed out after ${seconds}s without stream activity (lastEvent=${lastEvent}, openTools=${state.activeToolCallIds.size})`,
            ),
          )
        }, timeoutMs)
        idleTimer.unref?.()
      }

      const onExternalAbort = () => {
        clearIdleTimer()
        state.cancelRequested = true
        turnAbort.abort(signal?.reason)
        void this.interruptActiveTurn()
      }
      signal?.addEventListener('abort', onExternalAbort, { once: true })

      const state: ActiveTurnState = {
        nativeTurnIdReady,
        resolveNativeTurnId,
        text: '',
        currentItemStreamed: false,
        activeToolCallIds: new Set<string>(),
        pausedApprovalCount: 0,
        touchActivity: (label?: string) => {
          if (label) state.lastActivityLabel = label
          armIdleTimer()
        },
        pauseIdleTimer: () => {
          state.pausedApprovalCount += 1
          clearIdleTimer()
        },
        resumeIdleTimer: () => {
          state.pausedApprovalCount = Math.max(0, state.pausedApprovalCount - 1)
          if (state.pausedApprovalCount === 0) {
            armIdleTimer()
          }
        },
        handlers,
        abortController: turnAbort,
        settle,
        fail,
      }
      this.activeTurn = state
      armIdleTimer()

      this.sendTurnStart(threadId, input, state).catch((err: unknown) => {
        if (state.cancelRequested && err === turnAbort.signal.reason) {
          settle({ text: '', status: 'interrupted' })
          return
        }
        fail(err instanceof Error ? err : new Error(String(err)))
      })
    })
  }

  /** Rejoin the loaded thread without mutating its config or fetching turn history. */
  private async readCollaborationMode(threadId: string, signal: AbortSignal): Promise<void> {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(this.requestTimeoutMs)])
    let cancel: (() => void) | undefined
    const snapshot = await this.dispatcher
      .sendManagedRequest('thread/resume', { threadId, excludeTurns: true }, (ctx) => {
        cancel = () => ctx.fail(deadline.reason)
        deadline.addEventListener('abort', cancel, { once: true })
      })
      .finally(() => {
        if (cancel) deadline.removeEventListener('abort', cancel)
      })
    signal.throwIfAborted()
    const resumed = asRecord(snapshot)
    if (this.currentThreadId !== threadId || asRecord(resumed?.thread)?.id !== threadId) {
      throw new Error('Codex returned a different thread while reading collaboration mode')
    }
    // An intervening settings notification takes precedence over the snapshot.
    if (this.threadEffort !== 'read-mode') return
    const current = threadEffortOverride(snapshot)
    if (current === 'read-mode' || (!current && resumed?.reasoningEffort !== null)) {
      throw new Error('Codex did not report the collaboration mode needed to clear reasoning effort')
    }
    this.threadEffort = current
  }

  private async sendTurnStart(
    threadId: string,
    input: CodexTurnInput,
    state: ActiveTurnState,
  ): Promise<void> {
    const { signal } = state.abortController
    const pending = this.pendingTurnSelection
    const model = input.model ?? pending?.model
    const effort = input.reasoningEffortDisabled
      ? undefined
      : input.reasoningEffort ?? pending?.reasoningEffort
    if (input.reasoningEffortDisabled && this.threadEffort === 'read-mode') {
      await this.readCollaborationMode(threadId, signal)
      signal.throwIfAborted()
    }

    // Top-level effort: null inherits the old setting. Only the full mode can clear it.
    const previous = input.reasoningEffortDisabled ? this.threadEffort : undefined
    const collaborationMode = previous && previous !== 'read-mode'
      ? {
          ...previous,
          settings: {
            ...previous.settings,
            model: model ?? previous.settings.model,
            reasoning_effort: null,
          },
        }
      : undefined
    const sandboxPolicy = sandboxPolicyForTurn(input.sandbox)
    if (effort) this.threadEffort = 'read-mode'
    if (!collaborationMode) this.pendingTurnSelection = undefined
    const response = await this.request('turn/start', {
      threadId,
      input: buildCodexInputBlocks(input),
      cwd: this.cwd,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(collaborationMode ? { collaborationMode } : {}),
      ...(input.approvalPolicy ? { approvalPolicy: input.approvalPolicy } : {}),
      ...(sandboxPolicy ? { sandboxPolicy } : {}),
    })
    if (collaborationMode && this.pendingTurnSelection === pending) this.pendingTurnSelection = undefined
    if (collaborationMode && this.threadEffort === previous) this.threadEffort = undefined
    if (this.activeTurn !== state) return
    this.recordNativeTurnId(state, response)
    state.touchActivity('turn/start')
  }

  private recordNativeTurnId(turn: ActiveTurnState, payload: unknown): void {
    const id = asString(asRecord(asRecord(payload)?.turn)?.id)
    if (!id) return
    const wasUnset = !turn.nativeTurnId
    turn.nativeTurnId = id
    turn.resolveNativeTurnId(id)
    if (wasUnset && turn.cancelRequested) void this.interruptActiveTurn()
  }

  /**
   * Injects supplemental user input into the currently active turn via `turn/steer`
   * without interrupting the in-flight turn. Returns `not-running` if no active turn
   * is eligible (e.g. turn already completed) or `unsupported` if the server lacks `turn/steer`.
   */
  async steerTurn(input: CodexSteerInput, signal?: AbortSignal): Promise<CodexSteerResult> {
    const turn = this.activeTurn
    const threadId = this.currentThreadId
    if (!threadId || !turn || this.closed || turn.cancelRequested || signal?.aborted) {
      return { status: 'not-running' }
    }

    let expectedTurnId = turn.nativeTurnId
    if (!expectedTurnId) {
      expectedTurnId = await this.waitForNativeTurnId(turn, signal)
    }
    if (
      !expectedTurnId ||
      this.closed ||
      signal?.aborted ||
      this.activeTurn !== turn ||
      turn.cancelRequested
    ) {
      return { status: 'not-running' }
    }

    try {
      const res = (await this.request('turn/steer', {
        threadId,
        expectedTurnId,
        input: buildCodexInputBlocks(input),
      })) as { turnId?: unknown } | undefined
      const returnedTurnId = typeof res?.turnId === 'string' && res.turnId ? res.turnId : expectedTurnId
      turn.touchActivity('turn/steer')
      return { status: 'steered', turnId: returnedTurnId }
    } catch (err) {
      if (isSteerMethodUnsupportedError(err)) {
        return { status: 'unsupported' }
      }
      this.logger(
        `${this.label} turn/steer fallback to queue: ${err instanceof Error ? err.message : String(err)}`,
      )
      return { status: 'not-running' }
    }
  }

  private async waitForNativeTurnId(
    turn: ActiveTurnState,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    if (turn.nativeTurnId) return turn.nativeTurnId
    if (!signal) return await turn.nativeTurnIdReady
    if (signal.aborted) return undefined
    let onAbort: (() => void) | undefined
    const aborted = new Promise<undefined>((resolve) => {
      onAbort = () => resolve(undefined)
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      return await Promise.race([turn.nativeTurnIdReady, aborted])
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort)
    }
  }

  async interruptActiveTurn(): Promise<void> {
    if (this.closed) return
    const targets: Array<{ readonly threadId: string; readonly turnId: string }> = []
    if (this.currentThreadId && this.activeTurn?.nativeTurnId) {
      targets.push({ threadId: this.currentThreadId, turnId: this.activeTurn.nativeTurnId })
    }
    for (const [childThreadId, childTurnId] of this.activeChildTurns.entries()) {
      targets.push({ threadId: childThreadId, turnId: childTurnId })
    }
    if (targets.length === 0) return
    await Promise.allSettled(
      targets.map((target) => this.interruptSingleTurn(target.threadId, target.turnId)),
    )
  }

  private async interruptSingleTurn(threadId: string, turnId: string): Promise<void> {
    try {
      await this.request('turn/interrupt', { threadId, turnId })
    } catch (err) {
      this.logger(
        `${this.label} turn/interrupt(${threadId}) failed: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const transport = this.dispatcher.detach()
    this.initialized = false
    this.resetThreadState()
    this.pendingTurnSelection = undefined
    this.failInflight(new Error(`${this.label} runtime closed`))
    if (transport) {
      await transport.close()
    }
  }

  static async probeModels(options: CodexRuntimeOptions): Promise<readonly CodexModelInfo[]> {
    const client = new CodexRuntimeClient(options)
    try {
      return await client.listModels()
    } finally {
      await client.close()
    }
  }

  /**
   * Lightweight, ephemeral subscription-quota probe for Codex & TRAE app-servers.
   * Performs `initialize` -> `account/read` and only queries quota endpoints when the
   * server confirms a subscription account (`chatgpt` with `requiresOpenaiAuth: true`,
   * or `trae`). Returns `undefined` immediately for API-key or unauthenticated modes.
   */
  static async probeAccountQuota(
    options: CodexAccountQuotaProbeOptions,
  ): Promise<CodexAccountQuotaProbeResult | undefined> {
    const { signal, onResult, takePreparedTransport, ...runtimeOptions } = options
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error('Account quota probe aborted')
    }
    const timeoutMs = runtimeOptions.requestTimeoutMs ?? DEFAULT_QUOTA_PROBE_TIMEOUT_MS
    const client = new CodexRuntimeClient({
      ...runtimeOptions,
      requestTimeoutMs: timeoutMs,
    })
    let timedOut = false
    let confirmed:
      | { readonly mode: 'chatgpt' | 'trae'; readonly accountRead: unknown; readonly method: string }
      | undefined
    const close = async () => {
      try {
        await client.close()
      } catch {
        // Cleanup must not replace the verified reading, RPC error or cancellation.
        client.warn('Failed to close the subscription quota process')
      }
    }
    const onAbort = () => { void close() }
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => {
      timedOut = true
      onAbort()
    }, timeoutMs)
    timer.unref?.()
    try {
      await client.connect(takePreparedTransport)
      const result = await client.readAccountQuota((info) => {
        confirmed = info
      })
      if (result && !signal?.aborted) onResult?.(result)
      return result
    } catch (err) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new Error('Account quota probe aborted')
      }
      if (confirmed) {
        const message = timedOut
          ? `${client.label} account quota probe timed out after ${timeoutMs}ms`
          : err instanceof Error
            ? err.message
            : String(err)
        throw new CodexQuotaProbeError(message, {
          mode: confirmed.mode,
          accountRead: confirmed.accountRead,
          method: confirmed.method,
          cause: err,
        })
      }
      if (timedOut) {
        throw new Error(`${client.label} account quota probe timed out after ${timeoutMs}ms`)
      }
      throw err
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      await close()
    }
  }

  private async readAccountQuota(
    onConfirmed?: (info: {
      readonly mode: 'chatgpt' | 'trae'
      readonly accountRead: unknown
      readonly method: string
    }) => void,
  ): Promise<CodexAccountQuotaProbeResult | undefined> {
    const accountRead = await this.request('account/read', {})
    const root =
      accountRead && typeof accountRead === 'object' && !Array.isArray(accountRead)
        ? (accountRead as Record<string, unknown>)
        : undefined
    const account =
      root?.account && typeof root.account === 'object' && !Array.isArray(root.account)
        ? (root.account as Record<string, unknown>)
        : undefined
    const accountType = typeof account?.type === 'string' ? account.type.trim().toLowerCase() : ''

    if (accountType === 'chatgpt' && root?.requiresOpenaiAuth === true) {
      onConfirmed?.({ mode: 'chatgpt', accountRead, method: 'account/rateLimits/read' })
      const rateLimits = await this.readSubscriptionLimits()
      return { mode: 'chatgpt', accountRead, rateLimits }
    }
    if (accountType === 'trae') {
      onConfirmed?.({ mode: 'trae', accountRead, method: 'model/internalUsage/read' })
      const internalUsage = await this.request('model/internalUsage/read', {})
      return { mode: 'trae', accountRead, internalUsage }
    }
    return undefined
  }

  private async readSubscriptionLimits(): Promise<unknown> {
    const method = 'account/rateLimits/read'
    try {
      return await this.request(method, { excludeResetCreditDetails: true })
    } catch (error) {
      // Only retry clients explicitly rejecting the new field, never auth or upstream errors.
      if (!(error instanceof CodexRpcError) || error.code !== -32602) throw error
      const message = error.message.replace(/['"`]/g, '')
      const rejected =
        /\b(?:unknown|unexpected|unrecognized|unsupported)\s+(?:(?:field|param(?:eter)?|argument|option|property):?\s+)?excludeResetCreditDetails\b/i.test(message) ||
        /\bexcludeResetCreditDetails\b\s+(?:is\s+)?(?:unsupported|not supported|not allowed)\b/i.test(message)
      if (!rejected) throw error
      return await this.request(method, {})
    }
  }

  private request(method: string, params: unknown): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new Error(`cannot send ${this.label} RPC "${method}": transport closed`))
    }
    return this.dispatcher.request(method, params)
  }

  private handleMessage(msg: JsonRpcMessage): void {
    if (this.dispatcher.handleResponse(msg)) return

    if (msg.id !== undefined && typeof msg.method === 'string') {
      void this.handleServerRequest(msg.id, msg.method, msg.params)
      return
    }

    if (typeof msg.method === 'string') {
      this.handleNotification(msg.method, msg.params)
    }
  }

  private async handleServerRequest(
    id: number | string,
    method: string,
    params: unknown,
  ): Promise<void> {
    const incomingThreadId = extractCodexNotificationThreadId(params)
    const isAllowedThread =
      !incomingThreadId ||
      !this.currentThreadId ||
      incomingThreadId === this.currentThreadId ||
      this.knownChildThreadIds.has(incomingThreadId)
    if (!isAllowedThread) {
      this.logger(
        `${this.label} declining server request "${method}" for foreign thread ${incomingThreadId} (current=${this.currentThreadId})`,
      )
      if (method === 'item/tool/requestUserInput') {
        this.dispatcher.respond(id, { answers: {} })
      } else if (method === 'mcpServer/elicitation/request') {
        this.dispatcher.respond(id, { action: 'cancel', content: null, _meta: null })
      } else {
        this.dispatcher.respond(id, mapApprovalResponse(method, 'reject'))
      }
      return
    }

    const turn = this.activeTurn
    const signal = turn?.abortController.signal ?? new AbortController().signal

    if (method === 'item/tool/requestUserInput') {
      const handler = turn?.handlers.onUserInput
      if (!handler) {
        this.dispatcher.respond(id, { answers: {} })
        return
      }
      turn?.pauseIdleTimer()
      try {
        const answer = await handler(normalizeCodexUserInputRequest(params), signal)
        if (!signal.aborted && !this.closed) {
          this.dispatcher.respond(id, answer)
        }
      } catch (err) {
        this.logger(
          `codex requestUserInput failed; interrupting turn: ${err instanceof Error ? err.message : String(err)}`,
        )
        await this.interruptActiveTurn()
      } finally {
        turn?.resumeIdleTimer()
      }
      return
    }

    if (method === 'mcpServer/elicitation/request') {
      this.dispatcher.respond(id, { action: 'cancel', content: null, _meta: null })
      return
    }

    const approvalHandler = turn?.handlers.onApproval
    if (!approvalHandler) {
      this.dispatcher.respond(id, mapApprovalResponse(method, 'allow-session'))
      return
    }

    turn?.pauseIdleTimer()
    try {
      const decision = await approvalHandler(normalizeCodexApprovalRequest(method, params), signal)
      if (!signal.aborted && !this.closed) {
        this.dispatcher.respond(id, mapApprovalResponse(method, decision))
      }
    } catch {
      if (!this.closed) {
        this.dispatcher.respond(id, mapApprovalResponse(method, 'reject'))
      }
    } finally {
      turn?.resumeIdleTimer()
    }
  }

  private handleNotification(method: string, params: unknown): void {
    const incomingThreadId = extractCodexNotificationThreadId(params)
    if (method === 'thread/settings/updated') {
      const settings = asRecord(asRecord(params)?.threadSettings)
      if (settings && incomingThreadId && incomingThreadId === this.currentThreadId) {
        this.threadEffort = threadEffortOverride(settings)
      }
      return
    }
    const turn = this.activeTurn
    if (!turn) return

    const isChildThread = this.isKnownChildThread(incomingThreadId)
    if (
      incomingThreadId &&
      this.currentThreadId &&
      incomingThreadId !== this.currentThreadId &&
      !isChildThread
    ) {
      this.logger(
        `${this.label} ignoring notification "${method}" for foreign thread ${incomingThreadId} (current=${this.currentThreadId})`,
      )
      return
    }

    if (isChildThread) {
      this.handleChildThreadNotification(method, params, incomingThreadId, turn)
      return
    }

    turn.touchActivity(method)

    if (method === 'item/started' || method === 'item/completed') {
      this.trackChildThreadsFromItem((params as { item?: unknown } | undefined)?.item)
    }

    const usageKey = incomingThreadId ?? this.currentThreadId ?? '__main__'
    if (method === 'thread/tokenUsage/updated') {
      const delta = this.resolveIncrementalUsage(params, usageKey)
      if (delta) {
        turn.usage = addCodexTokenUsage(turn.usage, delta)
        try {
          turn.handlers.onEvent?.({ type: 'usage', usage: delta })
        } catch (err) {
          this.logger(`codex event handler threw: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
      return
    }

    const events = normalizeCodexNotification(method, params)
    for (const event of events) {
      if (event.type === 'message-start') {
        turn.text = ''
        turn.currentItemStreamed = false
      } else if (event.type === 'tool-start') {
        turn.text = ''
        turn.currentItemStreamed = false
        turn.activeToolCallIds.add(event.callId)
        turn.touchActivity(method)
      } else if (event.type === 'tool-complete') {
        turn.activeToolCallIds.delete(event.callId)
        turn.touchActivity(method)
      } else if (event.type === 'text-delta') {
        turn.text += event.text
        turn.currentItemStreamed = true
      } else if (event.type === 'usage') {
        turn.usage = addCodexTokenUsage(turn.usage, event.usage)
      }
      try {
        turn.handlers.onEvent?.(event)
      } catch (err) {
        this.logger(`codex event handler threw: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    if (method === 'item/completed') {
      const item = (params as { item?: Record<string, unknown> } | undefined)?.item
      if (
        item?.type === 'agentMessage' &&
        typeof item.text === 'string' &&
        !turn.currentItemStreamed &&
        item.text
      ) {
        turn.text = item.text
        turn.currentItemStreamed = true
        try {
          turn.handlers.onEvent?.({
            type: 'text-delta',
            text: item.text,
            phase: typeof item.phase === 'string' ? item.phase : undefined,
          })
        } catch {
          // Isolate callback errors.
        }
      }
      return
    }

    if (method === 'turn/started') {
      this.recordNativeTurnId(turn, params)
      return
    }

    if (method === 'turn/completed') {
      const payload = (params as { turn?: Record<string, unknown> } | undefined)?.turn ?? {}
      const rawStatus = String(payload.status ?? 'completed').toLowerCase()
      const finalDelta = this.resolveIncrementalUsage(params, usageKey)
      if (finalDelta) {
        turn.usage = addCodexTokenUsage(turn.usage, finalDelta)
        try {
          turn.handlers.onEvent?.({ type: 'usage', usage: finalDelta })
        } catch (err) {
          this.logger(`codex event handler threw: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
      const usage = turn.usage
      const interrupted = ['interrupted', 'aborted', 'cancelled', 'canceled'].includes(rawStatus)
      const failed = Boolean(payload.error) || ['failed', 'error'].includes(rawStatus)
      const errorMessage = failed
        ? summarizeTurnError(payload.error, interrupted ? '运行已中断' : undefined)
        : undefined
      turn.settle({
        text: turn.text,
        status: interrupted ? 'interrupted' : failed ? 'failed' : 'completed',
        ...(usage ? { usage } : {}),
        ...(errorMessage ? { errorMessage } : {}),
      })
      return
    }

    if (method === 'turn/aborted' || method === 'turn/cancelled' || method === 'turn/canceled') {
      turn.settle({
        text: turn.text,
        status: 'interrupted',
        ...(turn.usage ? { usage: turn.usage } : {}),
      })
      return
    }

    if (method === 'turn/failed' || method === 'turn/error') {
      const rawErr = (params as { error?: unknown } | undefined)?.error
      turn.settle({
        text: turn.text,
        status: 'failed',
        ...(turn.usage ? { usage: turn.usage } : {}),
        errorMessage: summarizeTurnError(rawErr),
      })
    }
  }

  private handleChildThreadNotification(
    method: string,
    params: unknown,
    childThreadId: string,
    turn: ActiveTurnState,
  ): void {
    if (method === 'item/started' || method === 'item/completed') {
      this.trackChildThreadsFromItem((params as { item?: unknown } | undefined)?.item)
      turn.touchActivity(`child:${method}`)
      return
    }

    if (method === 'thread/tokenUsage/updated') {
      const delta = this.resolveIncrementalUsage(params, childThreadId)
      if (delta) {
        turn.usage = addCodexTokenUsage(turn.usage, delta)
        try {
          turn.handlers.onEvent?.({ type: 'usage', usage: delta })
        } catch (err) {
          this.logger(`codex event handler threw: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
      turn.touchActivity(`child:${method}`)
      return
    }

    if (method === 'turn/started') {
      const childTurnId = (params as { turn?: { id?: string } } | undefined)?.turn?.id
      if (childTurnId) {
        this.recordActiveChildTurn(childThreadId, childTurnId)
        if (turn.cancelRequested) {
          void this.interruptSingleTurn(childThreadId, childTurnId)
        }
      }
      turn.touchActivity(`child:${method}`)
      return
    }

    if (method === 'turn/completed') {
      const finalDelta = this.resolveIncrementalUsage(params, childThreadId)
      if (finalDelta) {
        turn.usage = addCodexTokenUsage(turn.usage, finalDelta)
        try {
          turn.handlers.onEvent?.({ type: 'usage', usage: finalDelta })
        } catch (err) {
          this.logger(`codex event handler threw: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
      this.activeChildTurns.delete(childThreadId)
      turn.touchActivity(`child:${method}`)
      return
    }

    if (
      method === 'turn/aborted' ||
      method === 'turn/cancelled' ||
      method === 'turn/canceled' ||
      method === 'turn/failed' ||
      method === 'turn/error'
    ) {
      this.activeChildTurns.delete(childThreadId)
    }
    turn.touchActivity(`child:${method}`)
  }

  private isKnownChildThread(threadId: string | undefined): threadId is string {
    return Boolean(
      threadId && threadId !== this.currentThreadId && this.knownChildThreadIds.has(threadId),
    )
  }

  private registerChildThreadId(rawId: unknown): void {
    const clean = asString(rawId)?.trim()
    if (!clean || clean === this.currentThreadId) return
    if (this.knownChildThreadIds.has(clean)) {
      this.knownChildThreadIds.delete(clean)
      this.knownChildThreadIds.add(clean)
      return
    }
    if (this.knownChildThreadIds.size >= MAX_TRACKED_CHILD_THREADS) {
      const oldest = this.knownChildThreadIds.values().next().value
      if (oldest) {
        this.knownChildThreadIds.delete(oldest)
        this.lastObservedTotalUsageByThread.delete(oldest)
        this.activeChildTurns.delete(oldest)
      }
    }
    this.knownChildThreadIds.add(clean)
  }

  private recordActiveChildTurn(childThreadId: string, childTurnId: string): void {
    if (this.activeChildTurns.has(childThreadId)) {
      this.activeChildTurns.delete(childThreadId)
    } else if (this.activeChildTurns.size >= MAX_TRACKED_CHILD_THREADS) {
      const oldest = this.activeChildTurns.keys().next().value
      if (oldest) this.activeChildTurns.delete(oldest)
    }
    this.activeChildTurns.set(childThreadId, childTurnId)
  }

  private trackChildThreadsFromItem(rawItem: unknown): void {
    const item = asRecord(rawItem)
    if (!item) return
    if (item.type === 'collabAgentToolCall') {
      if (Array.isArray(item.receiverThreadIds)) {
        for (const id of item.receiverThreadIds) {
          this.registerChildThreadId(id)
        }
      }
      this.registerChildThreadId(item.receiverThreadId)
      this.registerChildThreadId(item.agentThreadId)
      const states = asRecord(item.agentsStates)
      if (states) {
        for (const [key, val] of Object.entries(states)) {
          this.registerChildThreadId(key)
          const stateRec = asRecord(val)
          if (stateRec) {
            this.registerChildThreadId(stateRec.threadId)
            this.registerChildThreadId(stateRec.agentThreadId)
          }
        }
      }
      return
    }
    if (item.type === 'subAgentActivity') {
      this.registerChildThreadId(item.agentThreadId)
      this.registerChildThreadId(item.childThreadId)
      this.registerChildThreadId(item.subAgentThreadId)
    }
  }

  private resetThreadState(): void {
    this.multiAgentV2Enabled = false
    this.threadEffort = undefined
    this.knownChildThreadIds.clear()
    this.lastObservedTotalUsageByThread.clear()
    this.activeChildTurns.clear()
  }

  private resolveIncrementalUsage(params: unknown, threadKey: string): CodexTokenUsage | undefined {
    const cumulative = extractCodexCumulativeTokenUsage(params)
    const last = extractCodexTokenUsage(params)
    if (cumulative) {
      const prev = this.lastObservedTotalUsageByThread.get(threadKey)
      this.lastObservedTotalUsageByThread.set(threadKey, cumulative)
      if (prev) {
        const delta = subtractCodexTokenUsage(cumulative, prev)
        if (delta) {
          return isZeroCodexTokenUsage(delta) ? undefined : delta
        }
      }
    }
    return last && !isZeroCodexTokenUsage(last) ? last : undefined
  }

  private handleTransportClosed(closedTransport: JsonRpcTransport, error?: Error): void {
    if (!this.dispatcher.detach(closedTransport)) return
    this.initialized = false
    this.resetThreadState()
    this.pendingTurnSelection = undefined
    this.failInflight(error ?? new Error('codex app-server transport closed'))
  }

  private failInflight(error: Error): void {
    this.dispatcher.failAll(error)
    if (this.activeTurn) {
      const turn = this.activeTurn
      this.activeTurn = undefined
      turn.fail(error)
    }
  }
}
