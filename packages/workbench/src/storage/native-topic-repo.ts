import { randomUUID } from 'node:crypto'
import type { TopicStatus } from '@workmate/channel-lark'
import type { BridgeDatabase } from './database.js'

export interface NativeListRow {
  chat_id: string
  bot_id: string
  app_id: string
  list_name: string
  list_guid: string | null
  active_guid: string | null
  waiting_guid: string | null
  done_guid: string | null
  enabled: number
  creating: number
  last_error: string | null
  retry_code: string | null
  blocked: number
}

export interface NativeTaskRow {
  chat_id: string
  topic_anchor: string
  task_guid: string | null
  create_token: string
  creating: number
  revision: number
  retry_code: string | null
  attempt_token: string | null
  attempt_hash: string | null
  attempted_at_ms: number | null
  attempt_summary: string | null
  assignee_app: string | null
}

export type SectionIds = Record<TopicStatus, string>

export class NativeTopicRepo {
  constructor(private readonly db: BridgeDatabase) {}

  get(chatId: string): NativeListRow | undefined {
    return this.db.prepare('SELECT * FROM native_topic_lists WHERE chat_id = ?').get(chatId) as NativeListRow | undefined
  }

  chatsToResume(botId: string): string[] {
    const rows = this.db.prepare(`SELECT DISTINCT l.chat_id FROM native_topic_lists l
      JOIN native_topic_tasks t ON t.chat_id = l.chat_id
      JOIN chat_topics c ON c.chat_id = t.chat_id AND c.topic_anchor = t.topic_anchor
      WHERE l.enabled = 1 AND l.blocked = 0 AND t.pending <> 0 AND (l.bot_id = ? OR c.owner_bot_id = ?)`)
      .all(botId, botId) as Array<{ chat_id: string }>
    return rows.map((r) => r.chat_id)
  }

  retryFailed(chatId: string, botId: string): void {
    this.db.prepare(`UPDATE native_topic_tasks SET pending = 1, revision = revision + 1
      WHERE chat_id = ? AND pending = -1 AND (
        EXISTS (SELECT 1 FROM native_topic_lists WHERE chat_id = ? AND bot_id = ?)
        OR topic_anchor IN (SELECT topic_anchor FROM chat_topics WHERE chat_id = ? AND owner_bot_id = ?)
      )`).run(chatId, chatId, botId, chatId, botId)
  }

  reserve(chatId: string, botId: string, appId: string): NativeListRow {
    this.db.prepare(`INSERT INTO native_topic_lists(chat_id, bot_id, app_id, list_name)
      VALUES (?, ?, ?, ?) ON CONFLICT(chat_id) DO UPDATE SET
        bot_id = excluded.bot_id, app_id = excluded.app_id
      WHERE list_guid IS NULL AND creating = 0`)
      .run(chatId, botId, appId, 'WorkMate 任务看板 · ' + randomUUID().slice(0, 12))
    return this.get(chatId)!
  }

  confirmListMissing(chatId: string): string {
    const row = this.db.prepare(`UPDATE native_topic_lists SET retry_code = COALESCE(retry_code, lower(hex(randomblob(6))))
      WHERE chat_id = ? AND creating = 1 AND list_guid IS NULL RETURNING retry_code`).get(chatId) as { retry_code: string } | undefined
    if (!row) throw new Error('清单创建状态已变化')
    return row.retry_code
  }

  claimList(row: NativeListRow, retryCode?: string): void {
    const result = this.db.prepare(`UPDATE native_topic_lists SET creating = 1, retry_code = NULL
      WHERE chat_id = ? AND bot_id = ? AND app_id = ? AND list_guid IS NULL
        AND creating = ? AND retry_code IS ?`)
      .run(row.chat_id, row.bot_id, row.app_id, retryCode ? 1 : 0, retryCode ?? null)
    if (!result.changes) throw new Error('清单创建状态已变化')
  }

  saveList(chatId: string, guid: string | null): void {
    const result = this.db.prepare(`UPDATE native_topic_lists SET list_guid = ?, creating = 0, retry_code = NULL
      WHERE chat_id = ? AND list_guid IS NULL`).run(guid, chatId)
    if (!result.changes) throw new Error('清单绑定已变化')
  }

  enable(chatId: string, sections: SectionIds): void {
    this.db.transaction(() => {
      const result = this.db.prepare(`UPDATE native_topic_lists SET enabled = 1, blocked = 0,
        active_guid = ?, waiting_guid = ?, done_guid = ?, last_error = NULL
        WHERE chat_id = ? AND list_guid IS NOT NULL`)
        .run(sections.active, sections.waiting, sections.done, chatId)
      if (!result.changes) throw new Error('无法保存清单分组')
      this.enqueue(chatId)
    })
  }

  disable(chatId: string): void {
    this.db.transaction(() => {
      this.db.prepare('UPDATE native_topic_lists SET enabled = 0, retry_code = NULL WHERE chat_id = ?').run(chatId)
      this.db.prepare('UPDATE native_topic_tasks SET retry_code = NULL WHERE chat_id = ?').run(chatId)
    })
  }

  setError(chatId: string, error: string | null, block = false): void {
    this.db.prepare('UPDATE native_topic_lists SET last_error = ?, blocked = max(blocked, ?) WHERE chat_id = ?')
      .run(error, block ? 1 : 0, chatId)
  }

  // A new revision arriving during an API call remains pending after that call settles.
  enqueue(chatId: string, anchor?: string): boolean {
    const result = this.db.prepare(`INSERT INTO native_topic_tasks(chat_id, topic_anchor, create_token)
      SELECT t.chat_id, t.topic_anchor, lower(hex(randomblob(16)))
      FROM chat_topics t JOIN native_topic_lists l ON t.chat_id = l.chat_id
      WHERE l.enabled = 1 AND t.chat_id = ? ${anchor ? 'AND t.topic_anchor = ?' : ''}
      ON CONFLICT(chat_id, topic_anchor) DO UPDATE SET revision = revision + 1, pending = 1`)
      .run(chatId, ...(anchor ? [anchor] : []))
    return Boolean(result.changes)
  }

  pending(chatId: string, limit: number): NativeTaskRow[] {
    return this.db.prepare(`SELECT * FROM native_topic_tasks WHERE chat_id = ? AND pending = 1
      ORDER BY creating DESC, topic_anchor LIMIT ?`).all(chatId, limit) as unknown as NativeTaskRow[]
  }

  outstanding(chatId: string): number {
    return Number((this.db.prepare(`SELECT count(*) AS n FROM native_topic_tasks
      WHERE chat_id = ? AND pending <> 0`).get(chatId) as { n: number }).n)
  }

  taskForRetry(chatId: string, code: string): NativeTaskRow | undefined {
    return this.db.prepare(`SELECT * FROM native_topic_tasks WHERE chat_id = ? AND retry_code = ?
      AND creating = 1 AND task_guid IS NULL`).get(chatId, code) as NativeTaskRow | undefined
  }

  confirmTaskMissing(task: NativeTaskRow): string {
    const row = this.db.prepare(`UPDATE native_topic_tasks SET retry_code = COALESCE(retry_code, lower(hex(randomblob(6))))
      WHERE chat_id = ? AND topic_anchor = ? AND creating = 1 AND task_guid IS NULL
        AND attempt_token IS ? RETURNING retry_code`)
      .get(task.chat_id, task.topic_anchor, task.attempt_token) as { retry_code: string } | undefined
    if (!row) throw new Error('任务创建状态已变化')
    return row.retry_code
  }

  claimTask(row: NativeTaskRow, attempt: {
    token: string; hash: string; summary: string; ownerApp?: string; retryCode?: string
  }): void {
    const result = this.db.prepare(`UPDATE native_topic_tasks SET creating = 1, retry_code = NULL,
        attempt_token = ?, attempt_hash = ?, attempted_at_ms = ?, attempt_summary = ?, assignee_app = ?
      WHERE chat_id = ? AND topic_anchor = ? AND task_guid IS NULL AND revision = ?
        AND creating = ? AND retry_code IS ? AND attempt_token IS ?`)
      .run(attempt.token, attempt.hash, Date.now(), attempt.summary, attempt.ownerApp ?? null,
        row.chat_id, row.topic_anchor, row.revision, attempt.retryCode ? 1 : 0, attempt.retryCode ?? null, row.attempt_token)
    if (!result.changes) throw new Error('任务创建状态已变化')
  }

  saveTask(row: NativeTaskRow, guid: string | null): void {
    const result = this.db.prepare(`UPDATE native_topic_tasks SET task_guid = ?, creating = 0,
        attempt_token = NULL, attempt_hash = NULL, attempted_at_ms = NULL, attempt_summary = NULL, retry_code = NULL
      WHERE chat_id = ? AND topic_anchor = ? AND task_guid IS NULL`).run(guid, row.chat_id, row.topic_anchor)
    if (!result.changes) throw new Error('任务对应关系已变化')
  }

  saveAssignee(row: NativeTaskRow, appId?: string): void {
    this.db.prepare('UPDATE native_topic_tasks SET assignee_app = ? WHERE chat_id = ? AND topic_anchor = ?')
      .run(appId ?? null, row.chat_id, row.topic_anchor)
  }

  finish(row: NativeTaskRow, success: boolean): void {
    this.db.prepare(`UPDATE native_topic_tasks SET pending = ?
      WHERE chat_id = ? AND topic_anchor = ? AND revision = ?`)
      .run(success ? 0 : -1, row.chat_id, row.topic_anchor, row.revision)
  }
}
