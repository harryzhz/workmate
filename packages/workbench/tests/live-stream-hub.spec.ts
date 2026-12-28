import { getEventListeners } from 'node:events'
import { MAX_PAGE_BYTES } from '@workmate/live'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LiveStreamHub, type LiveStreamEvent } from '../src/live/stream-hub.js'

const header = 'answer\n```workmate-page\n'
const initial = header + '<p>First</p>'
const next = initial + '<p>Second</p>'

afterEach(() => { vi.useRealTimers() })

describe('process-local page preview hub', () => {
  it('keeps only a validated static snapshot, coalesces duplicates and never infers publication from a closed fence', () => {
    const hub = new LiveStreamHub()
    const owner = new AbortController()
    const viewer = new AbortController()
    const key = hub.open(owner.signal)!
    const seen: LiveStreamEvent[] = []
    const off = hub.subscribe(key, event => seen.push(event), viewer.signal)!
    expect(seen).toEqual([{ type: 'snapshot' }])
    hub.frame(key, initial)
    const first = hub.snapshot(key)
    expect(first?.markup).toBe('<p>First</p>')
    hub.frame(key, initial)
    hub.frame(key, initial + '<style>')
    expect(hub.snapshot(key)).toBe(first)
    hub.frame(key, next + '<script>const notPublic = 1')
    expect(hub.snapshot(key)).toMatchObject({ hasScriptPending: true, markup: '<p>First</p><p>Second</p>' })
    const reconnect = vi.fn()
    hub.subscribe(key, reconnect, viewer.signal)
    expect(reconnect).toHaveBeenCalledWith({ type: 'snapshot', frame: hub.snapshot(key) })
    hub.frame(key, next + '<script>const notPublic = 1</script>\n```')
    expect(JSON.stringify(seen)).not.toContain('notPublic')
    expect(JSON.stringify(seen)).not.toContain('workmate-page')
    expect(seen.map(e => e.type)).toEqual(['snapshot', 'frame', 'frame'])
    hub.commit(key)
    expect(seen.at(-1)).toEqual({ type: 'commit' })
    expect(hub.snapshot(key)).toBeUndefined()
    expect(getEventListeners(owner.signal, 'abort')).toHaveLength(0)
    expect(getEventListeners(viewer.signal, 'abort')).toHaveLength(0)
    off()
    hub.frame(key, initial)
    expect(seen).toHaveLength(4)
    hub.dispose()
  })

  it('retains the last verified frame across CSS budget exhaustion and still honors revocation', () => {
    const hub = new LiveStreamHub()
    const key = hub.open(new AbortController().signal)!
    const listener = vi.fn()
    hub.subscribe(key, listener, new AbortController().signal)
    const rule = '#a:checked~output{display:block}'
    const first = header + '<style>' + rule.repeat(80) + '</style><section><input type="radio" id="a" name="x">' +
      '<output>当前值</output></section>'
    hub.frame(key, first)
    const held = hub.snapshot(key)
    expect(held?.markup).toContain('当前值')
    const dense = first + '<div>' + '<i></i>'.repeat(1400) + '</div>'
    hub.frame(key, dense)
    hub.frame(key, dense + '\n```')
    expect(hub.snapshot(key)).toBe(held)
    expect(listener).toHaveBeenCalledTimes(2)
    hub.frame(key, dense + '<input onclick="bad()">')
    expect(listener).toHaveBeenLastCalledWith({ type: 'revoke' })
    expect(hub.snapshot(key)).toBeUndefined()
    hub.dispose()
  })

  it('clears a corrected block that no longer includes the page', () => {
    const hub = new LiveStreamHub()
    const key = hub.open(new AbortController().signal)!
    const listener = vi.fn()
    hub.subscribe(key, listener, new AbortController().signal)
    hub.frame(key, initial)
    hub.frame(key, 'ordinary text')
    expect(listener).toHaveBeenLastCalledWith({ type: 'abort' })
    expect(hub.snapshot(key)).toBeUndefined()
    hub.dispose()
  })

  it('notifies remaining subscribers and releases every stream even when listeners throw', () => {
    vi.useFakeTimers()
    const onError = vi.fn()
    const hub = new LiveStreamHub(onError)
    const viewer = new AbortController()
    const failed = new Error('subscriber failure')
    const broken = (event: LiveStreamEvent) => { if (event.type !== 'snapshot') throw failed }
    const listener = vi.fn()
    const owners = Array.from({ length: 4 }, () => new AbortController())
    const keys = owners.map(owner => {
      const key = hub.open(owner.signal)!
      hub.subscribe(key, broken, viewer.signal)
      hub.subscribe(key, listener, viewer.signal)
      return key
    })
    expect(() => hub.frame(keys[0]!, initial)).toThrow(failed)
    expect(listener).toHaveBeenLastCalledWith({ type: 'frame', frame: hub.snapshot(keys[0]!) })
    expect(() => hub.revoke(keys[0]!)).toThrow(failed)
    expect(listener).toHaveBeenLastCalledWith({ type: 'revoke' })
    owners[1]!.abort()
    expect(onError).toHaveBeenCalledWith(failed)
    expect(() => hub.dispose()).toThrow(AggregateError)
    expect(listener.mock.calls.filter(([event]) => event.type === 'abort')).toHaveLength(3)
    expect(vi.getTimerCount()).toBe(0)
    expect(getEventListeners(viewer.signal, 'abort')).toHaveLength(0)
    for (const owner of owners) expect(getEventListeners(owner.signal, 'abort')).toHaveLength(0)
  })

  it.each(['<input onclick="bad()">', '<img src="https://example.invalid/x">', 'x'.repeat(MAX_PAGE_BYTES)])(
    'revokes immediately on unsafe or oversized input %#', last => {
      const hub = new LiveStreamHub()
      const key = hub.open(new AbortController().signal)!
      hub.frame(key, initial)
      const listener = vi.fn()
      hub.subscribe(key, listener, new AbortController().signal)
      hub.frame(key, initial + last)
      expect(listener).toHaveBeenLastCalledWith({ type: 'revoke' })
      hub.frame(key, next)
      expect(hub.snapshot(key)).toBeUndefined()
      hub.dispose()
    },
  )

  it('bounds concurrent streams and listeners, expires idle attempts and releases timers on disposal', () => {
    vi.useFakeTimers()
    const hub = new LiveStreamHub()
    const sources = Array.from({ length: 33 }, () => new AbortController())
    const keys = sources.map(source => hub.open(source.signal))
    expect(keys.filter(Boolean)).toHaveLength(32)
    expect(vi.getTimerCount()).toBe(32)
    const key = keys[0]!
    const listener = vi.fn()
    const viewer = new AbortController()
    const remove = hub.subscribe(key, listener, viewer.signal)!
    for (let i = 1; i < 8; i++) expect(hub.subscribe(key, vi.fn(), viewer.signal)).toBeTypeOf('function')
    expect(hub.subscribe(key, vi.fn(), viewer.signal)).toBeUndefined()
    remove()
    expect(hub.subscribe(key, listener, viewer.signal)).toBeTypeOf('function')
    remove()
    vi.advanceTimersByTime(120_000)
    expect(listener).toHaveBeenLastCalledWith({ type: 'abort' })
    expect(vi.getTimerCount()).toBe(0)
    for (const source of sources) expect(getEventListeners(source.signal, 'abort')).toHaveLength(0)
    expect(getEventListeners(viewer.signal, 'abort')).toHaveLength(0)
    const fresh = hub.open(sources[0]!.signal)!
    hub.frame(fresh, next)
    hub.dispose()
    expect(hub.snapshot(fresh)).toBeUndefined()
    expect(hub.open(sources[0]!.signal)).toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('handles viewer disconnect and cancellation independently; stale keys cannot mutate or revoke another attempt', () => {
    const hub = new LiveStreamHub()
    const attempt = new AbortController()
    const viewer = new AbortController()
    const key = hub.open(attempt.signal)!
    const other = hub.open(new AbortController().signal)!
    hub.frame(other, next)
    const listener = vi.fn()
    hub.subscribe(key, listener, viewer.signal)
    viewer.abort()
    hub.frame(key, initial)
    expect(hub.snapshot(key)?.markup).toContain('First')
    expect(listener).toHaveBeenCalledTimes(1)
    expect(hub.subscribe(key, listener, viewer.signal)).toBeUndefined()
    attempt.abort()
    expect(hub.open(attempt.signal)).toBeUndefined()
    hub.frame(key, initial)
    hub.revoke(key)
    expect(hub.snapshot(key)).toBeUndefined()
    expect(hub.snapshot(other)?.markup).toContain('Second')
    hub.dispose()
  })
})
