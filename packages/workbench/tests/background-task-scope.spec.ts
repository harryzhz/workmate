import { spawnSync } from 'node:child_process'
import { setImmediate } from 'node:timers/promises'
import { buildSync } from 'esbuild'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { BackgroundTaskScope, TurnAbortedError } from '../src/index.js'

describe('BackgroundTaskScope', () => {
  describe('trackTask in a strict Node process', () => {
    let input: string
    beforeAll(() => {
      // Bundle the current source so a stale dist cannot hide a regression.
      const result = buildSync({
        absWorkingDir: import.meta.dirname,
        entryPoints: ['background-task-scope-fixture.ts'],
        bundle: true,
        platform: 'node',
        packages: 'external',
        format: 'esm',
        write: false,
      })
      input = result.outputFiles[0]!.text
    })

    it.each(['success', 'immediate rejection', 'delayed rejection', 'rejection during stop'])(
      'exits cleanly after %s',
      (scenario) => {
        const child = spawnSync(
          process.execPath,
          ['--unhandled-rejections=strict', '--input-type=module', '-', scenario],
          { cwd: import.meta.dirname, input, encoding: 'utf8', timeout: 5000 },
        )
        expect(child.error).toBeUndefined()
        expect(child.status, child.stderr).toBe(0)
        expect(child.stdout.trim()).toBe('settled')
      },
    )
  })

  it('keeps tracking tasks after a non-waiting stop until they settle', async () => {
    const scope = new BackgroundTaskScope()
    const task = Promise.withResolvers<void>()
    const tracked = scope.trackTask(task.promise)
    await scope.stop()
    expect(scope.inFlightTaskCount).toBe(1)
    task.resolve()
    await tracked
    expect(scope.inFlightTaskCount).toBe(0)
  })

  it('suppresses shutdown interruptions in runDetached while reporting real errors', async () => {
    const errors: Array<{ label: string; err: unknown }> = []
    let storeOpen = true
    const scope = new BackgroundTaskScope({
      store: {
        get isOpen() {
          return storeOpen
        },
      },
      onError: (label, err) => errors.push({ label, err }),
    })

    const reason = new Error('boom')
    scope.runDetached('real failure', async () => {
      throw reason
    })
    scope.runDetached('cordis disposed', async () => {
      throw new TurnAbortedError('disposed', 'unloading')
    })
    await setImmediate()
    expect(errors).toHaveLength(1)
    expect(errors[0]?.label).toBe('real failure')
    expect(errors[0]?.err).toBe(reason)
    expect(scope.inFlightTaskCount).toBe(0)

    // Closing the store marks shutdown and suppresses subsequent errors & skips new tasks
    scope.runDetached('late closed-db error', async () => {
      storeOpen = false
      throw new Error('database is not open')
    })
    await setImmediate()
    expect(errors).toHaveLength(1)
    expect(scope.inFlightTaskCount).toBe(0)

    const skipped = vi.fn()
    scope.runDetached('skipped after close', skipped)
    expect(skipped).not.toHaveBeenCalled()
  })

  it('cancels managed intervals and timeouts on prepareShutdown and disposes tracked handles on stop', async () => {
    const fired = vi.fn()
    const disposedOrder: string[] = []
    const scope = new BackgroundTaskScope()

    scope.scheduleInterval(10, 'interval task', fired)
    scope.scheduleTimeout(10, 'timeout task', fired)

    let releaseTask!: () => void
    const inFlight = scope.trackTask(
      new Promise<void>((resolve) => {
        releaseTask = () => {
          disposedOrder.push('task-done')
          resolve()
        }
      }),
    )
    expect(scope.inFlightTaskCount).toBe(1)

    scope.trackHandle({
      dispose: async () => {
        disposedOrder.push('handle-disposed')
        releaseTask()
      },
    })
    expect(scope.activeHandleCount).toBe(1)

    await scope.stop({ awaitInFlight: true })
    await inFlight

    expect(scope.disposed).toBe(true)
    expect(scope.activeHandleCount).toBe(0)
    expect(scope.inFlightTaskCount).toBe(0)
    expect(disposedOrder).toEqual(['handle-disposed', 'task-done'])

    await new Promise((resolve) => setTimeout(resolve, 35))
    expect(fired).not.toHaveBeenCalled()
  })

  it('throws TurnAbortedError from throwIfShuttingDown when signal aborts or store closes', () => {
    const controller = new AbortController()
    const scope = new BackgroundTaskScope({ shutdownSignal: controller.signal })
    expect(() => scope.throwIfShuttingDown('stopping')).not.toThrow()

    controller.abort()
    expect(scope.isShuttingDown()).toBe(true)
    expect(() => scope.throwIfShuttingDown('stopping')).toThrow(TurnAbortedError)
  })
})
