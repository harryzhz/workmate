import { randomBytes } from 'node:crypto'
import { pageLinks, type InboundLarkMessage, type SendLarkReplyOptions, type SendLarkReplyResult } from '@workmate/channel-lark'
import { PAGE_FORMAT, type LiveResponse } from '@workmate/live'
import { MessageRecalls } from '../message-recalls.js'
import type { LarkBridgeStore } from '../store.js'
import { liveEnabled } from './policy.js'
import { answerMessages, AnswerRepository, type Answer, type PageAnswer } from './repository.js'
import { LiveFollow, type FollowPolicy } from './follow.js'
import { confirmedParts, pageReplyAnchor } from './audience.js'
import { validatePage } from './page-sandbox.js'

interface Host {
  store: Pick<LarkBridgeStore, 'db' | 'getBot' | 'getEffectiveGroup' | 'getBindingBySessionId' | 'getManagedSession'>
  follow?: FollowPolicy
  origin(): string
  signal: AbortSignal
}

const key = () => randomBytes(24).toString('base64url')
const expired = { error: '交互页已失效，请重新发起 /page。', unavailable: true }

export class LiveService {
  readonly recalls = new MessageRecalls()
  private readonly repo: AnswerRepository
  private readonly waiting = new Set<{ session: string; seq: number; finish: () => void }>()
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
    if (signal?.aborted || this.host.signal.aborted || msg.localBusSynthetic ||
        msg.senderType !== 'user' || !msg.senderOpenId || !msg.chatId || !msg.messageId ||
        !msg.larkAppId || !session || !Number.isSafeInteger(seq) || seq < 0) return
    if (!liveEnabled(this.host.store.getBot(msg.botId), msg, this.host.store)) return
    const anchor = pageReplyAnchor(msg, replyMode)
    const initialIds = anchor === msg.messageId ? [msg.messageId] : [msg.messageId, anchor]
    if (this.hasRecalled(msg, initialIds)) return
    const html = validatePage(program)
    if (!html) return
    const answer: PageAnswer = {
      id: key(), bot: msg.botId, app: msg.larkAppId, chat: msg.chatId, group: msg.chatType === 'group',
      source: msg.messageId, session, seq, message: '', expires: Date.now() + 7 * 86400000,
      format: PAGE_FORMAT, html,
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
        if (!this.repo.insert(published)) return false
        for (const waiter of this.waiting) {
          if (waiter.session === session && waiter.seq === seq) waiter.finish()
        }
        return true
      },
    }
  }

  async owner(session: string, seq: number, body: Record<string, unknown>, signal?: AbortSignal) {
    const answer = this.repo.locate(session, seq)
    // turn/end can precede the final delivery receipt. Only the active Owner
    // preview may wait, and its waiter never holds or returns an unpublished page.
    if (answer || body.op !== 'read' || body.awaitPublication !== true) return this.request(answer, body)
    if (this.waiting.size >= 32 || signal?.aborted || this.host.signal.aborted) return expired
    const stop = signal ? AbortSignal.any([this.host.signal, signal]) : this.host.signal
    await new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(timer)
        stop.removeEventListener('abort', finish)
        this.waiting.delete(waiter)
        resolve()
      }
      const waiter = { session, seq, finish }
      const timer = setTimeout(finish, 5000)
      timer.unref?.()
      this.waiting.add(waiter)
      stop.addEventListener('abort', finish, { once: true })
    })
    if (stop.aborted) return expired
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
      const result = this.request(selected.answer, body)
      if (result.expires !== undefined) {
        result.expires = Math.min(result.expires, selected.expires)
        if (selected.next) result.next = selected.next
      }
      return result
    }
    const id = body.id
    return this.request(typeof id === 'string' && /^[\w-]{32}$/.test(id) ? this.repo.read(id) : undefined, body)
  }

  private request(answer: Answer | undefined, body: Record<string, unknown>): LiveResponse {
    if (!this.active(answer)) return expired
    const { expires } = answer
    if (body.op === 'check') return { expires }
    if (body.op !== 'read') return { error: '交互页只支持读取。' }
    if (answer.format === PAGE_FORMAT) {
      const html = validatePage(answer.html)
      return html ? { page: { format: answer.format, html, expires } } : expired
    }
    return { snapshot: { tree: answer.tree, summary: '' }, expires }
  }
}
