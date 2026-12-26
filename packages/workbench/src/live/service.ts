import { randomBytes } from 'node:crypto'
import { classifyLarkCardPatchError, isGroupEnabled, liveCard,
  type CardActionEvent, type CardActionResult, type InboundLarkMessage,
  type LarkBotTransport } from '@workmate/channel-lark'
import { controlsOf, LiveReviewError, validInput, type LiveAction, type LiveResponse,
  type LiveReview, type LiveSnapshot } from '@workmate/live'
import type { LarkBridgeStore } from '../store.js'
import { AnswerRepository, type Answer } from './repository.js'
import { LiveTrials } from './trials.js'
import { evaluateLive } from './sandbox.js'

interface Host {
  store: Pick<LarkBridgeStore, 'db' | 'getBot' | 'getEffectiveGroup' | 'getBindingBySessionId' | 'getManagedSession'>
  origin(): string
  transport(bot: string): Pick<LarkBotTransport, 'patchMessageCard'> | undefined
  signal: AbortSignal
}

const key = () => randomBytes(24).toString('base64url')
const expired = '交互已失效，请重新发起 /live。'
const stale = '内容已更新，请在最新版本上操作。'
const uncertain = '原卡更新结果未知，已暂停修改，请重新发起 /live。'
export const expandHint = '点「展开交互」查看本次说明。'
type PatchResult = LiveResponse & { unconfirmed?: boolean }
type Approval = { ticket: string; event: CardActionEvent }

function snapshot({ revision, tree, summary, locked }: Answer): LiveSnapshot {
  return { revision, tree, summary, locked }
}

export class LiveService {
  private readonly repo: AnswerRepository
  private readonly writes = new Map<string, Promise<LiveResponse>>()
  private readonly followUps = new Map<string, AbortController>()
  private readonly trials = new LiveTrials()
  private computing = 0

  constructor(private readonly host: Host) {
    this.repo = new AnswerRepository(host.store.db)
  }

  revoke(bot: string, message: string) {
    for (const { id } of this.repo.revoke(bot, message)) {
      this.trials.clear(String(id))
      this.followUps.get(String(id))?.abort()
    }
  }

  available(id: string) {
    return this.active(this.repo.read(id))
  }

  // A recall of the card itself need not abort the original question's signal.
  trackFollowUp(id: string) {
    if (this.followUps.has(id) || this.followUps.size >= 64) throw Error('Live follow-up unavailable')
    const controller = new AbortController()
    this.followUps.set(id, controller)
    return {
      signal: AbortSignal.any([this.host.signal, controller.signal]),
      dispose: () => this.followUps.delete(id),
    }
  }

  retirePreview(id: string) {
    const answer = this.repo.read(id)
    if (!answer) return false
    this.revoke(answer.bot, answer.message)
    return !answer.locked
  }

  private active(answer: Answer | undefined): answer is Answer {
    if (!answer || this.host.signal.aborted || answer.expires <= Date.now()) return false
    const store = this.host.store
    const bot = store.getBot(answer.bot)
    const bound = store.getBindingBySessionId(answer.session)
    const managed = store.getManagedSession(answer.session)
    return !!bot?.enabled && bot.experimental?.live === true && bot.larkAppId === answer.app &&
      (!answer.group || isGroupEnabled(bot, store.getEffectiveGroup(answer.bot, answer.chat))) &&
      !!(bound || managed) && [bound, managed].every(b => !b ||
        (b.botId === answer.bot && b.sessionId === answer.session && (!b.chatId || b.chatId === answer.chat)))
  }

  async prepare(msg: InboundLarkMessage, session: string, seq: number, program: string, summary: string,
    signal?: AbortSignal) {
    if (msg.senderType !== 'user' || !msg.senderOpenId || !msg.chatId || !msg.messageId ||
        !msg.larkAppId || !session || !Number.isSafeInteger(seq)) return undefined
    const result = await evaluateLive(program, {}, undefined, signal
      ? AbortSignal.any([signal, this.host.signal]) : this.host.signal)
    const answer: Answer = {
      ...result, id: key(), bot: msg.botId, app: msg.larkAppId, chat: msg.chatId, group: msg.chatType === 'group',
      author: msg.senderOpenId, source: msg.messageId, session, seq, summary,
      revision: 0, message: '', program, expires: Date.now() + 7 * 86400000,
    }
    if (!this.active(answer) || signal?.aborted) return undefined
    return {
      id: answer.id,
      card: liveCard(this.host.origin(), answer.id, answer),
      confirm: (message: string) => {
        if (message && !signal?.aborted && this.active(answer)) this.repo.insert({ ...answer, message })
      },
    }
  }

  private authorized(a: Answer | undefined, event: CardActionEvent): a is Answer {
    return this.active(a) && event.botId === a.bot && event.larkAppId === a.app &&
      event.chatId === a.chat && event.messageId === a.message && event.operatorOpenId === a.author
  }

  private project(a: Answer, review?: LiveReview) {
    return liveCard(this.host.origin(), a.id, a.separateSummary ? { ...a, summary: expandHint } : a, review)
  }

  private reviewCard(a: Answer, review: LiveReview) {
    try {
      return { card: this.project(a, review) }
    } catch (err) {
      if (!(err instanceof LiveReviewError)) throw err
      this.trials.withdraw(a, review.ticket, err.message)
      return { error: err.message }
    }
  }

  private reply(a: Answer, event: CardActionEvent, toast: string, toastType: CardActionResult['toastType'],
    review?: LiveReview): CardActionResult {
    // The SDK may collect this after another click, the final paragraph or a recall.
    // Resolve once at dispatch, never echo the event's old card over a pending write.
    const current = () => {
      const latest = this.repo.read(a.id)
      if (!this.authorized(latest, event) || latest.locked) return
      if (review && latest.revision === a.revision && this.trials.reviewed(latest, review.ticket)) {
        const rendered = this.reviewCard(latest, review)
        if (rendered.card) return rendered.card
        toast = rendered.error
        toastType = 'warning'
      }
      return this.project(latest)
    }
    return {
      get card() { return current() },
      get toast() { return toast },
      get toastType() { return toastType },
    }
  }

  async onCard(event: CardActionEvent): Promise<CardActionResult | undefined> {
    const { id, kind, action, revision, value } = event.actionValue
    if (kind !== 'live_answer') return undefined
    const a = typeof id === 'string' ? await this.settled(id) : undefined
    if (!this.authorized(a, event)) return { toast: '仅原提问人可在有效原卡上操作。', toastType: 'warning' }
    const decision = typeof action === 'string' ? /^\$(apply|reject):([\w-]{32})$/.exec(action) : null
    const ticket = decision?.[1] === 'apply' ? decision[2] : undefined
    // A confirmation can wait for a known in-flight write. publish checks the durable lock again.
    if (a.locked && !(ticket && this.writes.has(a.id))) return { toast: uncertain, toastType: 'warning' }
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0 || revision > a.revision) {
      return { toast: stale, toastType: 'warning' }
    }
    if (revision < a.revision || action === '$pair') {
      return this.reply(a, event, '已刷新原卡，未重复操作。', 'warning')
    }
    let result: LiveResponse
    if (ticket) {
      result = await this.publish(a.id, a.revision, { ticket, event })
    } else if (action === '$review' || decision) {
      const review = this.trials.review(a, decision?.[2])
      if (!review) return this.reply(a, event, '暂无待确认的试算。', decision ? 'warning' : 'info')
      if (decision) {
        this.trials.take(a, review.ticket)
        return this.reply(a, event, '已放弃试算。', 'info')
      }
      const { error } = this.reviewCard(a, review)
      if (error) return this.reply(a, event, error, 'warning')
      return this.reply(a, event, '请核对试算，确认后才会同步。', 'info', review)
    } else {
      const computed = await this.compute(a, a, action, value)
      if ('error' in computed) return { toast: computed.error, toastType: 'warning' }
      result = await this.publish(a.id, a.revision, { ...computed.result, revision: a.revision + 1 })
    }
    if (!ticket && result.error && result.error !== stale) return { toast: result.error, toastType: 'warning' }
    return this.reply(a, event, result.error ?? '已更新', result.error ? 'warning' : 'success')
  }

  private async settled(id: string) {
    const pending = this.writes.get(id)
    if (pending) await pending
    return this.repo.read(id)
  }

  owner(session: string, seq: number, body: Record<string, unknown>) {
    return this.request(this.repo.locate(session, seq), body)
  }

  sidebar(body: Record<string, unknown>) {
    const id = body.id
    return this.request(typeof id === 'string' && /^[\w-]{32}$/.test(id) ? this.repo.read(id) : undefined, body)
  }

  private async request(a: Answer | undefined, body: Record<string, unknown>): Promise<LiveResponse> {
    if (!this.active(a)) return { error: expired }
    const base = this.trials.find(a, body.draft)
    const shared = snapshot(a)
    if (body.op === 'read') return { snapshot: shared, ...(base && this.trials.view(base)) }
    if (a.locked) return { error: uncertain, snapshot: shared }
    if (body.revision !== a.revision) return { error: stale, snapshot: shared }
    if (body.draft !== undefined && !base) return { error: '试算已失效。', snapshot: shared }
    if (base && body.op === 'discard') {
      this.trials.discard(base)
      return { snapshot: shared }
    }
    if (base && body.op === 'submit') {
      return { snapshot: shared, ...this.trials.submit(base) }
    }
    if (body.op !== 'preview' || base?.submission) return { error: '请在飞书原卡核对并确认试算。' }
    if (base && base.steps.length >= 24) return { error: '已试算 24 步，请先提交或恢复原卡。' }
    if (this.computing >= 2 || !this.trials.allowCompute(a.id)) return { error: '试算繁忙，请稍后再试。' }
    this.computing++
    try {
      const computed = await this.compute(a, base ?? a, body.action, body.value)
      if ('error' in computed) return computed
      const latest = this.repo.read(a.id)
      if (!this.active(latest)) return { error: expired }
      if (latest.locked || latest.revision !== a.revision) return { error: stale, snapshot: snapshot(latest) }
      return { snapshot: snapshot(latest), ...this.trials.save(latest, base, computed.step, computed.result) }
    } finally {
      this.computing--
    }
  }

  private async compute(a: Answer, base: Pick<Answer, 'state' | 'tree'>, id: unknown, value: unknown) {
    const control = controlsOf(base.tree).find(c => c.id === id)
    if (!control || control.disabled || (control.kind === 'button' ? value !== undefined : !validInput(control, value))) {
      return { error: '操作或参数无效。' }
    }
    const action: LiveAction = { id: control.id, value: value as number | undefined }
    const label = control.label.replace(/\s+/g, ' ').trim()
    const step = control.kind === 'button' ? label : label + ' ' + control.value + ' → ' + value
    try {
      const result = await evaluateLive(a.program, base.state, action, this.host.signal)
      return { result, step }
    } catch {
      return { error: '交互计算失败，已保留上次结果。' }
    }
  }

  async complete(id: string, seq: number, summary: string, cancelled = () => false) {
    // Save the public text before sending it. Even a late/lost PATCH can then be
    // handled without resending its body or exposing an unconfirmed selection.
    while (this.writes.has(id)) await this.writes.get(id)
    const a = this.repo.read(id)
    if (!this.active(a) || cancelled()) return 'retired'
    if (!this.repo.saveExplanation(a, seq, summary)) throw Error('Live explanation unavailable')
    const result = await this.publish(id, undefined, { separateSummary: false })
    if (!this.available(id) || cancelled()) return 'retired'
    if (result.unconfirmed) return 'unconfirmed'
    return result.error ? 'text' : 'updated'
  }

  // A trailing paragraph has no action revision of its own. Merge it into the
  // latest acknowledged snapshot, even if an action was already in flight.
  private async publish(id: string, revision: number | undefined, change: Partial<Answer> | Approval): Promise<PatchResult> {
    const previous = this.writes.get(id)
    if (previous) await previous
    const a = this.repo.read(id)
    if (!this.active(a) || (revision !== undefined && a.revision !== revision)) return { error: stale }
    if (a.locked) return { error: 'ticket' in change ? uncertain : stale }
    if (this.writes.size >= 64 || this.writes.has(id)) return { error: '正在同步，请重试。' }
    // A queued explanation can change the review size without advancing the revision.
    // Validate and consume the ticket on the same snapshot we reserve, with no await in between.
    if ('ticket' in change) {
      if (!this.authorized(a, change.event)) return { error: expired }
      const review = this.trials.review(a, change.ticket)
      if (!review) return { error: '试算已失效，请重新查看。' }
      const { error } = this.reviewCard(a, review)
      if (error) return { error }
      const trial = this.trials.take(a, review.ticket)
      if (!trial) return { error: '试算已失效，请重新查看。' }
      change = { ...trial, revision: a.revision + 1 }
    }
    const pending = this.patch(a, { ...a, ...change })
    this.writes.set(id, pending)
    try {
      return await pending
    } finally {
      this.writes.delete(id)
    }
  }

  private async patch(a: Answer, next: Answer): Promise<PatchResult> {
    const transport = this.host.transport(a.bot)
    if (!transport) return { error: expired }
    let card
    try {
      card = this.project(next)
    } catch {
      return { error: '交互内容超出飞书卡片限制。' }
    }
    if (!this.repo.reserve(a)) return { error: stale }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        transport.patchMessageCard(a.message, card, { throwOnError: true, requireAck: true }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error('timeout')), 1000) }),
      ])
    } catch (err) {
      const outcome = classifyLarkCardPatchError(err)
      if (outcome === 'recalled') {
        this.revoke(a.bot, a.message)
        return { error: expired }
      }
      if (outcome === 'rejected') {
        if (!this.available(a.id)) return { error: expired }
        this.repo.commit(a, a.revision)
        return { error: '原卡更新被拒绝，已保留上次结果。' }
      }
      // A late remote success is possible. The durable reservation blocks stale writes.
      return { error: uncertain, unconfirmed: true }
    } finally {
      clearTimeout(timer)
    }
    if (!this.available(a.id)) return { error: expired }
    this.repo.commit(next, a.revision)
    if (next.revision !== a.revision) this.trials.clear(a.id)
    return { snapshot: snapshot(next) }
  }
}
