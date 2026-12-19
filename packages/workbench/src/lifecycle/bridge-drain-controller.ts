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
  async beginDrain(options: { readonly reason?: string } = {}): Promise<BridgeLifecycleStatus> {
    if (this.host.isDisposed()) return this.getLifecycleStatus()
    if (this.currentPhase !== 'draining') {
      this.currentPhase = 'draining'
      this.drainRequestedAtMs = Date.now()
      this.drainReason = options.reason?.trim() || 'operator_drain'
      await this.host.pauseWorkloads()
      this.host.recordLifecycleEvent(
        `已进入优雅排空模式（停止接入新消息，等待在途任务完成：${this.drainReason}）`,
      )
    }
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

  /** Exits graceful drain and resumes inbound intake & background schedulers. */
  async cancelDrain(): Promise<BridgeLifecycleStatus> {
    if (this.host.isDisposed() || this.currentPhase !== 'draining') {
      return this.getLifecycleStatus()
    }
    this.currentPhase = 'running'
    this.drainRequestedAtMs = undefined
    this.drainReason = undefined
    await this.host.resumeWorkloads()
    this.host.recordLifecycleEvent('已取消排空模式并恢复飞书消息接入')
    return this.getLifecycleStatus()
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
