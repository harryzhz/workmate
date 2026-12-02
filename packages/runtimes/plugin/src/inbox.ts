import type { AgentEventDispatch, Inbox, InboxState, InboxTarget } from '@deepseek-ai/dsh-agent'
import type { MessageId, UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'

/**
 * Supports both DSH <= 0.2.3-alpha.2 flat `InboxState` and DSH >= 0.2.3-alpha.3
 * `InboxProjectionState` (`{ queues: InboxState, claim: { pending, interrupted } }`).
 */
export type CompatibleInboxProjectionState =
  | InboxState
  | {
      readonly queues: InboxState
      readonly claim?: {
        readonly pending?: readonly UserMessage[]
        readonly interrupted?: readonly UserMessage[]
      }
    }

function resolveInboxQueues(state: Readonly<CompatibleInboxProjectionState>): Readonly<InboxState> {
  if ('queues' in state && state.queues && typeof state.queues === 'object') {
    return state.queues
  }
  return state as Readonly<InboxState>
}

export class ExternalAgentInbox implements Inbox {
  constructor(
    private readonly readState: () => Readonly<CompatibleInboxProjectionState>,
    private readonly session: Session,
    private readonly dispatch: AgentEventDispatch,
  ) {}

  private queues(): Readonly<InboxState> {
    return resolveInboxQueues(this.readState())
  }

  get nextTurn(): readonly UserMessage[] {
    return this.queues()['next-turn']
  }

  get nextStep(): readonly UserMessage[] {
    return this.queues()['next-step']
  }

  get hasPending(): boolean {
    return this.nextTurn.length > 0 || this.nextStep.length > 0
  }

  restoreInterrupted(): void {
    const raw = this.readState()
    if (!('claim' in raw) || !raw.claim?.interrupted || raw.claim.interrupted.length === 0) {
      return
    }
    const queues = this.queues()
    const queued = new Set([...queues['next-turn'], ...queues['next-step']].map((m) => m.id))
    const missing = raw.claim.interrupted.filter((m) => !queued.has(m.id))
    if (missing.length > 0) {
      this.splice('next-turn', 0, 0, missing)
    }
  }

  clear(): void {
    this.splice('next-step', 0, this.nextStep.length, [])
    this.splice('next-turn', 0, this.nextTurn.length, [])
  }

  claim(target: InboxTarget, turn: number): UserMessage[] {
    const claimed = [...this.mutate('next-step', 0, this.nextStep.length, [], false)]
    if (target === 'next-turn') {
      claimed.push(...this.mutate('next-turn', 0, 1, [], false))
    }
    for (const message of claimed) {
      this.dispatch.emit('agent/inbox/claimed', { message, turn })
    }
    return claimed
  }

  /**
   * Claims only the specific `next-step` messages confirmed delivered mid-turn by a live driver,
   * leaving any concurrently appended newer messages untouched.
   */
  claimMatchingNextStep(messageIds: ReadonlySet<MessageId>, turn: number): UserMessage[] {
    if (messageIds.size === 0) return []
    const claimed: UserMessage[] = []
    for (let i = this.nextStep.length - 1; i >= 0; i -= 1) {
      const candidate = this.nextStep[i]
      if (!candidate || !messageIds.has(candidate.id)) continue
      const removed = this.mutate('next-step', i, 1, [], false)
      claimed.unshift(...removed)
    }
    for (const message of claimed) {
      this.dispatch.emit('agent/inbox/claimed', { message, turn })
    }
    return claimed
  }

  append(target: InboxTarget, message: UserMessage): void {
    this.splice(target, this.queues()[target].length, 0, [message])
  }

  prepend(target: InboxTarget, message: UserMessage): void {
    this.splice(target, 0, 0, [message])
  }

  replace(messageId: MessageId, newMessage: UserMessage): boolean {
    const loc = this.locate(messageId)
    if (!loc) return false
    this.splice(loc.target, loc.index, 1, [newMessage])
    return true
  }

  remove(messageId: MessageId): boolean {
    const loc = this.locate(messageId)
    if (!loc) return false
    this.splice(loc.target, loc.index, 1, [])
    return true
  }

  splice(
    target: InboxTarget,
    start: number,
    deleteCount: number,
    inserted: UserMessage[],
  ): UserMessage[] {
    return this.mutate(target, start, deleteCount, inserted, true)
  }

  private locate(messageId: MessageId): { target: InboxTarget; index: number } | undefined {
    const queues = this.queues()
    const stepIndex = queues['next-step'].findIndex((m) => m.id === messageId)
    if (stepIndex !== -1) return { target: 'next-step', index: stepIndex }
    const turnIndex = queues['next-turn'].findIndex((m) => m.id === messageId)
    if (turnIndex !== -1) return { target: 'next-turn', index: turnIndex }
    return undefined
  }

  private mutate(
    target: InboxTarget,
    start: number,
    deleteCount: number,
    inserted: UserMessage[],
    discardRemoved: boolean,
  ): UserMessage[] {
    const current = this.queues()[target]
    const clampedStart = Math.max(0, Math.min(start, current.length))
    const clampedDelete = Math.max(0, Math.min(deleteCount, current.length - clampedStart))
    const removed = current.slice(clampedStart, clampedStart + clampedDelete)
    if (clampedDelete === 0 && inserted.length === 0) return removed

    const data = {
      target,
      start: clampedStart,
      inserted: [...inserted],
      ...(clampedDelete > 0 ? { removedCount: clampedDelete } : {}),
      ...(discardRemoved && clampedDelete > 0 ? { outcome: 'canceled' as const } : {}),
    }
    this.session.append('agent/inbox/spliced', data)
    if (discardRemoved) {
      for (const message of removed) this.dispatch.emit('agent/inbox/discarded', { message })
    }
    for (const message of inserted) {
      this.dispatch.emit('agent/inbox/inserted', { message })
    }
    return removed
  }
}
