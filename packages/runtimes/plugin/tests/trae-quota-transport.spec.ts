import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { CodexTransportFactoryOptions, JsonRpcTransport } from '@workmate/runtime-codex'
import { BUILTIN_RUNTIMES } from '../src/runtime/config.js'
import { TraeQuotaTransport } from '../src/runtime/quota/trae-quota-transport.js'

const dirs: string[] = []
function setup() {
  const cwd = mkdtempSync(join(tmpdir(), 'quota-transport-'))
  dirs.push(cwd)
  const options: CodexTransportFactoryOptions = {
    cwd, args: [], env: { TRAE_HOME: cwd }, cliBin: join(cwd, 'test-cli'),
  }
  const spawn = vi.fn(() => {
    const listeners = new Set<() => void>()
    return {
      send: vi.fn(),
      onMessage: vi.fn(() => () => {}),
      onClose: (fn: () => void) => {
        listeners.add(fn)
        return () => { listeners.delete(fn) }
      },
      close: vi.fn(async () => {}),
      exit: () => { for (const fn of listeners) fn() },
    } satisfies JsonRpcTransport & { exit: () => void }
  })
  const warn = vi.fn()
  return { spawn, options, warn, standby: new TraeQuotaTransport(warn, spawn) }
}

afterEach(() => {
  vi.useRealTimers()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

it('limits preparation to the unmodified built-in TRAE command', () => {
  const trae = BUILTIN_RUNTIMES.find(s => s.id === 'trae')!
  expect(TraeQuotaTransport.forBuiltin(trae)).toBeDefined()
  expect(TraeQuotaTransport.forBuiltin({ ...trae, command: 'custom' })).toBeUndefined()
  expect(TraeQuotaTransport.forBuiltin({ ...trae, args: ['custom'] })).toBeUndefined()
  expect(TraeQuotaTransport.forBuiltin({ ...trae, env: { TRAE_HOME: 'other' } })).toBeUndefined()
  expect(TraeQuotaTransport.forBuiltin({ ...trae, id: 'different' })).toBeUndefined()
})

it('prepares one process without sending any RPC, then transfers ownership exactly once', async () => {
  const { standby, spawn, options } = setup()
  const controller = new AbortController()
  standby.prepare(options, controller.signal)
  standby.prepare(options)
  expect(spawn).toHaveBeenCalledTimes(1)
  const prepared = spawn.mock.results[0]!.value
  expect(prepared.send).not.toHaveBeenCalled()
  expect(standby.take({ ...options })).toBe(prepared)
  controller.abort()
  await standby.dispose()
  expect(prepared.close).not.toHaveBeenCalled()
  expect(standby.take(options)).not.toBe(prepared)
})

it('rejects a changed launch environment, config or account file and discards exited processes', async () => {
  const { standby, spawn, options } = setup()
  for (const file of ['auth.json', 'traecli.toml']) {
    standby.prepare(options)
    const original = spawn.mock.results.at(-1)!.value
    writeFileSync(join(options.cwd, file), '{}')
    expect(standby.take(options)).not.toBe(original)
    expect(original.close).toHaveBeenCalledOnce()
  }
  standby.prepare(options)
  const other = spawn.mock.results.at(-1)!.value
  expect(standby.take({ ...options, env: {} })).not.toBe(other)
  expect(other.close).toHaveBeenCalledOnce()
  standby.prepare(options)
  const dead = spawn.mock.results.at(-1)!.value
  dead.exit()
  expect(standby.take(options)).not.toBe(dead)
  await standby.dispose()
})

it('cleans up on abort, expiry and disposal and reports optional warmup failures', async () => {
  vi.useFakeTimers()
  const { standby, spawn, options, warn } = setup()
  const controller = new AbortController()
  standby.prepare(options, controller.signal)
  controller.abort()
  standby.prepare(options)
  await vi.advanceTimersByTimeAsync(60_000)
  standby.prepare(options)
  await standby.dispose()
  for (const result of spawn.mock.results) expect(result.value.close).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
  spawn.mockImplementationOnce(() => { throw new Error('private') })
  standby.prepare(options)
  expect(warn).toHaveBeenCalledOnce()
  expect(warn.mock.calls.flat().join(' ')).not.toContain('private')
})
