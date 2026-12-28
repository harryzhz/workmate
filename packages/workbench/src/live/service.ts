import { randomBytes } from 'node:crypto'
import { pageLinks, type InboundLarkMessage, type SendLarkReplyOptions, type SendLarkReplyResult } from '@workmate/channel-lark'
import { PAGE_FORMAT, type LiveResponse } from '@workmate/live'
import { checkPage, type PageIssue } from '@workmate/live/sandbox'
import { MessageRecalls } from '../message-recalls.js'
import type { LarkBridgeStore } from '../store.js'
import { liveEnabled } from './policy.js'
import { AnswerRepository, type Answer, type PageAnswer } from './repository.js'
import { LiveFollow, type FollowPolicy } from './follow.js'
import { confirmedParts, pageReplyAnchor } from './audience.js'
import { PagePreviews } from './previews.js'
import { PreviewRetirements } from './preview-retirement.js'
import { PagePublications } from './publication.js'
import { validatePage } from './page-sandbox.js'

export type PagePreparationIssue = PageIssue | 'access' | 'disabled' | 'address' | 'cancelled' | 'recalled'

interface Host {
  store: Pick<LarkBridgeStore, 'db' | 'getBot' | 'getEffectiveGroup' | 'getBindingBySessionId' | 'getManagedSession'> &
    Partial<Pick<LarkBridgeStore, 'watchPreviewAccess'>>
  follow?: FollowPolicy
  origin(): string
  signal: AbortSignal
}

const key = () => randomBytes(24).toString('base64url')
const expired = { error: '交互页已失效，请重新发起 /page。', unavailable: true }

export class LiveService {
  readonly recalls: MessageRecalls
  private readonly repo: AnswerRepository
  readonly previews: PagePreviews
  readonly publications: PagePublications
  readonly retirements: PreviewRetirements
  readonly follow: LiveFollow

  constructor(private readonly host: Host) {
    this.recalls = new MessageRecalls(host.store.db)
    this.repo = new AnswerRepository(host.store.db, this.recalls, host.signal)
    this.previews = new PagePreviews(host.store, () => host.origin(), host.signal,
      (msg, ids) => this.hasRecalled(msg, ids))
    host.store.watchPreviewAccess?.(host.signal, this.previews)
    this.publications = new PagePublications(host.signal)
    this.retirements = new PreviewRetirements(host.store.db)
    this.follow = new LiveFollow({
      policy: host.follow, repo: this.repo, origin: () => host.origin(),
      admitted: answer => {
        const bound = host.store.getBindingBySessionId(answer.session)
        return bound?.chatType === 'group' && bound.larkAppId === answer.app && this.active(answer)
      },
    })
  }

  hasRecalled(msg: InboundLarkMessage, ids: readonly string[]) {
    return this.repo.hasRecalled(msg.chatId, msg.chatType === 'group', msg.botId, ids)
  }

  revoke(bot: string, message: string, chatId?: string) {
    return this.revokeSource(bot, message, chatId).firstSeen
  }

  revokeSource(bot: string, message: string, chatId?: string) {
    const id = message.trim()
    if (!id) return { firstSeen: false }
    let chat = chatId?.trim()
    if (!chat) {
      try {
        chat = this.repo.recallChat(id)
      } catch {
        process.emitWarning('撤回范围暂不可读，仅按原伙伴取消')
      }
    }
    const firstSeen = this.recalls.mark(bot, id, Date.now(), chat)
    this.publications.revoke(bot, id, chat)
    this.previews.recheck()
    try {
      for (const removed of this.repo.revoke(bot, id, chat)) this.follow.remove(removed)
    } catch {
      // A failed lookup must not prevent the inbound caller from cancelling its turn.
      process.emitWarning('交互页撤回记录暂不可读，已保留内存撤权')
    }
    return { firstSeen, chatId: chat }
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
    replyMode: SendLarkReplyOptions['replyMode'], signal?: AbortSignal,
    onReject?: (issue: PagePreparationIssue) => void) {
    const reject = (issue: PagePreparationIssue) => {
      onReject?.(issue)
      return undefined
    }
    if (signal?.aborted || this.host.signal.aborted) return reject('cancelled')
    if (msg.localBusSynthetic || msg.senderType !== 'user' || !msg.senderOpenId || !msg.chatId || !msg.messageId ||
        !msg.larkAppId || !session || !Number.isSafeInteger(seq) || seq < 0) return reject('access')
    if (!liveEnabled(this.host.store.getBot(msg.botId), msg, this.host.store)) return reject('disabled')
    const anchor = pageReplyAnchor(msg, replyMode)
    const initialIds = anchor === msg.messageId ? [msg.messageId] : [msg.messageId, anchor]
    if (this.hasRecalled(msg, initialIds)) return reject('recalled')
    const checked = checkPage(program)
    if (!checked.ok) return reject(checked.reason)
    const answer: PageAnswer = {
      id: key(), bot: msg.botId, app: msg.larkAppId, chat: msg.chatId, group: msg.chatType === 'group',
      source: msg.messageId, session, seq, message: '', expires: Date.now() + 7 * 86400000,
      format: PAGE_FORMAT, html: checked.source,
    }
    const available = (associated = initialIds) =>
      !signal?.aborted && !this.hasRecalled(msg, associated) && this.active(answer)
    if (!available()) return reject('access')
    // New links grant only this answer. They never enter the legacy follow candidate set.
    let entry
    try {
      entry = { origin: this.host.origin(), id: answer.id }
      pageLinks(entry)
    } catch {
      // Origin providers and URL parsing can include a private address in their errors.
      return reject('address')
    }
    return {
      entry, available, repairs: checked.repairs,
      delivered: (receipts: readonly SendLarkReplyResult[]) => {
        const ids = confirmedParts(msg, replyMode, receipts)
        if (!ids || !available()) return false
        const targets = new Set(initialIds)
        if (ids.length > 1) targets.add(pageReplyAnchor(msg, replyMode, receipts[0]))
        targets.delete(msg.messageId)
        const message = ids.pop()!
        const published = { ...answer, message, ...(ids.length && { preceding: ids }),
          ...(targets.size && { anchors: [...targets] }) }
        return this.repo.insert(published)
      },
    }
  }

  async owner(session: string, seq: number, body: Record<string, unknown>, signal?: AbortSignal): Promise<LiveResponse> {
    if (this.host.signal.aborted || signal?.aborted) return expired
    const answer = this.repo.locate(session, seq)
    if (answer || body.op !== 'read' || body.awaitPublication !== true) return this.request(answer, body)
    const stop = signal ? AbortSignal.any([this.host.signal, signal]) : this.host.signal
    const outcome = await this.publications.wait(session, seq, stop)
    if (stop.aborted || outcome === 'denied') return expired
    const published = this.repo.locate(session, seq)
    if (!published && outcome === 'unknown') return { unavailable: true, unpublished: true }
    return this.request(published, body)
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
