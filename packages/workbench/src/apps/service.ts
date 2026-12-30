import { randomBytes } from 'node:crypto'
import { extractRouteScope, isUserAllowedForP2p, appsLinks, type InboundLarkMessage, type SendLarkReplyOptions, type SendLarkReplyResult } from '@workmate/channel-lark'
import { APPS_FORMAT, type AppsResponse } from '@workmate/apps'
import { checkApps, type AppsIssue } from '@workmate/apps/sandbox'
import { MessageRecalls } from '../message-recalls.js'
import type { LarkBridgeStore } from '../store.js'
import { appsEnabled } from './policy.js'
import { confirmMessage, matchesMessage, readMessageOrigin, type AppsBodyReceipt } from './message-origin.js'
import { AnswerRepository, type Answer, type AppsAnswer } from './repository.js'
import { AppsJobs, type AppsGenerator } from './jobs.js'
import { confirmedParts, appsReplyAnchor } from './audience.js'
import { AppsPreviews } from './previews.js'
import { PreviewRetirements } from './preview-retirement.js'
import { AppsPublications } from './publication.js'
import { validateApps } from './apps-sandbox.js'

export type AppsPreparationIssue = AppsIssue | 'access' | 'disabled' | 'address' | 'cancelled' | 'recalled'

interface Host {
  store: Pick<LarkBridgeStore, 'db' | 'getBot' | 'getEffectiveGroup' | 'getBindingBySessionId' | 'getManagedSession'> &
    Partial<Pick<LarkBridgeStore, 'watchPreviewAccess'>>
  generate?: AppsGenerator
  origin(): string
  signal: AbortSignal
}

const key = () => randomBytes(24).toString('base64url')
const expired = { error: 'Apps已失效，请重新发起 /apps。', unavailable: true }

export class AppsService {
  readonly recalls: MessageRecalls
  private readonly repo: AnswerRepository
  readonly previews: AppsPreviews
  readonly publications: AppsPublications
  readonly retirements: PreviewRetirements
  readonly jobs: AppsJobs

  constructor(private readonly host: Host) {
    this.recalls = new MessageRecalls(host.store.db)
    this.repo = new AnswerRepository(host.store.db, this.recalls, host.signal)
    this.previews = new AppsPreviews(host.store, () => host.origin(), host.signal,
      (msg, ids) => this.hasRecalled(msg, ids))
    this.publications = new AppsPublications(host.signal)
    this.retirements = new PreviewRetirements(host.store.db)
    this.jobs = new AppsJobs(this, host.generate, host.signal)
    host.store.watchPreviewAccess?.(host.signal, {
      recheck: () => { this.jobs.recheck(); this.previews.recheck() },
      dispose: () => { this.jobs.dispose(); this.previews.dispose() },
    })
  }

  admitted(msg: InboundLarkMessage, session: string, proof?: AppsBodyReceipt) {
    if (this.host.signal.aborted) return false
    const store = this.host.store
    const binding = store.getBindingBySessionId(session)
    const managed = store.getManagedSession(session)
    if (!binding) {
      const origin = proof && readMessageOrigin(store, session, managed)
      return !!proof && !!origin && confirmMessage(store, session, origin, msg, proof, ids => this.hasRecalled(msg, ids))
    }
    if (proof && extractRouteScope(proof.routeKey).startsWith('msg:')) return false
    const bot = store.getBot(msg.botId)
    return binding.sessionId === session && binding.botId === msg.botId &&
      binding.larkAppId === msg.larkAppId && binding.chatType === msg.chatType && binding.chatId === msg.chatId &&
      (!managed || (!managed.archivedAtMs && managed.sessionId === session && managed.botId === msg.botId &&
        managed.chatId === msg.chatId)) && appsEnabled(bot, msg, store) &&
      (msg.chatType !== 'p2p' || (binding.userOpenId === msg.senderOpenId &&
        !!bot && isUserAllowedForP2p(bot, msg.senderOpenId, msg.senderType)))
  }

  answers(session: string) {
    const { store, signal } = this.host
    const binding = store.getBindingBySessionId(session)
    const managed = store.getManagedSession(session)
    if (signal.aborted) return []
    if (!binding) {
      const origin = readMessageOrigin(store, session, managed)
      if (!origin?.body) return []
      const available = this.repo.recent(session, {
        bot: origin.botId, chat: origin.chatId, app: origin.larkAppId, group: origin.chatType === 'group',
      }, origin)
      return [...new Set([...this.jobs.sequences(session), ...available])]
    }
    if (binding.sessionId !== session || !binding.larkAppId ||
        (managed && (managed.archivedAtMs || managed.botId !== binding.botId || managed.chatId !== binding.chatId))) return []
    const bot = store.getBot(binding.botId)
    if (!bot || !appsEnabled(bot, { ...binding, chatType: binding.chatType ?? (binding.trigger === 'p2p' ? 'p2p' : 'group') }, store)) return []
    const available = this.repo.recent(session, {
      bot: bot.id, chat: binding.chatId, app: binding.larkAppId, group: binding.chatType === 'group',
    })
    return [...new Set([...this.jobs.sequences(session), ...available])]
  }

  get shutdown() { return this.host.signal }

  hasRecalled(msg: InboundLarkMessage, ids: readonly string[]) {
    return this.repo.hasRecalled(msg.chatId, msg.chatType === 'group', msg.botId, ids)
  }

  revoke(bot: string, message: string, chatId?: string) {
    return this.revokeSource(bot, message, chatId).firstSeen
  }

  revokeSource(bot: string, message: string, chatId?: string, recallType?: string) {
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
    this.jobs.revoke(bot, id, chat, recallType)
    this.previews.recheck()
    try {
      this.repo.revoke(bot, id, chat)
    } catch {
      // A failed lookup must not prevent the inbound caller from cancelling its turn.
      process.emitWarning('Apps撤回记录暂不可读，已保留内存撤权')
    }
    return { firstSeen, chatId: chat }
  }

  private active(answer: Answer | undefined): answer is Answer {
    if (!answer || this.host.signal.aborted || answer.expires <= Date.now()) return false
    const store = this.host.store
    const bound = store.getBindingBySessionId(answer.session)
    const managed = store.getManagedSession(answer.session)
    const chatType = answer.group ? 'group' : 'p2p'
    if (answer.originKey) {
      const origin = !bound && readMessageOrigin(store, answer.session, managed)
      return !!origin && origin.key === answer.originKey && origin.botId === answer.bot &&
        origin.larkAppId === answer.app && origin.chatId === answer.chat && origin.chatType === chatType &&
        origin.messageId === answer.source && origin.body?.seq === answer.seq &&
        origin.body.ids.every((id, i) => answer.preceding?.[i] === id)
    }
    return !!bound && !managed?.archivedAtMs && appsEnabled(store.getBot(answer.bot), { botId: answer.bot, chatType, chatId: answer.chat, larkAppId: answer.app }, store) &&
      (!bound?.larkAppId || bound.larkAppId === answer.app) && (!bound?.chatType || bound.chatType === chatType) &&
      [bound, managed].every(b => !b ||
        (b.botId === answer.bot && b.sessionId === answer.session && b.chatId === answer.chat))
  }

  async prepare(msg: InboundLarkMessage, session: string, seq: number, program: string,
    replyMode: SendLarkReplyOptions['replyMode'], signal?: AbortSignal,
    onReject?: (issue: AppsPreparationIssue) => void, generation?: string) {
    const reject = (issue: AppsPreparationIssue) => {
      onReject?.(issue)
      return undefined
    }
    if (signal?.aborted || this.host.signal.aborted) return reject('cancelled')
    if (msg.localBusSynthetic || msg.senderType !== 'user' || !msg.senderOpenId || !msg.chatId || !msg.messageId ||
        !msg.larkAppId || !session || !Number.isSafeInteger(seq) || seq < 0) return reject('access')
    if (!appsEnabled(this.host.store.getBot(msg.botId), msg, this.host.store)) return reject('disabled')
    const anchor = appsReplyAnchor(msg, replyMode)
    const initialIds = anchor === msg.messageId ? [msg.messageId] : [msg.messageId, anchor]
    const { store } = this.host
    const binding = store.getBindingBySessionId(session)
    const origin = binding ? undefined : readMessageOrigin(store, session, store.getManagedSession(session))
    const body = origin?.body
    if (!binding && (!origin || body?.seq !== seq || !matchesMessage(origin, msg, replyMode))) return reject('access')
    if (body) initialIds.push(...body.ids)
    if (this.hasRecalled(msg, initialIds)) return reject('recalled')
    const checked = checkApps(program)
    if (!checked.ok) return reject(checked.reason)
    const answer: AppsAnswer = {
      id: key(), bot: msg.botId, app: msg.larkAppId, chat: msg.chatId, group: msg.chatType === 'group',
      source: msg.messageId, session, seq, message: '', expires: Date.now() + 7 * 86400000,
      format: APPS_FORMAT, html: checked.source, generation,
      ...(origin && body && { originKey: origin.key, preceding: body.ids }),
    }
    const available = (associated = initialIds) =>
      !signal?.aborted && !this.hasRecalled(msg, associated) && this.active(answer)
    if (!available()) return reject('access')
    let entry
    try {
      entry = { origin: this.host.origin(), id: answer.id }
      appsLinks(entry)
    } catch {
      // Origin providers and URL parsing can include a private address in their errors.
      return reject('address')
    }
    return {
      entry, available, repairs: checked.repairs,
      delivered: (receipts: readonly SendLarkReplyResult[]) => {
        const ids = confirmedParts(msg, replyMode, receipts)
        if (!ids || !available()) return false
        if (body && (ids.length <= body.ids.length || receipts[0]?.threadId !== body.threadId ||
            !body.ids.every((id, i) => ids[i] === id))) return false
        const targets = new Set([anchor])
        if (ids.length > 1) targets.add(appsReplyAnchor(msg, replyMode, receipts[0]))
        targets.delete(msg.messageId)
        const message = ids.pop()!
        const published = { ...answer, message, ...(ids.length && { preceding: ids }),
          ...(targets.size && { anchors: [...targets] }) }
        return this.repo.insert(published)
      },
    }
  }

  async owner(session: string, seq: number, body: Record<string, unknown>, signal?: AbortSignal): Promise<AppsResponse> {
    if (this.host.signal.aborted || signal?.aborted) return expired
    const answer = this.repo.locate(session, seq)
    if (!answer && body.op === 'read') {
      const pending = this.jobs.pending(session, seq)
      if (pending) return pending
    }
    if (answer || body.op !== 'read' || body.awaitPublication !== true) return this.request(answer, body)
    const stop = signal ? AbortSignal.any([this.host.signal, signal]) : this.host.signal
    const outcome = await this.publications.wait(session, seq, stop)
    if (stop.aborted || outcome === 'denied') return expired
    const published = this.repo.locate(session, seq)
    if (!published && outcome === 'unknown') return { unavailable: true, unpublished: true }
    return this.request(published, body)
  }

  async sidebar(body: Record<string, unknown>): Promise<AppsResponse> {
    if (Object.keys(body).some(key => key !== 'id' && key !== 'op')) return expired
    const id = body.id
    return this.request(typeof id === 'string' && /^[\w-]{32}$/.test(id) ? this.repo.read(id) : undefined, body)
  }

  private request(answer: Answer | undefined, body: Record<string, unknown>): AppsResponse {
    if (!this.active(answer)) return expired
    const { expires } = answer
    if (body.op === 'check') return { expires }
    if (body.op !== 'read') return { error: 'Apps只支持读取。' }
    const html = validateApps(answer.html)
    return html ? { apps: { format: answer.format, html, expires }, generation: answer.generation } : expired
  }
}
