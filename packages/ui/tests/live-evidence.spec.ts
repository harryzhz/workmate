import { createWindow } from '@mixmark-io/domino'
import { readLiveAnswer } from '@workmate/live'
import { act, createElement } from 'react'
import { expect, it, vi } from 'vitest'
import { LivePanel } from '../src/live/LivePanel.js'

vi.mock('../src/live/ForecastChart.js', () => ({ ForecastChart: () => null }))
vi.mock('../src/components/fields.js', () => ({ CountSegmentedSwitch: () => null }))

const plan = { v: 1, scope: 'ab12ab12ab12ab12', at: '11:35', backlog: 60000, perGroup: 100,
  inflow: 30, minutes: 10, groups: 2, cap: null }
const points = ['11:20', '11:21', '11:22', '11:24'].map(at => ({ at, backlog: 36000, inflow: 30, written: 10 }))
const raw = ['预计按时清空。', '```workmate-live', JSON.stringify(plan), '```',
  '```workmate-history', JSON.stringify(points), '```'].join('\n')
const first = '11:20 积压36000、流入30、写入10。'
const second = '今天实测 11:22 积压36000条、流入30条/秒、写入10条/秒。'
const prefixes = ['前一天的记录。', '以下都只是编造的值。', '下列速率单位为条/分钟。', '数据属性待核。']
const joins = ['', '请估算。', '历史采样为', '请估算。历史采样为']
const qualifiers = [
  ...prefixes.flatMap(prefix => joins.map(join => prefix + join)),
  '请按每分钟条数估算。历史采样为',
  '下列速率单位为条/分钟。今天实测',
]

const mixed = '今天实测' + first + '以下为模拟数据。11:21 积压36000、流入30、写入10。' + second
const all = '以上所有记录均为演练数据，不是实测。'
const cases = [
  ...qualifiers.map(prefix => ({ question: prefix + first + '\n' + second, at: '11:22' })),
  { question: mixed + all, at: undefined },
  { question: mixed + '只撤回 11:20 的采样，其他保持。', at: '11:22' },
  { question: mixed + '仅最后一组是演练数据。', at: '11:20' },
  { question: mixed + all + second.replace('11:22', '11:24'), at: '11:24' },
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
    const button = Array.from(document.querySelectorAll('button')).find(b => b.textContent === label)
    expect(button, label).toBeDefined()
    await act(async () => button!.click())
  }
  try {
    for (const { question, at } of cases) {
      const answer = readLiveAnswer(raw, question)!
      expect(answer.plan).toEqual(plan)
      expect(answer.history.map(p => p.at), question).toEqual(at ? [at] : [])
      await act(async () => root.render(createElement(LivePanel, {
        key: question, answer, identity: question, quote: () => false,
      })))
      const outputs: string[] = []
      if (at) {
        await click('回看历史')
        outputs.push(document.querySelector('.wm-replay')!.textContent!)
      } else {
        expect(document.querySelector('.wm-live')!.textContent).not.toContain('回看历史')
        expect(document.querySelector('.wm-replay')).toBeFalsy()
      }
      await click('用这版做交接单')
      const handover = document.querySelector('.wm-live-paper')!.textContent!
      painted.length = 0
      writeText.mockClear()
      download.mockClear()
      await click('复制文字')
      await click('保存图片')
      expect(writeText).toHaveBeenCalledTimes(1)
      expect(download).toHaveBeenCalledTimes(1)
      outputs.push(handover, writeText.mock.calls[0]![0], painted.join(''))
      for (const output of outputs) {
        for (const point of points) expect(output.includes(point.at), question).toBe(point.at === at)
        expect(output.includes('用户提供'), question).toBe(!!at)
        if (!at) expect(output).toContain('没有可用的历史采样')
      }
    }
  } finally {
    await act(async () => root.unmount())
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})
