import type { LiveSnapshot } from '@workmate/live'
import type { BridgeDatabase } from '../storage/database.js'

export interface Answer extends LiveSnapshot {
  id: string
  bot: string
  app: string
  chat: string
  group: boolean
  author: string
  source: string
  session: string
  seq: number
  program: string
  state: object
  message: string
  expires: number
  separateSummary?: boolean
}

export class AnswerRepository {
  constructor(private readonly db: BridgeDatabase) {}

  insert(answer: Answer) {
    const { id, bot, source, message, session, seq, expires, revision } = answer
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM live_answers WHERE expires <= ?').run(Date.now())
      this.db.prepare(`DELETE FROM live_answers WHERE id IN (
        SELECT id FROM live_answers ORDER BY expires DESC LIMIT -1 OFFSET 999)`).run()
      this.db.prepare(`INSERT INTO live_answers
        (id, bot, source, message, session, seq, expires, revision, payload) VALUES (?,?,?,?,?,?,?,?,?)`)
        .run(id, bot, source, message, session, seq, expires, revision, JSON.stringify(answer))
    })
  }

  read(id: string): Answer | undefined {
    const row = this.db.prepare('SELECT payload, pending FROM live_answers WHERE id=? AND expires>?')
      .get(id, Date.now())
    if (row) return { ...JSON.parse(String(row.payload)), locked: !!row.pending }
    return undefined
  }

  locate(session: string, seq: number) {
    const row = this.db.prepare('SELECT id FROM live_answers WHERE session=? AND seq=? AND expires>?')
      .get(session, seq, Date.now())
    return row && this.read(String(row.id))
  }

  revoke(bot: string, message: string) {
    return this.db.prepare('DELETE FROM live_answers WHERE bot=? AND (source=? OR message=?) RETURNING id')
      .all(bot, message, message)
  }

  // The model's public answer is independent of the remote action acknowledgement.
  // Never change the selected values, revision or pending bit when saving it.
  saveExplanation(answer: Answer, seq: number, summary: string) {
    return this.db.prepare(`UPDATE live_answers SET seq=?,
      payload=json_set(payload, '$.seq', ?, '$.summary', ?, '$.separateSummary', json('true'))
      WHERE id=? AND revision=? AND seq=? AND expires>?`)
      .run(seq, seq, summary, answer.id, answer.revision, answer.seq, Date.now()).changes === 1
  }

  // A crash or uncertain PATCH must not unlock a second write over an unknown card.
  reserve(answer: Answer) {
    return this.db.prepare(`UPDATE live_answers SET pending=1
      WHERE id=? AND revision=? AND pending=0 AND expires>?`)
      .run(answer.id, answer.revision, Date.now()).changes === 1
  }

  commit(next: Answer, previous: number) {
    const result = this.db.prepare(`UPDATE live_answers SET pending=0, revision=?, seq=?, payload=?
      WHERE id=? AND revision=? AND pending=1 AND expires>?`)
      .run(next.revision, next.seq, JSON.stringify(next), next.id, previous, Date.now())
    if (!result.changes) throw Error('Live answer no longer active')
  }
}
