import {
  composeTurnPrompt,
  type InboundLarkMessage,
  type RouterHandoffTurn,
} from '@workmate/channel-lark'
import type { ImageRefTarget } from '../media-intake.js'
import type { AgentDecision } from '../session-coordinator.js'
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

export interface MergedReplayBatchPayload {
  readonly mergedMsg: InboundLarkMessage
  readonly mergedDecision: AgentDecision
  readonly extraImageTargets: readonly ImageRefTarget[]
  readonly handoffTurns: readonly RouterHandoffTurn[]
  readonly totalIntermediateSentCount: number
  readonly peerCollabFinalRound: boolean
  readonly batchSourceMsgs: readonly InboundLarkMessage[]
}

/**
 * Merges `[...peerItems, item]` in chronological order when a coalesced pending-turn
 * group falls back to replay recovery, preserving every earlier message's text,
 * sender/message attribution, mentions, image references, handoff turns, and
 * final-round collaboration flags.
 */
export function mergeReplayPendingBatch(input: {
  readonly item: LarkPendingTurn & { readonly inboundMsg: InboundLarkMessage }
  readonly peerItems: readonly LarkPendingTurn[]
  readonly primaryDecision: AgentDecision
  readonly resolvePeerDecision?: (
    msg: InboundLarkMessage,
  ) => Pick<AgentDecision, 'userText' | 'turnReminders'> | undefined
}): MergedReplayBatchPayload {
  const { item, peerItems, primaryDecision, resolvePeerDecision } = input
  const orderedPeers = [...peerItems].sort((a, b) => a.startedAtMs - b.startedAtMs)
  const orderedAll: readonly LarkPendingTurn[] = [...orderedPeers, item]
  const totalIntermediateSentCount = orderedAll.reduce(
    (sum, m) => sum + (m.intermediateSentCount ?? 0),
    0,
  )
  const peerCollabFinalRound = orderedAll.some((m) => Boolean(m.peerCollabFinalRound))
  const handoffTurns = orderedAll.flatMap((m) => m.handoffTurns ?? [])
  const batchSourceMsgs = orderedAll
    .map((m) => m.inboundMsg)
    .filter((m): m is InboundLarkMessage => Boolean(m))

  if (orderedPeers.length === 0 || batchSourceMsgs.length <= 1) {
    return {
      mergedMsg: item.inboundMsg,
      mergedDecision: primaryDecision,
      extraImageTargets: [],
      handoffTurns,
      totalIntermediateSentCount,
      peerCollabFinalRound,
      batchSourceMsgs,
    }
  }

  const extraImageTargets: ImageRefTarget[] = []
  const seenMentions = new Set<string>()
  const mergedMentions = [...item.inboundMsg.mentions]
  for (const m of item.inboundMsg.mentions) {
    seenMentions.add(m.openId || m.key)
  }

  const seenReminders = new Set<string>()
  const mergedReminders: string[] = []
  const addReminders = (reminders: readonly string[] | undefined) => {
    for (const r of reminders ?? []) {
      if (!seenReminders.has(r)) {
        seenReminders.add(r)
        mergedReminders.push(r)
      }
    }
  }

  const textLines: string[] = []
  let entryIdx = 0
  for (const member of orderedAll) {
    const memberMsg = member.inboundMsg
    if (!memberMsg) continue
    entryIdx += 1
    let memberText: string
    if (member === item) {
      memberText = primaryDecision.userText
      addReminders(primaryDecision.turnReminders)
    } else {
      const peerDecision = resolvePeerDecision?.(memberMsg)
      addReminders(peerDecision?.turnReminders)
      memberText =
        peerDecision?.userText ||
        memberMsg.text.trim() ||
        (memberMsg.imageKeys.length > 0 ? '[图片消息]' : '')
      for (const imageKey of memberMsg.imageKeys) {
        extraImageTargets.push({ messageId: memberMsg.messageId, imageKey })
      }
      for (const mention of memberMsg.mentions) {
        const key = mention.openId || mention.key
        if (!seenMentions.has(key)) {
          seenMentions.add(key)
          mergedMentions.push(mention)
        }
      }
    }
    const who = member.senderName || memberMsg.senderOpenId || '成员'
    textLines.push(
      `[${entryIdx}] ${who} (message_id="${memberMsg.messageId}"): ${memberText || '[空消息]'}`,
    )
  }

  const mergedUserText = [
    `以下 ${textLines.length} 条同一会话的连续消息在重启恢复时合并重放，请按时间顺序结合全部内容统一处理：`,
    ...textLines,
  ].join('\n')

  const mergedMsg: InboundLarkMessage = {
    ...item.inboundMsg,
    text: mergedUserText,
    mentions: mergedMentions,
  }
  const mergedDecision: AgentDecision = {
    ...primaryDecision,
    turnReminders: mergedReminders,
    userText: mergedUserText,
    promptText: composeTurnPrompt(mergedReminders, mergedUserText),
  }

  return {
    mergedMsg,
    mergedDecision,
    extraImageTargets,
    handoffTurns,
    totalIntermediateSentCount,
    peerCollabFinalRound,
    batchSourceMsgs,
  }
}
