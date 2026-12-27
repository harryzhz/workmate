import { randomBytes } from 'node:crypto'
import type { InboundLarkMessage, SendLarkReplyOptions, SendLarkReplyResult } from '@workmate/channel-lark'
import type { LiveResponse, LiveSnapshot } from '@workmate/live'
import { isLoopbackOrigin } from '../session-handoff.js'
import { parseViewerTicketV2ExpiryMs, signScopedViewerTicketV2, verifyScopedViewerTicketV2 } from '../session-viewer.js'
import { resolveCanonicalTopicAnchor } from '../topics/topic-service.js'
import { isLegacyAnswer, type Answer, type AnswerRepository } from './repository.js'

const DOMAIN = 'workmate-live-follow:v1:'
const TTL = 30 * 60_000
const MAX_PAGES = 256
const nonce = () => randomBytes(24).toString('base64url')
const ended = { unavailable: true, error: '本次跟随已结束。' }

export interface FollowPolicy {
  secret(): string
  canView(session: string): boolean
}

export interface LiveRoute {
  replyMode: SendLarkReplyOptions['replyMode']
  sessionMode?: string
}

interface Scope {
  id: string
  session: string
  root: string
  thread: string
  author: string
  audience: string
  ticket: string
  expires: number
}
interface Choice { key: string; id: string }
interface Page {
  anchor: Scope
  highest: number
  current?: Choice
  preview?: Choice
  successor?: string
  next?: Choice
}

interface Host {
  policy?: FollowPolicy
  repo: AnswerRepository
  admitted(answer: Answer): boolean
  origin(): string
}

// The fragment grants a short-lived subscription, never the session viewer.
// Only confirmed publications in this process can reach an already open page.
export class LiveFollow {
  private readonly entries = new Map<string, Scope>()
  private readonly pages = new Map<string, Page>()

  constructor(private readonly host: Host) {}

  private audience(a: Answer, root: string, author: string) {
    const base = URL.parse(this.host.origin())
    if (!base || !['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.pathname !== '/' || base.search || base.hash) return
    const origin = base.origin
    if (isLoopbackOrigin(origin) || !this.host.admitted(a) || !this.host.policy?.canView(a.session)) return
    return JSON.stringify([origin, a.bot, a.app, a.chat, a.session, root, author])
  }

  offer(msg: InboundLarkMessage, a: Answer, route?: LiveRoute) {
    if (!isLegacyAnswer(a) || !this.host.policy || !a.group || !msg.senderOpenId || msg.localBusSynthetic ||
        route?.sessionMode !== 'thread' || route.replyMode === 'chat') return
    if (msg.threadId ? !msg.rootId || !/^omt_.+/.test(msg.threadId) : route.replyMode !== 'new-topic') return
    const root = resolveCanonicalTopicAnchor({ ...msg, replyMode: route.replyMode })?.rootMessageId
    if (!root || (msg.threadId && root !== msg.rootId)) return
    const author = msg.senderOpenId
    const audience = this.audience(a, root, author)
    if (!audience) return
    const subject = JSON.stringify([a.id, audience])
    const ticket = signScopedViewerTicketV2(this.host.policy.secret(), DOMAIN, subject, { ttlMs: TTL })
    const expires = Math.min(a.expires, parseViewerTicketV2ExpiryMs(ticket)!)
    return {
      ticket,
      publish: (receipts: SendLarkReplyResult[]) => {
        const thread = receipts.at(-1)?.threadId
        if (!thread || !/^omt_.+/.test(thread) || (msg.threadId && msg.threadId !== thread)) return
        if (!receipts.every(sent => sent.threadId === thread && (!sent.rootId || sent.rootId === root))) return
        const entry = { id: a.id, session: a.session, root, thread, author, audience, ticket, expires }
        if (this.valid(entry, a)) this.publish(entry, a.seq)
      },
    }
  }

  private valid(entry: Scope, a = this.host.repo.read(entry.id), ticket = entry.ticket) {
    const policy = this.host.policy
    if (!policy || !a || !isLegacyAnswer(a) || !a.group || Date.now() >= entry.expires) return false
    return this.audience(a, entry.root, entry.author) === entry.audience &&
      verifyScopedViewerTicketV2(policy.secret(), DOMAIN, JSON.stringify([entry.id, entry.audience]), ticket)
  }

  invalidate(all = false) {
    for (const [id, entry] of this.entries) if (all || !this.valid(entry)) this.remove(id)
  }

  remove(id: string) {
    this.entries.delete(id)
    for (const [key, page] of this.pages) {
      if (page.anchor.id === id || page.current?.id === id) this.pages.delete(key)
      if (page.next?.id === id) page.next = undefined
      if (page.preview?.id === id) page.preview = undefined
    }
  }

  private publish(entry: Scope, seq: number) {
    for (const [id, item] of this.entries) if (item.expires <= Date.now()) this.remove(id)
    if (this.entries.size >= 1000) this.remove(this.entries.keys().next().value!)
    this.entries.set(entry.id, entry)
    for (const page of this.pages.values()) {
      const { anchor } = page
      if (seq <= page.highest || anchor.thread !== entry.thread || anchor.audience !== entry.audience) continue
      page.highest = seq
      page.next = { id: entry.id, key: nonce() }
    }
  }

  private hasCapacity() {
    if (this.pages.size < MAX_PAGES) return true
    const now = Date.now()
    for (const [key, page] of this.pages) if (page.anchor.expires <= now) this.pages.delete(key)
    return this.pages.size < MAX_PAGES
  }

  open(id: unknown, ticket: unknown): LiveResponse {
    const anchor = typeof id === 'string' && this.entries.get(id)
    if (!anchor || typeof ticket !== 'string' || !this.valid(anchor, undefined, ticket)) return ended
    if (!this.hasCapacity()) return ended
    const watch = nonce()
    this.pages.set(watch, { anchor, highest: this.host.repo.highestSeq(anchor.session) })
    return { watch, expires: anchor.expires }
  }

  close(key: unknown) {
    if (typeof key === 'string') this.pages.delete(key)
  }

  // The first read opens a separate, already selected view. Keep the source
  // usable until the browser actually swaps views and releases it. A lost reply
  // can be retried without creating a chain of abandoned selections.
  private openChoice(page: Page, choice: Choice, snapshot: LiveSnapshot): LiveResponse {
    if (page.successor) {
      if (this.pages.get(page.successor)?.current === choice) return { snapshot, watch: page.successor }
      this.pages.delete(page.successor)
    }
    if (!this.hasCapacity()) return { next: choice.key }
    const watch = nonce()
    this.pages.set(watch, { anchor: page.anchor, highest: page.highest, current: choice })
    page.successor = watch
    return { snapshot, watch }
  }

  resolve(body: Record<string, unknown>) {
    const key = body.watch
    if (typeof key !== 'string') return
    const page = this.pages.get(key)
    if (!page) return
    if (!this.valid(page.anchor)) {
      this.remove(page.anchor.id)
      return
    }
    if (page.next) {
      const next = this.entries.get(page.next.id)
      if (!next || !this.valid(next)) page.next = undefined
    }
    if (body.op === 'read' && body.view && !('candidate' in body)) {
      const offered = body.view === page.preview?.key ? page.preview : page.next
      if (offered && body.view === offered.key) {
        page.current = offered
        page.preview = undefined
        if (page.next === offered) page.next = undefined
      }
    }
    const target = body.view === undefined ? page.anchor : page.current
    if (!target || (body.view !== undefined && body.view !== page.current?.key)) return
    const entry = this.entries.get(target.id)
    const answer = this.host.repo.read(target.id)
    if (!entry || !answer || !this.valid(entry, answer)) return
    const expires = Math.min(page.anchor.expires, entry.expires)
    const candidateView = (candidate: unknown, op: 'preview' | 'read'): LiveResponse => {
      const choice = page.next
      if (!choice || choice.key !== candidate) return { next: choice?.key }
      if (op === 'read' && choice !== page.preview) return { next: choice.key }
      const next = this.host.repo.read(choice.id)
      const targetEntry = this.entries.get(choice.id)
      if (!targetEntry || !next || !isLegacyAnswer(next) || !this.valid(targetEntry, next)) return {}
      const lease = Math.min(page.anchor.expires, targetEntry.expires)
      const snapshot = { tree: next.tree, summary: '' }
      if (op === 'preview') {
        page.preview = choice
        return { snapshot, expires: lease }
      }
      const result = this.openChoice(page, choice, snapshot)
      return result.snapshot ? { ...result, expires: lease } : result
    }
    return { answer, next: page.next?.key, candidateView, expires }
  }
}
