import type { Context } from '@deepseek-ai/cordis'
import {
  AgentModel,
  agentEvents,
  type Agent,
  type AgentCancelCause,
  type AgentOptions,
  type AgentStatus,
  type CancelOptions,
  type InboxTarget,
  type ModelSelectionProjectionState,
} from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, type LlmAttemptId, type ReasoningEffortId, type UserMessage } from '@deepseek-ai/dsh-llm'
import { createScope, scopeTarget, type Scope } from '@deepseek-ai/dsh-scope'
import {
  appendPluginRecord,
  type Session,
  type SessionId,
} from '@deepseek-ai/dsh-session'
import { isStdioProcessExitError } from '@workmate/runtime-acp'
import type { CatalogModelEntry } from './catalog-adapter.js'
import { ExternalAgentInbox, type CompatibleInboxProjectionState } from './inbox.js'
import { composeRuntimeCrashRecoveryPrompt } from './runtime/agy-crash-diagnostics.js'
import { RUNTIME_ENV_GENERATION } from './runtime/config.js'
import type { ExternalRuntimeDefinition } from './runtime/definition.js'
import {
  readPersistedConnectOptions,
  readPersistedExternalId,
  resolveSessionRuntimeSelection,
  type ResolvedSessionRuntimeSelection,
} from './runtime/session-runtime-state.js'
import {
  readSessionTeamMode,
  type ExternalTurnSwarmMode,
  type PendingTurnSwarmHint,
} from './runtime/swarm-mode.js'
import type { ExternalAgentHostBridge } from './runtime-handoff.js'
import { ExternalStepRecorder } from './step-recorder.js'
import {
  EXTERNAL_BINDING_RECORD_TYPE,
  EXTERNAL_LAUNCH_RECORD_TYPE,
  type ExternalRuntimeDriver,
  type ExternalRuntimeProfile,
} from './types.js'

export interface ExternalAgentProjections {
  readonly modelSelection: () => Readonly<ModelSelectionProjectionState>
  readonly inbox: () => Readonly<CompatibleInboxProjectionState>
}

export interface ExternalAgentDeps {
  readonly rootCtx: Context
  readonly id: SessionId
  readonly runtime: ExternalRuntimeDefinition
  readonly resolveRuntime?: (session: Session) => ExternalRuntimeDefinition | undefined
  readonly resolveProfile?: (runtimeId: string, profileId: string) => ExternalRuntimeProfile | undefined
  readonly idleEvictMs: number
  readonly options: AgentOptions
  readonly session: Session
  readonly projections: ExternalAgentProjections
  readonly lastTurn: number
  readonly resolveCatalogModels?: (
    providerId: string,
    runtimeId?: string,
    profileId?: string,
  ) => Promise<readonly CatalogModelEntry[] | undefined>
  readonly onExternalBinding?: (externalId: string, sessionId: SessionId) => void
}

const MAX_CRASH_RECOVERY_ATTEMPTS = 1
const MAX_PENDING_SWARM_HINTS = 256

export class ExternalAgent implements Agent {
  readonly id: SessionId
  readonly options: AgentOptions
  readonly session: Session
  readonly isExternalAgent = true
  readonly envGeneration = RUNTIME_ENV_GENERATION
  readonly scope: Scope
  readonly ctx: Context
  readonly model: AgentModel
  readonly inbox: ExternalAgentInbox

  status: AgentStatus = 'idle'

  private readonly rootCtx: Context
  private readonly initialRuntime: ExternalRuntimeDefinition
  private resolveRuntimeFn?: (session: Session) => ExternalRuntimeDefinition | undefined
  private resolveProfileFn?: (
    runtimeId: string,
    profileId: string,
  ) => ExternalRuntimeProfile | undefined
  private readonly idleEvictMs: number
  private readonly dispatch: ReturnType<typeof agentEvents>
  private resolveCatalogModels?: (
    providerId: string,
    runtimeId?: string,
    profileId?: string,
  ) => Promise<readonly CatalogModelEntry[] | undefined>
  private onExternalBinding?: (externalId: string, sessionId: SessionId) => void

  private lastTurn: number
  private attemptSeq = 0
  private frameRevision = 0
  private running: Promise<void> | null = null
  private activeAbort: AbortController | null = null
  private activeCancelCause: AgentCancelCause = { kind: 'user' }
  private activeTurn: {
    readonly turn: number
    readonly driver: ExternalRuntimeDriver
    readonly recorder: ExternalStepRecorder
    readonly abort: AbortController
    active: boolean
    steerUnsupported: boolean
    steerQueue: Promise<void>
  } | null = null
  private driver: ExternalRuntimeDriver | null = null
  private driverRuntimeKey?: string
  private appliedSelectionKey?: string
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private readonly pendingTurnSwarmHints = new Map<string, PendingTurnSwarmHint>()
  private disposed = false

  constructor(deps: ExternalAgentDeps) {
    this.rootCtx = deps.rootCtx
    this.id = deps.id
    this.initialRuntime = deps.runtime
    this.resolveRuntimeFn = deps.resolveRuntime
    this.resolveProfileFn = deps.resolveProfile
    this.idleEvictMs = deps.idleEvictMs
    this.options = deps.options
    this.session = deps.session
    this.lastTurn = deps.lastTurn
    this.resolveCatalogModels = deps.resolveCatalogModels
    this.onExternalBinding = deps.onExternalBinding

    this.scope = createScope(this.rootCtx, this)
    this.ctx = this.scope.ctx
    this.dispatch = agentEvents(this.rootCtx, this)
    this.model = new AgentModel(deps.projections.modelSelection, deps.session, deps.options)
    this.inbox = new ExternalAgentInbox(deps.projections.inbox, deps.session, this.dispatch)

    const initialExternalId =
      readPersistedExternalId(this.session, this.initialRuntime.id) ??
      (this.initialRuntime.parentRuntimeId
        ? readPersistedExternalId(this.session, this.initialRuntime.parentRuntimeId)
        : undefined)
    if (initialExternalId) {
      this.onExternalBinding?.(initialExternalId, this.id)
    }
  }

  /** Active external runtime for this session, following blank-session preset switches. */
  get runtime(): ExternalRuntimeDefinition {
    return this.resolveRuntimeFn?.(this.session) ?? this.initialRuntime
  }

  /**
   * Rebinds registry-backed lookup callbacks after a surviving `ExternalAgent` is
   * reclaimed by a newly hot-reloaded `workmate-runtimes` router, and refreshes the
   * new registry's external conversation ID index immediately.
   */
  rebindHost(bridge: ExternalAgentHostBridge): void {
    this.resolveRuntimeFn = bridge.resolveRuntime
    this.resolveProfileFn = bridge.resolveProfile
    this.resolveCatalogModels = bridge.resolveCatalogModels
    this.onExternalBinding = (externalId, sid) => bridge.onExternalBinding(externalId, String(sid))

    const activeRuntime = this.runtime
    const knownExternalId =
      this.driver?.externalId ??
      readPersistedExternalId(this.session, activeRuntime.id) ??
      (activeRuntime.parentRuntimeId
        ? readPersistedExternalId(this.session, activeRuntime.parentRuntimeId)
        : undefined)
    if (knownExternalId) {
      this.onExternalBinding(knownExternalId, this.id)
    }
  }

  send(message: UserMessage, target: InboxTarget, wakeup: boolean): void {
    if (this.disposed) {
      throw new Error(`external agent "${this.id}" is disposed and cannot accept messages`)
    }
    this.inbox.append(target, message)
    if (wakeup) this.wake()
  }

  followup(message: UserMessage): void {
    this.send(message, 'next-turn', true)
  }

  /**
   * Queues a follow-up turn with an explicit per-message Swarm hint:
   * - `'one-shot'`: activates Swarm mode for this turn only without mutating `team/mode`.
   * - `'suppress-session'`: suppresses session-persistent `team/mode` for this turn (e.g. `peer-collab` anti-recursion).
   */
  followupWithSwarm(message: UserMessage, mode: PendingTurnSwarmHint): void {
    if (this.disposed) {
      throw new Error(`external agent "${this.id}" is disposed and cannot accept messages`)
    }
    if (this.pendingTurnSwarmHints.has(message.id)) {
      this.pendingTurnSwarmHints.delete(message.id)
    } else if (this.pendingTurnSwarmHints.size >= MAX_PENDING_SWARM_HINTS) {
      const oldest = this.pendingTurnSwarmHints.keys().next().value
      if (oldest !== undefined) {
        this.pendingTurnSwarmHints.delete(oldest)
      }
    }
    this.pendingTurnSwarmHints.set(message.id, mode)
    this.send(message, 'next-turn', true)
  }

  steer(message: UserMessage): void {
    this.send(message, 'next-step', true)
    if (this.activeTurn?.active) {
      this.scheduleInboxSteerDrain(this.activeTurn)
    }
  }

  inject(message: UserMessage): void {
    this.send(message, 'next-step', false)
  }

  /**
   * Attempts to deliver a supplemental user message directly into the currently running
   * external turn without leaving an orphaned inbox entry if the turn has already settled
   * or the driver does not support mid-turn steering.
   */
  async trySteerActiveTurn(message: UserMessage): Promise<'steered' | 'fallback'> {
    const current = this.activeTurn
    if (
      !current ||
      !current.active ||
      current.steerUnsupported ||
      current.abort.signal.aborted ||
      typeof current.driver.steerTurn !== 'function'
    ) {
      return 'fallback'
    }

    const op = current.steerQueue.then(async (): Promise<'steered' | 'fallback'> => {
      if (
        !current.active ||
        current.steerUnsupported ||
        current.abort.signal.aborted ||
        typeof current.driver.steerTurn !== 'function'
      ) {
        return 'fallback'
      }
      try {
        const res = await current.driver.steerTurn([message], current.abort.signal)
        if (res.status === 'unsupported') {
          current.steerUnsupported = true
          return 'fallback'
        }
        if (res.status !== 'steered') {
          return 'fallback'
        }
        current.recorder.recordSteeredUserMessages([message])
        return 'steered'
      } catch (err) {
        this.rootCtx.logger?.warn?.(
          `[workmate-runtimes] session "${this.id}" mid-turn steer fallback: ${err instanceof Error ? err.message : String(err)}`,
        )
        return 'fallback'
      }
    })
    current.steerQueue = op.then(
      () => {},
      () => {},
    )
    return await op
  }

  private scheduleInboxSteerDrain(
    current: NonNullable<ExternalAgent['activeTurn']>,
  ): void {
    if (
      !current.active ||
      current.steerUnsupported ||
      current.abort.signal.aborted ||
      typeof current.driver.steerTurn !== 'function'
    ) {
      return
    }
    current.steerQueue = current.steerQueue.then(async () => {
      while (
        current.active &&
        !current.steerUnsupported &&
        !current.abort.signal.aborted &&
        typeof current.driver.steerTurn === 'function'
      ) {
        const batch = [...this.inbox.nextStep]
        if (batch.length === 0) break
        try {
          const res = await current.driver.steerTurn(batch, current.abort.signal)
          if (res.status === 'unsupported') {
            current.steerUnsupported = true
            break
          }
          if (res.status !== 'steered') {
            break
          }
          const claimed = this.inbox.claimMatchingNextStep(
            new Set(batch.map((m) => m.id)),
            current.turn,
          )
          current.recorder.recordSteeredUserMessages(claimed.length > 0 ? claimed : batch)
        } catch (err) {
          this.rootCtx.logger?.warn?.(
            `[workmate-runtimes] session "${this.id}" inbox steer drain fallback: ${err instanceof Error ? err.message : String(err)}`,
          )
          break
        }
      }
    })
  }

  cancel(cause: AgentCancelCause, opts?: CancelOptions): void {
    this.activeCancelCause = cause
    if (cause.kind === 'disposed') {
      this.disposed = true
      this.clearIdleTimer()
      this.pendingTurnSwarmHints.clear()
    }
    if (!opts?.keepInbox) {
      this.inbox.clear()
      this.pendingTurnSwarmHints.clear()
    }
    this.activeAbort?.abort(cause)
  }

  async whenIdle(): Promise<void> {
    while (this.running) {
      await this.running
    }
  }

  async runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const abort = new AbortController()
    return await task(abort.signal)
  }

  async disposeExternal(): Promise<void> {
    this.disposed = true
    this.clearIdleTimer()
    this.pendingTurnSwarmHints.clear()
    const drv = this.driver
    this.driver = null
    this.appliedSelectionKey = undefined
    if (drv) {
      await drv.close()
    }
  }

  private wake(): void {
    if (this.disposed || this.running) return
    this.clearIdleTimer()
    this.running = this.drain().finally(() => {
      this.running = null
      if (!this.disposed && this.inbox.hasPending) {
        this.wake()
      } else if (!this.disposed) {
        this.armIdleEviction()
      }
    })
  }

  /**
   * Persist the effective model selection to the session log so cold resumes
   * (after host restart or driver eviction) recover the exact model/effort
   * instead of losing in-memory `AgentOptions` and falling back to defaults.
   */
  private persistSelection(selection: {
    readonly provider: string
    readonly model: string
    readonly reasoningEffort?: string
  }): void {
    if (!selection.provider || !selection.model) return
    this.model.select({
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort
        ? { reasoningEffort: brandString<ReasoningEffortId>(selection.reasoningEffort) }
        : {}),
    })
  }

  private async drain(): Promise<void> {
    this.status = 'running'
    this.dispatch.emit('agent/status', { status: 'running' })
    try {
      while (!this.disposed && this.inbox.hasPending) {
        await this.runSingleTurn()
      }
    } finally {
      this.activeAbort = null
      this.status = 'idle'
      this.dispatch.emit('agent/status', { status: 'idle' })
    }
  }

  private async runSingleTurn(): Promise<void> {
    const turn = ++this.lastTurn
    const abort = new AbortController()
    this.activeAbort = abort
    this.activeCancelCause = { kind: 'user' }

    this.session.append('turn/start', { turn })
    const claimed = this.inbox.claim('next-turn', turn)
    if (claimed.length === 0) {
      this.session.append('turn/end', { turn, reason: { kind: 'completed' } })
      return
    }
    const swarmMode = this.resolveEffectiveTurnSwarmMode(claimed)

    const activeRuntime = this.runtime
    const { activeProfile, selection } = await resolveSessionRuntimeSelection({
      session: this.session,
      activeRuntime,
      ...(this.resolveProfileFn ? { resolveProfile: this.resolveProfileFn } : {}),
      currentModelSelection: this.model.current(),
      ...(this.resolveCatalogModels ? { resolveCatalogModels: this.resolveCatalogModels } : {}),
    })
    this.persistSelection(selection)
    const recorder = new ExternalStepRecorder({
      agentId: this.id,
      session: this.session,
      emitter: {
        emitStream: (frame) => this.dispatch.emit('agent/assistant-stream', { frame }),
      },
      turn,
      provider: selection.provider,
      model: selection.model,
      nextAttemptId: () => brandString<LlmAttemptId>(`${this.id}:${++this.attemptSeq}`),
      nextFrameRevision: () => ++this.frameRevision,
    })

    recorder.startInitialStep()
    for (const msg of claimed) {
      this.session.append('user/message', msg, { surfaceOp: 'append' })
    }

    const selectionKey = `${selection.provider}/${selection.model}/${selection.reasoningEffort ?? ''}`
    let turnEnded = false

    try {
      const { runResult, modelChangedSinceStart } = await this.executeDriverTurnWithRecovery({
        turn,
        claimed,
        activeRuntime,
        activeProfile,
        selection,
        selectionKey,
        ...(swarmMode ? { swarmMode } : {}),
        recorder,
        abort,
      })

      const interrupted = abort.signal.aborted || runResult.status === 'interrupted'
      if (!interrupted && runResult.status === 'completed') {
        this.appliedSelectionKey = selectionKey
      } else if (modelChangedSinceStart) {
        // Remote runtime may have switched models before the turn was interrupted/failed;
        // clear tracked state so the next turn re-applies the requested model even when switching back.
        this.appliedSelectionKey = undefined
      }
      if (runResult.usage && !recorder.usage) {
        recorder.handleEvent({ type: 'usage', usage: runResult.usage })
      }
      recorder.finish(interrupted, runResult.errorMessage)

      if (!interrupted && runResult.status === 'completed') {
        await this.rootCtx.serial(scopeTarget(this, this), 'agent/turn-stopping', {
          agent: this,
          turn,
          signal: abort.signal,
        })
      }

      if (interrupted) {
        this.session.append('turn/end', {
          turn,
          reason: { kind: 'aborted', reason: this.activeCancelCause },
        })
      } else if (runResult.status === 'failed') {
        await this.evictDriver()
        this.session.append('turn/end', {
          turn,
          reason: {
            kind: 'error',
            error: { message: runResult.errorMessage ?? 'external agent turn failed', code: 'UNKNOWN' },
          },
        })
      } else {
        this.session.append('turn/end', { turn, reason: { kind: 'completed' } })
      }
      turnEnded = true
      await this.flushSessionBestEffort()
      if (this.driver?.releaseOnIdle) {
        await this.evictDriver()
      }
    } catch (err) {
      if (!turnEnded) {
        const message = err instanceof Error ? err.message : String(err)
        recorder.finish(true, message)
        // Drop potentially broken driver so next turn cleanly reconnects/resumes.
        await this.evictDriver()
        this.session.append('turn/end', {
          turn,
          reason: abort.signal.aborted
            ? { kind: 'aborted', reason: this.activeCancelCause }
            : { kind: 'error', error: { message, code: 'UNKNOWN' } },
        })
        turnEnded = true
        await this.flushSessionBestEffort()
      }
    } finally {
      if (this.activeAbort === abort) {
        this.activeAbort = null
      }
    }
  }

  private resolveEffectiveTurnSwarmMode(
    claimed: readonly UserMessage[],
  ): ExternalTurnSwarmMode | undefined {
    let hasOneShot = false
    let hasSuppress = false
    for (const msg of claimed) {
      const hint = this.pendingTurnSwarmHints.get(msg.id)
      if (hint === undefined) continue
      this.pendingTurnSwarmHints.delete(msg.id)
      if (hint === 'one-shot') hasOneShot = true
      else if (hint === 'suppress-session') hasSuppress = true
    }
    if (hasOneShot) return 'one-shot'
    if (hasSuppress) return undefined
    return readSessionTeamMode(this.session) ? 'session' : undefined
  }

  private buildCrashRecoveryMessages(input: {
    readonly attempt: number
    readonly claimed: readonly UserMessage[]
    readonly hadPriorEvents: boolean
    readonly sameExternalSession: boolean
  }): readonly UserMessage[] {
    const reminderText = composeRuntimeCrashRecoveryPrompt({
      attempt: input.attempt,
      hadPriorEvents: input.hadPriorEvents,
      sameExternalSession: input.sameExternalSession,
    })
    const reminderMessage = createUserMessage({
      content: [{ type: 'text', text: reminderText }],
      source: { kind: 'user' },
    })
    return input.hadPriorEvents && input.sameExternalSession
      ? [reminderMessage]
      : [reminderMessage, ...input.claimed]
  }

  private async executeSingleDriverAttempt(input: {
    readonly turn: number
    readonly driver: ExternalRuntimeDriver
    readonly messages: readonly UserMessage[]
    readonly selection: ResolvedSessionRuntimeSelection['selection']
    readonly modelChangedSinceStart: boolean
    readonly swarmMode?: ExternalTurnSwarmMode
    readonly recorder: ExternalStepRecorder
    readonly abort: AbortController
    readonly onSubstantiveEvent: () => void
  }): Promise<Awaited<ReturnType<ExternalRuntimeDriver['runTurn']>>> {
    const {
      turn,
      driver,
      messages,
      selection,
      modelChangedSinceStart,
      swarmMode,
      recorder,
      abort,
      onSubstantiveEvent,
    } = input
    const activeTurn: NonNullable<ExternalAgent['activeTurn']> = {
      turn,
      driver,
      recorder,
      abort,
      active: true,
      steerUnsupported: false,
      steerQueue: Promise.resolve(),
    }
    this.activeTurn = activeTurn
    if (this.inbox.nextStep.length > 0) {
      this.scheduleInboxSteerDrain(activeTurn)
    }

    try {
      return await driver.runTurn(
        {
          messages,
          model: selection.model,
          ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
          ...(selection.reasoningEffortDisabled ? { reasoningEffortDisabled: true } : {}),
          modelChangedSinceStart,
          ...(swarmMode ? { swarmMode } : {}),
        },
        (event) => {
          if (event.type === 'title') {
            this.maybeSetSessionTitle(event.title)
            return
          }
          if (
            event.type === 'text-delta' ||
            event.type === 'reasoning-delta' ||
            event.type === 'tool-start' ||
            event.type === 'tool-complete'
          ) {
            onSubstantiveEvent()
          }
          recorder.handleEvent(event)
        },
        abort.signal,
      )
    } finally {
      activeTurn.active = false
      if (this.activeTurn === activeTurn) {
        this.activeTurn = null
      }
      await activeTurn.steerQueue.catch(() => {})
    }
  }

  private async executeDriverTurnWithRecovery(input: {
    readonly turn: number
    readonly claimed: readonly UserMessage[]
    readonly activeRuntime: ExternalRuntimeDefinition
    readonly activeProfile: ExternalRuntimeProfile | undefined
    readonly selection: ResolvedSessionRuntimeSelection['selection']
    readonly selectionKey: string
    readonly swarmMode?: ExternalTurnSwarmMode
    readonly recorder: ExternalStepRecorder
    readonly abort: AbortController
  }): Promise<{
    readonly runResult: Awaited<ReturnType<ExternalRuntimeDriver['runTurn']>>
    readonly modelChangedSinceStart: boolean
  }> {
    const {
      turn,
      claimed,
      activeRuntime,
      activeProfile,
      selection,
      selectionKey,
      swarmMode,
      recorder,
      abort,
    } = input
    let messagesToRun: readonly UserMessage[] = claimed
    let recoveryFrom:
      | {
          readonly driver: ExternalRuntimeDriver
          readonly externalId: string
          readonly hadPriorEvents: boolean
        }
      | undefined

    for (let recoveryAttempt = 0; ; recoveryAttempt += 1) {
      let connected: { readonly driver: ExternalRuntimeDriver; readonly freshlyConnected: boolean }
      try {
        connected = await this.ensureDriver(
          activeRuntime,
          activeProfile,
          selection.model,
          selection.reasoningEffort,
          abort.signal,
          Boolean(swarmMode),
        )
      } catch (err) {
        if (recoveryFrom) {
          recoveryFrom.driver.markCrashRecoveryAbandoned?.(
            recoveryFrom.externalId,
            this.session.header.cwd,
          )
        }
        throw err
      }

      const { driver, freshlyConnected } = connected
      const modelChangedSinceStart =
        !freshlyConnected && this.appliedSelectionKey !== selectionKey
      if (freshlyConnected) {
        this.appliedSelectionKey = selectionKey
      }
      if (recoveryFrom) {
        messagesToRun = this.buildCrashRecoveryMessages({
          attempt: recoveryAttempt,
          claimed,
          hadPriorEvents: recoveryFrom.hadPriorEvents,
          sameExternalSession: Boolean(
            driver.externalId && driver.externalId === recoveryFrom.externalId,
          ),
        })
        recoveryFrom = undefined
      }

      let attemptEventCount = 0
      try {
        const runResult = await this.executeSingleDriverAttempt({
          turn,
          driver,
          messages: messagesToRun,
          selection,
          modelChangedSinceStart,
          ...(swarmMode ? { swarmMode } : {}),
          recorder,
          abort,
          onSubstantiveEvent: () => {
            attemptEventCount += 1
          },
        })
        if (recoveryAttempt > 0) {
          this.rootCtx.logger?.info?.(
            `[workmate-runtimes] session "${this.id}" recovered from unexpected runtime exit on attempt ${recoveryAttempt}/${MAX_CRASH_RECOVERY_ATTEMPTS} (status=${runResult.status})`,
          )
        }
        return { runResult, modelChangedSinceStart }
      } catch (err) {
        if (!isStdioProcessExitError(err)) throw err
        const crashedExternalId = driver.externalId
        const canRecover = Boolean(
          driver.supportsCrashRecovery &&
            crashedExternalId &&
            recoveryAttempt < MAX_CRASH_RECOVERY_ATTEMPTS &&
            !abort.signal.aborted &&
            !this.disposed,
        )
        if (!canRecover) {
          if (crashedExternalId) {
            driver.markCrashRecoveryAbandoned?.(crashedExternalId, this.session.header.cwd)
          }
          throw err
        }
        this.rootCtx.logger?.warn?.(
          `[workmate-runtimes] session "${this.id}" (external=${crashedExternalId}) runtime exited unexpectedly mid-turn; attempting controlled recovery (${recoveryAttempt + 1}/${MAX_CRASH_RECOVERY_ATTEMPTS}): ${err.message}`,
        )
        recorder.recoverFromInterruptedStep('底层运行时进程意外退出，正在自动续接恢复执行')
        await this.evictDriver()
        if (abort.signal.aborted || this.disposed) {
          driver.markCrashRecoveryAbandoned?.(crashedExternalId!, this.session.header.cwd)
          throw err
        }
        recoveryFrom = {
          driver,
          externalId: crashedExternalId!,
          hadPriorEvents: attemptEventCount > 0,
        }
      }
    }
  }

  private async flushSessionBestEffort(): Promise<void> {
    try {
      await this.rootCtx.parallel(scopeTarget(this.session, this.session), 'session/flush', this.session)
    } catch (err) {
      // Non-fatal: turn/end is already appended in-memory; never double-emit turn/end or evict a healthy driver.
      this.rootCtx.logger?.warn?.(
        `[workmate-runtimes] session "${this.id}" flush warning: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  private async ensureDriver(
    activeRuntime: ExternalRuntimeDefinition,
    activeProfile: ExternalRuntimeProfile | undefined,
    model: string,
    reasoningEffort?: string,
    signal?: AbortSignal,
    swarmActive = false,
  ): Promise<{ readonly driver: ExternalRuntimeDriver; readonly freshlyConnected: boolean }> {
    const runtimeKey = activeProfile ? `${activeRuntime.id}#${activeProfile.id}` : activeRuntime.id
    let freshlyConnected = false
    if (!this.driver || this.driverRuntimeKey !== runtimeKey) {
      if (this.driver) {
        await this.driver.close().catch(() => {})
      }
      this.appliedSelectionKey = undefined
      this.driver = activeRuntime.createDriver({
        ctx: this.rootCtx,
        agent: this,
        ...(activeProfile ? { profile: activeProfile } : {}),
      })
      this.driverRuntimeKey = runtimeKey
      freshlyConnected = true
    }
    const bindingDriverKey = activeRuntime.parentRuntimeId ?? activeRuntime.id
    const persistedId =
      readPersistedExternalId(this.session, activeRuntime.id) ??
      (bindingDriverKey !== activeRuntime.id
        ? readPersistedExternalId(this.session, bindingDriverKey)
        : undefined)
    const persistedConnectOptions = readPersistedConnectOptions(this.session)
    const allowRetiringBorrow = persistedConnectOptions?.allowRetiringBorrow === true
    const connectOptions =
      swarmActive || allowRetiringBorrow
        ? {
            ...(swarmActive ? { swarmActive: true } : {}),
            ...(allowRetiringBorrow ? { allowRetiringBorrow: true } : {}),
          }
        : undefined
    const externalId = await this.driver.ensureConnected(
      persistedId,
      model,
      reasoningEffort,
      signal,
      connectOptions,
    )
    if (externalId) {
      this.onExternalBinding?.(externalId, this.id)
    }
    if (externalId && externalId !== persistedId) {
      appendPluginRecord(this.session, EXTERNAL_BINDING_RECORD_TYPE, {
        driver: activeRuntime.id,
        externalId,
      })
    }
    return { driver: this.driver, freshlyConnected }
  }

  private maybeSetSessionTitle(title: string): void {
    const trimmed = title.trim()
    if (!trimmed) return
    const sessionTitleService = this.rootCtx.get('sessionTitle' as never) as
      | { rename?: (session: Session, title: string) => unknown }
      | undefined
    try {
      sessionTitleService?.rename?.(this.session, trimmed)
    } catch {
      // Ignore empty/disposed title rejection.
    }
  }

  private armIdleEviction(): void {
    this.clearIdleTimer()
    if (this.idleEvictMs <= 0 || !this.driver) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      if (this.status === 'idle' && !this.running) {
        void this.evictDriver()
      }
    }, this.idleEvictMs)
    this.idleTimer.unref?.()
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private async evictDriver(): Promise<void> {
    this.clearIdleTimer()
    const drv = this.driver
    this.driver = null
    this.appliedSelectionKey = undefined
    if (drv) {
      await drv.close().catch(() => {})
    }
  }
}
