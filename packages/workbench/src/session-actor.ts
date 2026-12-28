import type { AgentHandle } from '@deepseek-ai/dsh-agent'

export type SessionActorState = 'creating' | 'idle' | 'running' | 'closing' | 'archived'

export type CoalescedTurnSlot<T> =
  | { readonly role: 'aborted' }
  | { readonly role: 'follower' }
  | {
      readonly role: 'leader'
      readonly items: readonly T[]
      readonly release: () => void
      readonly finishBatch: () => void
    }

interface WaitingBatchEntry<T> {
  readonly item: T
  readonly itemSignal?: AbortSignal
  readonly isAborted: () => boolean
  removed?: boolean
}

interface WaitingBatch<T> {
  readonly entries: WaitingBatchEntry<T>[]
  readonly followerResolvers: Array<(outcome: 'follower' | 'aborted') => void>
  readonly abortController: AbortController
  readonly checkEmpty: () => void
  readonly coalesceGroupKey?: string
}

/**
 * Per-session actor owning an explicit 5-state lifecycle (`creating -> idle -> running -> closing -> archived`)
 * and a serialized command mailbox. Enforces key invariants:
 * - No idle archiving while a turn is running or queued.
 * - No reuse of a dying handle once entering `closing` or `archived`.
 */
export class SessionActor {
  state: SessionActorState = 'creating'
  handle?: AgentHandle
  pendingCount = 0
  archiveWhenIdle = false
  private mailbox: Promise<void> = Promise.resolve()
  private waitingBatch: WaitingBatch<unknown> | null = null

  constructor(readonly sessionId: string) {}

  get isBusy(): boolean {
    return this.state === 'creating' || this.state === 'running' || this.pendingCount > 0
  }

  get isTerminated(): boolean {
    return this.state === 'closing' || this.state === 'archived'
  }

  abortWaitingBatch(): void {
    const batch = this.waitingBatch
    this.waitingBatch = null
    if (!batch) return
    batch.abortController.abort()
    while (batch.followerResolvers.length > 0) {
      batch.followerResolvers.shift()?.('follower')
    }
  }

  /**
   * Acquires an exclusive execution slot with optional busy-queue coalescing:
   * - Idle session or `coalesce: false`: enters FIFO mailbox immediately with zero added delay.
   * - Busy session (`state === 'running'`) with `coalesce: true`: the first waiting caller creates
   *   a pending batch; subsequent callers arriving before that batch starts merge into it as
   *   followers and settle once the leader completes the combined turn.
   * - Optional `itemSignal` cancels only the individual queued item without dropping healthy peers
   *   in the same coalesced batch; once all entries in a waiting batch are aborted, the leader wakes
   *   and exits immediately.
   */
  async acquireCoalescedTurnSlot<T>(
    item: T,
    options: {
      readonly coalesce: boolean
      /**
       * Optional isolation key (e.g. sender union/open ID). Only queued items with the
       * exact same key coalesce into the same batch; a different key seals the waiting
       * batch and queues sequentially behind it.
       */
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
    if (
      this.isTerminated ||
      options.signal.aborted ||
      options.itemSignal?.aborted ||
      options.isAborted()
    ) {
      return { role: 'aborted', orphanedItems: [item] }
    }

    if (
      options.coalesce &&
      this.state === 'running' &&
      this.waitingBatch &&
      !this.waitingBatch.abortController.signal.aborted
    ) {
      const canJoinBatch =
        options.coalesceGroupKey === undefined &&
        this.waitingBatch.coalesceGroupKey === undefined
          ? true
          : this.waitingBatch.coalesceGroupKey === options.coalesceGroupKey
      if (canJoinBatch) {
        const batch = this.waitingBatch as WaitingBatch<T>
        const entry: WaitingBatchEntry<T> = {
          item,
          ...(options.itemSignal ? { itemSignal: options.itemSignal } : {}),
          isAborted: options.isAborted,
        }
        batch.entries.push(entry)
        const outcome = await new Promise<'follower' | 'aborted'>((resolve) => {
          let settled = false
          const done = (result: 'follower' | 'aborted') => {
            if (settled) return
            settled = true
            options.signal.removeEventListener('abort', onGlobalAbort)
            options.itemSignal?.removeEventListener('abort', onItemAbort)
            resolve(result)
          }
          const onGlobalAbort = () => {
            entry.removed = true
            batch.checkEmpty()
            done('follower')
          }
          const onItemAbort = () => {
            entry.removed = true
            batch.checkEmpty()
            done('aborted')
          }
          if (options.itemSignal?.aborted || options.isAborted()) {
            onItemAbort()
            return
          }
          if (options.signal.aborted || this.isTerminated) {
            onGlobalAbort()
            return
          }
          options.signal.addEventListener('abort', onGlobalAbort, { once: true })
          options.itemSignal?.addEventListener('abort', onItemAbort, { once: true })
          batch.followerResolvers.push(done)
        })
        if (outcome === 'aborted') {
          return { role: 'aborted', orphanedItems: [item] }
        }
        return { role: 'follower' }
      }
      // Different coalesceGroupKey arrived: seal previous batch so subsequent messages
      // from the new sender coalesce into their own FIFO batch instead of mixing senders.
      this.waitingBatch = null
    }

    const leaderEntry: WaitingBatchEntry<T> = {
      item,
      ...(options.itemSignal ? { itemSignal: options.itemSignal } : {}),
      isAborted: options.isAborted,
    }
    const batchController = new AbortController()
    let ownedBatch: WaitingBatch<T> | undefined
    const isEntryAlive = (e: WaitingBatchEntry<T>) =>
      !e.removed && !e.itemSignal?.aborted && !e.isAborted()
    const checkBatchEmpty = () => {
      if (batchController.signal.aborted) return
      const entries = ownedBatch ? ownedBatch.entries : [leaderEntry]
      if (!entries.some(isEntryAlive)) {
        if (ownedBatch && this.waitingBatch === (ownedBatch as WaitingBatch<unknown>)) {
          this.waitingBatch = null
        }
        batchController.abort()
      }
    }

    if (options.coalesce && this.state === 'running') {
      ownedBatch = {
        entries: [leaderEntry],
        followerResolvers: [],
        abortController: batchController,
        checkEmpty: checkBatchEmpty,
        ...(options.coalesceGroupKey !== undefined
          ? { coalesceGroupKey: options.coalesceGroupKey }
          : {}),
      }
      this.waitingBatch = ownedBatch as WaitingBatch<unknown>
    }

    const onGlobalAbort = () => {
      if (ownedBatch && this.waitingBatch === (ownedBatch as WaitingBatch<unknown>)) {
        this.waitingBatch = null
      }
      if (!batchController.signal.aborted) batchController.abort()
    }
    const onLeaderItemAbort = () => {
      leaderEntry.removed = true
      checkBatchEmpty()
    }
    options.signal.addEventListener('abort', onGlobalAbort, { once: true })
    options.itemSignal?.addEventListener('abort', onLeaderItemAbort, { once: true })
    if (options.signal.aborted) onGlobalAbort()
    if (options.itemSignal?.aborted) onLeaderItemAbort()

    options.onLeaderRegistered?.()

    let release: (() => void) | undefined
    try {
      release = await this.acquireTurnSlot(
        batchController.signal,
        () =>
          options.signal.aborted ||
          this.isTerminated ||
          !(ownedBatch ? ownedBatch.entries : [leaderEntry]).some(isEntryAlive),
      )
    } finally {
      options.signal.removeEventListener('abort', onGlobalAbort)
      options.itemSignal?.removeEventListener('abort', onLeaderItemAbort)
    }

    if (ownedBatch && this.waitingBatch === (ownedBatch as WaitingBatch<unknown>)) {
      this.waitingBatch = null
    }

    const finishBatch = () => {
      if (!ownedBatch) return
      while (ownedBatch.followerResolvers.length > 0) {
        ownedBatch.followerResolvers.shift()?.('follower')
      }
    }

    const allEntries = ownedBatch ? ownedBatch.entries : [leaderEntry]
    const survivingItems: T[] = []
    const abandonedItems: T[] = []
    for (const entry of allEntries) {
      if (isEntryAlive(entry)) {
        survivingItems.push(entry.item)
      } else {
        abandonedItems.push(entry.item)
      }
    }

    if (!release || survivingItems.length === 0) {
      release?.()
      finishBatch()
      return {
        role: 'aborted',
        orphanedItems: allEntries.map((e) => e.item),
      }
    }

    return {
      role: 'leader',
      items: survivingItems,
      ...(abandonedItems.length > 0 ? { abandonedItems } : {}),
      release,
      finishBatch,
    }
  }

  /**
   * Acquires exclusive execution slot in FIFO order on this session's mailbox,
   * honoring abort signals while queued.
   */
  async acquireTurnSlot(
    signal: AbortSignal,
    isAborted: () => boolean,
  ): Promise<(() => void) | undefined> {
    if (this.isTerminated || signal.aborted || isAborted()) return undefined
    const prev = this.mailbox
    let release!: () => void
    const next = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = prev.then(() => next)
    this.mailbox = tail

    let onAbort: (() => void) | undefined
    const aborted = new Promise<'aborted'>((resolve) => {
      if (signal.aborted || isAborted() || this.isTerminated) {
        resolve('aborted')
        return
      }
      onAbort = () => resolve('aborted')
      signal.addEventListener('abort', onAbort, { once: true })
    })

    const outcome = await Promise.race([prev.then(() => 'ready' as const), aborted])
    if (onAbort) {
      signal.removeEventListener('abort', onAbort)
    }

    let released = false
    const releaseOnce = () => {
      if (released) return
      released = true
      if (this.state === 'running' && this.pendingCount === 0) {
        this.state = 'idle'
      }
      release()
    }

    if (outcome === 'aborted' || signal.aborted || isAborted() || this.isTerminated) {
      releaseOnce()
      return undefined
    }
    this.state = 'running'
    return releaseOnce
  }

  enqueueLifecycle<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.mailbox.catch(() => {}).then(fn)
    this.mailbox = run.then(
      () => {},
      () => {},
    )
    return run
  }
}
