import { useState } from 'react'
import { Button, IconChevronRightOutlineRegular, Input, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import { bridgeApi } from '../api.js'
import { formatTime } from '../state.js'
import type { AskUserAnswerItem, PendingUserQuestionView } from '../types.js'

interface QuestionDraft {
  selected: Record<string, string[]>
  custom: Record<string, string>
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
    if (!skip && answers.every((a) => a.selected.length === 0 && !a.custom)) {
      onToast?.('请至少选择一个选项或输入自定义回答', false)
      return
    }
    setSubmittingId(item.id)
    try {
      await bridgeApi.answerQuestion(item.id, skip ? { skip: true } : { answers })
      setSettledIds((prev) => ({ ...prev, [item.id]: true }))
      onToast?.(skip ? '已跳过该提问' : '已提交回答，数字伙伴将继续处理', true)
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
                <Tag tone="info">待回复</Tag>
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
                  return (
                    <div key={q.id} className="fb-ask-item">
                      <div className="fb-ask-q">
                        {item.questions.length > 1 ? `${idx + 1}. ` : ''}
                        {q.question}
                      </div>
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
                                disabled={Boolean(submittingId)}
                                onClick={() =>
                                  toggleOption(item.id, q.id, opt.label, q.multiSelect)
                                }
                              >
                                {opt.label}
                              </button>
                            )
                          })}
                        </div>
                      )}
                      {q.intent?.kind !== 'approval' && (
                        <div className="fb-ask-custom">
                          <Input
                            value={customText}
                            placeholder={
                              opts.length > 0 ? '或输入自定义回答…' : '请输入你的回答…'
                            }
                            disabled={Boolean(submittingId)}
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
                  {item.cardDeliveryError
                    ? `飞书卡片投递异常（${item.cardDeliveryError}），可直接在此回复`
                    : item.mode === 'continued'
                      ? `已转入异步待回复，截止 ${formatTime(item.expiresAtMs)}`
                      : `建议在 ${formatTime(item.expiresAtMs)} 前回复`}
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
                disabled={Boolean(submittingId)}
                onClick={() => {
                  void handleSubmit(item, false)
                }}
              >
                {busy ? '提交中…' : '提交回答'}
              </Button>
              {!isStrictApproval && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={Boolean(submittingId)}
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
