import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExternalRuntimeDefinition } from '../src/runtime/definition.js'
import { RuntimeSubscriptionQuotaService } from '../src/runtime/quota/quota-service.js'
import type { RuntimeQuotaProbeOutcome } from '../src/runtime/quota/types.js'

function target(id: string, probeSubscriptionQuota: NonNullable<ExternalRuntimeDefinition['probeSubscriptionQuota']>) {
  const runtime: ExternalRuntimeDefinition = {
    id, displayName: id, providerId: id, description: '', defaultModel: '', fallbackModels: [],
    probeModels: async () => [], createDriver: () => { throw new Error('not used') },
    probeSubscriptionQuota,
  }
  return { runtime }
}

function sample(pct: number): RuntimeQuotaProbeOutcome {
  return {
    status: 'ok', fetchedAtMs: Date.now(), groups: [{ id: 'plan', name: '', windows: [
      { id: 'week', kind: 'weekly', label: '周额度', remainingPct: pct },
    ] }],
  }
}

const start = { refresh: true, progress: 'start' }
const invalid = { items: [], invalidated: true }
let service: RuntimeSubscriptionQuotaService

function staggered() {
  const middle = Promise.withResolvers<RuntimeQuotaProbeOutcome>()
  const slow = Promise.withResolvers<RuntimeQuotaProbeOutcome>()
  const fast = vi.fn(async () => sample(52))
  let signal!: AbortSignal
  const targets = [
    target('fast', fast),
    target('middle', async () => middle.promise),
    target('slow', async (_, options) => {
      signal = options!.signal!
      return slow.promise
    }),
  ]
  service = new RuntimeSubscriptionQuotaService({ getTargets: () => targets })
  return { fast, middle, slow, cancelled: () => signal.aborted }
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => {
  service.dispose()
  vi.useRealTimers()
})

describe('subscription quota read retries', () => {
  it('identifies completed cache hits and separates product names from local aliases', async () => {
    const builtin = target('codex', async () => sample(81))
    const custom = target('custom', async () => sample(42))
    service = new RuntimeSubscriptionQuotaService({ getTargets: () => [
      { runtime: { ...builtin.runtime, displayName: 'Local alias' } },
      custom,
    ] })
    const first = await service.list()
    expect(first.cached).toBeUndefined()
    expect(first.items[0]).toMatchObject({ runtimeName: 'Local alias', publicRuntimeName: 'Codex' })
    expect(first.items[1]?.publicRuntimeName).toBeUndefined()
    expect(await service.list({ progress: 'start' })).toEqual({ ...first, cached: true })
    expect((await service.list(start)).cached).toBeUndefined()
  })

  it('keeps delivery checks local to each view and never probes again to validate a cached item', async () => {
    const probe = vi.fn(async () => sample(52))
    const entry = target('sample', probe)
    service = new RuntimeSubscriptionQuotaService({ getTargets: () => [entry] })
    const first = await service.list()
    const checks: Array<() => boolean> = []
    const readCached = () => service.list({ progress: 'start', onValidityCheck: check => checks.push(check) })
    const cached = await readCached()
    expect(structuredClone(cached)).toEqual({ ...first, cached: true })
    expect(Object.keys(cached).sort()).toEqual(['cached', 'generatedAtMs', 'items', 'ttlMs'])
    expect(checks[0]!()).toBe(true)
    service.invalidate()
    expect(checks[0]!()).toBe(false)
    expect(probe).toHaveBeenCalledOnce()
    await service.list()
    await readCached()
    expect(checks[0]!()).toBe(false)
    expect(checks[1]!()).toBe(true)
    service.dispose()
    expect(checks[1]!()).toBe(false)
    expect(probe).toHaveBeenCalledTimes(2)
  })

  it('replays the lost response without changing its cursor or disturbing another tab', async () => {
    const { middle, slow, fast } = staggered()
    const [tab, sibling] = await Promise.all([service.list(start), service.list(start)])
    const retry = { progress: tab.nextCursor }
    const delivered = service.list(retry)
    middle.resolve(sample(63))
    const lost = await delivered
    expect(lost.items).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(120)
    expect(await service.list(retry)).toEqual(lost)
    const other = await service.list({ progress: sibling.nextCursor })
    expect(other.items).toEqual(lost.items)
    expect(other.nextCursor).not.toBe(lost.nextCursor)
    const finalRequest = { progress: lost.nextCursor }
    const next = service.list(finalRequest)
    slow.resolve(sample(21))
    const final = await next
    expect(final.items).toHaveLength(3)
    expect(final.nextCursor).toBeUndefined()
    expect(await service.list(finalRequest)).toEqual(final)
    expect(await service.list({ progress: other.nextCursor })).toEqual(final)
    expect(fast).toHaveBeenCalledOnce()
  })

  it('coalesces overlapping retries with independent aborts and no orphaned handoffs', async () => {
    const { middle, cancelled } = staggered()
    const first = await service.list(start)
    const next = { progress: first.nextCursor }
    const controller = new AbortController()
    const abandoned = service.list({ ...next, signal: controller.signal })
    const a = service.list(next)
    const b = service.list(next)
    controller.abort()
    await expect(abandoned).rejects.toMatchObject({ name: 'AbortError' })
    expect(cancelled()).toBe(false)
    middle.resolve(sample(49))
    const partial = await a
    expect(await b).toEqual(partial)
    const last = new AbortController()
    const poll = service.list({ progress: partial.nextCursor, signal: last.signal })
    last.abort()
    await expect(poll).rejects.toMatchObject({ name: 'AbortError' })
    expect(cancelled()).toBe(true)
    expect(await service.list(next)).toMatchObject(invalid)
    expect(await service.list({ progress: partial.nextCursor })).toMatchObject(invalid)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not renew an abandoned cursor on retries, even at the reader limit', async () => {
    const { middle, cancelled } = staggered()
    const tab = await service.list(start)
    const poll = { progress: tab.nextCursor }
    const pending = service.list(poll)
    middle.resolve(sample(62))
    const partial = await pending
    await Promise.all(Array.from({ length: 127 }, () => service.list(start)))
    await expect(service.list(start)).rejects.toThrow('查询过多')
    await vi.advanceTimersByTimeAsync(4999)
    expect(await service.list(poll)).toEqual(partial)
    await vi.advanceTimersByTimeAsync(1)
    expect(await service.list(poll)).toMatchObject(invalid)
    expect(await service.list({ progress: partial.nextCursor })).toMatchObject(invalid)
    expect(cancelled()).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps the terminal result of the requested run after a second run completes, without probing again', async () => {
    let hits = 0
    const fast = target('fast', async (_, options) => {
      const result = sample(++hits)
      options?.onReading?.(result)
      return result
    })
    service = new RuntimeSubscriptionQuotaService({ getTargets: () => [fast] })
    const a = await service.list(start)
    const first = await service.list()
    const second = await service.list({ refresh: true })
    expect(first.items).not.toEqual(second.items)
    await vi.advanceTimersByTimeAsync(4999)
    expect(await service.list({ progress: a.nextCursor })).toEqual(first)
    expect(await service.list({ progress: a.nextCursor + '0' })).toMatchObject(invalid)
    expect(await service.list()).toEqual(second)
    await vi.advanceTimersByTimeAsync(1)
    expect(await service.list({ progress: a.nextCursor })).toMatchObject(invalid)
    expect(hits).toBe(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('bounds completed generations under rapid refreshes and releases their timers on disposal', async () => {
    const fast = target('fast', async (_, options) => {
      const result = sample(19)
      options?.onReading?.(result)
      return result
    })
    service = new RuntimeSubscriptionQuotaService({ getTargets: () => [fast] })
    const cursors: string[] = []
    for (let i = 0; i < 65; i++) {
      const [partial] = await Promise.all([service.list(start), service.list({ refresh: true })])
      cursors.push(partial.nextCursor!)
    }
    expect(new Set(cursors).size).toBe(65)
    expect(await service.list({ progress: cursors[0] })).toMatchObject(invalid)
    expect(await service.list({ progress: cursors[1] })).toEqual(await service.list())
    service.dispose()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('never revives a cancelled or expired cursor at completion and clears all results on invalidation', async () => {
    const { middle, slow } = staggered()
    const [cancelled, expired, live] = await Promise.all([service.list(start), service.list(start), service.list(start)])
    const controller = new AbortController()
    const abort = service.list({ progress: cancelled.nextCursor, signal: controller.signal })
    const wait = service.list({ progress: live.nextCursor })
    controller.abort()
    await expect(abort).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(5100)
    middle.resolve(sample(19))
    const partial = await wait
    slow.resolve(sample(20))
    const complete = await service.list()
    expect(await service.list({ progress: cancelled.nextCursor })).toMatchObject(invalid)
    expect(await service.list({ progress: expired.nextCursor })).toMatchObject(invalid)
    expect(await service.list({ progress: partial.nextCursor })).toEqual(complete)
    service.invalidate()
    expect(await service.list({ progress: partial.nextCursor })).toMatchObject(invalid)
    expect(await service.list({ progress: live.nextCursor })).toMatchObject(invalid)
    expect(vi.getTimerCount()).toBe(0)
  })
})
