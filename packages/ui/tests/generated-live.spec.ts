import { createWindow } from '@mixmark-io/domino'
import { act, createElement } from 'react'
import { expect, it, vi } from 'vitest'
import type { LiveSnapshot } from '@workmate/live'
import { Program } from '../src/live/Program.js'

function setupWindow() {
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
  return { win, download, blob }
}

it('renders drawing semantics, labels the original text, and exports only the committed result', async () => {
  const { download, blob } = setupWindow()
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

it.each([true, false])('explains group visibility before trial submission and follows the confirmed card (sidebar=%s)', async sidebar => {
  const { win } = setupWindow()
  const render = (n: number): LiveSnapshot['tree'] => ({
    tag: 'section', attrs: {}, style: {}, children: ['数量 ' + n,
      { tag: 'button', attrs: {}, style: {}, children: [],
        control: { id: 'add', kind: 'button', label: '加 2', disabled: false } }],
  })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.querySelector('main')!)
  let approved = false
  let submitted = false
  const request = vi.fn(async (input: object) => {
    const { op, draft } = input as { op: string; draft?: string }
    if (op === 'submit') submitted = true
    const preview = { id: 'private', steps: ['加 2'], tree: render(2), submission: submitted ? 7 : undefined }
    return { snapshot: { revision: approved ? 1 : 0, tree: render(approved ? 2 : 0), summary: '数量演示' },
      preview: !approved && (op === 'preview' || draft) ? preview : undefined }
  })
  const button = (label: string) => Array.from(document.querySelectorAll('button')).find(n => n.textContent === label)!
  try {
    await act(async () => root.render(createElement(Program, { request, sidebar })))
    expect(document.querySelectorAll('form,input')).toHaveLength(0)
    expect(button('加 2').disabled).toBe(false)
    await act(async () => button('加 2').click())
    expect(document.querySelector('.wm-program-view')?.textContent).toContain('数量 2')
    expect(document.querySelector('details')?.textContent).toContain('数量 0')
    expect(document.body.textContent).toContain('个人试算 · 未同步')
    const submit = button('提交试算')
    const hint = document.getElementById(submit.getAttribute('aria-describedby')!)
    expect(hint?.textContent).toContain('原提问人点「查看试算」后，即使还没点「确认同步」，全群也能看到操作和结果')
    expect(document.querySelectorAll('dialog,[role="dialog"]')).toHaveLength(0)
    await act(async () => submit.click())
    expect(request).toHaveBeenCalledWith({ op: 'submit', draft: 'private', revision: 0 }, expect.anything())
    expect(document.body.textContent).toContain('试算 7 · 待确认')
    expect(document.body.textContent).not.toContain('全群也能看到操作和结果')
    expect(button('加 2').disabled).toBe(true)
    approved = true
    await act(async () => { win.dispatchEvent(new win.Event('focus')) })
    expect(document.querySelectorAll('details')).toHaveLength(0)
    expect(button('加 2').disabled).toBe(false)
    expect(document.body.textContent).toContain('原卡已同步')
    expect(document.querySelector('.wm-program-view')?.textContent).toContain('数量 2')
  } finally {
    await act(async () => root.unmount())
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})
