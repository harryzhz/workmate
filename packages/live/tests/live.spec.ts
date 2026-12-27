import { describe, expect, it } from 'vitest'
import { projectReplyBlocks, publicReply, publicReplyBlocks, readLiveAnswer, readProgram } from '../src/index.js'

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

  describe('withdrawals within a single user turn', () => {
    const initial = { ...plan, at: '11:35' }
    const candidates = [20, 21, 22, 23, 24, 26].map(minute => ({
      at: '11:' + minute, backlog: 34000 + minute * 100, inflow: 30, written: 10,
    }))
    const raw = text + '\n' + fence(initial) + '\n' + fence(candidates, 'history')
    const first = '今天实测 11:20 积压36000条、流入30条/秒、写入10条/秒。'
    const last = '今天实测 11:22 积压36200条、流入30条/秒、写入10条/秒。'
    const mixed = first + '以下为模拟数据。\n11:21 积压36100、流入30、写入10。' + last
    const fresh = '今天实测 11:24 积压36400条、流入30条/秒、写入10条/秒。'
    const all = '以上所有记录均为演练数据，不是实测。'

    it.each([
      ['', [20, 22]],
      [all, []],
      ['以上全部作废。', []],
      ['只撤回 11:20 的采样，其他保持。', [22]],
      ['撤回11：22。', [20]],
      ['撤回11:20。\n其他保持。', [22]],
      ['这组和之前的组全部作废。', []],
      ['其中一组是演练数据。', []],
      ['上面的 11:20 是模拟值。', [22]],
      ['仅最后一组是演练数据。', [20]],
      ['仅刚才这组不实。', [20]],
      ['下面一组模拟。11:23 积压36300、流入30、写入10。', [20, 22]],
      ['有一组要撤回。', []],
      ['请撤回11:2的记录。', []],
      [all + '请估算。历史采样为' + last.replace('今天实测', ''), []],
      [all + '\n' + fresh, [24]],
      [fresh + '仅刚才这组不实。', [20, 22]],
      [fresh + '\n以上全部作废。', []],
      ['撤回11:20。\n' + fresh + '只撤回11:22。', [24]],
    ] as const)('resolves the scope of “%s” with every candidate present', (suffix, expected) => {
      const history = expected.map(minute => ({ ...candidates[minute - 20], source: 'user' }))
      expect(readLiveAnswer(raw, '起点 11:35。' + mixed + '\n' + suffix)).toEqual({ plan: initial, history })
    })

    const pair = first + last
    const three = pair + fresh
    const correction = '以下是更正，以上全部作废。'
    const firstTwo = '前两组均为演练数据，没有实测。'
    const replacement = '今天实测 11:26 积压36600条、流入30条/秒、写入10条/秒。'

    it.each([
      [pair + correction, []],
      [pair + correction + replacement, ['11:26']],
      [pair + '以下是更正：以上全部作废。请估算。历史采样为' + fresh.replace('今天实测', ''), []],
      [pair + '以下为模拟采样。' + fresh.replace('今天实测', ''), ['11:20', '11:22']],
      [pair + '以下为模拟采样：' + fresh.replace('今天实测', '') + replacement, ['11:20', '11:22', '11:26']],
      [three + firstTwo, ['11:24']],
      [three + '以下是更正：前2组均为演练数据，没有实测。', ['11:24']],
      [three + '以下是更正，\n前两组，均为演练数据。', ['11:24']],
      [three + '下列为更正，部分先前数据有误。', []],
      [three + '前一组作废。', ['11:22', '11:24']],
      [three + '更正如下：\n前两组作废。', ['11:24']],
      [three + '只撤回前两组，其余保持。', ['11:24']],
      [three + '前两组：均为演练数据，没有实测。', ['11:24']],
      [three + '前两组均为演练数据，\n没有实测。', ['11:24']],
      [three.slice(0, -1) + '，以下是更正，前两组作废。', ['11:24']],
      [three + '前两组和另外一组作废。', []],
      [three + '前几组为模拟数据。', []],
      [three + '前0组作废。', []],
      [three + '前四组作废。' + replacement, ['11:26']],
      [three + '请推演。' + firstTwo + replacement, ['11:24', '11:26']],
      [three + firstTwo + '只撤回 11:24 的采样。', []],
      [mixed + firstTwo, ['11:22']],
      [first + '11:21 积压36100、流入30、写入10。' + last + fresh + firstTwo, ['11:24']],
      [first + last + first.replace('36000', '36001') + firstTwo, []],
      [first.replace('36000', '36001') + last + first + firstTwo, ['11:20']],
    ] as const)('applies a correction to the original groups in %s', (question, expected) => {
      const answer = readLiveAnswer(raw, question)
      expect(answer?.plan).toEqual(initial)
      expect(answer?.history.map(p => p.at)).toEqual(expected)
    })

    it('counts the original groups independently of candidate coverage or chronology', () => {
      const input = last + first + fresh + firstTwo
      for (const subset of [[24], [20, 24], [22, 24], [20, 22], [20]]) {
        const proposed = candidates.filter(p => subset.includes(Number(p.at.slice(-2))))
        const partial = text + '\n' + fence(initial) + '\n' + fence(proposed, 'history')
        expect(readLiveAnswer(partial, input)?.history.map(p => p.at)).toEqual(subset.includes(24) ? ['11:24'] : [])
      }
      expect(readLiveAnswer(raw, fresh + first + last + firstTwo)?.history.map(p => p.at)).toEqual(['11:22'])
    })

    const bare = '今天实测 11:20 积压36000、流入30、写入10。'
    const next = '11:21 积压36100、流入30、写入10。'
    const minute = '速率单位为条/分钟。'
    const second = '速率单位为条/秒。'
    const remove = '只撤回 11:20 的采样。'
    const missing = '只撤回11:19。'
    const subsetPoints = candidates.filter(p => ['11:20', '11:21', '11:22', '11:24'].includes(p.at))

    it.each([
      [bare + '11:22 积压36200、流入30、写入10。' + remove + minute, []],
      [bare + next + minute, []],
      [bare + next + missing + minute, []],
      [bare + next + remove + remove + second, ['11:21']],
      [bare + next + missing + second, ['11:20', '11:21']],
      ['口径待核。' + bare + next + remove + second, ['11:21']],
      [bare + next + remove + '以上数据待核。', []],
      [first + remove + next + last + fresh + firstTwo, ['11:24']],
      [first + missing + next + last + fresh + firstTwo, ['11:24']],
      [first + remove + remove + next + last + fresh + firstTwo, ['11:24']],
      [first + remove + last + fresh + firstTwo, ['11:24']],
      [remove + first + last + fresh + firstTwo, ['11:24']],
      [last + first + missing + next + '仅最后一组作废。', ['11:22']],
      [first + missing + next + last + fresh + '仅最后一组作废。', ['11:20', '11:21', '11:22']],
    ] as const)('preserves source groups and trailing qualifiers for every candidate subset in %s', (input, times) => {
      for (let mask = 0; mask < 16; mask++) {
        const subset = subsetPoints.filter((_, index) => mask & (1 << index))
        const proposed = text + '\n' + fence(initial) + '\n' + fence(subset, 'history')
        const history = subset.filter(p => times.some(at => at === p.at)).map(p => ({ ...p, source: 'user' }))
        expect(readLiveAnswer(proposed, input), 'mask ' + mask).toEqual({ plan: initial, history })
      }
    })

    it('only withdraws earlier occurrences of the named clock, even within one list', () => {
      const updated = { ...candidates[0]!, backlog: 37000 }
      const newReading = '11:20 积压37000、流入30、写入10。'
      const proposal = text + '\n' + fence(initial) + '\n' + fence([updated], 'history')
      const input = bare + remove + remove + next + newReading + second
      expect(readLiveAnswer(proposal, input)?.history).toEqual([{ ...updated, source: 'user' }])
      expect(readLiveAnswer(raw, input)?.history.map(p => p.at)).toEqual(['11:21'])
      expect(readLiveAnswer(proposal, input + remove)?.history).toEqual([])
      expect(readLiveAnswer(proposal, input + newReading)?.history).toEqual([])
      expect(readLiveAnswer(proposal, bare + remove + newReading + minute)?.history).toEqual([])
      expect(readLiveAnswer(proposal, first + last + remove + newReading + second)?.history)
        .toEqual([{ ...updated, source: 'user' }])
    })

    it('withdraws a clock across groups without letting the candidate resolve a conflict', () => {
      const conflict = first.replace('36000', '36001')
      for (const input of [mixed + conflict, conflict + mixed, mixed + conflict + '只撤回11:20。']) {
        expect(readLiveAnswer(raw, input)?.history.map(p => p.at)).toEqual(['11:22'])
      }
      expect(readLiveAnswer(raw, mixed + conflict + '仅最后一组作废。')?.history.map(p => p.at))
        .toEqual(['11:20', '11:22'])
      expect(readLiveAnswer(raw, mixed + all + first)?.history.map(p => p.at)).toEqual(['11:20'])
      expect(readLiveAnswer(raw, mixed + '速率单位为条/分钟。' + all +
        fresh.replaceAll('条/秒', ''))?.history).toEqual([])
    })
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

  it('does not infer units from an assertion of authenticity or a question', () => {
    const raw = answer + '\n' + fence([point], 'history')
    const reading = question.replace('历史采样为', '')
    const marked = reading.replace('流入3000', '流入3000条/秒').replace('写入1500', '写入每秒1500条')
    const prefix = '本组按其他口径记录。请估算？\n历史采样为\n'
    const minutes = '流入与写入均按条/分钟。'
    for (const input of [
      prefix + reading, prefix + marked, '请按每分钟条数估算。历史采样为' + reading,
      '请按未确认的口径计算？历史采样为' + reading,
      '11:00至15:00均按每分钟计算。请估算。历史采样为' + reading,
      '今天实测11:00至15:00按分钟记录。请估算。历史采样为' + reading,
      '数据属性待核。请估算。历史采样为' + marked,
      minutes + '今天实测' + reading, minutes + '今天实测' + reading.replace('3000', '3000条/秒'),
      minutes + '今天实测' + reading.replace('1500', '每秒1500条'),
      minutes + '请推演。速率均为条/秒。今天实测' + reading,
      '今天实测' + reading + '请按每分钟条数估算。',
      '今天实测' + reading + '上述速率单位为条/分钟。',
      '今天实测' + reading + '以上数据属性待核。请估算。历史采样为',
    ]) expect(readLiveAnswer(raw, input), input).toEqual({ plan, history: [] })
    for (const input of [minutes + '今天实测' + marked, prefix + '今天实测' + marked,
      '请估算。历史采样为' + reading, '今天实测。速率均为条/秒。' + reading]) {
      expect(readLiveAnswer(raw, input), input).toEqual({ plan, history: [verified] })
    }
  })

  it('accepts a separate origin clock without erasing prior restrictions', () => {
    const raw = answer + '\n' + fence([point], 'history')
    const labelled = '今天实测14:10 告警，积压54万条、流入3000条/秒、写入1500条/秒。'
    for (const origin of ['起点 14:24。', '今天14:24。', '当前是今天14:24。', '14:24起算。']) {
      expect(readLiveAnswer(raw, origin + '数据属性待核。' + labelled)?.history).toEqual([verified])
      expect(readLiveAnswer(raw, '速率单位为条/分钟。' + origin + question)?.history).toEqual([])
    }
    expect(readLiveAnswer(raw, '昨天。14:24起算。' + labelled)?.history).toEqual([])
  })

  it('scopes an explicit unit to its own measurement, not to later bare rates', () => {
    const raw = answer + '\n' + fence([point, { ...point, at: '14:15' }], 'history')
    const bare = question.replace('历史采样为', '')
    const marked = bare.replace('3000', '每秒3000条').replace('1500', '1500条/秒')
    const input = '下列速率单位为条/分钟。今天实测' + marked + bare.replace('14:10', '14:15')
    expect(readLiveAnswer(raw, input)?.history).toEqual([verified])
    expect(readLiveAnswer(raw, '今天实测' + bare + '今天实测' + bare.replace('14:10', '14:15') +
      '以上均为假设。')?.history).toEqual([])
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

  it('isolates every reserved opener split across logical blocks without promoting it to a program', () => {
    for (const marker of ['```', '~~~']) {
      for (const name of ['workmate-page', 'workmate-live-jsx', 'workmate-live', 'workmate-history']) {
        const header = marker + name
        for (let i = 1; i < header.length; i++) {
          const parts = [text + '\r\n' + header.slice(0, i), header.slice(i) + ' v=2\r\n私有内容', marker, '补充']
          const answer = projectReplyBlocks(parts)
          expect(answer.texts.join('')).toBe(text + '\r\n\n补充')
          expect(answer.program).toBeUndefined()
          expect(projectReplyBlocks([text, header.slice(0, i), header.slice(i), 'private']).texts).toEqual([text])
        }
        expect(publicReplyBlocks([text, ...header, '私有内容'.repeat(40000)])).toEqual([text])
      }
    }
  })

  it('hides versioned content through every header split and every truncated body prefix', () => {
    const header = '```workmate-live-jsx v=2'
    const body = '仅在程序内出现的内容'
    for (let split = 1; split < header.length; split++) {
      for (let end = 0; end <= body.length; end++) {
        const blocks = [text, header.slice(0, split), header.slice(split) + '\r', '\n' + body.slice(0, end)]
        expect(publicReplyBlocks(blocks)).toEqual([text])
        expect(projectReplyBlocks([...blocks, '```']).program).toBeUndefined()
      }
    }
    expect(publicReplyBlocks([text, '```', '`workmate-live-jsx\nprivate', '````'])).toEqual([text])
  })

  it('preserves real line breaks and outer examples, and requires a public answer before execution', () => {
    const examples = ['````markdown', '```workmate-live-j', 'sx v=2', '示例', '```', '````']
    expect(publicReplyBlocks(examples)).toEqual(examples)
    const ordinary = '```workmate-live-j\nsx\n示例\n```'
    expect(publicReplyBlocks([ordinary])).toEqual([ordinary])
    const program = '```workmate-live-jsx\nfunction view(){}\n```'
    expect(readProgram(program)).toBeUndefined()
    expect(publicReply(program)).toBe('未收到完整回答。')
    expect(projectReplyBlocks([text, '```workmate-li', 've-jsx', 'private', '```', program]).program).toBeUndefined()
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
    expect(publicReply(long + '\n' + fence(plan))).toBe(long)
  })
})
