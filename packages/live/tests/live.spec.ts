import { describe, expect, it } from 'vitest'
import { publicReply, publicReplyBlocks, readLiveAnswer } from '../src/index.js'

const plan = { v: 1, scope: 'ab12ab12ab12ab12', at: '14:24', backlog: 1800000, perGroup: 500,
  inflow: 3000, minutes: 15, groups: 10, cap: null }
const point = { at: '14:10', backlog: 540000, inflow: 3000, written: 1500, event: '告警' }
const fence = (value: unknown, name = 'live') => ['```workmate-' + name, JSON.stringify(value), '```'].join('\n')
const question = '历史采样为14:10告警，积压540000、流入3000、写入1500。'
const verified = { ...point, source: 'user' }
const text = '按当前方案，预计 14:39 清空。'
const answer = text + '\n' + fence(plan)

describe('Live proposal boundary', () => {
  it('accepts a closed base before optional samples, never a partial or duplicate proposal', () => {
    const withHistory = answer + '\n' + fence([point], 'history')
    expect(readLiveAnswer(answer.slice(0, -1))).toBeUndefined()
    expect(readLiveAnswer(withHistory.slice(0, -1))).toEqual({ plan, history: [] })
    expect(readLiveAnswer(withHistory)).toEqual({ plan, history: [] })
    expect(readLiveAnswer(withHistory, question)).toEqual({ plan, history: [verified] })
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
      expect(readLiveAnswer(answer + '\n' + fence(points, 'history'), question)?.history).toEqual([])
    }
    expect(readLiveAnswer(text + '\n' + fence({ ...plan, backlog: 0, cap: 0 }))).toBeDefined()
  })

  it('only cites complete, unambiguous user records and retains the forecast on mismatch', () => {
    const raw = answer + '\n' + fence([point], 'history')
    for (const input of ['', '预计' + question, question + question, question.replace('告警', '降速'),
      question.replace('告警', ''), question.replace('14:10', '14:11'), question.replace('540000', '540001'),
      question.replace('3000', '3100'), question.replace('1500', '1501'), question.replace('写入1500', ''),
      question.replace('流入', '14:11流入'), question.replace('写入1500', '写入-1500'), 'x'.repeat(32769) + question]) {
      expect(readLiveAnswer(raw, input)).toEqual({ plan, history: [] })
    }
    expect(readLiveAnswer(raw, '采样：14:10 告警，实际写入 1,500 条/秒、积压54万条、流入每秒3000条。')?.history).toEqual([verified])
    expect(readLiveAnswer(answer + '\n' + fence([verified], 'history'), question)?.history).toEqual([])
    const other = { ...point, at: '14:11' }
    const mixed = answer + '\n' + fence([point, other], 'history')
    expect(readLiveAnswer(mixed, question)?.history).toEqual([verified])
    const plain = answer + '\n' + fence([{ ...point, event: undefined }], 'history')
    expect(readLiveAnswer(plain, question.replace('告警', ''))?.history[0]?.event).toBeUndefined()
  })

  it('applies qualifiers to the entire list, including across newlines and after the records', () => {
    const later = { ...point, at: '14:15' }
    const raw = answer + '\n' + fence([point, later], 'history')
    const first = '14:10告警，积压540000、流入3000、写入1500。'
    const second = first.replace('14:10', '14:15')
    for (const input of [
      '以下全部是模拟数据，仅用于举例。' + first + second,
      '仅供演练。历史采样为' + first + second,
      '以下数字未经核对。\n采样：' + first + second,
      '以下是模拟数据。\n历史采样为' + first + '\n' + second,
      '以下是模拟数据。\n今天' + first + '今天' + second,
      '昨天的实测记录。\n' + first + second,
      '当前是今天 14:24。昨天 ' + first + second,
      '今天实测' + first + second + '\n以上均为模拟数据。',
      first + second + '请勿作为实测。',
      first + '上面的 14:10 是模拟值。',
      first + second + '\n上述数据是昨天的。',
      '昨天14:24起算。今天实测' + first,
      '昨天。14:24起算。今天实测' + first,
      '2026-01-01 14:24起算。今天实测' + second,
      '仅为举例。' + '注意上下文。'.repeat(25) + first,
      '> ' + first + '> ' + second,
    ]) expect(readLiveAnswer(raw, input), input).toEqual({ plan, history: [] })
    for (const prefix of ['昨天', '以下为模拟数据。\n', '预估值。']) {
      const input = prefix + first + '\n今天实测：' + second
      expect(readLiveAnswer(raw, input)?.history).toEqual([{ ...later, source: 'user' }])
    }
    expect(readLiveAnswer(raw, '昨天' + first.slice(0, -1) + '，今天实测' + second)?.history).toEqual([{ ...later, source: 'user' }])
    expect(readLiveAnswer(raw, '这是同日实测。' + first + second)?.history).toHaveLength(2)
    expect(readLiveAnswer(raw, '现在14:24积压180万，能按时清空吗？请推演。历史采样为' + first + second)?.history).toHaveLength(2)
    expect(readLiveAnswer(raw, '今天实测' + first + '以下为模拟数据。' + second)?.history).toEqual([verified])
  })

  it('resolves the day before comparing numbers and never picks an ambiguous clock by value', () => {
    const raw = answer + '\n' + fence([point], 'history')
    const first = '14:10告警，积压540000、流入3000、写入1500。'
    const other = first.replace('540000', '650000')
    expect(readLiveAnswer(raw, '昨天' + first + '今天实测' + other)?.history).toEqual([])
    expect(readLiveAnswer(raw, '昨天' + other + '今天实测' + first)?.history).toEqual([verified])
    expect(readLiveAnswer(raw, '昨天' + other + '今天' + first)?.history).toEqual([verified])
    expect(readLiveAnswer(raw, '昨天' + other + first)?.history).toEqual([])
    expect(readLiveAnswer(raw, '同日实测' + other + first)?.history).toEqual([])
  })

  it('distinguishes a backlog count from rates and refuses ambiguous units', () => {
    const raw = answer + '\n' + fence([point], 'history')
    for (const [field, replacement] of [
      ['积压540000', '积压540000条/秒'], ['积压540000', '积压每秒54万条'],
      ['流入3000', '流入3000条'], ['流入3000', '流入每分3000条'],
      ['写入1500', '写入1500条/分钟'], ['写入1500', '写入1500条'],
      ['积压540000', '积压54,0000条'],
    ] as const) {
      expect(readLiveAnswer(raw, question.replace(field, replacement))).toEqual({ plan, history: [] })
    }
    expect(readLiveAnswer(raw, '今日实测 14:10 告警，积压54万条、流入3,000条/秒、实际写入每秒1500条')?.history).toEqual([verified])
  })

  it('preserves indented examples but conceals truncated top-level protocols across blocks', () => {
    for (const indent of ['    ', '\t', '  \t']) {
      const parts = ['示例', '', indent + '```workmate-live', indent + '普通占位', '', '结论保留']
      const example = parts.join('\n')
      expect(publicReply(example)).toBe(example)
      expect(publicReplyBlocks(parts).join('\n')).toBe(example)
      expect(readLiveAnswer(example)).toBeUndefined()
      expect(publicReplyBlocks([...parts, '   ```workmate-history', 'private'])).toEqual([example])
    }
    expect(publicReplyBlocks([text, '```workmate-live', 'private'])).toEqual([text])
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
