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

function pageTools() {
  return document.querySelector<HTMLButtonElement>('button[aria-label="交互页操作"]')!
}

async function openTools() {
  expect(pageTools().getAttribute('aria-expanded')).toBe('false')
  await act(async () => pageTools().click())
  expect(pageTools().getAttribute('aria-expanded')).toBe('true')
}

it('renders only the drawing and exports the current result from the Web menu', async () => {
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
    await act(async () => root.render(createElement(Program, { request })))
    const path = document.querySelector('svg path')!
    expect(path.getAttribute('stroke')).toBe(fill)
    expect(path.getAttribute('stroke-dasharray')).toBe('6 5')
    expect(path.getAttribute('opacity')).toBe('0.6')
    expect(document.querySelector('svg text')?.getAttribute('text-anchor')).toBe('middle')
    expect(document.querySelector('section')?.getAttribute('aria-label')).toBe('WorkMate 交互页')
    expect(document.querySelector('details')).toBeFalsy()
    expect(document.body.textContent).not.toMatch(/WorkMate|初始说明|初始长度|导出|重置/)
    expect(document.body.textContent).toContain('当前长度 6')
    await openTools()
    const button = Array.from(document.querySelectorAll('button')).find(n => n.textContent === '导出当前结果')
    await act(async () => button!.click())
    expect(download).toHaveBeenCalledOnce()
    const result = await (blob.mock.calls[0]![0] as Blob).text()
    expect(result).toContain('WorkMate 交互页')
    expect(result).toContain('当前长度 6')
    expect(result).not.toMatch(/初始说明|初始长度/)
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
  const request = vi.fn(async (input: object, _signal: AbortSignal) => {
    const { op, cursor } = input as { op: string; cursor?: string }
    if (revoked) return { unavailable: true, error: '交互已失效' }
    if (op === 'act' && !cursor) await hold.promise
    const n = (op === 'reset' ? 0 : Number(cursor ?? 0)) + (op === 'act' ? 2 : 0)
    return { snapshot: render(n), cursor: n ? String(n) : undefined }
  })
  const button = (label: string) => Array.from(document.querySelectorAll('button')).find(n => n.textContent === label)!
  try {
    if (sidebar) vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const { id, ...body } = JSON.parse(String(init.body))
      expect(id).toBe('answer')
      return Response.json(await request(body, init.signal!))
    })
    await act(async () => root.render(sidebar
      ? createElement(Sidebar, { id: 'answer' })
      : createElement(Program, { request })))
    expect(document.body.textContent).not.toMatch(/原卡|提交|同步|确认|登录码|编辑码/)
    expect(document.querySelector('.wm-primary')?.getAttribute('aria-pressed')).toBe('false')
    await act(async () => { button('加 2').click(); button('加 2').click() })
    expect(request).toHaveBeenCalledTimes(2)
    await act(async () => hold.resolve())
    expect(request).toHaveBeenLastCalledWith({ op: 'act', cursor: '2', action: 'add', value: undefined }, expect.anything())
    expect(document.querySelector('.wm-metric')?.textContent).toBe('数量4件')
    expect(document.querySelector('.wm-primary')?.getAttribute('aria-pressed')).toBe('true')
    await openTools()
    await act(async () => button('重置页面').click())
    expect(pageTools().getAttribute('aria-expanded')).toBe('false')
    await openTools()
    expect(document.querySelector('.wm-metric')?.textContent).toBe('数量0件')
    revoked = true
    await act(async () => { win.dispatchEvent(new win.Event('focus')) })
    expect(document.querySelector('.wm-program-view')).toBeFalsy()
    expect(document.body.textContent).toContain('交互已失效')
    expect(document.querySelector('button')).toBeFalsy()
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
        expect(document.body.textContent).not.toMatch(/跟随|second|third/)
        await openTools()
        expect(button('暂停跟随')).toBeUndefined()
        expect(button('first 1')).toBeDefined()
        return
      }
      next = 'fourth'
      await refresh()
      expect(button(reason.endsWith('edited') ? 'second 3' : 'second 2')).toBe(active)
      expect(document.body.textContent).not.toMatch(/跟随|转发|初始说明/)
      await openTools()
      expect(button('暂停跟随')).toBeDefined()
      await act(async () => button('查看新题').click())
      expect(button('fourth 1')).toBeDefined()
    } finally {
      await act(async () => root.unmount())
      vi.restoreAllMocks()
      vi.unstubAllGlobals()
    }
  })

it('retries a failed load in place, shares only the current answer, then clears all actions on denial', async () => {
  const { win } = setupWindow()
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.querySelector('main')!)
  const id = 'a'.repeat(32)
  const writeText = vi.fn()
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  vi.stubGlobal('location', { origin: 'https://example.org' })
  const fetch = vi.fn()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(Response.json({ snapshot: { tree: '我的试算', summary: '上文' } }))
    .mockResolvedValueOnce(new Response('', { status: 403 }))
  vi.stubGlobal('fetch', fetch)
  try {
    await act(async () => root.render(createElement(Sidebar, { id })))
    expect(document.querySelector('button')!.textContent).toBe('重试')
    await act(async () => document.querySelector('button')!.click())
    expect(document.body.textContent).toContain('我的试算')
    expect(document.body.textContent).not.toMatch(/重试|上文|重置|复制|跟随/)
    await openTools()
    expect(document.body.textContent).not.toMatch(/导出|跟随/)
    const escape = new win.Event('keydown', { bubbles: true })
    Object.defineProperty(escape, 'key', { value: 'Escape' })
    await act(async () => { document.querySelector('[role=group] button')!.dispatchEvent(escape) })
    expect(document.body.textContent).not.toMatch(/重置|复制/)
    await openTools()
    const copy = Array.from(document.querySelectorAll('button')).find(button => button.textContent === '复制本题链接')
    await act(async () => copy!.click())
    expect(writeText).toHaveBeenCalledWith('https://example.org/workmate-live#' + id)
    await act(async () => { win.dispatchEvent(new win.Event('focus')) })
    expect(document.querySelector('button')).toBeFalsy()
    expect(document.body.textContent).not.toMatch(/重试|我的试算|上文|重置|复制/)
    expect(fetch).toHaveBeenCalledTimes(3)
    for (const [url, init] of fetch.mock.calls) {
      expect(url).toBe('/workmate-live')
      expect(init.credentials).toBe('omit')
      expect(JSON.parse(init.body)).toEqual({ op: 'read', id })
    }
  } finally {
    await act(async () => root.unmount())
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})

it('copies only the selected answer from a legacy watch and clears it on revoked share', async () => {
  setupWindow()
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.querySelector('main')!)
  const writeText = vi.fn()
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  vi.stubGlobal('location', { origin: 'https://example.org' })
  const id = 'a'.repeat(32)
  const selected = 'b'.repeat(32)
  const denied = { unavailable: true, ended: true, error: '权限已失效' }
  let revoked = false
  const share = vi.fn()
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    if (body.op === 'follow') return Response.json({ watch: 'first', expires: Date.now() + 60000 })
    if (body.op === 'leave') return Response.json({})
    if (body.op === 'share') {
      share(body)
      return Response.json(revoked ? denied : { share: selected })
    }
    if (revoked) return Response.json(denied)
    if (body.candidate) return Response.json({ snapshot: { tree: '新题' }, watch: 'second' })
    return Response.json({ snapshot: { tree: '原题' }, next: 'candidate' })
  })
  const copy = () => act(async () => {
    const button = Array.from(document.querySelectorAll('button')).find(node => node.textContent === '复制本题链接')
    button!.click()
  })
  try {
    await act(async () => root.render(createElement(Sidebar, { id, ticket: 'legacy' })))
    expect(document.body.textContent).toContain('新题')
    await openTools()
    await copy()
    expect(share).toHaveBeenCalledWith({ op: 'share', watch: 'second', view: 'candidate' })
    expect(writeText).toHaveBeenCalledWith('https://example.org/workmate-live#' + selected)
    await act(async () => pageTools().click())
    await openTools()
    revoked = true
    await copy()
    expect(writeText).toHaveBeenCalledOnce()
    expect(document.body.textContent).not.toMatch(/新题|原题|跟随|重试|复制/)
    expect(document.querySelector('button')).toBeFalsy()
  } finally {
    await act(async () => root.unmount())
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})
