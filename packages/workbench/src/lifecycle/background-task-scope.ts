import { TurnAbortedError, isShutdownInterruption } from '../turn-runner.js'

export interface DisposableHandle {
  dispose(): Promise<void> | void
}

export interface BackgroundTaskScopeOptions {
  readonly shutdownSignal?: AbortSignal
  readonly store?: { readonly isOpen?: boolean }
  readonly onError?: (taskLabel: string, err: unknown) => void
}

/**
 * Shared shutdown fence and resource registry for background workbench services
 * (`DreamingService`, `ProactiveReminderService`, `ScheduleNotifier`).
 *
 * Centralizes:
 * - Two-phase shutdown (`prepareShutdown()` before abort, `stop()` to dispose handles & settle tasks)
 * - Unified closed-DB / aborted-signal / Cordis-LIFO shutdown detection
 * - Automatic `.unref()` + cleanup of managed intervals and timeouts
 * - Detached task execution with guaranteed rejection handling (zero unhandled rejections)
 */
export class BackgroundTaskScope {
  private _disposed = false
  private readonly intervals = new Set<ReturnType<typeof setInterval>>()
  private readonly timeouts = new Set<ReturnType<typeof setTimeout>>()
  private readonly handles = new Set<DisposableHandle>()
  private readonly inFlightTasks = new Set<Promise<unknown>>()

  constructor(private readonly options: BackgroundTaskScopeOptions = {}) {}

  get disposed(): boolean {
    return this._disposed
  }

  get activeHandleCount(): number {
    return this.handles.size
  }

  get inFlightTaskCount(): number {
    return this.inFlightTasks.size
  }

  /** Re-arms the scope when a service supports explicit `start()` after `stop()`. */
  reset(): void {
    this._disposed = false
  }

  isShuttingDown(err?: unknown): boolean {
    return isShutdownInterruption({
      disposed: this._disposed,
      ...(this.options.shutdownSignal ? { shutdownSignal: this.options.shutdownSignal } : {}),
      ...(this.options.store ? { store: this.options.store } : {}),
      ...(err !== undefined ? { err } : {}),
    })
  }

  throwIfShuttingDown(message: string): void {
    if (this.isShuttingDown()) {
      throw new TurnAbortedError('disposed', message)
    }
  }

  /**
   * Runs a fire-and-forget background task inside the scope, suppressing shutdown
   * interruptions and routing real errors to `options.onError`.
   */
  runDetached(taskLabel: string, task: () => Promise<unknown> | void): void {
    if (this.isShuttingDown()) return
    let promise: Promise<unknown>
    try {
      promise = Promise.resolve(task())
    } catch (err) {
      if (!this.isShuttingDown(err)) {
        this.options.onError?.(taskLabel, err)
      }
      return
    }
    const guarded = promise.catch((err) => {
      if (this.isShuttingDown(err)) return
      this.options.onError?.(taskLabel, err)
    })
    this.trackTask(guarded)
  }

  trackTask<T>(promise: Promise<T>): Promise<T> {
    this.inFlightTasks.add(promise)
    // A discarded finally() would reject even when the caller handles the original error.
    const cleanup = () => {
      this.inFlightTasks.delete(promise)
    }
    void promise.then(cleanup, cleanup)
    return promise
  }

  trackHandle<T extends DisposableHandle>(handle: T): T {
    this.handles.add(handle)
    return handle
  }

  untrackHandle(handle: DisposableHandle): void {
    this.handles.delete(handle)
  }

  scheduleInterval(
    intervalMs: number,
    taskLabel: string,
    task: () => Promise<unknown> | void,
  ): ReturnType<typeof setInterval> | null {
    if (intervalMs <= 0 || this.isShuttingDown()) return null
    const timer = setInterval(() => {
      this.runDetached(taskLabel, task)
    }, intervalMs)
    timer.unref?.()
    this.intervals.add(timer)
    return timer
  }

  scheduleTimeout(
    delayMs: number,
    taskLabel: string,
    task: () => Promise<unknown> | void,
  ): ReturnType<typeof setTimeout> | null {
    if (this.isShuttingDown()) return null
    const timer = setTimeout(() => {
      this.timeouts.delete(timer)
      this.runDetached(taskLabel, task)
    }, Math.max(0, delayMs))
    timer.unref?.()
    this.timeouts.add(timer)
    return timer
  }

  clearIntervalTimer(timer: ReturnType<typeof setInterval> | null | undefined): void {
    if (!timer) return
    clearInterval(timer)
    this.intervals.delete(timer)
  }

  clearTimeoutTimer(timer: ReturnType<typeof setTimeout> | null | undefined): void {
    if (!timer) return
    clearTimeout(timer)
    this.timeouts.delete(timer)
  }

  clearAllTimers(): void {
    for (const timer of this.intervals) {
      clearInterval(timer)
    }
    this.intervals.clear()
    for (const timer of this.timeouts) {
      clearTimeout(timer)
    }
    this.timeouts.clear()
  }

  /**
   * Phase 1 (synchronous): mark disposed and cancel all pending timers BEFORE
   * `shutdownController.abort()` so interrupted in-flight tasks skip closed-DB writes.
   */
  prepareShutdown(): void {
    this._disposed = true
    this.clearAllTimers()
  }

  /**
   * Phase 2 (async): dispose all tracked handles and optionally wait for tracked
   * in-flight tasks to settle within the caller's shutdown budget.
   */
  async stop(options?: { readonly awaitInFlight?: boolean }): Promise<void> {
    this.prepareShutdown()
    const currentHandles = [...this.handles]
    this.handles.clear()
    await Promise.all(
      currentHandles.map((handle) =>
        Promise.resolve()
          .then(() => handle.dispose())
          .catch(() => {}),
      ),
    )
    if (options?.awaitInFlight && this.inFlightTasks.size > 0) {
      await Promise.allSettled([...this.inFlightTasks])
    }
  }
}
