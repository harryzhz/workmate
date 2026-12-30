import { randomUUID } from 'node:crypto'
import { APPS_PREVIEW_TTL_MS, MAX_APPS_BYTES, appsBrief, type AppsResponse } from '@workmate/apps'
import { isAppsPublic } from '@workmate/apps/apps-privacy'
import { appsCheckHint, checkApps } from '@workmate/apps/sandbox'
import { compileStreamingApps, type StreamingAppsFrame } from '@workmate/apps/stream-apps'
import type { RecalledLarkMessageEvent, SendLarkReplyResult } from '@workmate/channel-lark'
import type { RuntimeCatalog } from '../runtime-catalog.js'
import type { AgentDecision } from '../session-coordinator.js'
import { appsReplyAnchor, confirmedParts } from './audience.js'
import { deliverApps, sendPreviewCard, withAppsReceipt, type Delivery, type PreviewCardReceipt } from './delivery.js'
import { appsPrompt } from './design.js'
import { appsHttpRequest } from './preview-card.js'
import type { JobPreview } from './preview-retirement.js'
import { needsDesign } from './brief.js'
import type { AppsPreview } from './previews.js'
import type { AppsService } from './service.js'
import { appsRecallMatches } from './turn.js'

export type AppsGenerator = RuntimeCatalog['generateApps']
type Target = Pick<AgentDecision, 'agentPreset' | 'runtimeProfileId' | 'model' | 'routeKey' | 'userText'> & { provider?: string }
interface Request {
  startedAtMs?: number
  delivery: Delivery
  target: Target
  design?: string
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
  card?: JobPreview
  sending?: Promise<PreviewCardReceipt | undefined>
}

function cancelTarget({ delivery, target, startedAtMs, receipts }: Job) {
  const { botId, chatId, senderOpenId, messageId, threadId, rootId, createTimeMs } = delivery.msg
  return { botId, chatId, senderOpenId, messageId,
    threadId: threadId ?? receipts[0]?.threadId, rootId: rootId ?? receipts[0]?.rootId,
    routeKey: target.routeKey, sessionId: delivery.session, startedAtMs: startedAtMs ?? createTimeMs }
}

const MAX_JOBS = 8
const GENERATION_MS = 300_000
const notices = {
  unsupported: '当前运行时、模型或档案不支持隔离生成 Apps。请改用支持该能力的配置后重试。',
  details: '请补充要试用的业务场景和主要操作，例如「排班时切换日期并查看冲突」。',
  brief: '需求过长或含有不宜分享的信息。请只提供可公开的原型需求。',
  privacy: '生成内容未通过隐私检查，Apps 未发布。请使用公开示例数据。',
  timeout: 'Apps 生成超时，已停止本次任务。可稍后重试。',
  runtime: 'Apps 运行时未完成生成。请检查当前模型是否可用，或稍后重试。',
  preflight: 'Apps 修正后仍未通过安全或交互检查，未发布。可缩小演示范围后重试。',
}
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
      if (job.card && !job.card.current()) return false
      const ids = [...job.ids]
      if (job.card && !job.card.selfDelete()) ids.push(job.card.messageId)
      return this.service.admitted(msg, session, {
        seq: job.seq, receipts: job.receipts, replyMode: job.delivery.replyMode, routeKey: job.target.routeKey,
      }) && !this.service.hasRecalled(msg, ids)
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
      if (!confirmedParts(msg, replyMode, [...job.receipts, receipt])) {
        job.controller.abort()
        grant.revoke()
        return
      }
      job.card = this.service.retirements.track(job.delivery, receipt)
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
    if (!this.generate) return { failure: 'unsupported' } as const
    if (!brief || Buffer.byteLength(brief) > 16_384 || !isAppsPublic(brief)) return { failure: 'brief' } as const
    if (!job.design && needsDesign(brief)) return { failure: 'details' } as const
    let repair: string | undefined
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!this.current(job)) return
      const generation = job.generation
      let source = ''
      let bytes = 0
      let lastPaint = 0
      const raw = await this.generate({ agentPreset, runtimeProfileId, model, provider,
        prompt: appsPrompt(brief, repair, job.design), signal, onDelta: delta => {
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
      if (checked.ok) return { program: checked.source }
      // A failed attempt never supplies source, credentials or input state to its successor.
      job.grant?.revoke()
      job.preview = false
      job.draft = undefined
      job.generation = randomUUID()
      if (checked.reason === 'privacy') return { failure: 'privacy' } as const
      repair = appsCheckHint(checked.reason, checked.detail)
    }
    return { failure: 'preflight' } as const
  }

  private async run(job: Job) {
    const { delivery, seq, receipts, signal } = job
    const deadline = Date.now() + GENERATION_MS
    let program: string | undefined
    let reason: keyof typeof notices = 'runtime'
    try {
      const result = await appsHttpRequest(signal, deadline, budget => this.generateSource(job, budget.signal))
      if (!result) return
      if ('program' in result) program = result.program
      else reason = result.failure
    } catch (error) {
      if (signal.aborted) return
      if (Date.now() >= deadline) reason = 'timeout'
      else if (error instanceof Error && 'code' in error && error.code === 'apps_unsupported') reason = 'unsupported'
    }
    if (!program) delivery.warn('[workmate] Apps 未发布（' + reason + '），已保留正文')
    const earlyCard = await job.sending
    if (!this.current(job)) return
    const valid = () => this.current(job)
    await deliverApps({
      ...delivery, signal, preceding: receipts, cancelled: () => !valid(), earlyCard, jobPreview: job.card,
      previewAttempt: !!job.sending, onPreviewRevoked: () => job.grant?.revoke(),
      onPublished: () => job.grant?.commit(),
      proposal: program ? { seq, program, generation: job.generation } : undefined,
      text: program ? 'Apps · 可操作原型' : notices[reason],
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

  cancellationTargets() {
    return [...this.jobs.values()].filter(job => !job.signal.aborted).map(cancelTarget)
  }

  cancel(matches: (candidate: ReturnType<typeof cancelTarget>) => boolean) {
    let stopped = 0
    for (const job of this.jobs.values()) {
      if (job.signal.aborted || !matches(cancelTarget(job))) continue
      job.controller.abort()
      stopped++
    }
    return stopped
  }

  revoke(bot: string, message: string, chat?: string, recallType: RecalledLarkMessageEvent['recallType'] = 'message_owner') {
    for (const job of this.jobs.values()) {
      const { msg } = job.delivery
      if (!appsRecallMatches(msg, bot, chat)) continue
      if (job.ids.has(message)) job.controller.abort()
      else if (job.card?.messageId === message &&
        (chat !== msg.chatId || recallType !== 'message_owner' || !job.card.selfDelete())) job.controller.abort()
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
