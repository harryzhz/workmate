import { MessageRecalls } from '../message-recalls.js'
import { recallWrites } from '../storage/recall-writes.js'
import { recalledMessageIds } from '../storage/outbound-card-repo.js'
import { PAGE_FORMAT, type LiveNode, type LiveResponse } from '@workmate/live'
import { legacySnapshot } from './view.js'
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
  preceding?: string[]
  /** Additional messages actually used as reply targets, excluding the source itself. */
  anchors?: string[]
  expires: number
}

export type PageAnswer = Audience & NonNullable<LiveResponse['page']>
type LegacyAnswer = Audience & { format?: 'legacy-jsx'; tree: LiveNode }
export type Answer = PageAnswer | LegacyAnswer

export function isLegacyAnswer(answer: Answer): answer is LegacyAnswer {
  return answer.format === undefined || answer.format === 'legacy-jsx'
}

export function answerMessages(answer: Audience) {
  return [answer.source, ...(answer.anchors ?? []), ...(answer.preceding ?? []), answer.message].filter(Boolean)
}

export class AnswerRepository {
  private readonly removal

  constructor(private readonly db: BridgeDatabase, private readonly recalls = new MessageRecalls(db),
    shutdown?: AbortSignal) {
    this.removal = recallWrites(db).live_answers
    this.removal.flush()
    // Storage may recover just before shutdown, with no subsequent reader.
    shutdown?.addEventListener('abort', () => this.removal.flush(), { once: true })
  }

  hasRecalled(chat: string, group: boolean, bot: string, ids: readonly string[]) {
    // Group recalls are shared across partners. A private conversation belongs to one application.
    return ids.some(id => this.recalls.hasForPage(bot, chat, group, id)) ||
      recalledMessageIds(this.db, ids, { chatId: chat, botId: group ? undefined : bot }).size > 0
  }

  private revoked(answer: Answer) {
    return this.hasRecalled(answer.chat, answer.group, answer.bot, answerMessages(answer))
  }

  insert(answer: PageAnswer) {
    // A late receipt must be rejected even if BEGIN IMMEDIATE would fail.
    if (this.revoked(answer)) return false
    this.removal.flush()
    const { id, bot, source, message, session, seq, expires } = answer
    return this.db.transaction(() => {
      // The transport records recalls durably, including those received before an ACK.
      if (this.revoked(answer)) return false
      this.db.prepare('DELETE FROM live_answers WHERE expires <= ?').run(Date.now())
      this.db.prepare(`DELETE FROM live_answers WHERE id IN (
        SELECT id FROM live_answers ORDER BY expires DESC LIMIT -1 OFFSET 999)`).run()
      this.db.prepare(`INSERT INTO live_answers
        (id, bot, source, message, session, seq, expires, revision, payload) VALUES (?,?,?,?,?,?,?,?,?)`)
        .run(id, bot, source, message, session, seq, expires, 0, JSON.stringify(answer))
      return true
    })
  }

  read(id: string): Answer | undefined {
    this.removal.flush()
    if (this.removal.has(id)) return
    const row = this.db.prepare(`SELECT bot, source, message, session, seq, expires, payload FROM live_answers
      WHERE id=? AND expires>? AND json_valid(payload)`).get(id, Date.now())
    if (!row) return
    const answer: Answer = JSON.parse(String(row.payload))
    if (!answer || answer.id !== id || answer.bot !== row.bot || answer.source !== row.source ||
        answer.message !== row.message || answer.session !== row.session || answer.seq !== row.seq ||
        answer.expires !== row.expires || typeof answer.group !== 'boolean' || !answer.app || !answer.chat) return
    for (const ids of [answer.anchors, answer.preceding]) {
      if (ids !== undefined && (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !id))) return
    }
    if (this.revoked(answer)) {
      // The recall can precede the workbench callback, or the process can restart before it runs.
      this.removal.apply([id])
      return
    }
    if (answer.format === PAGE_FORMAT) {
      return typeof answer.html === 'string' && answer.html.length ? answer : undefined
    }
    if (!isLegacyAnswer(answer)) return
    const tree = legacySnapshot(answer.tree)
    if (tree !== undefined) return { ...answer, tree }
  }

  highestSeq(session: string) {
    const row = this.db.prepare('SELECT MAX(seq) AS seq FROM live_answers WHERE session=?').get(session)
    return Number(row?.seq ?? -1)
  }

  locate(session: string, seq: number) {
    const row = this.db.prepare('SELECT id FROM live_answers WHERE session=? AND seq=? AND expires>?')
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
    const rows = this.db.prepare(`SELECT id FROM live_answers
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
