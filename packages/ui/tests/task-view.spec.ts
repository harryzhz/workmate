import { createWindow } from '@mixmark-io/domino'
import { act, createElement, type ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bridgeApi } from '../src/api.js'
import { TaskBadge } from '../src/components/TaskBadge.js'
import type { TaskQuery, TasksPayload, TaskView, TopicStatus } from '../src/types.js'
import { TasksView } from '../src/views/TasksView.js'
import { clampTaskPages, resetTaskPages, taskActivity, taskDeadline } from '../src/views/task-model.js'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Button: ({ size, variant, icon, ...props }: Record<string, unknown>) => createElement('button', props),
  Input: ({ icon, ...props }: Record<string, unknown>) => createElement('input', props),
  Menu: ({ anchor, items, onSelect }: { anchor: ReactNode; items: { id: string }[]; onSelect: (id: string) => void }) =>
    createElement('div', null, anchor, ...items.map(item => createElement('button', {
      key: item.id, onClick: () => onSelect(item.id),
    }, item.id))),
  IconSearchOutlineRegular: () => null,
  IconChevronDownOutlineRegular: () => null,
  IconChevronRightOutlineRegular: () => null,
  IconRefreshOutlineRegular: () => null,
  IconClockOutlineRegular: () => null,
  IconCheckCircleOutlineRegular: () => null,
}))
vi.mock('../src/components/TaskDetailDrawer.js', () => ({
  TaskDetailDrawer: ({ task }: { task?: TaskView }) => task ? createElement('aside', null, task.title) : null,
}))

function task(status: TopicStatus, title: string): TaskView {
  return {
    id: status, status, title, botName: '助手', botId: 'helper', source: 'group:room',
    chatName: '讨论组', turnCount: 3, updatedAtMs: Date.now(), questions: [], approvals: [],
  }
}

const data: TasksPayload = {
  waitingTotal: 7,
  tasks: [task('done', '总结'), task('waiting', '确认范围'), task('active', '整理')],
  counts: { waiting: 1, active: 15, done: 1 },
  sources: [{ value: 'group:room', label: '讨论组' }],
  bots: [{ id: 'helper', name: '助手' }, { id: 'writer', name: '编辑' }],
}
let root: Root
const render = (revision = 0) => act(async () => {
  root.render([
    createElement(TaskBadge, { key: 'badge', wide: true, active: true }),
    createElement(TasksView, { key: 'page', revision, onOpenSession: vi.fn(), onToast: vi.fn() }),
  ])
})
const click = (text: string) => act(async () => {
  Array.from(document.querySelectorAll('button')).find(el => el.textContent?.trim().startsWith(text))!.click()
})
const titles = () => Array.from(document.querySelectorAll('.fb-task-title'), el => el.textContent)
beforeEach(async () => {
  const win = createWindow('<main></main>')
  vi.stubGlobal('window', win)
  vi.stubGlobal('document', win.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  root = createRoot(document.querySelector('main')!)
})
afterEach(async () => {
  await act(async () => root.unmount())
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('Tasks page', () => {
  it('shows ordered lanes, global badge, independent paging and preserves scope across views', async () => {
    const calls = vi.spyOn(bridgeApi, 'tasks').mockResolvedValue(data)
    const cockpit = vi.spyOn(bridgeApi, 'cockpit')
    await render()
    expect(titles()).toEqual(['确认范围', '整理', '总结'])
    expect(document.querySelector('.fb-task-badge')?.textContent).toBe('7')
    await click('下一页')
    expect(calls.mock.lastCall?.[0]).toMatchObject({ view: 'board', activeOffset: 12 })
    await click('group:room')
    await click('helper')
    await click('列表')
    expect(calls.mock.lastCall?.[0]).toMatchObject({ view: 'list', botId: 'helper', source: 'group:room' })
    expect(calls.mock.lastCall?.[0].activeOffset).toBeUndefined()
    expect(titles()).toEqual(data.tasks.map(t => t.title))
    await click('进行中')
    expect(calls.mock.lastCall?.[0].status).toBe('active')
    await click('任务状态')
    expect(calls.mock.lastCall?.[0].status).toBeUndefined()
    expect(cockpit).not.toHaveBeenCalled()
    calls.mockResolvedValue({ ...data, waitingTotal: 0 })
    await click('刷新')
    expect(document.querySelectorAll('.fb-task-badge')).toHaveLength(0)
  })

  it('links exceptions from the three lanes to a paginated list without changing scope or the badge', async () => {
    const counts = { ...data.counts, failed: 2, unverified: 31 }
    const calls = vi.spyOn(bridgeApi, 'tasks').mockImplementation(async query => ({
      ...data, counts,
      tasks: query.status ? [task(query.status, query.status === 'failed' ? '异常任务' : '证据不足')] : data.tasks,
    }))
    await render()
    await click('group:room')
    await click('helper')
    expect(document.querySelectorAll('.fb-task-board section')).toHaveLength(3)
    expect(document.querySelector('.fb-task-badge')?.textContent).toBe('7')
    expect(document.querySelector('.fb-filter-tabs')?.textContent).toBe('异常2待核实31')
    await click('待核实')
    expect(calls.mock.lastCall?.[0]).toMatchObject({
      view: 'list', status: 'unverified', source: 'group:room', botId: 'helper',
    })
    expect(titles()).toEqual(['证据不足'])
    expect(document.querySelector('.fb-filter-tabs')?.textContent).toContain('全部50')
    await click('下一页')
    expect(calls.mock.lastCall?.[0].offset).toBe(30)
    await click('异常')
    expect(calls.mock.lastCall?.[0].status).toBe('failed')
    expect(calls.mock.lastCall?.[0].offset).toBeUndefined()
    expect(titles()).toEqual(['异常任务'])
    await click('任务状态')
    expect(calls.mock.lastCall?.[0].status).toBeUndefined()
    await click('列表')
    expect(calls.mock.lastCall?.[0].status).toBe('failed')
    await click('全部')
    expect(calls.mock.lastCall?.[0].status).toBeUndefined()
    expect(document.querySelector('.fb-task-badge')?.textContent).toBe('7')
  })

  it('discards late snapshots and refreshes a selected task even outside the current page', async () => {
    let finish!: (value: TasksPayload) => void
    const requests = vi.spyOn(bridgeApi, 'tasks').mockResolvedValue(data)
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await render()
    await click('列表')
    expect(requests.mock.calls[0]![1].aborted).toBe(true)
    await act(async () => { finish({ ...data, tasks: [] }) })
    expect(titles()).toHaveLength(3)
    requests.mockResolvedValue({ ...data, tasks: [], selectedTask: task('active', '最新进度') })
    await click('整理')
    expect(requests.mock.lastCall?.[0].selectedId).toBe('active')
    expect(document.querySelector('aside')?.textContent).toBe('最新进度')
    requests.mockResolvedValue(data)
    await render(1)
    expect(document.querySelectorAll('aside')).toHaveLength(0)
  })

  it('clears stale details on failed reads, offers retry and keeps the current search', async () => {
    const requests = vi.spyOn(bridgeApi, 'tasks').mockResolvedValue(data)
    await render()
    const input = document.querySelector('input')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!.call(input, '整理')
      input.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 230)) })
    await click('列表')
    expect(requests.mock.lastCall?.[0]).toMatchObject({ q: '整理', view: 'list' })
    requests.mockRejectedValueOnce(new Error('认证失效'))
    await click('刷新')
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('认证失效')
    expect(titles()).toEqual([])
    await click('刷新')
    expect(titles()).toHaveLength(3)
    expect(input.value).toBe('整理')
  })

  it('clamps shrinking pages per lane and resets only page and list status on a view change', () => {
    const query: TaskQuery = { view: 'list', q: '题', status: 'active', limit: 10, offset: 20, source: 'p2p', botId: 'b' }
    expect(clampTaskPages(query, data.counts).offset).toBe(10)
    const board = resetTaskPages(query, { view: 'board' })
    expect(board).toMatchObject({ view: 'board', source: 'p2p', botId: 'b', q: '题' })
    expect(board.status).toBeUndefined()
    expect(board.offset).toBeUndefined()
    expect(clampTaskPages({ ...board, activeOffset: 12, waitingOffset: 12 }, data.counts))
      .toMatchObject({ activeOffset: 12, waitingOffset: 0 })
  })

  it('counts questions within batches, distinguishes queued replies and shows the earliest deadline', () => {
    const deadline = Date.now() + 86_400_000
    const item = { botId: 'b', botName: '助手', chatId: 'c', chatType: 'group' as const, sessionId: 's', createdAtMs: 1 }
    const batch = { ...item, id: 'a', mode: 'continued' as const, expiresAtMs: 1, questions: [
      { id: 'a', question: '范围' }, { id: 'b', question: '方式' },
    ] }
    const approval = { ...item, id: 'b', toolName: '更新', expiresAtMs: deadline, reason: '确认' }
    const hint = taskActivity({
      ...task('waiting', '更新'), questions: [batch, { ...batch, id: 'queued', queued: true }],
      approvals: [approval, { ...approval, id: 'later', expiresAtMs: deadline + 60_000 }],
    })
    expect(taskDeadline(deadline)).toMatch(/\d+:\d{2}/)
    expect(hint).toBe(`待回复 · 2 题 · 待审批 · 2 项 · ${taskDeadline(deadline)} 截止 · 已排队`)
  })
})
