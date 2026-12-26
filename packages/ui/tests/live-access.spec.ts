import { afterEach, describe, expect, it, vi } from 'vitest'
import { bridgeApi } from '../src/api.js'
import { liveAccessForSession } from '../src/live/access.js'

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('Live session access', () => {
  it('shares a read across answers, isolates sessions, revokes and stops polling on disposal', async () => {
    vi.useFakeTimers()
    const page = Object.assign(new EventTarget(), { hidden: false })
    vi.stubGlobal('document', page)
    vi.stubGlobal('window', new EventTarget())
    const api = vi.spyOn(bridgeApi, 'liveScope').mockImplementation(async id => ({ scope: id === 'one' ? 'label' : null }))
    const get = liveAccessForSession()
    const first = get('one')
    const other = get('two')
    const stop1 = first.subscribe(vi.fn())
    const stop2 = get('one').subscribe(vi.fn())
    const stop3 = other.subscribe(vi.fn())
    await vi.advanceTimersByTimeAsync(1)
    expect(api).toHaveBeenCalledTimes(2)
    expect(first.snapshot()).toEqual({ scope: 'label' })
    expect(other.snapshot()).toBeNull()
    stop1()
    api.mockRejectedValue(new Error('revoked'))
    await vi.advanceTimersByTimeAsync(15000)
    expect(first.snapshot()).toBeNull()
    expect(api).toHaveBeenCalledTimes(4)
    stop2()
    stop3()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('discards a late grant after hiding the page and aborts the pending read', async () => {
    vi.useFakeTimers()
    const page = Object.assign(new EventTarget(), { hidden: false })
    vi.stubGlobal('window', new EventTarget())
    vi.stubGlobal('document', page)
    let resolve!: (value: { scope: string }) => void
    const api = vi.spyOn(bridgeApi, 'liveScope').mockImplementation(() => new Promise(done => { resolve = done }))
    const reader = liveAccessForSession()('session')
    const stop = reader.subscribe(vi.fn())
    page.hidden = true
    page.dispatchEvent(new Event('visibilitychange'))
    expect(api.mock.calls[0]![1].aborted).toBe(true)
    resolve({ scope: 'late' })
    await vi.advanceTimersByTimeAsync(1)
    expect(reader.snapshot()).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
    stop()
  })
})
