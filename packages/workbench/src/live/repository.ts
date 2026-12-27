import { recalledMessageIds } from '../storage/outbound-card-repo.js'
import type { LiveSnapshot } from '@workmate/live'
import type { BridgeDatabase } from '../storage/database.js'

export interface Answer extends LiveSnapshot {
  id: string
  bot: string
  app: string
  chat: string
  group: boolean
  source: string
  session: string
  seq: number
  program: string
  state: object
  message: string
  preceding?: string[]
  expires: number
}

export class AnswerRepository {
  constructor(private readonly db: BridgeDatabase) {}

  insert(answer: Answer) {
    const { id, bot, source, message, session, seq, expires } = answer
    return this.db.transaction(() => {
      // The transport records recalls durably, including those received before an ACK.
      const associated = [source, ...(answer.preceding ?? []), message]
      if (recalledMessageIds(this.db, associated).size) return false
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
    const row = this.db.prepare('SELECT payload FROM live_answers WHERE id=? AND expires>?')
      .get(id, Date.now())
    if (row) return JSON.parse(String(row.payload))
    return undefined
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

  revoke(bot: string, message: string) {
    return this.db.prepare(`DELETE FROM live_answers WHERE bot=? AND (source=? OR message=? OR
      EXISTS (SELECT 1 FROM json_each(payload, '$.preceding') WHERE value=?)) RETURNING id`)
      .all(bot, message, message, message)
  }
}
