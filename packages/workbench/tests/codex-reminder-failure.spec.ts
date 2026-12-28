import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { createCodexRuntime } from '../../runtimes/plugin/src/runtime/codex-runtime.js'
import { resolveRuntimeSpecs } from '../../runtimes/plugin/src/runtime/config.js'
import { ProactiveReminderService } from '../src/reminder-service.js'
import { setupAutomationHost } from './automation-host-fixture.js'

function failingRuntime(dataDir: string, method: string, error: unknown) {
  const spec = resolveRuntimeSpecs([]).find(s => s.id === 'codex')!
  const script = join(dataDir, 'app-server.cjs')
  const params = method === 'turn/completed' ? { turn: { status: 'failed', error } } : { error }
  writeFileSync(script, `
    const send = message => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }))
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method } = JSON.parse(line)
      if (id === undefined) return
      send({ id, result: { thread: { id: 'test-thread' }, turn: { id: 'test-turn' } } })
      if (method === 'turn/start') send(${JSON.stringify({ method, params })})
    })
  `)
  return createCodexRuntime({ ...spec, command: process.execPath, commandCandidates: [], args: [script] })
}

async function setupReminder(method: string, error: unknown) {
  const { host, sessions } = setupAutomationHost(dir => failingRuntime(dir, method, error))
  const deliverReminderOutput = vi.fn()
  const reminders = new ProactiveReminderService({
    ...host, deliverReminderOutput, sendOriginCard: vi.fn(), patchOriginCard: vi.fn(),
  })
  onTestFinished(() => reminders.stop())
  const item = await reminders.create({
    botId: 'demo', userOpenId: 'ou_demo', title: '提醒', prompt: '检查状态', afterSeconds: 300,
  })
  async function attempt() {
    const result = await reminders.runNow(item.id)
    const session = sessions.get(brandString<SessionId>(result.lastSessionId!))!
    const events = session.snapshotEvents()
    const ends = events.filter(e => e.type === 'turn/end')
    expect(ends).toHaveLength(1)
    const reason = ends[0]!.data.reason
    if (reason.kind !== 'error') throw new Error('Expected an error in the session')
    const summary = reason.error.message
    const audit = host.store.listEvents(20).filter(e => e.sessionId === session.id)
    const kind = result.status === 'scheduled' ? 'lifecycle' : 'error'
    expect(audit.filter(e => e.kind === kind && e.summary.includes(summary))).toHaveLength(1)
    expect(audit.filter(e => e.kind === 'error')).toHaveLength(kind === 'error' ? 1 : 0)
    expect(result.resultSummary).toContain(summary)
    for (const [name, record] of Object.entries({ events, audit, result })) {
      expect(JSON.stringify(record).includes('SENSITIVE_'), name).toBe(false)
    }
    expect(deliverReminderOutput).not.toHaveBeenCalled()
    return { result, summary }
  }
  return { attempt, reminders, ctx: host.ctx }
}

const nested = (error: object, message: string) => ({ message: JSON.stringify({ error, message }) })

describe.each(['turn/completed', 'turn/failed', 'turn/error'])('%s through Codex and reminder execution', method => {
  it.each([
    { label: 'credential', error: { status: 401, message: 'Incorrect API key provided: SENSITIVE_VALUE' }, keep: 'HTTP 401' },
    { label: 'category', error: { code: 'access_token_SENSITIVE_META', message: 'Invalid input' }, keep: 'Invalid input' },
    { label: 'inline request', error: { message: 'Invalid input. Request: SENSITIVE_TEXT' }, keep: 'Invalid input' },
    {
      label: 'request JSON',
      error: { message: 'HTTP 400 Bad Request: ' + JSON.stringify({
        model: 'demo', messages: [{ role: 'user', content: 'SENSITIVE_INPUT' }], message: 'SENSITIVE_TEXT',
      }) },
      keep: 'HTTP 400',
    },
    { label: 'nested status', error: nested({ status: 400 }, 'request timed out'), keep: 'HTTP 400' },
    {
      label: 'conflicting status',
      error: { status: 503, ...nested({ status: 400, code: 'INVALID_ARGUMENT' }, 'request timed out') },
      keep: 'HTTP 400',
    },
    {
      label: 'field validation',
      error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Invalid request: field X is required' },
      keep: 'Invalid request: field X is required',
    },
    { label: 'nested category', error: nested({ code: 'INVALID_ARGUMENT' }, 'request timed out'), keep: 'INVALID_ARGUMENT' },
    {
      label: 'error envelope',
      error: {
        status: 400, ...nested({ code: 'InvalidParameter', message: 'Invalid input' }, 'outer'),
        additionalDetails: 'SENSITIVE_DETAIL',
      },
      keep: 'HTTP 400 · InvalidParameter · Invalid input',
    },
  ])('archives $label without leaking private data or retrying', async ({ error, keep }) => {
    const { attempt } = await setupReminder(method, error)
    const { result, summary } = await attempt()
    expect(result).toMatchObject({ status: 'archived', resolution: 'error' })
    expect(result.retryCount).toBeUndefined()
    expect(summary).toContain(keep)
  })

  it.each([
    { keep: 'HTTP 429', error: nested({ status: 429 }, 'throttled') },
    { keep: 'HTTP 503', error: nested({ status: 503 }, 'upstream rejected') },
    { keep: 'ECONNRESET', error: { code: 'ECONNRESET', message: 'connection reset' } },
  ])('retries $keep once after two minutes', async ({ error, keep }) => {
    const { attempt } = await setupReminder(method, error)
    const { result, summary } = await attempt()
    expect(result).toMatchObject({ status: 'scheduled', retryCount: 1 })
    expect(Date.parse(result.scheduledAt) - result.updatedAtMs).toBe(120_000)
    expect(summary).toContain(keep)
    expect((await attempt()).result).toMatchObject({ status: 'archived', resolution: 'error', retryCount: 1 })
  })

  it('never retries after an outbound side effect', async () => {
    const { ctx, reminders, attempt } = await setupReminder(method, nested({ status: 503 }, 'upstream rejected'))
    let marked = false
    ctx.on('session/event', (session, event) => {
      if (event.type === 'turn/start') marked = reminders.markSessionOutboundSent(session.id)
    }, { global: true })
    const { result, summary } = await attempt()
    expect(marked).toBe(true)
    expect(summary).toContain('HTTP 503')
    expect(result).toMatchObject({ status: 'archived', resolution: 'error' })
    expect(result.retryCount).toBeUndefined()
  })
})
