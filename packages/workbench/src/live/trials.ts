import { randomBytes } from 'node:crypto'
import type { LiveResponse } from '@workmate/live'
import type { Answer } from './repository.js'

type Result = Pick<Answer, 'state' | 'tree'>
interface Trial extends Result {
  id: string
  answer: string
  revision: number
  steps: string[]
  expires: number
  submission?: number
  ticket?: string
  reviewError?: string
}

const key = () => randomBytes(24).toString('base64url')

// Only a private handle returns to the browser. Approval requires a separate
// one-use reference issued when the asker reviews this exact result on the card.
export class LiveTrials {
  private sequence = 0
  private readonly entries = new Map<string, Trial>()
  private readonly limits = new Map<string, { until: number; count: number }>()

  allowCompute(answer: string) {
    const now = Date.now()
    for (const [id, limit] of this.limits) if (limit.until <= now) this.limits.delete(id)
    const limit = this.limits.get(answer)
    if (limit) return ++limit.count <= 30
    if (this.limits.size >= 128) return false
    this.limits.set(answer, { until: now + 10000, count: 1 })
    return true
  }

  clear(answer: string) {
    this.limits.delete(answer)
    for (const t of this.entries.values()) if (t.answer === answer) this.entries.delete(t.id)
  }

  private current(a: Answer) {
    const matches: Trial[] = []
    for (const t of this.entries.values()) {
      if (t.expires <= Date.now()) this.entries.delete(t.id)
      else if (t.answer === a.id && t.revision === a.revision) matches.push(t)
    }
    return matches
  }

  find(a: Answer, id: unknown) {
    return this.current(a).find(t => t.id === id)
  }

  view(t: Trial): LiveResponse {
    return { error: t.reviewError, preview: { id: t.id, tree: t.tree, submission: t.submission, steps: t.steps } }
  }

  save(a: Answer, base: Trial | undefined, step: string, result: Result): LiveResponse {
    const trials = this.current(a)
    if (base) {
      // A competing step, withdrawal or submission invalidates the previous handle.
      if (base.submission || !trials.includes(base)) return { error: '试算已变化，请刷新后重试。' }
      this.entries.delete(base.id)
    } else if (this.entries.size >= 128 || trials.length >= 12) {
      return { error: '试算人数较多，请稍后再试。' }
    }
    const t: Trial = { ...result, id: key(), answer: a.id, revision: a.revision,
      steps: [...(base?.steps ?? []), step], expires: Date.now() + 15 * 60000 }
    this.entries.set(t.id, t)
    return this.view(t)
  }

  submit(t: Trial) {
    if (!t.submission && !t.reviewError) {
      t.expires = Date.now() + 3 * 60000
      t.submission = ++this.sequence
    }
    return this.view(t)
  }

  discard(t: Trial) {
    this.entries.delete(t.id)
  }

  review(a: Answer, ticket?: string) {
    const pending = this.current(a).filter(t => t.submission)
    const t = ticket ? pending.find(t => t.ticket === ticket) : pending.find(t => t.ticket) ?? pending[0]
    if (!t?.submission) return
    t.ticket ??= key()
    return { ticket: t.ticket, steps: t.steps, tree: t.tree, submission: t.submission }
  }

  reviewed(a: Answer, ticket: string) {
    return this.current(a).find(t => t.ticket === ticket)
  }

  withdraw(a: Answer, ticket: string, error: string) {
    const t = this.reviewed(a, ticket)
    if (!t) return
    // The trial remains private and editable, but the old confirmation is unusable.
    delete t.ticket
    delete t.submission
    t.reviewError = error
  }

  take(a: Answer, ticket: string) {
    const t = this.reviewed(a, ticket)
    if (!t) return
    this.discard(t)
    return { state: t.state, tree: t.tree }
  }
}
