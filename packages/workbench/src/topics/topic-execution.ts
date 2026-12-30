import type { InboundLarkMessage } from '@workmate/channel-lark'
import type { TaskOutcome } from './topic-lifecycle.js'
import { isLater, type ExecutionOrder } from '../storage/topic-admissions.js'
import type { TopicKey } from '../storage/topic-evidence.js'

export type ExecutionReaction = 'active' | 'done' | null
export type ExecutionOutcome = Exclude<TaskOutcome, 'manual_reopen' | 'running'> | 'joined' | 'stopped'

export interface TaskSource {
  readonly messageId: string
  readonly createTimeMs?: number
  readonly createTimeEstimated?: boolean
}

export interface ExecutionResult {
  readonly position?: ExecutionOrder
  readonly newerReceipt?: boolean
  readonly outcome: ExecutionOutcome
  readonly source: TaskSource
  readonly sessionId?: string
  readonly retryOf?: string
}

export interface TopicExecution {
  readonly topic: TopicKey
  /** A recovered batch can lose individual sources while a send is in flight. */
  readonly currentSource?: () => InboundLarkMessage | undefined
  readonly currentSources?: () => readonly InboundLarkMessage[]
  readonly position?: ExecutionOrder
  outcome: ExecutionOutcome
  sessionId?: string
  readonly hasSuccessor?: () => boolean
  readonly claimReceipt?: () => boolean
  readonly isLive: () => boolean
  readonly finish: () => Promise<void>
}

type Receiver = Pick<InboundLarkMessage, 'botId' | 'larkAppId' | 'messageId'>

function sameRecipient(a: Receiver, b: Receiver): boolean {
  return a.botId === b.botId && a.larkAppId === b.larkAppId
}

interface ExecutionGroup {
  running: number
  receiving: Set<Receiver>
  reservations: Set<{ accepts: (source: Receiver) => boolean; taken: boolean }>
  receipt?: ExecutionOrder
}

function claimSources(group: ExecutionGroup, members: readonly InboundLarkMessage[]): Receiver[] {
  const claims: Receiver[] = []
  for (const source of members) {
    if (!source.messageId) continue
    for (const pending of group.reservations) {
      if (!pending.taken && pending.accepts(source)) pending.taken = true
    }
    if (source.senderType !== 'bot') continue
    const claim = { botId: source.botId, larkAppId: source.larkAppId, messageId: source.messageId }
    group.receiving.add(claim)
    claims.push(claim)
  }
  return claims
}

function keyOf(topic: TopicKey): string {
  return `${topic.chatId}:${topic.topicAnchor}`
}

/**
 * The turn registry releases its claim before sending. Keep the topic busy through
 * delivery and dispatch, including queued followers and other bots on this host.
 * Persist each independent result immediately, but defer the reaction until the group drains.
 */
export class TopicExecutions {
  private readonly groups = new Map<string, ExecutionGroup>()

  // Freeze the other live claims before this execution registers its own sources.
  receiving(topic: TopicKey, recipient: Receiver): Set<string> {
    const ids = new Set<string>()
    for (const source of this.groups.get(keyOf(topic))?.receiving ?? []) {
      if (sameRecipient(source, recipient)) ids.add(source.messageId)
    }
    return ids
  }

  begin(
    topic: TopicKey,
    onFinish: (result?: ExecutionResult) => Promise<void>,
    options: {
      currentSource?: TopicExecution['currentSource']
      reservation?: boolean
      source: InboundLarkMessage
      sessionId?: string
      admission: (source: InboundLarkMessage) => ExecutionOrder & { retryOf?: string | null }
      superseded: (position: ExecutionOrder) => boolean
      onRefused?: () => void
      sources?: () => readonly InboundLarkMessage[]
    },
  ): TopicExecution {
    const { currentSource, reservation, sources } = options
    const key = keyOf(topic)
    const group: ExecutionGroup = this.groups.get(key) ?? { running: 0, reservations: new Set(), receiving: new Set() }
    this.groups.set(key, group)
    group.running++
    // Two recipients of the same trigger own separate reservations and credits.
    const members = () => sources?.() ?? [options.source]
    const slot = reservation ? {
      taken: false,
      accepts: (source: Receiver) => sameRecipient(source, options.source) &&
        members().some(msg => msg.messageId === source.messageId),
    } : undefined
    if (slot) group.reservations.add(slot)
    const claims = slot ? [] : claimSources(group, members())
    let finished = false
    const execution: TopicExecution = {
      topic,
      sessionId: options.sessionId,
      currentSource,
      currentSources: sources,
      get position() { return options.admission(currentSource?.() ?? options.source) },
      outcome: reservation ? 'joined' : 'stopped',
      hasSuccessor: () => !!slot?.taken,
      claimReceipt: () => {
        const stamp = options.admission(currentSource?.() ?? options.source)
        if (options.superseded(stamp) || isLater(group.receipt, stamp)) return false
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
        for (const claim of claims) group.receiving.delete(claim)
        if (--group.running === 0) this.groups.delete(key)
        // A steered input joined the original turn and has no independent result.
        if (execution.outcome === 'joined') return onFinish()
        const source = survivor ?? options.source
        const position = options.admission(source)
        return onFinish({
          position, newerReceipt: isLater(group.receipt, position),
          outcome: execution.outcome, sessionId: execution.sessionId,
          retryOf: position.retryOf ?? undefined, source,
        })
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
