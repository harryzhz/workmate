import { classifyTopic, type TaskOutcome } from '../topics/topic-lifecycle.js'
import type { BridgeDatabase } from './database.js'

export interface TopicKey {
  readonly chatId: string
  readonly topicAnchor: string
}

interface WorkSource {
  readonly reminderId?: string
  readonly turnId?: string
  readonly turnIds?: readonly string[]
  readonly botId?: string
  readonly includeInterrupted?: boolean
}

export interface TopicWork extends TopicKey {
  readonly pending: boolean
  readonly followUp: boolean
  readonly interrupted?: true
  readonly handoff?: true
  readonly missingHandoff?: true
}

// SQLite extracts addressing fields only. Never bring prompts, message bodies or artifacts into JS.
function workSources(byChat: boolean, source: WorkSource): string {
  const suspended = `status = 'interrupted' AND interrupt_kind IN ('hot_reload', 'graceful_shutdown')
    AND EXISTS (SELECT 1 FROM topic_admissions a WHERE a.pending_id = pending_turns.id)`
  const turns = `
    SELECT CASE WHEN status = 'interrupted' THEN 'interrupted' ELSE 'turn' END AS kind, id, chat_id, session_id,
      CASE WHEN reply_mode = 'new-topic' AND thread IS NULL AND root IS NOT NULL
           THEN coalesce(anchor, message_id) ELSE root END AS root,
      thread, scope, message_id AS message, source_time
    FROM (
      SELECT id, chat_id, session_id, message_id, reply_mode,
        CASE WHEN ${suspended} THEN 'recovering' ELSE status END AS status,
        CASE WHEN coalesce(inbound_msg_json ->> 'createTimeEstimated', 0) = 0
          AND json_type(inbound_msg_json, '$.createTimeMs') IN ('integer','real')
          THEN inbound_msg_json ->> 'createTimeMs' END AS source_time,
        nullif(inbound_msg_json ->> 'rootId', '') AS root,
        nullif(inbound_msg_json ->> 'threadId', '') AS thread,
        nullif(inbound_msg_json ->> 'replyAnchorMessageId', '') AS anchor,
        substr(route_key, instr(route_key, ':') + length(chat_id) + 2) AS scope
      FROM pending_turns
      WHERE (status IN ('running', 'recovering') OR (${source.includeInterrupted ? "status = 'interrupted'" : suspended}))
        AND trigger <> 'p2p'
        AND (inbound_msg_json IS NULL OR json_valid(inbound_msg_json))
        AND coalesce(inbound_msg_json ->> 'chatType', 'group') = 'group'
        AND coalesce(inbound_msg_json ->> 'skipTopicTracking', 0) = 0
        ${byChat ? 'AND chat_id = $chat' : ''}
        ${source.botId !== undefined ? 'AND bot_id = $bot' : ''}
        ${source.turnId !== undefined ? 'AND id = $turn' : ''}
        ${source.turnIds ? 'AND id IN (SELECT value FROM json_each($turns))' : ''}
    )`
  const reminders = reminderSources(byChat, source)
  if (source.turnIds || (source.reminderId === undefined && source.turnId !== undefined)) return turns
  if (source.turnId === undefined && source.reminderId !== undefined) return reminders
  return turns + ' UNION ALL ' + reminders
}

function reminderSources(byChat: boolean, source: WorkSource): string {
  return `
    SELECT 'reminder' AS kind, id, json_extract(payload_json, '$.origin.chatId') AS chat_id,
      CASE WHEN link.reminder_id IS NULL THEN payload_json ->> '$.origin.sourceSessionId' END AS session_id,
      coalesce(link.topic_anchor, nullif(payload_json ->> '$.origin.replyToMessageId', '')) AS root,
      NULL AS thread, NULL AS scope, NULL AS message, NULL AS source_time
    FROM reminders LEFT JOIN topic_reminder_links link ON link.reminder_id = reminders.id
    WHERE status IN ('scheduled', 'pending_confirm', 'running') AND json_valid(payload_json)
      AND archived_at_ms IS NULL AND payload_json ->> '$.origin.chatType' = 'group'
      AND payload_json ->> '$.origin.deliveryMode' = 'thread'
      ${byChat ? "AND json_extract(payload_json, '$.origin.chatId') = $chat" : ''}
      ${source.botId !== undefined ? 'AND bot_id = $bot' : ''}
      ${source.reminderId !== undefined ? 'AND id = $reminder' : ''}`
}

// An explicit target wins over a shared session. Resolve aliases before filtering by
// topic, so a single-topic lookup cannot turn an ambiguous session into a match.
// Drive indexed lookups from the small work set, not the full topic and binding tables.
const RESOLVE_WORK = `
  , session_work AS MATERIALIZED (
    SELECT * FROM work WHERE root IS NULL AND thread IS NULL AND session_id <> ''
      AND coalesce(scope, '') NOT GLOB 'om_*' AND coalesce(scope, '') NOT GLOB 'omt_*'
  ), addressed_bindings AS MATERIALIZED (
    SELECT w.kind, w.id, w.chat_id, b.route_key, b.lark_app_id || ':' || b.chat_id || ':' AS prefix
    FROM work w CROSS JOIN session_bindings b ON b.session_id = w.session_id AND b.chat_id = w.chat_id
    WHERE w.root IS NOT NULL AND b.trigger <> 'p2p' AND coalesce(b.chat_type,'group') = 'group'
      AND b.route_key = coalesce(
        (SELECT route_key FROM session_bindings WHERE route_key = prefix || w.root),
        (SELECT primary_route_key FROM binding_aliases WHERE alias_route_key = prefix || w.root)
      )
  ), links AS (
    SELECT kind, id, chat_id, root AS anchor FROM work WHERE root IS NOT NULL
    UNION ALL SELECT kind, id, chat_id, thread FROM work WHERE thread IS NOT NULL
    UNION ALL SELECT kind, id, chat_id, coalesce(nullif(scope, ''), message)
      FROM work WHERE root IS NULL AND thread IS NULL
    UNION ALL SELECT kind, id, chat_id, substr(route_key, length(prefix) + 1) FROM addressed_bindings
    UNION ALL SELECT b.kind, b.id, b.chat_id, substr(a.alias_route_key, length(b.prefix) + 1)
      FROM addressed_bindings b CROSS JOIN binding_aliases a ON a.primary_route_key = b.route_key
      WHERE instr(a.alias_route_key, b.prefix) = 1
    UNION ALL SELECT w.kind, w.id, w.chat_id, t.topic_anchor FROM session_work w
      CROSS JOIN chat_topics t ON t.latest_session_id = w.session_id AND t.chat_id = w.chat_id
    UNION ALL SELECT w.kind, w.id, w.chat_id, c.task_anchor FROM session_work w
      CROSS JOIN collab_task_sessions c ON c.session_id = w.session_id AND c.chat_id = w.chat_id
      WHERE c.session_scope = 'thread'
    UNION ALL SELECT w.kind, w.id, w.chat_id, substr(b.route_key, length(b.lark_app_id) + length(b.chat_id) + 3)
      FROM session_work w CROSS JOIN session_bindings b ON b.session_id = w.session_id AND b.chat_id = w.chat_id
    UNION ALL SELECT w.kind, w.id, w.chat_id, substr(a.alias_route_key, length(b.lark_app_id) + length(b.chat_id) + 3)
      FROM session_work w CROSS JOIN session_bindings b ON b.session_id = w.session_id AND b.chat_id = w.chat_id
      CROSS JOIN binding_aliases a ON a.primary_route_key = b.route_key
      WHERE instr(a.alias_route_key, b.lark_app_id || ':' || b.chat_id || ':') = 1
  ), hits AS (
    SELECT l.kind, l.id, t.chat_id, t.topic_anchor FROM links l
      CROSS JOIN chat_topics t ON t.chat_id = l.chat_id AND t.topic_anchor = l.anchor
    UNION ALL SELECT l.kind, l.id, t.chat_id, t.topic_anchor FROM links l
      CROSS JOIN chat_topics t ON t.chat_id = l.chat_id AND t.root_message_id = l.anchor
    UNION ALL SELECT l.kind, l.id, t.chat_id, t.topic_anchor FROM links l
      CROSS JOIN chat_topics t ON t.chat_id = l.chat_id AND t.thread_id = l.anchor
  ), resolved AS (
    SELECT kind, id, chat_id, min(topic_anchor) AS anchor FROM hits
    GROUP BY chat_id, kind, id HAVING min(topic_anchor) = max(topic_anchor)
  )`

function aggregateWork(byChat: boolean, source: WorkSource) {
  const targeted = source.turnIds !== undefined || source.turnId !== undefined || source.reminderId !== undefined || source.botId !== undefined
  return `
  , current_work AS (
    SELECT r.kind, r.chat_id, r.anchor FROM resolved r
    CROSS JOIN chat_topics t ON t.chat_id = r.chat_id AND t.topic_anchor = r.anchor
    JOIN work w ON w.kind = r.kind AND w.id = r.id
    WHERE r.kind = 'reminder' OR t.last_closed_at_ms IS NULL OR w.source_time > t.last_closed_at_ms
    ${targeted ? '' : `UNION ALL SELECT iif(trigger_id = '', 'unresolved', 'handoff'), chat_id, topic_anchor FROM topic_handoffs
      WHERE received = 0 ${byChat ? 'AND chat_id = $chat AND topic_anchor = $anchor' : ''}`}
  )
  SELECT chat_id AS chatId, anchor AS topicAnchor,
    max(kind = 'handoff') AS handoff, max(kind = 'unresolved') AS missingHandoff,
    max(kind = 'turn') AS pending, max(kind = 'reminder') AS followUp, max(kind = 'interrupted') AS interrupted
  FROM current_work`
}

// Save only unambiguous, currently open links. The migration releases them on
// retarget, closure or deletion, independently of the lifetime of a binding.
export function rememberTopicReminders(db: BridgeDatabase, reminderId?: string): void {
  db.prepare(`WITH work AS MATERIALIZED (
      ${reminderSources(false, { reminderId })} AND link.reminder_id IS NULL
    ) ${RESOLVE_WORK}
    INSERT INTO topic_reminder_links(reminder_id, chat_id, topic_anchor)
    SELECT id, chat_id, anchor FROM resolved`).run(reminderId === undefined ? {} : { $reminder: reminderId })
}

export function readTopicWork(db: BridgeDatabase, topic?: TopicKey, source: WorkSource = {}): TopicWork[] {
  const sql = `WITH work AS MATERIALIZED (${workSources(!!topic, source)}) ${RESOLVE_WORK} ${aggregateWork(!!topic, source)}
    ${topic ? 'WHERE anchor = $anchor' : ''} GROUP BY chat_id, anchor`
  const rows = db.prepare(sql).all({
    ...(topic && { $chat: topic.chatId, $anchor: topic.topicAnchor }),
    ...(source.botId !== undefined && { $bot: source.botId }),
    ...(source.reminderId !== undefined && { $reminder: source.reminderId }),
    ...(source.turnId !== undefined && { $turn: source.turnId }),
    ...(source.turnIds && { $turns: JSON.stringify(source.turnIds) }),
  }) as unknown as Array<TopicKey & { pending: number; followUp: number; handoff: number; missingHandoff: number; interrupted: number }>
  return rows.map(({ chatId, topicAnchor, pending, followUp, handoff, missingHandoff, interrupted }) => ({
    chatId, topicAnchor, pending: !!pending, followUp: !!followUp,
    ...(handoff && { handoff: true as const }), ...(missingHandoff && { missingHandoff: true as const }),
    ...(interrupted && { interrupted: true as const }),
  }))
}

// Pin the persisted v42 format. Newer renderers or formats do not prove
// that these old rows represented a final, delivered Page.
const LEGACY_PAGE_FORMAT = 'html-sandbox-v1'

// A legacy reply event can also describe a stop notice or an interaction card.
// Only a confirmed final Page receipt tied to one source and one inbound/reply
// trace proves delivery. Missing, pruned or conflicting records stay unverified.
function confirmedHistory(db: BridgeDatabase) {
  const rows = db.prepare(`
    WITH candidates AS MATERIALIZED (
      SELECT t.rowid AS id, t.chat_id, t.topic_anchor, t.thread_id, a.source, a.session,
             a.bot, a.payload ->> 'app' AS app
      FROM live_answers a JOIN chat_topics t
        ON t.latest_session_id = a.session AND t.last_actor_bot_id = a.bot AND t.topic_anchor = a.source
      WHERE t.status = 'active' AND t.status_reason IS NULL AND t.task_outcome IS NULL
        AND t.turn_count = 1 AND t.last_closed_at_ms IS NULL AND t.root_message_id = a.source
        AND a.pending = 0 AND a.message <> '' AND a.source <> '' AND a.session <> ''
        AND json_valid(a.payload) AND a.payload ->> 'format' = ?
        AND a.payload ->> 'group' = 1 AND a.payload ->> 'chat' = t.chat_id AND a.payload ->> 'app' <> ''
        AND a.payload ->> 'id' = a.id AND a.payload ->> 'bot' = a.bot AND a.payload ->> 'session' = a.session
        AND a.payload ->> 'source' = a.source AND a.payload ->> 'message' = a.message
        AND a.payload ->> 'seq' = a.seq AND a.payload ->> 'expires' = a.expires
        AND NOT EXISTS (SELECT 1 FROM live_answers other WHERE other.session = a.session AND other.id <> a.id)
        AND NOT EXISTS (SELECT 1 FROM chat_topics other WHERE other.latest_session_id = a.session AND other.rowid <> t.rowid)
        AND NOT EXISTS (
          SELECT 1 FROM managed_sessions m WHERE m.session_id = a.session
            AND (m.chat_id <> t.chat_id OR m.bot_id <> a.bot OR m.trigger = 'p2p')
        )
        AND NOT EXISTS (
          SELECT 1 FROM session_bindings b WHERE b.session_id = a.session AND
            (b.chat_id <> t.chat_id OR b.bot_id <> a.bot OR b.lark_app_id <> a.payload ->> 'app'
              OR b.chat_type = 'p2p' OR b.trigger = 'p2p')
        )
        AND NOT EXISTS (
          SELECT 1 FROM outbound_card_contents o WHERE o.chat_id = t.chat_id AND o.text = ''
            AND o.message_id IN (SELECT a.source UNION ALL SELECT a.message
              UNION ALL SELECT value FROM json_each(a.payload, '$.preceding')
              UNION ALL SELECT value FROM json_each(a.payload, '$.anchors'))
        )
    ), events AS MATERIALIZED (
      SELECT seq, kind, trace_id, timestamp_ms, route_key, bot_id, chat_id, session_id,
        substr(route_key, instr(route_key, ':') + length(chat_id) + 2) AS scope
      FROM audit_events WHERE kind IN ('inbound', 'reply', 'error', 'silent_skip')
        AND EXISTS (SELECT 1 FROM candidates)
    ), scopes AS (
      SELECT id, chat_id, session, topic_anchor AS anchor FROM candidates
      UNION ALL SELECT id, chat_id, session, thread_id FROM candidates WHERE thread_id IS NOT NULL
    ), traces AS (
      SELECT c.id, min(e.timestamp_ms) FILTER (WHERE e.kind = 'inbound') AS started
      FROM events e JOIN candidates c ON e.session_id = c.session AND e.chat_id = c.chat_id
      GROUP BY c.id
      HAVING count(*) = 2 AND count(DISTINCT e.trace_id) = 1 AND min(length(trim(coalesce(e.trace_id,'')))) > 0
        AND sum(e.kind = 'inbound') = 1 AND sum(e.kind = 'reply') = 1
        AND min(e.seq) FILTER (WHERE e.kind = 'inbound') < max(e.seq) FILTER (WHERE e.kind = 'reply')
        AND min(e.bot_id = c.bot AND coalesce(e.route_key,'') IN
          (c.app || ':' || c.chat_id || ':' || c.topic_anchor, c.app || ':' || c.chat_id || ':' || coalesce(c.thread_id,''))) = 1
    )
    SELECT c.id, c.source, traces.started FROM candidates c JOIN traces USING(id)
    WHERE c.id NOT IN (
      SELECT s.id FROM events e JOIN scopes s ON s.chat_id = e.chat_id AND s.anchor = e.scope
        WHERE e.session_id IS NOT s.session
    ) AND NOT EXISTS (
      SELECT 1 FROM peer_collab_events h WHERE h.chat_id = c.chat_id
        AND (h.thread_anchor IN (c.topic_anchor,c.thread_id) OR h.thread_id = c.thread_id
          OR h.from_session_id = c.session OR h.to_session_id = c.session)
    )`).all(LEGACY_PAGE_FORMAT) as unknown as Array<{ id: number; source: string; started: number }>
  return new Map(rows.map(row => [row.id, row]))
}

interface HistoryRow extends TopicKey {
  readonly id: number
  readonly status: string
  readonly reason: string | null
  readonly outcome: TaskOutcome | null
  readonly followUpError: string | null
}

const REOPEN_REASONS = new Set(['console_reopen', 'board_reopen', 'manual_reopen', 'reopened'])

function previousOutcome(row: HistoryRow, work?: TopicWork): TaskOutcome | undefined {
  if (row.followUpError) return 'failed'
  if (row.outcome === 'manual_reopen') return row.outcome
  if (row.status === 'waiting' || (row.outcome === 'running' && !work?.pending)) return 'interrupted'
  if (row.outcome) return row.outcome
  if (row.status === 'active' && REOPEN_REASONS.has(row.reason ?? '')) return 'manual_reopen'
  if (work?.interrupted) return 'interrupted'
  return undefined
}

function reconcileBatch(
  db: BridgeDatabase,
  rows: HistoryRow[],
  work: Map<string, TopicWork>,
  receipts: ReturnType<typeof confirmedHistory>,
) {
  const changes = []
  for (const row of rows) {
    const activity = work.get(JSON.stringify([row.chatId, row.topicAnchor]))
    const prior = previousOutcome(row, activity)
    const receipt = activity?.pending || prior ? undefined : receipts.get(row.id)
    const outcome = receipt ? 'delivered' : prior
    const next = classifyTopic({
      outcome, waiting: false, pending: !!activity?.pending, followUp: !!activity?.followUp,
      handoff: activity?.handoff, missingHandoff: activity?.missingHandoff,
    })
    if (row.status === next.status && row.reason === next.reason && row.outcome === (outcome ?? null)) continue
    changes.push({ id: row.id, ...next, outcome, source: receipt?.source, started: receipt?.started })
  }
  if (!changes.length) return 0
  return Number(db.prepare(`
    UPDATE chat_topics SET
      status = patch.value ->> 'status', status_reason = patch.value ->> 'reason',
      task_outcome = patch.value ->> 'outcome',
      task_source_at_ms = coalesce(task_source_at_ms, patch.value ->> 'started'),
      task_source_id = coalesce(task_source_id, patch.value ->> 'source')
    FROM json_each(?) AS patch WHERE chat_topics.rowid = patch.value ->> 'id'
  `).run(JSON.stringify(changes)).changes)
}

/**
 * Reconcile before restoring question cards. Manual closes are authoritative.
 * No last-activity bump, pruning, reaction, board refresh or replay of previous operations.
 */
export function reconcileTopicHistory(db: BridgeDatabase): number {
  return db.transaction(() => {
    // Admissions interrupted before registration have no recoverable work.
    db.prepare('DELETE FROM topic_admissions WHERE pending_id IS NULL').run()
    // A receipt may have updated the visible session before that turn finished.
    db.prepare(`UPDATE chat_topics SET latest_session_id = task_result_session_id
      WHERE task_result_session_id IS NOT NULL AND latest_session_id IS NOT task_result_session_id
        AND closed_at_ms IS NULL AND status_reason = 'running'`).run()
    rememberTopicReminders(db)
    const records = readTopicWork(db, undefined, { includeInterrupted: true })
    const work = new Map(records.map(row => [JSON.stringify([row.chatId, row.topicAnchor]), row]))
    const receipts = confirmedHistory(db)
    const page = db.prepare(`SELECT rowid AS id, chat_id AS chatId, topic_anchor AS topicAnchor,
        status, status_reason AS reason, task_outcome AS outcome, task_follow_up_error AS followUpError FROM chat_topics
      WHERE rowid > ? AND (status <> 'done' OR status_reason = 'auto_done')
      ORDER BY rowid LIMIT 256`)
    let cursor = 0
    let changed = 0
    for (;;) {
      const rows = page.all(cursor) as unknown as HistoryRow[]
      if (!rows.length) return changed
      changed += reconcileBatch(db, rows, work, receipts)
      cursor = rows.at(-1)!.id
    }
  })
}
