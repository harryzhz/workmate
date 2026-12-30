import { randomUUID } from 'node:crypto'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { isQuestionReceipt, watchQuestionAdmission, withdrawQueuedAnswer } from './question-admission.js'
import { loadSessionEventsForRecovery } from './turn-recovery.js'
import {
  ASK_USER_DELIVERY_NOTICE,
  SILENT_REPLY_SENTINEL,
  buildAskUserPresentation,
  buildAskUserStatusCard,
  parseAskUserFormSubmission,
  resolveAskUserTimeoutMs,
  sanitizeAskUserTextForCard,
  validateRequiredAskUserAnswers,
  type CardActionEvent,
  type CardActionResult,
  type LarkAskUserAnswer,
  type LarkAskUserAnswerItem,
  type LarkAskUserQuestionItem,
  type LarkAskUserResolutionStatus,
} from '@workmate/channel-lark'
import {
  formatApprovalClock,
  type TopicInteraction,
  isOperatorAuthorizedForApproval,
  resolveFeishuApprovalOrigin,
} from './approval-policy.js'
import {
  createCodedQuestionError,
  isStrictApprovalQuestionBatch,
  normalizeAskUserQuestions,
  type FeishuAskUserServiceHost,
  type PendingQuestionDelivery,
  type PendingUserQuestionView,
  type ResolvedUserQuestionView,
} from './ask-user-model.js'

import {
  captureQuestionTarget, isQuestionCurrent, questionReplyId, resolveQuestionOrigin, selfAnsweredMember,
  type QuestionSubmission, type WaitingQuestion,
} from './ask-user-resume.js'
import {
  loadWaitingQuestions, MAX_WAITING_QUESTIONS, removeWaitingQuestion, saveWaitingQuestion,
} from './storage/waiting-questions.js'

export {
  normalizeAskUserQuestions,
  type FeishuAskUserServiceHost,
  type PendingUserQuestionView,
  type ResolvedUserQuestionView,
}

export { DEFAULT_ASK_USER_TIMEOUT_MS } from '@workmate/channel-lark'

const MAX_RECENT_QUESTIONS = 50
const ASK_SUBMIT_BUTTON_NAME_RE = /^ask_submit_([a-zA-Z0-9_]+)$/

function questionDeliveryNotice(record: WaitingQuestion): string | undefined {
  if (record.cardDeliveryError) return ASK_USER_DELIVERY_NOTICE.failed
  if (!record.cardMessageId?.trim()) return ASK_USER_DELIVERY_NOTICE.unconfirmed
  return undefined
}

const EXPIRED_SESSION = '原会话已失效，请在新对话中让数字伙伴重新提问。'
const RETRY_SUBMISSION = '暂未送达，请稍后在这张卡上重试。'

function duplicateToast(status: QuestionSubmission['status']): string {
  return status === 'skipped' ? '跳过请求已提交，请勿重复提交' : '回答已提交，请勿重复提交'
}

function receivedAnswer(status: QuestionSubmission['status']): CardActionResult {
  return status === 'skipped'
    ? { toast: '已跳过本次提问', toastType: 'info' }
    : { toast: '已收到你的回答', toastType: 'success' }
}

interface UserQuestionServiceLike {
  answer?: (agent: unknown, callId: string, answer: LarkAskUserAnswer) => boolean
}

type ForegroundResult = {
  readonly questionId: string
  readonly status: LarkAskUserResolutionStatus | 'pending'
  readonly answers: readonly LarkAskUserAnswerItem[]
  readonly message?: string
}

interface PendingQuestionRecord extends WaitingQuestion {
  view: PendingUserQuestionView
  agent?: WeakRef<object>
  cardMessageId?: string
  cardDeliveryError?: string
  unconfirmedAtTimeout?: boolean
  settled: boolean
  submission?: QuestionSubmission
  previous?: QuestionSubmission
  stopAdmission?: () => void
  dispatching?: boolean
  timer?: ReturnType<typeof setTimeout>
  cleanupAbort?: () => void
  resolveForeground?: (result: ForegroundResult) => void
  rejectForeground?: (err: Error) => void
}

/**
 * Interactive AskUser closed loop for Feishu-bound sessions.
 *
 * Bridges DSH `user-questions/request` waterfall events (native `ask_user_question` tool,
 * timed continued late replies, `plan-review` / `approval` intents, and Codex `requestUserInput`)
 * plus explicit CLI `workmate ask` calls to Feishu Schema 2.0 interactive option/form cards
 * with in-place status patching, authorization, and Owner Web UI fallback.
 */
export class FeishuAskUserService {
  private readonly pending = new Map<string, PendingQuestionRecord>()
  private readonly recent: ResolvedUserQuestionView[] = []
  private unsubWaterfall?: () => void
  private disposed = false

  constructor(private readonly host: FeishuAskUserServiceHost) {}

  start(): void {
    this.disposed = false
    const waiting = loadWaitingQuestions(this.host.store.db)
    const turns = new Map(waiting.some((q) => q.submission)
      ? this.host.store.listPendingTurns().map((turn) => [turn.id, turn] as const) : [])
    for (const saved of waiting) {
      if (saved.view.questions.some((q) => q.intent) || !isQuestionCurrent(this.host.store, saved)) {
        removeWaitingQuestion(this.host.store.db, saved.view.id)
        continue
      }
      const view = { ...saved.view, sessionUrl: this.host.sessionWebUrl(saved.view.sessionId) }
      const record: PendingQuestionRecord = { ...saved, view, settled: false }
      this.registerPending(record, {
        ...record.target,
        replyMode: record.origin.deliveryMode === 'thread' ? 'new-topic' : 'reply',
      })
      const turn = turns.get(questionReplyId(view.id))
      // Older snapshots wrote the provisional ID only on pending_turns.
      if (record.submission && !record.submission.delivery && turn?.sessionId === view.sessionId) {
        if (turn.userMessageId) {
          record.submission.delivery = { kind: 'followup', messageId: turn.userMessageId }
          this.persist(record)
        } else if (turn.targetTurn !== undefined) {
          this.rejectDelivery(record, record.submission)
          this.host.store.deletePendingTurn(turn.id)
        }
      }
    }
    const onFn = (this.host.ctx as unknown as {
      on?: (
        event: string,
        listener: (
          req: {
            readonly agent?: { readonly session?: { readonly id?: string } }
            readonly questions: readonly LarkAskUserQuestionItem[]
            readonly signal?: AbortSignal
            readonly wait?: { readonly callId: string; readonly timed?: boolean }
          },
          next: () => Promise<LarkAskUserAnswer>,
        ) => Promise<LarkAskUserAnswer>,
        prepend?: boolean,
      ) => () => void
    }).on

    if (typeof onFn === 'function') {
      // Prepend so Feishu-bound sessions enter the Feishu interactive card loop before
      // remote Web UI answerers, while non-Feishu sessions transparently delegate via `next()`.
      this.unsubWaterfall = onFn.call(
        this.host.ctx,
        'user-questions/request',
        async (req, next) => {
          if (this.disposed) {
            throw createCodedQuestionError('ask_user_question was aborted during shutdown', 'ASK_ABORTED')
          }
          const sessionId = String(req.agent?.session?.id ?? '').trim()
          if (!sessionId || !resolveFeishuApprovalOrigin(this.host, sessionId)) {
            return await next()
          }
          return await this.askFromWaterfall({
            sessionId,
            questions: req.questions,
            ...(req.agent ? { agent: req.agent } : {}),
            ...(req.signal ? { signal: req.signal } : {}),
            ...(req.wait ? { wait: req.wait } : {}),
          })
        },
        true,
      )
    }
  }

  dispose(options?: { preserveOrdinary?: boolean }): void {
    this.disposed = true
    try {
      this.unsubWaterfall?.()
    } catch {
      // Ignore unsubscribe errors during plugin teardown.
    }
    this.unsubWaterfall = undefined
    for (const [id, record] of this.pending) {
      if (options?.preserveOrdinary && record.view.questions.every((q) => !q.intent)) {
        this.expireWait(record)
      }
      if (record.view.mode === 'continued') {
        record.stopAdmission?.()
        this.pending.delete(id)
        continue
      }
      this.settlePending(id, {
        status: 'cancelled',
        answers: [],
        operatorLabel: '系统关闭',
        rejectError: createCodedQuestionError('ask_user_question was aborted during shutdown', 'ASK_ABORTED'),
      })
    }
  }

  listPending(): PendingUserQuestionView[] {
    return [...this.pending.values()].map((r) => ({
      ...r.view,
      ...(r.submission ? { queued: true } : {}),
      ...(r.cardMessageId ? { cardMessageId: r.cardMessageId } : {}),
      ...(r.cardDeliveryError ? { cardDeliveryError: r.cardDeliveryError } : {}),
    }))
  }

  listRecent(limit = 20): ResolvedUserQuestionView[] {
    return this.recent.slice(0, Math.max(1, Math.min(MAX_RECENT_QUESTIONS, limit)))
  }

  resolveFeishuOrigin(sessionId: string, ordinary = true) {
    return resolveQuestionOrigin(this.host, sessionId, ordinary)
  }

  private async askFromWaterfall(input: {
    readonly sessionId: string
    readonly questions: readonly LarkAskUserQuestionItem[]
    readonly agent?: unknown
    readonly signal?: AbortSignal
    readonly wait?: { readonly callId: string; readonly timed?: boolean }
  }): Promise<LarkAskUserAnswer> {
    const normalized = normalizeAskUserQuestions(input.questions)
    if (!normalized.ok) {
      throw createCodedQuestionError(normalized.error, 'BAD_QUESTIONS')
    }
    return await new Promise<LarkAskUserAnswer>((resolve, reject) => {
      void this.enqueueQuestion(
        {
          sessionId: input.sessionId,
          questions: normalized.questions,
          ...(input.agent ? { agent: input.agent } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
          ...(input.wait ? { wait: input.wait } : {}),
        },
        (res) => {
          resolve({ answers: res.answers })
        },
        reject,
      )
    })
  }

  async requestForSession(input: {
    readonly sessionId: string
    readonly questions: readonly LarkAskUserQuestionItem[]
    readonly timeoutMs?: number
    readonly signal?: AbortSignal
  }): Promise<Omit<ForegroundResult, 'questionId'> & { questionId?: string }> {
    if (this.disposed || input.signal?.aborted) {
      return { status: 'cancelled', answers: [] }
    }
    const normalized = normalizeAskUserQuestions(input.questions)
    if (!normalized.ok) {
      throw new Error(normalized.error)
    }
    return await new Promise((resolve) => {
      void this.enqueueQuestion(
        {
          sessionId: input.sessionId,
          questions: normalized.questions,
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
        },
        (res) => resolve(res),
        undefined,
      )
    })
  }

  private enqueueQuestion(
    input: {
      readonly sessionId: string
      readonly questions: readonly LarkAskUserQuestionItem[]
      readonly agent?: unknown
      readonly wait?: { readonly callId: string; readonly timed?: boolean }
      readonly timeoutMs?: number
      readonly signal?: AbortSignal
    },
    resolveForeground: NonNullable<PendingQuestionRecord['resolveForeground']>,
    rejectForeground: PendingQuestionRecord['rejectForeground'],
  ): void {
    const cleanSid = input.sessionId.trim()
    const resolved = this.resolveFeishuOrigin(cleanSid, input.questions.every((q) => !q.intent))
    if (!resolved) {
      const err = createCodedQuestionError('当前会话未绑定飞书群聊或私聊', 'NO_PROVIDER')
      if (rejectForeground) rejectForeground(err)
      else resolveForeground({ questionId: '', status: 'cancelled', answers: [] })
      return
    }
    if (input.signal?.aborted) {
      const err = createCodedQuestionError('ask_user_question was aborted before sending', 'ASK_ABORTED')
      if (rejectForeground) rejectForeground(err)
      else resolveForeground({ questionId: '', status: 'cancelled', answers: [] })
      return
    }

    if (this.pending.size >= MAX_WAITING_QUESTIONS) {
      throw createCodedQuestionError('待答卡片已达上限，请先处理已有提问', 'ASK_CAPACITY')
    }
    const nowMs = Date.now()
    const timeoutMs = resolveAskUserTimeoutMs(input.questions, input.timeoutMs ?? this.host.defaultTimeoutMs)
    const questionId = `ask_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const sessionUrl = this.host.sessionWebUrl(cleanSid)

    const view: PendingUserQuestionView = {
      id: questionId,
      sessionId: cleanSid,
      botId: resolved.bot.id,
      botName: resolved.bot.name,
      chatId: resolved.origin.chatId ?? '',
      ...(resolved.origin.chatName ? { chatName: resolved.origin.chatName } : {}),
      chatType: resolved.origin.chatType,
      questions: input.questions,
      mode: 'blocking',
      ...(resolved.requesterOpenId ? { requesterOpenId: resolved.requesterOpenId } : {}),
      ...(resolved.requesterName ? { requesterName: resolved.requesterName } : {}),
      ...(sessionUrl ? { sessionUrl } : {}),
      createdAtMs: nowMs,
      expiresAtMs: nowMs + timeoutMs,
    }

    const record: PendingQuestionRecord = {
      view,
      origin: resolved.origin,
      target: captureQuestionTarget(this.host, view, resolved.origin),
      ...(input.wait?.timed && input.wait.callId ? {
        waitCallId: input.wait.callId,
        ...(input.agent && typeof input.agent === 'object' ? { agent: new WeakRef(input.agent) } : {}),
      } : {}),
      settled: false,
      resolveForeground,
      ...(rejectForeground ? { rejectForeground } : {}),
    }
    this.registerPending(record)
    this.host.onHumanWaitChanged?.({
      sessionId: cleanSid,
      interactionId: questionId,
      waiting: true,
      kind: 'ask_user',
    })
    record.timer = setTimeout(() => this.expireWait(record), timeoutMs)
    record.timer.unref?.()

    if (input.signal) {
      const onAbort = () => {
        if ((input.signal?.reason as { code?: string })?.code === 'ASK_TIMED_OUT') {
          this.expireWait(record)
          return
        }
        this.settlePending(questionId, {
          status: 'cancelled',
          answers: [],
          operatorLabel: '轮次中断',
          rejectError: createCodedQuestionError('ask_user_question was aborted before the user answered', 'ASK_ABORTED'),
        })
      }
      input.signal.addEventListener('abort', onAbort, { once: true })
      record.cleanupAbort = () => input.signal?.removeEventListener('abort', onAbort)
    }

    void this.deliverQuestion(record, timeoutMs)
  }

  // A restored card needs the same topic association, but must not be sent again.
  private registerPending(record: PendingQuestionRecord, restoredTarget?: TopicInteraction['restoredTarget']): void {
    const { view, origin } = record
    const queueUpdate = this.pending.get(view.id) === record
    this.pending.set(view.id, record)
    if (!view.chatId || record.target.skipTopicTracking) return
    this.host.onInteractionPending?.({
      interactionId: view.id,
      queued: !!record.submission,
      ...(queueUpdate ? { queueUpdate: true } : {}),
      ...(restoredTarget ? { restoredTarget } : {}),
      sessionId: view.sessionId,
      botId: view.botId,
      chatId: view.chatId,
      chatType: view.chatType,
      ...(origin.replyToMessageId ? { replyToMessageId: origin.replyToMessageId } : {}),
      kind: 'ask_user',
    })
  }

  private async deliverQuestion(record: PendingQuestionRecord, timeoutMs: number): Promise<void> {
    const { view, origin } = record
    const { id: questionId, sessionId, questions, sessionUrl, botId, chatId } = view
    try {
      const { card, attachment } = buildAskUserPresentation({
        questionId, questions, requesterName: view.requesterName,
        timeoutMinutes: Math.max(1, Math.round(timeoutMs / 60_000)), sessionUrl,
      })
      if (attachment) {
        if (!this.host.sendQuestionFile) throw new Error('暂不能发送全文附件，请在控制台查看')
        await this.host.sendQuestionFile(origin, `${questionId}.txt`, attachment)
        if (record.settled || this.disposed) return
      }
      const sent = await this.host.sendOriginCard(origin, card)
      if (this.disposed) return
      if (!sent.messageId?.trim()) throw new Error('飞书没有返回卡片标识，请在控制台回复')
      record.cardMessageId = sent.messageId
      if (record.settled) {
        const done = this.recent.find((r) => r.id === questionId)
        if (done) await this.patchStatusCard(record, done.status, done.answers, done.decidedBy, done.resolvedAtMs)
        return
      }
      if (record.view.mode === 'continued') this.persist(record)
      const preview = sanitizeAskUserTextForCard(questions[0]?.header || questions[0]?.question || '交互提问', 80)
      this.recordAudit(botId, chatId, sessionId, `交互提问待回复 [${questions.length}题]：${preview}`)
    } catch (err) {
      if (this.disposed) return
      const msg = sanitizeAskUserTextForCard(err instanceof Error ? err.message : String(err), 200)
      record.cardDeliveryError = msg
      this.recordAudit(botId, chatId, sessionId, `发送交互提问卡片失败：${msg}`, true)
    }
  }

  private persist(record: PendingQuestionRecord): void {
    saveWaitingQuestion(this.host.store.db, record, record.submission)
  }

  private releaseWait(record: PendingQuestionRecord, result: ForegroundResult, error?: Error): void {
    if (!record.resolveForeground) return
    const { resolveForeground, rejectForeground } = record
    record.resolveForeground = record.rejectForeground = undefined
    clearTimeout(record.timer)
    record.timer = undefined
    record.cleanupAbort?.()
    record.cleanupAbort = undefined
    this.host.onHumanWaitChanged?.({
      sessionId: record.view.sessionId, interactionId: record.view.id, waiting: false, kind: 'ask_user',
    })
    if (error && rejectForeground) rejectForeground(error)
    else resolveForeground(result)
  }

  private expireWait(record: PendingQuestionRecord): void {
    if (record.settled || !record.resolveForeground) return
    const { id, questions } = record.view
    const first = questions[0]!
    if (questions.some((q) => q.intent)) {
      const reject = first.intent?.kind === 'approval' ? first.intent.reject : undefined
      this.settlePending(id, {
        status: 'timed_out', answers: reject ? [{ id: first.id, selected: [reject] }] : [],
        operatorLabel: '超时未授权',
        ...(!reject ? { rejectError: createCodedQuestionError('方案确认超时，未授权', 'ASK_ABORTED') } : {}),
      })
      return
    }
    record.view = { ...record.view, mode: 'continued' }
    try {
      this.persist(record)
    } catch (err) {
      this.recordAudit(record.view.botId, record.view.chatId, record.view.sessionId,
        `保存待答提问失败：${String(err)}`, true)
      record.view = { ...record.view, mode: 'blocking' }
      this.settlePending(id, { status: 'cancelled', answers: [],
        rejectError: createCodedQuestionError('保存待答提问失败', 'ASK_ABORTED') })
      return
    }
    const notice = questionDeliveryNotice(record)
    record.unconfirmedAtTimeout = notice === ASK_USER_DELIVERY_NOTICE.unconfirmed
    const message = (notice ??
      `提问卡片已送达，原卡仍可作答。不再另发等待提醒或复述选项。仅当本轮只有这条输入、无中途补充且无新信息时，只输出 ${SILENT_REPLY_SENTINEL}。`
    ) + '停止依赖答案的操作并结束本轮，不猜答案、不重问、不轮询。收到回复后按实际回答续办，跳过不代表授权。'
    this.releaseWait(record, { questionId: id, status: 'pending', answers: [], message },
      createCodedQuestionError(message, record.waitCallId ? 'ASK_TIMED_OUT' : 'ASK_PENDING'))
  }

  pendingQuestionForTurn(sessionId: string, activeTurnId: string): PendingQuestionDelivery | undefined {
    const turn = this.host.getExecutingTurnContext(sessionId)
    // The last active turn owns the message captured when the question was issued.
    if (!turn?.executionId || turn.cancelSignal?.aborted || turn.activeTurnIds?.at(-1) !== activeTurnId) return
    const { executionId } = turn
    let result: PendingQuestionDelivery | undefined
    for (const record of this.pending.values()) {
      if (record.view.sessionId !== sessionId || record.view.mode !== 'continued' ||
          record.target.executionId !== executionId || record.target.messageId !== turn.messageId) continue
      const notice = questionDeliveryNotice(record)
      // One console entry covers the whole turn. A confirmed failure takes precedence over uncertainty.
      if (notice === ASK_USER_DELIVERY_NOTICE.failed) return { executionId, delivered: false, notice }
      if (notice) result = { executionId, delivered: false, notice }
      else if (!result || (result.delivered && record.unconfirmedAtTimeout)) {
        result = {
          executionId, delivered: true, unconfirmedAtTimeout: !!record.unconfirmedAtTimeout,
          canSkipEmptyReply: !turn.steered && turn.activeTurnIds.length === 1,
        }
      }
    }
    return result
  }

  hasPending(sessionId: string): boolean {
    for (const r of this.pending.values()) if (r.view.sessionId === sessionId) return true
    return false
  }

  cancelInvalid(botId: string, chatId?: string): void {
    for (const r of this.pending.values()) {
      if (r.view.botId !== botId || (chatId && r.view.chatId !== chatId)) continue
      if (!isQuestionCurrent(this.host.store, r)) this.cancel(r)
    }
  }

  private cancel(record: PendingQuestionRecord): void {
    const delivery = record.submission?.delivery ?? record.previous?.delivery
    const { id, sessionId } = record.view
    this.settlePending(id, {
      status: 'cancelled', answers: [],
      rejectError: createCodedQuestionError('任务已取消', 'ASK_ABORTED'),
    })
    if (!delivery) return
    const agent = this.host.ctx.agents?.get?.(brandString<SessionId>(sessionId))
    if (agent?.session.id === sessionId) withdrawQueuedAnswer(agent, delivery)
  }

  cancelMatching(scope: { botId?: string; chatId?: string; sessionId?: string; messageId?: string; routeKey?: string }): number {
    let count = 0
    for (const r of this.pending.values()) {
      if (scope.botId && r.view.botId !== scope.botId) continue
      if (scope.chatId && r.view.chatId !== scope.chatId) continue
      if (scope.sessionId && r.view.sessionId !== scope.sessionId) continue
      if (scope.routeKey && r.target.routeKey !== scope.routeKey) continue
      if (scope.messageId && ![r.target.messageId, r.cardMessageId, r.origin.replyToMessageId].includes(scope.messageId)) continue
      this.cancel(r)
      count++
    }
    return count
  }

  private authorized(view: PendingUserQuestionView, operatorOpenId?: string): boolean {
    const bot = this.host.store.getBot(view.botId)
    return Boolean(bot && isOperatorAuthorizedForApproval({
      bot, operatorOpenId, chatType: view.chatType, requesterOpenId: view.requesterOpenId,
    }))
  }

  async handleCardAction(action: CardActionEvent): Promise<CardActionResult | undefined> {
    const val = action.actionValue
    let questionId = ''
    let mode = ''
    if (val.kind === 'dsh_ask_user') {
      questionId = typeof val.questionId === 'string' ? val.questionId.trim() : ''
      mode = typeof val.mode === 'string' ? val.mode.trim() : ''
    } else if (
      val.kind === undefined &&
      typeof action.name === 'string' &&
      (action.formValue !== undefined || action.inputValue !== undefined)
    ) {
      const match = ASK_SUBMIT_BUTTON_NAME_RE.exec(action.name.trim())
      if (!match?.[1]) return undefined
      questionId = match[1]
      mode = 'form'
    } else {
      return undefined
    }
    if (!questionId || !mode) {
      return { toast: '无效的提问卡片回调参数', toastType: 'warning' }
    }

    const record = this.pending.get(questionId)
    const done = !record ? this.recent.find((r) => r.id === questionId) : undefined
    const view = record?.view ?? done
    if (!view) return { toast: '该提问已过期或已处理', toastType: 'info' }
    const bot = this.host.store.getBot(view.botId)
    const cardId = record?.cardMessageId ?? done?.cardMessageId
    if (!bot || action.botId !== bot.id || action.larkAppId !== bot.larkAppId ||
        !cardId || action.messageId !== cardId || (action.chatId && action.chatId !== view.chatId) ||
        !this.authorized(view, action.operatorOpenId)) {
      return { toast: '请由发起人或当前管理员在原提问卡片上回复', toastType: 'warning' }
    }
    if (!record || record.settled) {
      if (done) {
        const label =
          done.status === 'answered'
            ? '已回答'
            : done.status === 'skipped'
              ? '已跳过'
              : done.status === 'timed_out'
                ? '已超时'
                : '已取消'
        return {
          toast: done.questions.every(q => !q.intent) && (done.status === 'answered' || done.status === 'skipped')
            ? duplicateToast(done.status) : `该提问已结束（${label}）`,
          toastType: 'info',
          card: buildAskUserStatusCard({
            questions: done.questions,
            answers: done.answers,
            status: done.status,
            ...(done.decidedBy ? { operatorLabel: done.decidedBy } : {}),
            resolvedAtText: formatApprovalClock(done.resolvedAtMs),
            ...(done.sessionUrl ? { sessionUrl: done.sessionUrl } : {}),
          }),
        }
      }
      return { toast: '该提问已过期或已处理', toastType: 'info' }
    }

    if (record.submission) return { toast: duplicateToast(record.submission.status), toastType: 'info' }
    const operatorLabel = sanitizeAskUserTextForCard(
      await this.resolveOperatorLabel(record, action.operatorOpenId), 60,
    )
    const source = { syncCard: true, operatorOpenId: action.operatorOpenId, operatorUnionId: action.operatorUnionId }

    if (mode === 'skip') {
      if (isStrictApprovalQuestionBatch(record.view.questions)) {
        return { toast: '该确认必须明确选择允许或拒绝，不支持跳过', toastType: 'warning' }
      }
      const emptyAnswers = record.view.questions.map((q) => ({ id: q.id, selected: [] as string[] }))
      return this.commitHumanAnswer(record, emptyAnswers, 'skipped', operatorLabel, source)
    }

    if (mode === 'quick_option') {
      const itemId = typeof val.itemId === 'string' ? val.itemId : record.view.questions[0]?.id
      const optIdx = Number(val.optionIndex)
      const q = record.view.questions.find((item) => item.id === itemId)
      if (record.view.questions.length !== 1 || q?.multiSelect || typeof val.optionIndex !== 'number') {
        return { toast: '请使用原卡上的选项或表单', toastType: 'warning' }
      }
      const opt = q && Number.isInteger(optIdx) ? q.options?.[optIdx] : undefined
      if (!q || !opt) {
        return { toast: '选项不存在，请刷新后重试', toastType: 'warning' }
      }
      const answers = record.view.questions.map((item) =>
        item.id === q.id ? { id: item.id, selected: [opt.label] } : { id: item.id, selected: [] },
      )
      return this.commitHumanAnswer(record, answers, 'answered', operatorLabel, source)
    }

    if (mode === 'form') {
      const formValue: Record<string, unknown> = {
        ...(action.formValue ?? {}),
        ...(action.inputValue !== undefined && !action.formValue?.custom_0
          ? { custom_0: action.inputValue }
          : {}),
      }
      const parsed = parseAskUserFormSubmission(record.view.questions, formValue)
      if (!parsed.ok) {
        return { toast: parsed.error, toastType: 'warning' }
      }
      return this.commitHumanAnswer(record, parsed.answer.answers, 'answered', operatorLabel, source)
    }

    return { toast: '不支持的提问交互模式', toastType: 'warning' }
  }

  answerFromOwnerWeb(
    questionId: string,
    payload: {
      readonly skip?: boolean
      readonly answers?: readonly LarkAskUserAnswerItem[]
    },
    operatorLabel = '控制台 Owner',
  ): {
    readonly ok: boolean
    readonly error?: string
    readonly item?: ResolvedUserQuestionView
  } {
    const cleanId = questionId.trim()
    const record = this.pending.get(cleanId)
    if (!record || record.settled) {
      return { ok: false, error: '提问请求不存在或已结束' }
    }

    if (payload.skip) {
      if (isStrictApprovalQuestionBatch(record.view.questions)) {
        return { ok: false, error: '该确认必须明确选择允许或拒绝，不支持跳过' }
      }
      const emptyAnswers = record.view.questions.map((q) => ({ id: q.id, selected: [] as string[] }))
      const result = this.commitHumanAnswer(record, emptyAnswers, 'skipped', operatorLabel)
      if (result.toastType === 'warning') {
        return { ok: false, error: result.toast }
      }
      const resolved = this.recent.find((r) => r.id === cleanId)
      return { ok: true, ...(resolved ? { item: resolved } : {}) }
    }

    const byId = new Map((payload.answers ?? []).map((a) => [a.id, a]))
    const normalized: LarkAskUserAnswerItem[] = []
    let hasAnyAnswer = false
    for (const q of record.view.questions) {
      const raw = byId.get(q.id)
      const selected = Array.isArray(raw?.selected)
        ? raw.selected.map((s) => String(s).trim()).filter(Boolean)
        : []
      const custom = typeof raw?.custom === 'string' ? raw.custom.trim() : ''
      const checkLabels = record.view.mode === 'continued' || Boolean(q.intent)
      const invalid = checkLabels && selected.some((value) => !q.options?.some((opt) => opt.label === value))
      if (custom.length > 1000 || (!q.multiSelect && selected.length > 1) || invalid) {
        return { ok: false, error: '选项无效或补充内容过长，请按原题重新提交' }
      }
      if (selected.length > 0 || custom.length > 0) hasAnyAnswer = true
      normalized.push({
        id: q.id,
        selected,
        ...(custom ? { custom } : {}),
      })
    }
    const requiredError = validateRequiredAskUserAnswers(record.view.questions, normalized)
    if (requiredError) {
      return { ok: false, error: requiredError }
    }
    if (!hasAnyAnswer) {
      return { ok: false, error: '请至少选择一个选项或填写自定义回答' }
    }
    const result = this.commitHumanAnswer(record, normalized, 'answered', operatorLabel)
    if (result.toastType === 'warning') {
      return { ok: false, error: result.toast }
    }
    const resolved = this.recent.find((r) => r.id === cleanId)
    return { ok: true, ...(resolved ? { item: resolved } : {}) }
  }

  private buildStatusCardForRecord(
    record: PendingQuestionRecord,
    status: LarkAskUserResolutionStatus,
    answers: readonly LarkAskUserAnswerItem[],
    operatorLabel: string | undefined,
    resolvedAtMs: number,
  ): Record<string, unknown> {
    return buildAskUserStatusCard({
      questions: record.view.questions,
      answers,
      status,
      ...(operatorLabel ? { operatorLabel } : {}),
      resolvedAtText: formatApprovalClock(resolvedAtMs),
      ...(record.view.sessionUrl ? { sessionUrl: record.view.sessionUrl } : {}),
    })
  }

  private commitHumanAnswer(
    record: PendingQuestionRecord,
    answers: readonly LarkAskUserAnswerItem[],
    status: 'answered' | 'skipped',
    operatorLabel: string,
    options?: { readonly syncCard?: boolean } & Pick<QuestionSubmission, 'operatorOpenId' | 'operatorUnionId'>,
  ): CardActionResult {
    const syncCard = options?.syncCard === true
    if (record.view.mode === 'blocking' && Date.now() >= record.view.expiresAtMs) this.expireWait(record)
    const { view } = record
    if (record.settled || record.submission || this.pending.get(view.id) !== record) {
      const status = record.settled ? this.recent.find(r => r.id === view.id)?.status : record.submission?.status
      const duplicate = view.questions.every(q => !q.intent) && (status === 'answered' || status === 'skipped')
      return { toast: duplicate ? duplicateToast(status) : '该提问已结束', toastType: 'warning' }
    }
    if (syncCard && !this.authorized(view, options?.operatorOpenId)) {
      return { toast: '当前无权作答', toastType: 'warning' }
    }
    if (!isQuestionCurrent(this.host.store, record)) {
      this.cancel(record)
      const toast = view.questions.some(q => q.intent) ? '原会话已失效，请在当前会话重新发起提问' : EXPIRED_SESSION
      return { toast, toastType: 'warning' }
    }
    if (isStrictApprovalQuestionBatch(view.questions)) {
      const [answer] = answers
      if (!answer || answer.custom || answer.selected.length !== 1 ||
          !view.questions[0]?.options?.some((o) => o.label === answer.selected[0])) {
        return { toast: '请明确选择允许或拒绝', toastType: 'warning' }
      }
    }
    if (view.mode === 'continued') {
      const submission = {
        status, answers, operatorLabel,
        operatorOpenId: options?.operatorOpenId, operatorUnionId: options?.operatorUnionId,
      }
      return this.submitLate(record, submission)
    }
    return this.finishAnswer(record, { answers, status, operatorLabel }, syncCard)
  }

  private finishAnswer(record: PendingQuestionRecord, submission: QuestionSubmission, syncCard: boolean): CardActionResult {
    const { answers, status, operatorLabel } = submission
    const settled = this.settlePending(record.view.id, {
      status,
      answers,
      operatorLabel,
      skipAsyncPatch: syncCard,
    })
    const card =
      syncCard && settled
        ? this.buildStatusCardForRecord(record, status, answers, operatorLabel, settled.resolvedAtMs)
        : undefined
    const feedback = status === 'answered' && record.view.questions.some(q => q.intent)
      ? { toast: '已提交回答，数字伙伴将继续处理', toastType: 'success' as const }
      : receivedAnswer(status)
    return card ? { ...feedback, card } : feedback
  }

  private rejectDelivery(record: PendingQuestionRecord, submission: QuestionSubmission): void {
    const { id, botId, chatId, sessionId } = record.view
    if (this.disposed || this.pending.get(id) !== record || record.submission !== submission) return
    record.stopAdmission?.()
    record.stopAdmission = undefined
    if (submission.delivery) record.previous = submission
    if (record.previous) this.observePrevious(record, record.previous)
    record.submission = undefined
    record.dispatching = false
    if (!isQuestionCurrent(this.host.store, record)) {
      this.cancel(record)
      return
    }
    record.view = { ...record.view, resumeError: '原会话暂未受理，请重新提交' }
    this.persist(record)
    this.registerPending(record)
    this.recordAudit(botId, chatId, sessionId, '晚答续办未受理，保留原卡可重试', true)
  }

  // A delayed receiver can outlive its observer timeout or resume from the durable host inbox.
  // This receipt-only listener never blocks retry and is detached on replacement, cancellation or shutdown.
  private observePrevious(record: PendingQuestionRecord, previous: QuestionSubmission): void {
    const delivery = previous.delivery
    if (!delivery) return
    record.stopAdmission?.()
    record.stopAdmission = this.host.ctx.on('session/event', (session, event) => {
      if (session.id !== record.view.sessionId || record.previous !== previous || !isQuestionReceipt(delivery, event)) return
      if (!this.disposed && this.pending.get(record.view.id) === record) this.finishAnswer(record, previous, false)
    }, { global: true })
  }

  private acceptDelivery(record: PendingQuestionRecord, submission: QuestionSubmission, previous = false): void {
    if (this.disposed || this.pending.get(record.view.id) !== record || record.submission !== submission) return
    this.finishAnswer(record, previous && record.previous ? record.previous : submission, false)
  }

  /** A restart may fall on either side of user/message. A provisional turn ID alone proves neither. */
  async reconcileDispatched(): Promise<void> {
    for (const record of this.pending.values()) {
      if (record.dispatching) continue
      const { view } = record
      const attempt = record.submission?.delivery ? record.submission : record.previous
      const delivery = attempt?.delivery
      if (!attempt || !delivery) continue
      if (attempt === record.previous) {
        this.observePrevious(record, attempt)
      } else {
        record.dispatching = true
        record.stopAdmission = watchQuestionAdmission(
          this.host.ctx, view.sessionId, delivery,
          () => this.acceptDelivery(record, attempt), () => this.rejectDelivery(record, attempt),
        )
      }
      const match = (event: SessionEvent) => isQuestionReceipt(delivery, event)
      const events = await loadSessionEventsForRecovery(this.host.ctx, view.sessionId, match)
      if (this.disposed || this.pending.get(view.id) !== record) continue
      if (attempt !== record.submission && attempt !== record.previous) continue
      if (events?.some(match)) {
        this.finishAnswer(record, attempt, false)
        continue
      }
      if (attempt === record.previous) continue
      const live = this.host.ctx.agents?.get?.(brandString<SessionId>(view.sessionId))
      if (live?.status === 'running') continue
      // No live consumer. Let the user retry, but check the restored inbox before replacing this attempt.
      this.host.store.deletePendingTurn(questionReplyId(view.id))
      this.rejectDelivery(record, attempt)
    }
  }

  resumeQueued(botId?: string): void {
    for (const record of this.pending.values()) {
      if (botId && record.view.botId !== botId) continue
      if (!record.dispatching && record.submission && !record.submission.delivery) {
        this.submitLate(record, record.submission)
      }
    }
  }

  private tryNative(record: PendingQuestionRecord, submission: QuestionSubmission): boolean {
    const { view, waitCallId, target } = record
    const agent = record.agent?.deref() as { status?: string; session?: { id: string } } | undefined
    const current = this.host.getExecutingTurnContext(view.sessionId)
    if (!agent || agent.session?.id !== view.sessionId || !waitCallId || !target.executionId || current?.executionId !== target.executionId ||
        agent.status !== 'running' || record.previous) return false
    const service = this.host.ctx.get('userQuestions' as never) as UserQuestionServiceLike | undefined
    if (!service?.answer) return false

    submission.delivery = { kind: 'native', callId: waitCallId, answers: submission.answers }
    this.persist(record)
    record.stopAdmission = watchQuestionAdmission(
      this.host.ctx, view.sessionId, submission.delivery,
      () => this.acceptDelivery(record, submission), () => this.rejectDelivery(record, submission),
    )
    try {
      if (service.answer(agent, waitCallId, { answers: submission.answers })) return true
    } catch (err) {
      if ((err as { code?: string })?.code !== 'CALLER_NOT_LIVE') throw err
    }
    record.stopAdmission?.()
    record.stopAdmission = undefined
    submission.delivery = undefined
    return false
  }

  private submitLate(record: PendingQuestionRecord, submission: QuestionSubmission): CardActionResult {
    const { view, waitCallId, target } = record
    const { sessionId, id, botId, chatId } = view
    record.view = { ...view, resumeError: undefined }
    record.submission = submission
    record.dispatching = true
    this.registerPending(record)
    const canSubmit = () => !this.disposed && this.pending.get(id) === record &&
      record.submission === submission && isQuestionCurrent(this.host.store, record) &&
      (!submission.operatorOpenId || this.authorized(view, submission.operatorOpenId))
    // Both dispatchers may synchronously acknowledge or reject before returning.
    const feedback = (): CardActionResult => {
      if (record.settled) {
        const status = this.recent.find(r => r.id === id)?.status
        if (status === 'answered' || status === 'skipped') return receivedAnswer(status)
        return { toast: EXPIRED_SESSION, toastType: 'warning' }
      }
      if (record.submission !== submission) return { toast: RETRY_SUBMISSION, toastType: 'warning' }
      return { toast: submission.status === 'skipped' ? '已提交跳过请求，无需重复操作' : '已提交，无需重复操作', toastType: 'info' }
    }
    try {
      if (canSubmit() && this.tryNative(record, submission)) {
        return feedback()
      }
      const answeringMember = canSubmit() ? selfAnsweredMember(this.host.store, record, submission) : undefined
      this.persist(record)
      if (this.host.resumeQuestion?.({
        view, origin: record.origin, target, waitCallId, cardMessageId: record.cardMessageId, answeringMember, ...submission,
        previous: record.previous, canSubmit,
        onDispatched: (messageId) => {
          if (!canSubmit()) throw new Error('原提问已失效')
          submission.delivery = { kind: 'followup', messageId }
          record.stopAdmission?.()
          record.stopAdmission = undefined
          record.previous = undefined
          this.persist(record)
        },
        onRejected: () => this.rejectDelivery(record, submission),
        onAccepted: (previous) => this.acceptDelivery(record, submission, previous),
      })) return feedback()
    } catch (err) {
      this.recordAudit(botId, chatId, sessionId, `晚答续办失败：${sanitizeAskUserTextForCard(String(err), 120)}`, true)
    }
    this.rejectDelivery(record, submission)
    return feedback()
  }

  private settlePending(
    questionId: string,
    settlement: {
      readonly status: LarkAskUserResolutionStatus
      readonly answers: readonly LarkAskUserAnswerItem[]
      readonly operatorLabel?: string
      readonly rejectError?: Error
      readonly skipAsyncPatch?: boolean
    },
  ): { readonly resolvedAtMs: number } | undefined {
    const record = this.pending.get(questionId)
    if (!record || record.settled) return undefined
    record.settled = true
    record.stopAdmission?.()
    this.pending.delete(questionId)
    if (record.view.mode === 'continued') removeWaitingQuestion(this.host.store.db, questionId)
    this.releaseWait(record, { questionId, status: settlement.status, answers: settlement.answers }, settlement.rejectError)

    const resolvedAtMs = Date.now()
    const resolvedView: ResolvedUserQuestionView = {
      ...record.view,
      ...(record.cardMessageId ? { cardMessageId: record.cardMessageId } : {}),
      ...(record.cardDeliveryError ? { cardDeliveryError: record.cardDeliveryError } : {}),
      status: settlement.status,
      answers: settlement.answers,
      resolvedAtMs,
      ...(settlement.operatorLabel ? { decidedBy: settlement.operatorLabel } : {}),
    }
    this.recent.unshift(resolvedView)
    if (this.recent.length > MAX_RECENT_QUESTIONS) {
      this.recent.length = MAX_RECENT_QUESTIONS
    }

    if (record.cardMessageId && !settlement.skipAsyncPatch) {
      void this.patchStatusCard(
        record,
        settlement.status,
        settlement.answers,
        settlement.operatorLabel,
        resolvedAtMs,
      )
    }

    this.recordAudit(
      record.view.botId,
      record.view.chatId,
      record.view.sessionId,
      `交互提问结果 -> ${settlement.status}${settlement.operatorLabel ? ` (${settlement.operatorLabel})` : ''}`,
    )

    if (!this.disposed && record.view.chatId) {
      this.host.onInteractionSettled?.({
        interactionId: questionId,
        interrupted: settlement.status === 'timed_out' || settlement.status === 'cancelled',
        sessionId: record.view.sessionId,
        botId: record.view.botId,
        chatId: record.view.chatId,
        chatType: record.view.chatType,
        ...(record.origin.replyToMessageId
          ? { replyToMessageId: record.origin.replyToMessageId }
          : {}),
        kind: 'ask_user',
      })
    }

    return { resolvedAtMs }
  }

  private async resolveOperatorLabel(
    record: PendingQuestionRecord,
    operatorOpenId: string | undefined,
  ): Promise<string> {
    const op = operatorOpenId?.trim() || ''
    if (!op) return '授权成员'
    if (record.view.chatId && this.host.resolveMemberName) {
      try {
        const resolvedName = await this.host.resolveMemberName(
          record.view.botId,
          record.view.chatId,
          op,
        )
        if (resolvedName) return resolvedName
      } catch {
        // Fallback to cached requesterName when directory lookup fails.
      }
    }
    if (record.view.requesterOpenId === op && record.view.requesterName) {
      return record.view.requesterName
    }
    return '授权成员'
  }

  private async patchStatusCard(
    record: PendingQuestionRecord,
    status: LarkAskUserResolutionStatus,
    answers: readonly LarkAskUserAnswerItem[],
    operatorLabel: string | undefined,
    resolvedAtMs: number,
  ): Promise<void> {
    if (!record.cardMessageId) return
    const card = this.buildStatusCardForRecord(record, status, answers, operatorLabel, resolvedAtMs)
    try {
      await this.host.patchOriginCard(record.view.botId, record.cardMessageId, card)
    } catch {
      // Ignore message patch race (e.g. card deleted or bot stopped).
    }
  }

  private recordAudit(
    botId: string,
    chatId: string | undefined,
    sessionId: string,
    summary: string,
    isError = false,
  ): void {
    try {
      this.host.store.recordEvent({
        botId,
        ...(chatId ? { chatId } : {}),
        sessionId,
        kind: isError ? 'error' : 'lifecycle',
        summary,
      })
    } catch {
      // Ignore non-critical audit persistence errors.
    }
  }
}
