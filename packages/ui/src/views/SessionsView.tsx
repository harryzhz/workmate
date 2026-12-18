import { useEffect, useMemo, useState } from 'react'
import {
  Button,
  IconCloseOutlineRegular,
  StateDot,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { CollabTaskDrawer } from '../components/CollabTaskDrawer.js'
import {
  Avatar,
  CountSegmentedSwitch,
  FilterTabs,
  ListFilterBar,
  OverflowMenu,
  resolveEffectiveBotId,
} from '../components/fields.js'
import { resolveRuntimeDisplayName } from '../components/options.js'
import { resolveNativeModelLabel } from '../components/TriageConfigFields.js'
import { fetchBridgeCollabTasks, fetchBridgeTopics, formatDuration, formatTime } from '../state.js'
import type {
  AuditEvent,
  AuditEventKind,
  BotRecord,
  ChatTopicView,
  CollabTaskSummary,
  CollabTeamConfig,
  ModelGroup,
  RuntimeOption,
  SessionBinding,
  TriageSession,
} from '../types.js'
import {
  collectUniqueTaskAvatars,
  filterCollabTaskList,
} from './collab-task-timeline-model.js'
import { formatCompactTokens } from './dreaming-history-model.js'
import { eventTag } from './OverviewView.js'
import { TopicsListPanel, filterTopicItems, topicStatusTag } from './TopicsListPanel.js'

type Pane = 'sessions' | 'events'
export type SessionFilter = 'all' | 'chat' | 'topics' | 'collab' | 'triage'
export type EventFilter = 'all' | AuditEventKind

export interface SessionsNavIntent {
  readonly filter: 'chat' | 'topics' | 'collab' | 'triage'
  readonly teamId?: string
  readonly seq: number
}

export type UnifiedSessionRow =
  | { readonly kind: 'chat'; readonly lastActivityMs: number; readonly binding: SessionBinding }
  | { readonly kind: 'triage'; readonly lastActivityMs: number; readonly triage: TriageSession }

export const EVENT_FILTERS: ReadonlyArray<{ value: EventFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'triage', label: '分流' },
  { value: 'reply', label: '回复' },
  { value: 'inbound', label: '收到' },
  { value: 'silent_skip', label: '静默' },
  { value: 'error', label: '异常' },
]

export function mergeSessionRows(
  bindings: readonly SessionBinding[],
  filter: SessionFilter,
  triageSessions: readonly TriageSession[] = [],
): UnifiedSessionRow[] {
  const rows: UnifiedSessionRow[] = []
  if (filter === 'all' || filter === 'chat') {
    for (const binding of bindings) {
      rows.push({ kind: 'chat', lastActivityMs: binding.lastActivityMs, binding })
    }
  }
  if (filter === 'all' || filter === 'triage') {
    for (const triage of triageSessions) {
      rows.push({ kind: 'triage', lastActivityMs: triage.lastActivityMs, triage })
    }
  }
  return rows.sort((a, b) => b.lastActivityMs - a.lastActivityMs)
}

export function filterSessionRows(
  rows: readonly UnifiedSessionRow[],
  query: string,
): UnifiedSessionRow[] {
  const q = query.trim().toLowerCase()
  if (!q) return [...rows]
  return rows.filter((row) => {
    if (row.kind === 'chat') {
      const b = row.binding
      const isP2p = b.chatType === 'p2p' || b.trigger === 'p2p'
      return (
        (b.chatName ?? '').toLowerCase().includes(q) ||
        (b.userName ?? '').toLowerCase().includes(q) ||
        (isP2p && '私聊'.includes(q)) ||
        b.chatId.toLowerCase().includes(q) ||
        b.workspaceName.toLowerCase().includes(q) ||
        (b.botName ?? '').toLowerCase().includes(q) ||
        b.botId.toLowerCase().includes(q) ||
        (b.listenerName ?? '').toLowerCase().includes(q)
      )
    }
    const t = row.triage
    return (
      (t.chatName ?? '').toLowerCase().includes(q) ||
      t.chatId.toLowerCase().includes(q) ||
      (t.senderName ?? '').toLowerCase().includes(q) ||
      t.reason.toLowerCase().includes(q) ||
      (t.errorCode ?? '').toLowerCase().includes(q) ||
      (t.errorMessage ?? '').toLowerCase().includes(q) ||
      (t.botName ?? '').toLowerCase().includes(q) ||
      t.botId.toLowerCase().includes(q) ||
      (t.listenerName ?? '').toLowerCase().includes(q)
    )
  })
}

export function countAuditEventsByKind(
  events: readonly AuditEvent[],
): Partial<Record<AuditEventKind, number>> {
  const counts: Partial<Record<AuditEventKind, number>> = {}
  for (const e of events) {
    counts[e.kind] = (counts[e.kind] ?? 0) + 1
  }
  return counts
}

export function filterAuditEvents(
  events: readonly AuditEvent[],
  botId: string,
  kind: EventFilter,
  query: string,
): AuditEvent[] {
  const q = query.trim().toLowerCase()
  return events.filter((e) => {
    if (botId && e.botId !== botId) return false
    if (kind !== 'all' && e.kind !== kind) return false
    if (!q) return true
    return (
      e.summary.toLowerCase().includes(q) ||
      (e.chatName ?? '').toLowerCase().includes(q) ||
      (e.chatId ?? '').toLowerCase().includes(q) ||
      (e.botName ?? '').toLowerCase().includes(q) ||
      e.botId.toLowerCase().includes(q)
    )
  })
}

function triageActionTag(t: TriageSession) {
  if (t.fallback) return <Tag tone="warning">回退</Tag>
  if (t.action === 'silent') return <Tag tone="neutral">静默</Tag>
  if (t.action === 'quick_reply') return <Tag tone="success">快回</Tag>
  return <Tag tone="info">转交</Tag>
}

export function SessionsView({
  bindings,
  topics = [],
  topicsLoaded = true,
  collabTasks = [],
  collabTasksLoaded = true,
  collabTeams = [],
  triageSessions = [],
  events,
  bots = [],
  runtimes,
  models = [],
  navIntent,
  onOpen,
  onUnbind,
  onDeleteTriageSession,
  onClearTriageSessions,
  onRotateViewerSecret,
  onToast,
}: {
  bindings: readonly SessionBinding[]
  topics?: readonly ChatTopicView[]
  topicsLoaded?: boolean
  collabTasks?: readonly CollabTaskSummary[]
  collabTasksLoaded?: boolean
  collabTeams?: readonly CollabTeamConfig[]
  triageSessions?: readonly TriageSession[]
  events: readonly AuditEvent[]
  bots?: readonly BotRecord[]
  runtimes: readonly RuntimeOption[]
  models?: readonly ModelGroup[]
  navIntent?: SessionsNavIntent | null
  onOpen: (sessionId: string) => void
  onUnbind: (binding: SessionBinding) => void
  onDeleteTriageSession?: (session: TriageSession) => void
  onClearTriageSessions?: () => void
  onRotateViewerSecret?: () => void
  onToast?: (text: string, ok?: boolean) => void
}) {
  const [pane, setPane] = useState<Pane>('sessions')
  const [sessionFilter, setSessionFilter] = useState<SessionFilter>(
    () => navIntent?.filter ?? 'chat',
  )
  const [teamFilterId, setTeamFilterId] = useState(() => navIntent?.teamId ?? '')
  const [activeTaskKey, setActiveTaskKey] = useState<string | null>(null)
  const [kind, setKind] = useState<EventFilter>('all')
  const [botId, setBotId] = useState('')
  const [query, setQuery] = useState('')
  const effectiveBotId = resolveEffectiveBotId(botId, bots)

  useEffect(() => {
    if (!collabTasksLoaded) {
      void fetchBridgeCollabTasks(false).catch(() => {})
    }
  }, [collabTasksLoaded])

  useEffect(() => {
    if (!topicsLoaded) {
      void fetchBridgeTopics(false).catch(() => {})
    }
  }, [topicsLoaded])

  useEffect(() => {
    if (!navIntent) return
    setPane('sessions')
    setSessionFilter(navIntent.filter)
    setTeamFilterId(navIntent.teamId ?? '')
    setQuery('')
    if (navIntent.filter === 'collab') {
      void fetchBridgeCollabTasks(true).catch(() => {})
    } else if (navIntent.filter === 'topics') {
      void fetchBridgeTopics(true).catch(() => {})
    }
  }, [navIntent?.seq])

  const botBindings = useMemo(
    () => (effectiveBotId ? bindings.filter((b) => b.botId === effectiveBotId) : bindings),
    [bindings, effectiveBotId],
  )
  const scopedTopics = useMemo(
    () => filterTopicItems(topics, { botId: effectiveBotId }),
    [topics, effectiveBotId],
  )
  const topicBySessionId = useMemo(() => {
    const map = new Map<string, ChatTopicView>()
    for (const topic of topics) {
      if (topic.latestSessionId && !map.has(topic.latestSessionId)) {
        map.set(topic.latestSessionId, topic)
      }
    }
    return map
  }, [topics])
  const botTriageSessions = useMemo(
    () => (effectiveBotId ? triageSessions.filter((t) => t.botId === effectiveBotId) : triageSessions),
    [triageSessions, effectiveBotId],
  )
  const scopedCollabTasks = useMemo(
    () =>
      filterCollabTaskList(collabTasks, {
        botId: effectiveBotId,
        teamId: teamFilterId,
      }),
    [collabTasks, effectiveBotId, teamFilterId],
  )
  const visibleCollabTasks = useMemo(
    () =>
      filterCollabTaskList(scopedCollabTasks, {
        query,
      }),
    [scopedCollabTasks, query],
  )
  const botEvents = useMemo(
    () => (effectiveBotId ? events.filter((e) => e.botId === effectiveBotId) : events),
    [events, effectiveBotId],
  )

  const eventCounts = useMemo(() => countAuditEventsByKind(botEvents), [botEvents])

  const filteredEvents = useMemo(
    () => filterAuditEvents(botEvents, '', kind, query),
    [botEvents, kind, query],
  )
  const visibleSessions = useMemo(
    () => filterSessionRows(mergeSessionRows(botBindings, sessionFilter, botTriageSessions), query),
    [botBindings, sessionFilter, botTriageSessions, query],
  )
  const activeTeamName = useMemo(() => {
    if (!teamFilterId) return ''
    return (
      collabTeams.find((t) => t.id === teamFilterId)?.name ||
      collabTasks.find((t) => t.teamId === teamFilterId)?.teamName ||
      teamFilterId
    )
  }, [teamFilterId, collabTeams, collabTasks])
  const hasFilter = Boolean(effectiveBotId || query.trim())
  const hasCollabFilter = Boolean(effectiveBotId || teamFilterId || query.trim())

  const emptySessionText = hasFilter
    ? '没有匹配的会话'
    : sessionFilter === 'chat'
      ? '暂无活跃对话会话'
      : sessionFilter === 'triage'
        ? '暂无智能分流会话。开启智能分流并收到群消息后，每次分流判断过程会完整记录在这里'
        : '暂无会话'

  const emptyCollabText =
    !collabTasksLoaded && collabTasks.length === 0
      ? '正在加载协作任务…'
      : hasCollabFilter
        ? '没有匹配的协作任务'
        : '暂无协作任务记录。开启群聊多智能体协作并发生交棒、问询或同话题多位成员协作后，任务将自动聚合展示在这里'

  const searchPlaceholder =
    pane === 'events'
      ? '搜索日志内容、群聊或数字伙伴'
      : sessionFilter === 'topics'
        ? '搜索话题标题、群聊或参与成员'
        : sessionFilter === 'collab'
          ? '搜索任务标题、小队、群聊或参与成员'
          : sessionFilter === 'triage'
            ? '搜索群聊、成员、分流原因或数字伙伴'
            : '搜索群聊、工作区或数字伙伴'

  return (
    <>
      <div className="fb-view-bar">
        <CountSegmentedSwitch
          label="会话与日志"
          value={pane}
          options={[
            { value: 'sessions', label: '会话', count: botBindings.length },
            { value: 'events', label: '运行日志' },
          ]}
          onChange={(next) => {
            setPane(next)
            setQuery('')
          }}
        />
        {pane === 'sessions' ? (
          <div className="fb-view-bar-right">
            <FilterTabs
              label="会话类型筛选"
              value={sessionFilter}
              options={[
                { value: 'chat', label: '对话', count: botBindings.length },
                { value: 'topics', label: '话题', count: scopedTopics.length },
                { value: 'collab', label: '协作任务', count: scopedCollabTasks.length },
                { value: 'triage', label: '智能分流', count: botTriageSessions.length },
              ]}
              onChange={(next) => {
                setSessionFilter(next)
                setQuery('')
                if (next === 'topics') {
                  void fetchBridgeTopics(false).catch(() => {})
                }
              }}
            />
            {sessionFilter === 'collab' && teamFilterId && (
              <button
                type="button"
                className="fb-ct-team-chip"
                title={`当前仅看小队「${activeTeamName}」，点击清除筛选`}
                onClick={() => setTeamFilterId('')}
              >
                <span className="fb-ct-team-chip-label">{activeTeamName}</span>
                <IconCloseOutlineRegular size={11} />
              </button>
            )}
            {sessionFilter === 'triage' && triageSessions.length > 0 && onClearTriageSessions && (
              <Button size="sm" variant="ghost" onClick={onClearTriageSessions}>
                清空记录
              </Button>
            )}
            {sessionFilter === 'chat' && onRotateViewerSecret && (
              <Button size="sm" variant="ghost" onClick={onRotateViewerSecret}>
                重置只读链接
              </Button>
            )}
          </div>
        ) : (
          <FilterTabs
            label="运行日志事件筛选"
            value={kind}
            options={EVENT_FILTERS.map((opt) => ({
              value: opt.value,
              label: opt.label,
              count: opt.value === 'all' ? botEvents.length : (eventCounts[opt.value] ?? 0),
            }))}
            onChange={setKind}
          />
        )}
      </div>

      <ListFilterBar
        query={query}
        onQueryChange={setQuery}
        searchPlaceholder={searchPlaceholder}
        bots={bots}
        botId={effectiveBotId}
        onBotIdChange={setBotId}
      />

      {pane === 'sessions' && sessionFilter === 'topics' ? (
        <TopicsListPanel
          topics={topics}
          loaded={topicsLoaded}
          effectiveBotId={effectiveBotId}
          query={query}
          onOpen={onOpen}
          onToast={onToast}
        />
      ) : pane === 'sessions' && sessionFilter === 'collab' ? (
        <div className="fb-card fb-list">
          {visibleCollabTasks.length === 0 && <div className="fb-empty">{emptyCollabText}</div>}
          {visibleCollabTasks.map((task) => {
            const uniqueAvatars = collectUniqueTaskAvatars(task.participants)
            const runningText =
              task.status === 'running'
                ? task.runningBotNames.length > 0
                  ? `${task.runningBotNames.join('、')}执行中`
                  : '执行中'
                : ''
            const metaParts = [
              task.teamName || task.chatName,
              `${uniqueAvatars.length} 位成员`,
              task.handoffCount > 0 ? `${task.handoffCount} 次交棒` : null,
              task.askCount > 0 ? `${task.askCount} 次问询` : null,
              task.execDurationMs > 0 ? `执行 ${formatDuration(task.execDurationMs)}` : null,
              task.totalTokens > 0 ? `${formatCompactTokens(task.totalTokens)} tokens` : null,
            ].filter(Boolean)
            const metaTooltip = [
              ...metaParts,
              task.wallSpanMs > 0 ? `任务跨度 ${formatDuration(task.wallSpanMs)}` : null,
            ]
              .filter(Boolean)
              .join(' · ')

            return (
              <div key={task.taskKey} className="fb-item">
                <div className="fb-item-main">
                  <div className="fb-item-title">
                    <span title={task.title}>{task.title}</span>
                    {runningText && (
                      <span className="fb-ct-task-status">
                        <StateDot state="ongoing" />
                        <span>{runningText}</span>
                      </span>
                    )}
                    {task.hasError && <Tag tone="danger">异常</Tag>}
                  </div>
                  <div className="fb-item-meta fb-num" title={metaTooltip}>
                    {metaParts.join(' · ')}
                  </div>
                </div>
                {uniqueAvatars.length > 0 && (
                  <div className="fb-avatar-stack">
                    {uniqueAvatars.slice(0, 4).map((m) => (
                      <Avatar
                        key={m.botId}
                        src={m.avatarUrl}
                        name={m.botName}
                        kind="bot"
                        size="chip"
                      />
                    ))}
                    {uniqueAvatars.length > 4 && (
                      <span className="fb-avatar-stack-more">+{uniqueAvatars.length - 4}</span>
                    )}
                  </div>
                )}
                <span className="fb-item-time">{formatTime(task.lastActivityMs)}</span>
                <div className="fb-item-side">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setActiveTaskKey(task.taskKey)}
                  >
                    查看
                  </Button>
                </div>
              </div>
            )
          })}
        </div>
      ) : pane === 'sessions' ? (
        <div className="fb-card fb-list">
          {visibleSessions.length === 0 && <div className="fb-empty">{emptySessionText}</div>}
          {visibleSessions.map((row) => {
            if (row.kind === 'chat') {
              const b = row.binding
              const runtimeLabel = resolveRuntimeDisplayName(b.agentPreset, runtimes, b.runtimeProfileId)
              const isP2p = b.chatType === 'p2p' || b.trigger === 'p2p'
              const sessionChatLabel = isP2p
                ? b.userName
                  ? `私聊 · ${b.userName}`
                  : '私聊'
                : b.chatName || b.chatId
              const linkedTopic = !isP2p ? topicBySessionId.get(b.sessionId) : undefined
              const rowTitle = linkedTopic?.title || sessionChatLabel
              return (
                <div key={`chat:${b.routeKey}`} className="fb-item">
                  <div className="fb-item-main">
                    <div className="fb-item-title">
                      <span title={rowTitle}>{rowTitle}</span>
                      {linkedTopic && topicStatusTag(linkedTopic.status)}
                    </div>
                    <div className="fb-item-meta">
                      {linkedTopic ? `${sessionChatLabel} · ` : ''}
                      {runtimeLabel} · 工作区 {b.workspaceName} ·{' '}
                      {b.listenerName ? `监听「${b.listenerName}」` : b.botName ?? b.botId}
                    </div>
                  </div>
                  <span className="fb-item-time">{formatTime(b.lastActivityMs)}</span>
                  <div className="fb-item-side">
                    <Button size="sm" variant="outline" onClick={() => onOpen(b.sessionId)}>
                      打开
                    </Button>
                    <OverflowMenu
                      label="会话更多操作"
                      items={[
                        {
                          id: 'copy',
                          label: '复制会话 ID',
                          onSelect: () => void navigator.clipboard?.writeText(b.sessionId),
                        },
                        {
                          id: 'unbind',
                          label: '结束并归档',
                          danger: true,
                          onSelect: () => onUnbind(b),
                        },
                      ]}
                    />
                  </div>
                </div>
              )
            }

            const t = row.triage
            const modelLabel = t.model
              ? resolveNativeModelLabel(t.provider ?? '', t.model, models)
              : ''
            const errorTag =
              t.fallback && (t.errorCode || t.errorMessage)
                ? `[${t.errorCode ?? 'error'}${t.errorMessage ? `: ${t.errorMessage}` : ''}]`
                : null
            const metaText = [
              t.botName || t.botId,
              t.listenerName ? `监听「${t.listenerName}」` : null,
              t.senderName || null,
              modelLabel || null,
              t.durationMs ? formatDuration(t.durationMs) : null,
              errorTag || t.reason || null,
            ]
              .filter(Boolean)
              .join(' · ')

            return (
              <div key={`triage:${t.sessionId}`} className="fb-item">
                <div className="fb-item-main">
                  <div className="fb-item-title">
                    <span>{t.chatName || t.chatId}</span>
                    {triageActionTag(t)}
                  </div>
                  <div className="fb-item-meta" title={errorTag ? `${t.reason} ${errorTag}` : t.reason || metaText}>
                    {metaText}
                  </div>
                </div>
                <span className="fb-item-time">{formatTime(t.lastActivityMs)}</span>
                <div className="fb-item-side">
                  <Button size="sm" variant="outline" onClick={() => onOpen(t.sessionId)}>
                    查看
                  </Button>
                  <OverflowMenu
                    label="分流会话更多操作"
                    items={[
                      ...(t.handoffSessionId
                        ? [
                            {
                              id: 'open-handoff',
                              label: '打开转交的主会话',
                              onSelect: () => onOpen(t.handoffSessionId!),
                            },
                          ]
                        : []),
                      {
                        id: 'copy',
                        label: '复制会话 ID',
                        onSelect: () => void navigator.clipboard?.writeText(t.sessionId),
                      },
                      ...(onDeleteTriageSession
                        ? [
                            { type: 'separator' as const, id: 'sep' },
                            {
                              id: 'delete',
                              label: '移除记录',
                              danger: true,
                              onSelect: () => onDeleteTriageSession(t),
                            },
                          ]
                        : []),
                    ]}
                  />
                </div>
              </div>
            )
          })}
        </div>
      ) : (
        <div className="fb-card fb-list">
          {filteredEvents.length === 0 && (
            <div className="fb-empty">
              {hasFilter || kind !== 'all' ? '没有匹配的日志' : '暂无日志'}
            </div>
          )}
          {filteredEvents.map((e) => (
            <div key={e.id} className="fb-item">
              {eventTag(e.kind)}
              <div className="fb-item-main">
                <div className="fb-item-title">
                  <span title={e.summary}>{e.summary}</span>
                </div>
                <div className="fb-item-meta">
                  {[
                    e.botName ?? e.botId,
                    e.chatName,
                    e.durationMs !== undefined ? formatDuration(e.durationMs) : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </div>
              </div>
              <span className="fb-item-time">{formatTime(e.timestampMs)}</span>
              {e.sessionId && (
                <Button size="sm" variant="ghost" onClick={() => onOpen(e.sessionId!)}>
                  查看
                </Button>
              )}
            </div>
          ))}
        </div>
      )}

      <CollabTaskDrawer
        taskKey={activeTaskKey}
        runtimes={runtimes}
        models={models}
        onClose={() => setActiveTaskKey(null)}
        onOpenFullSession={onOpen}
        onToast={onToast}
      />
    </>
  )
}
