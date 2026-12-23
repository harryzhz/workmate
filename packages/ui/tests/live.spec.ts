import { describe, expect, it, vi } from 'vitest'
import { readLiveAnswer, type LivePlan } from '@workmate/live'
import { snapshotRows } from '../src/live/snapshot.js'
import { changeAssumptions, fitTarget, forecast, handoverLines, privateDraft } from '../src/live/scenario.js'
import { attemptAfter, completedProposal, liveQuestion, questionForTurn, streamingNode } from '../src/host-compat/live-answer.js'

vi.mock('../src/live/LivePanel.js', () => ({ LivePanel: () => null }))

const plan: LivePlan = { v: 1, scope: 'ab12ab12ab12ab12', at: '14:24', backlog: 1800000,
  perGroup: 500, inflow: 3000, minutes: 15, groups: 10, cap: null }
const blocks = [{ kind: 'text', text: ['可按时清空。', '```workmate-live', JSON.stringify(plan), '```'].join('\n') }]

describe('one answer, one set of assumptions', () => {
  it('derives capacity and shows the binding limit even when adding groups cannot help', () => {
    expect(forecast(plan)).toMatchObject({ minGroups: 10, eta: '14:39', met: true })
    expect(fitTarget(plan, 10).groups).toBe(12)
    const fast = changeAssumptions(plan, '目标10分钟，12组')!
    expect(forecast({ ...plan, ...fast })).toMatchObject({ minGroups: 12, eta: '14:34', met: true })
    const values = changeAssumptions(fast, '目标15分钟，流入3,600，写入上限4800')!
    const f = forecast({ ...plan, ...values })
    expect(f).toMatchObject({ written: 4800, net: 1200, required: 5600, capGap: 800, remaining: 720000,
      deadline: '14:39', eta: '14:49', met: false })
    expect(f.advice).toContain('仅加组数无效')
    expect(changeAssumptions(values, '取消上限')?.cap).toBeNull()
    expect(changeAssumptions(plan, '12组，流入-1')).toBeUndefined()
    expect(changeAssumptions(plan, '组数20分钟')).toBeUndefined()
    expect(changeAssumptions(plan, '请查询告警')).toBeUndefined()
    expect(plan.groups).toBe(10)
  })
  it('handles nonpositive net, exact thresholds, zero backlog and day rollover', () => {
    expect(forecast({ ...plan, groups: 6 })).toMatchObject({ eta: '无法清空', met: false })
    expect(forecast({ ...plan, cap: 0 })).toMatchObject({ net: -3000, remaining: 4500000 })
    expect(forecast({ ...plan, backlog: 0, cap: 0 })).toMatchObject({ seconds: 0, minGroups: 0 })
    expect(forecast({ ...plan, at: '23:59', backlog: 120001 })).toMatchObject({ eta: '+1天 00:00:01' })
    expect(forecast({ ...plan, backlog: 1800001 })).toMatchObject({ minGroups: 11, required: 5001, met: false })
  })
  it('exports only verified same-day records in both the copy text and the PNG rows', () => {
    const draft = { audience: '值班同学' as const, recipient: '', note: '' }
    const sample = { at: '14:10', backlog: 6000, inflow: 100, written: 50 }
    const history = [sample, { ...sample, at: '14:15', backlog: 8000 }]
    const raw = [blocks[0]!.text, '```workmate-history', JSON.stringify(history), '```'].join('\n')
    const first = '14:10 积压6000、流入100、写入50。'
    const second = '今天实测 14:15 积压8000条、流入100条/秒、写入50条/秒。'
    for (const input of ['昨日' + first, '以下为模拟。\n' + first, first.replace('6000', '6000条/秒')]) {
      const answer = readLiveAnswer(raw, input + second)!
      expect(answer.history.map(p => p.at)).toEqual(['14:15'])
      const lines = handoverLines(answer.plan, answer.history[0], draft)
      for (const result of [lines.join('\n'), snapshotRows(lines, s => s.length <= 30).join('')]) {
        expect(result).toContain('用户提供')
        expect(result).toContain('14:15')
        expect(result).not.toContain('14:10')
      }
      const none = readLiveAnswer(raw, input)!
      expect(handoverLines(none.plan, none.history[0], draft).join('')).toContain('没有可用的历史采样')
    }
  })
  it('keeps clock times and measured rates intact when wrapping the exported handover', () => {
    const lines = ['用户提供的写入 1,500 条/秒。', '预计清空 14:49，目标 15 分钟。', '备注一\n备注二']
    const rows = snapshotRows(lines, row => row.length <= 12)
    expect(rows).toContain('1,500 条/秒。')
    expect(rows.some(row => row.includes('14:49'))).toBe(true)
    expect(rows.join('')).toBe(lines.join('').replace('\n', ''))
    expect(rows).toContain('备注二')
    expect(snapshotRows(['123456'], row => row.length <= 3)).toEqual(['123', '456', ''])
  })
  it('separates selected evidence from the prediction origin and snapshots immutable text', () => {
    const point = { source: 'user' as const, at: '14:10', backlog: 540000, inflow: 3000, written: 1500 }
    const draft = { audience: '项目负责人' as const, recipient: '值班组', note: '待核对' }
    expect(privateDraft(draft)).toBe(false)
    expect(privateDraft({ ...draft, note: 'Bearer example' })).toBe(true)
    expect(privateDraft({ ...draft, note: '/private/test' })).toBe(true)
    const snapshot = handoverLines(plan, point, draft).join('\n')
    draft.note = '已更新'
    expect(snapshot).toContain('14:10')
    expect(snapshot).toContain('用户提供')
    expect(snapshot).toContain('推演输入')
    expect(snapshot).not.toContain('现场')
    const unverified = { ...point, source: undefined } as unknown as typeof point
    expect(handoverLines(plan, unverified, draft).join('')).not.toContain('14:10')
    expect(snapshot).toContain('14:39')
    expect(snapshot).toContain('待核对')
    expect(snapshot).not.toContain(plan.scope)
    expect(handoverLines(plan, undefined, draft).join('\n')).toContain('没有可用')
  })
})

describe('host answer ownership', () => {
  it('shows the original question without an injected protocol and preserves ordinary examples', () => {
    const body = '示例 <workmate_live> 原样保留'
    const raw = '<system_reminder>\n<workmate_live>hint</workmate_live>\n<lark_context />\n</system_reminder>\n\n<user_message>\n' + body + '\n</user_message>'
    expect(liveQuestion(raw, 0)?.data.display).toBe(body)
    expect(liveQuestion(body, 0)).toBeUndefined()
    expect(liveQuestion(raw, 1)).toBeUndefined()
  })
  const node = { kind: 'assistant', turn: 2, step: 3, seq: 8, messageId: 'answer-a', blocks }
  const step = { turn: 2, step: 3, blocks, status: 'settled', finalNode: node }
  const turn = { turn: 2, status: 'closed', end: { data: { reason: { kind: 'completed' } } },
    data: { get: () => ({ closing: step }) } }
  it('only activates a completed, matching, durable assistant message', () => {
    expect(completedProposal(turn, 8)?.revision).toBe('answer-a')
    expect(completedProposal(turn, 7)).toBeUndefined()
    expect(completedProposal({ ...turn, turn: 3 }, 8)).toBeUndefined()
    expect(completedProposal({ ...turn, end: { data: { reason: { kind: 'aborted' } } } }, 8)).toBeUndefined()
    for (const patch of [{ kind: 'user' }, { messageId: undefined }, { interrupted: true }, { step: 1 }]) {
      const data = { get: () => ({ closing: { ...step, finalNode: { ...node, ...patch } } }) }
      expect(completedProposal({ ...turn, data }, 8)).toBeUndefined()
    }
  })
  it('reads only the user text of this turn, excluding instructions, quotes and assistant output', () => {
    const text = '<system_reminder>\n<workmate_live>14:10</workmate_live>\n<lark_context />\n</system_reminder>\n\n<user_message>\n问题\n</user_message>'
    const item = (turn: number, kind = 'user', source = 'user', body = text) => ({
      kind, location: { turn: { turn } }, data: { source: { kind: source }, content: [{ type: 'text', text: body }] },
    })
    const nodes = new Map([['other', item(1)], ['model', item(2, 'assistant')], ['system', item(2, 'user', 'system')]])
    const snapshot = { locations: { getTurn: () => [...nodes.keys()] }, nodes }
    expect(questionForTurn(snapshot, 2)).toBe('')
    nodes.set('question', item(2))
    expect(questionForTurn(snapshot, 2)).toBe('问题')
    nodes.set('question', item(2, 'user', 'user', '14:10 普通问题'))
    expect(questionForTurn(snapshot, 2)).toBe('14:10 普通问题')
  })

  it('hides a published node in place on close, invalidation, interruption, retry and step changes', () => {
    const data = { ...step, status: 'running', finalNode: undefined }
    const active = { turn: 2, status: 'open', steps: [{ step: 3, data: { get: () => data } }] }
    const match = (type: string, seq: number) => ({ location: { turn: active }, event: { type, seq, data: { turn: 2, step: 3 } } })
    const start = match('turn/start', 1)
    const context = { key: 'key', id: 'id', start, matches: [start, match('assistant/live-chunk', 4)], state: { attempt: 3 } }
    const published = streamingNode(context)!
    expect(published).toMatchObject({ visibility: 'visible', data: { attempt: 3, answer: { plan } } })
    const current = new Map([['chat', published]])
    const hidden = { ...published, visibility: 'hidden' }
    for (const type of ['llm/retry', 'llm/retry-started', 'assistant/attempt', 'step/start']) {
      const event = match(type, 5)
      const state = attemptAfter(context.state, event)
      expect(streamingNode({ ...context, current, matches: [start, event], state })).toEqual(hidden)
      expect(streamingNode({ ...context, current, state })?.data.attempt).toBe(5)
      expect(attemptAfter(state, match('assistant/message', 8))).toBe(state)
    }
    data.status = 'interrupted'
    expect(streamingNode({ ...context, current })).toEqual(hidden)
    data.status = 'running'
    data.blocks = []
    expect(streamingNode({ ...context, current })).toEqual(hidden)
    expect(streamingNode(context)).toBeNull()
    data.blocks = blocks
    active.status = 'closed'
    expect(streamingNode({ ...context, current })).toEqual(hidden)
    const closed = (attempt: number) => ({ ...turn, data: { get: (key: string) =>
      key === 'turn-tail' ? { closing: step } : { attempt } } })
    expect(completedProposal(closed(3), 8)?.attempt).toBe(published.data.attempt)
    expect(completedProposal(closed(5), 8)?.attempt).toBe(5)
  })
})
