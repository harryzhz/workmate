import type { TopicStatus } from '@workmate/channel-lark'
import type { BridgeDatabase } from './database.js'
import { hydrateRow, type ChatTopicRow, type ChatTopicStatusCounts } from './topic-repo.js'

export interface TaskInteraction {
  readonly id: string
  readonly chatId: string
  readonly anchor?: string
  readonly queued?: boolean
  readonly source: string
  readonly botId: string
  readonly title: string
  readonly updatedAtMs: number
}

export interface TaskQuery {
  readonly view: 'board' | 'list'
  readonly status?: TopicStatus
  readonly source?: string
  readonly botId?: string
  readonly q?: string
  readonly selectedId?: string
  readonly offset: number
  readonly limit: number
  readonly offsets: Record<'active' | 'waiting' | 'done', number>
}

export function taskChatIds(db: BridgeDatabase): string[] {
  const rows = db.prepare('SELECT DISTINCT chat_id FROM chat_topics ORDER BY chat_id').all()
  return rows.map(row => String(row.chat_id))
}

// A retention sweep can remove a ledger row before its last question is settled.
// Such requests, like private chats, remain independently addressable by their own ID.
const REQUESTS = `
  requests AS (
    SELECT r.value AS request, t.rowid AS topic_row
      FROM json_each($pending) r
      LEFT JOIN chat_topics t ON t.chat_id = r.value ->> 'chatId'
        AND t.topic_anchor = r.value ->> 'anchor'
  )`

export function waitingTaskCount(
  db: BridgeDatabase, pending: readonly Pick<TaskInteraction, 'chatId' | 'anchor' | 'queued'>[],
): number {
  const row = db.prepare(`WITH ${REQUESTS}
    SELECT (SELECT COUNT(*) FROM chat_topics WHERE status = 'waiting')
         + (SELECT COUNT(*) FROM requests WHERE topic_row IS NULL AND NOT COALESCE(request ->> 'queued', 0)) AS waiting`
  ).get({ $pending: JSON.stringify(pending) })!
  return Number(row.waiting)
}

// Only page keys and ordering fields participate in the window. Fetch the full
// topic record after slicing so older waiting topics cannot fall off a global cap.
const TASK_PAGE = `
  WITH ${REQUESTS},
  latest AS (
    SELECT topic_row, request ->> 'title' AS fallback, MAX(request ->> 'updatedAtMs') AS last_request
      FROM requests WHERE topic_row IS NOT NULL GROUP BY topic_row
  ),
  tasks AS (
    SELECT json_array(t.chat_id, t.topic_anchor) AS task_id, t.rowid AS topic_row,
           'group:' || t.chat_id AS source, t.owner_bot_id AS bot_id, t.status AS task_status,
           COALESCE(NULLIF(t.title, ''), latest.fallback, '未命名话题') AS task_title,
           MAX(t.updated_at_ms, COALESCE(latest.last_request, 0)) AS task_updated
      FROM chat_topics t LEFT JOIN latest ON latest.topic_row = t.rowid
    UNION ALL
    SELECT request ->> 'id', NULL, request ->> 'source', request ->> 'botId',
           CASE WHEN request ->> 'queued' THEN 'active' ELSE 'waiting' END, request ->> 'title', request ->> 'updatedAtMs'
      FROM requests WHERE topic_row IS NULL
  ),
  filtered AS (
    SELECT * FROM tasks
      WHERE ($source = '' OR source = $source) AND ($bot = '' OR bot_id = $bot)
        AND ($q = '' OR instr(lower(task_title), lower($q)) > 0
             OR source IN (SELECT value FROM json_each($sources))
             OR bot_id IN (SELECT value FROM json_each($bots)))
  ),
  totals AS (
    SELECT COUNT(*) FILTER (WHERE task_status = 'waiting') AS waiting,
           COUNT(*) FILTER (WHERE task_status = 'active') AS active,
           COUNT(*) FILTER (WHERE task_status = 'done') AS done,
           COUNT(*) FILTER (WHERE task_status = 'failed') AS failed,
           COUNT(*) FILTER (WHERE task_status = 'unverified') AS unverified,
           (SELECT COUNT(*) FROM tasks WHERE task_status = 'waiting') AS waiting_total
      FROM filtered
  ),
  ranked AS (
    SELECT *, ROW_NUMBER() OVER (
      PARTITION BY CASE WHEN $board THEN task_status END ORDER BY task_updated DESC, task_id
    ) AS position,
    CASE WHEN NOT $board THEN $offset WHEN task_status = 'waiting' THEN $waiting
         WHEN task_status = 'active' THEN $active ELSE $done END AS start
    FROM filtered WHERE CASE WHEN $board THEN task_status IN ('waiting','active','done')
                             ELSE $status = '' OR task_status = $status END
  ),
  page AS (
    SELECT task_id, topic_row, source, bot_id, task_title, task_updated, 1 AS visible
      FROM ranked WHERE position > start AND position <= start + $limit
    UNION ALL
    SELECT task_id, topic_row, source, bot_id, task_title, task_updated, 0
      FROM tasks WHERE task_id = $selected
  )
  SELECT totals.*, page.*, t.* FROM totals LEFT JOIN page ON 1
    LEFT JOIN chat_topics t ON t.rowid = page.topic_row
    ORDER BY page.task_updated DESC, page.task_id`

interface TaskRow extends ChatTopicRow, ChatTopicStatusCounts {
  readonly waiting_total: number
  readonly task_id: string | null
  readonly topic_row: number | null
  readonly source: string
  readonly bot_id: string
  readonly task_title: string
  readonly task_updated: number
  readonly visible: number
}

function matchingIds(labels: ReadonlyMap<string, string>, query: string): string {
  return JSON.stringify(query
    ? Array.from(labels).filter(([, name]) => name.toLowerCase().includes(query)).map(([id]) => id)
    : [])
}

export function queryTasks(
  db: BridgeDatabase, query: TaskQuery, pending: readonly TaskInteraction[],
  sources: ReadonlyMap<string, string>, bots: ReadonlyMap<string, string>,
) {
  const q = query.q?.trim().toLowerCase() ?? ''
  const rows = db.prepare(TASK_PAGE).all({
    $pending: JSON.stringify(pending),
    $source: query.source ?? '', $bot: query.botId ?? '', $q: q,
    $sources: matchingIds(sources, q), $bots: matchingIds(bots, q),
    $board: query.view === 'board' ? 1 : 0, $status: query.status ?? '',
    $offset: query.offset, $limit: query.limit, $selected: query.selectedId ?? '',
    $waiting: query.offsets.waiting, $active: query.offsets.active, $done: query.offsets.done,
  }) as unknown as TaskRow[]
  const { waiting, active, done, failed, unverified, waiting_total } = rows[0]!
  return {
    counts: { waiting, active, done, ...(failed && { failed }), ...(unverified && { unverified }) },
    waitingTotal: waiting_total,
    rows: rows.flatMap(row => row.task_id ? [{
      id: row.task_id,
      source: row.source,
      botId: row.bot_id,
      title: row.task_title,
      updatedAtMs: row.task_updated,
      visible: Boolean(row.visible),
      topic: row.topic_row === null ? undefined : hydrateRow(row),
    }] : []),
  }
}
