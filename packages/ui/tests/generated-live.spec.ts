import { createWindow } from '@mixmark-io/domino'
import { act, createElement } from 'react'
import { expect, it, vi } from 'vitest'
import type { LiveSnapshot } from '@workmate/live'
import { Program } from '../src/live/Program.js'

it('renders drawing semantics, labels the original text, and exports only the committed result', async () => {
  const win = createWindow('<html><body><main></main></body></html>')
  vi.stubGlobal('window', win)
  vi.stubGlobal('document', win.document)
  vi.stubGlobal('navigator', { userAgent: 'test' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(win, 'innerHeight', { value: 800 })
  const create = document.createElement.bind(document)
  const download = vi.fn()
  const blob = vi.spyOn(URL, 'createObjectURL')
  vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
    const el = create(tag)
    Object.defineProperty(el, 'getBoundingClientRect', { value: () => ({ top: 20, bottom: 520 }) })
    if (tag === 'a') Object.defineProperty(el, 'click', { value: download })
    return el
  })
  const fill = '#' + '4b82ce'
  const snapshot: LiveSnapshot = {
    summary: '初始长度 **5**', revision: 1,
    tree: { tag: 'svg', attrs: { viewBox: '0 0 160 100' }, style: {}, children: [
      { tag: 'path', attrs: { stroke: fill, opacity: 0.6, strokeDasharray: '6 5' }, style: {}, children: [] },
      { tag: 'text', attrs: { textAnchor: 'middle' }, style: {}, children: ['当前长度 6'] },
    ] },
  }
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.querySelector('main')!)
  const request = vi.fn(async () => ({ snapshot }))
  try {
    await act(async () => root.render(createElement(Program, { request, sidebar: true })))
    const path = document.querySelector('svg path')!
    expect(path.getAttribute('stroke')).toBe(fill)
    expect(path.getAttribute('stroke-dasharray')).toBe('6 5')
    expect(path.getAttribute('opacity')).toBe('0.6')
    expect(document.querySelector('svg text')?.getAttribute('text-anchor')).toBe('middle')
    expect(document.body.textContent).toContain('初始说明 · 初始长度 5')
    expect(document.body.textContent).toContain('当前长度 6')
    await act(async () => root.render(createElement(Program, { request })))
    const button = Array.from(document.querySelectorAll('button')).find(n => n.textContent === '导出当前结果')
    await act(async () => button!.click())
    expect(download).toHaveBeenCalledOnce()
    const result = await (blob.mock.calls[0]![0] as Blob).text()
    expect(result).toContain('当前长度 6')
    expect(result).not.toMatch(/grant|function view|session|ticket/)
  } finally {
    await act(async () => root.unmount())
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})
