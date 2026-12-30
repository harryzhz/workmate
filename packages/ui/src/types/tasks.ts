import type { ChatTopicView, PendingToolApprovalView, PendingUserQuestionView, TopicStatus } from './core.js'

export interface TaskView {
  readonly id: string
  readonly title: string
  readonly status: TopicStatus
  readonly source: string
  readonly chatName: string
  readonly botId: string
  readonly botName: string
  readonly updatedAtMs: number
  readonly turnCount: number
  readonly topic?: ChatTopicView
  readonly questions: PendingUserQuestionView[]
  readonly approvals: PendingToolApprovalView[]
}

export interface TaskQuery {
  readonly view: 'board' | 'list'
  readonly source?: string
  readonly botId?: string
  readonly q?: string
  readonly selectedId?: string
  readonly status?: TopicStatus
  readonly limit: number
  readonly offset?: number
  readonly waitingOffset?: number
  readonly activeOffset?: number
  readonly doneOffset?: number
}

export interface TasksPayload {
  readonly tasks: TaskView[]
  readonly selectedTask?: TaskView
  readonly counts: Record<TopicStatus, number>
  readonly waitingTotal: number
  readonly sources: { value: string; label: string }[]
  readonly bots: { id: string; name: string }[]
}
