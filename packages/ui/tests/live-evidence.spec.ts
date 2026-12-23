import { createWindow } from '@mixmark-io/domino'
import { readLiveAnswer } from '@workmate/live'
import { act, createElement } from 'react'
import { expect, it, vi } from 'vitest'
import { LivePanel } from '../src/live/LivePanel.js'

vi.mock('../src/live/ForecastChart.js', () => ({ ForecastChart: () => null }))
vi.mock('../src/components/fields.js', () => ({ CountSegmentedSwitch: () => null }))

const plan = { v: 1, scope: 'ab12ab12ab12ab12', at: '11:35', backlog: 60000, perGroup: 100,
  inflow: 30, minutes: 10, groups: 2, cap: null }
const points = ['11:20', '11:22'].map(at => ({ at, backlog: 36000, inflow: 30, written: 10 }))
const raw = ['预计按时清空。', '```workmate-live', JSON.stringify(plan), '```',
  '```workmate-history', JSON.stringify(points), '```'].join('\n')
const first = '11:20 积压36000、流入30、写入10。'
const second = '今天实测 11:22 积压36000条、流入30条/秒、写入10条/秒。'
const prefixes = ['前一天的记录。', '以下都只是编造的值。', '下列速率单位为条/分钟。', '数据属性待核。']
const joins = ['', '请估算。', '历史采样为', '请估算。历史采样为']
const cases = [
  ...prefixes.flatMap(prefix => joins.map(join => prefix + join)),
  '请按每分钟条数估算。历史采样为',
  '下列速率单位为条/分钟。今天实测',
]

it('keeps the same verified group in playback, handover, clipboard and PNG for all qualifier combinations', async () => {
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
    for (const prefix of cases) {
      const answer = readLiveAnswer(raw, prefix + first + '\n' + second)!
      expect(answer.plan).toEqual(plan)
      expect(answer.history.map(p => p.at), prefix).toEqual(['11:22'])
      await act(async () => root.render(createElement(LivePanel, {
        key: prefix, answer, identity: prefix, quote: () => false,
      })))
      await click('回看历史')
      const replay = document.querySelector('.wm-replay')!.textContent!
      await click('用这版做交接单')
      const handover = document.querySelector('.wm-live-paper')!.textContent!
      painted.length = 0
      writeText.mockClear()
      download.mockClear()
      await click('复制文字')
      await click('保存图片')
      expect(writeText).toHaveBeenCalledTimes(1)
      expect(download).toHaveBeenCalledTimes(1)
      for (const output of [replay, handover, writeText.mock.calls[0]![0], painted.join('')]) {
        expect(output, prefix).toContain('11:22')
        expect(output, prefix).not.toContain('11:20')
        expect(output, prefix).toContain('用户提供')
      }
    }
  } finally {
    await act(async () => root.unmount())
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})
