import { MessageRecalls } from '../message-recalls.js'
import { recallWrites } from '../storage/recall-writes.js'
import { recalledMessageIds } from '../storage/outbound-card-repo.js'
import { APPS_FORMAT, type AppsResponse } from '@workmate/apps'
import type { AppsMessageOrigin } from './message-origin.js'
import type { BridgeDatabase } from '../storage/database.js'

interface Audience {
  id: string
  bot: string
  app: string
  chat: string
  group: boolean
  source: string
  session: string
  seq: number
  message: string
  originKey?: string
  preceding?: string[]
  /** Additional messages actually used as reply targets, excluding the source itself. */
  anchors?: string[]
  expires: number
}

export type AppsAnswer = Audience & NonNullable<AppsResponse['apps']> & { generation?: string }
export type Answer = AppsAnswer

export function answerMessages(answer: Audience) {
  return [answer.source, ...(answer.anchors ?? []), ...(answer.preceding ?? []), answer.message].filter(Boolean)
}

export class AnswerRepository {
  private readonly removal

  constructor(private readonly db: BridgeDatabase, private readonly recalls = new MessageRecalls(db),
    shutdown?: AbortSignal) {
    this.removal = recallWrites(db).apps_answers
    this.removal.flush()
    // Storage may recover just before shutdown, with no subsequent reader.
    shutdown?.addEventListener('abort', () => this.removal.flush(), { once: true })
  }

  hasRecalled(chat: string, group: boolean, bot: string, ids: readonly string[]) {
    // Group recalls are shared across partners. A private conversation belongs to one application.
    return ids.some(id => this.recalls.hasForApps(bot, chat, group, id)) ||
      recalledMessageIds(this.db, ids, { chatId: chat, botId: group ? undefined : bot }).size > 0
  }

  private revoked(answer: Answer) {
    return this.hasRecalled(answer.chat, answer.group, answer.bot, answerMessages(answer))
  }

  insert(answer: AppsAnswer) {
    // A late receipt must be rejected even if BEGIN IMMEDIATE would fail.
    if (this.revoked(answer)) return false
    this.removal.flush()
    const { id, bot, source, message, session, seq, expires } = answer
    return this.db.transaction(() => {
      // The transport records recalls durably, including those received before an ACK.
      if (this.revoked(answer)) return false
      this.db.prepare('DELETE FROM apps_answers WHERE expires <= ?').run(Date.now())
      this.db.prepare(`DELETE FROM apps_answers WHERE id IN (
        SELECT id FROM apps_answers ORDER BY expires DESC LIMIT -1 OFFSET 999)`).run()
      this.db.prepare(`INSERT INTO apps_answers
        (id, bot, source, message, session, seq, expires, payload) VALUES (?,?,?,?,?,?,?,?)`)
        .run(id, bot, source, message, session, seq, expires, JSON.stringify(answer))
      return true
    })
  }

  read(id: string): Answer | undefined {
    this.removal.flush()
    if (this.removal.has(id)) return
    const row = this.db.prepare(`SELECT bot, source, message, session, seq, expires, payload FROM apps_answers
      WHERE id=? AND expires>? AND json_valid(payload)`).get(id, Date.now())
    if (!row) return
    const answer: Answer = JSON.parse(String(row.payload))
    if (!answer || answer.id !== id || answer.bot !== row.bot || answer.source !== row.source ||
        answer.message !== row.message || answer.session !== row.session || answer.seq !== row.seq ||
        answer.expires !== row.expires || typeof answer.group !== 'boolean' || !answer.app || !answer.chat) return
    if (answer.originKey !== undefined && (typeof answer.originKey !== 'string' || !answer.originKey || !answer.preceding?.length)) return
    for (const ids of [answer.anchors, answer.preceding]) {
      if (ids !== undefined && (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !id))) return
    }
    if (this.revoked(answer)) {
      // The recall can precede the workbench callback, or the process can restart before it runs.
      this.removal.apply([id])
      return
    }
    if (answer.format === APPS_FORMAT) {
      return typeof answer.html === 'string' && answer.html.length ? answer : undefined
    }
  }

  recent(session: string, audience: Pick<Audience, 'bot' | 'app' | 'chat' | 'group'>, origin?: AppsMessageOrigin) {
    this.removal.flush()
    const { bot, app, chat, group } = audience
    // Project only the revocation keys. Owner polling never hydrates the HTML payloads.
    const rows = this.db.prepare(`SELECT id, seq, message, source,
        json_extract(payload, '$.anchors') AS anchors, json_extract(payload, '$.preceding') AS preceding
      FROM apps_answers WHERE session=? AND expires>? AND bot=? AND json_valid(payload)
        AND json_extract(payload, '$.app')=? AND json_extract(payload, '$.chat')=?
        AND json_extract(payload, '$.group')=? AND json_extract(payload, '$.format')=?
        AND json_extract(payload, '$.originKey') IS ?
      ORDER BY seq DESC LIMIT 32`).all(session, Date.now(), bot, app, chat, Number(group), APPS_FORMAT, origin?.key ?? null)
    const candidates = rows.flatMap(row => {
      if (this.removal.has(String(row.id))) return []
      if (origin && (row.source !== origin.messageId || row.seq !== origin.body?.seq || row.preceding == null)) return []
      const ids = [String(row.source), String(row.message)]
      for (const name of ['anchors', 'preceding']) {
        const field = row[name]
        if (field == null) continue
        if (typeof field !== 'string' || !field.startsWith('[')) return []
        const values = JSON.parse(field)
        if (!Array.isArray(values) || values.some(id => typeof id !== 'string' || !id)) return []
        if (name === 'preceding' && origin?.body?.ids.some((id, i) => values[i] !== id)) return []
        ids.push(...values)
      }
      return [{ seq: Number(row.seq), ids }]
    })
    const revoked = recalledMessageIds(this.db, candidates.flatMap(c => c.ids), {
      chatId: chat, botId: group ? undefined : bot,
    })
    return candidates.filter(c => !c.ids.some(id => revoked.has(id) || this.recalls.hasForApps(bot, chat, group, id)))
      .map(c => c.seq)
  }

  locate(session: string, seq: number) {
    const row = this.db.prepare('SELECT id FROM apps_answers WHERE session=? AND seq=? AND expires>?')
      .get(session, seq, Date.now())
    return row && this.read(String(row.id))
  }

  recallChat(message: string): string | undefined {
    const row = this.db.prepare(`SELECT chat_id FROM outbound_card_contents
      WHERE message_id = ? AND text = ''`).get(message)
    return typeof row?.chat_id === 'string' ? row.chat_id : undefined
  }

  revoke(bot: string, message: string, chatId?: string) {
    const chat = chatId ?? null
    // Resolve the exact rows even on a read-only connection. Their access is
    // revoked before deletion and stays revoked until deletion succeeds.
    const rows = this.db.prepare(`SELECT id FROM apps_answers
      WHERE json_valid(payload) AND (? IS NULL OR json_extract(payload, '$.chat') = ?)
        AND (bot = ? OR (? IS NOT NULL AND json_extract(payload, '$.group') = 1))
        AND (source = ? OR message = ?
          OR EXISTS (SELECT 1 FROM json_each(payload, '$.preceding') WHERE value = ?)
          OR EXISTS (SELECT 1 FROM json_each(payload, '$.anchors') WHERE value = ?))`)
      .all(chat, chat, bot, chat, message, message, message, message)
    const ids = rows.map(row => String(row.id))
    this.removal.apply(ids)
    return ids
  }
}
