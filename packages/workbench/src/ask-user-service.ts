import { randomUUID } from 'node:crypto'
import {
  buildAskUserCard,
  buildAskUserStatusCard,
  parseAskUserFormSubmission,
  sanitizeAskUserTextForCard,
  validateRequiredAskUserAnswers,
  type CardActionEvent,
  type CardActionResult,
  type LarkAskUserAnswer,
  type LarkAskUserAnswerItem,
  type LarkAskUserQuestionItem,
  type LarkAskUserResolutionStatus,
  type LarkBotConfig,
  type LarkReminderOrigin,
} from '@workmate/channel-lark'
import {
  formatApprovalClock,
  isOperatorAuthorizedForApproval,
  resolveFeishuApprovalOrigin,
} from './approval-policy.js'
import {
  createCodedQuestionError,
  isStrictApprovalQuestionBatch,
  normalizeAskUserQuestions,
  type FeishuAskUserServiceHost,
  type PendingUserQuestionView,
  type ResolvedUserQuestionView,
} from './ask-user-model.js'

export {
  normalizeAskUserQuestions,
  type FeishuAskUserServiceHost,
  type PendingUserQuestionView,
  type ResolvedUserQuestionView,
}

export const DEFAULT_ASK_USER_TIMEOUT_MS = 10 * 60_000
const DEFAULT_CONTINUED_TTL_MS = 30 * 60_000
const MAX_RECENT_QUESTIONS = 50
const ASK_SUBMIT_BUTTON_NAME_RE = /^ask_submit_([a-zA-Z0-9_]+)$/

interface UserQuestionServiceLike {
  answer?: (agent: unknown, callId: string, answer: LarkAskUserAnswer) => boolean
}

interface PendingQuestionRecord {
  view: PendingUserQuestionView
  readonly origin: LarkReminderOrigin
  readonly bot: LarkBotConfig
  readonly agent?: unknown
  readonly waitCallId?: string
  readonly timedWait?: boolean
  cardMessageId?: string
  cardDeliveryError?: string
  mode: 'blocking' | 'continued'
  settled: boolean
  foregroundSettled: boolean
  timer?: ReturnType<typeof setTimeout>
  cleanupAbort?: () => void
  readonly resolveForeground: (result: {
    readonly questionId: string
    readonly status: LarkAskUserResolutionStatus
    readonly answers: readonly LarkAskUserAnswerItem[]
  }) => void
  readonly rejectForeground?: (err: Error) => void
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

  dispose(): void {
    this.disposed = true
    try {
      this.unsubWaterfall?.()
    } catch {
      // Ignore unsubscribe errors during plugin teardown.
    }
    this.unsubWaterfall = undefined
    for (const id of [...this.pending.keys()]) {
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
      mode: r.mode,
      ...(r.cardMessageId ? { cardMessageId: r.cardMessageId } : {}),
      ...(r.cardDeliveryError ? { cardDeliveryError: r.cardDeliveryError } : {}),
    }))
  }

  listRecent(limit = 20): ResolvedUserQuestionView[] {
    return this.recent.slice(0, Math.max(1, Math.min(MAX_RECENT_QUESTIONS, limit)))
  }

  resolveFeishuOrigin(sessionId: string) {
    return resolveFeishuApprovalOrigin(this.host, sessionId)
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
  }): Promise<{
    readonly questionId?: string
    readonly status: LarkAskUserResolutionStatus
    readonly answers: readonly LarkAskUserAnswerItem[]
  }> {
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
    resolveForeground: PendingQuestionRecord['resolveForeground'],
    rejectForeground: PendingQuestionRecord['rejectForeground'],
  ): void {
    const cleanSid = input.sessionId.trim()
    const resolved = resolveFeishuApprovalOrigin(this.host, cleanSid)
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

    const nowMs = Date.now()
    const timeoutMs = Math.max(
      5_000,
      Math.min(
        30 * 60_000,
        Math.round(input.timeoutMs ?? this.host.defaultTimeoutMs ?? DEFAULT_ASK_USER_TIMEOUT_MS),
      ),
    )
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
      bot: resolved.bot,
      ...(input.agent ? { agent: input.agent } : {}),
      ...(input.wait?.callId ? { waitCallId: input.wait.callId } : {}),
      ...(input.wait?.timed ? { timedWait: true } : {}),
      mode: 'blocking',
      settled: false,
      foregroundSettled: false,
      resolveForeground,
      ...(rejectForeground ? { rejectForeground } : {}),
    }
    this.pending.set(questionId, record)
    this.host.onHumanWaitChanged?.({
      sessionId: cleanSid,
      interactionId: questionId,
      waiting: true,
      kind: 'ask_user',
    })
    this.armTimer(questionId, timeoutMs)

    if (input.signal) {
      const onAbort = () => {
        const reasonCode = (input.signal?.reason as { code?: string } | undefined)?.code
        // DSH 0.2.3 timed `ask_user_question`: foreground wait expired -> transition card
        // into `continued` late-reply mode so the human can still click/submit on Feishu!
        if (
          reasonCode === 'ASK_TIMED_OUT' &&
          record.timedWait &&
          record.waitCallId &&
          record.agent &&
          !record.settled
        ) {
          record.mode = 'continued'
          record.view = {
            ...record.view,
            mode: 'continued',
            expiresAtMs: Date.now() + DEFAULT_CONTINUED_TTL_MS,
          }
          if (!record.foregroundSettled) {
            record.foregroundSettled = true
            this.host.onHumanWaitChanged?.({
              sessionId: record.view.sessionId,
              interactionId: questionId,
              waiting: false,
              kind: 'ask_user',
            })
            record.rejectForeground?.(
              createCodedQuestionError('ask_user_question timed out before the user answered', 'ASK_TIMED_OUT'),
            )
          }
          this.armTimer(questionId, DEFAULT_CONTINUED_TTL_MS)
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

    const card = buildAskUserCard({
      questionId,
      questions: input.questions,
      ...(resolved.requesterName ? { requesterName: resolved.requesterName } : {}),
      timeoutMinutes: Math.max(1, Math.round(timeoutMs / 60_000)),
      ...(sessionUrl ? { sessionUrl } : {}),
    })

    const preview = sanitizeAskUserTextForCard(
      input.questions[0]?.header || input.questions[0]?.question || '交互提问',
      80,
    )

    void this.host
      .sendOriginCard(resolved.origin, card)
      .then((sent) => {
        if (sent.messageId) {
          record.cardMessageId = sent.messageId
          if (record.settled) {
            const latest = this.recent.find((r) => r.id === questionId)
            if (latest) {
              void this.patchStatusCard(
                record,
                latest.status,
                latest.answers,
                latest.decidedBy,
                latest.resolvedAtMs,
              )
            }
          }
        }
        this.recordAudit(
          resolved.bot.id,
          resolved.origin.chatId,
          cleanSid,
          `交互提问待回复 [${input.questions.length}题]：${preview}`,
        )
        if (!record.settled && !this.disposed && resolved.origin.chatId) {
          this.host.onInteractionPending?.({
            sessionId: cleanSid,
            botId: resolved.bot.id,
            chatId: resolved.origin.chatId,
            chatType: resolved.origin.chatType,
            ...(resolved.origin.replyToMessageId
              ? { replyToMessageId: resolved.origin.replyToMessageId }
              : {}),
            kind: 'ask_user',
          })
        }
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err)
        record.cardDeliveryError = msg
        this.recordAudit(
          resolved.bot.id,
          resolved.origin.chatId,
          cleanSid,
          `发送交互提问卡片失败：${msg}`,
          true,
        )
      })
  }

  private armTimer(questionId: string, delayMs: number): void {
    const record = this.pending.get(questionId)
    if (!record || record.settled) return
    if (record.timer) clearTimeout(record.timer)
    record.timer = setTimeout(() => {
      const current = this.pending.get(questionId)
      if (!current || current.settled) return
      // Strict approval intent fails closed by returning its declared `reject` label.
      const first = current.view.questions[0]
      if (isStrictApprovalQuestionBatch(current.view.questions) && first?.intent?.kind === 'approval') {
        this.settlePending(questionId, {
          status: 'timed_out',
          answers: [{ id: first.id, selected: [first.intent.reject] }],
          operatorLabel: '超时自动拒绝',
        })
        return
      }
      this.settlePending(questionId, {
        status: 'timed_out',
        answers: [],
        operatorLabel: '超时关闭',
        rejectError: createCodedQuestionError('ask_user_question timed out before the user answered', 'ASK_TIMED_OUT'),
      })
    }, delayMs)
    record.timer.unref?.()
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
    if (!record || record.settled) {
      const done = this.recent.find((r) => r.id === questionId)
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
          toast: `该提问已结束（${label}）`,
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

    if (action.botId && action.botId !== record.bot.id) {
      return { toast: '数字伙伴身份不匹配，拒绝操作', toastType: 'warning' }
    }

    const authorized = isOperatorAuthorizedForApproval({
      operatorOpenId: action.operatorOpenId,
      bot: record.bot,
      chatType: record.view.chatType,
      ...(record.view.requesterOpenId ? { requesterOpenId: record.view.requesterOpenId } : {}),
      ...(record.origin.userOpenId ? { p2pUserOpenId: record.origin.userOpenId } : {}),
    })
    if (!authorized) {
      return { toast: '仅当前发起人或数字伙伴管理员可回复该提问', toastType: 'warning' }
    }

    if (!record.cardMessageId && action.messageId?.trim()) {
      record.cardMessageId = action.messageId.trim()
    }

    const operatorLabel = await this.resolveOperatorLabel(record, action.operatorOpenId)

    if (mode === 'skip') {
      if (isStrictApprovalQuestionBatch(record.view.questions)) {
        return { toast: '该确认必须明确选择允许或拒绝，不支持跳过', toastType: 'warning' }
      }
      const emptyAnswers = record.view.questions.map((q) => ({ id: q.id, selected: [] as string[] }))
      return this.commitHumanAnswer(record, emptyAnswers, 'skipped', operatorLabel, { syncCard: true })
    }

    if (mode === 'quick_option') {
      const itemId = typeof val.itemId === 'string' ? val.itemId : record.view.questions[0]?.id
      const optIdx = Number(val.optionIndex)
      const q = record.view.questions.find((item) => item.id === itemId) ?? record.view.questions[0]
      const opt = q && Number.isInteger(optIdx) ? q.options?.[optIdx] : undefined
      if (!q || !opt) {
        return { toast: '选项不存在，请刷新后重试', toastType: 'warning' }
      }
      const answers = record.view.questions.map((item) =>
        item.id === q.id ? { id: item.id, selected: [opt.label] } : { id: item.id, selected: [] },
      )
      return this.commitHumanAnswer(record, answers, 'answered', operatorLabel, { syncCard: true })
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
      return this.commitHumanAnswer(record, parsed.answer.answers, 'answered', operatorLabel, {
        syncCard: true,
      })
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
    options?: { readonly syncCard?: boolean },
  ): CardActionResult {
    const syncCard = options?.syncCard === true
    if (record.mode === 'continued' && record.agent && record.waitCallId) {
      const uqSvc = this.host.ctx.get('userQuestions' as never) as UserQuestionServiceLike | undefined
      if (typeof uqSvc?.answer === 'function') {
        try {
          const accepted = uqSvc.answer(record.agent, record.waitCallId, { answers })
          if (!accepted) {
            const settled = this.settlePending(record.view.id, {
              status: 'timed_out',
              answers: [],
              operatorLabel: '会话已结束',
              skipAsyncPatch: syncCard,
            })
            return {
              toast: '该提问已过期，无法继续提交',
              toastType: 'warning',
              ...(syncCard && settled
                ? {
                    card: this.buildStatusCardForRecord(
                      record,
                      'timed_out',
                      [],
                      '会话已结束',
                      settled.resolvedAtMs,
                    ),
                  }
                : {}),
            }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          const settled = this.settlePending(record.view.id, {
            status: 'timed_out',
            answers: [],
            operatorLabel: '提交失效',
            skipAsyncPatch: syncCard,
          })
          return {
            toast: `提问已失效：${msg}`,
            toastType: 'warning',
            ...(syncCard && settled
              ? {
                  card: this.buildStatusCardForRecord(
                    record,
                    'timed_out',
                    [],
                    '提交失效',
                    settled.resolvedAtMs,
                  ),
                }
              : {}),
          }
        }
      }
    }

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
    return status === 'skipped'
      ? { toast: '已跳过本次提问', toastType: 'info', ...(card ? { card } : {}) }
      : { toast: '已提交回答，数字伙伴将继续处理', toastType: 'success', ...(card ? { card } : {}) }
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
    this.pending.delete(questionId)
    this.host.onHumanWaitChanged?.({
      sessionId: record.view.sessionId,
      interactionId: questionId,
      waiting: false,
      kind: 'ask_user',
    })
    if (record.timer) {
      clearTimeout(record.timer)
      record.timer = undefined
    }
    record.cleanupAbort?.()
    record.cleanupAbort = undefined

    const resolvedAtMs = Date.now()
    const resolvedView: ResolvedUserQuestionView = {
      ...record.view,
      mode: record.mode,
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
      record.bot.id,
      record.view.chatId,
      record.view.sessionId,
      `交互提问结果 -> ${settlement.status}${settlement.operatorLabel ? ` (${settlement.operatorLabel})` : ''}`,
    )

    if (!this.disposed && record.view.chatId) {
      this.host.onInteractionSettled?.({
        sessionId: record.view.sessionId,
        botId: record.bot.id,
        chatId: record.view.chatId,
        chatType: record.view.chatType,
        ...(record.origin.replyToMessageId
          ? { replyToMessageId: record.origin.replyToMessageId }
          : {}),
        kind: 'ask_user',
      })
    }

    if (!record.foregroundSettled) {
      record.foregroundSettled = true
      if (settlement.rejectError && record.rejectForeground) {
        record.rejectForeground(settlement.rejectError)
      } else {
        record.resolveForeground({
          questionId,
          status: settlement.status,
          answers: settlement.answers,
        })
      }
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
          record.bot.id,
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
    return op
  }

  private async patchStatusCard(
    record: PendingQuestionRecord,
    status: LarkAskUserResolutionStatus,
    answers: readonly LarkAskUserAnswerItem[],
    operatorLabel: string | undefined,
    resolvedAtMs: number,
  ): Promise<void> {
    if (!record.cardMessageId) return
    const card = buildAskUserStatusCard({
      questions: record.view.questions,
      answers,
      status,
      ...(operatorLabel ? { operatorLabel } : {}),
      resolvedAtText: formatApprovalClock(resolvedAtMs),
      ...(record.view.sessionUrl ? { sessionUrl: record.view.sessionUrl } : {}),
    })
    try {
      await this.host.patchOriginCard(record.bot.id, record.cardMessageId, card)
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
