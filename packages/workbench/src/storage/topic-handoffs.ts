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
  readonly sourceIds?: readonly string[]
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
  const destination = event.toBotId ? 'bot:' + event.toBotId : identity.targetAppId ? 'app:' + identity.targetAppId
    : event.toOpenId ? 'remote' : undefined
  if (!destination) return
  const trigger = event.triggerMessageId
  const key = { chatId: topic.chatId, topicAnchor: topic.topicAnchor }
  const native = nativeDispatch(db, event, identity, destination)
  const target = native ? JSON.stringify(native) : destination
  if (native) {
    const prior = db.prepare(`SELECT 1 FROM topic_handoffs
      WHERE chat_id = $chat AND topic_anchor = $anchor AND trigger_id = $trigger
        AND (target = $to OR CASE WHEN json_valid(target) THEN
          target ->> 'to' = $to AND target ->> 'app' = $app AND target ->> 'from' = $sender END)
      LIMIT 1`).get({ $chat: key.chatId, $anchor: key.topicAnchor, $trigger: trigger,
        $to: destination, $app: native.app, $sender: native.from })
    if (prior) return
    const early = db.prepare(`DELETE FROM topic_handoffs WHERE chat_id = ? AND topic_anchor = ?
      AND trigger_id = ? AND target = ? AND received = 1`).run(key.chatId, key.topicAnchor, trigger,
        terminalKey(native.from, destination, native.app))
    if (early.changes) {
      recordTerminal(db, key, trigger, target)
      return key
    }
  }
  return openHandoff(db, key, trigger, target) ? key : undefined
}

// v47 leaves the target key opaque. Keep the two original bot:/app: keys for
// normal receipts and local delivery. Native dispatches need the sender too.
function nativeDispatch(
  db: BridgeDatabase, event: PeerCollabEventRecord, identity: HandoffIdentity, destination: string,
) {
  if (event.mode !== 'feishu' || !event.fromBotId) return
  const app = identity.targetAppId || (event.toBotId &&
    db.prepare('SELECT lark_app_id FROM bots WHERE id = ?').get(event.toBotId)?.lark_app_id)
  if (typeof app !== 'string' || !app) return
  return { from: event.fromBotId, to: destination, app, session: event.fromSessionId, sources: identity.sourceIds }
}

function openHandoff(db: BridgeDatabase, key: TopicKey, trigger: string, target: string): boolean {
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
      $chat: key.chatId, $anchor: key.topicAnchor, $trigger: trigger,
      $target: target, $limit: MAX_OPEN_PER_TOPIC,
    })
  return !!inserted.changes
}

// Legacy and local targets use bot:/app: keys. Native dispatches also keep their
// sender and original source so a terminal receipt cannot finish a different turn.
const MATCH_RECIPIENT = `CASE WHEN json_valid(target) THEN
    target ->> 'to' IN ($bot, $app) AND target ->> 'app' = $appId
  ELSE target IN ($bot, $app) END`

function recipientKeys(key: TopicKey, recipient: Pick<Delivery, 'botId' | 'larkAppId'>) {
  return { $chat: key.chatId, $anchor: key.topicAnchor, $bot: 'bot:' + recipient.botId,
    $app: 'app:' + recipient.larkAppId, $appId: recipient.larkAppId }
}

function terminalKey(sender: string, destination: string, app: string): string {
  return 'exit:' + JSON.stringify([sender, destination, app])
}

function trimReceipts(db: BridgeDatabase, key: TopicKey) {
  db.prepare(`DELETE FROM topic_handoffs WHERE rowid IN (
    SELECT rowid FROM topic_handoffs WHERE received = 1 AND chat_id = ? AND topic_anchor = ?
    ORDER BY rowid DESC LIMIT -1 OFFSET ?
  )`).run(key.chatId, key.topicAnchor, MAX_RECEIPTS_PER_TOPIC)
}

// If the sender has already exited, change only that handoff's fallback result.
// A newer answer, an independent failure and the ordering fields must survive.
function recordTerminal(db: BridgeDatabase, key: TopicKey, trigger: string, target: string) {
  db.prepare(`INSERT OR REPLACE INTO topic_handoffs(chat_id, topic_anchor, trigger_id, target, received)
    VALUES (?, ?, ?, ?, 1)`).run(key.chatId, key.topicAnchor, trigger, target)
  db.prepare(`UPDATE chat_topics SET task_outcome = 'silent'
    WHERE chat_id = $chat AND topic_anchor = $anchor AND task_outcome = 'handoff'
      AND closed_at_ms IS NULL AND task_follow_up_error IS NULL
      AND task_result_session_id = $target ->> 'session'
      AND task_source_id IN (SELECT value FROM json_each($target, '$.sources'))`)
    .run({ $chat: key.chatId, $anchor: key.topicAnchor, $target: target })
  trimReceipts(db, key)
}

/** If the sender exits last, apply the same receipt to the exact sending turn. */
export function hasTerminalHandoff(db: BridgeDatabase, key: TopicKey, source: string, session?: string): boolean {
  if (!session) return false
  return !!db.prepare(`SELECT 1 FROM topic_handoffs WHERE chat_id = ? AND topic_anchor = ? AND received = 1
    AND CASE WHEN json_valid(target) THEN target ->> 'session' = ?
      AND ? IN (SELECT value FROM json_each(target, '$.sources')) END LIMIT 1`)
    .get(key.chatId, key.topicAnchor, session, source)
}

export function terminateHandoff(db: BridgeDatabase, key: TopicKey, msg: Delivery, sender: string): boolean {
  const keys = { ...recipientKeys(key, msg), $trigger: msg.messageId }
  const matched = db.prepare(`SELECT target, received FROM topic_handoffs
    WHERE chat_id = $chat AND topic_anchor = $anchor AND trigger_id = $trigger
      AND ${MATCH_RECIPIENT} AND CASE WHEN json_valid(target) THEN target ->> 'from' = $sender ELSE received = 1 END`)
    .get({ ...keys, $sender: sender })
  if (matched) {
    if (matched.received) return false
    recordTerminal(db, key, msg.messageId, String(matched.target))
    return true
  }
  // Only the exact sender's future acknowledgement can consume these bounded keys.
  const save = db.prepare(`INSERT OR IGNORE INTO topic_handoffs(chat_id, topic_anchor, trigger_id, target, received)
    VALUES (?, ?, ?, ?, 1)`)
  for (const destination of [keys.$bot, keys.$app]) {
    save.run(key.chatId, key.topicAnchor, msg.messageId, terminalKey(sender, destination, msg.larkAppId))
  }
  trimReceipts(db, key)
  return false
}

/** Snapshot only open triggers for this verified recipient. A reservation must not consume them. */
export function pendingHandoffTriggers(
  db: BridgeDatabase, key: TopicKey, recipient: Pick<Delivery, 'botId' | 'larkAppId'>,
): Set<string> {
  const rows = db.prepare(`SELECT trigger_id FROM topic_handoffs
    WHERE chat_id = $chat AND topic_anchor = $anchor AND received = 0 AND trigger_id <> ''
      AND ${MATCH_RECIPIENT}`).all(recipientKeys(key, recipient))
  return new Set(rows.map(row => String(row.trigger_id)))
}

export function receiveHandoff(db: BridgeDatabase, key: TopicKey, msg: Delivery): void {
  if (msg.senderType !== 'bot' || !msg.messageId || !msg.botId) return
  db.transaction(() => {
    db.prepare(`DELETE FROM topic_handoffs WHERE chat_id = $chat AND topic_anchor = $anchor
      AND trigger_id = $trigger AND received = 0 AND json_valid(target) AND ${MATCH_RECIPIENT}`)
      .run({ ...recipientKeys(key, msg), $trigger: msg.messageId })
    const accept = db.prepare(`INSERT INTO topic_handoffs(chat_id, topic_anchor, trigger_id, target, received)
      VALUES (?, ?, ?, ?, 1) ON CONFLICT DO UPDATE SET received = 1`)
    accept.run(key.chatId, key.topicAnchor, msg.messageId, 'bot:' + msg.botId)
    if (msg.larkAppId) accept.run(key.chatId, key.topicAnchor, msg.messageId, 'app:' + msg.larkAppId)
    trimReceipts(db, key)
  })
}

// The local bus records dispatch before admission. Refusal can only retire that
// existing link, never create a receipt for an untracked or already removed topic.
export function refuseLocalHandoff(db: BridgeDatabase, key: TopicKey, msg: Delivery): void {
  db.prepare(`DELETE FROM topic_handoffs
    WHERE chat_id = ? AND topic_anchor = ? AND trigger_id = ? AND target IN (?, ?) AND received = 0`)
    .run(key.chatId, key.topicAnchor, msg.messageId, 'bot:' + msg.botId, 'app:' + msg.larkAppId)
}
