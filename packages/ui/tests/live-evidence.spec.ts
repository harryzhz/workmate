import { createWindow } from '@mixmark-io/domino'
import { readLiveAnswer } from '@workmate/live'
import { act, createElement } from 'react'
import { expect, it, vi } from 'vitest'
import { LivePanel } from '../src/live/LivePanel.js'

vi.mock('../src/live/ForecastChart.js', () => ({ ForecastChart: () => null }))

const plan = { v: 1, scope: 'ab12ab12ab12ab12', at: '11:35', backlog: 60000, perGroup: 100,
  inflow: 30, minutes: 10, groups: 2, cap: null }
const points = [20, 21, 22, 24, 26].map(minute => ({
  at: '11:' + minute, backlog: 34000 + minute * 100, inflow: 30, written: 10,
}))
const raw = ['预计按时清空。', '```workmate-live', JSON.stringify(plan), '```',
  '```workmate-history', JSON.stringify(points), '```'].join('\n')
const first = '11:20 积压36000、流入30、写入10。'
const measured = (minute: number) => '今天实测 11:' + minute + ' 积压' + (34000 + minute * 100) + '条、流入30条/秒、写入10条/秒。'
const second = measured(22)
const prefixes = ['前一天的记录。', '以下都只是编造的值。', '下列速率单位为条/分钟。', '数据属性待核。']
const joins = ['', '请估算。', '历史采样为', '请估算。历史采样为']
const qualifiers = [
  ...prefixes.flatMap(prefix => joins.map(join => prefix + join)),
  '请按每分钟条数估算。历史采样为',
  '下列速率单位为条/分钟。今天实测',
]

const mixed = '今天实测' + first + '以下为模拟数据。11:21 积压36100、流入30、写入10。' + second
const all = '以上所有记录均为演练数据，不是实测。'
const pair = measured(20) + second
const correction = '以下是更正，以上全部作废。'
const barePair = '今天实测' + first + '11:22 积压36200、流入30、写入10。'
const remove = '只撤回 11:20 的采样。'
const missing = '只撤回11:19。'
const continuation = '11:21 积压36100条、流入30条/秒、写入10条/秒。'
const cases = [
  { question: barePair + remove + '速率单位为条/分钟。', times: [] },
  { question: barePair + missing + '速率单位为条/分钟。', times: [] },
  { question: barePair + remove + remove + '速率单位为条/秒。', times: ['11:22'] },
  { question: barePair + missing + '速率单位为条/秒。', times: ['11:20', '11:22'] },
  { question: measured(20) + remove + continuation + second + measured(24) + '前两组作废。', times: ['11:24'] },
  { question: measured(20) + missing + continuation + second + measured(24) + '前两组作废。', times: ['11:24'] },
  { question: second + measured(20) + missing + continuation + '仅最后一组作废。', times: ['11:22'] },
  { question: measured(20).replace('36000', '37000') + remove + first + continuation, times: ['11:20', '11:21'] },
  ...qualifiers.map(prefix => ({ question: prefix + first + '\n' + second, times: ['11:22'] })),
  { question: mixed + all, times: [] },
  { question: mixed + '只撤回 11:20 的采样，其他保持。', times: ['11:22'] },
  { question: mixed + '仅最后一组是演练数据。', times: ['11:20'] },
  { question: mixed + all + measured(24), times: ['11:24'] },
  { question: pair + correction, times: [] },
  { question: pair + correction + measured(26), times: ['11:26'] },
  { question: pair + measured(24) + '前两组均为演练数据，没有实测。', times: ['11:24'] },
  { question: pair + '以下为模拟采样。11:24 积压36400、流入30、写入10。', times: ['11:20', '11:22'] },
  { question: pair + measured(24) + measured(26) + '前两组作废。', times: ['11:24', '11:26'] },
]

it('shows only surviving user evidence in the read-only history', async () => {
  const win = createWindow('<html><body><main></main></body></html>')
  vi.stubGlobal('window', win)
  vi.stubGlobal('document', win.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.querySelector('main')!)
  try {
    for (const { question, times } of cases) {
      const answer = readLiveAnswer(raw, question)!
      expect(answer.plan).toEqual(plan)
      expect(answer.history.map(p => p.at), question).toEqual(times)
      await act(async () => root.render(createElement(LivePanel, { answer })))
      const panel = document.querySelector('.wm-live')!
      expect(panel.querySelectorAll('button, input, select, textarea, [contenteditable]')).toHaveLength(0)
      const history = panel.querySelector('.wm-forecast-history')
      if (!times.length) {
        expect(history).toBeFalsy()
        continue
      }
      expect(history!.textContent).toContain('用户提供')
      const rows = Array.from(history!.querySelectorAll('li'))
      expect(rows).toHaveLength(times.length)
      times.forEach((at, index) => {
        const text = rows[index]!.textContent
        expect(text).toContain(at)
        expect(text).toContain(points.find(point => point.at === at)!.backlog.toLocaleString('en-US'))
        expect(text).not.toContain('37,000')
      })
    }
  } finally {
    await act(async () => root.unmount())
    vi.unstubAllGlobals()
  }
})
