import {
  Button,
  IconCheckCircleOutlineRegular,
  IconChevronRightOutlineRegular,
  IconClockOutlineRegular,
  IconRefreshOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { TaskDetailDrawer } from '../components/TaskDetailDrawer.js'
import { CountSegmentedSwitch, FilterTabs, ListFilterBar, SelectMenu } from '../components/fields.js'
import { formatTime } from '../state.js'
import type { TaskQuery, TaskView, TopicStatus } from '../types.js'
import { TASK_EXCEPTIONS, TASK_FILTERS, TASK_LABELS, TASK_STATES, taskActivity, taskTotal, taskUpdateTime } from './task-model.js'
import { useTasks } from './use-tasks.js'

type TaskPage = ReturnType<typeof useTasks>

function TaskStatus({ status }: { status: TopicStatus }) {
  return (
    <span className="fb-task-state" data-state={status}>
      {status === 'waiting' && <IconClockOutlineRegular size={16} />}
      {status === 'active' && <span aria-hidden="true" className="fb-task-active" />}
      {status === 'done' && <IconCheckCircleOutlineRegular size={16} />}
      {TASK_LABELS[status]}
    </span>
  )
}

function TaskItem({ task, page }: { task: TaskView; page: TaskPage }) {
  const hint = taskActivity(task)
  const showHint = task.questions.length + task.approvals.length > 0 ||
    (task.status === 'active' && !!task.topic?.statusReason && task.topic.statusReason !== 'running')
  const time = (
    <time title={new Date(task.updatedAtMs).toLocaleString()} dateTime={new Date(task.updatedAtMs).toISOString()}>
      {taskUpdateTime(task.updatedAtMs, page.snapshot!.at)}
    </time>
  )
  const title = <span className="fb-task-title" title={task.title}>{task.title}</span>
  const activity = hint && <span className="fb-task-hint" data-pending={task.status === 'waiting' || undefined}>{hint}</span>
  const meta = [task.chatName, task.botName].filter(Boolean).join(' · ')
  if (page.query.view === 'list') {
    return (
      <button type="button" className="fb-task-row" onClick={() => page.setSelected(task)}>
        <span className="fb-task-name">{title}{showHint && activity}</span>
        <TaskStatus status={task.status} />
        <span className="fb-task-source" title={task.chatName}>{task.chatName}</span>
        <span className="fb-task-bot" title={task.botName}>{task.botName}</span>
        {time}
        <IconChevronRightOutlineRegular size={14} />
      </button>
    )
  }
  return (
    <button type="button" className="fb-task-card" onClick={() => page.setSelected(task)}>
      {title}
      <span className="fb-task-meta" title={meta}>{meta}</span>
      <span className="fb-task-foot">{activity}{time}</span>
    </button>
  )
}

function TaskPager({ page, status }: { page: TaskPage; status?: (typeof TASK_STATES)[number] }) {
  const { query, paginate, snapshot } = page
  const total = taskTotal(snapshot!.data.counts, status ?? query.status)
  if (total <= query.limit) return null
  const key = status ? `${status}Offset` as const : 'offset'
  const offset = query[key] ?? 0
  const move = (delta: number) => paginate({ [key]: offset + delta * query.limit })
  return (
    <nav className="fb-task-pager" aria-label={`${status ? TASK_LABELS[status] : '任务列表'}分页`}>
      <Button variant="ghost" size="sm" disabled={!offset} onClick={() => move(-1)}>上一页</Button>
      <span>{1 + offset / query.limit} / {Math.ceil(total / query.limit)}</span>
      <Button variant="ghost" size="sm" disabled={offset + query.limit >= total} onClick={() => move(1)}>下一页</Button>
    </nav>
  )
}

function TaskResults({ page }: { page: TaskPage }) {
  const { query, snapshot, error } = page
  if (error) return <div className="fb-empty" role="alert">任务加载失败，请刷新重试。{error}</div>
  if (!snapshot || snapshot.query !== query) return <div className="fb-empty">正在加载任务…</div>
  const { tasks, counts } = snapshot.data
  const filtered = query.q || query.botId || query.source || query.status
  const empty = filtered ? '没有匹配的任务' : '暂无任务'
  if (query.view === 'list') {
    if (!tasks.length) return <div className="fb-empty">{empty}</div>
    return (
      <>
        <div className="fb-task-table">
          <div className="fb-task-row" aria-hidden="true">
            <span>任务</span><span>状态</span><span>来源</span><span>数字伙伴</span><span>最近更新</span>
          </div>
          {tasks.map(task => <TaskItem key={task.id} task={task} page={page} />)}
        </div>
        <TaskPager page={page} />
      </>
    )
  }
  return (
    <div className="fb-task-board">
      {TASK_STATES.map(status => (
        <section key={status} aria-label={TASK_LABELS[status]}>
          <h2><TaskStatus status={status} /><span className="fb-tab-count">{counts[status]}</span></h2>
          {!counts[status] && <div className="fb-empty">{empty}</div>}
          {tasks.filter(task => task.status === status).map(task => <TaskItem key={task.id} page={page} task={task} />)}
          <TaskPager page={page} status={status} />
        </section>
      ))}
    </div>
  )
}

function TaskToolbar({ page }: { page: TaskPage }) {
  const { query, snapshot, filter, search, setSearch } = page
  const { bots, sources, counts } = snapshot?.data ?? {}
  const list = query.view === 'list'
  const statuses = list ? TASK_FILTERS : TASK_EXCEPTIONS
  return (
    <>
      <div className="fb-view-bar">
        <CountSegmentedSwitch<TaskQuery['view']>
          label="任务视图"
          value={query.view}
          options={[{ value: 'board', label: '任务状态' }, { value: 'list', label: '列表' }]}
          onChange={view => filter({ view })}
        />
        <div className="fb-view-bar-right" data-list={list || undefined}>
          <FilterTabs<TopicStatus | 'all'>
            label={list ? '任务状态筛选' : '查看其他任务'}
            value={query.status ?? 'all'}
            options={[
              ...(list ? [{ value: 'all' as const, label: '全部', count: counts && taskTotal(counts) }] : []),
              ...statuses.map(value => ({ value, label: TASK_LABELS[value], count: counts && taskTotal(counts, value) })),
            ]}
            onChange={status => filter({ view: 'list', status: status === 'all' ? undefined : status })}
          />
        </div>
      </div>
      <ListFilterBar
        query={search}
        onQueryChange={setSearch}
        searchPlaceholder="搜索任务、来源或数字伙伴"
        bots={bots}
        botId={query.botId}
        onBotIdChange={botId => filter({ botId })}
        extra={
          <SelectMenu
            value={query.source ?? ''}
            options={[{ value: '', label: '全部来源' }, ...(sources ?? [])]}
            onChange={source => filter({ source })}
            searchPlaceholder={sources && sources.length > 8 ? '搜索来源' : undefined}
            maxVisibleRows={9}
          />
        }
      />
    </>
  )
}

export function TasksView({ revision, onOpenSession, onToast }: {
  revision: number
  onOpenSession: (sessionId: string) => void
  onToast: (text: string, ok?: boolean) => void
}) {
  const page = useTasks(revision)
  return (
    <>
      <header className="fb-header">
        <h1 className="fb-title">任务</h1>
        <div className="fb-actions">
          {page.snapshot && <span className="fb-item-time">{formatTime(page.snapshot.at)} 更新</span>}
          <Button variant="ghost" size="sm" icon={<IconRefreshOutlineRegular size={15} />} onClick={page.refresh}>
            刷新
          </Button>
        </div>
      </header>
      <div className="fb-tasks">
        <TaskToolbar page={page} />
        <TaskResults page={page} />
      </div>
      <TaskDetailDrawer
        task={page.selected}
        onClose={() => page.setSelected(null)}
        onOpenSession={onOpenSession}
        onRefresh={page.refresh}
        onToast={onToast}
      />
    </>
  )
}
