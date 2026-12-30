import type { InboundLarkMessage, PeerCollabEventRecord } from '@workmate/channel-lark'
import type { BridgeDatabase } from './database.js'
import type { TopicRepo } from './topic-repo.js'
import type { TopicKey } from './topic-evidence.js'

type Delivery = Pick<InboundLarkMessage, 'senderType' | 'messageId' | 'botId' | 'larkAppId'>

// A receiver can finish before the sender receives its API response. Retain only
// recent receiver keys for that race. Never evict unclaimed work with receipts.
const MAX_RECEIPTS_PER_TOPIC = 512
const MAX_OPEN_PER_TOPIC = 512

export interface HandoffIdentity {
  readonly targetAppId?: string
  readonly rootId?: string
  readonly sourceAtMs?: number
}

export function trackHandoff(
  db: BridgeDatabase, repo: TopicRepo, event: PeerCollabEventRecord,
  identity: HandoffIdentity,
): TopicKey | undefined {
  if (event.kind !== 'handoff' || event.status !== 'ok' || !event.triggerMessageId) return
  const threadId = event.threadId ?? (event.threadAnchor?.startsWith('omt_') ? event.threadAnchor : undefined)
  const rootId = identity.rootId ?? (threadId ? undefined : event.threadAnchor)
  const topic = (threadId && repo.findTopicByThread(event.chatId, threadId)) ||
    (rootId && repo.resolveTopic(event.chatId, { topicAnchor: rootId, rootMessageId: rootId }))
  if (!topic || topic.closedAtMs != null || (topic.threadId && threadId && topic.threadId !== threadId)) return
  if (topic.lastClosedAtMs != null && (identity.sourceAtMs ?? event.createdAtMs) <= topic.lastClosedAtMs) return

  // Open IDs are app-scoped. An unresolvable remote target is never treated as
  // a wildcard for whichever local partner happens to answer the thread next.
  const target = event.toBotId ? 'bot:' + event.toBotId : identity.targetAppId ? 'app:' + identity.targetAppId
    : event.toOpenId ? 'remote' : undefined
  if (!target) return
  // Beyond the bound retain a single unresolved flag. Loss of correlation is
  // never evidence of completion, even after all individually tracked peers finish.
  const inserted = db.prepare(`WITH capacity AS (
    SELECT count(*) < $limit AS available FROM topic_handoffs
      WHERE chat_id = $chat AND topic_anchor = $anchor AND received = 0 AND trigger_id <> ''
    )
    INSERT OR IGNORE INTO topic_handoffs(chat_id, topic_anchor, trigger_id, target, received)
    SELECT $chat, $anchor, iif(available, $trigger, ''), iif(available, $target, ''), 0 FROM capacity
    WHERE NOT EXISTS (SELECT 1 FROM topic_handoffs WHERE chat_id = $chat AND topic_anchor = $anchor
      AND trigger_id = $trigger AND target = $target)`).run({
      $chat: topic.chatId, $anchor: topic.topicAnchor, $trigger: event.triggerMessageId,
      $target: target, $limit: MAX_OPEN_PER_TOPIC,
    })
  return inserted.changes ? { chatId: topic.chatId, topicAnchor: topic.topicAnchor } : undefined
}

/** Snapshot only open triggers for this verified recipient. A reservation must not consume them. */
export function pendingHandoffTriggers(
  db: BridgeDatabase, key: TopicKey, recipient: Pick<Delivery, 'botId' | 'larkAppId'>,
): Set<string> {
  const rows = db.prepare(`SELECT trigger_id FROM topic_handoffs
    WHERE chat_id = ? AND topic_anchor = ? AND received = 0 AND trigger_id <> ''
      AND target IN (?, ?)`)
    .all(key.chatId, key.topicAnchor, 'bot:' + recipient.botId, 'app:' + recipient.larkAppId)
  return new Set(rows.map(row => String(row.trigger_id)))
}

export function receiveHandoff(db: BridgeDatabase, key: TopicKey, msg: Delivery): void {
  if (msg.senderType !== 'bot' || !msg.messageId || !msg.botId) return
  const accept = db.prepare(`INSERT INTO topic_handoffs(chat_id, topic_anchor, trigger_id, target, received)
    VALUES (?, ?, ?, ?, 1) ON CONFLICT DO UPDATE SET received = 1`)
  accept.run(key.chatId, key.topicAnchor, msg.messageId, 'bot:' + msg.botId)
  if (msg.larkAppId) accept.run(key.chatId, key.topicAnchor, msg.messageId, 'app:' + msg.larkAppId)
  db.prepare(`DELETE FROM topic_handoffs WHERE rowid IN (
    SELECT rowid FROM topic_handoffs WHERE received = 1 AND chat_id = ? AND topic_anchor = ?
    ORDER BY rowid DESC LIMIT -1 OFFSET ?
  )`).run(key.chatId, key.topicAnchor, MAX_RECEIPTS_PER_TOPIC)
}

// The local bus records dispatch before admission. Refusal can only retire that
// existing link, never create a receipt for an untracked or already removed topic.
export function refuseLocalHandoff(db: BridgeDatabase, key: TopicKey, msg: Delivery): void {
  db.prepare(`DELETE FROM topic_handoffs
    WHERE chat_id = ? AND topic_anchor = ? AND trigger_id = ? AND target IN (?, ?) AND received = 0`)
    .run(key.chatId, key.topicAnchor, msg.messageId, 'bot:' + msg.botId, 'app:' + msg.larkAppId)
}
