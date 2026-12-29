import type {
  ActiveTurnSummary,
  BridgeLifecyclePhase,
  BridgeLifecycleStatus,
} from '../types.js'

/** Races shutdown cleanup work against a bounded grace budget with an unref'd timer. */
export async function withShutdownBudget(work: Promise<unknown>, budgetMs: number): Promise<void> {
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

/** Start every gate synchronously and wait for late failures before changing direction. */
export async function runDrainActions(
  actions: readonly (() => void | Promise<void>)[],
  message: string,
): Promise<void> {
  const results = await Promise.allSettled(actions.map(async (action) => action()))
  const errors = results.flatMap((result) => result.status === 'rejected' ? [result.reason] : [])
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) throw new AggregateError(errors, message)
}

export interface BridgeDrainControllerHost {
  readonly isDisposed: () => boolean
  readonly isStoreOpen: () => boolean
  readonly listActiveTurnSummaries: () => readonly ActiveTurnSummary[]
  readonly getActiveTurnsCount: () => number
  readonly getActiveTriageCount: () => number
  readonly getActiveRemindersCount: () => number
  readonly getActiveDreamingCount: () => number
  readonly countPendingTurns: () => number
  readonly pauseWorkloads: () => Promise<void>
  readonly resumeWorkloads: () => Promise<void>
  readonly recordLifecycleEvent: (summary: string) => void
}

/**
 * Owns graceful maintenance drain state, quiescence waiter notifications, and
 * lifecycle status snapshots for `LarkBridgeManager`.
 */
export class BridgeDrainController {
  private readonly drainWaiters = new Set<() => void>()
  readonly startedAtMs = Date.now()
  private currentPhase: BridgeLifecyclePhase = 'starting'
  private drainRequestedAtMs?: number
  private drainReason?: string
  private updateId?: string
  private swapCommitted = false
  private pausing?: Promise<void>
  private resuming?: Promise<void>

  constructor(private readonly host: BridgeDrainControllerHost) {}

  get phase(): BridgeLifecyclePhase {
    return this.currentPhase
  }

  setPhase(phase: BridgeLifecyclePhase): void {
    this.currentPhase = phase
  }

  isDrainingOrStopping(): boolean {
    return this.currentPhase === 'draining' || this.currentPhase === 'stopping'
  }

  getLifecycleStatus(): BridgeLifecycleStatus {
    const activeTurns = this.host.listActiveTurnSummaries()
    const activeTurnsCount = this.host.getActiveTurnsCount()
    const activeTriageCount = this.host.getActiveTriageCount()
    const activeRemindersCount = this.host.getActiveRemindersCount()
    const activeDreamingCount = this.host.getActiveDreamingCount()
    const totalInFlight =
      activeTurnsCount + activeTriageCount + activeRemindersCount + activeDreamingCount
    const persistedPendingTurns = this.host.isStoreOpen() ? this.host.countPendingTurns() : 0
    return {
      phase: this.currentPhase,
      draining: this.currentPhase === 'draining',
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
   * Enters graceful maintenance drain: pauses inbound intake and background
   * dispatches while keeping REST clients alive so in-flight turns finish cleanly.
   */
  async beginDrain(
    options: { readonly reason?: string; readonly updateId?: string } = {},
  ): Promise<BridgeLifecycleStatus> {
    if (this.host.isDisposed()) return this.getLifecycleStatus()
    if (this.resuming || this.updateId || (options.updateId && this.currentPhase !== 'running')) {
      throw new Error('服务正在维护或恢复接入，请稍后重试')
    }
    if (this.currentPhase === 'draining') {
      if (this.pausing) await this.pausing
      return this.getLifecycleStatus()
    }
    this.currentPhase = 'draining'
    this.updateId = options.updateId
    this.drainRequestedAtMs = Date.now()
    this.drainReason = options.reason?.trim() || 'operator_drain'
    try {
      this.pausing = this.host.pauseWorkloads()
      await this.pausing
    } catch (error) {
      // Operator drains have no update pipeline to roll back a partial pause.
      if (options.updateId) throw error
      try {
        await this.cancelDrain()
      } catch (recoveryError) {
        throw new AggregateError([error, recoveryError], '暂停失败，且未能完全恢复接入')
      }
      throw error
    } finally {
      this.pausing = undefined
    }
    if (this.currentPhase !== 'draining' || this.updateId !== options.updateId) {
      throw new Error('排空已取消，请稍后重试')
    }
    this.host.recordLifecycleEvent(
      `已进入优雅排空模式（停止接入新消息，等待在途任务完成：${this.drainReason}）`,
    )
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
        if (this.host.isDisposed() || this.getLifecycleStatus().drained) {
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

  /** Once removal starts only the owning update may reopen the old instance. */
  commitHotReloadSwap(operationId: string): void {
    if (this.currentPhase !== 'draining' || this.pausing || this.updateId !== operationId) {
      throw new Error('热更新排空已取消或变更，请稍后重试')
    }
    this.swapCommitted = true
  }

  async cancelDrain(updateId?: string): Promise<BridgeLifecycleStatus> {
    if (this.resuming) {
      await this.resuming
      return this.getLifecycleStatus()
    }
    if (
      this.host.isDisposed() || !this.host.isStoreOpen() || this.currentPhase !== 'draining' ||
      (updateId !== undefined && this.updateId !== updateId) ||
      (this.swapCommitted && updateId === undefined)
    ) {
      return this.getLifecycleStatus()
    }
    this.currentPhase = 'running'
    this.updateId = undefined
    this.swapCommitted = false
    this.drainRequestedAtMs = undefined
    this.drainReason = undefined
    this.resuming = this.resumeAfterPause()
    try {
      await this.resuming
    } finally {
      this.resuming = undefined
    }
    return this.getLifecycleStatus()
  }

  private async resumeAfterPause(): Promise<void> {
    // beginDrain reports the pause failure. Recovery must run even if the pause failed.
    if (this.pausing) await Promise.allSettled([this.pausing])
    if (this.host.isDisposed() || !this.host.isStoreOpen()) return
    await this.host.resumeWorkloads()
    if (this.host.isDisposed() || !this.host.isStoreOpen()) return
    this.host.recordLifecycleEvent('已取消排空模式并恢复飞书消息接入')
  }

  notifyWaitersIfQuiescent(force = false): void {
    if (this.drainWaiters.size === 0) return
    if (!force && (this.host.isDisposed() || !this.host.isStoreOpen())) return
    if (force || this.getLifecycleStatus().drained) {
      for (const wake of [...this.drainWaiters]) {
        wake()
      }
    }
  }
}
