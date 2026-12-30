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
  readonly sessionId: string | null
}

export function isLater(a: ExecutionOrder | undefined, b: ExecutionOrder): boolean {
  return !!a && (a.startedAtMs > b.startedAtMs || (a.startedAtMs === b.startedAtMs && a.order > b.order))
}

/** Registration order is only a fallback for batches without any recorded admissions. */
export function latestMember<T>(
  members: readonly T[], position: (member: T) => ExecutionOrder | undefined,
): T | undefined {
  let latest: T | undefined
  let order: ExecutionOrder | undefined
  for (const member of members) {
    const candidate = position(member)
    if (order && !isLater(candidate, order)) continue
    latest = member
    order = candidate
  }
  return latest
}

export function sourceTime(msg: { createTimeMs?: number; createTimeEstimated?: boolean }): number | null {
  return !msg.createTimeEstimated && msg.createTimeMs != null && Number.isFinite(msg.createTimeMs) ? msg.createTimeMs : null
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
export function captureAdmissions(db: BridgeDatabase, turns: readonly Pick<LarkPendingTurn, 'id'>[]): TopicAdmission[] {
  // Older builds could bind an early peer receipt to an unrelated failure.
  // Use each persisted turn's route, since a recovered batch may also contain a real retry.
  return db.prepare(`SELECT a.seq AS "order", a.started_at_ms AS startedAtMs,
      CASE WHEN p.trigger = 'peer-collab' AND p.inbound_msg_json ->> 'senderType' = 'bot'
        THEN NULL ELSE a.retry_of END AS retryOf,
      a.chat_id AS chatId, a.topic_anchor AS topicAnchor, a.bot_id AS botId, a.app_id AS appId,
      a.message_id AS messageId, a.source_at_ms AS sourceTime, p.session_id AS sessionId
    FROM json_each(?) AS ids JOIN topic_admissions a ON a.pending_id = ids.value
    JOIN pending_turns p ON p.id = a.pending_id AND p.bot_id = a.bot_id AND p.chat_id = a.chat_id
      AND p.message_id = a.message_id AND p.started_at_ms = a.started_at_ms
      AND a.app_id = p.inbound_msg_json ->> 'larkAppId'`)
    .all(JSON.stringify(turns.map(turn => turn.id))) as unknown as TopicAdmission[]
}

export function findAdmission(
  admissions: readonly TopicAdmission[] | undefined, key: TopicKey, source: InboundLarkMessage,
): TopicAdmission | undefined {
  return admissions?.find(a => a.chatId === key.chatId && a.topicAnchor === key.topicAnchor &&
    a.botId === source.botId && a.appId === source.larkAppId && a.messageId === source.messageId &&
    a.sourceTime === sourceTime(source))
}

type DeliveredSource = Pick<InboundLarkMessage, 'botId' | 'larkAppId' | 'messageId'>
const MAX_DELIVERED_SOURCES = 512

export function rememberDeliveredSources(db: BridgeDatabase, topic: TopicKey, sources: readonly DeliveredSource[]): void {
  const remember = db.prepare(`INSERT INTO topic_delivered_sources
    (chat_id, topic_anchor, bot_id, app_id, message_id) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
  for (const source of sources) {
    if (!source.botId || !source.larkAppId || !source.messageId) continue
    remember.run(topic.chatId, topic.topicAnchor, source.botId, source.larkAppId, source.messageId)
  }
  db.prepare(`DELETE FROM topic_delivered_sources WHERE rowid IN (
      SELECT rowid FROM topic_delivered_sources WHERE chat_id = ? AND topic_anchor = ?
      ORDER BY rowid DESC LIMIT -1 OFFSET ?
    )`).run(topic.chatId, topic.topicAnchor, MAX_DELIVERED_SOURCES)
}

/** Freeze the prior credits for a recovery, so its own receipt cannot invalidate it during finish. */
export function deliveredMessageIds(db: BridgeDatabase, topic: TopicKey, recipient: DeliveredSource): Set<string> {
  if (!recipient.botId || !recipient.larkAppId) return new Set()
  const rows = db.prepare(`SELECT message_id FROM topic_delivered_sources
    WHERE chat_id = ? AND topic_anchor = ? AND bot_id = ? AND app_id = ?`)
    .all(topic.chatId, topic.topicAnchor, recipient.botId, recipient.larkAppId)
  return new Set(rows.map(row => String(row.message_id)))
}
