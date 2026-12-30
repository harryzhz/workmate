import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { BackgroundTaskScope } from '../src/lifecycle/background-task-scope.js'

const scope = new BackgroundTaskScope({ onError: () => assert.fail('unexpected detached error') })
const reason = new Error('tracked failure')
const scenario = process.argv[2]

if (scenario === 'success') {
  const value = { done: true }
  const task = Promise.resolve(value)
  const tracked = scope.trackTask(task)
  assert.equal(tracked, task)
  assert.equal(scope.inFlightTaskCount, 1)
  assert.equal(await tracked, value)
} else if (scenario === 'immediate rejection' || scenario === 'delayed rejection') {
  const task = (async () => {
    if (scenario === 'delayed rejection') await setImmediate()
    throw reason
  })()
  const tracked = scope.trackTask(task)
  assert.equal(tracked, task)
  assert.equal(scope.inFlightTaskCount, 1)
  await assert.rejects(tracked, (err) => err === reason)
} else {
  assert.equal(scenario, 'rejection during stop')
  const failure = Promise.withResolvers<void>()
  const success = Promise.withResolvers<string>()
  const failed = scope.trackTask(failure.promise)
  const pending = scope.trackTask(success.promise)
  assert.equal(scope.inFlightTaskCount, 2)

  let stopped = false
  const stopping = scope.stop({ awaitInFlight: true }).then(() => {
    stopped = true
  })
  await setImmediate()
  assert.equal(stopped, false)
  failure.reject(reason)
  await assert.rejects(failed, (err) => err === reason)
  await setImmediate()
  assert.equal(scope.inFlightTaskCount, 1)
  assert.equal(stopped, false)

  success.resolve('done')
  assert.equal(await pending, 'done')
  await stopping
}

assert.equal(scope.inFlightTaskCount, 0)
// Give Node a full turn to surface any unhandled rejection from cleanup.
await setImmediate()
console.log('settled')
