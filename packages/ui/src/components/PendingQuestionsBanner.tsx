import { useState } from 'react'
import { Button, IconChevronRightOutlineRegular, Input, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import { bridgeApi } from '../api.js'
import { formatTime } from '../state.js'
import type { AskUserAnswerItem, AskUserQuestionItem, PendingUserQuestionView } from '../types.js'

interface QuestionDraft {
  selected: Record<string, string[]>
  custom: Record<string, string>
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
  if (item.cardDeliveryError) return `飞书卡片投递异常（${item.cardDeliveryError}），可直接在此回复`
  if (item.mode === 'continued') return '可稍后回复，提交后继续原任务'
  return `建议在 ${formatTime(item.expiresAtMs)} 前回复`
}

export function PendingQuestionsBanner({
  questions,
  onOpenSession,
  onRefreshOverview,
  onToast,
}: {
  readonly questions: readonly PendingUserQuestionView[]
  readonly onOpenSession?: (sessionId: string) => void
  readonly onRefreshOverview?: () => Promise<void> | void
  readonly onToast?: (text: string, ok?: boolean) => void
}) {
  const [drafts, setDrafts] = useState<Record<string, QuestionDraft>>({})
  const [submittingId, setSubmittingId] = useState('')
  const [settledIds, setSettledIds] = useState<Record<string, boolean>>({})

  const visible = questions.filter((q) => !settledIds[q.id])
  if (visible.length === 0) return null

  const toggleOption = (qBatchId: string, itemId: string, label: string, multiSelect?: boolean) => {
    setDrafts((prev) => {
      const cur = prev[qBatchId] ?? { selected: {}, custom: {} }
      const existing = cur.selected[itemId] ?? []
      let nextSelected: string[]
      if (multiSelect) {
        nextSelected = existing.includes(label)
          ? existing.filter((v) => v !== label)
          : [...existing, label]
      } else {
        nextSelected = existing.includes(label) ? [] : [label]
      }
      return {
        ...prev,
        [qBatchId]: {
          ...cur,
          selected: { ...cur.selected, [itemId]: nextSelected },
        },
      }
    })
  }

  const updateCustom = (qBatchId: string, itemId: string, value: string) => {
    setDrafts((prev) => {
      const cur = prev[qBatchId] ?? { selected: {}, custom: {} }
      return {
        ...prev,
        [qBatchId]: {
          ...cur,
          custom: { ...cur.custom, [itemId]: value },
        },
      }
    })
  }

  const handleSubmit = async (item: PendingUserQuestionView, skip = false) => {
    if (submittingId) return
    const draft = drafts[item.id] ?? { selected: {}, custom: {} }
    const answers: AskUserAnswerItem[] = item.questions.map((q) => {
      const selected = draft.selected[q.id] ?? []
      const custom = (draft.custom[q.id] ?? '').trim()
      return { id: q.id, selected, ...(custom ? { custom } : {}) }
    })
    if (!skip) {
      const validationError = validatePendingQuestionAnswers(item.questions, answers)
      if (validationError) {
        onToast?.(validationError, false)
        return
      }
    }
    setSubmittingId(item.id)
    try {
      const res = await bridgeApi.answerQuestion(item.id, skip ? { skip: true } : { answers })
      if (res.pending.some((q) => q.id === item.id && q.queued)) {
        onToast?.('回答已排队，等待原会话接收', true)
      } else {
        setSettledIds((prev) => ({ ...prev, [item.id]: true }))
        onToast?.(skip ? '已跳过该提问' : '已提交回答，数字伙伴将继续处理', true)
      }
      await onRefreshOverview?.()
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : String(err), false)
    } finally {
      setSubmittingId('')
    }
  }

  return (
    <div className="fb-card fb-alert-card">
      {visible.map((item) => {
        const busy = submittingId === item.id
        const draft = drafts[item.id] ?? { selected: {}, custom: {} }
        const chatLabel = item.chatName || (item.chatType === 'p2p' ? '私聊' : '群聊')
        const metaText = [item.botName, chatLabel, item.requesterName].filter(Boolean).join(' · ')
        const isStrictApproval =
          item.questions.length === 1 && item.questions[0]?.intent?.kind === 'approval'

        return (
          <div key={item.id} className="fb-alert-row">
            <div className="fb-alert-main">
              <div className="fb-alert-head">
                <Tag tone="info">{item.queued ? '已排队' : '待回复'}</Tag>
                <span>
                  {item.questions.length === 1 && item.questions[0]?.header
                    ? item.questions[0].header
                    : item.questions.length > 1
                      ? `交互提问 · ${item.questions.length} 题`
                      : '交互提问'}
                </span>
                {metaText && <span className="fb-approval-meta">{metaText}</span>}
              </div>

              <div className="fb-ask-list">
                {item.questions.map((q, idx) => {
                  const chosen = draft.selected[q.id] ?? []
                  const customText = draft.custom[q.id] ?? ''
                  const opts = q.options ?? []
                  const kindLabel = getAskQuestionKindLabel(q)
                  return (
                    <div key={q.id} className="fb-ask-item">
                      <div className="fb-ask-q">
                        {item.questions.length > 1 ? `${idx + 1}. ` : ''}
                        {kindLabel && <span className="fb-ask-kind">[{kindLabel}]</span>}
                        {q.required && <span className="fb-ask-required">必填</span>}
                        {q.header && item.questions.length > 1 ? `${q.header} · ` : ''}
                        {q.question}
                      </div>
                      {q.detail && <div className="fb-ask-detail">{q.detail}</div>}
                      {opts.length > 0 && (
                        <div className="fb-ask-options">
                          {opts.map((opt) => {
                            const active = chosen.includes(opt.label)
                            return (
                              <button
                                key={opt.label}
                                type="button"
                                className="fb-ask-chip"
                                aria-pressed={active}
                                title={opt.description || opt.label}
                                disabled={Boolean(submittingId) || item.queued}
                                onClick={() =>
                                  toggleOption(item.id, q.id, opt.label, q.multiSelect)
                                }
                              >
                                {opt.label}
                                {opt.description && <span className="fb-ask-detail">{opt.description}</span>}
                              </button>
                            )
                          })}
                        </div>
                      )}
                      {q.intent?.kind !== 'approval' && (
                        <div className="fb-ask-custom">
                          <Input
                            className="fb-ask-custom-input"
                            value={customText}
                            placeholder={getAskQuestionCustomPlaceholder(q)}
                            disabled={Boolean(submittingId) || item.queued}
                            onChange={(ev) => updateCustom(item.id, q.id, ev.target.value)}
                          />
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>

              <div className="fb-approval-hint-row">
                <span className="fb-alert-hint">
                  {getQuestionWaitHint(item)}
                </span>
                {onOpenSession && (
                  <button
                    type="button"
                    className="fb-inline-jump"
                    onClick={() => onOpenSession(item.sessionId)}
                  >
                    <span>查看会话</span>
                    <IconChevronRightOutlineRegular size={12} />
                  </button>
                )}
              </div>
            </div>

            <div className="fb-approval-actions">
              <Button
                size="sm"
                variant="primary"
                disabled={Boolean(submittingId) || item.queued}
                onClick={() => {
                  void handleSubmit(item, false)
                }}
              >
                {busy ? '提交中…' : '确认提交'}
              </Button>
              {!isStrictApproval && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={Boolean(submittingId) || item.queued}
                  onClick={() => {
                    void handleSubmit(item, true)
                  }}
                >
                  跳过
                </Button>
              )}
            </div>
          </div>
        )
      })}
    </div>
  )
}
