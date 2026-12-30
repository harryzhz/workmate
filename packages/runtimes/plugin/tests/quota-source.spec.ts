import { mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createCodexRuntime } from '../src/runtime/codex-runtime.js'
import { BUILTIN_RUNTIMES } from '../src/runtime/config.js'
import type { ExternalRuntimeDefinition } from '../src/runtime/definition.js'
import { RuntimeProfileStore } from '../src/runtime/profile-store.js'
import { ExternalRuntimeRegistry } from '../src/runtime/registry.js'
import type { RuntimeQuotaProbeOutcome } from '../src/runtime/quota/types.js'

const cleanups: Array<() => Promise<void>> = []
const sample = (): RuntimeQuotaProbeOutcome => ({
  status: 'ok', fetchedAtMs: Date.now(), accountFingerprint: 'account-a',
  groups: [{ id: 'plan', name: '', windows: [
    { id: 'daily', label: 'day', kind: 'daily', remainingPct: 68 },
  ] }],
})
const error = (): RuntimeQuotaProbeOutcome => ({
  status: 'error', error: 'offline', fetchedAtMs: Date.now(),
})

function fixture(probe: NonNullable<ExternalRuntimeDefinition['probeSubscriptionQuota']>) {
  const home = mkdtempSync(join(tmpdir(), 'quota-source-'))
  const spec = {
    ...BUILTIN_RUNTIMES.find(r => r.id === 'trae')!,
    command: process.execPath, commandCandidates: [process.execPath], env: { TRAE_HOME: home },
  }
  const registry = new ExternalRuntimeRegistry()
  const runtime = createCodexRuntime(spec)
  registry.register({ ...runtime, probeSubscriptionQuota: probe })
  registry.attachProfileStore(new RuntimeProfileStore({ dataDir: home, specs: [spec] }))
  cleanups.push(async () => {
    await registry.dispose()
    rmSync(home, { recursive: true, force: true })
  })
  return { home, list: registry.listSubscriptionQuotas.bind(registry) }
}

afterEach(async () => {
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

it('never reuses a removed discovery slot after same-name recreation, but keeps other slots', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  let offline = false
  const { home, list } = fixture(async profile => {
    if (offline) return error()
    return { ...sample(), accountFingerprint: profile ? 'profile-account' : 'default-account' }
  })
  const file = join(home, 'sample.traecli.toml')
  writeFileSync(file, 'model = "example"')
  vi.setSystemTime(Date.now() + 5_100)
  expect((await list()).items).toHaveLength(2)
  offline = true
  unlinkSync(file)
  vi.setSystemTime(Date.now() + 5_100)
  expect((await list()).items).toMatchObject([{ key: 'trae', stale: true }])
  writeFileSync(file, 'model = "example"')
  vi.setSystemTime(Date.now() + 5_100)
  const first = await list({ refresh: true, progress: 'start' })
  expect(first.items).toMatchObject([{ key: 'trae', refreshing: true }])
  let last = first
  while (last.nextCursor) last = await list({ progress: last.nextCursor })
  expect(last.items).toMatchObject([
    { key: 'trae', status: 'ok', stale: true },
    { key: 'trae:sample', status: 'error', groups: [] },
  ])
})

it.each(['auth.json', 'traecli.toml'])('checks %s before the TTL cache, replay and stale fallback', async file => {
  let offline = false
  const { home, list } = fixture(async (_, opts) => {
    if (offline) return error()
    const reading = sample()
    opts?.onReading?.(reading)
    return reading
  })
  const path = join(home, file)
  writeFileSync(path, 'old')
  const initial = await list({ refresh: true, progress: 'start' })
  const previous = await list()
  expect(previous.items[0]?.status).toBe('ok')
  expect(initial.nextCursor).toBeTruthy()
  offline = true
  expect((await list()).items).toEqual(previous.items)
  writeFileSync(join(home, 'new'), 'new')
  renameSync(join(home, 'new'), path)
  expect(await list({ progress: initial.nextCursor })).toMatchObject({ invalidated: true, items: [] })
  const current = await list({ progress: 'start' })
  expect(current.items).toMatchObject([{ key: 'trae', status: 'error', groups: [] }])
  expect((await list({ refresh: true })).items).toMatchObject([{ status: 'error', groups: [] }])
  for (const secret of [home, file, 'account-a']) expect(JSON.stringify(previous)).not.toContain(secret)
})

it('invalidates a pending read if the login changes while the provider is running', async () => {
  const reply = Promise.withResolvers<RuntimeQuotaProbeOutcome>()
  let first = true
  const { home, list } = fixture(async () => first ? reply.promise : error())
  const pending = list({ progress: 'start' })
  writeFileSync(join(home, 'auth.json'), 'changed')
  first = false
  reply.resolve(sample())
  await expect(pending).resolves.toMatchObject({ invalidated: true, items: [] })
  expect((await list()).items).toMatchObject([{ status: 'error', groups: [] }])
})

it('keeps the original timestamp only while the same effective launch remains authorized', async () => {
  let offline = false
  const { list } = fixture(async () => offline ? error() : sample())
  const original = await list()
  offline = true
  const retry = await list({ refresh: true })
  expect(retry.items).toMatchObject([{ status: 'ok', stale: true, fetchedAtMs: original.items[0]!.fetchedAtMs }])
  try {
    vi.stubEnv('QUOTA_TEST_LAUNCH', 'different')
    expect((await list()).items).toMatchObject([{ status: 'error', groups: [] }])
  } finally {
    vi.unstubAllEnvs()
  }
})
