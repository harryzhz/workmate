import { describe, expect, it, vi } from 'vitest'
import { BackgroundTaskScope, TurnAbortedError } from '../src/index.js'

describe('BackgroundTaskScope', () => {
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

    scope.runDetached('real failure', async () => {
      throw new Error('boom')
    })
    scope.runDetached('cordis disposed', async () => {
      throw new TurnAbortedError('disposed', 'unloading')
    })
    await new Promise((resolve) => setTimeout(resolve, 15))
    expect(errors).toHaveLength(1)
    expect(errors[0]?.label).toBe('real failure')

    // Closing the store marks shutdown and suppresses subsequent errors & skips new tasks
    scope.runDetached('late closed-db error', async () => {
      storeOpen = false
      throw new Error('database is not open')
    })
    await new Promise((resolve) => setTimeout(resolve, 15))
    expect(errors).toHaveLength(1)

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
