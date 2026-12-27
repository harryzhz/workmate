import { createWindow } from '@mixmark-io/domino'
import { readLiveAnswer } from '@workmate/live'
import { act, createElement } from 'react'
import { expect, it, vi } from 'vitest'
import { LivePanel } from '../src/live/LivePanel.js'

vi.mock('../src/live/ForecastChart.js', () => ({ ForecastChart: () => null }))
vi.mock('../src/components/fields.js', () => ({ CountSegmentedSwitch: () => null }))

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

it('uses only surviving evidence in playback, handover, clipboard and PNG', async () => {
  const win = createWindow('<html><body><main></main></body></html>')
  const writeText = vi.fn(async (_text: string) => {})
  const painted: string[] = []
  const download = vi.fn()
  vi.stubGlobal('window', win)
  vi.stubGlobal('document', win.document)
  vi.stubGlobal('navigator', { userAgent: 'test', clipboard: { writeText } })
  vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  // Observe actual drawing calls and browser destinations, without replacing the exporter.
  const create = document.createElement.bind(document)
  vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
    const node = create(tag)
    if (tag === 'canvas') Object.defineProperties(node, {
      getContext: { value: () => ({
        fillRect() {}, measureText: (s: string) => ({ width: s.length * 25 }),
        fillText: (s: string) => painted.push(s),
      }) },
      toDataURL: { value: () => 'data:image/png,' },
    })
    if (tag === 'a') Object.defineProperty(node, 'click', { value: download })
    return node
  })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.querySelector('main')!)
  async function click(label: string) {
    const button = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.trim() === label)
    expect(button, label).toBeDefined()
    await act(async () => button!.click())
  }
  async function checkExport(at?: string) {
    await click('用这版做交接单')
    const handover = document.querySelector('.wm-live-paper')!.textContent!
    painted.length = 0
    writeText.mockClear()
    download.mockClear()
    await click('复制文字')
    await click('保存图片')
    expect(writeText).toHaveBeenCalledTimes(1)
    expect(download).toHaveBeenCalledTimes(1)
    expect(painted[0]).toBe('WorkMate 交互页')
    for (const output of [handover, writeText.mock.calls[0]![0], painted.join('')]) {
      for (const point of points) {
        expect(output.includes(point.at)).toBe(point.at === at)
        expect(output.includes(point.backlog.toLocaleString('en-US'))).toBe(point.at === at)
      }
      expect(output).not.toContain('37,000')
      expect(output.includes('用户提供')).toBe(!!at)
      if (!at) expect(output).toContain('没有可用的历史采样')
    }
  }
  try {
    for (const { question, times } of cases) {
      const answer = readLiveAnswer(raw, question)!
      expect(answer.plan).toEqual(plan)
      expect(answer.history.map(p => p.at), question).toEqual(times)
      await act(async () => root.render(createElement(LivePanel, {
        key: question, answer, identity: question, quote: () => false,
      })))
      if (!times.length) {
        expect(document.querySelector('.wm-live')!.textContent).not.toContain('回看历史')
        expect(document.querySelector('.wm-replay')).toBeFalsy()
        await checkExport()
        continue
      }
      for (const at of times) {
        await click('回看历史')
        if (times.length > 1) await click(at)
        const replay = document.querySelector('.wm-replay')!
        expect(replay.querySelector('strong')!.textContent).toContain(at)
        expect(replay.textContent).toContain('用户提供')
        expect(replay.textContent).toContain(points.find(point => point.at === at)!.backlog.toLocaleString('en-US'))
        for (const point of points) expect(replay.textContent!.includes(point.at)).toBe(times.includes(point.at))
        await checkExport(at)
      }
    }
  } finally {
    await act(async () => root.unmount())
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})
