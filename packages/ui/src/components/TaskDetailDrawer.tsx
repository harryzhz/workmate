import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  Button, IconCloseOutlineRegular, IconRightUpOutlineRegular, Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { bridgeApi } from '../api.js'
import { formatTime } from '../state.js'
import type {
  ApprovalDecision, PendingToolApprovalView, PendingUserQuestionView, TaskView,
} from '../types.js'
import { taskDeadline, taskStateDetail } from '../views/task-model.js'
import { topicActionTarget, topicStatusTag, TopicTitleEditor } from '../views/TopicsListPanel.js'
import { getQuestionWaitHint, PendingQuestionsBanner, useQuestionDrafts } from './PendingQuestionsBanner.js'

type Interaction = PendingToolApprovalView | PendingUserQuestionView
interface TaskDetailProps {
  task: TaskView | null
  onClose: () => void
  onRefresh: () => Promise<void>
  onOpenSession: (sessionId: string) => void
  onToast: (text: string, ok?: boolean) => void
}

function useTaskActions({ task, onRefresh, onToast }: TaskDetailProps) {
  const lock = useRef(false)
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<{ id: string; text: string; ok: boolean }>()
  useEffect(() => {
    if (!feedback) return
    if (feedback.id !== task?.id) return setFeedback(undefined)
    const timer = setTimeout(() => setFeedback(undefined), 3000)
    return () => clearTimeout(timer)
  }, [feedback, task?.id])

  const run = async (action: () => Promise<string>) => {
    if (lock.current || !task) return
    lock.current = true
    setBusy(true)
    setFeedback(undefined)
    const report = (text: string, ok: boolean) => {
      setFeedback({ id: task.id, text, ok })
      onToast(text, ok)
    }
    try {
      report(await action(), true)
    } catch (err) {
      report(err instanceof Error ? err.message : String(err), false)
    }
    // A different client can settle a request between polling and clicking.
    try {
      await onRefresh()
    } catch (err) {
      report(`刷新任务失败，${err instanceof Error ? err.message : String(err)}`, false)
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  return { run, busy, feedback: feedback?.id === task?.id ? feedback : undefined }
}

type TaskActions = ReturnType<typeof useTaskActions>

function SessionLink({ id, open }: { id: string; open: (id: string) => void }) {
  return (
    <button type="button" className="fb-inline-jump" onClick={() => open(id)}>
      查看会话 <IconRightUpOutlineRegular size={13} />
    </button>
  )
}

function ApprovalControls({ item, disabled, onDecide }: {
  item: PendingToolApprovalView
  disabled: boolean
  onDecide: (decision: ApprovalDecision) => void
}) {
  return (
    <>
      <div className="fb-ask-q">{item.reason}</div>
      <div className="fb-approval-actions">
        <Button size="sm" variant="primary" disabled={disabled} onClick={() => onDecide('allow_once')}>
          允许本次
        </Button>
        {item.allowSessionGrant === true && (
          <Button size="sm" variant="outline" disabled={disabled} onClick={() => onDecide('allow_session')}>
            本会话允许
          </Button>
        )}
        <Button size="sm" variant="outline" className="fb-approval-reject" disabled={disabled} onClick={() => onDecide('reject')}>
          拒绝
        </Button>
      </div>
    </>
  )
}

function useExpired(expiresAtMs: number) {
  const [, rerender] = useState(0)
  useEffect(() => {
    const remaining = expiresAtMs - Date.now()
    if (remaining <= 0) return
    const timer = setTimeout(() => rerender((n) => n + 1), remaining)
    return () => clearTimeout(timer)
  }, [expiresAtMs])
  return Date.now() >= expiresAtMs
}

function getApprovalHint(item: PendingToolApprovalView) {
  const deadline = `截止 ${taskDeadline(item.expiresAtMs)}，超时自动拒绝`
  return item.cardDeliveryError
    ? `飞书卡片投递异常（${item.cardDeliveryError}），可直接在此审批。${deadline}`
    : deadline
}

function Confirmation({ item, actions, drafts, open }: {
  item: Interaction
  actions: TaskActions
  drafts: ReturnType<typeof useQuestionDrafts>
  open: (sessionId: string) => void
}) {
  const [receipt, setReceipt] = useState<'queued' | 'settled'>()
  const deadlinePassed = useExpired(item.expiresAtMs)
  const isQuestion = 'questions' in item
  const hasDeadline = !isQuestion || item.questions.some((q) => q.intent)
  const strict = !isQuestion || item.questions.some((q) => q.intent?.kind === 'approval')
  const expired = hasDeadline && deadlinePassed
  // A late answer can be returned for another attempt by the original session.
  useEffect(() => {
    if (isQuestion && (item.queued || item.resumeError)) setReceipt(undefined)
  }, [item, isQuestion])
  if (receipt === 'settled') return null
  const queued = receipt === 'queued' || (isQuestion && item.queued)
  const disabled = Boolean(actions.busy || expired || queued)
  const submit = (action: () => Promise<string>) => actions.run(async () => {
    if (hasDeadline && Date.now() >= item.expiresAtMs) throw new Error('已过截止时间，请刷新任务')
    return action()
  })
  const hint = expired ? '已过截止时间，未授权' : isQuestion
    ? getQuestionWaitHint({ ...item, queued })
    : getApprovalHint(item)
  return (
    <section className="fb-task-confirm">
      <div className="fb-alert-head">
        <Tag tone={strict ? 'warning' : 'info'}>{expired ? '已失效' : queued ? '已排队' : strict ? '待审批' : '待回复'}</Tag>
        {!isQuestion && <span className="fb-mono">{item.toolName}</span>}
        <span className="fb-approval-meta">{[item.botName, item.requesterName].filter(Boolean).join(' · ')}</span>
      </div>
      {isQuestion ? (
        <PendingQuestionsBanner
          item={item}
          drafts={drafts}
          disabled={disabled}
          onSubmit={(payload) => void submit(async () => {
            const result = await bridgeApi.answerQuestion(item.id, payload)
            if (result.pending.some((q) => q.id === item.id && q.queued)) {
              setReceipt('queued')
              return '已排队，等待原会话接收'
            }
            drafts.save(item.id)
            setReceipt('settled')
            return 'skip' in payload ? '已跳过该提问' : '已提交回答'
          })}
        />
      ) : (
        <ApprovalControls
          item={item}
          disabled={disabled}
          onDecide={(decision) => void submit(async () => {
            await bridgeApi.decideApproval(item.id, decision)
            setReceipt('settled')
            if (decision === 'reject') return `已拒绝执行 ${item.toolName}`
            return decision === 'allow_session' ? `已批准本会话放行 ${item.toolName}` : `已允许本次执行 ${item.toolName}`
          })}
        />
      )}
      <div className="fb-approval-hint-row">
        <span className="fb-alert-hint">{hint}</span>
        <SessionLink id={item.sessionId} open={open} />
      </div>
    </section>
  )
}

function TaskHeading({ task, actions }: { task: TaskView; actions: TaskActions }) {
  const [title, setTitle] = useState<string>()
  const { topic } = task
  const stateDetail = taskStateDetail(task)
  const rename = () => {
    const clean = title?.trim()
    if (!topic || !clean || clean === topic.title) return setTitle(undefined)
    void actions.run(async () => {
      await bridgeApi.renameTopic({ ...topicActionTarget(topic), title: clean })
      setTitle(undefined)
      return '已更新话题标题'
    })
  }
  return (
    <>
      <div className="fb-task-detail-row">
        {topicStatusTag(task.status)}
        <time className="fb-item-time">更新于 {formatTime(task.updatedAtMs)}</time>
      </div>
      <div className="fb-task-detail-row">
        {title === undefined ? (
          <>
            <h2>{task.title}</h2>
            {topic && (
              <button type="button" className="fb-inline-jump" disabled={actions.busy} onClick={() => setTitle(topic.title)}>
                重命名
              </button>
            )}
          </>
        ) : (
          <TopicTitleEditor
            editingTitle={title}
            isBusy={actions.busy}
            onEditingTitleChange={setTitle}
            onSubmitRename={rename}
            onCancelRename={() => setTitle(undefined)}
          />
        )}
      </div>
      <div className="fb-task-detail-origin">
        {[task.chatName, task.botName, task.turnCount ? `${task.turnCount} 轮` : ''].filter(Boolean).join(' · ')}
      </div>
      {stateDetail && <div className="fb-task-detail-origin">{stateDetail}</div>}
      {topic?.summaryText && <p>{topic.summaryText}</p>}
    </>
  )
}

function TopicLinks({ task, actions, open }: {
  task: TaskView
  actions: TaskActions
  open: (id: string) => void
}) {
  const { topic } = task
  if (!topic) return null
  const pending = [...task.approvals, ...task.questions]
  const showSession = topic.latestSessionId && !pending.some((i) => i.sessionId === topic.latestSessionId)
  const done = topic.status === 'done'
  const toggle = () => void actions.run(async () => {
    await bridgeApi.setTopicStatus({ ...topicActionTarget(topic), status: done ? 'active' : 'done' })
    return done ? '已重新开启话题' : '已标记话题为已完成'
  })
  return (
    <div className="fb-task-detail-links">
      {topic.threadUrl && (
        <a className="fb-inline-jump" href={topic.threadUrl} target="_blank" rel="noreferrer">
          查看原话题 <IconRightUpOutlineRegular size={13} />
        </a>
      )}
      {showSession && <SessionLink id={topic.latestSessionId!} open={open} />}
      {!pending.length && (
        <Button size="sm" variant="outline" disabled={actions.busy} onClick={toggle}>
          {done ? '重新打开' : '标记已完成'}
        </Button>
      )}
    </div>
  )
}

export function TaskDetailDrawer(props: TaskDetailProps) {
  const { task, onClose, onOpenSession } = props
  const dialog = useRef<HTMLDialogElement>(null)
  const drafts = useQuestionDrafts()
  const actions = useTaskActions(props)
  useLayoutEffect(() => {
    const el = dialog.current
    if (!el) return
    el.showModal()
    return () => el.close()
  }, [task?.id])
  if (!task) return null
  const open = (sessionId: string) => {
    onClose()
    onOpenSession(sessionId)
  }
  return (
    <dialog
      ref={dialog}
      className="fb-task-detail"
      aria-label="任务详情"
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
      onClick={(event) => { if (event.target === event.currentTarget) onClose() }}
    >
      <article key={task.id}>
        <header className="fb-task-detail-row">
          <strong>任务详情</strong>
          <button type="button" className="fb-icon-btn" aria-label="关闭详情" onClick={onClose}>
            <IconCloseOutlineRegular size={16} />
          </button>
        </header>
        {actions.feedback && (
          <div role={actions.feedback.ok ? 'status' : 'alert'}>{actions.feedback.text}</div>
        )}
        <TaskHeading task={task} actions={actions} />
        {[...task.approvals, ...task.questions].map((item) => (
          <Confirmation key={item.id} item={item} drafts={drafts} actions={actions} open={open} />
        ))}
        <TopicLinks task={task} actions={actions} open={open} />
      </article>
    </dialog>
  )
}
