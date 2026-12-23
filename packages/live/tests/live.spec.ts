import { describe, expect, it } from 'vitest'
import { publicReply, readLiveAnswer } from '../src/index.js'

const plan = { v: 1, scope: 'ab12ab12ab12ab12', at: '14:24', backlog: 1800000, perGroup: 500,
  inflow: 3000, minutes: 15, groups: 10, cap: null }
const point = { at: '14:10', backlog: 540000, inflow: 3000, written: 1500, event: '告警' }
const fence = (value: unknown, name = 'live') => ['```workmate-' + name, JSON.stringify(value), '```'].join('\n')
const text = '按当前方案，预计 14:39 清空。'
const answer = text + '\n' + fence(plan)

describe('Live proposal boundary', () => {
  it('accepts a closed base before optional samples, never a partial or duplicate proposal', () => {
    const withHistory = answer + '\n' + fence([point], 'history')
    expect(readLiveAnswer(answer.slice(0, -1))).toBeUndefined()
    expect(readLiveAnswer(withHistory.slice(0, -1))).toEqual({ plan, history: [] })
    expect(readLiveAnswer(withHistory)).toEqual({ plan, history: [point] })
    expect(readLiveAnswer(fence(plan))).toBeUndefined()
    expect(readLiveAnswer(answer + '\n' + fence(plan))).toBeUndefined()
    expect(publicReply(withHistory.replaceAll('\n', '\r\n'))).toBe(text)
  })

  it.each([{ v: 2 }, { at: '24:00' }, { groups: 0 }, { minutes: 1441 }, { cap: -1 },
    { inflow: 0.25 }, { backlog: 1e12 }, { perGroup: '500' }, { scope: 'no' },
    { callback: 'https://example.com' }, { expression: 'execute()' }])('rejects %j', patch => {
    const raw = text + '\n' + fence({ ...plan, ...patch })
    expect(readLiveAnswer(raw)).toBeUndefined()
    expect(publicReply(raw)).toBe(text)
  })

  it('never infers missing samples, permits zero and rejects fabricated event markup or an unordered series', () => {
    for (const points of [[point, point], [point, { ...point, at: '14:05' }], [{ ...point, at: '14:25' }],
      [{ ...point, event: '<script>' }], [{ ...point, written: null }], Array(49).fill(point)]) {
      expect(readLiveAnswer(answer + '\n' + fence(points, 'history'))?.history).toEqual([])
    }
    expect(readLiveAnswer(text + '\n' + fence({ ...plan, backlog: 0, cap: 0 }))).toBeDefined()
  })

  it('keeps examples inside ordinary fences and strips invalid, oversized and interrupted private blocks', () => {
    const example = ['````markdown', fence(plan), '````', '```json', '{}', '```'].join('\n')
    expect(publicReply(example)).toBe(example)
    expect(readLiveAnswer(example)).toBeUndefined()
    expect(publicReply(text + '\n~~~workmate-live\npartial')).toBe(text)
    expect(publicReply(text + '\n```workmate-live\n' + 'x'.repeat(40000))).toBe(text)
    expect(readLiveAnswer('x'.repeat(40000) + '\n' + fence(plan))).toBeUndefined()
    expect(publicReply(fence({ v: 9 }))).toContain('不完整')
    const long = '摘要'.repeat(4000)
    expect(publicReply(long)).toBe(long)
    expect(publicReply(long + '\n' + fence(plan)).length).toBeLessThanOrEqual(2000)
  })
})
