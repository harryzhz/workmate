import { StdioProcessExitError } from '@workmate/runtime-shared-stdio'
import { describe, expect, it, vi } from 'vitest'
import {
  CodexQuotaProbeError,
  CodexRuntimeClient,
  normalizeCodexApprovalRequest,
  normalizeCodexNotification,
  type CodexTurnEvent,
  type JsonRpcMessage,
  type JsonRpcTransport,
} from '../src/index.js'

class MockTransport implements JsonRpcTransport {
  readonly sent: JsonRpcMessage[] = []
  private readonly msgListeners = new Set<(m: JsonRpcMessage) => void>()
  private readonly closeListeners = new Set<(e?: Error) => void>()
  closed = false

  constructor(private readonly onSend?: (msg: JsonRpcMessage, transport: MockTransport) => void) {}

  send(message: JsonRpcMessage): void {
    this.sent.push(message)
    this.onSend?.(message, this)
  }

  emit(message: JsonRpcMessage): void {
    for (const l of this.msgListeners) l(message)
  }

  emitClose(error?: Error): void {
    this.closed = true
    for (const l of this.closeListeners) l(error)
  }

  onMessage(listener: (message: JsonRpcMessage) => void): () => void {
    this.msgListeners.add(listener)
    return () => this.msgListeners.delete(listener)
  }

  onClose(listener: (error?: Error) => void): () => void {
    this.closeListeners.add(listener)
    return () => this.closeListeners.delete(listener)
  }

  async close(): Promise<void> {
    this.closed = true
  }
}

describe('Codex terminal notifications', () => {
  async function finish(method: string, error: unknown, status = 'failed') {
    const events: CodexTurnEvent[] = []
    const total = { inputTokens: 4, outputTokens: 2, totalTokens: 6 }
    const transport = new MockTransport((msg, t) => {
      if (msg.id === undefined) return
      const result = msg.method === 'thread/start' ? { thread: { id: 'thread' } } : {}
      t.emit({ id: msg.id, result })
      if (msg.method !== 'turn/start') return
      t.emit({ method: 'item/agentMessage/delta', params: { delta: 'partial' } })
      t.emit({ method: 'thread/tokenUsage/updated', params: { tokenUsage: { total } } })
      const params = method === 'turn/completed' ? { turn: { status, error }, tokenUsage: { total } } : { error }
      t.emit({ method, params })
      t.emit({ method: 'turn/completed', params: { turn: { status: 'completed' }, tokenUsage: { last: total } } })
      t.emit({ method: 'turn/error', params: { error: 'late failure' } })
    })
    const client = new CodexRuntimeClient({ cwd: process.cwd(), transportFactory: () => transport })
    try {
      await client.startOrResume()
      const result = await client.runTurn({ text: 'test' }, { onEvent: event => events.push(event) })
      expect(transport.sent.filter(m => m.method === 'turn/start')).toHaveLength(1)
      expect(result).toMatchObject({ text: 'partial', usage: total })
      expect(events.filter(e => e.type === 'usage')).toEqual([{ type: 'usage', usage: total }])
      return result
    } finally {
      await client.close()
    }
  }

  it.each(['turn/completed', 'turn/failed', 'turn/error'])('summarizes %s without exposing diagnostics', async method => {
    const body = { error: { code: 'InvalidParameter', message: 'Invalid input format', data: 'PRIVATE_DATA' } }
    const result = await finish(method, {
      message: 'unexpected status 400 Bad Request: ' + JSON.stringify(body) + ', url: https://example.com/PRIVATE_URL',
      additionalDetails: 'PRIVATE_DETAILS',
      stack: 'PRIVATE_STACK',
    })
    expect(result).toMatchObject({ status: 'failed', errorMessage: 'HTTP 400 · InvalidParameter · Invalid input format' })
    expect(await finish(method, 'upstream timed out')).toMatchObject({ status: 'failed', errorMessage: 'upstream timed out' })
    expect(await finish(method, undefined)).toMatchObject({ status: 'failed', errorMessage: '运行时执行失败' })
  })

  describe.each(['turn/completed', 'turn/failed', 'turn/error'])('%s error boundaries', method => {
    it.each([
      'Incorrect API key provided: HIDDEN_VALUE. Check the settings.',
      'Invalid API key HIDDEN_VALUE', 'API Key：HIDDEN_VALUE', '授权失败，密钥为 HIDDEN_VALUE',
      'Invalid input. The access token is HIDDEN_VALUE', 'Invalid input. Client secret was HIDDEN_VALUE',
      'Invalid input; additional details: HIDDEN_VALUE', 'Invalid input. Stack trace: HIDDEN_VALUE',
      'Rejected "HIDDEN_VALUE", supplied as an API key.', 'Invalid value "HIDDEN_VALUE.part2" for API key.',
      'Invalid input. Sent HIDDEN_VALUE, which is an expired access token.',
      'Invalid value "HIDDEN_VALUE.part2" in request body for API key.',
      'Rejected HIDDEN_VALUE. Diagnostics: invalid access token.',
      'User supplied HIDDEN_VALUE as the API key', 'access_token_HIDDEN_VALUE', 'client_secret_HIDDEN_VALUE',
    ])('drops credential descriptions and diagnostics %#', async message => {
      const error = { status: 401, message, code: 'access_token_HIDDEN_CODE', type: 'client_secret_HIDDEN_TYPE' }
      const { errorMessage } = await finish(method, error)
      expect(errorMessage).toContain('HTTP 401')
      expect(errorMessage).not.toContain('HIDDEN')
    })

    it('keeps only recognized categories even when a sibling looks like a public identifier', async () => {
      const error = { code: 'arbitrary_identifier', type: 'InvalidParameter', message: 'Invalid input' }
      expect((await finish(method, error)).errorMessage).toBe('InvalidParameter · Invalid input')
      const network = { code: 'ECONNRESET', message: 'connection reset' }
      expect((await finish(method, network)).errorMessage).toBe('ECONNRESET · connection reset')
    })

    it.each([
      { model: 'demo', messages: [] }, { role: 'user', content: 'hidden' }, { input: 'hidden' },
      { prompt: 'hidden' }, { contents: [] }, { tools: [] },
    ])('does not read status, category or message from a request copy %#', async fields => {
      const request = { ...fields, status: 429, code: 'BadInput', message: 'hidden', error: { message: 'hidden' } }
      const error = { message: 'HTTP 400 Bad Request: ' + JSON.stringify(request) }
      expect((await finish(method, error)).errorMessage).toBe('HTTP 400')
    })

    it.each([
      'Invalid input. Request: hidden', 'Invalid input Request：hidden', 'Invalid input，请求体：hidden',
      'Invalid input; request body was hidden', 'Invalid input; request payload: hidden', 'Invalid input. Request body: {"message":"hidden"}',
    ])('keeps the reason before an inline request %#', async text => {
      expect((await finish(method, text)).errorMessage).toMatch(/^Invalid input\.?$/)
    })

    it.each([
      'Invalid request: field X is required', 'Invalid value for messages[3].role',
      'Token limit exceeded', 'request timed out',
    ])('keeps a safe validation or network reason %#', async message => {
      expect((await finish(method, { message })).errorMessage).toBe(message)
    })

    it.each([
      [{ status: 400, code: 'INVALID_ARGUMENT' }, 'request timed out', 'HTTP 400 · INVALID_ARGUMENT'],
      [{ code: 'InvalidParameter' }, 'request timed out', 'InvalidParameter'],
      [{ status: 429 }, 'throttled', 'HTTP 429'],
      [{ status: 503 }, 'upstream rejected', 'HTTP 503'],
    ] as const)('reads nested classification independently of the reason %#', async (error, message, prefix) => {
      const result = await finish(method, { message: JSON.stringify({ error, message }) })
      expect(result.errorMessage).toBe(prefix + ' · ' + message)
    })

    it.each([
      ['Request failed with status code 400', 'request timed out', 'HTTP 400'],
      ['Request failed with status code 429. Diagnostics: token HIDDEN', 'throttled', 'HTTP 429'],
      ['Upstream returned status=503. Request body: status code 400', 'busy', 'HTTP 503'],
      ['Upstream: Permission denied. Diagnostics: token HIDDEN', 'socket hang up', 'Permission denied'],
      ['Request timed out. Request body: {"api_key":"HIDDEN","message":"Permission denied"}', 'busy', 'Timed out'],
      ['Permission denied for HIDDEN_RESOURCE', 'socket hang up', 'Permission denied'],
      ['Invalid argument: HIDDEN_FIELD', 'request timed out', 'Invalid argument'],
      ['Service unavailable for HIDDEN_RESOURCE', 'server busy', 'Service unavailable'],
      ['TPM HIDDEN_ACCOUNT quota exceeded', 'throttled', 'Rate limit'],
    ])('keeps an outer classification without copying the wrapper %#', async (message, reason, label) => {
      const error = { message: JSON.stringify({ error: { message: reason }, message }) }
      expect((await finish(method, error)).errorMessage).toBe(label + ' · ' + reason)
    })

    it.each([
      ['Request timed out. Authorization: Bearer HIDDEN.401', 'Timed out'],
      ['Network timeout while refreshing the access token', 'Network timeout'],
      ['Upstream request failed: Permission denied. Authorization: Bearer HIDDEN', 'Permission denied'],
      ['Connection to server timed out. Authorization: HIDDEN', 'Timed out'],
      ['Request timed out. HTTP 401. Authorization: HIDDEN', 'HTTP 401'],
      ['read ECONNRESET https://example.com/?token=HIDDEN', 'ECONNRESET'],
      ['RPC error: status code 429. Diagnostics: token HIDDEN', 'HTTP 429'],
      ['Request failed: invalid API key', 'Invalid API key'],
      ['Upstream received status code 403. Authorization: Bearer HIDDEN', 'HTTP 403'],
      ['Received status code 503. Cookie: HIDDEN', 'HTTP 503'],
      ['Authentication failed: invalid_api_key HIDDEN', 'Invalid API key'],
      ['Authentication failed: incorrect API key HIDDEN', 'Invalid API key'],
      ['Upstream: Permission denied. Request body: HIDDEN token', 'Permission denied'],
      ['socket hang up\nAuthorization: Bearer HIDDEN.status code 401', 'Socket hang up'],
    ])('keeps only a trusted error label next to a credential %#', async (message, expected) => {
      expect((await finish(method, { message })).errorMessage).toBe(expected)
    })

    it.each([
      'Rejected HTTP 503, which is an expired access token',
      'The string ECONNRESET was used as an API key',
      'Invalid input. HIDDEN_PREFIX.ECONNRESET was used as a credential',
      'Client supplied status code 429, which is an expired access token',
      'Rejected "request timed out" as the supplied API key',
      'Invalid value: service unavailable for password',
      'Bearer HIDDEN.socket hang up',
      'Token HIDDEN.HTTP 503. Another value was used as an API key.',
      'token=HIDDEN status code 503',
    ])('never classifies a credential value as an error %#', async message => {
      const error = { message, error: { message: 'Invalid input' } }
      expect((await finish(method, error)).errorMessage).toBe('Invalid input')
    })

    it.each([
      "Server's response: HTTP 401 Unauthorized.",
      "The server couldn't connect. Permission denied.",
      "Provider’s response: HTTP 403.",
      'Invalid API key.',
    ])('keeps a permanent error regardless of clause order %#', async permanent => {
      for (const line of [permanent + ' Request timed out.', 'Request timed out. ' + permanent]) {
        const message = line + ' Authorization: Bearer HIDDEN'
        const { errorMessage } = await finish(method, { message })
        expect(errorMessage).toMatch(/HTTP 40[13]|Invalid API key|Permission denied/)
        expect(errorMessage).not.toMatch(/HIDDEN/)
      }
    })

    it.each([
      "'HTTP 401'", '"HTTP 401"', '“Permission denied”', '‘invalid API key’',
      "'someone's HTTP 401'", '‘provider’s invalid API key’',
    ])('ignores quoted content but keeps the explanation after it %#', async quoted => {
      const wrapped = (suffix: string) => ({ message: 'Request timed out. ' + quoted + suffix + ' Authorization: Bearer HIDDEN' })
      expect((await finish(method, wrapped('.'))).errorMessage).toBe('Timed out')
      expect((await finish(method, wrapped(". Server's response: HTTP 403."))).errorMessage).toBe('HTTP 403')
    })

    it.each([
      '503', 'Forbidden', 'HTTP 401', 'Invalid API key', 'invalid_api_key.demo', 'invalid_api_key',
      '503.alpha', '429/opaque', 'ECONNRESET-alpha', 'ETIMEDOUT.alpha.beta', 'InvalidParameter.alpha',
    ])('discards the full value before extracting any status or category %#', async value => {
      const message = value + ' was used as an API key.'
      const inner = { message: 'busy' }
      expect((await finish(method, { message, error: inner })).errorMessage).toBe('busy')
      expect((await finish(method, { message: 'HTTP 403: ' + message, error: inner })).errorMessage).toBe('HTTP 403 · busy')
      expect((await finish(method, { message: 'Request timed out. ' + message, error: inner })).errorMessage).toBe('Timed out · busy')
    })

    it.each([
      ['HTTP 429 Too Many Requests', 'The string Forbidden.Bearer.HIDDEN was used as an API key.', 'HTTP 429'],
      ['unexpected status 401 Unauthorized', 'ECONNRESET.Basic.HIDDEN was used as an API key.', 'HTTP 401'],
      ['Request failed with status code 403 Forbidden', 'The token has expired.', 'HTTP 403'],
      ['HTTP/1.1 502 Bad Gateway', 'The access token has expired.', 'HTTP 502'],
      ['HTTP 503 Service Unavailable', 'Token refresh failed.', 'HTTP 503'],
    ])('retains the same transport status before plain and JSON errors %#', async (heading, message, expected) => {
      for (const body of [message, ' ' + message, JSON.stringify({ message })]) {
        const result = await finish(method, heading + ':' + body)
        expect(result.errorMessage).toBe(expected)
      }
    })

    it.each([
      ['Request timed out. HTTP 401 Unauthorized: The access token expired.', 'HTTP 401'],
      ['Request timed out. HTTP 401 Unauthorized: API key expired.', 'HTTP 401'],
      ['HTTP 503:Token refresh failed.', 'HTTP 503'],
      ['Upstream rejected. HTTP 503 Service Unavailable: API key quota exceeded.', 'HTTP 503'],
      ['Request timed out. Authorization: Basic HIDDEN was used as an API key.', 'Timed out'],
      ['Request timed out. Bearer HIDDEN status code 401', 'Timed out'],
      ['Permission denied. Authorization: Bearer HIDDEN status 503', 'Permission denied'],
    ])('preserves an independent error before a credential %#', async (message, expected) => {
      expect((await finish(method, { message })).errorMessage).toBe(expected)
    })

    it.each([
      '503:opaque', '401:Bearer.HIDDEN', '502:Basic:HIDDEN', '401-HIDDEN', '429/HIDDEN', 'Forbidden.BaSiC.HIDDEN', 'ETIMEDOUT.bEaReR.HIDDEN',
      'Forbidden.Basic:HIDDEN', 'ECONNRESET.Bearer=HIDDEN', 'Unauthorized.authorization:HIDDEN',
      'The string 503.Bearer.HIDDEN', 'The string 401.Basic.HIDDEN',
    ])('does not let any segment of a credential introduce a classification %#', async value => {
      const message = value + ' was used as an API key.'
      const error = { message, error: { message: 'busy' } }
      expect((await finish(method, error)).errorMessage).toBe('busy')
    })

    it.each([
      ['Request timed out', 'Timed out'],
      ['Permission denied', 'Permission denied'],
      ['HTTP 401 Unauthorized', 'HTTP 401 · Unauthorized'],
      ['HTTP 429 Too Many Requests', 'HTTP 429 · Too Many Requests'],
    ])('keeps the same standalone summary across authorization field layouts %#', async (prefix, expected) => {
      for (const [start, end] of [[' ', ''], [' (', ')'], [' ( ', ')'], ['[', ']'], ['（', '）'],
        [',', ''], [', ', ''], [';', ''], ['; ', ''], ['，', ''], ['；', ''],
        [',(', ')'], [', ( ', ')'], [';(', ')'], ['; ( ', ')'], [' [ ( ', ')]']] as const) {
        for (const field of ['Authorization: Basic', 'aUtHoRiZaTiOn:\tBeArEr', 'Proxy-Authorization: Bearer']) {
          const message = prefix + start + field + ' HIDDEN HTTP 401 HTTP 503' + end
          expect((await finish(method, message)).errorMessage).toBe(expected)
        }
      }
    })

    it.each([
      'ECONNRESET.Authorization: Basic', '503/Authorization: Bearer',
      'Forbidden+Authorization: Bearer', '401:Authorization: Basic',
      'ECONNRESET,Authorization:Basic.HIDDEN', 'Forbidden;Authorization:Bearer.HIDDEN',
    ])('does not infer an independent field inside a credential %#', async value => {
      const message = 'The string ' + value + ' HIDDEN was used as an API key.'
      expect((await finish(method, { message, error: { message: 'busy' } })).errorMessage).toBe('busy')
    })

    it('preserves the decisive classification even beyond the display limit', async () => {
      const message = 'request timed out ' + 'x'.repeat(500) + ' Permission denied'
      const { errorMessage } = await finish(method, { message })
      expect(errorMessage).toMatch(/^Permission denied · request timed out .+…$/)
      expect(errorMessage!.length).toBeLessThanOrEqual(240)
    })

    it('keeps conflicting HTTP signals and prefers the specific inner reason', async () => {
      const result = await finish(method, {
        status: 503, message: 'HTTP 400 Bad Request: {"error":{"message":"Invalid input"}}',
      })
      expect(result.errorMessage).toContain('HTTP 400')
      expect(result.errorMessage).toContain('HTTP 503')
      expect(result.errorMessage).toContain('Invalid input')
      const nested = { statusCode: 400, message: 'bad request', error: { message: 'Invalid role' } }
      expect((await finish(method, nested)).errorMessage).toBe('HTTP 400 · Invalid role')
    })
  })

  it('keeps trustworthy status and category fields across JSON layers', async () => {
    const error = {
      codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 429 } },
      message: JSON.stringify({ error: { type: 'rate_limit_error', message: 'Too many requests', request: 'PRIVATE' } }),
    }
    expect(await finish('turn/completed', error, 'completed')).toMatchObject({
      status: 'failed', errorMessage: 'HTTP 429 · rate_limit_error · Too many requests',
    })
    const nested = { status_code: '503', error: { message: 'Service unavailable', headers: 'PRIVATE' } }
    expect((await finish('turn/error', JSON.stringify(nested))).errorMessage).toBe('HTTP 503 · Service unavailable')
  })

  it.each([
    null, {}, false, { status: 'success' }, { message: ['PRIVATE'] }, { message: { data: 'PRIVATE' } },
    { message: '  ' }, '{"message":"PRIVATE"', '[{"message":"PRIVATE"}]',
    { message: '{"message":"PRIVATE' + 'x'.repeat(10_000) + '"}' },
    Array.from({ length: 12 }).reduce<unknown>(error => ({ error }), 'PRIVATE'),
  ])('fails safely on absent or malformed data %#', async error => {
    expect(await finish('turn/failed', error)).toMatchObject({ status: 'failed', errorMessage: '运行时执行失败' })
  })

  it.each([
    'Invalid input\n    at PRIVATE (source:1:2)',
    'Invalid input\rPRIVATE', 'Invalid input\u2028PRIVATE',
    'Invalid input, request body: {"message":"PRIVATE"}',
    'Invalid input; stack: PRIVATE', 'Invalid input request_id=PRIVATE',
    'Invalid input Authorization: Bearer PRIVATE', 'Invalid input api_key="PRIVATE DATA"',
    'Invalid input Cookie: session=PRIVATE', 'Invalid input access_token=PRIVATE',
    'Invalid input https://example.com/PRIVATE?key=PRIVATE',
    'Invalid input /Users/demo/PRIVATE', 'Invalid input PRIVATE@example.com',
    'Invalid input sk-PRIVATE', 'Invalid input sk-PRIVATEabcdefghijk', 'Invalid input at PRIVATE (source.js:1:2)',
    'Invalid input; trace: PRIVATE', 'Invalid input; client_secret: PRIVATE',
    'Invalid input accessToken: PRIVATE', 'Invalid input refresh_token: PRIVATE', 'Invalid input X-Api-Key: PRIVATE',
    'Invalid input password: PRIVATE', 'Invalid input, request: PRIVATE',
    'Invalid input\\n    at PRIVATE (source.js:1:2)',
  ])('keeps the reason and drops unsafe text %#', async message => {
    const result = await finish('turn/error', { code: 'token=PRIVATE', message, additionalDetails: 'PRIVATE' })
    expect(result.errorMessage).toContain('Invalid input')
    expect(result.errorMessage).not.toMatch(/PRIVATE|[\r\n\u2028]|example\.com|Users|abcdefghijk/)
  })

  it('distinguishes an embedded upstream error from a request dump', async () => {
    const json = JSON.stringify({ message: 'Invalid input', code: 'BadInput' })
    const wrapped = await finish('turn/error', 'upstream error: ' + json)
    expect(wrapped.errorMessage).toBe('BadInput · Invalid input')
    const request = await finish('turn/error', 'HTTP 400 request body: ' + json)
    expect(request.errorMessage).toBe('HTTP 400')
    const plain = await finish('turn/failed', { error: false, message: 'ECONNRESET' })
    expect(plain.errorMessage).toBe('ECONNRESET')
  })

  it('preserves safe request reasons and ignores private metadata even in the category field', async () => {
    const error = { code: 400, status: 'INVALID_ARGUMENT', message: 'Invalid request: field X is required' }
    const result = await finish('turn/error', error)
    expect(result.errorMessage).toBe('HTTP 400 · INVALID_ARGUMENT · Invalid request: field X is required')
    const metadata = { code: 'sk-test', type: 'request_id', message: 'HTTP 401\nPRIVATE' }
    expect((await finish('turn/failed', metadata)).errorMessage).toBe('HTTP 401')
  })

  it('bounds long messages, keeps the HTTP status and never splits a surrogate pair', async () => {
    const error = { status: 400, message: 'Invalid input ' + '🌙'.repeat(10_000) }
    const { errorMessage } = await finish('turn/error', error)
    expect(errorMessage).toMatch(/^HTTP 400 · Invalid input .+…$/)
    expect(errorMessage!.length).toBeLessThanOrEqual(240)
    expect(errorMessage).not.toMatch(/[\uD800-\uDFFF]/u)
  })

  it('preserves successful completion and gives interruption priority over sanitized errors', async () => {
    const success = await finish('turn/completed', undefined, 'completed')
    expect(success.status).toBe('completed')
    expect(success).not.toHaveProperty('errorMessage')
    const error = { message: 'Stopped', additionalDetails: 'PRIVATE' }
    expect(await finish('turn/completed', error, 'cancelled')).toMatchObject({
      status: 'interrupted', errorMessage: 'Stopped',
    })
    expect(await finish('turn/aborted', error)).not.toHaveProperty('errorMessage')
  })
})

describe('CodexRuntimeClient', () => {
  it('streams reasoning, tool execution, usage, and text in a normal turn', async () => {
    const transport = new MockTransport((msg, t) => {
      if (msg.method === 'initialize') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'codex' } } })
      } else if (msg.method === 'thread/start') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_1' } } })
      } else if (msg.method === 'turn/start') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn_1' } } })
        queueMicrotask(() => {
          t.emit({ jsonrpc: '2.0', method: 'item/reasoning/summaryTextDelta', params: { delta: 'thinking...' } })
          t.emit({
            jsonrpc: '2.0',
            method: 'item/started',
            params: { item: { type: 'commandExecution', id: 'cmd_1', command: 'echo hi', cwd: '/repo' } },
          })
          t.emit({
            jsonrpc: '2.0',
            method: 'item/commandExecution/outputDelta',
            params: { itemId: 'cmd_1', delta: 'hi\n' },
          })
          t.emit({
            jsonrpc: '2.0',
            method: 'item/completed',
            params: {
              item: {
                type: 'commandExecution',
                id: 'cmd_1',
                command: 'echo hi',
                status: 'completed',
                exitCode: 0,
                aggregatedOutput: 'hi\n',
              },
            },
          })
          t.emit({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: 'Done: hi' } })
          t.emit({
            jsonrpc: '2.0',
            method: 'thread/tokenUsage/updated',
            params: {
              tokenUsage: {
                last: { inputTokens: 100, outputTokens: 20, totalTokens: 120, cachedInputTokens: 40 },
              },
            },
          })
          t.emit({
            jsonrpc: '2.0',
            method: 'turn/completed',
            params: { turn: { id: 'turn_1', status: 'completed' } },
          })
        })
      }
    })

    const client = new CodexRuntimeClient({ cwd: '/tmp', transportFactory: () => transport })
    const threadId = await client.startOrResume({ model: 'gpt-6.1-sol', reasoningEffort: 'ultra' })
    expect(threadId).toBe('thr_1')
    expect(transport.sent.find((m) => m.method === 'thread/start')?.params).toMatchObject({
      model: 'gpt-6.1-sol',
      config: { model_reasoning_effort: 'ultra' },
    })

    const events: CodexTurnEvent[] = []
    const result = await client.runTurn(
      { text: 'run echo hi' },
      { onEvent: (ev) => events.push(ev) },
    )

    expect(result.status).toBe('completed')
    expect(result.text).toBe('Done: hi')
    expect(result.usage).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
      cacheReadTokens: 40,
    })
    expect(events.map((e) => e.type)).toEqual([
      'reasoning-delta',
      'tool-start',
      'tool-output-delta',
      'tool-complete',
      'text-delta',
      'usage',
    ])
    await client.close()
  })

  it('omits model overrides on cold thread/resume unless forceModelOverride is set', async () => {
    const resumeParams: unknown[] = []
    const transport = new MockTransport((msg, t) => {
      if (msg.method === 'initialize') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: {} })
      } else if (msg.method === 'thread/resume') {
        resumeParams.push(msg.params)
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_existing' } } })
      }
    })

    const client = new CodexRuntimeClient({ cwd: '/tmp', transportFactory: () => transport })
    await client.startOrResume({ threadId: 'thr_existing', model: 'gpt-6.1-sol', reasoningEffort: 'high' })
    expect((resumeParams[0] as Record<string, unknown>).config).toBeUndefined()

    await client.startOrResume({
      threadId: 'thr_existing',
      model: 'gpt-6.2-sol',
      reasoningEffort: 'xhigh',
      forceModelOverride: true,
    })
    expect((resumeParams[1] as Record<string, unknown>).config).toEqual({
      model: 'gpt-6.2-sol',
      model_reasoning_effort: 'xhigh',
    })
    await client.close()
  })

  it('recovers from missing rollout/thread on thread/resume by starting a fresh thread, while rethrowing auth/config errors', async () => {
    const logs: string[] = []
    const transport = new MockTransport((msg, t) => {
      if (msg.method === 'initialize') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: {} })
      } else if (msg.method === 'thread/resume') {
        t.emit({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32600, message: 'no rollout found for thread id thr_stale' },
        })
      } else if (msg.method === 'thread/start') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_fresh' } } })
      }
    })

    const client = new CodexRuntimeClient({
      cwd: '/tmp',
      logger: (m) => logs.push(m),
      transportFactory: () => transport,
    })
    const threadId = await client.startOrResume({
      threadId: 'thr_stale',
      model: 'gpt-6.1-sol',
      reasoningEffort: 'high',
    })
    expect(threadId).toBe('thr_fresh')
    expect(transport.sent.map((m) => m.method)).toEqual([
      'initialize',
      'initialized',
      'thread/resume',
      'thread/start',
    ])
    expect(logs.some((m) => m.includes('thr_stale'))).toBe(true)
    await client.close()

    const authErrorTransport = new MockTransport((msg, t) => {
      if (msg.method === 'initialize') t.emit({ jsonrpc: '2.0', id: msg.id, result: {} })
      else if (msg.method === 'thread/resume') {
        t.emit({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32000, message: 'No auth token available' },
        })
      }
    })
    const authClient = new CodexRuntimeClient({ cwd: '/tmp', transportFactory: () => authErrorTransport })
    await expect(authClient.startOrResume({ threadId: 'thr_existing' })).rejects.toThrow(
      'No auth token available',
    )
    expect(authErrorTransport.sent.map((m) => m.method)).toEqual([
      'initialize',
      'initialized',
      'thread/resume',
    ])
    await authClient.close()
  })

  it('applies changed model/effort on the first turn/start after cold thread/resume without mutating thread/resume config', async () => {
    const turnParams: Array<Record<string, unknown>> = []
    let turnSeq = 0
    const transport = new MockTransport((msg, t) => {
      if (msg.method === 'initialize') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: {} })
      } else if (msg.method === 'thread/resume') {
        t.emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            thread: { id: 'thr_existing', model: 'gpt-6.1-sol' },
            model: 'gpt-6.1-sol',
            modelProvider: 'custom_proxy',
            reasoningEffort: 'low',
          },
        })
      } else if (msg.method === 'turn/start') {
        turnSeq += 1
        turnParams.push(msg.params as Record<string, unknown>)
        const turnId = `turn_${turnSeq}`
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId } } })
        queueMicrotask(() => {
          t.emit({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: 'ok' } })
          t.emit({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } })
        })
      }
    })

    const client = new CodexRuntimeClient({ cwd: '/tmp', transportFactory: () => transport })
    await client.startOrResume({
      threadId: 'thr_existing',
      model: 'gpt-6.2-sol',
      reasoningEffort: 'ultra',
    })
    const resumeReq = transport.sent.find((m) => m.method === 'thread/resume')
    expect((resumeReq?.params as Record<string, unknown>).config).toBeUndefined()

    await client.runTurn({ text: 'turn 1 after cold resume' })
    expect(turnParams[0]).toMatchObject({ model: 'gpt-6.2-sol', effort: 'ultra' })

    // Consumed once; next turn without model change omits redundant overrides.
    await client.runTurn({ text: 'turn 2 same model' })
    expect(turnParams[1]?.model).toBeUndefined()
    expect(turnParams[1]?.effort).toBeUndefined()

    await client.runTurn({ text: 'switch to Luna', model: 'gpt-6-luna', reasoningEffort: 'max' })
    expect(turnParams[2]).toMatchObject({ model: 'gpt-6-luna', effort: 'max' })
    await client.close()
  })

  it('bridges approvals, user input, and interrupts turn when user input fails', async () => {
    const serverResponses: JsonRpcMessage[] = []
    let interruptCalled = false
    const transport = new MockTransport((msg, t) => {
      if (msg.id !== undefined && !msg.method) {
        serverResponses.push(msg)
        return
      }
      if (msg.method === 'initialize') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: {} })
      } else if (msg.method === 'thread/start') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_2' } } })
      } else if (msg.method === 'turn/start') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn_2' } } })
        queueMicrotask(() => {
          t.emit({
            jsonrpc: '2.0',
            id: 901,
            method: 'item/commandExecution/requestApproval',
            params: { itemId: 'c1', command: 'rm -rf build' },
          })
          t.emit({
            jsonrpc: '2.0',
            id: 902,
            method: 'item/tool/requestUserInput',
            params: {
              threadId: 'thr_2',
              turnId: 'turn_2',
              questions: [{ id: 'q1', question: 'Continue?' }],
            },
          })
        })
      } else if (msg.method === 'turn/interrupt') {
        interruptCalled = true
        t.emit({ jsonrpc: '2.0', id: msg.id, result: {} })
        t.emit({
          jsonrpc: '2.0',
          method: 'turn/completed',
          params: { turn: { id: 'turn_2', status: 'interrupted' } },
        })
      }
    })

    const client = new CodexRuntimeClient({ cwd: '/tmp', transportFactory: () => transport })
    await client.startOrResume()

    const onApproval = vi.fn().mockResolvedValue('reject')
    const onUserInput = vi.fn().mockRejectedValue(new Error('user dismissed'))
    const result = await client.runTurn({ text: 'dangerous op' }, { onApproval, onUserInput })

    expect(onApproval).toHaveBeenCalledTimes(1)
    expect(serverResponses).toContainEqual({
      jsonrpc: '2.0',
      id: 901,
      result: { decision: 'decline' },
    })
    expect(interruptCalled).toBe(true)
    expect(result.status).toBe('interrupted')
    await client.close()
  })

  it('rejects active turn explicitly when transport crashes unexpectedly', async () => {
    const transport = new MockTransport((msg, t) => {
      if (msg.method === 'initialize') t.emit({ jsonrpc: '2.0', id: msg.id, result: {} })
      else if (msg.method === 'thread/start') t.emit({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_3' } } })
      else if (msg.method === 'turn/start') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn_3' } } })
        queueMicrotask(() => t.emitClose(new Error('SIGSEGV')))
      }
    })

    const client = new CodexRuntimeClient({ cwd: '/tmp', transportFactory: () => transport })
    await client.startOrResume()
    await expect(client.runTurn({ text: 'hello' })).rejects.toThrow('SIGSEGV')
  })

  it('parses model/list catalog cleanly', async () => {
    const transport = new MockTransport((msg, t) => {
      if (msg.method === 'initialize') t.emit({ jsonrpc: '2.0', id: msg.id, result: {} })
      else if (msg.method === 'model/list') {
        t.emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            data: [
              {
                id: 'gpt-6.1-sol',
                displayName: 'GPT-6.1 Sol',
                supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'xhigh' }],
                defaultReasoningEffort: 'xhigh',
              },
            ],
          },
        })
      }
    })

    const models = await CodexRuntimeClient.probeModels({ cwd: '/tmp', transportFactory: () => transport })
    expect(models).toEqual([
      {
        id: 'gpt-6.1-sol',
        name: 'GPT-6.1 Sol',
        supportedReasoningEfforts: ['low', 'xhigh'],
        reasoningEffortsDeclared: true,
        defaultReasoningEffort: 'xhigh',
      },
    ])
    expect(transport.closed).toBe(true)
  })

  it('paginates model/list, filters hidden models, and preserves Trae snake_case & fixed-effort metadata', async () => {
    const transport = new MockTransport((msg, t) => {
      if (msg.method === 'initialize') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: {} })
      } else if (msg.method === 'model/list') {
        const cursor = (msg.params as { cursor?: string } | undefined)?.cursor
        if (!cursor) {
          t.emit({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              data: [
                {
                  id: 'Doubao-Seed-2.0-Code',
                  displayName: 'Doubao-Seed-2.0-Code',
                  supportedReasoningEfforts: [],
                  context_window: 256_000,
                  isDefault: true,
                },
                {
                  id: 'internal-hidden-model',
                  hidden: true,
                  supportedReasoningEfforts: ['high'],
                },
              ],
              nextCursor: 'page_2',
            },
          })
        } else if (cursor === 'page_2') {
          t.emit({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              data: [
                {
                  slug: 'DeepSeek-V4-Pro',
                  name: 'DeepSeek-V4-Pro',
                  supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }],
                  default_reasoning_level: 'medium',
                  context_window: 128_000,
                },
                {
                  slug: 'hidden-by-visibility',
                  visibility: 'hidden',
                },
              ],
              nextCursor: null,
            },
          })
        }
      }
    })

    const models = await CodexRuntimeClient.probeModels({
      cwd: '/tmp',
      cliBin: 'traecli',
      args: ['app-server', '--listen', 'stdio://'],
      transportFactory: () => transport,
    })

    expect(models).toEqual([
      {
        id: 'Doubao-Seed-2.0-Code',
        name: 'Doubao-Seed-2.0-Code',
        supportedReasoningEfforts: [],
        reasoningEffortsDeclared: true,
        contextWindow: 256_000,
        isDefault: true,
      },
      {
        id: 'DeepSeek-V4-Pro',
        name: 'DeepSeek-V4-Pro',
        supportedReasoningEfforts: ['low', 'medium', 'high'],
        reasoningEffortsDeclared: true,
        defaultReasoningEffort: 'medium',
        contextWindow: 128_000,
      },
    ])
  })

  it('maps Codex tool items to native DSH tool names, schemas, and presentation meta', () => {
    // 1. Shell command execution: unwraps /bin/zsh -lc and formats non-zero exit marker
    const cmdStart = normalizeCodexNotification('item/started', {
      item: {
        type: 'commandExecution',
        id: 'cmd_42',
        command: "/bin/zsh -lc 'git status --short'",
        cwd: '/repo/app',
      },
    })
    expect(cmdStart).toEqual([
      {
        type: 'tool-start',
        callId: 'cmd_42',
        name: 'bash',
        arguments: JSON.stringify({
          command: 'git status --short',
          description: 'git status --short',
          workdir: '/repo/app',
        }),
      },
    ])

    const cmdDone = normalizeCodexNotification('item/completed', {
      item: {
        type: 'commandExecution',
        id: 'cmd_42',
        command: "/bin/zsh -lc 'git status --short'",
        cwd: '/repo/app',
        status: 'failed',
        exitCode: 128,
        aggregatedOutput: 'fatal: not a git repository\n',
      },
    })
    expect(cmdDone).toEqual([
      {
        type: 'tool-complete',
        callId: 'cmd_42',
        name: 'bash',
        output: 'fatal: not a git repository\n[exit code: 128]',
        isError: false,
        meta: { cwd: '/repo/app' },
      },
    ])

    // 2. Single file update -> native `edit` + contextual DiffHunk meta
    const editStart = normalizeCodexNotification('item/started', {
      item: {
        type: 'fileChange',
        id: 'fc_edit',
        changes: [
          {
            path: '/repo/src/index.ts',
            kind: { type: 'update', move_path: null },
            diff: '@@ -1,2 +1,2 @@\n const x = 1\n-export default x\n+export default x + 1',
          },
        ],
      },
    })
    expect(editStart).toEqual([
      {
        type: 'tool-start',
        callId: 'fc_edit',
        name: 'edit',
        arguments: JSON.stringify({
          file_path: '/repo/src/index.ts',
          old_string: 'const x = 1\nexport default x',
          new_string: 'const x = 1\nexport default x + 1',
        }),
      },
    ])

    const editDone = normalizeCodexNotification('item/completed', {
      item: {
        type: 'fileChange',
        id: 'fc_edit',
        status: 'completed',
        changes: [
          {
            path: '/repo/src/index.ts',
            kind: { type: 'update', move_path: null },
            diff: '@@ -1,2 +1,2 @@\n const x = 1\n-export default x\n+export default x + 1',
          },
        ],
      },
    })
    expect(editDone).toEqual([
      {
        type: 'tool-complete',
        callId: 'fc_edit',
        name: 'edit',
        output: '/repo/src/index.ts',
        isError: false,
        meta: {
          path: '/repo/src/index.ts',
          diffs: [
            {
              path: '/repo/src/index.ts',
              oldText: 'const x = 1\nexport default x',
              newText: 'const x = 1\nexport default x + 1',
            },
          ],
        },
      },
    ])

    // 3. Multi-file / move patch -> native `apply_patch` with valid DSH patch envelope + diffs meta
    const patchStart = normalizeCodexNotification('item/started', {
      item: {
        type: 'fileChange',
        id: 'fc_multi',
        changes: [
          { path: '/repo/a.ts', kind: { type: 'add' }, diff: '+export const a = 1' },
          {
            path: '/repo/old.ts',
            kind: { type: 'update', move_path: '/repo/new.ts' },
            diff: '@@ -1 +1 @@\n-old\n+new',
          },
        ],
      },
    })
    expect(patchStart[0]).toMatchObject({
      type: 'tool-start',
      callId: 'fc_multi',
      name: 'apply_patch',
    })
    const parsedPatchArgs = JSON.parse((patchStart[0] as { arguments: string }).arguments) as { input: string }
    expect(parsedPatchArgs.input).toContain('*** Begin Patch')
    expect(parsedPatchArgs.input).toContain('*** Add File: /repo/a.ts')
    expect(parsedPatchArgs.input).toContain('*** Update File: /repo/old.ts\n*** Move to: /repo/new.ts')
    expect(parsedPatchArgs.input).toContain('*** End Patch')

    // 4. Web search & open_page -> native `web_search` and `web_fetch`
    const searchDone = normalizeCodexNotification('item/completed', {
      item: {
        type: 'webSearch',
        id: 'ws_1',
        query: 'dsh tool cards',
        action: { type: 'search', queries: ['dsh tool cards'] },
        results: [{ url: 'https://example.com/docs', title: 'Docs', snippet: 'Tool cards guide' }],
      },
    })
    expect(searchDone).toEqual([
      {
        type: 'tool-complete',
        callId: 'ws_1',
        name: 'web_search',
        output: JSON.stringify([{ url: 'https://example.com/docs', title: 'Docs', snippet: 'Tool cards guide' }]),
        isError: false,
        meta: {
          sources: [{ url: 'https://example.com/docs', title: 'Docs', snippet: 'Tool cards guide' }],
          truncated: false,
        },
      },
    ])

    const fetchStart = normalizeCodexNotification('item/started', {
      item: {
        type: 'webSearch',
        id: 'ws_2',
        query: '',
        action: { type: 'open_page', url: 'https://example.com/docs' },
      },
    })
    expect(fetchStart).toEqual([
      {
        type: 'tool-start',
        callId: 'ws_2',
        name: 'web_fetch',
        arguments: JSON.stringify({ url: 'https://example.com/docs' }),
      },
    ])

    // 5. Approval requests use native tool names instead of synthetic codex_* names
    expect(
      normalizeCodexApprovalRequest('item/commandExecution/requestApproval', {
        itemId: 'cmd_42',
        command: ['/bin/zsh', '-lc', 'pnpm test'],
      }),
    ).toMatchObject({
      toolName: 'bash',
      reason: 'Run command: pnpm test',
    })
    expect(
      normalizeCodexApprovalRequest('item/fileChange/requestApproval', { itemId: 'fc_1' }),
    ).toMatchObject({
      toolName: 'apply_patch',
    })
  })

  it('CodexStdioTransport converts async stdin EPIPE errors into controlled onClose without crashing host', async () => {
    const { CodexStdioTransport } = await import('../src/stdio-transport.js')
    const transport = new CodexStdioTransport({
      cliBin: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 5000)'],
      cwd: process.cwd(),
      env: process.env,
    })

    const closedErrors: Array<Error | undefined> = []
    transport.onClose((err) => closedErrors.push(err))

    const child = (transport as unknown as { child: { stdin: { emit: (ev: string, err: Error) => void } } }).child
    const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
    child.stdin.emit('error', epipe)

    expect(closedErrors).toHaveLength(1)
    expect(closedErrors[0]?.message).toContain('stdin error: write EPIPE')
    expect(() => transport.send({ jsonrpc: '2.0', method: 'ping' })).toThrow(/transport is closed/)
    await transport.close()
  })

  it('conservatively forwards model/effort on next turn when thread/resume omits model echo', async () => {
    const turnStarts: Array<Record<string, unknown>> = []
    const transport = new MockTransport((msg, t) => {
      if (msg.method === 'initialize') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: {} })
      } else if (msg.method === 'thread/resume') {
        // Response omits `model` and `reasoningEffort`
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_silent' } } })
      } else if (msg.method === 'turn/start') {
        turnStarts.push((msg.params ?? {}) as Record<string, unknown>)
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn_silent_1' } } })
        queueMicrotask(() => {
          t.emit({
            jsonrpc: '2.0',
            method: 'turn/completed',
            params: { turn: { id: 'turn_silent_1', status: 'completed' } },
          })
        })
      }
    })

    const client = new CodexRuntimeClient({ cwd: '/tmp', transportFactory: () => transport })
    await client.startOrResume({
      threadId: 'thr_silent',
      model: 'gpt-5.4-pro',
      reasoningEffort: 'xhigh',
    })
    await client.runTurn({ text: 'continue' })

    expect(turnStarts[0]).toMatchObject({
      threadId: 'thr_silent',
      model: 'gpt-5.4-pro',
      effort: 'xhigh',
    })
    await client.close()
  })

  it('sends turn/interrupt when abort fires before turn/start resolves, and closes transport on initialize failure', async () => {
    // 1. initialize() failure closes transport and stale close cannot clobber next transport
    const failedTransport = new MockTransport((msg, t) => {
      if (msg.method === 'initialize') {
        t.emit({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'boot fail' } })
      }
    })
    let turnStartResolve: (() => void) | undefined
    const interrupts: Array<Record<string, unknown>> = []
    const goodTransport = new MockTransport((msg, t) => {
      if (msg.method === 'initialize') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: {} })
      } else if (msg.method === 'thread/start') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_race' } } })
      } else if (msg.method === 'turn/start') {
        turnStartResolve = () => {
          t.emit({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn_late_id' } } })
        }
      } else if (msg.method === 'turn/interrupt') {
        interrupts.push((msg.params ?? {}) as Record<string, unknown>)
        t.emit({ jsonrpc: '2.0', id: msg.id, result: {} })
        t.emit({
          jsonrpc: '2.0',
          method: 'turn/completed',
          params: { turn: { id: 'turn_late_id', status: 'interrupted' } },
        })
      }
    })

    let attempt = 0
    const client = new CodexRuntimeClient({
      cwd: '/tmp',
      transportFactory: () => (attempt++ === 0 ? failedTransport : goodTransport),
    })

    await expect(client.initialize()).rejects.toThrow(/boot fail/)
    expect(failedTransport.closed).toBe(true)

    // Next init succeeds; stale close from failedTransport must not reset goodTransport
    await client.startOrResume()
    failedTransport.emitClose(new Error('stale close'))

    // 2. Abort before turn/start resolves -> interrupt fires once nativeTurnId arrives
    const ac = new AbortController()
    const runPromise = client.runTurn({ text: 'slow start' }, {}, ac.signal)
    ac.abort('user-cancel')
    expect(interrupts).toHaveLength(0)

    turnStartResolve?.()
    const res = await runPromise
    expect(res.status).toBe('interrupted')
    expect(interrupts).toEqual([{ threadId: 'thr_race', turnId: 'turn_late_id' }])
    await client.close()
  })

  it('ignores notifications and declines server requests belonging to a foreign threadId', async () => {
    const responses: Array<Record<string, unknown>> = []
    let transportRef!: MockTransport
    const transport = new MockTransport((msg, t) => {
      transportRef = t
      if (msg.method === 'initialize') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: {} })
      } else if (msg.method === 'thread/start') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_alpha' } } })
      } else if (msg.method === 'turn/start') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn_alpha_1' } } })
        // Foreign thread delta & completion MUST be ignored
        t.emit({
          jsonrpc: '2.0',
          method: 'item/agentMessage/delta',
          params: { threadId: 'thr_foreign', delta: 'LEAKED_FROM_FOREIGN_THREAD' },
        })
        t.emit({
          jsonrpc: '2.0',
          method: 'turn/completed',
          params: { threadId: 'thr_foreign', turn: { id: 'turn_foreign', status: 'completed' } },
        })
        // Foreign approval request MUST be declined without invoking our turn handler
        t.emit({
          jsonrpc: '2.0',
          id: 999,
          method: 'item/commandExecution/requestApproval',
          params: { threadId: 'thr_foreign', command: 'rm -rf /tmp/demo' },
        })
        // Own thread delta & completion settle normally
        t.emit({
          jsonrpc: '2.0',
          method: 'item/agentMessage/delta',
          params: { threadId: 'thr_alpha', delta: 'OWN_REPLY_ONLY' },
        })
        t.emit({
          jsonrpc: '2.0',
          method: 'turn/completed',
          params: { threadId: 'thr_alpha', turn: { id: 'turn_alpha_1', status: 'completed' } },
        })
      } else if (msg.id === 999) {
        responses.push(msg as unknown as Record<string, unknown>)
      }
    })

    const approvalHandler = vi.fn(async () => 'allow-once' as const)
    const client = new CodexRuntimeClient({
      cwd: '/tmp',
      transportFactory: () => transport,
    })

    await client.startOrResume()
    const result = await client.runTurn({ text: 'hello' }, { onApproval: approvalHandler })
    expect(result.status).toBe('completed')
    expect(result.text).toBe('OWN_REPLY_ONLY')
    expect(approvalHandler).not.toHaveBeenCalled()
    expect(transportRef.sent.find((m) => m.id === 999)?.result).toEqual({ decision: 'decline' })
    expect(responses).toHaveLength(1)
    await client.close()
  })

  it('CodexStdioTransport terminates the child process after async stdin EPIPE instead of leaking it', async () => {
    const { CodexStdioTransport } = await import('../src/stdio-transport.js')
    const transport = new CodexStdioTransport({
      cliBin: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 5000)'],
      cwd: process.cwd(),
      env: process.env,
    })

    const closedErrors: Array<Error | undefined> = []
    transport.onClose((err) => closedErrors.push(err))

    const child = (
      transport as unknown as {
        child: {
          exitCode: number | null
          signalCode: NodeJS.Signals | null
          stdin: { emit: (ev: string, err: Error) => void }
        }
      }
    ).child
    const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
    child.stdin.emit('error', epipe)

    expect(closedErrors).toHaveLength(1)
    expect(closedErrors[0]?.message).toContain('stdin error: write EPIPE')
    expect(() => transport.send({ jsonrpc: '2.0', method: 'ping' })).toThrow(/transport is closed/)
    await transport.close()
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
  })

  it('steers an active turn via turn/steer (including waiting for nativeTurnId) and falls back cleanly on idle/error', async () => {
    const steerCalls: Array<Record<string, unknown>> = []
    let releaseTurnStart: (() => void) | undefined
    let finishTurn: (() => void) | undefined
    let rejectSteer = false
    const transport = new MockTransport((msg, t) => {
      if (msg.method === 'initialize') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: {} })
      } else if (msg.method === 'thread/start') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_steer' } } })
      } else if (msg.method === 'turn/start') {
        const startId = msg.id
        releaseTurnStart = () => {
          t.emit({ jsonrpc: '2.0', id: startId, result: { turn: { id: 'turn_steer_1' } } })
        }
        finishTurn = () => {
          t.emit({
            jsonrpc: '2.0',
            method: 'item/agentMessage/delta',
            params: { threadId: 'thr_steer', delta: 'Steered done' },
          })
          t.emit({
            jsonrpc: '2.0',
            method: 'turn/completed',
            params: { threadId: 'thr_steer', turn: { id: 'turn_steer_1', status: 'completed' } },
          })
        }
      } else if (msg.method === 'turn/steer') {
        steerCalls.push((msg.params ?? {}) as Record<string, unknown>)
        if (rejectSteer) {
          t.emit({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32601, message: 'Method not found' },
          })
        } else {
          t.emit({ jsonrpc: '2.0', id: msg.id, result: { turnId: 'turn_steer_1' } })
        }
      }
    })

    const client = new CodexRuntimeClient({
      cwd: '/tmp',
      transportFactory: () => transport,
    })
    await client.startOrResume()

    // Idle steer returns not-running
    expect(await client.steerTurn({ text: 'too early' })).toEqual({ status: 'not-running' })

    const runPromise = client.runTurn({ text: 'initial task' })
    // Early steer waits for turn/start to resolve nativeTurnId
    const steerPromise = client.steerTurn({
      text: 'extra requirement',
      images: [{ path: '/tmp/shot.png' }],
    })
    expect(steerCalls).toHaveLength(0)

    releaseTurnStart?.()
    const steerRes = await steerPromise
    expect(steerRes).toEqual({ status: 'steered', turnId: 'turn_steer_1' })
    expect(steerCalls).toEqual([
      {
        threadId: 'thr_steer',
        expectedTurnId: 'turn_steer_1',
        input: [
          { type: 'text', text: 'extra requirement', text_elements: [] },
          { type: 'localImage', path: '/tmp/shot.png' },
        ],
      },
    ])

    // Method not found maps to unsupported
    rejectSteer = true
    expect(await client.steerTurn({ text: 'unsupported check' })).toEqual({ status: 'unsupported' })

    finishTurn?.()
    const runRes = await runPromise
    expect(runRes.status).toBe('completed')
    expect(runRes.text).toBe('Steered done')

    // After turn completes, steer returns not-running
    expect(await client.steerTurn({ text: 'too late' })).toEqual({ status: 'not-running' })
    await client.close()
  })

  it('accumulates multi-step tokenUsage deltas, deduplicates identical cumulative snapshots, emits final turn/completed delta, and avoids double-counting resumed history', async () => {
    let turnCount = 0
    const transport = new MockTransport((msg, t) => {
      if (msg.method === 'initialize') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'codex' } } })
      } else if (msg.method === 'thread/resume') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_resumed_usage' } } })
      } else if (msg.method === 'turn/start') {
        turnCount += 1
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: `turn_u_${turnCount}` } } })
        queueMicrotask(() => {
          // Step 1 on resumed thread: cumulative total already includes 500k historical tokens,
          // so client must emit only `last` (10_000) rather than counting historical total.
          t.emit({
            jsonrpc: '2.0',
            method: 'thread/tokenUsage/updated',
            params: {
              threadId: 'thr_resumed_usage',
              tokenUsage: {
                total: { inputTokens: 509_800, outputTokens: 200, totalTokens: 510_000, cachedInputTokens: 500_000 },
                last: { inputTokens: 9_800, outputTokens: 200, totalTokens: 10_000, cachedInputTokens: 9_000 },
              },
            },
          })
          // Exact duplicate snapshot (same cumulative total) must be ignored
          t.emit({
            jsonrpc: '2.0',
            method: 'thread/tokenUsage/updated',
            params: {
              threadId: 'thr_resumed_usage',
              tokenUsage: {
                total: { inputTokens: 509_800, outputTokens: 200, totalTokens: 510_000, cachedInputTokens: 500_000 },
                last: { inputTokens: 9_800, outputTokens: 200, totalTokens: 10_000, cachedInputTokens: 9_000 },
              },
            },
          })
          // Step 2: real increment (+12_000 total)
          t.emit({
            jsonrpc: '2.0',
            method: 'thread/tokenUsage/updated',
            params: {
              threadId: 'thr_resumed_usage',
              tokenUsage: {
                total: { inputTokens: 521_500, outputTokens: 500, totalTokens: 522_000, cachedInputTokens: 511_000 },
                last: { inputTokens: 11_700, outputTokens: 300, totalTokens: 12_000, cachedInputTokens: 11_000 },
              },
            },
          })
          t.emit({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: 'All good.' } })
          // turn/completed carries one final unseen delta (+5_000 total)
          t.emit({
            jsonrpc: '2.0',
            method: 'turn/completed',
            params: {
              threadId: 'thr_resumed_usage',
              turn: { id: `turn_u_${turnCount}`, status: 'completed' },
              tokenUsage: {
                total: { inputTokens: 526_400, outputTokens: 600, totalTokens: 527_000, cachedInputTokens: 515_500 },
                last: { inputTokens: 4_900, outputTokens: 100, totalTokens: 5_000, cachedInputTokens: 4_500 },
              },
            },
          })
        })
      }
    })

    const client = new CodexRuntimeClient({ cwd: '/tmp', transportFactory: () => transport })
    await client.startOrResume({ threadId: 'thr_resumed_usage' })

    const emittedUsages: Array<CodexTurnEvent & { type: 'usage' }> = []
    const res = await client.runTurn(
      { text: 'check usage' },
      {
        onEvent: (ev) => {
          if (ev.type === 'usage') emittedUsages.push(ev)
        },
      },
    )

    expect(emittedUsages.map((e) => e.usage.totalTokens)).toEqual([10_000, 12_000, 5_000])
    expect(res.usage).toEqual({
      inputTokens: 26_400,
      outputTokens: 600,
      totalTokens: 27_000,
      cacheReadTokens: 24_500,
    })
    await client.close()
  })

  it.each([
    [-32602, 'unknown field `excludeResetCreditDetails`', true],
    [-32602, 'parameter "excludeResetCreditDetails" is not supported', true],
    [-32602, 'unknown field "other", expected "excludeResetCreditDetails"', false],
    [-32602, 'unexpected upstream response while reading excludeResetCreditDetails', false],
    [-32602, 'unsupported field other', false],
    [-32602, 'invalid params', false],
    [401, 'unauthorized', false],
    [429, 'rate limit exceeded', false],
  ] as const)('only retries an explicitly unsupported lightweight quota field (%s, %s)', async (code, message, retry) => {
    const requests: unknown[] = []
    const tx = new MockTransport((msg, transport) => {
      if (msg.id === undefined) return
      if (msg.method === 'account/rateLimits/read') {
        requests.push(msg.params)
        if (requests.length === 1) {
          transport.emit({ id: msg.id, error: { code, message } })
          return
        }
      }
      const result = msg.method === 'account/read'
        ? { account: { type: 'chatgpt' }, requiresOpenaiAuth: true }
        : {}
      transport.emit({ id: msg.id, result })
    })
    const pending = CodexRuntimeClient.probeAccountQuota({ cwd: '/tmp', transportFactory: () => tx })
    if (retry) await expect(pending).resolves.toMatchObject({ mode: 'chatgpt' })
    else await expect(pending).rejects.toBeInstanceOf(CodexQuotaProbeError)
    expect(requests).toEqual([{ excludeResetCreditDetails: true }, ...(retry ? [{}] : [])])
    expect(tx.closed).toBe(true)
  })

  it('retains the original initialization failure and warns once if cleanup also fails', async () => {
    const logger = vi.fn()
    const failure = new Error('initialization error')
    const tx = new MockTransport(() => { throw failure })
    const close = vi.spyOn(tx, 'close').mockRejectedValue(new Error('private diagnostics'))
    await expect(CodexRuntimeClient.probeAccountQuota({
      cwd: process.cwd(), transportFactory: () => tx, logger,
    })).rejects.toBe(failure)
    expect(close).toHaveBeenCalledOnce()
    expect(logger).toHaveBeenCalledOnce()
    expect(logger.mock.calls.flat().join(' ')).not.toContain('private')
  })

  function unexpectedExit() {
    return new StdioProcessExitError('private details', {
      reason: 'exit', label: 'test', code: 17, signal: null,
    })
  }

  it('performs at most one cold handshake and never retries the cold channel on another disconnect', async () => {
    const logger = vi.fn()
    const failure = new Error('cold process exited')
    const prepared = new MockTransport((_, tx) => tx.emitClose(unexpectedExit()))
    const cold = new MockTransport((_, tx) => tx.emitClose(failure))
    const factory = vi.fn(() => cold)
    const close = vi.spyOn(prepared, 'close').mockRejectedValue(new Error('private close details'))
    await expect(CodexRuntimeClient.probeAccountQuota({
      cwd: process.cwd(), takePreparedTransport: () => prepared, transportFactory: factory, logger,
    })).rejects.toBe(failure)
    expect(factory).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
    expect(logger).toHaveBeenCalledTimes(2)
    expect(logger.mock.calls.flat().join(' ')).not.toContain('private')
    for (const tx of [prepared, cold]) expect(tx.sent.map(m => m.method)).toEqual(['initialize'])
  })

  it.each([
    ['initialize', 401],
    ['initialize', 429],
    ['initialize', -32602],
    ['account/read', 401],
    ['account/read', undefined],
    ['model/internalUsage/read', 429],
    ['model/internalUsage/read', undefined],
  ] as const)('never replays RPC errors or a disconnect after the handshake (%s, %s)', async (method, code) => {
    const prepared = new MockTransport((msg, tx) => {
      if (msg.id === undefined) return
      if (msg.method === method) {
        if (code !== undefined) tx.emit({ id: msg.id, error: { code, message: 'refused' } })
        tx.emitClose(new Error('disconnected'))
        return
      }
      tx.emit({ id: msg.id, result: msg.method === 'account/read' ? { account: { type: 'trae' } } : {} })
    })
    const factory = vi.fn(() => new MockTransport())
    await expect(CodexRuntimeClient.probeAccountQuota({
      cwd: process.cwd(), takePreparedTransport: () => prepared, transportFactory: factory,
    })).rejects.toThrow(code === undefined ? 'disconnected' : 'refused')
    expect(factory).not.toHaveBeenCalled()
    expect(prepared.sent.filter(m => m.method === method)).toHaveLength(1)
  })

  it.each(['401 unauthorized', 'authentication failed', 'rate limited', 'timed out'])('does not retry a terminal CLI exit (%s)', async reason => {
    const prepared = new MockTransport((_, tx) => tx.emitClose(new Error(reason)))
    const factory = vi.fn(() => new MockTransport())
    const logger = vi.fn()
    await expect(CodexRuntimeClient.probeAccountQuota({
      cwd: process.cwd(), takePreparedTransport: () => prepared, transportFactory: factory, logger,
    })).rejects.toThrow(reason)
    expect(factory).not.toHaveBeenCalled()
    expect(logger).toHaveBeenCalledOnce()
  })

  it.each([
    undefined,
    new Error('unclassified disconnect'),
    new StdioProcessExitError('pipe closed', { reason: 'stdin_error', label: 'test', code: null, signal: null }),
    new StdioProcessExitError('process exited', {
      reason: 'exit', label: 'test', code: 17, signal: null, diagnostics: 'unclassified details',
    }),
  ])('requires a confirmed process exit without diagnostics before a cold launch (%s)', async error => {
    const prepared = new MockTransport((_, tx) => tx.emitClose(error))
    const factory = vi.fn(() => { throw new Error('unexpected cold launch') })
    const logger = vi.fn()
    const probe = CodexRuntimeClient.probeAccountQuota({
      cwd: process.cwd(), takePreparedTransport: () => prepared, transportFactory: factory, logger,
    })
    if (error) await expect(probe).rejects.toBe(error)
    else await expect(probe).rejects.toThrow('transport closed')
    expect(factory).not.toHaveBeenCalled()
    expect(logger).toHaveBeenCalledOnce()
  })

  it('keeps the original probe deadline when a prepared process disconnects', async () => {
    vi.useFakeTimers()
    try {
      const prepared = new MockTransport(() => setTimeout(() => prepared.emitClose(unexpectedExit()), 30))
      const cold = new MockTransport()
      const factory = vi.fn(() => cold)
      const result = CodexRuntimeClient.probeAccountQuota({
        cwd: process.cwd(), takePreparedTransport: () => prepared, transportFactory: factory,
        logger: vi.fn(), requestTimeoutMs: 50,
      })
      const rejected = expect(result).rejects.toThrow('timed out')
      await vi.advanceTimersByTimeAsync(50)
      expect(factory).toHaveBeenCalledOnce()
      expect(cold.closed).toBe(true)
      await rejected
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['timeout', 'abort'])('does not restart or double-close a stalled handshake on %s', async reason => {
    vi.useFakeTimers()
    try {
      const controller = new AbortController()
      const prepared = new MockTransport()
      const close = vi.spyOn(prepared, 'close').mockImplementation(async () => prepared.emitClose())
      const factory = vi.fn(() => new MockTransport())
      const logger = vi.fn()
      const result = CodexRuntimeClient.probeAccountQuota({
        cwd: process.cwd(), takePreparedTransport: () => prepared, transportFactory: factory,
        requestTimeoutMs: 50, signal: controller.signal, logger,
      })
      const rejected = expect(result).rejects.toThrow(reason === 'timeout' ? 'timed out' : 'cancelled')
      if (reason === 'abort') controller.abort(new Error('cancelled'))
      else await vi.advanceTimersByTimeAsync(50)
      await rejected
      expect(factory).not.toHaveBeenCalled()
      expect(close).toHaveBeenCalledOnce()
      expect(logger).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports a cleanup failure without discarding a confirmed quota or exposing diagnostics', async () => {
    const logger = vi.fn()
    const tx = new MockTransport((msg, transport) => {
      if (msg.id === undefined) return
      const result = msg.method === 'account/read'
        ? { account: { type: 'trae' } }
        : { usage: { usage_percent: 25 } }
      transport.emit({ id: msg.id, result })
    })
    const close = vi.spyOn(tx, 'close').mockRejectedValue(new Error('private details'))
    await expect(CodexRuntimeClient.probeAccountQuota({
      cwd: process.cwd(), transportFactory: () => tx, logger,
    })).resolves.toMatchObject({ mode: 'trae', internalUsage: { usage: { usage_percent: 25 } } })
    expect(close).toHaveBeenCalledOnce()
    expect(logger).toHaveBeenCalledOnce()
    expect(logger.mock.calls.flat().join(' ')).not.toContain('private details')
  })

  it('probeAccountQuota reads ChatGPT rateLimits, TRAE internalUsage, skips API-key mode, and cancels on AbortSignal', async () => {
    // 1. ChatGPT subscription account -> calls account/rateLimits/read and closes transport
    const chatgptTransport = new MockTransport((msg, t) => {
      if (msg.method === 'initialize') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex' } })
      } else if (msg.method === 'account/read') {
        t.emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: { account: { type: 'chatgpt', planType: 'pro' }, requiresOpenaiAuth: true },
        })
      } else if (msg.method === 'account/rateLimits/read') {
        t.emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: { rateLimits: { limitId: 'codex', primary: { usedPercent: 12 } } },
        })
      }
    })
    const chatgptRes = await CodexRuntimeClient.probeAccountQuota({
      cwd: '/tmp',
      transportFactory: () => chatgptTransport,
    })
    expect(chatgptTransport.sent.find(m => m.method === 'account/rateLimits/read')?.params)
      .toEqual({ excludeResetCreditDetails: true })
    expect(chatgptRes?.mode).toBe('chatgpt')
    expect(chatgptRes?.rateLimits).toBeDefined()
    expect(chatgptTransport.closed).toBe(true)

    // 2. API-key / non-subscription account -> returns undefined without calling rateLimits
    const apiTransport = new MockTransport((msg, t) => {
      if (msg.method === 'initialize') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex' } })
      } else if (msg.method === 'account/read') {
        t.emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: { account: { type: 'apiKey' }, requiresOpenaiAuth: false },
        })
      }
    })
    const apiRes = await CodexRuntimeClient.probeAccountQuota({
      cwd: '/tmp',
      transportFactory: () => apiTransport,
    })
    expect(apiRes).toBeUndefined()
    expect(apiTransport.sent.some((m) => m.method === 'account/rateLimits/read')).toBe(false)
    expect(apiTransport.closed).toBe(true)

    // 3. TRAE account -> calls model/internalUsage/read
    const traeTransport = new MockTransport((msg, t) => {
      if (msg.method === 'initialize') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'traecli' } })
      } else if (msg.method === 'account/read') {
        t.emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: { account: { type: 'trae' }, requiresOpenaiAuth: true },
        })
      } else if (msg.method === 'model/internalUsage/read') {
        t.emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: { usage: { usage_percent: 25 } },
        })
      }
    })
    const reported = vi.fn(() => { expect(traeTransport.closed).toBe(false) })
    const traeRes = await CodexRuntimeClient.probeAccountQuota({
      cwd: '/tmp',
      transportFactory: () => traeTransport,
      onResult: reported,
    })
    expect(reported).toHaveBeenCalledExactlyOnceWith(traeRes)
    expect(traeRes?.mode).toBe('trae')
    expect(traeRes?.internalUsage).toEqual({ usage: { usage_percent: 25 } })
    expect(traeTransport.closed).toBe(true)

    // 4. AbortSignal closes transport immediately and rejects
    const slowTransport = new MockTransport((msg, t) => {
      if (msg.method === 'initialize') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex' } })
      }
      // Deliberately hold account/read pending
    })
    const controller = new AbortController()
    const pending = CodexRuntimeClient.probeAccountQuota({
      cwd: '/tmp',
      transportFactory: () => slowTransport,
      signal: controller.signal,
    })
    await new Promise((r) => setTimeout(r, 10))
    controller.abort(new Error('probe cancelled'))
    await expect(pending).rejects.toThrow(/probe cancelled/)
    expect(slowTransport.closed).toBe(true)

    // 5. Timeout AFTER account/read confirms subscription throws structured CodexQuotaProbeError with accountRead
    const quotaTimeoutTransport = new MockTransport((msg, t) => {
      if (msg.method === 'initialize') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex' } })
      } else if (msg.method === 'account/read') {
        t.emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            account: { type: 'chatgpt', planType: 'pro' },
            requiresOpenaiAuth: true,
            workspaceRouting: { chatgptAccountId: 'ws_acct_777' },
          },
        })
      }
      // Deliberately stall account/rateLimits/read to trigger timeout
    })
    let quotaTimeoutErr: unknown
    try {
      await CodexRuntimeClient.probeAccountQuota({
        cwd: '/tmp',
        transportFactory: () => quotaTimeoutTransport,
        requestTimeoutMs: 40,
      })
    } catch (err) {
      quotaTimeoutErr = err
    }
    expect(quotaTimeoutErr).toBeInstanceOf(CodexQuotaProbeError)
    const typedErr = quotaTimeoutErr as CodexQuotaProbeError
    expect(typedErr.stage).toBe('quota')
    expect(typedErr.mode).toBe('chatgpt')
    expect(typedErr.method).toBe('account/rateLimits/read')
    expect(typedErr.accountRead).toMatchObject({
      workspaceRouting: { chatgptAccountId: 'ws_acct_777' },
    })
    expect(quotaTimeoutTransport.closed).toBe(true)
  })

  it('interrupts and rejects stalled Codex turns via idle watchdog while refreshing on stream events, widening on open tools, and pausing on approvals', async () => {
    vi.useFakeTimers()
    try {
      // 1. Stalled turn triggers turn/interrupt and rejects with explicit stalled/timed out error
      const interruptedTurns: Array<Record<string, unknown>> = []
      const stalledTransport = new MockTransport((msg, t) => {
        if (msg.method === 'initialize') {
          t.emit({ jsonrpc: '2.0', id: msg.id, result: {} })
        } else if (msg.method === 'thread/start') {
          t.emit({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_stall' } } })
        } else if (msg.method === 'turn/start') {
          t.emit({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn_stall_1' } } })
        } else if (msg.method === 'turn/interrupt') {
          interruptedTurns.push((msg.params ?? {}) as Record<string, unknown>)
          t.emit({ jsonrpc: '2.0', id: msg.id, result: {} })
        }
      })

      const stalledClient = new CodexRuntimeClient({
        cwd: '/tmp',
        transportFactory: () => stalledTransport,
        turnIdleTimeoutMs: 5_000,
      })
      await stalledClient.startOrResume()
      const stalledPromise = stalledClient.runTurn({ text: 'hang forever' })
      const stalledCatch = stalledPromise.catch((err) => err as Error)
      await vi.advanceTimersByTimeAsync(5_050)
      const stallErr = await stalledCatch
      expect(stallErr).toBeInstanceOf(Error)
      expect(stallErr.message).toMatch(/stalled\/timed out/i)
      expect(interruptedTurns).toEqual([{ threadId: 'thr_stall', turnId: 'turn_stall_1' }])
      await stalledClient.close()

      // 2. Stream notifications refresh timer, active tool widens timeout, approval pauses timer
      let liveTransport!: MockTransport
      const activeTransport = new MockTransport((msg, t) => {
        liveTransport = t
        if (msg.method === 'initialize') {
          t.emit({ jsonrpc: '2.0', id: msg.id, result: {} })
        } else if (msg.method === 'thread/start') {
          t.emit({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_active' } } })
        } else if (msg.method === 'turn/start') {
          t.emit({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn_active_1' } } })
        }
      })
      const activeClient = new CodexRuntimeClient({
        cwd: '/tmp',
        transportFactory: () => activeTransport,
        turnIdleTimeoutMs: 2_000,
        activeToolIdleTimeoutMs: 10_000,
      })
      await activeClient.startOrResume()

      let resolveApproval!: (decision: 'allow-once') => void
      const approvalPromise = new Promise<'allow-once'>((resolve) => {
        resolveApproval = resolve
      })

      const activePromise = activeClient.runTurn(
        { text: 'stream steadily' },
        {
          onApproval: async () => await approvalPromise,
        },
      )

      // Advance 1.5s (<2s) and emit delta -> refreshes idle timer
      await vi.advanceTimersByTimeAsync(1_500)
      liveTransport.emit({
        jsonrpc: '2.0',
        method: 'item/agentMessage/delta',
        params: { threadId: 'thr_active', delta: 'part-1 ' },
      })
      await vi.advanceTimersByTimeAsync(1_500)
      liveTransport.emit({
        jsonrpc: '2.0',
        method: 'item/started',
        params: {
          threadId: 'thr_active',
          item: { type: 'commandExecution', id: 'cmd_long_1', command: 'echo hi' },
        },
      })

      // Tool open -> timeout widened to 10s; advancing 5s (>2s base) must NOT stall
      await vi.advanceTimersByTimeAsync(5_000)

      // Interactive approval request pauses idle timer even beyond 10s
      liveTransport.emit({
        jsonrpc: '2.0',
        id: 700,
        method: 'item/commandExecution/requestApproval',
        params: { threadId: 'thr_active', itemId: 'cmd_long_1', command: 'echo hi' },
      })
      await vi.advanceTimersByTimeAsync(15_000)
      resolveApproval('allow-once')
      await vi.advanceTimersByTimeAsync(10)

      // Close tool and complete turn normally
      liveTransport.emit({
        jsonrpc: '2.0',
        method: 'item/completed',
        params: {
          threadId: 'thr_active',
          item: { type: 'commandExecution', id: 'cmd_long_1', command: 'echo hi', exitCode: 0 },
        },
      })
      liveTransport.emit({
        jsonrpc: '2.0',
        method: 'item/agentMessage/delta',
        params: { threadId: 'thr_active', delta: 'done' },
      })
      liveTransport.emit({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { threadId: 'thr_active', turn: { id: 'turn_active_1', status: 'completed' } },
      })

      const result = await activePromise
      expect(result.status).toBe('completed')
      expect(result.text).toBe('done')
      await activeClient.close()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('Codex thread effort inheritance', () => {
  const model = 'gpt-6.1-sol'
  const target = 'gpt-6-luna'
  const mode = {
    mode: 'plan',
    settings: { model, reasoning_effort: 'low', developer_instructions: 'Keep this plan intact.' },
  }
  const snapshot = { thread: { id: 'existing' }, model, reasoningEffort: 'low', collaborationMode: mode }

  function setup(resume: unknown = snapshot) {
    const transport = new MockTransport((msg, t) => {
      const reply = (result: unknown) => t.emit({ jsonrpc: '2.0', id: msg.id, result })
      if (msg.method === 'initialize') reply({})
      if (msg.method === 'thread/start') reply({ thread: { id: 'existing' } })
      if (msg.method === 'thread/resume' && resume !== 'pending') reply(resume)
      if (msg.method === 'turn/start') {
        reply({ turn: { id: 'turn' } })
        queueMicrotask(() => t.emit({
          jsonrpc: '2.0', method: 'turn/completed',
          params: { threadId: 'existing', turn: { id: 'turn', status: 'completed' } },
        }))
      }
    })
    const client = new CodexRuntimeClient({ cwd: '/tmp', transportFactory: () => transport })
    const calls = (method: string) => transport.sent.filter((m) => m.method === method).map((m) => m.params)
    return { client, transport, calls }
  }

  it.each(['hot', 'cold'])('clears a sticky effort on a %s switch without replacing the thread or the plan', async (kind) => {
    const { client, calls } = setup()
    if (kind === 'hot') {
      await client.startOrResume({ model, reasoningEffort: 'low' })
    } else {
      await client.startOrResume({ threadId: 'existing', model: target })
    }
    await client.runTurn({
      text: 'continue',
      ...(kind === 'hot' ? { model: target } : {}),
      reasoningEffortDisabled: true,
    })
    const [first] = calls('turn/start')
    expect(first).toMatchObject({
      threadId: 'existing',
      model: target,
      collaborationMode: {
        ...mode, settings: { ...mode.settings, model: target, reasoning_effort: null },
      },
    })
    expect(first).not.toHaveProperty('effort')
    expect(mode.settings.reasoning_effort).toBe('low')
    expect(client.threadId).toBe('existing')
    await client.runTurn({ text: 'again', reasoningEffortDisabled: true })
    expect(calls('turn/start')[1]).not.toHaveProperty('collaborationMode')
    expect(calls('thread/start')).toHaveLength(kind === 'hot' ? 1 : 0)
    expect(calls('thread/resume')).toHaveLength(1)
    if (kind === 'hot') expect(calls('thread/resume')[0]).toEqual({ threadId: 'existing', excludeTurns: true })
    await client.close()
  })

  it('preserves live settings on same-model refresh, ignoring foreign updates and missing capabilities', async () => {
    const { client, transport, calls } = setup()
    await client.startOrResume({ model })
    await client.runTurn({ text: 'no previous effort', reasoningEffortDisabled: true })
    await client.runTurn({ text: 'select', model, reasoningEffort: 'low' })
    await client.runTurn({ text: 'no capability data', model })
    const update = (threadId: string, collaborationMode: unknown) => transport.emit({
      jsonrpc: '2.0', method: 'thread/settings/updated',
      params: { threadId, threadSettings: { collaborationMode } },
    })
    update('existing', mode)
    update('other', { ...mode, settings: { ...mode.settings, developer_instructions: 'foreign' } })
    await client.runTurn({ text: 'disabled', reasoningEffortDisabled: true })
    const turns = calls('turn/start')
    for (const turn of turns.slice(0, 3)) expect(turn).not.toHaveProperty('collaborationMode')
    expect(turns[1]).toMatchObject({ effort: 'low' })
    expect(turns[3]).toMatchObject({
      collaborationMode: { ...mode, settings: { ...mode.settings, reasoning_effort: null } },
    })
    expect(calls('thread/resume')).toHaveLength(0)
    await client.close()
  })

  it.each([
    { thread: { id: 'existing' }, reasoningEffort: 'low' },
    { ...snapshot, collaborationMode: { mode: 'plan', settings: { model, reasoning_effort: 'low' } } },
    { ...snapshot, thread: { id: 'other' } },
  ])('refuses to guess a missing or unrelated collaboration mode', async (resume) => {
    const { client, calls } = setup(resume)
    await client.startOrResume({ model, reasoningEffort: 'low' })
    await expect(client.runTurn({ text: 'continue', model: target, reasoningEffortDisabled: true }))
      .rejects.toThrow(/collaboration mode/)
    expect(calls('turn/start')).toHaveLength(0)
    expect(client.threadId).toBe('existing')
    await client.close()
  })

  it('cancels a pending settings read and never starts a late turn', async () => {
    const { client, calls, transport } = setup('pending')
    await client.startOrResume({ model, reasoningEffort: 'low' })
    const abort = new AbortController()
    const turn = client.runTurn({ text: 'stop', reasoningEffortDisabled: true }, {}, abort.signal)
    const read = transport.sent.find((m) => m.method === 'thread/resume')
    expect(read).toBeDefined()
    abort.abort()
    await expect(turn).resolves.toMatchObject({ status: 'interrupted' })
    transport.emit({ jsonrpc: '2.0', id: read!.id, result: snapshot })
    expect(calls('turn/start')).toHaveLength(0)
    await client.close()
  })
})
