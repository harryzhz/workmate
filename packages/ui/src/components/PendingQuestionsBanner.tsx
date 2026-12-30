import { useState } from 'react'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives'
import { taskDeadline } from '../views/task-model.js'
import type { AskUserAnswerItem, AskUserQuestionItem, PendingUserQuestionView } from '../types.js'

type QuestionDraft = ReadonlyMap<string, AskUserAnswerItem>

// This cache lives only for the open Tasks page. Closing a drawer must not clear a draft.
const MAX_DRAFTS = 128

export function useQuestionDrafts() {
  const [drafts, setDrafts] = useState(() => new Map<string, QuestionDraft>())
  const save = (id: string, draft?: QuestionDraft) => {
    setDrafts((prev) => {
      const next = new Map(prev)
      next.delete(id)
      if (draft) next.set(id, draft)
      if (next.size > MAX_DRAFTS) next.delete(next.keys().next().value!)
      return next
    })
  }
  return { read: (id: string) => drafts.get(id), save }
}

export function getAskQuestionKindLabel(q: AskUserQuestionItem): string | undefined {
  if (q.intent?.kind === 'approval') return undefined
  const hasOptions = (q.options?.length ?? 0) > 0
  if (!hasOptions) return '填写'
  return q.multiSelect ? '多选' : '单选'
}

export function getAskQuestionCustomPlaceholder(q: AskUserQuestionItem): string {
  const hasOptions = (q.options?.length ?? 0) > 0
  if (!hasOptions) return '请输入你的回答…'
  if (q.multiSelect) {
    return '补充自定义新选项（可选；多条可用逗号/顿号分隔）'
  }
  return '或输入自定义新选项 / 补充说明（可选）'
}

export function validatePendingQuestionAnswers(
  questions: readonly AskUserQuestionItem[],
  answers: readonly AskUserAnswerItem[],
): string | undefined {
  const byId = new Map(answers.map((a) => [a.id, a]))
  const missing: string[] = []
  for (let i = 0; i < questions.length; i += 1) {
    const q = questions[i]!
    if (!q.required) continue
    const ans = byId.get(q.id)
    const hasAnswer = Boolean((ans?.selected.length ?? 0) > 0 || ans?.custom?.trim())
    if (hasAnswer) continue
    const rawLabel = (q.header || q.question).trim()
    const label = rawLabel.length > 24 ? `${rawLabel.slice(0, 23)}…` : rawLabel
    missing.push(questions.length > 1 ? `第 ${i + 1} 题「${label}」` : `「${label}」`)
  }
  if (missing.length > 0) {
    return `以下必填项尚未作答：${missing.join('、')}`
  }
  if (answers.every((a) => a.selected.length === 0 && !a.custom?.trim())) {
    return '请至少选择一个选项或输入自定义回答'
  }
  return undefined
}

export function getQuestionWaitHint(item: PendingUserQuestionView): string {
  if (item.queued) return '等待原会话接收，无需重复提交'
  if (item.resumeError) return item.resumeError
  const delivery = item.cardDeliveryError ? `飞书卡片投递异常（${item.cardDeliveryError}），可直接在此回复。` : ''
  if (item.questions?.some((q) => q.intent)) return `${delivery}截止 ${taskDeadline(item.expiresAtMs)}，超时未授权`
  if (delivery) return delivery
  if (item.mode === 'continued' || item.expiresAtMs <= Date.now()) return '可稍后回复，提交后继续原任务'
  return `建议在 ${taskDeadline(item.expiresAtMs)} 前回复`
}

function QuestionField({
  question, index, answer, disabled, onChange,
}: {
  question: AskUserQuestionItem
  index?: number
  answer: AskUserAnswerItem
  disabled: boolean
  onChange: (answer: AskUserAnswerItem) => void
}) {
  const kind = getAskQuestionKindLabel(question)
  const strict = question.intent?.kind === 'approval'
  const toggle = (label: string) => {
    const { selected } = answer
    const next = selected.includes(label)
      ? selected.filter((value) => value !== label)
      : question.multiSelect && !strict ? [...selected, label] : [label]
    onChange({ ...answer, selected: next })
  }
  return (
    <div className="fb-ask-item" role="group" aria-label={question.question}>
      <div className="fb-ask-q">
        {index && `${index}. `}
        {kind && <span className="fb-ask-kind">{kind}</span>}
        {question.required && <span className="fb-ask-required">必填</span>}
        {question.header && `${question.header} · `}
        {question.question}
      </div>
      {question.detail && <div className="fb-ask-detail">{question.detail}</div>}
      {question.options?.length ? (
        <div className="fb-ask-options" data-multi={(question.multiSelect && !strict) || undefined}>
          {question.options.map((opt) => (
            <button
              key={opt.label}
              type="button"
              className="fb-ask-chip"
              aria-pressed={answer.selected.includes(opt.label)}
              disabled={disabled}
              onClick={() => toggle(opt.label)}
            >
              <span>
                {opt.label}
                {opt.description && <span className="fb-ask-detail">{opt.description}</span>}
              </span>
            </button>
          ))}
        </div>
      ) : null}
      {!strict && (
        <div className="fb-ask-custom">
          <Input
            className="fb-ask-custom-input"
            aria-label={`${question.header || question.question} · 补充回答`}
            value={answer.custom ?? ''}
            placeholder={getAskQuestionCustomPlaceholder(question)}
            disabled={disabled}
            onChange={(ev) => onChange({ ...answer, custom: ev.target.value })}
          />
        </div>
      )}
    </div>
  )
}

export function PendingQuestionsBanner({
  item, drafts, disabled, onSubmit,
}: {
  item: PendingUserQuestionView
  drafts: ReturnType<typeof useQuestionDrafts>
  disabled: boolean
  onSubmit: (result: { answers: AskUserAnswerItem[] } | { skip: true }) => void
}) {
  const [error, setError] = useState('')
  const draft = drafts.read(item.id)
  const strict = item.questions.some((q) => q.intent?.kind === 'approval')
  const update = (answer: AskUserAnswerItem) => {
    setError('')
    drafts.save(item.id, new Map(draft).set(answer.id, answer))
  }
  const submit = () => {
    const answers = item.questions.map(({ id }) => {
      const answer = draft?.get(id)
      const custom = answer?.custom?.trim()
      return { id, selected: answer?.selected ?? [], ...(custom && !strict ? { custom } : {}) }
    })
    const validationError = validatePendingQuestionAnswers(item.questions, answers)
    if (validationError) return setError(validationError)
    onSubmit({ answers })
  }
  return (
    <>
      <div className="fb-ask-list">
        {item.questions.map((q, index) => (
          <QuestionField
            key={q.id}
            question={q}
            index={item.questions.length > 1 ? index + 1 : undefined}
            answer={draft?.get(q.id) ?? { id: q.id, selected: [] }}
            disabled={disabled}
            onChange={update}
          />
        ))}
      </div>
      {error && <div role="alert" className="fb-dialog-error">{error}</div>}
      <div className="fb-approval-actions">
        <Button size="sm" variant="primary" disabled={disabled} onClick={submit}>
          确认提交
        </Button>
        {!strict && (
          <Button size="sm" variant="ghost" disabled={disabled} onClick={() => onSubmit({ skip: true })}>
            跳过
          </Button>
        )}
      </div>
    </>
  )
}
