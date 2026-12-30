import { createWindow } from '@mixmark-io/domino'
import { act, createElement } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bridgeApi, configureBridgeTransport } from '../src/api.js'
import type { RuntimeSubscriptionQuotaItem, RuntimeSubscriptionQuotasPayload } from '../src/types.js'
import { ObservabilityView } from '../src/views/ObservabilityView.js'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Button: ({ size, variant, icon, ...props }: Record<string, unknown>) => createElement('button', props),
  IconRefreshOutlineRegular: () => null,
  IconChevronDownOutlineRegular: () => null,
  Menu: () => null,
  useDismissOnOutsidePointer: () => undefined,
  usePointerGrace: () => ({ arm: () => undefined, cancel: () => undefined }),
}))
vi.mock('../src/components/CollabTaskDrawer.js', () => ({ CollabTaskDrawer: () => null }))

const stamp = new Date(2026, 0, 2, 3, 4, 5).getTime()
function reading(key: string, pct: number, fetchedAtMs = stamp): RuntimeSubscriptionQuotaItem {
  return {
    key, runtimeName: key, runtimeId: key, status: 'ok', fetchedAtMs,
    groups: [{ id: 'plan', name: '', windows: [
      { id: 'week', kind: 'weekly', label: '周额度', remainingPct: pct },
    ] }],
  }
}

let root: Root
const onToast = vi.fn()
const calls: Array<{
  path: string
  signal: AbortSignal
  reply: (items: RuntimeSubscriptionQuotaItem[], extra?: Partial<RuntimeSubscriptionQuotasPayload>) => void
  reject: (error: Error) => void
}> = []
const render = () => act(async () => {
  root.render(createElement(ObservabilityView, { cockpit: null, bots: [], runtimes: [], models: [], onToast }))
})
const click = (selector: string) => act(async () => {
  document.querySelector<HTMLButtonElement>(selector)!.click()
})
const panel = () => document.querySelector('section[aria-label="订阅额度"]')!
const refresh = 'section[aria-label="订阅额度"] .fb-obs-panel-head button'
const pageRefresh = '.fb-obs-bar-right button'
const states = () => Array.from(document.querySelectorAll('[data-quota-state]'), tile =>
  [tile.getAttribute('data-quota-state'), tile.getAttribute('data-fetched-at-ms')])
const startPath = '/observability/runtime-quotas?refresh=1&progress=start'

beforeEach(async () => {
  const win = createWindow('<main></main>')
  vi.stubGlobal('window', win)
  vi.stubGlobal('document', win.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  root = createRoot(document.querySelector('main')!)
  vi.spyOn(bridgeApi, 'observability').mockRejectedValue(new Error('overview offline'))
  vi.spyOn(bridgeApi, 'observabilityActivityMatrix').mockRejectedValue(new Error('matrix offline'))
  configureBridgeTransport({
    call: (_channel, _endpoint, payload, signal) => new Promise((resolve, reject) => {
      calls.push({
        path: (payload as { path: string }).path, signal: signal!, reject,
        reply: (items, extra) => resolve({
          ok: true, value: { generatedAtMs: Date.now(), ttlMs: 30_000, items, ...extra },
        }),
      })
    }),
  })
})

afterEach(async () => {
  await act(async () => root.unmount())
  configureBridgeTransport(undefined)
  calls.length = 0
  vi.clearAllMocks()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('overview quota refresh', () => {
  it('renders each snapshot before the slower results, preserving sample times and rejecting duplicate refreshes', async () => {
    await render()
    expect(calls[0]!.path).toBe(startPath)
    expect(states()).toEqual([])
    expect(panel().getAttribute('aria-busy')).toBe('true')
    const cached = { ...reading('slow', 65), refreshing: true }
    const fresh = reading('fast', 34, stamp + 5000)
    await act(async () => calls[0]!.reply([cached], { nextCursor: 'run+1:2' }))
    expect(calls[1]!.path).toBe('/observability/runtime-quotas?progress=run%2B1%3A2')
    expect(calls[1]!.signal).toBe(calls[0]!.signal)
    expect(states()).toEqual([['refreshing', String(stamp)]])
    expect(panel().textContent).toContain('CLI 返回于 03:04:05')
    expect(panel().textContent).toContain('更新中')
    await act(async () => calls[1]!.reply([cached, fresh], { nextCursor: 'run2' }))
    expect(states()).toEqual([['refreshing', String(stamp)], ['fresh', String(stamp + 5000)]])
    expect(panel().textContent).toContain('34%')
    expect(panel().getAttribute('aria-busy')).toBe('true')
    expect(document.querySelector<HTMLButtonElement>(refresh)?.disabled).toBe(true)
    await click(pageRefresh)
    expect(calls).toHaveLength(3)
    const stale = { ...reading('slow', 65), stale: true, error: '上游限流' }
    await act(async () => calls[2]!.reply([stale, fresh]))
    expect(panel().getAttribute('aria-busy')).toBeNull()
    expect(states()).toEqual([['stale', String(stamp)], ['fresh', String(stamp + 5000)]])
    expect(panel().textContent).toContain('刷新失败 · 缓存')
    await click(refresh)
    expect(calls[3]!.path).toBe(startPath)
    expect(states()).toEqual([['refreshing', String(stamp)], ['refreshing', String(stamp + 5000)]])
    await act(async () => calls[3]!.reply([fresh]))
    expect(states()).toEqual([['fresh', String(stamp + 5000)]])
    await click(pageRefresh)
    expect(calls[4]!.path).toBe(startPath)
    await act(async () => calls[4]!.reply([]))
    expect(panel()).toBeFalsy()
  })

  it('aborts on pane exit and unmount, ignores late replies and clears prior accounts on invalidation', async () => {
    await render()
    await act(async () => calls[0]!.reply([reading('prior', 55)], { nextCursor: 'a' }))
    await click('.fb-seg-tab:nth-of-type(2)')
    expect(calls[1]!.signal.aborted).toBe(true)
    await click('.fb-seg-tab:nth-of-type(1)')
    expect(states()).toEqual([])
    expect(calls[2]!.path).toBe(startPath)
    await act(async () => calls[2]!.reply([reading('current', 80)], { nextCursor: 'b' }))
    await act(async () => calls[1]!.reply([reading('prior', 75)], { nextCursor: 'late' }))
    expect(calls).toHaveLength(4)
    expect(panel().textContent).toContain('80%')
    expect(panel().textContent).not.toContain('prior')
    await act(async () => calls[3]!.reply([], { invalidated: true }))
    expect(states()).toEqual([])
    expect(panel().textContent).toContain('失效')
    await click(refresh)
    await act(async () => root.render(null))
    expect(calls[4]!.signal.aborted).toBe(true)
    await act(async () => calls[4]!.reject(new Error('late')))
    expect(onToast).not.toHaveBeenCalled()
  })

  it('preserves the background TTL and cannot let a superseded background read replace a manual result', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(stamp)
    Object.defineProperty(document, 'visibilityState', { value: 'visible' })
    const tick = () => act(async () => { document.dispatchEvent(new window.Event('visibilitychange')) })
    await render()
    await act(async () => calls[0]!.reply([reading('slow', 67)]))
    await tick()
    expect(calls).toHaveLength(1)
    now.mockReturnValue(stamp + 30_001)
    await tick()
    await tick()
    expect(calls).toHaveLength(2)
    expect(calls[1]!.path).toBe('/observability/runtime-quotas?progress=start')
    await click(refresh)
    expect(calls[1]!.signal.aborted).toBe(true)
    expect(calls[2]!.path).toBe(startPath)
    await act(async () => calls[2]!.reply([reading('new', 22, stamp + 30_002)]))
    await act(async () => calls[1]!.reply([reading('prior', 77)]))
    await tick()
    expect(calls).toHaveLength(3)
    expect(panel().textContent).toContain('22%')
    expect(panel().textContent).not.toContain('77%')
  })

  it('retains completed items and marks waiting snapshots as cached on a continuation failure', async () => {
    await render()
    await act(async () => calls[0]!.reply([reading('old', 82)]))
    await click(refresh)
    const fast = reading('fast', 44, stamp + 3000)
    await act(async () => calls[1]!.reply([fast, { ...reading('old', 82), refreshing: true }], { nextCursor: 'a' }))
    await act(async () => calls[2]!.reject(new Error('断开连接')))
    expect(states()).toEqual([['fresh', String(stamp + 3000)], ['stale', String(stamp)]])
    expect(panel().getAttribute('aria-busy')).toBeNull()
    expect(panel().textContent).toContain('刷新失败')
    expect(onToast).toHaveBeenCalledWith('订阅额度刷新失败：断开连接', false)
    expect(document.querySelector<HTMLButtonElement>(refresh)?.disabled).toBe(false)
  })
})
