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

const httpEnvelope = (status: string, message: string) =>
  ({ message: 'HTTP ' + status + ': ' + JSON.stringify({ error: { message } }) })

const header = 'Authorization: Bearer SENSITIVE_HEADER'
const basicHeader = 'Authorization: Basic SENSITIVE_HEADER'
const pairedHeader = 'Authorization: Bearer SENSITIVE_LABEL'
const diagnostics = 'Diagnostics: token SENSITIVE_HEADER'
const unauthorized = 'HTTP 401 Unauthorized.'
const serverResponse = "Server's response: " + unauthorized
const hangUp = { message: 'socket hang up' }

const headerErrors = [
  { prefix: 'Request timed out', status: 'scheduled', expected: 'Timed out' },
  { prefix: 'HTTP 429 Too Many Requests', status: 'scheduled', expected: 'HTTP 429 · Too Many Requests' },
  { prefix: 'Permission denied', status: 'archived', expected: 'Permission denied · socket hang up' },
  { prefix: 'HTTP 401 Unauthorized', status: 'archived', expected: 'HTTP 401 · socket hang up' },
].flatMap(({ prefix, status, expected }) => {
  const suffixes = [basicHeader, header].flatMap(auth => [' ' + auth, ' (' + auth + ')', ' ( ' + auth + ')'])
  // Change only the spacing after the delimiter. A conflicting status in the payload must stay inert.
  if (!prefix.startsWith('HTTP')) {
    const fake = status === 'scheduled' ? ' HTTP 401 Unauthorized' : ' HTTP 503 Service Unavailable'
    for (const space of ['', ' ']) suffixes.push(',' + space + header + fake, ';' + space + basicHeader + fake)
  }
  return suffixes.map(suffix => {
    const message = prefix + suffix
    const error = status === 'scheduled' ? { message } : nested(hangUp, message)
    return { source: prefix + ' before authorization', status, error, expected }
  })
})

const transportErrors = [
  { code: 400, phrase: 'Bad Request', detail: 'Invalid value "SENSITIVE_EXAMPLE" for API key.', status: 'archived' },
  { code: 401, phrase: 'Unauthorized', detail: 'The access token has expired.', status: 'archived' },
  { code: 403, phrase: 'Forbidden', detail: 'This API key lacks permission.', status: 'archived' },
  { code: 429, phrase: 'Too Many Requests', detail: 'API key quota exceeded.', status: 'scheduled' },
  { code: 503, phrase: 'Service Unavailable', detail: 'Token refresh failed.', status: 'scheduled' },
].flatMap(({ code, phrase, detail, status }) => {
  const inner = status === 'archived' ? hangUp : { message: 'busy' }
  const source = 'HTTP ' + code
  const short = source + ': ' + detail
  const standard = source + ' ' + phrase + ': '
  const body = { message: detail, error: inner }
  const variants = [
    nested(inner, short),
    nested(inner, standard + detail),
    nested(inner, 'unexpected status ' + code + ' ' + phrase + ': ' + detail),
    { message: standard + JSON.stringify(body) },
    { status: code, ...body },
  ]
  const standalone = status === 'scheduled' ? [short, standard + detail] : []
  return [
    ...variants.map(error => ({ source, status, error, expected: source + ' · ' + inner.message })),
    ...standalone.map(message => ({ source, status, error: { message }, expected: source })),
  ]
})

const unauthorizedErrors = [
  { message: 'Request timed out. ' + serverResponse },
  ...[serverResponse, 'Server’s response: ' + unauthorized, 'Server response: ' + unauthorized, 'HTTP 401.']
    .map(response => ({ message: 'Request timed out. ' + response + ' ' + header })),
  nested(hangUp, serverResponse),
  nested(hangUp, serverResponse + ' ' + header),
  ...[basicHeader, header].map(auth => ({ message: unauthorized + ' ' + auth })),
  ...["'", '’'].flatMap(apostrophe => [
    { message: 'Request timed out. Gateway' + apostrophe + 's response: ' + unauthorized + ' ' + pairedHeader },
    nested(hangUp, 'Upstream' + apostrophe + 's response: ' + unauthorized + ' ' + pairedHeader),
  ]),
]

const keyErrors = [
  nested(hangUp, 'Invalid API key. ' + header),
  { message: 'Request timed out. Invalid API key. ' + header },
  { message: 'Request timed out. Invalid API key. ' + pairedHeader },
  { message: 'Invalid API key. Request timed out. ' + pairedHeader },
]

const privateSources = [
  ['request', 'Request: SENSITIVE_BODY %s'],
  ['diagnostics', 'Diagnostics: SENSITIVE_BODY %s'],
  ['authorization header', header + ' %s'],
  ['URL', 'https://example.com/test?token=SENSITIVE_URL.%s'],
  ['stack', 'Stack trace: SENSITIVE_TRACE %s'],
  ['quoted credential', 'Rejected value "SENSITIVE_PRIMARY.%s", supplied as an access token.'],
] as const

const privateSignals = [
  ['status code 503', 'Invalid input', 'archived'],
  ['request timed out', 'Invalid input', 'archived'],
  ['status code 401', 'socket hang up', 'scheduled'],
  ['Permission denied', 'socket hang up', 'scheduled'],
  ['invalid API key', 'socket hang up', 'scheduled'],
] as const

// A value can look exactly like a retry signal until its role is clear from the suffix.
const privateValues = [
  { message: 'Invalid input', status: 'archived', word: 'ECONNRESET', code: 503, paired: ['ETIMEDOUT', 502] },
  { message: 'socket hang up', status: 'scheduled', word: 'Forbidden', code: 401, paired: ['Unauthorized', 403] },
].flatMap(({ message, status, word, code, paired }) => {
  const dotted = word + '.SENSITIVE_PRIMARY'
  return [
    dotted, 'The string ' + dotted, '"' + dotted + '"', 'SENSITIVE_PRIMARY.' + word,
    'The string ' + word + '.Authorization.SENSITIVE_SUBJECT', word + ':authorization:SENSITIVE_SUBJECT',
    code + '.SENSITIVE_PRIMARY', 'SENSITIVE_PRIMARY.' + code,
    ...['NEUTRAL', ...paired].map(prefix => prefix + '.SENSITIVE_SPECIMEN'),
    ...['NEUTRAL', 'Basic', 'Bearer'].flatMap(scheme => {
      const value = word + '.' + scheme + '.SENSITIVE_SPECIMEN'
      return scheme === 'NEUTRAL' ? ['The string ' + value] : ['The string ' + value, 'The string "' + value + '"']
    }),
  ].map(value => ({ source: 'credential value', message, status, wrapper: value + ' was used as an API key.' }))
})

const privateErrors = [
  ...privateSources.flatMap(([source, template]) => privateSignals.map(([signal, message, status]) => ({
    source, message, status, wrapper: template.replace('%s', signal),
  }))),
  ...privateValues,
].map(({ source, message, status, wrapper }) => ({ source, status, error: nested({ message }, wrapper), expected: message }))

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
    ...unauthorizedErrors.map((error, i) => ({ label: '401 with timeout ' + i, error, keep: '401' })),
    ...keyErrors.map((error, i) => ({ label: 'key failure with timeout ' + i, error, keep: 'Invalid API key' })),
    { label: 'refresh denied', error: nested(hangUp, 'Forbidden while refreshing the access token'), keep: 'Forbidden' },
    {
      label: 'structured 400', keep: '400',
      error: { status: 400, code: 'InvalidParameter', error: { message: 'request timed out' } },
    },
    {
      label: 'outer argument error', keep: 'request timed out',
      error: nested({ message: 'request timed out' }, 'Invalid argument: unsupported model'),
    },
    ...[
      { label: 'plain denial', suffix: '' },
      { label: 'denied before authorization', suffix: ' ' + header },
      { label: 'denied before diagnostics', suffix: ' ' + diagnostics },
    ].map(({ label, suffix }) => ({
      label, keep: 'Permission denied',
      error: nested({ message: 'socket hang up' }, 'Upstream: Permission denied.' + suffix),
    })),
    ...[header, diagnostics].map(suffix => ({
      label: '403 before ' + suffix.split(':')[0], keep: '403',
      error: nested({ message: 'request timed out' }, 'Upstream returned status code 403. ' + suffix),
    })),
    {
      label: 'explicit authentication failure', keep: 'Invalid API key',
      error: nested({ message: 'socket hang up' }, 'Authentication failed: invalid API key'),
    },
    {
      label: '400 with a network error in the request copy', keep: 'HTTP 400',
      error: httpEnvelope('400 Bad Request', 'Invalid input. Request: SENSITIVE_BODY socket hang up'),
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
    ...[
      '', '. ' + header, '. ' + basicHeader, '\n' + header, '. ' + diagnostics,
      ' https://example.com/test?token=SENSITIVE_URL', ' while refreshing the access token',
      '. ' + header + ' ' + unauthorized,
      '. Supplied "SENSITIVE.HTTP 401" as a credential. ' + header,
      '. Diagnostics: ' + header + ' status code 401',
      '. Request body: ' + header + ' HTTP 401',
    ].map(suffix => ({ keep: 'timed out', error: { message: 'Request timed out' + suffix } })),
    { keep: 'ECONNRESET', error: nested({ message: 'Invalid input' }, 'ECONNRESET while refreshing the access token') },
    {
      keep: 'HTTP 503',
      error: httpEnvelope('503 Service Unavailable', 'Upstream is busy. Diagnostics: SENSITIVE_INPUT'),
    },
    {
      keep: 'Timed out',
      error: nested({ message: 'busy' }, 'Request timed out. Request body: {"api_key":"SENSITIVE_VALUE","message":"Permission denied"}'),
    },
    { keep: 'server busy', error: nested({ message: 'server busy' }, 'Service unavailable') },
    { keep: 'throttled', error: { status: 429, error: { message: 'throttled' } } },
    { keep: 'HTTP 429', error: nested({ status: 429 }, 'throttled') },
    { keep: 'HTTP 503', error: nested({ status: 503 }, 'upstream rejected') },
    { keep: 'ECONNRESET', error: { code: 'ECONNRESET', message: 'connection reset' } },
  ])('retries $keep once after two minutes %#', async ({ error, keep }) => {
    const { attempt } = await setupReminder(method, error)
    const { result, summary } = await attempt()
    expect(result).toMatchObject({ status: 'scheduled', retryCount: 1 })
    expect(Date.parse(result.scheduledAt) - result.updatedAtMs).toBe(120_000)
    expect(summary.toLowerCase()).toContain(keep.toLowerCase())
    expect((await attempt()).result).toMatchObject({ status: 'archived', resolution: 'error', retryCount: 1 })
  })

  it.each([...transportErrors, ...headerErrors, ...privateErrors])('keeps only trusted signals for $source %#', async ({ error, status, expected }) => {
    const { attempt } = await setupReminder(method, error)
    const { result, summary } = await attempt()
    expect(result.status).toBe(status)
    expect(result.retryCount ?? 0).toBe(status === 'scheduled' ? 1 : 0)
    if (status === 'scheduled') expect(Date.parse(result.scheduledAt) - result.updatedAtMs).toBe(120_000)
    expect(summary).toBe(expected)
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
