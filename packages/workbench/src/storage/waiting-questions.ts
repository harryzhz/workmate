import type { WaitingQuestion, QuestionSubmission } from '../ask-user-resume.js'
import type { BridgeDatabase } from './database.js'

const PREFIX = 'ask.waiting.'
export const MAX_WAITING_QUESTIONS = 128

/** One small, independently removable snapshot per pending card. No bot config or signed URL. */
export function saveWaitingQuestion(db: BridgeDatabase, item: WaitingQuestion, submission?: QuestionSubmission): void {
  const { view, target, origin, waitCallId, cardMessageId, cardDeliveryError } = item
  db.setMeta(PREFIX + view.id, JSON.stringify({
    view: { ...view, sessionUrl: undefined }, target, origin, waitCallId,
    cardMessageId, cardDeliveryError, submission, previous: item.previous,
  }))
}

export function removeWaitingQuestion(db: BridgeDatabase, id: string): void {
  db.deleteMeta(PREFIX + id)
}

export function loadWaitingQuestions(db: BridgeDatabase): (WaitingQuestion & { submission?: QuestionSubmission })[] {
  const rows = db.prepare('SELECT value FROM kv_meta WHERE key GLOB ? ORDER BY updated_at_ms LIMIT ?')
    .all(PREFIX + '*', MAX_WAITING_QUESTIONS) as { value: string }[]
  return rows.map(({ value }) => JSON.parse(value))
}
