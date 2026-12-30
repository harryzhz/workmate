import type { InboundLarkMessage } from '@workmate/channel-lark'
import type { TaskOutcome } from './topic-lifecycle.js'
import type { TopicKey } from '../storage/topic-evidence.js'

export type ExecutionReaction = 'active' | 'done' | null
export type ExecutionOutcome = Exclude<TaskOutcome, 'manual_reopen' | 'running'> | 'joined' | 'stopped'

export type TaskSource = Pick<InboundLarkMessage, 'messageId' | 'createTimeMs' | 'createTimeEstimated'>

export interface ExecutionResult {
  readonly outcome: ExecutionOutcome
  readonly source: TaskSource
  readonly sessionId?: string
  readonly retryOf?: string
}

export interface TopicExecution {
  readonly topic: TopicKey
  /** A recovered batch can lose individual sources while a send is in flight. */
  readonly currentSource?: () => InboundLarkMessage | undefined
  outcome: ExecutionOutcome
  sessionId?: string
  readonly hasSuccessor?: () => boolean
  readonly claimReceipt?: () => boolean
  readonly isLive: () => boolean
  readonly finish: () => Promise<void>
}

interface ExecutionOrder {
  readonly startedAtMs: number
  readonly order: number
}

function isLater(a: ExecutionOrder | undefined, b: ExecutionOrder): boolean {
  return !!a && (a.startedAtMs > b.startedAtMs || (a.startedAtMs === b.startedAtMs && a.order > b.order))
}

interface ExecutionGroup {
  running: number
  reservations: Set<{ accepts: (messageId: string) => boolean; taken: boolean }>
  latest?: ExecutionOrder & ExecutionResult
  newestStart?: number
  receipt?: ExecutionOrder
}

function keyOf(topic: TopicKey): string {
  return `${topic.chatId}:${topic.topicAnchor}`
}

/**
 * The turn registry releases its claim before sending. Keep the topic busy through
 * delivery and dispatch, including queued followers and other bots on this host.
 * Only retain the newest result while overlapping calls drain, never a turn history.
 */
export class TopicExecutions {
  private readonly groups = new Map<string, ExecutionGroup>()
  private order = 0

  begin(
    topic: TopicKey,
    startedAtMs: number,
    onIdle: (result?: ExecutionResult) => Promise<void>,
    options: {
      currentSource?: TopicExecution['currentSource']
      reservation?: boolean
      source: TaskSource
      sessionId?: string
      retryOf?: string
      onRefused?: () => void
      sources?: () => readonly InboundLarkMessage[]
    },
  ): TopicExecution {
    const { currentSource, reservation, sources } = options
    const sourceId = options.source.messageId
    const key = keyOf(topic)
    const group: ExecutionGroup = this.groups.get(key) ?? { running: 0, reservations: new Set() }
    this.groups.set(key, group)
    group.running++
    if (!reservation) group.newestStart = Math.max(group.newestStart ?? startedAtMs, startedAtMs)
    const stamp = { startedAtMs, order: ++this.order }
    // A different request on the same session cannot consume a queued follow-up.
    const slot = reservation ? {
      taken: false,
      accepts: (id: string) => sources ? sources().some(msg => msg.messageId === id) : id === sourceId,
    } : undefined
    if (slot) group.reservations.add(slot)
    else if (sourceId) {
      for (const pending of group.reservations) {
        if (pending.accepts(sourceId)) pending.taken = true
      }
    }
    let finished = false
    const execution: TopicExecution = {
      topic,
      sessionId: options.sessionId,
      currentSource,
      outcome: reservation ? 'joined' : 'stopped',
      hasSuccessor: () => !!slot?.taken,
      claimReceipt: () => {
        if (isLater(group.latest, stamp) || isLater(group.receipt, stamp)) return false
        group.receipt = stamp
        return true
      },
      isLive: () => !finished && this.groups.get(key) === group && (!currentSource || Boolean(currentSource())),
      finish: async () => {
        if (finished || this.groups.get(key) !== group) return
        const survivor = currentSource?.()
        if (slot) {
          group.reservations.delete(slot)
          if (!slot.taken && execution.outcome === 'failed') options.onRefused?.()
        } else if (currentSource && !survivor) execution.outcome = 'interrupted'
        finished = true
        const { latest } = group
        // A steered input joined the original turn and has no independent result.
        if (execution.outcome !== 'joined' && !isLater(latest, stamp)) {
          const { messageId, createTimeMs, createTimeEstimated } = survivor ?? options.source
          group.latest = {
            ...stamp, outcome: execution.outcome, sessionId: execution.sessionId, retryOf: options.retryOf,
            source: { messageId, createTimeMs, createTimeEstimated },
          }
        }
        if (--group.running > 0) return
        this.groups.delete(key)
        await onIdle(group.latest)
      },
    }
    return execution
  }

  isOlder(topic: TopicKey, startedAtMs: number): boolean {
    return (this.groups.get(keyOf(topic))?.newestStart ?? startedAtMs) > startedAtMs
  }

  has(topic: TopicKey): boolean {
    return this.groups.has(keyOf(topic))
  }

  invalidate(topic: TopicKey): void {
    this.groups.delete(keyOf(topic))
  }

  clear(): void {
    this.groups.clear()
  }
}
