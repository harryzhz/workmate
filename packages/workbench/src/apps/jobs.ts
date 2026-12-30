import { randomUUID } from 'node:crypto'
import { APPS_PREVIEW_TTL_MS, MAX_APPS_BYTES, appsBrief, type AppsResponse } from '@workmate/apps'
import { isAppsPublic } from '@workmate/apps/apps-privacy'
import { appsCheckHint, checkApps } from '@workmate/apps/sandbox'
import { compileStreamingApps, type StreamingAppsFrame } from '@workmate/apps/stream-apps'
import type { SendLarkReplyResult } from '@workmate/channel-lark'
import type { RuntimeCatalog } from '../runtime-catalog.js'
import type { AgentDecision } from '../session-coordinator.js'
import { appsReplyAnchor, confirmedParts } from './audience.js'
import { deliverApps, sendPreviewCard, withAppsReceipt, type Delivery, type PreviewCardReceipt } from './delivery.js'
import { appsPrompt } from './design.js'
import { appsHttpRequest } from './preview-card.js'
import type { AppsPreview } from './previews.js'
import type { AppsService } from './service.js'
import { appsRecallMatches } from './turn.js'

export type AppsGenerator = RuntimeCatalog['generateApps']
type Target = Pick<AgentDecision, 'agentPreset' | 'runtimeProfileId' | 'model' | 'routeKey' | 'userText'> & { provider?: string }
interface Request {
  delivery: Delivery
  target: Target
  seq: number
  receipts: readonly SendLarkReplyResult[]
  preview: boolean
}
interface Job extends Request {
  ids: Set<string>
  controller: AbortController
  signal: AbortSignal
  generation: string
  expires: number
  draft?: StreamingAppsFrame
  grant?: AppsPreview
  sending?: Promise<PreviewCardReceipt | undefined>
}
const MAX_JOBS = 8
const GENERATION_MS = 300_000
const keyFor = (session: string, seq: number) => JSON.stringify([session, seq])

// Jobs hold only the current attempt. No model output goes through the session,
// the general tool bus, a durable retry queue or an error reporting channel.
export class AppsJobs {
  private readonly jobs = new Map<string, Job>()
  private readonly started = new Set<string>()

  constructor(private readonly service: AppsService, private readonly generate: AppsGenerator | undefined,
    private readonly shutdown: AbortSignal) {}

  start(request: Request) {
    const { delivery, seq, receipts } = request
    const { session, msg, replyMode } = delivery
    const key = keyFor(session, seq)
    if (this.started.has(key) || this.jobs.has(key)) return
    const parts = confirmedParts(msg, replyMode, receipts)
    if (!parts || !Number.isSafeInteger(seq) || seq < 0 || this.jobs.size >= MAX_JOBS) return false
    const controller = new AbortController()
    const job: Job = {
      ...request, controller, generation: randomUUID(), expires: Date.now() + APPS_PREVIEW_TTL_MS,
      signal: AbortSignal.any([controller.signal, delivery.signal, this.shutdown]),
      ids: new Set([msg.messageId, appsReplyAnchor(msg, replyMode), appsReplyAnchor(msg, replyMode, receipts[0]), ...parts]),
    }
    if (!this.current(job)) return false
    this.started.add(key)
    if (this.started.size > 1024) this.started.delete(this.started.values().next().value!)
    this.jobs.set(key, job)
    const finish = () => {
      this.jobs.delete(key)
      controller.abort()
    }
    // Run outside the main agent's admission queue, including when its capacity is one.
    void this.run(job).then(finish, () => {
      finish()
      delivery.warn('[workmate] Apps 投递未获确认，未重发正文或入口')
    })
    return true
  }

  private current(job: Job) {
    const { msg, session, cancelled } = job.delivery
    if (job.signal.aborted || cancelled()) return false
    try {
      return this.service.admitted(msg, session) && !this.service.hasRecalled(msg, [...job.ids])
    } catch {
      job.delivery.warn('[workmate] Apps 授权复核失败，已停止生成')
      return false
    }
  }

  private async sendPreview(job: Job, grant: AppsPreview) {
    const { msg, transport, replyMode } = job.delivery
    try {
      const receipt = await withAppsReceipt(this.service, msg, () => sendPreviewCard({
        msg, transport, replyMode, entry: grant.entry, signal: job.signal, cancelled: () => !grant.valid(),
      }), job.ids)
      job.ids.add(receipt.messageId)
      if (!grant.confirm(receipt)) grant.revoke()
      return receipt
    } catch (error) {
      grant.revoke()
      if (error instanceof Error && 'retired' in error && error.retired) job.controller.abort()
      job.delivery.warn('[workmate] Apps 预览卡未确认，已关闭草稿访问')
    }
  }

  private paint(job: Job, source: string) {
    if (!this.current(job)) return job.controller.abort()
    if (Date.now() >= job.expires) return
    const frame = compileStreamingApps(source)
    if (!frame) return
    if (frame.kind === 'rejected') {
      job.draft = undefined
      job.grant?.revoke()
      job.preview = false
      return
    }
    job.draft = frame
    if (!job.preview) return
    const { msg, session, replyMode } = job.delivery
    try {
      job.grant ??= this.service.previews.open(msg, session, replyMode, job.signal, () => this.current(job),
        () => job.controller.abort())
      const grant = job.grant
      if (grant?.paint(frame) && !job.sending) job.sending = this.sendPreview(job, grant)
    } catch {
      job.preview = false
      job.grant?.revoke()
      job.delivery.warn('[workmate] Apps 预览不可用，继续独立预检')
    }
  }

  private async generateSource(job: Job, signal: AbortSignal) {
    const { agentPreset, runtimeProfileId, model, provider, userText } = job.target
    const brief = appsBrief(userText)
    if (!this.generate || !brief || Buffer.byteLength(brief) > 16_384 || !isAppsPublic(brief)) return
    let repair: string | undefined
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!this.current(job)) return
      const generation = job.generation
      let source = ''
      let bytes = 0
      let lastPaint = 0
      const raw = await this.generate({ agentPreset, runtimeProfileId, model, provider,
        prompt: appsPrompt(brief, repair), signal, onDelta: delta => {
          if (signal.aborted || generation !== job.generation) return
          bytes += Buffer.byteLength(delta)
          if (bytes > MAX_APPS_BYTES) throw Error('Apps 超出大小限制')
          source += delta
          if (Date.now() - lastPaint < 150) return
          lastPaint = Date.now()
          this.paint(job, source)
        } })
      if (signal.aborted || !this.current(job)) return
      const checked = checkApps(raw)
      if (checked.ok) return checked.source
      // A failed attempt never supplies source, credentials or input state to its successor.
      job.grant?.revoke()
      job.preview = false
      job.draft = undefined
      job.generation = randomUUID()
      if (checked.reason === 'privacy') return
      repair = appsCheckHint(checked.reason, checked.detail)
    }
  }

  private async run(job: Job) {
    const { delivery, seq, receipts, signal } = job
    let program: string | undefined
    try {
      program = await appsHttpRequest(signal, Date.now() + GENERATION_MS, budget => this.generateSource(job, budget.signal))
    } catch {
      if (signal.aborted) return
      delivery.warn('[workmate] Apps 生成失败或超时，已保留正文')
    }
    const earlyCard = await job.sending
    if (!this.current(job)) return
    const valid = () => this.current(job)
    await deliverApps({
      ...delivery, signal, preceding: receipts, cancelled: () => !valid(), earlyCard,
      previewAttempt: !!job.sending, onPreviewRevoked: () => job.grant?.revoke(),
      onPublished: () => job.grant?.commit(),
      proposal: program ? { seq, program, generation: job.generation } : undefined,
      text: program ? 'Apps · 可操作原型' : 'Apps 生成未通过，请精简需求后重试。',
      recoveredText: !program, empty: false,
    })
  }

  pending(session: string, seq: number): AppsResponse | undefined {
    const job = this.jobs.get(keyFor(session, seq))
    if (!job || !this.current(job)) return
    if (job.expires <= Date.now()) return { pending: true, generation: job.generation }
    return { pending: true, generation: job.generation, draft: job.draft, expires: job.expires }
  }

  sequences(session: string) {
    const result: number[] = []
    for (const job of this.jobs.values()) {
      if (job.delivery.session === session && this.pending(session, job.seq)) result.push(job.seq)
    }
    return result
  }

  cancel(matches: (candidate: Delivery['msg'] & { routeKey: string; sessionId: string }) => boolean) {
    let stopped = 0
    for (const { controller, delivery, signal, target } of this.jobs.values()) {
      if (signal.aborted || !matches({ ...delivery.msg, routeKey: target.routeKey, sessionId: delivery.session })) continue
      controller.abort()
      stopped++
    }
    return stopped
  }

  revoke(bot: string, message: string, chat?: string) {
    for (const job of this.jobs.values()) {
      if (job.ids.has(message) && appsRecallMatches(job.delivery.msg, bot, chat)) job.controller.abort()
    }
  }

  recheck() {
    for (const job of this.jobs.values()) if (!this.current(job)) job.controller.abort()
  }

  dispose() {
    for (const job of this.jobs.values()) job.controller.abort()
    this.jobs.clear()
    this.started.clear()
  }
}
