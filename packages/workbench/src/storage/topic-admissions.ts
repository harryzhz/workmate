import type { InboundLarkMessage } from '@workmate/channel-lark'
import type { LarkPendingTurn } from '../types.js'
import type { BridgeDatabase } from './database.js'
import type { TopicKey } from './topic-evidence.js'

export interface ExecutionOrder {
  readonly startedAtMs: number
  readonly order: number
}

export interface TopicAdmission extends TopicKey, ExecutionOrder {
  readonly botId: string
  readonly appId: string
  readonly messageId: string
  readonly sourceTime: number | null
  readonly retryOf: string | null
}

export function isLater(a: ExecutionOrder | undefined, b: ExecutionOrder): boolean {
  return !!a && (a.startedAtMs > b.startedAtMs || (a.startedAtMs === b.startedAtMs && a.order > b.order))
}

export function sourceTime(msg: Pick<InboundLarkMessage, 'createTimeMs' | 'createTimeEstimated'>): number | null {
  return !msg.createTimeEstimated && Number.isFinite(msg.createTimeMs) ? msg.createTimeMs : null
}

export function admitTurn(
  db: BridgeDatabase, key: TopicKey, msg: InboundLarkMessage, startedAtMs: number, retryOf?: string | null,
): ExecutionOrder {
  const row = db.prepare(`INSERT INTO topic_admissions
    (chat_id, topic_anchor, bot_id, app_id, message_id, started_at_ms, source_at_ms, retry_of)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq`)
    .get(key.chatId, key.topicAnchor, msg.botId, msg.larkAppId, msg.messageId, startedAtMs, sourceTime(msg), retryOf ?? null)
  if (!row) throw new Error('任务接单未生效')
  return { startedAtMs, order: Number(row.seq) }
}

// Registered turns are removed by the pending claim. Quick replies never register.
export function releaseAdmission(db: BridgeDatabase, order: number): void {
  db.prepare('DELETE FROM topic_admissions WHERE seq = ? AND pending_id IS NULL').run(order)
}

/** A suspended executor can exit while the pending row still owns its result. */
export function remainsPending(db: BridgeDatabase, order: number): boolean {
  return !!db.prepare('SELECT 1 FROM topic_admissions WHERE seq = ? AND pending_id IS NOT NULL').get(order)
}

/** Snapshot before claim deletes pending rows. Never infer a retry from the current error. */
export function captureAdmissions(db: BridgeDatabase, turns: readonly LarkPendingTurn[]): TopicAdmission[] {
  return db.prepare(`SELECT a.seq AS "order", a.started_at_ms AS startedAtMs, a.retry_of AS retryOf,
      a.chat_id AS chatId, a.topic_anchor AS topicAnchor, a.bot_id AS botId, a.app_id AS appId,
      a.message_id AS messageId, a.source_at_ms AS sourceTime
    FROM json_each(?) AS ids JOIN topic_admissions a ON a.pending_id = ids.value
    JOIN pending_turns p ON p.id = a.pending_id AND p.bot_id = a.bot_id AND p.chat_id = a.chat_id
      AND p.message_id = a.message_id AND p.started_at_ms = a.started_at_ms`)
    .all(JSON.stringify(turns.map(turn => turn.id))) as unknown as TopicAdmission[]
}

export function findAdmission(
  admissions: readonly TopicAdmission[] | undefined, key: TopicKey, source: InboundLarkMessage,
): TopicAdmission | undefined {
  return admissions?.find(a => a.chatId === key.chatId && a.topicAnchor === key.topicAnchor &&
    a.botId === source.botId && a.appId === source.larkAppId && a.messageId === source.messageId &&
    a.sourceTime === sourceTime(source))
}
