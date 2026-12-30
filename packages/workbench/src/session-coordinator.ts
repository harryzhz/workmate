import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { appendPluginRecord, type SessionId } from '@deepseek-ai/dsh-session'
import {
  decideLarkRouting,
  expandWorkingDir,
  isNativeThreadRouteKey,
  type InboundLarkMessage,
  type LarkBotConfig,
} from '@workmate/channel-lark'
import { appsMessageOrigin } from './apps/message-origin.js'
import {
  claimDetachedAgentHandle,
  resolveHostAgents,
  stashDetachedAgentHandle,
} from './hot-reload-handoff.js'
import {
  EXTERNAL_CONNECT_OPTIONS_RECORD_TYPE,
  type RuntimeCatalog,
} from './runtime-catalog.js'
import {
  SessionActor,
  type CoalescedTurnSlot,
  type SessionActorState,
} from './session-actor.js'
import {
  classifyResumeError,
  isFallbackToNewSessionAllowed,
  resolveExistingBindingDecision,
  retryResumeOnOwnershipConflict,
  shouldUnbindExistingBinding,
} from './session-resume-policy.js'
import type { LarkBridgeStore } from './store.js'
import type { DeliveredThread } from './storage/runtime-repo.js'
import { LARK_ORIGIN_RECORD_TYPE, type LarkSessionBinding } from './types.js'
import type { WorkspaceGrouping } from './workspace-grouping.js'

export { SessionActor, type CoalescedTurnSlot, type SessionActorState }

export interface AcquireAgentOptions {
  /** Revoked by a topic reset or transfer. It never cancels an already submitted agent turn. */
  readonly admissionSignal?: AbortSignal
  readonly requireOriginalSession?: boolean
  /** Force recovery onto a specific persisted sessionId without implicitly unbinding on config drift. */
  readonly forceResumeSessionId?: string
  /** Optional resolved human-readable sender name for persisting P2P userName metadata. */
  readonly senderName?: string
  /** Optional abort signal propagated to ownership-conflict retry waits. */
  readonly signal?: AbortSignal
  /**
   * When true, skips workspace tree attachment (`workspaces.attachSession`) and
   * `managed_sessions` / route-binding persistence while still instrumenting the live
   * agent and recording `LARK_ORIGIN_RECORD_TYPE` for live Observability attribution.
   */
  readonly ephemeralUntracked?: boolean
  /**
   * Runtime-agnostic hint allowing re-entrant short-lived callers (such as same-host
   * `peer ask`) to borrow a healthy soft-retiring pooled runtime process and fail fast
   * on busy hard-draining entries instead of deadlocking in drain wait.
   */
  readonly allowRetiringBorrow?: boolean
}

export type AgentDecision = Extract<ReturnType<typeof decideLarkRouting>, { action: 'agent' }>

export interface AcquiredAgent {
  readonly agent: Agent
  readonly sessionId: string
  readonly routeKey: string
  readonly isNew: boolean
  readonly disposeAfter: boolean
}

export function bindingHasNativeThread(
  binding: Pick<LarkSessionBinding, 'routeKey' | 'aliasRouteKeys'>,
): boolean {
  if (isNativeThreadRouteKey(binding.routeKey)) return true
  return (binding.aliasRouteKeys ?? []).some((alias) => isNativeThreadRouteKey(alias))
}

export interface SessionCoordinatorHost {
  readonly retireThreadParticipation?: (
    botId: string, chatId: string, routes: ReadonlySet<string>, keepSessionId: string,
  ) => boolean
  readonly hasPendingQuestion?: (sessionId: string) => boolean
  readonly cancelQuestions?: (sessionId: string) => void
  readonly ctx: Context
  readonly dataDir?: string
  readonly store: LarkBridgeStore
  readonly runtimes: RuntimeCatalog
  readonly workspaces: WorkspaceGrouping
  readonly instrumentAgent: (agent: Agent) => void
  readonly disposeReminderHandle: (sessionId: string) => Promise<void>
}

export class SessionCoordinator {
  private readonly actors = new Map<string, SessionActor>()
  private readonly pendingAcquires = new Map<string, Set<() => void>>()
  /** Agents observed as registered in host `agents.get(sessionId)` so eviction can be detected accurately. */
  private readonly registryTrackedAgents = new WeakSet<Agent>()
  /** Live in-flight (queued + active) turn counts per sessionId. */
  readonly inFlightTurns = new Map<string, number>()

  constructor(private readonly host: SessionCoordinatorHost) {}

  getActor(sessionId: string): SessionActor | undefined {
    return this.actors.get(sessionId)
  }

  getActorState(sessionId: string): SessionActorState | undefined {
    return this.actors.get(sessionId)?.state
  }

  getRuntimeConcurrencyStats(): { readonly activeActors: number; readonly queuedTurns: number } {
    let activeActors = 0
    let queuedTurns = 0
    for (const actor of this.actors.values()) {
      if (actor.isBusy) activeActors += 1
      if (actor.pendingCount > 1) queuedTurns += actor.pendingCount - 1
    }
    return { activeActors, queuedTurns }
  }

  listBusySessionIds(): Set<string> {
    const busy = new Set<string>()
    for (const [sessionId, count] of this.inFlightTurns.entries()) {
      if (count > 0) busy.add(sessionId)
    }
    for (const actor of this.actors.values()) {
      if (actor.isBusy) busy.add(actor.sessionId)
    }
    return busy
  }

  markTurnRegistered(sessionId: string): void {
    const actor = this.ensureActor(sessionId, 'idle')
    actor.pendingCount += 1
    this.inFlightTurns.set(sessionId, actor.pendingCount)
  }

  markTurnFinished(sessionId: string): boolean {
    const actor = this.actors.get(sessionId)
    if (!actor) {
      const next = (this.inFlightTurns.get(sessionId) ?? 1) - 1
      if (next <= 0) {
        this.inFlightTurns.delete(sessionId)
        return false
      }
      this.inFlightTurns.set(sessionId, next)
      return true
    }
    actor.pendingCount = Math.max(0, actor.pendingCount - 1)
    if (actor.pendingCount === 0) {
      this.inFlightTurns.delete(sessionId)
      if (actor.state === 'running') {
        actor.state = 'idle'
      }
      return false
    }
    this.inFlightTurns.set(sessionId, actor.pendingCount)
    return true
  }

  async acquireTurnSlot(
    sessionId: string,
    signal: AbortSignal,
    isAborted: () => boolean,
  ): Promise<(() => void) | undefined> {
    const actor = this.ensureActor(sessionId, 'idle')
    return actor.acquireTurnSlot(signal, isAborted)
  }

  async acquireCoalescedTurnSlot<T>(
    sessionId: string,
    item: T,
    options: {
      readonly coalesce: boolean
      readonly coalesceGroupKey?: string
      readonly signal: AbortSignal
      readonly itemSignal?: AbortSignal
      readonly isAborted: () => boolean
      readonly onLeaderRegistered?: () => void
    },
  ): Promise<
    | { readonly role: 'aborted'; readonly orphanedItems: readonly T[] }
    | { readonly role: 'follower' }
    | {
        readonly role: 'leader'
        readonly items: readonly T[]
        readonly abandonedItems?: readonly T[]
        readonly release: () => void
        readonly finishBatch: () => void
      }
  > {
    const actor = this.ensureActor(sessionId, 'idle')
    return actor.acquireCoalescedTurnSlot(item, options)
  }

  async acquireAgent(
    bot: LarkBotConfig,
    msg: InboundLarkMessage,
    decision: AgentDecision,
    options?: AcquireAgentOptions,
  ): Promise<AcquiredAgent> {
    const reuseSession = decision.sessionMode !== 'per_message'
    if (!reuseSession && !options?.forceResumeSessionId) {
      return this.acquireAgentUnlocked(bot, msg, decision, false, options)
    }

    const admission = options?.admissionSignal
    while (true) {
      admission?.throwIfAborted()
      const lockKey =
        options?.forceResumeSessionId
          ? `session:${options.forceResumeSessionId}`
          : (this.host.store.getBinding(decision.routeKey)?.routeKey ?? decision.routeKey)
      const inflight = this.pendingAcquires.get(lockKey)
      if (inflight) {
        await new Promise<void>(resolve => {
          const wake = () => {
            inflight.delete(wake)
            admission?.removeEventListener('abort', wake)
            resolve()
          }
          inflight.add(wake)
          admission?.addEventListener('abort', wake, { once: true })
        })
        continue
      }
      // A reset can release the route before a slow host create/resume returns.
      // Its old finally must never unlock a later acquisition of the same key.
      const pending = new Set<() => void>()
      const release = () => {
        if (this.pendingAcquires.get(lockKey) !== pending) return
        this.pendingAcquires.delete(lockKey)
        for (const wake of pending) wake()
      }
      this.pendingAcquires.set(lockKey, pending)
      admission?.addEventListener('abort', release, { once: true })
      try {
        return await this.acquireAgentUnlocked(bot, msg, decision, reuseSession, options)
      } finally {
        admission?.removeEventListener('abort', release)
        release()
      }
    }
  }

  async unbindRoute(
    routeKey: string,
    options: { archive?: boolean; finishRunning?: boolean } = {},
  ): Promise<boolean> {
    const removed = this.host.store.deleteBinding(routeKey)
    if (!removed) return false
    this.host.cancelQuestions?.(removed.sessionId)
    const actor = this.actors.get(removed.sessionId)
    if (options.finishRunning && options.archive && actor && actor.pendingCount > 0) {
      actor.archiveWhenIdle = true
      return true
    }
    await this.closeSessionActor(removed.sessionId, Boolean(options.archive))
    return true
  }

  async replaceRouteBinding(next: LarkSessionBinding, deliveredMessageId?: string, thread?: DeliveredThread): Promise<void> {
    if (thread && deliveredMessageId) {
      const { routes, displaced } = this.host.store.takeOverThread(next, deliveredMessageId, thread)
      this.host.retireThreadParticipation?.(next.botId, next.chatId, routes, next.sessionId)
      for (const id of displaced) {
        if (this.host.store.getBindingBySessionId(id)) continue
        this.host.cancelQuestions?.(id)
        if (!this.inFlightTurns.has(id)) await this.closeSessionActor(id, false)
      }
      return
    }
    const prev = this.host.store.getBinding(next.routeKey)
    this.host.store.upsertBinding(next, deliveredMessageId)
    if (prev && prev.sessionId !== next.sessionId) this.host.cancelQuestions?.(prev.sessionId)
    if (
      prev &&
      prev.routeKey === next.routeKey &&
      prev.sessionId !== next.sessionId &&
      (this.inFlightTurns.get(prev.sessionId) ?? 0) === 0
    ) {
      await this.closeSessionActor(prev.sessionId, false)
    }
  }

  async disposeEphemeral(
    sessionId: string,
    routeKey: string,
    options: { readonly archive: boolean },
  ): Promise<void> {
    if ((this.inFlightTurns.get(sessionId) ?? 0) > 0 || this.host.hasPendingQuestion?.(sessionId)) return
    if (this.host.store.getBinding(routeKey)?.sessionId === sessionId) {
      this.host.store.deleteBinding(routeKey)
    }
    await this.closeSessionActor(sessionId, options.archive || !!this.actors.get(sessionId)?.archiveWhenIdle)
  }

  async archiveManagedSession(sessionId: string): Promise<boolean> {
    this.host.cancelQuestions?.(sessionId)
    await this.host.disposeReminderHandle(sessionId).catch(() => {})
    const archived = await this.host.workspaces.archiveSession(sessionId)
    this.host.store.markSessionArchived(sessionId)
    const actor = this.actors.get(sessionId)
    if (actor) {
      actor.state = 'archived'
      this.actors.delete(sessionId)
    }
    return archived
  }

  async sweepIdleBindings(now = Date.now()): Promise<number> {
    let archivedCount = 0

    for (const binding of this.host.store.listBindings()) {
      if (this.host.hasPendingQuestion?.(binding.sessionId)) continue
      if (!binding.idleCloseMs || now - binding.lastActivityMs < binding.idleCloseMs) continue
      const actor = this.actors.get(binding.sessionId)
      // Actor invariant: never idle-archive a creating/running/queued session.
      if (actor?.isBusy || (this.inFlightTurns.get(binding.sessionId) ?? 0) > 0) continue

      const unbound = await this.unbindRoute(binding.routeKey, { archive: true })
      if (!unbound) continue
      archivedCount += 1
      if (this.host.store.isOpen === false) return archivedCount
      this.host.store.recordEvent({
        botId: binding.botId,
        chatId: binding.chatId,
        routeKey: binding.routeKey,
        sessionId: binding.sessionId,
        kind: 'lifecycle',
        summary: '会话空闲超时，已自动归档',
      })
    }

    const activeBoundSessionIds = new Set(this.host.store.listBindings().map((b) => b.sessionId))
    for (const ms of this.host.store.listExpiredManagedSessions(now)) {
      if (activeBoundSessionIds.has(ms.sessionId) || this.host.hasPendingQuestion?.(ms.sessionId)) continue
      const actor = this.actors.get(ms.sessionId)
      if (actor?.isBusy || (this.inFlightTurns.get(ms.sessionId) ?? 0) > 0) continue

      const didArchive = await this.archiveManagedSession(ms.sessionId)
      if (didArchive) {
        archivedCount += 1
        if (this.host.store.isOpen === false) return archivedCount
        this.host.store.recordEvent({
          botId: ms.botId,
          chatId: ms.chatId,
          ...(ms.routeKey ? { routeKey: ms.routeKey } : {}),
          sessionId: ms.sessionId,
          kind: 'lifecycle',
          summary: '过期会话已自动归档',
        })
      }
    }

    return archivedCount
  }

  async disposeAll(options: { readonly preserveActiveForHotReload?: boolean } = {}): Promise<number> {
    const preserve = Boolean(options.preserveActiveForHotReload)
    const dataDirKey = this.host.dataDir ?? ''
    const actors = [...this.actors.values()]
    const prevInFlight = new Map(this.inFlightTurns)
    this.actors.clear()
    this.inFlightTurns.clear()
    let preservedCount = 0
    await Promise.all(
      actors.map(async (actor) => {
        const wasBusy =
          actor.state === 'running' ||
          actor.pendingCount > 0 ||
          (prevInFlight.get(actor.sessionId) ?? 0) > 0 ||
          actor.handle?.agent?.status === 'running'
        actor.state = 'closing'
        actor.abortWaitingBatch()
        const handle = actor.handle
        actor.handle = undefined
        if (handle) {
          if (preserve && wasBusy) {
            stashDetachedAgentHandle(dataDirKey, actor.sessionId, handle)
            preservedCount += 1
          } else {
            await handle.dispose().catch(() => {})
          }
        }
        actor.state = 'archived'
      }),
    )
    return preservedCount
  }

  /**
   * Adopts an existing host-owned `AgentHandle` (for example, a proactive reminder
   * session that was bound to a Feishu group thread after card delivery) so hot-reload
   * preservation and idle archival manage its lifecycle from one authoritative place.
   */
  adoptSessionHandle(sessionId: string, handle: AgentHandle): void {
    const actor = this.ensureActor(sessionId, 'idle')
    if (actor.handle && actor.handle !== handle) {
      return
    }
    actor.handle = handle
    this.trackIfRegistered(sessionId, handle.agent)
    this.host.instrumentAgent(handle.agent)
  }

  /**
   * Returns false when an agent has been marked disposed (e.g. a legacy pre-reload
   * bundle tearing down asynchronously before host registry detach) or was previously
   * registered in the host `agents` registry and has since been detached/evicted.
   */
  isAgentLive(sessionId: string, agent: Agent): boolean {
    if ((agent as { readonly disposed?: unknown }).disposed === true) {
      return false
    }
    if (!this.registryTrackedAgents.has(agent)) return true
    const sid = brandString<SessionId>(sessionId)
    const hostAgents = resolveHostAgents(this.host.ctx)
    const live = hostAgents.get?.(sid) ?? this.host.ctx.agents?.get?.(sid)
    return live === agent
  }

  private trackIfRegistered(sessionId: string, agent: Agent): void {
    const sid = brandString<SessionId>(sessionId)
    const hostAgents = resolveHostAgents(this.host.ctx)
    const live = hostAgents.get?.(sid) ?? this.host.ctx.agents?.get?.(sid)
    if (live === agent) {
      this.registryTrackedAgents.add(agent)
    }
  }

  /**
   * Reclaim a live host agent (and its stashed `AgentHandle`, if any) after a seamless
   * `workmate` hot-reload without creating or restarting the agent.
   */
  reclaimLiveAgent(sessionId: string): Agent | undefined {
    const dataDirKey = this.host.dataDir ?? ''
    const stashed = claimDetachedAgentHandle(dataDirKey, sessionId)
    const sid = brandString<SessionId>(sessionId)
    const hostAgents = resolveHostAgents(this.host.ctx)
    const rawLive = hostAgents.get?.(sid) ?? this.host.ctx.agents?.get?.(sid)
    const live =
      rawLive && (rawLive as { readonly disposed?: unknown }).disposed !== true
        ? rawLive
        : undefined
    if (!live) {
      if (stashed) {
        void stashed.dispose().catch(() => {})
      }
      return undefined
    }
    const actor = this.ensureActor(sessionId, 'idle')
    if (stashed) {
      if (stashed.agent === live && !actor.handle) {
        actor.handle = stashed
      } else if (stashed.agent !== live) {
        void stashed.dispose().catch(() => {})
      }
    }
    this.registryTrackedAgents.add(live)
    this.host.instrumentAgent(live)
    return live
  }

  private ensureActor(sessionId: string, initialState: SessionActorState): SessionActor {
    let actor = this.actors.get(sessionId)
    if (!actor || actor.isTerminated) {
      actor = new SessionActor(sessionId)
      actor.state = initialState
      this.actors.set(sessionId, actor)
    }
    return actor
  }

  private async closeSessionActor(sessionId: string, archive: boolean): Promise<void> {
    const actor = this.actors.get(sessionId)
    if (!actor) {
      if (archive) await this.archiveManagedSession(sessionId)
      return
    }
    if (actor.state === 'archived') return
    actor.state = 'closing'
    actor.abortWaitingBatch()
    const handle = actor.handle
    actor.handle = undefined
    if (handle) {
      await handle.dispose().catch(() => {})
    }
    if (archive) {
      await this.archiveManagedSession(sessionId)
    } else {
      actor.state = 'archived'
      if (this.actors.get(sessionId) === actor) this.actors.delete(sessionId)
    }
  }

  private async acquireAgentUnlocked(
    bot: LarkBotConfig,
    msg: InboundLarkMessage,
    decision: AgentDecision,
    reuseSession: boolean,
    options?: AcquireAgentOptions,
  ): Promise<AcquiredAgent> {
    const admission = options?.admissionSignal
    admission?.throwIfAborted()
    const forceSessionId = options?.forceResumeSessionId?.trim() || undefined
    const isRecovery = Boolean(forceSessionId)
    const directBinding = reuseSession ? this.host.store.getBinding(decision.routeKey) : undefined
    const existing =
      (forceSessionId
        ? (directBinding?.sessionId === forceSessionId
            ? directBinding
            : this.host.store.listBindings().find((b) => b.sessionId === forceSessionId))
        : directBinding) ?? undefined

    if (options?.requireOriginalSession && (!forceSessionId || (reuseSession && directBinding?.sessionId !== forceSessionId))) {
      throw new Error('提问所属会话已切换')
    }
    if (existing) {
      const existingActor = this.actors.get(existing.sessionId)
      const targetCwd = expandWorkingDir(decision.workingDir) || decision.workingDir
      const existingCwd = expandWorkingDir(existing.workingDir) || existing.workingDir
      const isBusy =
        Boolean(existingActor?.isBusy) || (this.inFlightTurns.get(existing.sessionId) ?? 0) > 0
      if (
        shouldUnbindExistingBinding({
          isTerminated: Boolean(existingActor?.isTerminated),
          isBusy,
          isRecovery,
          existingCwd,
          targetCwd,
        })
      ) {
        await this.unbindRoute(existing.routeKey, { archive: false })
      } else {
        const resumeDecision = resolveExistingBindingDecision(decision, existing)
        const cleanSenderName = options?.senderName?.trim()
        const bindingForResume =
          (existing.chatType === 'p2p' || existing.trigger === 'p2p') &&
          !existing.userName &&
          cleanSenderName &&
          cleanSenderName !== existing.userOpenId
            ? { ...existing, userName: cleanSenderName }
            : existing
        if (bindingForResume !== existing) {
          this.host.store.upsertBinding(bindingForResume)
        }
        const resumed = await this.resumeAgent(bot, bindingForResume, resumeDecision, {
          signal: options?.signal,
          admissionSignal: admission,
        })
        if (resumed) return resumed
      }
    } else if (forceSessionId) {
      const syntheticBinding = this.createBinding(
        bot,
        msg,
        decision,
        forceSessionId,
        expandWorkingDir(decision.workingDir) || decision.workingDir,
        options?.senderName,
      )
      const resumed = await this.resumeAgent(bot, syntheticBinding, decision, {
        signal: options?.signal,
        admissionSignal: admission,
        syntheticBinding: true,
        restoreBindingOnSuccess: reuseSession && !options?.ephemeralUntracked,
        ...(options?.ephemeralUntracked ? { ephemeralUntracked: true } : {}),
      })
      if (resumed) return resumed
    }

    admission?.throwIfAborted()
    if (options?.requireOriginalSession) throw new Error('无法恢复原提问会话，已阻止创建新会话')
    const sessionId = brandString<SessionId>(`session-${randomUUID()}`)
    const actor = new SessionActor(sessionId)
    actor.state = 'creating'
    this.actors.set(sessionId, actor)

    let handle: AgentHandle | undefined
    let attached = false
    try {
      const launch = await this.host.runtimes.resolveAgentLaunch({
        agentPreset: decision.agentPreset,
        ...(decision.runtimeProfileId ? { runtimeProfileId: decision.runtimeProfileId } : {}),
        ...(bot.provider ? { explicitProvider: bot.provider } : {}),
        ...(decision.model ? { explicitModel: decision.model } : {}),
        ...(decision.reasoningEffort ? { explicitReasoningEffort: decision.reasoningEffort } : {}),
        requireNativeModel: true,
      })
      const resolvedCwd = expandWorkingDir(decision.workingDir) || decision.workingDir
      const hostAgents = resolveHostAgents(this.host.ctx)
      admission?.throwIfAborted()
      handle = await hostAgents.create({
        sessionId,
        meta: { cwd: resolvedCwd, agentPreset: decision.agentPreset },
        agentOptions: {
          ...(launch.provider ? { provider: launch.provider } : {}),
          ...(launch.model ? { model: launch.model } : {}),
          ...(launch.reasoningEffort ? { reasoningEffort: launch.reasoningEffort } : {}),
        },
        setup: async (agentCtx, agent) => {
          await launch.mountPreset(agentCtx, agent)
          if (options?.allowRetiringBorrow === true || options?.ephemeralUntracked === true) {
            appendPluginRecord(agent.session, EXTERNAL_CONNECT_OPTIONS_RECORD_TYPE, {
              allowRetiringBorrow: true,
            })
          }
          const isP2p = msg.chatType === 'p2p'
          const replyAnchor = msg.threadId
            ? (msg.rootId ?? (msg.threadId.startsWith('om_') ? msg.threadId : undefined) ?? msg.messageId)
            : decision.replyMode === 'new-topic'
              ? msg.messageId
              : (msg.rootId ?? msg.messageId)
          const cleanSenderName = options?.senderName?.trim()
          const p2pUserName =
            isP2p && cleanSenderName && cleanSenderName !== msg.senderOpenId
              ? cleanSenderName
              : undefined
          appendPluginRecord(agent.session, LARK_ORIGIN_RECORD_TYPE, {
            botId: bot.id,
            botName: bot.name,
            larkAppId: bot.larkAppId,
            chatType: isP2p ? 'p2p' : 'group',
            chatId: msg.chatId,
            ...(decision.chatName ? { chatName: decision.chatName } : {}),
            ...(!isP2p && decision.replyMode !== 'chat' ? { replyToMessageId: replyAnchor } : {}),
            ...(isP2p && msg.senderOpenId ? { userOpenId: msg.senderOpenId } : {}),
            ...(p2pUserName ? { userName: p2pUserName } : {}),
            workspaceName: decision.workspaceName,
            routeKey: decision.routeKey,
            trigger: decision.trigger,
            ...(decision.listenerName ? { listenerName: decision.listenerName } : {}),
          })
        },
      })
      admission?.throwIfAborted()
      const ephemeralUntracked = options?.ephemeralUntracked === true
      this.host.instrumentAgent(handle.agent)
      this.trackIfRegistered(sessionId, handle.agent)
      if (!ephemeralUntracked) {
        await this.host.workspaces.attachSession(resolvedCwd, decision.workspaceName, sessionId)
        attached = true
        admission?.throwIfAborted()
      }
      actor.handle = handle
      actor.state = 'idle'

      if (!ephemeralUntracked) {
        const now = Date.now()
        const idleCloseMs = decision.idleCloseMs
        this.host.store.upsertManagedSession({
          sessionId,
          botId: bot.id,
          chatId: msg.chatId,
          routeKey: decision.routeKey,
          trigger: decision.trigger,
          createdAtMs: now,
          lastActivityMs: now,
          ...(idleCloseMs ? { idleCloseMs } : {}),
        }, reuseSession ? undefined : appsMessageOrigin(bot, msg, decision, this.host.store))
        if (reuseSession) {
          this.host.store.upsertBinding(
            this.createBinding(bot, msg, decision, sessionId, resolvedCwd, options?.senderName),
          )
        }
      }
      return {
        agent: handle.agent,
        sessionId,
        routeKey: decision.routeKey,
        isNew: true,
        disposeAfter: !reuseSession,
      }
    } catch (err) {
      actor.state = 'archived'
      if (this.actors.get(sessionId) === actor) this.actors.delete(sessionId)
      if (handle) await handle.dispose()
      if (attached && admission?.aborted) await this.host.workspaces.archiveSession(sessionId)
      admission?.throwIfAborted()
      throw err
    }
  }

  private async resumeAgent(
    bot: LarkBotConfig,
    binding: LarkSessionBinding,
    decision: AgentDecision,
    options: {
      readonly signal?: AbortSignal
      readonly admissionSignal?: AbortSignal
      readonly syntheticBinding?: boolean
      readonly restoreBindingOnSuccess?: boolean
      readonly ephemeralUntracked?: boolean
    } = {},
  ): Promise<AcquiredAgent | undefined> {
    const sessionId = brandString<SessionId>(binding.sessionId)
    const admission = options.admissionSignal
    const launch = await this.host.runtimes.resolveAgentLaunch({
      agentPreset: decision.agentPreset,
      ...(decision.runtimeProfileId ? { runtimeProfileId: decision.runtimeProfileId } : {}),
      ...(bot.provider ? { explicitProvider: bot.provider } : {}),
      ...(decision.model ? { explicitModel: decision.model } : {}),
      ...(decision.reasoningEffort ? { explicitReasoningEffort: decision.reasoningEffort } : {}),
      requireNativeModel: true,
    }).catch(err => {
      admission?.throwIfAborted()
      throw err
    })
    admission?.throwIfAborted()
    const actor = this.ensureActor(binding.sessionId, 'idle')
    const hostAgents = resolveHostAgents(this.host.ctx)
    const lookupLiveAgent = (): Agent | undefined => {
      const reclaimedHandle = !actor.handle
        ? claimDetachedAgentHandle(this.host.dataDir ?? '', binding.sessionId)
        : undefined
      const rawLive = hostAgents.get?.(sessionId) ?? this.host.ctx.agents?.get?.(sessionId)
      const live =
        rawLive && (rawLive as { readonly disposed?: unknown }).disposed !== true
          ? rawLive
          : undefined
      if (reclaimedHandle) {
        if (live && reclaimedHandle.agent === live) {
          actor.handle = reclaimedHandle
        } else {
          // Stashed handle's backing agent was already evicted (e.g. post-reload upgrade
          // recycle); discard the stale handle so cold resume creates a fresh session.
          void reclaimedHandle.dispose().catch(() => {})
        }
      }
      if (!live && actor.handle) {
        // Handle's backing agent was evicted from host registry; clear stale ref so cold resume runs.
        actor.handle = undefined
      }
      if (live) {
        this.registryTrackedAgents.add(live)
      }
      return live
    }

    const forgetActor = () => {
      if (!actor.archiveWhenIdle && this.actors.get(sessionId) === actor) this.actors.delete(sessionId)
    }
    const dropUnavailableBinding = () => {
      actor.state = 'archived'
      forgetActor()
      admission?.throwIfAborted()
      if (options.syntheticBinding) return
      const current = this.host.store.getBinding(binding.routeKey)
      if (current?.routeKey === binding.routeKey && current.sessionId === sessionId) {
        this.host.store.deleteBinding(binding.routeKey)
      }
    }
    let opened: AgentHandle | undefined
    const coldResumeAgent = async (): Promise<Agent | undefined> => {
      admission?.throwIfAborted()
      if (typeof hostAgents.resume !== 'function') {
        dropUnavailableBinding()
        return undefined
      }
      actor.state = 'creating'
      try {
        const agentOptions = {
          ...(launch.provider ? { provider: launch.provider } : {}),
          ...(launch.model ? { model: launch.model } : {}),
          ...(launch.reasoningEffort ? { reasoningEffort: launch.reasoningEffort } : {}),
        }
        const resumedOrLive = await retryResumeOnOwnershipConflict(
          async () => {
            admission?.throwIfAborted()
            const liveNow = lookupLiveAgent()
            if (liveNow) return { agent: liveNow, handle: actor.handle }
            const handle = await hostAgents.resume(
              launch.isExternal
                ? {
                    resumeSessionId: sessionId,
                    ...(Object.keys(agentOptions).length > 0 ? { agentOptions } : {}),
                  }
                : {
                    resumeSessionId: sessionId,
                    agentOptions,
                    setup: async (agentCtx) => {
                      await launch.mountPreset(agentCtx)
                    },
                  },
            )
            opened = handle
            return { agent: handle.agent, handle }
          },
          {
            signal: options.signal && admission ? AbortSignal.any([options.signal, admission]) : admission ?? options.signal,
            onRetry: (attempt, delayMs) => {
              this.host.ctx.logger.warn(
                `[workmate] session "${binding.sessionId}" write handle still owned during resume; retry #${attempt} in ${delayMs}ms`,
              )
            },
          },
        )
        admission?.throwIfAborted()
        if (resumedOrLive.handle) {
          actor.handle = resumedOrLive.handle
        }
        actor.state = 'idle'
        this.trackIfRegistered(binding.sessionId, resumedOrLive.agent)
        return resumedOrLive.agent
      } catch (err) {
        if (admission?.aborted) {
          forgetActor()
          if (opened) await opened.dispose()
          admission.throwIfAborted()
        }
        const errorKind = classifyResumeError(err)
        const errMsg = err instanceof Error ? err.message : String(err)
        if (isFallbackToNewSessionAllowed(errorKind)) {
          dropUnavailableBinding()
          this.host.ctx.logger.warn(
            `[workmate] session "${binding.sessionId}" cannot be resumed (${errorKind}: ${errMsg}); falling back to new session`,
          )
          this.host.store.recordEvent({
            botId: binding.botId,
            chatId: binding.chatId,
            routeKey: binding.routeKey,
            sessionId: binding.sessionId,
            kind: 'lifecycle',
            summary:
              errorKind === 'corrupted'
                ? '原会话持久化日志损坏，已回退新建会话'
                : '原会话持久化记录已不存在，已回退新建会话',
          })
          return undefined
        }
        // Ownership conflict (after retries) or transient failure: keep route binding intact
        // instead of silently abandoning conversation context and creating a brand-new session.
        actor.state = 'idle'
        if (!actor.handle && actor.pendingCount === 0) {
          forgetActor()
        }
        this.host.ctx.logger.warn(
          `[workmate] session "${binding.sessionId}" resume failed (${errorKind}: ${errMsg}); preserving route binding`,
        )
        throw err
      }
    }

    let agent = lookupLiveAgent()
    const reusedInitiallyLive = Boolean(agent)
    if (!agent) {
      agent = await coldResumeAgent()
      if (!agent) return undefined
    }
    const discardResume = async (reason: unknown): Promise<never> => {
      // Dispose only a handle opened by this attempt. A live agent can be finishing other work.
      if (opened && actor.handle === opened) {
        actor.handle = undefined
        forgetActor()
        await opened.dispose()
      }
      throw reason
    }
    if (admission?.aborted) return discardResume(admission.reason)

    const modelChanged = (binding.model ?? '') !== (decision.model ?? '')
    const effortChanged = (binding.reasoningEffort ?? '') !== (decision.reasoningEffort ?? '')
    const currentSel = agent.model?.current?.()
    const baseRuntimeProvider = this.host.runtimes.providerFor(decision.agentPreset)
    const expectedProvider =
      launch.provider ??
      baseRuntimeProvider ??
      bot.provider
    const legacyBaseProviderMigration = Boolean(
      !modelChanged &&
        !effortChanged &&
        currentSel?.model &&
        baseRuntimeProvider &&
        expectedProvider &&
        expectedProvider !== baseRuntimeProvider &&
        currentSel.provider === baseRuntimeProvider,
    )
    const selectionMissingOrMismatched =
      !currentSel || Boolean(expectedProvider && currentSel.provider !== expectedProvider)

    const updateSelection = modelChanged || effortChanged
    const canSelect = Boolean(agent.model?.select)
    if ((updateSelection || selectionMissingOrMismatched) && canSelect) {
      const provider =
        (selectionMissingOrMismatched ? expectedProvider : currentSel?.provider) ??
        expectedProvider
      const targetModel = legacyBaseProviderMigration
        ? currentSel!.model
        : (decision.model ?? launch.model ?? currentSel?.model)
      const targetEffort = legacyBaseProviderMigration
        ? (currentSel!.reasoningEffort ? String(currentSel!.reasoningEffort) : undefined)
        : (decision.reasoningEffort ?? launch.reasoningEffort)
      if (provider && targetModel) {
        try {
          agent.model.select({
            provider,
            model: targetModel,
            ...(targetEffort
              ? { reasoningEffort: brandString<ReasoningEffortId>(targetEffort) }
              : {}),
          })
        } catch {
          // Ignore if native adapter does not support runtime hot-select.
        }
      }
    }

    this.host.instrumentAgent(agent)
    if (!options.ephemeralUntracked) {
      try {
        await this.host.workspaces.attachSession(decision.workingDir, decision.workspaceName, binding.sessionId)
      } catch (err) {
        if (admission?.aborted) return discardResume(admission.reason)
        throw err
      }
      if (admission?.aborted) return discardResume(admission.reason)
    }
    if (reusedInitiallyLive && !this.isAgentLive(binding.sessionId, agent)) {
      actor.handle = undefined
      const recovered = await coldResumeAgent()
      if (!recovered) return undefined
      if (admission?.aborted) return discardResume(admission.reason)
      agent = recovered
      this.host.instrumentAgent(agent)
    }
    if (options.syntheticBinding && options.restoreBindingOnSuccess) {
      this.host.store.upsertBinding(binding)
    } else if (!options.syntheticBinding && updateSelection && canSelect) {
      this.host.store.upsertBinding({ ...binding, model: decision.model, reasoningEffort: decision.reasoningEffort })
    }
    return {
      agent,
      sessionId: binding.sessionId,
      routeKey: binding.routeKey,
      isNew: false,
      disposeAfter: Boolean(options.syntheticBinding && !options.restoreBindingOnSuccess),
    }
  }

  private createBinding(
    bot: LarkBotConfig,
    msg: InboundLarkMessage,
    decision: AgentDecision,
    sessionId: string,
    workingDir: string,
    senderName?: string,
  ): LarkSessionBinding {
    const now = Date.now()
    const isP2p = msg.chatType === 'p2p'
    const cleanSenderName = senderName?.trim()
    const p2pUserName =
      isP2p && cleanSenderName && cleanSenderName !== msg.senderOpenId ? cleanSenderName : undefined
    return {
      routeKey: decision.routeKey,
      botId: bot.id,
      botName: bot.name,
      larkAppId: bot.larkAppId,
      chatType: isP2p ? 'p2p' : 'group',
      chatId: msg.chatId,
      ...(decision.chatName ? { chatName: decision.chatName } : {}),
      ...(isP2p && msg.senderOpenId ? { userOpenId: msg.senderOpenId } : {}),
      ...(p2pUserName ? { userName: p2pUserName } : {}),
      workspaceName: decision.workspaceName,
      sessionId,
      agentPreset: decision.agentPreset,
      ...(decision.runtimeProfileId ? { runtimeProfileId: decision.runtimeProfileId } : {}),
      ...(decision.model ? { model: decision.model } : {}),
      ...(decision.reasoningEffort ? { reasoningEffort: decision.reasoningEffort } : {}),
      ...(decision.runtimePinned ? { runtimePinned: true } : {}),
      ...(decision.routedTier ? { routedTier: decision.routedTier } : {}),
      workingDir,
      trigger: decision.trigger,
      ...(decision.listenerName ? { listenerName: decision.listenerName } : {}),
      hasReplied: decision.trigger !== 'listener',
      createdAtMs: now,
      lastActivityMs: now,
      ...(decision.idleCloseMs ? { idleCloseMs: decision.idleCloseMs } : {}),
    }
  }
}
