import { randomBytes } from 'node:crypto'
import { pageLinks, type InboundLarkMessage, type SendLarkReplyOptions, type SendLarkReplyResult } from '@workmate/channel-lark'
import { controlsOf, validInput, type LiveNode, type LiveResponse } from '@workmate/live'
import { MessageRecalls } from '../message-recalls.js'
import type { LarkBridgeStore } from '../store.js'
import { liveEnabled } from './policy.js'
import { answerMessages, AnswerRepository, type Answer } from './repository.js'
import { LiveFollow, type FollowPolicy } from './follow.js'
import { confirmedParts, pageReplyAnchor } from './audience.js'
import { evaluateLive } from './sandbox.js'

interface Host {
  store: Pick<LarkBridgeStore, 'db' | 'getBot' | 'getEffectiveGroup' | 'getBindingBySessionId' | 'getManagedSession'>
  follow?: FollowPolicy
  origin(): string
  signal: AbortSignal
}

interface PageState extends Pick<Answer, 'state' | 'tree'> {
  answer: string
  expires: number
}

const key = () => randomBytes(24).toString('base64url')
const expired = { error: '交互页已失效，请重新发起 /page。', unavailable: true }

export class LiveService {
  readonly recalls = new MessageRecalls()
  private readonly repo: AnswerRepository
  private readonly pages = new Map<string, PageState>()
  private readonly restored = new Map<string, Promise<LiveNode>>()
  private readonly limits = new Map<string, { until: number; count: number }>()
  private computing = 0
  readonly follow: LiveFollow

  constructor(private readonly host: Host) {
    this.repo = new AnswerRepository(host.store.db)
    this.follow = new LiveFollow({
      policy: host.follow, repo: this.repo, origin: () => host.origin(),
      admitted: answer => {
        const bound = host.store.getBindingBySessionId(answer.session)
        return bound?.chatType === 'group' && bound.larkAppId === answer.app && this.active(answer)
      },
    })
  }

  hasRecalled(msg: InboundLarkMessage, ids: readonly string[]) {
    return ids.some(id => this.recalls.has(msg.botId, id, Date.now(), msg.chatId)) ||
      this.repo.hasRecalled(msg.chatId, msg.chatType === 'group', msg.botId, ids)
  }

  revoke(bot: string, message: string, chatId?: string) {
    const firstSeen = this.recalls.mark(bot, message, Date.now(), chatId)
    for (const { id } of this.repo.revoke(bot, message.trim(), chatId)) {
      this.follow.remove(String(id))
      this.limits.delete(String(id))
      this.restored.delete(String(id))
      for (const [cursor, page] of this.pages) if (page.answer === id) this.pages.delete(cursor)
    }
    return firstSeen
  }

  private active(answer: Answer | undefined): answer is Answer {
    if (!answer || this.host.signal.aborted || answer.expires <= Date.now()) return false
    const store = this.host.store
    const bot = store.getBot(answer.bot)
    const bound = store.getBindingBySessionId(answer.session)
    const managed = store.getManagedSession(answer.session)
    const chatType = answer.group ? 'group' : 'p2p'
    return liveEnabled(bot, { botId: answer.bot, chatType, chatId: answer.chat, larkAppId: answer.app }, store) &&
      (!bound?.larkAppId || bound.larkAppId === answer.app) && (!bound?.chatType || bound.chatType === chatType) &&
      !!(bound || managed) && [bound, managed].every(b => !b ||
        (b.botId === answer.bot && b.sessionId === answer.session && b.chatId === answer.chat))
  }

  async prepare(msg: InboundLarkMessage, session: string, seq: number, program: string,
    replyMode: SendLarkReplyOptions['replyMode'], signal?: AbortSignal) {
    if (msg.senderType !== 'user' || !msg.senderOpenId || !msg.chatId || !msg.messageId ||
        !msg.larkAppId || !session || !Number.isSafeInteger(seq) || seq < 0) return
    if (!liveEnabled(this.host.store.getBot(msg.botId), msg, this.host.store)) return
    const anchor = pageReplyAnchor(msg, replyMode)
    const initialIds = anchor === msg.messageId ? [msg.messageId] : [msg.messageId, anchor]
    if (this.hasRecalled(msg, initialIds)) return
    const result = await evaluateLive(program, {}, undefined, signal
      ? AbortSignal.any([signal, this.host.signal]) : this.host.signal)
    const answer: Answer = {
      ...result, id: key(), bot: msg.botId, app: msg.larkAppId, chat: msg.chatId, group: msg.chatType === 'group',
      source: msg.messageId, session, seq, summary: '', message: '', program, expires: Date.now() + 7 * 86400000,
    }
    const available = (associated = initialIds) =>
      !signal?.aborted && !this.hasRecalled(msg, associated) && this.active(answer)
    if (!available()) return
    // New links grant only this answer. They never enter the legacy follow candidate set.
    const entry = { origin: this.host.origin(), id: answer.id }
    pageLinks(entry)
    return {
      entry, available,
      delivered: (receipts: readonly SendLarkReplyResult[]) => {
        const ids = confirmedParts(msg, replyMode, receipts)
        if (!ids || !available()) return false
        const targets = new Set(initialIds)
        if (ids.length > 1) targets.add(pageReplyAnchor(msg, replyMode, receipts[0]))
        targets.delete(msg.messageId)
        const message = ids.pop()!
        const published = { ...answer, message, ...(ids.length && { preceding: ids }),
          ...(targets.size && { anchors: [...targets] }) }
        if (answerMessages(published).some(id => this.recalls.has(answer.bot, id, Date.now(), answer.chat))) return false
        return this.repo.insert(published)
      },
    }
  }

  owner(session: string, seq: number, body: Record<string, unknown>) {
    return this.request(this.repo.locate(session, seq), body)
  }

  async sidebar(body: Record<string, unknown>): Promise<LiveResponse> {
    if (body.op === 'follow') return this.follow.open(body.id, body.ticket)
    if (body.op === 'leave') {
      this.follow.close(body.watch)
      return {}
    }
    if ('watch' in body || 'view' in body) {
      const selected = this.follow.resolve(body)
      if (!selected) return { ...expired, ended: true }
      if (body.op === 'preview' || (body.op === 'read' && 'candidate' in body)) {
        return selected.candidateView(body.candidate, body.op)
      }
      if (body.op === 'share') return { share: selected.answer.id }
      const result = await this.request(selected.answer, body, selected.valid)
      if (!selected.valid()) return { ...expired, ended: true }
      if (body.op === 'read') result.next = selected.next
      return result
    }
    const id = body.id
    return this.request(typeof id === 'string' && /^[\w-]{32}$/.test(id) ? this.repo.read(id) : undefined, body)
  }

  private backoff(id: string) {
    const now = Date.now()
    if (this.computing >= 2) return 150
    for (const [key, limit] of this.limits) if (limit.until <= now) this.limits.delete(key)
    const limit = this.limits.get(id)
    if (limit) return ++limit.count <= 12 ? 0 : limit.until - now
    if (this.limits.size >= 128) return 250
    this.limits.set(id, { count: 1, until: now + 1000 })
    return 0
  }

  // Older snapshots discarded grid and paint attributes. Recover them once
  // from the original program and saved state, without modifying that answer.
  private async restore(a: Answer) {
    let pending = this.restored.get(a.id)
    if (!pending) {
      if (this.restored.size >= 64) this.restored.delete(this.restored.keys().next().value!)
      pending = evaluateLive(a.program, a.state, undefined, this.host.signal, 'restore').then(result => result.tree)
      this.restored.set(a.id, pending)
    }
    try {
      return await pending
    } catch (error) {
      this.restored.delete(a.id)
      throw error
    }
  }

  // Each page starts at the immutable answer. A one-step cursor is never in the URL,
  // shared with another page, or persisted in the session or answer database.
  private async request(a: Answer | undefined, body: Record<string, unknown>, admitted?: () => boolean): Promise<LiveResponse> {
    if (!this.active(a)) return expired
    if ('revision' in a) {
      try {
        a.tree = await this.restore(a)
      } catch {
        if (!this.active(this.repo.read(a.id)) || (admitted && !admitted())) return expired
        return { error: '无法加载旧交互页。' }
      }
      if (!this.active(this.repo.read(a.id)) || (admitted && !admitted())) return expired
    }
    const now = Date.now()
    for (const [key, page] of this.pages) if (page.expires <= now) this.pages.delete(key)
    const cursor = typeof body.cursor === 'string' ? body.cursor : undefined
    const page = cursor ? this.pages.get(cursor) : undefined
    const summary = ''
    const initial = { snapshot: { tree: a.tree, summary } }
    if (body.cursor !== undefined && page?.answer !== a.id) {
      return { ...initial, error: '本页操作已过期，已恢复初始状态。' }
    }
    if (body.op === 'reset') {
      if (cursor) this.pages.delete(cursor)
      return initial
    }
    const base = page ?? a
    if (body.op === 'read') return { snapshot: { tree: base.tree, summary }, cursor }
    if (body.op !== 'act') return { error: '不支持的操作。' }
    const control = controlsOf(base.tree).find(c => c.id === body.action)
    const value = body.value
    if (!control || control.disabled || (control.kind === 'button' ? value !== undefined : !validInput(control, value))) {
      return { error: '操作或参数无效。' }
    }
    const retryAfterMs = this.backoff(a.id)
    if (retryAfterMs) return { retryAfterMs }
    this.computing++
    try {
      const result = await evaluateLive(a.program, base.state, { id: control.id, value: value as number | undefined },
        this.host.signal)
      if (!this.active(this.repo.read(a.id)) || (admitted && !admitted())) return expired
      if (cursor && (this.pages.get(cursor) !== page || page!.expires <= Date.now())) {
        return { ...initial, error: '本页操作已失效，请重试。' }
      }
      if (cursor) this.pages.delete(cursor)
      if (this.pages.size >= 256) this.pages.delete(this.pages.keys().next().value!)
      const next = key()
      this.pages.set(next, { ...result, answer: a.id, expires: Math.min(a.expires, Date.now() + 30 * 60000) })
      return { snapshot: { tree: result.tree, summary }, cursor: next }
    } catch {
      if (!this.active(this.repo.read(a.id)) || (admitted && !admitted())) return expired
      return { error: '交互计算失败，已保留上次结果。' }
    } finally {
      this.computing--
    }
  }
}
