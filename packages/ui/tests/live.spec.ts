import { describe, expect, it } from 'vitest'
import { readLiveAnswer, type LivePlan } from '@workmate/live'
import { forecast } from '../src/live/scenario.js'
import { liveQuestion, questionForTurn } from '../src/host-compat/live-answer.js'

const plan: LivePlan = { v: 1, scope: 'ab12ab12ab12ab12', at: '14:24', backlog: 1800000,
  perGroup: 500, inflow: 3000, minutes: 15, groups: 10, cap: null }
const blocks = [{ kind: 'text', text: ['可按时清空。', '```workmate-live', JSON.stringify(plan), '```'].join('\n') }]

describe('one answer, one set of assumptions', () => {
  it('derives capacity and shows the binding limit even when adding groups cannot help', () => {
    expect(forecast(plan)).toMatchObject({ minGroups: 10, eta: '14:39', met: true })
    expect(forecast({ ...plan, minutes: 10, groups: 12 })).toMatchObject({ minGroups: 12, eta: '14:34', met: true })
    const f = forecast({ ...plan, groups: 12, inflow: 3600, cap: 4800 })
    expect(f).toMatchObject({ written: 4800, net: 1200, required: 5600, capGap: 800, remaining: 720000,
      deadline: '14:39', eta: '14:49', met: false })
    expect(f.advice).toContain('仅加组数无效')
    expect(plan.groups).toBe(10)
  })
  it('handles nonpositive net, exact thresholds, zero backlog and day rollover', () => {
    expect(forecast({ ...plan, groups: 6 })).toMatchObject({ eta: '无法清空', met: false })
    expect(forecast({ ...plan, cap: 0 })).toMatchObject({ net: -3000, remaining: 4500000 })
    expect(forecast({ ...plan, backlog: 0, cap: 0 })).toMatchObject({ seconds: 0, minGroups: 0 })
    expect(forecast({ ...plan, at: '23:59', backlog: 120001 })).toMatchObject({ eta: '+1天 00:00:01' })
    expect(forecast({ ...plan, backlog: 1800001 })).toMatchObject({ minGroups: 11, required: 5001, met: false })
  })
  it('keeps only verified same-day records in the historical forecast', () => {
    const sample = { at: '14:10', backlog: 6000, inflow: 100, written: 50 }
    const history = [sample, { ...sample, at: '14:15', backlog: 8000 }]
    const raw = [blocks[0]!.text, '```workmate-history', JSON.stringify(history), '```'].join('\n')
    const first = '14:10 积压6000、流入100、写入50。'
    const second = '今天实测 14:15 积压8000条、流入100条/秒、写入50条/秒。'
    for (const input of ['昨日' + first, '以下为模拟。\n' + first, first.replace('6000', '6000条/秒')]) {
      const answer = readLiveAnswer(raw, input + second)!
      expect(answer.history.map(p => p.at)).toEqual(['14:15'])
      expect(readLiveAnswer(raw, input)!.history).toEqual([])
    }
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
})
