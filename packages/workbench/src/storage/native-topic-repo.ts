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
}

export interface NativeTaskRow {
  chat_id: string
  topic_anchor: string
  task_guid: string | null
  create_token: string
  creating: number
  revision: number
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
      WHERE l.enabled = 1 AND t.pending <> 0 AND (l.bot_id = ? OR c.owner_bot_id = ?)`)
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

  claimList(chatId: string): boolean {
    return Boolean(this.db.prepare(`UPDATE native_topic_lists SET creating = 1
      WHERE chat_id = ? AND list_guid IS NULL AND creating = 0`).run(chatId).changes)
  }

  saveList(chatId: string, guid: string | null): void {
    const result = this.db.prepare(`UPDATE native_topic_lists SET list_guid = ?, creating = 0
      WHERE chat_id = ? AND list_guid IS NULL`).run(guid, chatId)
    if (!result.changes) throw new Error('清单绑定已变化')
  }

  enable(chatId: string, sections: SectionIds): void {
    this.db.transaction(() => {
      const result = this.db.prepare(`UPDATE native_topic_lists SET enabled = 1,
        active_guid = ?, waiting_guid = ?, done_guid = ?, last_error = NULL
        WHERE chat_id = ? AND list_guid IS NOT NULL`)
        .run(sections.active, sections.waiting, sections.done, chatId)
      if (!result.changes) throw new Error('无法保存清单分组')
      this.enqueue(chatId)
    })
  }

  disable(chatId: string): void {
    this.db.prepare('UPDATE native_topic_lists SET enabled = 0 WHERE chat_id = ?').run(chatId)
  }

  setError(chatId: string, error: string | null): void {
    this.db.prepare('UPDATE native_topic_lists SET last_error = ? WHERE chat_id = ?').run(error, chatId)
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
      ORDER BY topic_anchor LIMIT ?`).all(chatId, limit) as unknown as NativeTaskRow[]
  }

  outstanding(chatId: string): number {
    return Number((this.db.prepare(`SELECT count(*) AS n FROM native_topic_tasks
      WHERE chat_id = ? AND pending <> 0`).get(chatId) as { n: number }).n)
  }

  claimTask(row: NativeTaskRow): boolean {
    return Boolean(this.db.prepare(`UPDATE native_topic_tasks SET creating = 1
      WHERE chat_id = ? AND topic_anchor = ? AND creating = 0 AND task_guid IS NULL`)
      .run(row.chat_id, row.topic_anchor).changes)
  }

  saveTask(row: NativeTaskRow, guid: string | null): void {
    const result = this.db.prepare(`UPDATE native_topic_tasks SET task_guid = ?, creating = 0
      WHERE chat_id = ? AND topic_anchor = ? AND task_guid IS NULL`).run(guid, row.chat_id, row.topic_anchor)
    if (!result.changes) throw new Error('任务对应关系已变化')
  }

  finish(row: NativeTaskRow, success: boolean): void {
    this.db.prepare(`UPDATE native_topic_tasks SET pending = ?
      WHERE chat_id = ? AND topic_anchor = ? AND revision = ?`)
      .run(success ? 0 : -1, row.chat_id, row.topic_anchor, row.revision)
  }
}
