import { useMemo, useState } from 'react'
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import { bridgeApi } from '../api.js'
import { FilterTabs, OverflowMenu } from '../components/fields.js'
import { fetchBridgeTopics, formatTime } from '../state.js'
import type { ChatTopicView, TopicStatus } from '../types.js'

export type TopicStatusFilter = 'all' | TopicStatus

export function filterTopicItems(
  topics: readonly ChatTopicView[],
  options: {
    readonly botId?: string
    readonly status?: TopicStatusFilter
    readonly query?: string
  },
): ChatTopicView[] {
  const botId = options.botId?.trim() ?? ''
  const status = options.status ?? 'all'
  const q = (options.query ?? '').trim().toLowerCase()
  return topics.filter((topic) => {
    if (botId && topic.ownerBotId !== botId && topic.lastActorBotId !== botId) return false
    if (status !== 'all' && topic.status !== status) return false
    if (!q) return true
    return (
      topic.title.toLowerCase().includes(q) ||
      topic.chatName.toLowerCase().includes(q) ||
      topic.ownerBotName.toLowerCase().includes(q) ||
      (topic.lastActorName ?? '').toLowerCase().includes(q) ||
      (topic.creatorName ?? '').toLowerCase().includes(q)
    )
  })
}

export function computeTopicStatusCounts(topics: readonly ChatTopicView[]): {
  readonly all: number
  readonly active: number
  readonly waiting: number
  readonly done: number
} {
  let active = 0
  let waiting = 0
  let done = 0
  for (const t of topics) {
    if (t.status === 'active') active += 1
    else if (t.status === 'waiting') waiting += 1
    else if (t.status === 'done') done += 1
  }
  return { all: topics.length, active, waiting, done }
}

export function topicStatusTag(status: TopicStatus) {
  if (status === 'waiting') return <Tag tone="warning">待确认</Tag>
  if (status === 'done') return <Tag tone="success">已完成</Tag>
  return <Tag tone="info">进行中</Tag>
}

export function topicActionTarget(topic: ChatTopicView) {
  return { chatId: topic.chatId, topicAnchor: topic.topicAnchor, botId: topic.ownerBotId }
}

export function TopicTitleEditor({
  editingTitle,
  isBusy,
  onEditingTitleChange,
  onSubmitRename,
  onCancelRename,
}: {
  readonly editingTitle: string
  readonly isBusy: boolean
  readonly onEditingTitleChange: (title: string) => void
  readonly onSubmitRename: () => void
  readonly onCancelRename: () => void
}) {
  return (
    <div className="fb-topic-rename-row">
      <input
        aria-label="话题标题"
        className="fb-topic-rename-input"
        value={editingTitle}
        autoFocus
        disabled={isBusy}
        onChange={(e) => onEditingTitleChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return
          if (e.key === 'Enter') {
            e.preventDefault()
            onSubmitRename()
          } else if (e.key === 'Escape') {
            e.preventDefault()
            onCancelRename()
          }
        }}
      />
      <Button size="sm" variant="outline" disabled={isBusy} onClick={onSubmitRename}>
        保存
      </Button>
      <Button size="sm" variant="ghost" disabled={isBusy} onClick={onCancelRename}>
        取消
      </Button>
    </div>
  )
}

function TopicListRow({
  topic,
  isEditing,
  editingTitle,
  isBusy,
  onStartRename,
  onEditingTitleChange,
  onCancelRename,
  onSubmitRename,
  onToggleStatus,
  onOpen,
}: {
  readonly topic: ChatTopicView
  readonly isEditing: boolean
  readonly editingTitle: string
  readonly isBusy: boolean
  readonly onStartRename: () => void
  readonly onEditingTitleChange: (next: string) => void
  readonly onCancelRename: () => void
  readonly onSubmitRename: () => void
  readonly onToggleStatus: () => void
  readonly onOpen: (sessionId: string) => void
}) {
  const actorLabel = topic.lastActorName || topic.ownerBotName || topic.creatorName
  const metaParts = [
    topic.chatName,
    actorLabel,
    topic.turnCount > 0 ? `${topic.turnCount} 轮` : null,
  ].filter(Boolean)

  return (
    <div className="fb-item">
      <div className="fb-item-main">
        {isEditing ? (
          <TopicTitleEditor
            editingTitle={editingTitle}
            isBusy={isBusy}
            onEditingTitleChange={onEditingTitleChange}
            onSubmitRename={onSubmitRename}
            onCancelRename={onCancelRename}
          />
        ) : (
          <div className="fb-item-title">
            <span title={topic.title || '未命名话题'}>{topic.title || '未命名话题'}</span>
            {topicStatusTag(topic.status)}
          </div>
        )}
        <div className="fb-item-meta fb-num">{metaParts.join(' · ')}</div>
      </div>
      <span className="fb-item-time">{formatTime(topic.updatedAtMs)}</span>
      <div className="fb-item-side">
        {topic.latestSessionId ? (
          <Button size="sm" variant="outline" onClick={() => onOpen(topic.latestSessionId!)}>
            打开
          </Button>
        ) : (
          <Button size="sm" variant="outline" disabled={isBusy} onClick={onToggleStatus}>
            {topic.status === 'done' ? '重开' : '结单'}
          </Button>
        )}
        <OverflowMenu
          label="话题更多操作"
          items={[
            { id: 'rename', label: '重命名', onSelect: onStartRename },
            {
              id: 'toggle-status',
              label: topic.status === 'done' ? '重新打开' : '标记已完成',
              onSelect: onToggleStatus,
            },
            ...(topic.latestSessionId
              ? [
                  {
                    id: 'open-session',
                    label: '打开关联会话',
                    onSelect: () => onOpen(topic.latestSessionId!),
                  },
                ]
              : []),
          ]}
        />
      </div>
    </div>
  )
}

function resolveTopicEmptyText(loaded: boolean, total: number, hasFilter: boolean): string {
  if (!loaded && total === 0) return '正在加载群聊话题…'
  if (hasFilter) return '没有匹配的话题'
  return '暂无群聊话题记录。在群聊话题模式下对话后，话题将自动归档并在此统一管理'
}

export function TopicsListPanel({
  topics,
  loaded,
  effectiveBotId,
  query,
  onOpen,
  onToast,
}: {
  readonly topics: readonly ChatTopicView[]
  readonly loaded: boolean
  readonly effectiveBotId: string
  readonly query: string
  readonly onOpen: (sessionId: string) => void
  readonly onToast?: (text: string, ok?: boolean) => void
}) {
  const [statusFilter, setStatusFilter] = useState<TopicStatusFilter>('all')
  const [editingKey, setEditingKey] = useState<string | null>(null)
  const [editingTitle, setEditingTitle] = useState('')
  const [busyKey, setBusyKey] = useState<string | null>(null)

  const botScoped = useMemo(
    () => filterTopicItems(topics, { botId: effectiveBotId }),
    [topics, effectiveBotId],
  )
  const statusCounts = useMemo(() => computeTopicStatusCounts(botScoped), [botScoped])

  const visible = useMemo(
    () => filterTopicItems(botScoped, { status: statusFilter, query }),
    [botScoped, statusFilter, query],
  )

  const hasFilter = Boolean(effectiveBotId || statusFilter !== 'all' || query.trim())
  const emptyText = resolveTopicEmptyText(loaded, topics.length, hasFilter)

  const submitRename = async (topic: ChatTopicView) => {
    const clean = editingTitle.trim()
    const key = `${topic.chatId}:${topic.topicAnchor}`
    if (!clean || clean === topic.title) {
      setEditingKey(null)
      return
    }
    setBusyKey(key)
    try {
      await bridgeApi.renameTopic({ ...topicActionTarget(topic), title: clean })
      setEditingKey(null)
      await fetchBridgeTopics(true)
      onToast?.('已更新话题标题', true)
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : '更新标题失败', false)
    } finally {
      setBusyKey(null)
    }
  }

  const toggleStatus = async (topic: ChatTopicView) => {
    const key = `${topic.chatId}:${topic.topicAnchor}`
    const nextStatus = topic.status === 'done' ? 'active' : 'done'
    setBusyKey(key)
    try {
      await bridgeApi.setTopicStatus({ ...topicActionTarget(topic), status: nextStatus })
      await fetchBridgeTopics(true)
      onToast?.(nextStatus === 'done' ? '已标记话题为已完成' : '已重新开启话题', true)
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : '切换话题状态失败', false)
    } finally {
      setBusyKey(null)
    }
  }

  return (
    <div className="fb-card fb-list">
      <div className="fb-topic-bar">
        <FilterTabs
          label="话题状态筛选"
          value={statusFilter}
          options={[
            { value: 'all', label: '全部', count: statusCounts.all },
            { value: 'active', label: '进行中', count: statusCounts.active },
            { value: 'waiting', label: '待确认', count: statusCounts.waiting },
            { value: 'done', label: '已完成', count: statusCounts.done },
          ]}
          onChange={setStatusFilter}
        />
      </div>

      {visible.length === 0 && <div className="fb-empty">{emptyText}</div>}
      {visible.map((topic) => {
        const key = `${topic.chatId}:${topic.topicAnchor}`
        return (
          <TopicListRow
            key={key}
            topic={topic}
            isEditing={editingKey === key}
            editingTitle={editingTitle}
            isBusy={busyKey === key}
            onStartRename={() => {
              setEditingKey(key)
              setEditingTitle(topic.title)
            }}
            onEditingTitleChange={setEditingTitle}
            onCancelRename={() => setEditingKey(null)}
            onSubmitRename={() => void submitRename(topic)}
            onToggleStatus={() => void toggleStatus(topic)}
            onOpen={onOpen}
          />
        )
      })}
    </div>
  )
}
