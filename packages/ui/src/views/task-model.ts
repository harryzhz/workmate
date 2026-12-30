import type { TaskQuery, TaskView, TopicCounts, TopicStatus } from '../types.js'
import { formatIsoTime, formatTime } from '../state.js'

export const TASK_STATES = ['waiting', 'active', 'done'] as const
export const TASK_EXCEPTIONS = ['failed', 'unverified'] as const
export const TASK_FILTERS = [...TASK_STATES, ...TASK_EXCEPTIONS] as const
export const TASK_LABELS = {
  waiting: '待确认', active: '进行中', done: '已完成', failed: '异常', unverified: '待核实',
} satisfies Record<TopicStatus, string>
export const INITIAL_TASK_QUERY: TaskQuery = { view: 'board', limit: 12 }

export function taskTotal(counts: TopicCounts, status?: TopicStatus) {
  return status ? counts[status] ?? 0 : TASK_FILTERS.reduce((sum, key) => sum + (counts[key] ?? 0), 0)
}

export function resetTaskPages(current: TaskQuery, change: Partial<TaskQuery>): TaskQuery {
  const { view, source, botId, q, status } = current
  const next = { view, source, botId, q, status, ...change }
  if (next.view === 'board') next.status = undefined
  return { ...next, limit: next.view === 'list' ? 30 : INITIAL_TASK_QUERY.limit }
}

export function clampTaskPages(query: TaskQuery, counts: TopicCounts) {
  const next = { ...query }
  const clamp = (count: number) => Math.max(0, Math.ceil(count / query.limit) - 1) * query.limit
  if (query.view === 'list') {
    if (query.offset && query.offset >= taskTotal(counts, query.status)) {
      next.offset = clamp(taskTotal(counts, query.status))
      return next
    }
  } else {
    for (const state of TASK_STATES) {
      const key = `${state}Offset` as const
      if (query[key] && query[key] >= counts[state]) next[key] = clamp(counts[state])
    }
    if (TASK_STATES.some(state => next[`${state}Offset`] !== query[`${state}Offset`])) return next
  }
  return query
}

export function taskDeadline(ms: number) {
  return formatIsoTime(new Date(ms).toISOString())
}

export function taskStateDetail(task: TaskView): string {
  const reason = task.topic?.statusReason
  if (task.status === 'waiting') return ''
  if (task.status === 'done') {
    if (reason === 'auto_done') return '本轮已自动完成，仍可在原话题追问'
    if (reason === 'command_close') return '已手动关闭会话'
    return reason && ['manual_done', 'command_done', 'board_done', 'console_done'].includes(reason) ? '已手动结单' : ''
  }
  if (task.status === 'active') {
    switch (reason) {
      case 'manual_reopen':
      case 'console_reopen':
      case 'board_reopen':
      case 'reopened': return '手动重开'
      case 'follow_up_failed': return '待跟进，上轮异常'
      case 'follow_up': return '待跟进'
      case 'handoff': return '伙伴接力中'
      case 'queued': return '已排队'
      case 'running': return '执行中'
      default: return ''
    }
  }
  switch (reason) {
    case 'interrupted': return '执行中断'
    case 'unconfirmed': return '未确认最终答复是否送达'
    case 'silent': return '本轮未发送最终答复'
    default: return task.status === 'failed' ? '未能正常完成' : '缺少可靠的完成记录'
  }
}

export function taskActivity(task: TaskView): string {
  const queued = task.questions.some(item => item.queued)
  let replies = 0
  let approvals = task.approvals.length
  let deadline = task.approvals.reduce((time, item) => Math.min(time, item.expiresAtMs), Infinity)
  for (const batch of task.questions) {
    if (batch.queued) continue
    for (const question of batch.questions) {
      if (question.intent?.kind === 'approval') {
        approvals++
        deadline = Math.min(deadline, batch.expiresAtMs)
      } else {
        replies++
      }
    }
  }
  const labels: string[] = []
  if (replies) labels.push(`待回复 · ${replies} 题`)
  if (approvals) labels.push(approvals > 1 ? `待审批 · ${approvals} 项` : '待审批')
  if (Number.isFinite(deadline)) labels.push(`${taskDeadline(deadline)} 截止`)
  if (queued) labels.push('已排队')
  if (labels.length) return labels.join(' · ')
  const detail = task.status === 'active' && taskStateDetail(task)
  return detail || (task.turnCount ? `${task.turnCount} 轮` : '')
}

export function taskUpdateTime(ms: number, now: number) {
  const minutes = Math.floor((now - ms) / 60_000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  return formatTime(ms)
}
