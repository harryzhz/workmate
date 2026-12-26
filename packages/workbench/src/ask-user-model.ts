import type {
  LarkAskUserAnswerItem,
  LarkAskUserQuestionItem,
  LarkAskUserResolutionStatus,
} from '@workmate/channel-lark'
import type { FeishuApprovalServiceHost } from './approval-policy.js'

const MAX_QUESTIONS_PER_BATCH = 16
const MAX_OPTIONS_PER_QUESTION = 20

export type PendingQuestionDelivery = { readonly executionId: string } & (
  | { readonly delivered: true; readonly canSkipEmptyReply: boolean; readonly unconfirmedAtTimeout: boolean }
  | { readonly delivered: false; readonly notice: string }
)

export interface PendingUserQuestionView {
  readonly id: string
  readonly sessionId: string
  readonly botId: string
  readonly botName: string
  readonly chatId: string
  readonly chatName?: string
  readonly chatType: 'p2p' | 'group'
  readonly questions: readonly LarkAskUserQuestionItem[]
  readonly mode: 'blocking' | 'continued'
  readonly queued?: boolean
  readonly resumeError?: string
  readonly requesterOpenId?: string
  readonly requesterName?: string
  readonly cardMessageId?: string
  readonly cardDeliveryError?: string
  readonly sessionUrl?: string
  readonly createdAtMs: number
  readonly expiresAtMs: number
}

export interface ResolvedUserQuestionView extends PendingUserQuestionView {
  readonly status: LarkAskUserResolutionStatus
  readonly answers: readonly LarkAskUserAnswerItem[]
  readonly resolvedAtMs: number
  readonly decidedBy?: string
}

export interface FeishuAskUserServiceHost extends FeishuApprovalServiceHost {
  readonly resumeQuestion?: (input: import('./ask-user-resume.js').QuestionResume) => boolean
  readonly sendQuestionFile?: (origin: import('@workmate/channel-lark').LarkReminderOrigin, fileName: string, text: string) => Promise<void>
}

export function createCodedQuestionError(message: string, code: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string }
  err.name = 'UserQuestionError'
  err.code = code
  return err
}

export function isStrictApprovalQuestionBatch(
  questions: readonly LarkAskUserQuestionItem[],
): boolean {
  return questions.length === 1 && questions[0]?.intent?.kind === 'approval'
}

export function normalizeAskUserQuestions(
  raw: unknown,
):
  | { readonly ok: true; readonly questions: LarkAskUserQuestionItem[] }
  | { readonly ok: false; readonly error: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, error: 'questions 必须是非空数组' }
  }
  if (raw.length > MAX_QUESTIONS_PER_BATCH) {
    return { ok: false, error: `单次提问最多支持 ${MAX_QUESTIONS_PER_BATCH} 个问题` }
  }
  const seenIds = new Set<string>()
  const out: LarkAskUserQuestionItem[] = []
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i]
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: `第 ${i + 1} 个问题格式无效` }
    }
    const rec = item as Record<string, unknown>
    const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : `q${i + 1}`
    if (seenIds.has(id)) {
      return { ok: false, error: `问题 ID "${id}" 重复` }
    }
    seenIds.add(id)
    const question = typeof rec.question === 'string' ? rec.question.trim() : ''
    if (!question) {
      return { ok: false, error: `问题 "${id}" 缺少 question 文本` }
    }
    const header =
      typeof rec.header === 'string' && rec.header.trim() ? rec.header.trim() : undefined
    const detail =
      typeof rec.detail === 'string' && rec.detail.trim() ? rec.detail.trim() : undefined
    const multiSelect = Boolean(rec.multiSelect ?? rec.multi_select)
    const required = Boolean(rec.required)
    let options: Array<{ readonly label: string; readonly description?: string }> | undefined
    if (Array.isArray(rec.options) && rec.options.length > 0) {
      if (rec.options.length > MAX_OPTIONS_PER_QUESTION) {
        return { ok: false, error: `每题最多支持 ${MAX_OPTIONS_PER_QUESTION} 个选项，请拆分提问` }
      }
      options = rec.options
        .map((opt) => {
          if (typeof opt === 'string') {
            return opt.trim() ? { label: opt.trim() } : null
          }
          if (opt && typeof opt === 'object' && !Array.isArray(opt)) {
            const o = opt as Record<string, unknown>
            const label = typeof o.label === 'string' ? o.label.trim() : ''
            if (!label) return null
            const description =
              typeof o.description === 'string' && o.description.trim()
                ? o.description.trim()
                : undefined
            return { label, ...(description ? { description } : {}) }
          }
          return null
        })
        .filter((v): v is { readonly label: string; readonly description?: string } => v !== null)
      if (options.length === 0) options = undefined
    }
    const rawIntent =
      rec.intent && typeof rec.intent === 'object' && !Array.isArray(rec.intent)
        ? (rec.intent as Record<string, unknown>)
        : undefined
    let intent: LarkAskUserQuestionItem['intent']
    if (rawIntent?.kind === 'plan-review' && typeof rawIntent.approve === 'string') {
      intent = { kind: 'plan-review', approve: rawIntent.approve }
    } else if (
      rawIntent?.kind === 'approval' &&
      typeof rawIntent.approve === 'string' &&
      typeof rawIntent.reject === 'string'
    ) {
      intent = {
        kind: 'approval',
        approve: rawIntent.approve,
        reject: rawIntent.reject,
        ...(typeof rawIntent.always === 'string' ? { always: rawIntent.always } : {}),
      }
    }
    if (rec.intent !== undefined && (!intent || raw.length !== 1)) {
      return { ok: false, error: '审批和方案确认必须单独发起，并明确授权选项' }
    }
    out.push({
      id,
      question,
      ...(header ? { header } : {}),
      ...(detail ? { detail } : {}),
      ...(options ? { options } : {}),
      ...(multiSelect ? { multiSelect: true } : {}),
      ...(required ? { required: true } : {}),
      ...(intent ? { intent } : {}),
    })
  }
  if (Buffer.byteLength(JSON.stringify(out)) > 256 * 1024) {
    return { ok: false, error: '问题全文超过 256 KiB，请拆分后发送' }
  }
  return { ok: true, questions: out }
}
