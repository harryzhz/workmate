import {
  JsonRpcDispatcher,
  asRecord,
  asString,
  isStdioProcessExitError,
  type StdioExitDiagnosticContext,
} from '@workmate/runtime-shared-stdio'
import { mergeConfigOptionsSnapshot, normalizeModelAndThought } from './catalog-state.js'
import {
  ACP_UNSUPPORTED_PROTOCOL_VERSION,
  AcpAuthError,
  AcpRpcError,
  isAuthRequired,
  isMethodNotFound,
  isResourceNotFound,
  isResumeLoadFallbackHint,
  isUnsupportedProtocolVersion,
} from './errors.js'
import {
  parseAcpAuthStatus,
  parseAcpAvailableCommands,
  parseAcpCatalog,
  parseAcpInitializeResult,
  parseAcpQuotaSnapshot,
} from './event-normalizer.js'
import { AcpStdioTransport } from './stdio-transport.js'
import {
  AcpTurnRunner,
  DEFAULT_ACTIVE_TOOL_IDLE_TIMEOUT_MS,
  MAX_TOOL_DECLARED_WAIT_TIMEOUT_MS,
  type ActiveTurnContext,
} from './turn-runner.js'
import type {
  AcpAgentCapabilities,
  AcpAuthStatusSnapshot,
  AcpAvailableCommand,
  AcpCatalogSnapshot,
  AcpInitializeResult,
  AcpJsonRpcMessage,
  AcpJsonRpcTransport,
  AcpPromptBlock,
  AcpQuotaSnapshot,
  AcpRuntimeOptions,
  AcpSessionHandle,
  AcpStartOptions,
  AcpSteerResult,
  AcpSteeringMode,
  AcpSystemPromptInput,
  AcpTransportFactoryOptions,
  AcpTurnHandlers,
  AcpTurnResult,
  AcpTurnRunOptions,
  AcpUnexpectedExitEvent,
} from './types.js'

const DEFAULT_REQUEST_TIMEOUT_MS = 120_000
/** `initialize` also covers process cold start (e.g. `npx` fetching the agent package). */
const STARTUP_TIMEOUT_MS = 5 * 60_000
const CLOSE_SESSION_TIMEOUT_MS = 3_000
/**
 * Cap for implicit fallback `authenticate` calls on interactive OAuth methods
 * (e.g. `oauth-personal`). Silent local credential loads finish within seconds;
 * hanging beyond this indicates a browser OAuth prompt that cannot finish headlessly.
 */
const AUTO_OAUTH_FALLBACK_TIMEOUT_MS = 15_000
const INTERACTIVE_OAUTH_METHOD_RE = /^oauth(?:[-_]|$)/i
/**
 * Default inactivity timeout for an in-flight `session/prompt` turn.
 * Unlike a fixed wall-clock deadline, this timer resets on every `session/update`
 * and pauses while waiting for an interactive permission response so active long
 * runs are never terminated mid-progress.
 */
export const DEFAULT_PROMPT_IDLE_TIMEOUT_MS = 30 * 60_000
export { DEFAULT_ACTIVE_TOOL_IDLE_TIMEOUT_MS, MAX_TOOL_DECLARED_WAIT_TIMEOUT_MS }
export const DEFAULT_CANCEL_GRACE_TIMEOUT_MS = 5_000

interface AcpSessionState {
  readonly sessionId: string
  readonly cwd: string
  catalogSnapshot: AcpCatalogSnapshot
  availableCommands?: readonly AcpAvailableCommand[]
  activeTurn?: ActiveTurnContext
}

interface OpenedSession {
  readonly sessionId: string
  readonly result: unknown
}

interface WireSystemPrompt {
  readonly mode: 'append' | 'override'
  readonly content: readonly [{ readonly type: 'text'; readonly text: string }]
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function deepMergeRecords(
  base: Readonly<Record<string, unknown>> | undefined,
  override: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> | undefined {
  if (!base && !override) return undefined
  if (!base) return { ...override }
  if (!override) return { ...base }
  const merged: Record<string, unknown> = { ...base }
  for (const [key, val] of Object.entries(override)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
    const prev = merged[key]
    merged[key] = isPlainRecord(prev) && isPlainRecord(val) ? deepMergeRecords(prev, val) : val
  }
  return merged
}

function buildSystemPromptParam(
  input: AcpSystemPromptInput | undefined,
  supported: AcpAgentCapabilities['systemPrompt'],
  logger: (message: string) => void,
  label: string,
): WireSystemPrompt | undefined {
  if (!input || !input.text.trim()) return undefined
  if (!supported || supported === 'none' || supported === 'agy-meta-append') return undefined
  const requested = input.mode ?? 'append'
  if (requested === 'override' && supported !== 'override') {
    logger(`${label} agent does not advertise systemPrompt override; downgrading to append`)
    return {
      mode: 'append',
      content: [{ type: 'text', text: input.text }],
    }
  }
  return {
    mode: requested,
    content: [{ type: 'text', text: input.text }],
  }
}

function mergeAgyMetaSystemPrompt(
  sessionMeta: Readonly<Record<string, unknown>> | undefined,
  input: AcpSystemPromptInput | undefined,
  supported: AcpAgentCapabilities['systemPrompt'],
): Readonly<Record<string, unknown>> | undefined {
  if (supported !== 'agy-meta-append') return sessionMeta
  const appendText = input?.text.trim()
  if (!appendText) return sessionMeta
  const existingAgy = asRecord(sessionMeta?.antigravity)
  const existingSysPrompt = asRecord(existingAgy?.systemPrompt)
  const existingAppend = asString(existingSysPrompt?.append)?.trim()
  const combinedAppend = existingAppend ? `${existingAppend}\n\n${appendText}` : appendText
  return deepMergeRecords(sessionMeta, {
    antigravity: {
      systemPrompt: {
        append: combinedAppend,
      },
    },
  })
}

/**
 * Generic Agent Client Protocol (ACP) client over a stdio JSON-RPC transport.
 * Supports both single-session usage (`startOrResume` / `runTurn`) and
 * multiplexed multi-session hosting (`openSession` -> `AcpSessionHandle`).
 */
export class AcpRuntimeClient {
  private readonly cwd: string
  private readonly command: string
  private readonly args: readonly string[]
  private readonly env: NodeJS.ProcessEnv
  private readonly defaultAuthMethodId?: string
  private readonly defaultSessionMeta?: Readonly<Record<string, unknown>>
  private readonly allowUnlistedModel: boolean
  private readonly enableFormElicitation: boolean
  private readonly label: string
  private readonly requestTimeoutMs: number
  private readonly clientName: string
  private readonly clientVersion: string
  private readonly logger: (message: string) => void
  private readonly readExitDiagnostics?: (ctx: StdioExitDiagnosticContext) => string | undefined
  private readonly onUnexpectedExit?: (event: AcpUnexpectedExitEvent) => void
  private readonly onQuotaStatusUpdate?: (snapshot: AcpQuotaSnapshot) => void
  private readonly transportFactory: (options: AcpTransportFactoryOptions) => AcpJsonRpcTransport
  private readonly dispatcher: JsonRpcDispatcher
  private readonly turnRunner: AcpTurnRunner

  private initResult?: AcpInitializeResult
  private initPromise?: Promise<AcpInitializeResult>
  private authenticatedMethodId?: string
  private authPromise?: Promise<void>
  private closed = false
  private defaultSessionId?: string
  private lastCatalogSnapshot?: AcpCatalogSnapshot
  private latestQuotaSnapshot?: AcpQuotaSnapshot
  private readonly sessions = new Map<string, AcpSessionState>()
  private readonly pendingAvailableCommands = new Map<string, readonly AcpAvailableCommand[]>()
  private readonly inFlightCancellations = new Map<string, Promise<void>>()

  constructor(options: AcpRuntimeOptions) {
    this.cwd = options.cwd
    this.command = options.command
    this.args = options.args
    this.env = options.env ?? process.env
    this.defaultAuthMethodId = options.authMethodId?.trim() || undefined
    this.defaultSessionMeta =
      options.sessionMeta && Object.keys(options.sessionMeta).length > 0
        ? options.sessionMeta
        : undefined
    this.allowUnlistedModel = options.allowUnlistedModel === true
    this.enableFormElicitation = options.enableFormElicitation !== false
    this.label = `acp(${options.command})`
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    const promptIdleTimeoutMs =
      options.promptIdleTimeoutMs !== undefined && Number.isFinite(options.promptIdleTimeoutMs)
        ? Math.max(0, options.promptIdleTimeoutMs)
        : DEFAULT_PROMPT_IDLE_TIMEOUT_MS
    const activeToolIdleTimeoutMs =
      options.activeToolIdleTimeoutMs !== undefined &&
      Number.isFinite(options.activeToolIdleTimeoutMs)
        ? Math.max(0, options.activeToolIdleTimeoutMs)
        : DEFAULT_ACTIVE_TOOL_IDLE_TIMEOUT_MS
    const cancelGraceTimeoutMs =
      options.cancelGraceTimeoutMs !== undefined && Number.isFinite(options.cancelGraceTimeoutMs)
        ? Math.max(10, options.cancelGraceTimeoutMs)
        : DEFAULT_CANCEL_GRACE_TIMEOUT_MS
    this.clientName = options.clientName ?? 'workmate'
    this.clientVersion = options.clientVersion ?? '0.1.0'
    this.logger = options.logger ?? (() => {})
    this.readExitDiagnostics = options.readExitDiagnostics
    this.onUnexpectedExit = options.onUnexpectedExit
    this.onQuotaStatusUpdate = options.onQuotaStatusUpdate
    this.transportFactory = options.transportFactory ?? ((opts) => new AcpStdioTransport(opts))
    this.dispatcher = new JsonRpcDispatcher({
      label: this.label,
      defaultTimeoutMs: this.requestTimeoutMs,
      createRpcError: (method, error) => new AcpRpcError(method, error),
    })
    this.turnRunner = new AcpTurnRunner({
      label: this.label,
      promptIdleTimeoutMs,
      activeToolIdleTimeoutMs,
      cancelGraceTimeoutMs,
      enableFormElicitation: this.enableFormElicitation,
      dispatcher: this.dispatcher,
      logger: this.logger,
      isClosed: () => this.closed,
      resolveTurnForSession: (sessionId) => this.resolveTurnForSession(sessionId),
    })
  }

  get sessionId(): string | undefined {
    return this.defaultSessionId
  }

  get catalog(): AcpCatalogSnapshot | undefined {
    if (this.defaultSessionId) {
      return this.sessions.get(this.defaultSessionId)?.catalogSnapshot ?? this.lastCatalogSnapshot
    }
    return this.lastCatalogSnapshot
  }

  /** Most recently observed catalog snapshot across all sessions on this connection. */
  get cachedCatalog(): AcpCatalogSnapshot | undefined {
    return this.lastCatalogSnapshot
  }

  /** Most recently observed quota snapshot from `quota/status` or `quota/status_update`. */
  get cachedQuotaStatus(): AcpQuotaSnapshot | undefined {
    return this.latestQuotaSnapshot
  }

  /** Number of currently pending interactive `session/request_permission` handlers. */
  get pendingPermissionCount(): number {
    return this.turnRunner.pendingPermissionCount
  }

  /** Number of currently pending interactive `elicitation/create` form handlers. */
  get pendingElicitationCount(): number {
    return this.turnRunner.pendingElicitationCount
  }

  /** Result of the most recent `initialize` handshake. */
  get initializeResult(): AcpInitializeResult | undefined {
    return this.initResult
  }

  get isConnected(): boolean {
    return Boolean(this.dispatcher.activeTransport && this.initResult && !this.closed)
  }

  get steeringMode(): AcpSteeringMode {
    return this.initResult?.agentCapabilities.steering ?? 'none'
  }

  /** Number of currently open multiplexed sessions on this connection. */
  get activeSessionCount(): number {
    return this.sessions.size
  }

  /** Number of sessions with a `session/prompt` turn currently in flight. */
  get inFlightTurnCount(): number {
    let count = 0
    for (const session of this.sessions.values()) {
      if (session.activeTurn) count += 1
    }
    return count
  }

  async initialize(): Promise<AcpInitializeResult> {
    if (this.initResult && this.dispatcher.activeTransport && !this.closed) return this.initResult
    if (this.initPromise) return await this.initPromise
    this.closed = false
    const pendingInit = this.performInitialize().finally(() => {
      if (this.initPromise === pendingInit) {
        this.initPromise = undefined
      }
    })
    this.initPromise = pendingInit
    return await pendingInit
  }

  async authenticate(methodId: string): Promise<void> {
    await this.authenticateInternal(methodId)
  }

  private async authenticateInternal(methodId: string, timeoutMs?: number): Promise<void> {
    const clean = methodId.trim()
    if (!clean) return
    while (this.authPromise) {
      await this.authPromise.catch(() => {})
    }
    if (this.authenticatedMethodId === clean && this.isConnected) return
    const pendingAuth = this.performAuthenticate(clean, timeoutMs).finally(() => {
      if (this.authPromise === pendingAuth) {
        this.authPromise = undefined
      }
    })
    this.authPromise = pendingAuth
    await pendingAuth
  }

  /**
   * Open or restore an ACP session and return a dedicated handle bound to its
   * `sessionId`. Multiple handles can coexist and execute `runTurn()` concurrently
   * over the same stdio JSON-RPC connection.
   */
  async openSession(options: AcpStartOptions = {}): Promise<AcpSessionHandle> {
    const state = await this.openSessionState(options)
    return this.createSessionHandle(state.sessionId)
  }

  /**
   * Single-session convenience wrapper: opens or resumes a session and sets it
   * as the client's default session for `runTurn` / `setModel` / `setMode`.
   */
  async startOrResume(options: AcpStartOptions = {}): Promise<string> {
    const state = await this.openSessionState(options)
    this.defaultSessionId = state.sessionId
    return state.sessionId
  }

  async closeSession(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId)
    if (!state) return
    this.sessions.delete(sessionId)
    if (this.defaultSessionId === sessionId) {
      this.defaultSessionId = undefined
    }
    if (state.activeTurn) {
      state.activeTurn.cancelPending = true
      state.activeTurn.abortController.abort()
      state.activeTurn.beginCancelGrace?.()
      this.dispatcher.notify('session/cancel', { sessionId })
    }
    await this.closeRemoteSession(sessionId)
  }

  /**
   * Explicitly cancels and closes a persisted session that may have been auto-resumed
   * in the background by an ACP server (e.g. after a previous server crash) without
   * opening a managed handle on this client. No-ops if the session is already open.
   */
  async cancelBackgroundSession(sessionId: string, cwd?: string): Promise<void> {
    const cleanId = sessionId.trim()
    if (!cleanId || this.closed || !this.isConnected || this.sessions.has(cleanId)) return
    const existing = this.inFlightCancellations.get(cleanId)
    if (existing) {
      await existing
      return
    }
    const task = this.performBackgroundSessionCancel(cleanId, cwd).finally(() => {
      if (this.inFlightCancellations.get(cleanId) === task) {
        this.inFlightCancellations.delete(cleanId)
      }
    })
    this.inFlightCancellations.set(cleanId, task)
    await task
  }

  private async performBackgroundSessionCancel(sessionId: string, cwd?: string): Promise<void> {
    const init = this.initResult
    if (!init || this.closed || !this.isConnected || this.sessions.has(sessionId)) return
    const effectiveCwd = cwd?.trim() || this.cwd
    if (init.agentCapabilities.resume !== 'unsupported') {
      try {
        await this.request(
          'session/resume',
          {
            sessionId,
            cwd: effectiveCwd,
            mcpServers: [],
            ...(this.defaultSessionMeta ? { _meta: this.defaultSessionMeta } : {}),
          },
          CLOSE_SESSION_TIMEOUT_MS,
        )
      } catch (err) {
        if (isResourceNotFound(err) || isMethodNotFound(err) || isAuthRequired(err) || !this.isConnected) {
          return
        }
        // Non-fatal: still attempt best-effort session/cancel below if server resumed it internally.
        this.logger(
          `${this.label} background cancel resume for ${sessionId} failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        )
      }
    }
    if (this.closed || !this.isConnected || this.sessions.has(sessionId)) return
    this.dispatcher.notify('session/cancel', { sessionId })
    await this.closeRemoteSession(sessionId)
  }

  private async closeRemoteSession(sessionId: string): Promise<void> {
    if (!this.isConnected || !this.initResult?.agentCapabilities.closeSession) return
    try {
      await this.request('session/close', { sessionId }, CLOSE_SESSION_TIMEOUT_MS)
    } catch (err) {
      if (isResourceNotFound(err)) {
        // ACP v1.38+: session/close is idempotent; -32002 indicates the session is already closed.
        return
      }
      this.logger(
        `${this.label} session/close(${sessionId}) failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
    }
  }

  async setModel(modelId: string): Promise<void> {
    if (!this.defaultSessionId) return
    await this.setModelForSession(this.defaultSessionId, modelId)
  }

  async setThoughtLevel(thoughtLevel: string): Promise<void> {
    if (!this.defaultSessionId) return
    await this.setThoughtLevelForSession(this.defaultSessionId, thoughtLevel)
  }

  async setMode(modeId: string): Promise<void> {
    if (!this.defaultSessionId) return
    await this.setModeForSession(this.defaultSessionId, modeId)
  }

  async setTitle(title: string): Promise<void> {
    if (!this.defaultSessionId) return
    await this.setTitleForSession(this.defaultSessionId, title)
  }

  async getAuthStatus(): Promise<AcpAuthStatusSnapshot | undefined> {
    const init = await this.initialize()
    if (!init.agentCapabilities.authStatus) return undefined
    const raw = await this.request('auth/status', {})
    return parseAcpAuthStatus(raw)
  }

  async getQuotaStatus(): Promise<AcpQuotaSnapshot | undefined> {
    const init = await this.initialize()
    if (!init.agentCapabilities.quota) return undefined
    const raw = await this.request('quota/status', {})
    const snapshot = parseAcpQuotaSnapshot(raw)
    if (snapshot) {
      this.latestQuotaSnapshot = snapshot
    }
    return snapshot
  }

  async runTurn(
    prompt: readonly AcpPromptBlock[],
    handlers: AcpTurnHandlers = {},
    signal?: AbortSignal,
    options?: AcpTurnRunOptions,
  ): Promise<AcpTurnResult> {
    if (!this.defaultSessionId) {
      throw new Error('AcpRuntimeClient.runTurn called before startOrResume()')
    }
    return await this.runTurnForSession(this.defaultSessionId, prompt, handlers, signal, options)
  }

  async steerTurn(
    prompt: readonly AcpPromptBlock[],
    signal?: AbortSignal,
  ): Promise<AcpSteerResult> {
    if (!this.defaultSessionId) {
      return { status: 'not-running' }
    }
    return await this.steerTurnForSession(this.defaultSessionId, prompt, signal)
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const transport = this.dispatcher.detach()
    this.initResult = undefined
    this.initPromise = undefined
    this.authenticatedMethodId = undefined
    this.authPromise = undefined
    this.defaultSessionId = undefined
    this.latestQuotaSnapshot = undefined
    this.abortAllActiveTurns()
    this.sessions.clear()
    this.pendingAvailableCommands.clear()
    this.inFlightCancellations.clear()
    this.dispatcher.failAll(new Error(`${this.label} runtime closed`))
    if (transport) {
      await transport.close()
    }
  }

  static async probeCatalog(options: AcpRuntimeOptions): Promise<AcpCatalogSnapshot> {
    const client = new AcpRuntimeClient(options)
    try {
      const fastCatalog = await client.tryProbeViaSessionOptions()
      if (fastCatalog) return fastCatalog
      const handle = await client.openSession()
      const snap = handle.catalog ?? { models: [], modes: [] }
      await handle.close().catch(() => {})
      return snap
    } finally {
      await client.close()
    }
  }

  private async tryProbeViaSessionOptions(): Promise<AcpCatalogSnapshot | undefined> {
    const init = await this.initialize()
    if (!init.agentCapabilities.sessionOptions) return undefined
    const params = {
      cwd: this.cwd,
      ...(this.defaultSessionMeta ? { _meta: this.defaultSessionMeta } : {}),
    }
    try {
      const raw = await this.withAutoAuthFallback(
        init,
        this.defaultAuthMethodId,
        'session/options probe',
        () => this.request('session/options', params),
      )
      const parsed = parseAcpCatalog(raw)
      const snap: AcpCatalogSnapshot =
        init.authMethods.length > 0 ? { ...parsed, authMethods: init.authMethods } : parsed
      this.lastCatalogSnapshot = snap
      return snap
    } catch (err) {
      if (isMethodNotFound(err)) {
        this.logger(`${this.label} session/options returned -32601; falling back to session/new probe`)
        return undefined
      }
      throw err
    }
  }

  private async performInitialize(): Promise<AcpInitializeResult> {
    const transport = this.transportFactory({
      command: this.command,
      args: this.args,
      cwd: this.cwd,
      env: this.env,
      ...(this.readExitDiagnostics ? { readExitDiagnostics: this.readExitDiagnostics } : {}),
    })
    this.dispatcher.attach(transport)
    transport.onMessage((msg) => this.handleMessage(msg))
    transport.onClose((err) => this.handleTransportClosed(transport, err))

    try {
      let raw: unknown
      try {
        raw = await this.request(
          'initialize',
          {
            protocolVersion: 1,
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
              ...(this.enableFormElicitation ? { elicitation: { form: {} } } : {}),
            },
            clientInfo: { name: this.clientName, version: this.clientVersion },
          },
          Math.max(this.requestTimeoutMs, STARTUP_TIMEOUT_MS),
        )
      } catch (err) {
        if (isUnsupportedProtocolVersion(err)) {
          const rpcErr = err as AcpRpcError
          throw new AcpRpcError('initialize', {
            code: ACP_UNSUPPORTED_PROTOCOL_VERSION,
            message: `${this.label} initialize rejected ACP protocolVersion 1 (-32022): ${rpcErr.message}`,
            ...(rpcErr.data !== undefined ? { data: rpcErr.data } : {}),
          })
        }
        throw err
      }
      const parsed = parseAcpInitializeResult(raw)
      if (parsed.protocolVersion !== undefined && parsed.protocolVersion !== 1) {
        throw new Error(
          `${this.label} negotiated unsupported ACP protocolVersion ${parsed.protocolVersion} (expected 1)`,
        )
      }
      this.initResult = parsed
      return parsed
    } catch (err) {
      if (this.dispatcher.detach(transport)) {
        this.initResult = undefined
        this.authenticatedMethodId = undefined
      }
      await transport.close().catch(() => {})
      throw err
    }
  }

  private async performAuthenticate(clean: string, timeoutMs?: number): Promise<void> {
    const init = await this.initialize()
    if (init.authMethods.length > 0 && !init.authMethods.some((m) => m.id === clean)) {
      const supported = init.authMethods.map((m) => m.id).join(', ')
      throw new Error(`${this.label} unsupported authMethod "${clean}" (available: ${supported})`)
    }
    const effectiveTimeoutMs = timeoutMs ?? this.requestTimeoutMs
    try {
      await this.request('authenticate', { methodId: clean }, effectiveTimeoutMs)
    } catch (err) {
      if (this.closed) throw err
      const rawMessage = err instanceof Error ? err.message : String(err)
      const timedOut = /RPC "authenticate" timed out/i.test(rawMessage)
      if (timedOut) {
        throw new AcpAuthError(
          `${this.label} authentication ("${clean}") timed out after ${effectiveTimeoutMs}ms: headless runtime appears signed out (complete local sign-in for "${this.command}" or configure an API key profile)`,
          { methodId: clean, timedOut: true, cause: err },
        )
      }
      throw new AcpAuthError(
        `${this.label} authentication ("${clean}") failed: ${rawMessage}`,
        { methodId: clean, timedOut: false, cause: err },
      )
    }
    this.authenticatedMethodId = clean
  }

  private async withAutoAuthFallback<T>(
    init: AcpInitializeResult,
    targetAuthMethod: string | undefined,
    actionLabel: string,
    run: () => Promise<T>,
  ): Promise<T> {
    if (targetAuthMethod && this.authenticatedMethodId !== targetAuthMethod) {
      await this.authenticateInternal(targetAuthMethod)
    }
    try {
      return await run()
    } catch (err) {
      const fallbackAuthMethod =
        !targetAuthMethod && !this.authenticatedMethodId && isAuthRequired(err)
          ? init.authMethods[0]?.id
          : undefined
      if (!fallbackAuthMethod) throw err
      this.logger(
        `${this.label} ${actionLabel} requires authentication; retrying with default authMethod "${fallbackAuthMethod}"`,
      )
      const fallbackTimeoutMs = INTERACTIVE_OAUTH_METHOD_RE.test(fallbackAuthMethod)
        ? Math.min(this.requestTimeoutMs, AUTO_OAUTH_FALLBACK_TIMEOUT_MS)
        : undefined
      await this.authenticateInternal(fallbackAuthMethod, fallbackTimeoutMs)
      return await run()
    }
  }

  private async openSessionState(options: AcpStartOptions): Promise<AcpSessionState> {
    if (options.sessionId) {
      const pendingCancel = this.inFlightCancellations.get(options.sessionId)
      if (pendingCancel) {
        await pendingCancel.catch(() => {})
      }
    }
    const init = await this.initialize()
    const targetAuthMethod = options.authMethodId?.trim() || this.defaultAuthMethodId
    const sessionCwd = options.cwd?.trim() || this.cwd
    const overrideMeta =
      options.sessionMeta && Object.keys(options.sessionMeta).length > 0
        ? options.sessionMeta
        : undefined
    const mergedMeta = deepMergeRecords(this.defaultSessionMeta, overrideMeta)
    const sessionMeta = mergeAgyMetaSystemPrompt(
      mergedMeta,
      options.systemPrompt,
      init.agentCapabilities.systemPrompt,
    )
    const systemPrompt = buildSystemPromptParam(
      options.systemPrompt,
      init.agentCapabilities.systemPrompt,
      this.logger,
      this.label,
    )
    const open = (): Promise<OpenedSession> =>
      options.sessionId
        ? this.restoreSession(
            options.sessionId,
            sessionCwd,
            init.agentCapabilities,
            sessionMeta,
            systemPrompt,
          )
        : this.newSession(sessionCwd, sessionMeta, systemPrompt)

    const opened = await this.withAutoAuthFallback(init, targetAuthMethod, 'session open', open)

    const parsedCatalog = parseAcpCatalog(opened.result)
    const pendingCommands = this.pendingAvailableCommands.get(opened.sessionId)
    if (pendingCommands) {
      this.pendingAvailableCommands.delete(opened.sessionId)
    }
    const catalogSnapshot: AcpCatalogSnapshot = {
      ...parsedCatalog,
      ...(init.authMethods.length > 0 ? { authMethods: init.authMethods } : {}),
      ...(pendingCommands ? { availableCommands: pendingCommands } : {}),
    }

    const state: AcpSessionState = {
      sessionId: opened.sessionId,
      cwd: sessionCwd,
      catalogSnapshot,
      ...(pendingCommands ? { availableCommands: pendingCommands } : {}),
    }
    this.sessions.set(opened.sessionId, state)
    this.lastCatalogSnapshot = catalogSnapshot

    const normalized = normalizeModelAndThought(state.catalogSnapshot, options.modelId, options.thoughtLevel)
    if (normalized.modelId && normalized.modelId !== state.catalogSnapshot.currentModelId) {
      await this.applyStartModel(state.sessionId, normalized.modelId)
    }
    if (normalized.thoughtLevel && normalized.thoughtLevel !== state.catalogSnapshot.currentThoughtLevel) {
      await this.applyStartThoughtLevel(state.sessionId, normalized.thoughtLevel)
    }
    if (options.modeId && options.modeId !== state.catalogSnapshot.currentModeId) {
      await this.setModeForSession(state.sessionId, options.modeId)
    }
    return state
  }

  private createSessionHandle(sessionId: string): AcpSessionHandle {
    let handleClosed = false
    const client = this
    return {
      sessionId,
      get isOpen(): boolean {
        return !handleClosed && client.isConnected && client.sessions.has(sessionId)
      },
      get catalog(): AcpCatalogSnapshot | undefined {
        return client.sessions.get(sessionId)?.catalogSnapshot ?? client.lastCatalogSnapshot
      },
      get steeringMode(): AcpSteeringMode {
        return client.steeringMode
      },
      setModel: (modelId: string) => this.setModelForSession(sessionId, modelId),
      setThoughtLevel: (thoughtLevel: string) => this.setThoughtLevelForSession(sessionId, thoughtLevel),
      setMode: (modeId: string) => this.setModeForSession(sessionId, modeId),
      setTitle: (title: string) => this.setTitleForSession(sessionId, title),
      runTurn: (prompt, handlers, signal, options) =>
        this.runTurnForSession(sessionId, prompt, handlers, signal, options),
      steerTurn: (prompt, signal) => this.steerTurnForSession(sessionId, prompt, signal),
      close: async () => {
        if (handleClosed) return
        handleClosed = true
        await this.closeSession(sessionId)
      },
    }
  }

  private async setModelForSession(sessionId: string, modelId: string): Promise<void> {
    const state = this.sessions.get(sessionId)
    if (!state) return
    const normalized = normalizeModelAndThought(state.catalogSnapshot, modelId, undefined)
    const targetModelId = normalized.modelId ?? modelId
    const configId = state.catalogSnapshot.modelConfigOptionId
    if (configId) {
      const res = await this.request('session/set_config_option', {
        sessionId,
        configId,
        value: targetModelId,
      })
      state.catalogSnapshot = mergeConfigOptionsSnapshot(state.catalogSnapshot, res, {
        currentModelId: targetModelId,
      })
      this.lastCatalogSnapshot = state.catalogSnapshot
      if (normalized.inferredThoughtLevel) {
        await this.setThoughtLevelForSession(sessionId, normalized.inferredThoughtLevel)
      }
    } else {
      await this.request('session/set_model', {
        sessionId,
        modelId: targetModelId,
      })
      state.catalogSnapshot = { ...state.catalogSnapshot, currentModelId: targetModelId }
      this.lastCatalogSnapshot = state.catalogSnapshot
    }
  }

  private async setThoughtLevelForSession(sessionId: string, thoughtLevel: string): Promise<void> {
    const state = this.sessions.get(sessionId)
    if (!state) return
    const snap = state.catalogSnapshot
    const configId = snap.thoughtConfigOptionId
    if (!configId) return

    const available = snap.thoughtLevels ?? []
    let targetValue = thoughtLevel.trim()
    if (!targetValue) {
      if (available.some((t) => t.id === 'default')) {
        targetValue = 'default'
      } else {
        const currentModel = snap.models.find((m) => m.id === snap.currentModelId)
        targetValue = currentModel?.defaultThoughtLevel ?? ''
      }
    }
    if (!targetValue) return
    if (available.length > 0 && !available.some((t) => t.id === targetValue)) {
      this.logger(`${this.label} skipping unsupported thoughtLevel "${targetValue}"`)
      return
    }
    const res = await this.request('session/set_config_option', {
      sessionId,
      configId,
      value: targetValue,
    })
    state.catalogSnapshot = mergeConfigOptionsSnapshot(state.catalogSnapshot, res, {
      currentThoughtLevel: targetValue,
    })
    this.lastCatalogSnapshot = state.catalogSnapshot
  }

  private async setModeForSession(sessionId: string, modeId: string): Promise<void> {
    const state = this.sessions.get(sessionId)
    if (!state) return
    const configId = state.catalogSnapshot.modeConfigOptionId
    if (configId) {
      const res = await this.request('session/set_config_option', {
        sessionId,
        configId,
        value: modeId,
      })
      state.catalogSnapshot = mergeConfigOptionsSnapshot(state.catalogSnapshot, res, {
        currentModeId: modeId,
      })
      this.lastCatalogSnapshot = state.catalogSnapshot
      return
    }
    await this.request('session/set_mode', {
      sessionId,
      modeId,
    })
    state.catalogSnapshot = { ...state.catalogSnapshot, currentModeId: modeId }
    this.lastCatalogSnapshot = state.catalogSnapshot
  }

  private async setTitleForSession(sessionId: string, title: string): Promise<void> {
    const state = this.sessions.get(sessionId)
    if (!state) return
    if (!this.initResult?.agentCapabilities.setTitle) return
    const cleanTitle = title.trim()
    if (!cleanTitle) return
    await this.request('session/set_title', {
      sessionId,
      title: cleanTitle,
    })
  }

  private async runTurnForSession(
    sessionId: string,
    prompt: readonly AcpPromptBlock[],
    handlers: AcpTurnHandlers = {},
    signal?: AbortSignal,
    options?: AcpTurnRunOptions,
  ): Promise<AcpTurnResult> {
    const state = this.sessions.get(sessionId)
    if (!state) {
      throw new Error(`AcpRuntimeClient session "${sessionId}" is not open`)
    }
    if (state.activeTurn) {
      throw new Error('AcpRuntimeClient already has an active turn in flight')
    }
    return await this.turnRunner.executeTurn(
      sessionId,
      prompt,
      handlers,
      signal,
      (turn) => {
        state.activeTurn = turn
        return () => {
          if (state.activeTurn === turn) {
            state.activeTurn = undefined
          }
        }
      },
      options,
    )
  }

  private async steerTurnForSession(
    sessionId: string,
    prompt: readonly AcpPromptBlock[],
    signal?: AbortSignal,
  ): Promise<AcpSteerResult> {
    const state = this.sessions.get(sessionId)
    return await this.turnRunner.steerTurn(
      sessionId,
      state?.activeTurn,
      this.steeringMode,
      prompt,
      signal,
    )
  }

  private async newSession(
    cwd: string,
    sessionMeta?: Readonly<Record<string, unknown>>,
    systemPrompt?: WireSystemPrompt,
  ): Promise<OpenedSession> {
    const res = (await this.request('session/new', {
      cwd,
      mcpServers: [],
      ...(systemPrompt ? { systemPrompt } : {}),
      ...(sessionMeta ? { _meta: sessionMeta } : {}),
    })) as { sessionId?: unknown } | undefined
    if (typeof res?.sessionId !== 'string' || res.sessionId.length === 0) {
      throw new Error(`${this.label} session/new returned no sessionId`)
    }
    return { sessionId: res.sessionId, result: res }
  }

  private async restoreSession(
    sessionId: string,
    cwd: string,
    capabilities: AcpAgentCapabilities,
    sessionMeta?: Readonly<Record<string, unknown>>,
    systemPrompt?: WireSystemPrompt,
  ): Promise<OpenedSession> {
    const params = {
      sessionId,
      cwd,
      mcpServers: [],
      ...(systemPrompt ? { systemPrompt } : {}),
      ...(sessionMeta ? { _meta: sessionMeta } : {}),
    }
    try {
      if (capabilities.resume !== 'unsupported') {
        try {
          return { sessionId, result: await this.request('session/resume', params) }
        } catch (err) {
          if (isMethodNotFound(err)) {
            this.logger(`${this.label} does not implement session/resume; trying fallback`)
          } else if (capabilities.loadSession && isResumeLoadFallbackHint(err)) {
            this.logger(`${this.label} session/resume suggested session/load fallback; trying session/load`)
          } else {
            throw err
          }
        }
      }
      if (capabilities.loadSession) {
        // History replayed via session/update while loading is dropped: no active turn yet.
        return { sessionId, result: await this.request('session/load', params) }
      }
      this.logger(`${this.label} cannot restore session ${sessionId}; starting a new session`)
    } catch (err) {
      // The agent no longer knows this session (e.g. it was never persisted because
      // the first prompt failed). Start over instead of failing every later turn.
      if (!isResourceNotFound(err)) throw err
      this.logger(`${this.label} session ${sessionId} not found; starting a new session`)
    }
    return await this.newSession(cwd, sessionMeta, systemPrompt)
  }

  private async applyStartModel(sessionId: string, modelId: string): Promise<void> {
    const available = this.sessions.get(sessionId)?.catalogSnapshot.models ?? []
    if (
      !this.allowUnlistedModel &&
      available.length > 0 &&
      !available.some((m) => m.id === modelId)
    ) {
      this.logger(`${this.label} ignoring unknown modelId "${modelId}"`)
      return
    }
    try {
      await this.setModelForSession(sessionId, modelId)
    } catch (err) {
      this.logger(
        `${this.label} session/set_model(${modelId}) failed: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  private async applyStartThoughtLevel(sessionId: string, thoughtLevel: string): Promise<void> {
    try {
      await this.setThoughtLevelForSession(sessionId, thoughtLevel)
    } catch (err) {
      this.logger(
        `${this.label} session/set_config_option(thought_level=${thoughtLevel}) failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
    }
  }

  private request(method: string, params: unknown, timeoutMs = this.requestTimeoutMs): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new Error(`cannot send ${this.label} RPC "${method}": transport closed`))
    }
    return this.dispatcher.request(method, params, timeoutMs)
  }

  private handleMessage(msg: AcpJsonRpcMessage): void {
    if (this.dispatcher.handleResponse(msg)) return

    if (msg.id !== undefined && typeof msg.method === 'string') {
      void this.turnRunner.handleServerRequest(msg.id, msg.method, msg.params)
      return
    }

    if (msg.method === '$/cancel_request') {
      this.turnRunner.handleCancelRequest(msg.params)
      return
    }

    if (msg.method === 'quota/status_update') {
      this.handleQuotaStatusUpdate(msg.params)
      return
    }

    if (msg.method === 'session/update') {
      this.applySessionCatalogUpdate(msg.params)
      this.turnRunner.handleSessionUpdate(msg.params)
    }
  }

  private handleQuotaStatusUpdate(params: unknown): void {
    const snapshot = parseAcpQuotaSnapshot(params)
    if (!snapshot) return
    this.latestQuotaSnapshot = snapshot
    try {
      this.onQuotaStatusUpdate?.(snapshot)
    } catch (err) {
      this.logger(
        `${this.label} quota status listener threw: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  private resolveSessionState(sessionId?: string): AcpSessionState | undefined {
    if (sessionId) {
      return this.sessions.get(sessionId)
    }
    if (this.sessions.size === 1) {
      return this.sessions.values().next().value
    }
    return undefined
  }

  private applySessionCatalogUpdate(params: unknown): void {
    const root = asRecord(params)
    const update = asRecord(root?.update)
    if (!update) return
    const kind = asString(update.sessionUpdate)
    if (
      kind !== 'config_option_update' &&
      kind !== 'current_mode_update' &&
      kind !== 'available_commands_update'
    ) {
      return
    }
    const incomingSessionId = asString(root?.sessionId)
    const state = this.resolveSessionState(incomingSessionId)
    if (kind === 'available_commands_update') {
      const commands = parseAcpAvailableCommands(update.availableCommands ?? update.commands)
      if (!state) {
        if (incomingSessionId) {
          if (this.pendingAvailableCommands.size >= 64) {
            const oldest = this.pendingAvailableCommands.keys().next().value
            if (oldest) this.pendingAvailableCommands.delete(oldest)
          }
          this.pendingAvailableCommands.set(incomingSessionId, commands)
        }
        return
      }
      state.availableCommands = commands
      state.catalogSnapshot = { ...state.catalogSnapshot, availableCommands: commands }
      this.lastCatalogSnapshot = state.catalogSnapshot
      return
    }
    if (!state) return
    if (kind === 'config_option_update') {
      if (!Array.isArray(update.configOptions)) return
      state.catalogSnapshot = mergeConfigOptionsSnapshot(state.catalogSnapshot, update, {})
      this.lastCatalogSnapshot = state.catalogSnapshot
      return
    }
    const modeId = asString(update.currentModeId) ?? asString(update.modeId)
    if (!modeId) return
    state.catalogSnapshot = { ...state.catalogSnapshot, currentModeId: modeId }
    this.lastCatalogSnapshot = state.catalogSnapshot
  }

  private resolveTurnForSession(sessionId?: string): ActiveTurnContext | undefined {
    if (sessionId) {
      return this.sessions.get(sessionId)?.activeTurn
    }
    // Fail-closed in multiplexed connections (> 1 open session): an unlabelled
    // update or permission request must never be attributed to another session.
    if (this.sessions.size > 1) {
      this.logger(
        `${this.label} dropping unlabelled session event while ${this.sessions.size} sessions are open`,
      )
      return undefined
    }
    let soleTurn: ActiveTurnContext | undefined
    for (const state of this.sessions.values()) {
      if (!state.activeTurn) continue
      if (soleTurn) return undefined
      soleTurn = state.activeTurn
    }
    return soleTurn
  }

  private abortAllActiveTurns(): void {
    this.turnRunner.abortPendingPermissions()
    this.turnRunner.abortPendingElicitations()
    for (const state of this.sessions.values()) {
      if (state.activeTurn) {
        state.activeTurn.abortController.abort()
        state.activeTurn = undefined
      }
    }
  }

  private handleTransportClosed(closedTransport: AcpJsonRpcTransport, error?: Error): void {
    if (!this.dispatcher.detach(closedTransport)) return
    const activeSessionIds = [...this.sessions.keys()]
    const inFlightSessions = [...this.sessions.values()]
      .filter((s) => Boolean(s.activeTurn))
      .map((s) => ({ sessionId: s.sessionId, cwd: s.cwd }))
    this.initResult = undefined
    this.initPromise = undefined
    this.authenticatedMethodId = undefined
    this.authPromise = undefined
    this.defaultSessionId = undefined
    this.latestQuotaSnapshot = undefined
    this.abortAllActiveTurns()
    this.sessions.clear()
    this.pendingAvailableCommands.clear()
    this.inFlightCancellations.clear()
    const exitError = error ?? new Error(`${this.label} transport closed`)
    this.dispatcher.failAll(exitError)
    if (!this.closed && isStdioProcessExitError(exitError)) {
      try {
        this.onUnexpectedExit?.({
          error: exitError,
          activeSessionIds,
          inFlightSessions,
        })
      } catch {
        // Isolate crash observer failures from transport teardown.
      }
    }
  }
}
