import type { InboundLarkMessage } from '@workmate/channel-lark'
import type { ChatTopicRecord } from '../storage/topic-repo.js'

export type ExecutionReaction = 'active' | 'done' | null
export type ExecutionOutcome = 'delivered' | 'handoff' | 'joined' | 'stopped'

export interface TopicExecution {
  readonly topic: TopicKey
  /** A recovered batch can lose individual sources while a send is in flight. */
  readonly currentSource?: () => InboundLarkMessage | undefined
  outcome: ExecutionOutcome
  readonly isLive: () => boolean
  readonly finish: () => Promise<void>
}

interface ExecutionGroup {
  running: number
  latest?: { startedAtMs: number; order: number; outcome: ExecutionOutcome }
}

type TopicKey = Pick<ChatTopicRecord, 'chatId' | 'topicAnchor'>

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
    onIdle: (reaction: ExecutionReaction) => Promise<void>,
    currentSource?: TopicExecution['currentSource'],
  ): TopicExecution {
    const key = keyOf(topic)
    const group = this.groups.get(key) ?? { running: 0 }
    this.groups.set(key, group)
    group.running++
    const order = ++this.order
    let finished = false
    const execution: TopicExecution = {
      topic,
      currentSource,
      outcome: 'stopped',
      isLive: () => !finished && this.groups.get(key) === group && (!currentSource || Boolean(currentSource())),
      finish: async () => {
        if (finished || this.groups.get(key) !== group) return
        if (currentSource && !currentSource()) execution.outcome = 'stopped'
        finished = true
        const { latest } = group
        // A steered input joined the original turn and has no independent result.
        const newer = !latest || startedAtMs > latest.startedAtMs ||
          (startedAtMs === latest.startedAtMs && order > latest.order)
        if (execution.outcome !== 'joined' && newer) {
          group.latest = { startedAtMs, order, outcome: execution.outcome }
        }
        if (--group.running > 0) return
        this.groups.delete(key)
        const outcome = group.latest?.outcome
        await onIdle(outcome === 'delivered' ? 'done' : outcome === 'handoff' ? 'active' : null)
      },
    }
    return execution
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
