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
    // Check the first segment too: punctuation inside a credential must not leave a prefix.
    for (const [name, record] of Object.entries({ events, audit, result })) {
      expect.soft(/SENSITIVE/i.test(JSON.stringify(record)), name).toBe(false)
    }
    expect(deliverReminderOutput).not.toHaveBeenCalled()
    return { result, summary }
  }
  return { attempt, reminders, ctx: host.ctx }
}

const nested = (error: object, message: string) => ({ message: JSON.stringify({ error, message }) })

const outerStatus = (status: number, message: string) =>
  nested({ message }, 'Request failed with status code ' + status)

describe.each(['turn/completed', 'turn/failed', 'turn/error'])('%s through Codex and reminder execution', method => {
  it.each([
    { label: 'credential', error: { status: 401, message: 'Incorrect API key provided: SENSITIVE_VALUE' }, keep: 'HTTP 401' },
    {
      label: 'quoted value', keep: '401',
      error: { status: 401, message: 'Rejected value "SENSITIVE_KEY", supplied as an API key.' },
    },
    {
      label: 'dotted value', keep: '401',
      error: { status: 401, message: 'Invalid value "SENSITIVE_PRIMARY.part2" for API key.' },
    },
    {
      label: 'value before comma', keep: '401',
      error: { status: 401, message: 'Invalid input. Client supplied SENSITIVE_BLOB, which is an expired access token.' },
    },
    { label: 'category', error: { code: 'access_token_SENSITIVE_META', message: 'Invalid input' }, keep: 'Invalid input' },
    { label: 'inline request', error: { message: 'Invalid input. Request: SENSITIVE_TEXT' }, keep: 'Invalid input' },
    {
      label: 'request JSON',
      error: { message: 'HTTP 400 Bad Request: ' + JSON.stringify({
        model: 'demo', messages: [{ role: 'user', content: 'SENSITIVE_INPUT' }], message: 'SENSITIVE_TEXT',
      }) },
      keep: 'HTTP 400',
    },
    { label: 'outer 400', error: outerStatus(400, 'request timed out'), keep: '400' },
    { label: 'outer 401', error: outerStatus(401, 'socket hang up'), keep: '401' },
    {
      label: 'structured 400', keep: '400',
      error: { status: 400, code: 'InvalidParameter', error: { message: 'request timed out' } },
    },
    {
      label: 'outer argument error', keep: 'request timed out',
      error: nested({ message: 'request timed out' }, 'Invalid argument: unsupported model'),
    },
    {
      label: 'denied before diagnostics', keep: 'Permission denied',
      error: nested({ message: 'socket hang up' }, 'Upstream: Permission denied. Diagnostics: token SENSITIVE_VALUE'),
    },
    { label: 'denied', error: nested({ status: 503, message: 'upstream rejected' }, 'Permission denied'), keep: '503' },
    { label: 'forbidden', error: nested({ status: 503, message: 'upstream rejected' }, 'HTTP 403 Forbidden'), keep: '403' },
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
    { keep: '429', error: outerStatus(429, 'throttled') },
    { keep: '503', error: outerStatus(503, 'upstream rejected') },
    {
      keep: 'Timed out',
      error: nested({ message: 'busy' }, 'Request timed out. Request body: {"api_key":"SENSITIVE_VALUE","message":"Permission denied"}'),
    },
    { keep: 'server busy', error: nested({ message: 'server busy' }, 'Service unavailable') },
    { keep: 'throttled', error: { status: 429, error: { message: 'throttled' } } },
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

  it.each(['Request', 'Diagnostics'])('ignores retry signals inside %s text', async label => {
    for (const [code, message, status] of [
      [503, 'Invalid input', 'archived'],
      [401, 'socket hang up', 'scheduled'],
    ] as const) {
      const error = nested({ message }, label + ': SENSITIVE_BODY status code ' + code)
      const { attempt } = await setupReminder(method, error)
      const { result, summary } = await attempt()
      expect(result.status).toBe(status)
      expect(summary).toContain(message)
      expect(summary).not.toContain(String(code))
    }
  })

  it.each([
    { source: 'inner', error: nested({ status: 503 }, 'upstream rejected') },
    { source: 'outer', error: outerStatus(503, 'upstream rejected') },
  ])('never retries $source 503 after an outbound side effect', async ({ error }) => {
    const { ctx, reminders, attempt } = await setupReminder(method, error)
    let marked = false
    ctx.on('session/event', (session, event) => {
      if (event.type === 'turn/start') marked = reminders.markSessionOutboundSent(session.id)
    }, { global: true })
    const { result, summary } = await attempt()
    expect(marked).toBe(true)
    expect(summary).toContain('503')
    expect(result).toMatchObject({ status: 'archived', resolution: 'error' })
    expect(result.retryCount).toBeUndefined()
  })
})
