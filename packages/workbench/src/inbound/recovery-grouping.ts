import type { LarkPendingTurn } from '../types.js'

export interface PendingTurnGroup {
  lead: LarkPendingTurn
  readonly members: LarkPendingTurn[]
  /** True when the group is bound to an already-submitted DSH turn (`targetTurn` or `userMessageId`). */
  readonly hasExplicitTurnBinding: boolean
}

export interface SessionRecoveryPlan {
  readonly sessionId?: string
  readonly primary: PendingTurnGroup
  /**
   * Unbound follow-up turns queued on the same `(botId, sessionId)` behind `primary`.
   * Must be launched serially after `primary` acquires its turn slot or finishes,
   * never raced concurrently against `primary` or matched as live-reattach candidates.
   */
  readonly queuedFollowups: readonly LarkPendingTurn[]
}

function hasTurnBinding(item: LarkPendingTurn): boolean {
  return item.targetTurn !== undefined || Boolean(item.userMessageId)
}

function explicitTurnKey(item: LarkPendingTurn): string | undefined {
  if (!item.sessionId) return undefined
  if (item.targetTurn !== undefined) {
    return `${item.botId}|${item.sessionId}|turn:${item.targetTurn}`
  }
  if (item.userMessageId) {
    return `${item.botId}|${item.sessionId}|msg:${item.userMessageId}`
  }
  return undefined
}

/**
 * Organizes persisted `pending_turns` into per-session recovery plans:
 * 1. Messages sharing the same executing `(botId, sessionId, targetTurn|userMessageId)`
 *    coalesce into one `PendingTurnGroup` (single listener + single reply).
 * 2. Queued follow-up messages on the same `(botId, sessionId)` that had NOT yet started
 *    a turn (`targetTurn === undefined && !userMessageId`) attach as `queuedFollowups`
 *    behind the session's primary group instead of racing as independent recovery tasks.
 */
export function buildSessionRecoveryPlans(
  stale: readonly LarkPendingTurn[],
): SessionRecoveryPlan[] {
  const ordered = [...stale].sort((a, b) => a.startedAtMs - b.startedAtMs)
  const plans: SessionRecoveryPlan[] = []

  interface SessionBucket {
    readonly sessionId: string
    readonly executingGroups: PendingTurnGroup[]
    readonly groupByTurnKey: Map<string, PendingTurnGroup>
    readonly unboundItems: LarkPendingTurn[]
  }

  const bucketsBySession = new Map<string, SessionBucket>()
  const orderedItems: Array<
    | { readonly kind: 'session'; readonly bucketKey: string }
    | { readonly kind: 'standalone'; readonly item: LarkPendingTurn }
  > = []

  for (const item of ordered) {
    if (!item.sessionId) {
      orderedItems.push({ kind: 'standalone', item })
      continue
    }
    const bucketKey = `${item.botId}|${item.sessionId}`
    let bucket = bucketsBySession.get(bucketKey)
    if (!bucket) {
      bucket = {
        sessionId: item.sessionId,
        executingGroups: [],
        groupByTurnKey: new Map(),
        unboundItems: [],
      }
      bucketsBySession.set(bucketKey, bucket)
      orderedItems.push({ kind: 'session', bucketKey })
    }

    const turnKey = explicitTurnKey(item)
    if (turnKey) {
      const existing = bucket.groupByTurnKey.get(turnKey)
      if (existing) {
        existing.members.push(item)
        existing.lead = item
      } else {
        const group: PendingTurnGroup = {
          lead: item,
          members: [item],
          hasExplicitTurnBinding: true,
        }
        bucket.groupByTurnKey.set(turnKey, group)
        bucket.executingGroups.push(group)
      }
    } else {
      bucket.unboundItems.push(item)
    }
  }

  for (const entry of orderedItems) {
    if (entry.kind === 'standalone') {
      plans.push({
        primary: {
          lead: entry.item,
          members: [entry.item],
          hasExplicitTurnBinding: hasTurnBinding(entry.item),
        },
        queuedFollowups: [],
      })
      continue
    }

    const bucket = bucketsBySession.get(entry.bucketKey)!
    if (bucket.executingGroups.length > 0) {
      // Attach any queued follow-ups to the last executing group on this session so
      // they always execute after active turn(s) settle.
      for (let i = 0; i < bucket.executingGroups.length; i += 1) {
        const isLast = i === bucket.executingGroups.length - 1
        plans.push({
          sessionId: bucket.sessionId,
          primary: bucket.executingGroups[i]!,
          queuedFollowups: isLast ? bucket.unboundItems : [],
        })
      }
    } else if (bucket.unboundItems.length > 0) {
      const [first, ...rest] = bucket.unboundItems
      plans.push({
        sessionId: bucket.sessionId,
        primary: {
          lead: first!,
          members: [first!],
          hasExplicitTurnBinding: false,
        },
        queuedFollowups: rest,
      })
    }
  }

  return plans
}
