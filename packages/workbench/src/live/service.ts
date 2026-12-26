import { randomBytes, randomInt } from 'node:crypto'
import { classifyLarkCardPatchError, isGroupEnabled, liveCard,
  type CardActionEvent, type CardActionResult, type InboundLarkMessage,
  type LarkBotTransport } from '@workmate/channel-lark'
import { controlsOf, validInput, type LiveAction, type LiveResponse, type LiveSnapshot } from '@workmate/live'
import type { LarkBridgeStore } from '../store.js'
import { AnswerRepository, type Answer } from './repository.js'
import { evaluateLive } from './sandbox.js'

interface Host {
  store: Pick<LarkBridgeStore, 'db' | 'getBot' | 'getEffectiveGroup' | 'getBindingBySessionId' | 'getManagedSession'>
  origin(): string
  transport(bot: string): Pick<LarkBotTransport, 'patchMessageCard'> | undefined
  signal: AbortSignal
}

interface Pairing { code: string; expires: number; attempts: number }
type Grant = { key: string; expires: number }
const key = () => randomBytes(24).toString('base64url')
const expired = '交互已失效，请重新发起 /live。'
const stale = '内容已更新，请在最新版本上操作。'
const uncertain = '原卡更新结果未知，已暂停修改，请重新发起 /live。'
export const expandHint = '点「展开交互」查看本次说明。'
type PatchResult = LiveResponse & { unconfirmed?: boolean }

function snapshot({ revision, tree, summary, locked }: Answer): LiveSnapshot {
  return { revision, tree, summary, locked }
}

function boundedSet<T>(map: Map<string, T>, id: string, value: T) {
  map.delete(id)
  map.set(id, value)
  if (map.size > 512) map.delete(map.keys().next().value!)
}

export class LiveService {
  private readonly repo: AnswerRepository
  private readonly writes = new Map<string, Promise<LiveResponse>>()
  private readonly followUps = new Map<string, AbortController>()
  private readonly codes = new Map<string, Pairing>()
  private readonly grants = new Map<string, Grant>()

  constructor(private readonly host: Host) {
    this.repo = new AnswerRepository(host.store.db)
  }

  revoke(bot: string, message: string) {
    for (const { id } of this.repo.revoke(bot, message)) {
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

  async onCard(event: CardActionEvent): Promise<CardActionResult | undefined> {
    const { id, kind, action, revision, value } = event.actionValue
    if (kind !== 'live_answer') return undefined
    const a = typeof id === 'string' ? await this.settled(id) : undefined
    if (!this.active(a) || event.botId !== a.bot || event.larkAppId !== a.app ||
        event.chatId !== a.chat || event.messageId !== a.message || event.operatorOpenId !== a.author) {
      return { toast: '仅原提问人可在有效原卡上操作。', toastType: 'warning' }
    }
    if (a.locked || revision !== a.revision) return { toast: a.locked ? uncertain : stale, toastType: 'warning' }
    if (action === '$pair') {
      const code = String(randomInt(10000000, 100000000))
      boundedSet(this.codes, a.id, { code, expires: Date.now() + 90000, attempts: 3 })
      return { toast: '编辑码 ' + code + '，90 秒内有效，请勿转发。', toastType: 'info' }
    }
    const result = await this.change(a, { id: action, value })
    return result.error ? { toast: result.error, toastType: 'warning' } : { toast: '已更新', toastType: 'success' }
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
    if (body.op === 'read') return { snapshot: snapshot(a) }
    if (a.locked) a = await this.settled(a.id)
    if (!this.active(a)) return { error: expired }
    if (a.locked) return { error: uncertain }
    if (body.op === 'pair') {
      const pair = this.codes.get(a.id)
      if (!pair || pair.expires <= Date.now() || --pair.attempts < 0 || body.code !== pair.code) {
        return { error: '编辑码错误或已失效，请在原卡重新获取。' }
      }
      this.codes.delete(a.id)
      const grant = key()
      boundedSet(this.grants, a.id, { key: grant, expires: Date.now() + 30 * 60000 })
      return { grant, snapshot: snapshot(a) }
    }
    const grant = this.grants.get(a.id)
    if (body.op !== 'act' || !grant || grant.expires <= Date.now() || grant.key !== body.grant) {
      return { error: '请先在原卡获取编辑码。' }
    }
    if (body.revision !== a.revision) return { error: stale, snapshot: snapshot(a) }
    return this.change(a, { id: body.action, value: body.value })
  }

  private async change(a: Answer, input: { id: unknown; value: unknown }): Promise<LiveResponse> {
    const control = controlsOf(a.tree).find(c => c.id === input.id)
    if (!control || control.disabled ||
        (control.kind === 'button' ? input.value !== undefined : !validInput(control, input.value))) {
      return { error: '操作或参数无效。' }
    }
    const action: LiveAction = { id: control.id, value: input.value as number | undefined }
    let next: Answer
    try {
      const result = await evaluateLive(a.program, a.state, action, this.host.signal)
      next = { ...a, ...result, revision: a.revision + 1 }
    } catch {
      // Invalid guest output cannot alter the previously committed view.
      return { error: '交互计算失败，已保留上次结果。' }
    }
    return this.publish(a.id, a.revision, { state: next.state, tree: next.tree, revision: next.revision })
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
  private async publish(id: string, revision: number | undefined, change: Partial<Answer>): Promise<PatchResult> {
    const previous = this.writes.get(id)
    if (previous) await previous
    const a = this.repo.read(id)
    if (!this.active(a) || a.locked || (revision !== undefined && a.revision !== revision)) return { error: stale }
    if (this.writes.size >= 64 || this.writes.has(id)) return { error: '正在同步，请重试。' }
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
      card = liveCard(this.host.origin(), a.id, next.separateSummary ? { ...next, summary: expandHint } : next)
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
    return { snapshot: snapshot(next) }
  }
}
