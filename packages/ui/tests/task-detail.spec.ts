import { createWindow } from '@mixmark-io/domino'
import { act, createElement, type ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bridgeApi } from '../src/api.js'
import { TaskDetailDrawer } from '../src/components/TaskDetailDrawer.js'
import type { ChatTopicView, CockpitPayload, PendingUserQuestionView, TaskView } from '../src/types.js'
import { OverviewView } from '../src/views/OverviewView.js'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Button: ({ size, variant, ...props }: Record<string, unknown>) => createElement('button', props),
  Input: (props: Record<string, unknown>) => createElement('input', props),
  Tag: ({ children }: { children: ReactNode }) => createElement('span', null, children),
  IconCloseOutlineRegular: () => null,
  IconRightUpOutlineRegular: () => null,
}))
vi.mock('../src/views/ActivityMatrixPanel.js', () => ({ ActivityMatrixPanel: () => null }))
vi.mock('../src/views/RuntimeQuotaPanel.js', () => ({ RuntimeQuotaPanel: () => null }))
vi.mock('../src/views/ObservabilityCharts.js', () => ({
  KpiCard: ({ label }: { label: string }) => createElement('div', null, label),
}))

const origin = {
  botId: 'helper', botName: '助手', chatId: 'room', chatName: '讨论组', chatType: 'group' as const,
  sessionId: 'original', createdAtMs: 1, expiresAtMs: Date.now() + 100_000,
}
const question: PendingUserQuestionView = {
  ...origin, id: 'question', mode: 'continued', expiresAtMs: 1,
  questions: [{ id: 'q', question: '如何展示？', required: true, options: [{ label: '列表' }, { label: '分组' }] }],
}
const approval = {
  ...origin, id: 'approval', toolName: 'publish', reason: '更新说明', sessionId: 'other',
  allowSessionGrant: false, cardDeliveryError: '卡片发送失败',
}
const topic: ChatTopicView = {
  chatId: 'room', chatName: '讨论组', ownerBotId: 'helper', ownerBotName: '助手',
  title: '统计数据', titleSource: 'manual', topicAnchor: 'thread', status: 'waiting',
  turnCount: 4, createdAtMs: 1, updatedAtMs: 2, latestSessionId: 'newest',
  threadUrl: 'https://example.com/thread',
}
const task: TaskView = {
  ...origin, id: 'task', title: topic.title, source: 'room', status: 'waiting', updatedAtMs: 2,
  turnCount: 4, topic, questions: [question], approvals: [approval],
}
const props = {
  onRefresh: vi.fn(async () => {}), onClose: vi.fn(), onOpenSession: vi.fn(), onToast: vi.fn(),
}
let root: Root
beforeEach(async () => {
  const win = createWindow('<main></main>')
  vi.stubGlobal('window', win)
  vi.stubGlobal('document', win.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const create = document.createElement.bind(document)
  vi.spyOn(document, 'createElement').mockImplementation((name) => {
    const node = create(name)
    // Domino exposes dialog methods as unimplemented placeholders.
    if (name === 'dialog') Object.defineProperties(node, {
      showModal: { value: () => node.setAttribute('open', '') },
      close: { value: () => node.removeAttribute('open') },
    })
    return node
  })
  const { createRoot } = await import('react-dom/client')
  root = createRoot(document.querySelector('main')!)
})
afterEach(async () => {
  await act(async () => root.unmount())
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

const render = (value: TaskView | null) => act(async () => {
  root.render(createElement(TaskDetailDrawer, { ...props, task: value }))
})
const buttons = (text: string) => Array.from(document.querySelectorAll('button')).filter((b) => b.textContent?.trim() === text)
const click = (text: string, index = 0) => act(async () => { buttons(text)[index]!.click() })
const input = () => document.querySelector('input')!
async function edit(text: string) {
  await act(async () => {
    const el = input()
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, text)
    el.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}

describe('task details', () => {
  it('retains drafts across polling, closing, and views without sharing answers across batches', async () => {
    const answer = vi.spyOn(bridgeApi, 'answerQuestion').mockResolvedValue({ ok: true, pending: [] })
    await render(task)
    await click('确认提交')
    expect(document.body.textContent).toContain('以下必填项')
    expect(answer).not.toHaveBeenCalled()
    await click('列表')
    await edit('仅最近一周')
    await render(structuredClone(task))
    expect(input().value).toBe('仅最近一周')
    await render(null)
    await render({ ...task, id: 'private', topic: undefined, questions: [{ ...question, id: 'other' }], approvals: [] })
    expect(input().value).toBe('')
    expect(buttons('列表')[0]?.getAttribute('aria-pressed')).toBe('false')
    expect(buttons('重命名')).toHaveLength(0)
    await render(task)
    expect(input().value).toBe('仅最近一周')
    expect(buttons('列表')[0]?.getAttribute('aria-pressed')).toBe('true')
    await click('确认提交')
    expect(answer).toHaveBeenCalledWith('question', { answers: [{ id: 'q', selected: ['列表'], custom: '仅最近一周' }] })
    expect(props.onRefresh).toHaveBeenCalledOnce()
    expect(buttons('确认提交')).toHaveLength(0)
    expect(buttons('允许本次')).toHaveLength(1)
    expect(buttons('标记已完成')).toHaveLength(0)
  })

  it('blocks repeated and queued answers, but allows retry after the session refused delivery', async () => {
    const queued = { ...question, queued: true }
    const answer = vi.spyOn(bridgeApi, 'answerQuestion').mockResolvedValue({ ok: true, pending: [queued] })
    await render({ ...task, questions: [{ ...question, cardDeliveryError: '发送失败' }] })
    expect(document.body.textContent).toContain('可直接在此回复')
    await click('分组')
    await act(async () => {
      const submit = buttons('确认提交')[0]!
      submit.click()
      submit.click()
    })
    expect(answer).toHaveBeenCalledOnce()
    expect(buttons('确认提交')[0]!.disabled).toBe(true)
    expect(document.body.textContent).toContain('无需重复提交')
    await render(null)
    await render({ ...task, questions: [queued] })
    await click('确认提交')
    expect(answer).toHaveBeenCalledOnce()
    expect(buttons('跳过')[0]!.disabled).toBe(true)
    await render({ ...task, questions: [{ ...question, resumeError: '请重新提交' }] })
    expect(document.body.textContent).toContain('请重新提交')
    expect(buttons('分组')[0]!.getAttribute('aria-pressed')).toBe('true')
    answer.mockRejectedValueOnce(new Error('原会话已失效'))
    await click('确认提交')
    expect(props.onToast).toHaveBeenCalledWith('原会话已失效', false)
    expect(props.onRefresh).toHaveBeenCalledTimes(2)
  })

  it('respects strict approvals and deadlines while keeping ordinary late answers available', async () => {
    const strict: PendingUserQuestionView = {
      ...question, mode: 'blocking', expiresAtMs: origin.expiresAtMs,
      questions: [{ ...question.questions[0]!, intent: { kind: 'approval', approve: '列表', reject: '分组' } }],
    }
    await render({ ...task, questions: [strict] })
    expect(buttons('跳过')).toHaveLength(0)
    expect(document.querySelectorAll('input')).toHaveLength(0)
    expect(buttons('确认提交')[0]!.disabled).toBe(false)
    await render({ ...task, questions: [{ ...strict, expiresAtMs: 1 }], approvals: [{ ...approval, expiresAtMs: 1 }] })
    expect(buttons('确认提交')[0]!.disabled).toBe(true)
    expect(buttons('允许本次')[0]!.disabled).toBe(true)
    await render(task)
    expect(buttons('确认提交')[0]!.disabled).toBe(false)
    expect(document.body.textContent).toContain('可稍后回复')
  })

  it('uses the permitted tool grant and the session of the individual confirmation', async () => {
    const decide = vi.spyOn(bridgeApi, 'decideApproval').mockResolvedValue({ ok: true, pending: [] })
    await render(task)
    expect(buttons('本会话允许')).toHaveLength(0)
    expect(document.body.textContent).toContain('可直接在此审批')
    await click('查看会话', 1)
    expect(props.onOpenSession).toHaveBeenCalledWith('original')
    await render({ ...task, approvals: [{ ...approval, allowSessionGrant: true }] })
    await click('本会话允许')
    expect(decide).toHaveBeenCalledWith('approval', 'allow_session')
    expect(buttons('允许本次')).toHaveLength(0)
    expect(buttons('确认提交')).toHaveLength(1)
  })

  it('never offers an ungranted scope and refreshes after denied or expired decisions', async () => {
    const decide = vi.spyOn(bridgeApi, 'decideApproval').mockRejectedValueOnce(new Error('无权审批'))
    await render({ ...task, approvals: [{ ...approval, allowSessionGrant: undefined }] })
    expect(buttons('本会话允许')).toHaveLength(0)
    await click('允许本次')
    expect(decide).toHaveBeenCalledWith(approval.id, 'allow_once')
    expect(props.onRefresh).toHaveBeenCalledOnce()
    expect(props.onToast).toHaveBeenCalledWith('无权审批', false)
    expect(document.querySelector('[role=alert]')!.textContent).toBe('无权审批')
    expect(buttons('拒绝')[0]!.disabled).toBe(false)
    decide.mockResolvedValueOnce({ ok: true, pending: [] })
    await click('拒绝')
    expect(decide).toHaveBeenLastCalledWith(approval.id, 'reject')
    expect(buttons('允许本次')).toHaveLength(0)
  })

  it('preserves other replies after a skip and follows actual topic status after the last reply', async () => {
    const other = { ...question, id: 'second', sessionId: 'other' }
    const change = vi.spyOn(bridgeApi, 'setTopicStatus')
    const answer = vi.spyOn(bridgeApi, 'answerQuestion').mockResolvedValue({ ok: true, pending: [] })
    await render({ ...task, approvals: [], questions: [question, other] })
    await click('分组', 1)
    await click('跳过', 0)
    expect(answer).toHaveBeenCalledWith(question.id, { skip: true })
    await render({ ...task, approvals: [], questions: [other] })
    expect(buttons('分组')[0]!.getAttribute('aria-pressed')).toBe('true')
    await click('确认提交')
    expect(answer).toHaveBeenCalledWith(other.id, { answers: [{ id: 'q', selected: ['分组'] }] })
    expect(change).not.toHaveBeenCalled()
    expect(props.onRefresh).toHaveBeenCalledTimes(2)
    await render({ ...task, approvals: [], questions: [], status: 'active', topic: { ...topic, status: 'active' } })
    expect(document.body.textContent).toContain('进行中')
    expect(buttons('标记已完成')).toHaveLength(1)
    await click('查看会话')
    expect(props.onOpenSession).toHaveBeenCalledWith('newest')
  })

  it('renames, closes and reopens a topic only via its original chat and anchor', async () => {
    const rename = vi.spyOn(bridgeApi, 'renameTopic').mockResolvedValue({ ok: true, topic })
    const change = vi.spyOn(bridgeApi, 'setTopicStatus').mockResolvedValue({ ok: true, topic })
    const current = { ...task, approvals: [], questions: [], status: 'active' as const, topic: { ...topic, status: 'active' as const } }
    await render(current)
    expect(document.querySelector('a')!.getAttribute('href')).toBe(topic.threadUrl)
    await click('重命名')
    await edit('  周报数据  ')
    await click('保存')
    const target = { chatId: 'room', topicAnchor: 'thread', botId: 'helper' }
    expect(rename).toHaveBeenCalledWith({ ...target, title: '周报数据' })
    await click('标记已完成')
    expect(change).toHaveBeenCalledWith({ ...target, status: 'done' })
    await render({ ...current, status: 'done', topic: { ...topic, status: 'done' } })
    await click('重新打开')
    expect(change).toHaveBeenLastCalledWith({ ...target, status: 'active' })
    expect(props.onRefresh).toHaveBeenCalledTimes(3)
  })

  it.each([
    ['unverified', 'history', '待核实', '缺少可靠的完成记录'],
    ['failed', 'interrupted', '异常', '执行中断'],
    ['failed', 'private-error', '异常', '未能正常完成'],
    ['active', 'manual_reopen', '进行中', '手动重开'],
    ['done', 'auto_done', '已完成', '本轮已自动完成，仍可在原话题追问'],
    ['done', 'console_done', '已完成', '已手动结单'],
    ['done', 'command_close', '已完成', '已手动关闭会话'],
    ['active', 'follow_up_failed', '进行中', '待跟进，上轮异常'],
  ] as const)('explains %s from %s while keeping manual actions available', async (status, statusReason, label, hint) => {
    await render({ ...task, status, topic: { ...topic, status, statusReason }, approvals: [], questions: [] })
    expect(document.body.textContent).toContain(label)
    expect(document.body.textContent).toContain(hint)
    expect(document.body.textContent).not.toContain('private-error')
    expect(buttons(status === 'done' ? '重新打开' : '标记已完成')).toHaveLength(1)
  })

  it('keeps diagnostics, repair and KPIs in overview without either confirmation control', async () => {
    const cockpit = {
      summary: { inbound24h: 3, replied24h: 3, activeBindings: 1, totalBots: 1, onlineBots: 1 },
      alerts: [{ id: 'alert', code: 'card_callback_missing', botId: 'helper', severity: 'warning', title: '卡片回调异常' }],
      botRows: [], recentEvents: [], topGroups: [], pendingQuestions: [question], pendingApprovals: [approval],
    } as unknown as CockpitPayload
    await act(async () => root.render(createElement(OverviewView, {
      cockpit, overview24h: null, activityMatrix: null, runtimes: [], models: [],
    })))
    expect(document.body.textContent).toContain('卡片回调异常')
    expect(document.body.textContent).toContain('消息与回复')
    expect(buttons('一键配置')).toHaveLength(1)
    expect(document.body.textContent).not.toContain(question.questions[0]!.question)
    expect(document.body.textContent).not.toContain(approval.reason)
    expect(buttons('允许本次')).toHaveLength(0)
    expect(buttons('确认提交')).toHaveLength(0)
  })
})
