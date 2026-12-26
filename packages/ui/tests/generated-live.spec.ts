import { createWindow } from '@mixmark-io/domino'
import { act, createElement } from 'react'
import { expect, it, vi } from 'vitest'
import type { LiveSnapshot } from '@workmate/live'
import { Program } from '../src/live/Program.js'
import { Sidebar } from '../src/live/Sidebar.js'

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

it('renders drawing semantics, labels the original text, and exports the page result', async () => {
  const { download, blob } = setupWindow()
  const fill = '#' + '4b82ce'
  const snapshot: LiveSnapshot = {
    summary: '初始长度 **5**',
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
    expect(document.querySelector('summary')?.textContent).toBe('初始说明')
    expect(document.querySelector('details p')?.textContent).toBe('初始长度 5')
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

it.each([true, false])('queues actions, resets privately and clears revoked results (sidebar=%s)', async sidebar => {
  const { win } = setupWindow()
  const render = (n: number): LiveSnapshot => ({
    summary: '数量演示',
    tree: { tag: 'section', attrs: {}, style: {}, children: [
      { tag: 'metric', attrs: { label: '数量', value: n, unit: '件' }, style: {}, children: [] },
      { tag: 'button', attrs: {}, style: {}, children: [],
        control: { id: 'add', kind: 'button', label: '加 2', disabled: false, primary: true, selected: n > 0 } }],
    },
  })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.querySelector('main')!)
  const hold = Promise.withResolvers<void>()
  let revoked = false
  const request = vi.fn(async (input: object) => {
    const { op, cursor } = input as { op: string; cursor?: string }
    if (revoked) return { unavailable: true, error: '交互已失效' }
    if (op === 'act' && !cursor) await hold.promise
    const n = (op === 'reset' ? 0 : Number(cursor ?? 0)) + (op === 'act' ? 2 : 0)
    return { snapshot: render(n), cursor: n ? String(n) : undefined }
  })
  const button = (label: string) => Array.from(document.querySelectorAll('button')).find(n => n.textContent === label)!
  try {
    await act(async () => root.render(createElement(Program, { request, sidebar })))
    expect(document.body.textContent).not.toMatch(/原卡|提交|同步|确认|登录码|编辑码/)
    expect(document.querySelector('.wm-primary')?.getAttribute('aria-pressed')).toBe('false')
    await act(async () => { button('加 2').click(); button('加 2').click() })
    expect(request).toHaveBeenCalledTimes(2)
    await act(async () => hold.resolve())
    expect(request).toHaveBeenLastCalledWith({ op: 'act', cursor: '2', action: 'add', value: undefined }, expect.anything())
    expect(document.querySelector('.wm-metric')?.textContent).toBe('数量4件')
    expect(document.querySelector('.wm-primary')?.getAttribute('aria-pressed')).toBe('true')
    await act(async () => button('重置页面').click())
    expect(document.querySelector('.wm-metric')?.textContent).toBe('数量0件')
    revoked = true
    await act(async () => { win.dispatchEvent(new win.Event('focus')) })
    expect(document.querySelector('.wm-program-view')).toBeFalsy()
    expect(document.body.textContent).toContain('交互已失效')
  } finally {
    await act(async () => root.unmount())
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})

it.each(['recalled', 'offline', 'edited', 'denied', 'read-offline', 'read-edited', 'read-recalled'])(
  'keeps the active sidebar mounted until a preview is confirmed (%s)', async reason => {
    const { win } = setupWindow()
    const { createRoot } = await import('react-dom/client')
    const root = createRoot(document.querySelector('main')!)
    const hold = Promise.withResolvers<object>()
    let next: string | undefined = 'second'
    const snapshot = (view = 'first', value = 1) => ({
      tree: { tag: 'button', attrs: {}, style: {}, children: [],
        control: { id: 'add', kind: 'button', label: view + ' ' + value, disabled: false } },
      summary: '',
    })
    const delayed = vi.fn(async () => hold.promise)
    const readPending = reason.startsWith('read-')
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const { op, view, cursor, candidate } = JSON.parse(String(init.body))
      if (op === 'follow') return Response.json({ watch: 'watch', expires: Date.now() + 60000 })
      if (op === 'preview') return Response.json(candidate === 'third' && !readPending
        ? await delayed() : { snapshot: snapshot(candidate) })
      if (op === 'read' && candidate) return Response.json(candidate === 'third' && readPending
        ? await delayed() : { snapshot: snapshot(candidate), watch: 'watch-' + candidate })
      if (op === 'leave') return Response.json({})
      const n = Number(cursor ?? 1) + (op === 'act' ? 1 : 0)
      return Response.json({ snapshot: snapshot(view, n), cursor: String(n), next: view === next ? undefined : next })
    })
    const button = (label: string) => Array.from(document.querySelectorAll('button')).find(n => n.textContent === label)!
    const refresh = () => act(async () => { win.dispatchEvent(new win.Event('focus')) })
    try {
      await act(async () => root.render(createElement(Sidebar, { id: 'first', ticket: 'fixture' })))
      await act(async () => button('second 1').click())
      next = 'third'
      await refresh()
      const active = button('second 2')
      expect(active).toBeDefined()
      await act(async () => button('查看新题').click())
      expect(delayed).toHaveBeenCalledOnce()
      expect(button('second 2')).toBe(active)
      if (reason.endsWith('edited')) await act(async () => active.click())
      next = undefined
      await act(async () => {
        if (reason.endsWith('offline')) hold.reject(Error('connection lost'))
        else if (reason === 'denied') hold.resolve({ ended: true, unavailable: true })
        else if (reason === 'read-edited') hold.resolve({ watch: 'late', snapshot: snapshot('third') })
        else hold.resolve(reason === 'edited' ? { snapshot: snapshot('third') } : {})
      })
      if (reason === 'denied') {
        expect(document.body.textContent).toContain('跟随已结束')
        expect(button('first 1')).toBeDefined()
        return
      }
      next = 'fourth'
      await refresh()
      expect(button(reason.endsWith('edited') ? 'second 3' : 'second 2')).toBe(active)
      expect(button('暂停跟随')).toBeDefined()
      await act(async () => button('查看新题').click())
      expect(button('fourth 1')).toBeDefined()
    } finally {
      await act(async () => root.unmount())
      vi.restoreAllMocks()
      vi.unstubAllGlobals()
    }
  })
