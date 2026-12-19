import { describe, expect, it, vi } from 'vitest'
import {
  ACP_REQUEST_CANCELLED,
  AcpRuntimeClient,
  JSON_RPC_INVALID_PARAMS,
  JSON_RPC_METHOD_NOT_FOUND,
  normalizeAcpElicitationRequest,
  type AcpElicitationOutcome,
  type AcpElicitationRequest,
  type AcpJsonRpcMessage,
  type AcpJsonRpcTransport,
} from '../src/index.js'

class MockAcpTransport implements AcpJsonRpcTransport {
  readonly sent: AcpJsonRpcMessage[] = []
  private readonly msgListeners = new Set<(m: AcpJsonRpcMessage) => void>()
  private readonly closeListeners = new Set<(e?: Error) => void>()
  closed = false

  constructor(private readonly onSend?: (msg: AcpJsonRpcMessage, transport: MockAcpTransport) => void) {}

  send(message: AcpJsonRpcMessage): void {
    this.sent.push(message)
    this.onSend?.(message, this)
  }

  emit(message: AcpJsonRpcMessage): void {
    for (const l of this.msgListeners) l(message)
  }

  emitClose(error?: Error): void {
    this.closed = true
    for (const l of this.closeListeners) l(error)
  }

  onMessage(listener: (message: AcpJsonRpcMessage) => void): () => void {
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

const SAMPLE_FORM_SCHEMA = {
  type: 'object',
  properties: {
    q1: {
      type: 'string',
      title: '发布策略',
      description: '请选择发布策略',
      oneOf: [
        { const: 'canary', title: '灰度发布' },
        { const: 'full', title: '全量发布' },
      ],
    },
  },
  required: ['q1'],
}

describe('ACP form elicitation protocol support', () => {
  it('advertises clientCapabilities.elicitation.form by default and allows disabling it', async () => {
    const defaultInitParams: unknown[] = []
    const defaultClient = new AcpRuntimeClient({
      cwd: '/Users/demo/workspace',
      command: 'mock-acp',
      args: [],
      transportFactory: () =>
        new MockAcpTransport((msg, t) => {
          if (msg.method === 'initialize') {
            defaultInitParams.push(msg.params)
            t.emit({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
          }
        }),
    })
    await defaultClient.initialize()
    expect(defaultInitParams[0]).toMatchObject({
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        elicitation: { form: {} },
      },
    })
    await defaultClient.close()

    const disabledInitParams: unknown[] = []
    let disabledTransport!: MockAcpTransport
    const disabledClient = new AcpRuntimeClient({
      cwd: '/Users/demo/workspace',
      command: 'mock-acp',
      args: [],
      enableFormElicitation: false,
      transportFactory: () => {
        disabledTransport = new MockAcpTransport((msg, t) => {
          if (msg.method === 'initialize') {
            disabledInitParams.push(msg.params)
            t.emit({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
          }
        })
        return disabledTransport
      },
    })
    await disabledClient.initialize()
    expect(
      (disabledInitParams[0] as { clientCapabilities: Record<string, unknown> }).clientCapabilities
        .elicitation,
    ).toBeUndefined()
    disabledTransport.emit({
      jsonrpc: '2.0',
      id: 'elicit-disabled',
      method: 'elicitation/create',
      params: { mode: 'form', message: 'q', requestedSchema: SAMPLE_FORM_SCHEMA },
    })
    await Promise.resolve()
    expect(disabledTransport.sent.find((m) => m.id === 'elicit-disabled')).toEqual({
      jsonrpc: '2.0',
      id: 'elicit-disabled',
      error: {
        code: JSON_RPC_METHOD_NOT_FOUND,
        message: 'Method not found: elicitation/create',
      },
    })
    await disabledClient.close()
  })

  it('routes elicitation/create (form) to the session handler, pauses idle timer, and returns accept content', async () => {
    vi.useFakeTimers()
    try {
      let transport!: MockAcpTransport
      let promptRpcId: number | string | undefined
      const client = new AcpRuntimeClient({
        cwd: '/Users/demo/workspace',
        command: 'mock-acp',
        args: [],
        promptIdleTimeoutMs: 50,
        transportFactory: () => {
          transport = new MockAcpTransport((msg, t) => {
            if (msg.method === 'initialize') {
              t.emit({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
            } else if (msg.method === 'session/new') {
              t.emit({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-1' } })
            } else if (msg.method === 'session/prompt') {
              promptRpcId = msg.id
            }
          })
          return transport
        },
      })

      await client.startOrResume()

      let receivedReq: AcpElicitationRequest | undefined
      let resolveElicit!: (outcome: AcpElicitationOutcome) => void
      const turnPromise = client.runTurn([{ type: 'text', text: 'deploy' }], {
        onElicitation: (req) => {
          receivedReq = req
          return new Promise<AcpElicitationOutcome>((resolve) => {
            resolveElicit = resolve
          })
        },
      })

      await vi.advanceTimersByTimeAsync(10)
      expect(promptRpcId).toBeDefined()

      // Agent sends elicitation/create with nested scope.sessionId
      transport.emit({
        jsonrpc: '2.0',
        id: 'elicit-1',
        method: 'elicitation/create',
        params: {
          mode: 'form',
          scope: { sessionId: 'sess-1', toolCallId: 'tc-1' },
          message: '请确认发布参数',
          requestedSchema: SAMPLE_FORM_SCHEMA,
        },
      })

      await Promise.resolve()
      expect(client.pendingElicitationCount).toBe(1)
      expect(receivedReq?.sessionId).toBe('sess-1')
      expect(receivedReq?.toolCallId).toBe('tc-1')
      expect(receivedReq?.mode).toBe('form')

      // Idle timer must remain paused well beyond promptIdleTimeoutMs (50ms)
      await vi.advanceTimersByTimeAsync(500)
      expect(client.pendingElicitationCount).toBe(1)
      expect(transport.sent.some((m) => m.method === 'session/cancel')).toBe(false)

      // Human answers -> client responds and resumes idle timer
      resolveElicit({ action: 'accept', content: { q1: 'canary' } })
      await vi.advanceTimersByTimeAsync(5)
      expect(client.pendingElicitationCount).toBe(0)

      const elicitResponse = transport.sent.find((m) => m.id === 'elicit-1')
      expect(elicitResponse).toEqual({
        jsonrpc: '2.0',
        id: 'elicit-1',
        result: { action: 'accept', content: { q1: 'canary' } },
      })

      transport.emit({ jsonrpc: '2.0', id: promptRpcId, result: { stopReason: 'end_turn' } })
      const res = await turnPromise
      expect(res.stopReason).toBe('end_turn')
      await client.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('isolates concurrent sessions strictly and fails closed on missing sessionId during multiplexing', async () => {
    let transport!: MockAcpTransport
    let nextSessionIdx = 0
    const promptIds = new Map<string, number | string>()
    const client = new AcpRuntimeClient({
      cwd: '/Users/demo/workspace',
      command: 'mock-acp',
      args: [],
      promptIdleTimeoutMs: 0,
      transportFactory: () => {
        transport = new MockAcpTransport((msg, t) => {
          if (msg.method === 'initialize') {
            t.emit({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
          } else if (msg.method === 'session/new') {
            nextSessionIdx += 1
            t.emit({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `sess-${nextSessionIdx}` } })
          } else if (msg.method === 'session/prompt') {
            const sid = (msg.params as { sessionId: string }).sessionId
            promptIds.set(sid, msg.id!)
          }
        })
        return transport
      },
    })

    const h1 = await client.openSession()
    const h2 = await client.openSession()

    const s1Seen: string[] = []
    const s2Seen: string[] = []
    const t1 = h1.runTurn([{ type: 'text', text: 'one' }], {
      onElicitation: async (req) => {
        s1Seen.push(req.message)
        return { action: 'accept', content: { q1: 'from-s1' } }
      },
    })
    const t2 = h2.runTurn([{ type: 'text', text: 'two' }], {
      onElicitation: async (req) => {
        s2Seen.push(req.message)
        return { action: 'accept', content: { q1: 'from-s2' } }
      },
    })
    await Promise.resolve()

    // Targeted to sess-2
    transport.emit({
      jsonrpc: '2.0',
      id: 101,
      method: 'elicitation/create',
      params: {
        mode: 'form',
        sessionId: 'sess-2',
        message: 'only for s2',
        requestedSchema: SAMPLE_FORM_SCHEMA,
      },
    })
    // Unlabelled request while 2 sessions are open -> MUST fail closed with cancel
    transport.emit({
      jsonrpc: '2.0',
      id: 102,
      method: 'elicitation/create',
      params: {
        mode: 'form',
        message: 'ambiguous session',
        requestedSchema: SAMPLE_FORM_SCHEMA,
      },
    })

    await new Promise((r) => setTimeout(r, 15))
    expect(s1Seen).toEqual([])
    expect(s2Seen).toEqual(['only for s2'])
    expect(transport.sent.find((m) => m.id === 101)).toEqual({
      jsonrpc: '2.0',
      id: 101,
      result: { action: 'accept', content: { q1: 'from-s2' } },
    })
    expect(transport.sent.find((m) => m.id === 102)).toEqual({
      jsonrpc: '2.0',
      id: 102,
      result: { action: 'cancel' },
    })

    transport.emit({ jsonrpc: '2.0', id: promptIds.get('sess-1'), result: { stopReason: 'end_turn' } })
    transport.emit({ jsonrpc: '2.0', id: promptIds.get('sess-2'), result: { stopReason: 'end_turn' } })
    await Promise.all([t1, t2])
    await client.close()
  })

  it('aborts pending elicitation on $/cancel_request (-32800) and on external turn abort with zero leaks', async () => {
    let transport!: MockAcpTransport
    let promptRpcId: number | string | undefined
    const client = new AcpRuntimeClient({
      cwd: '/Users/demo/workspace',
      command: 'mock-acp',
      args: [],
      promptIdleTimeoutMs: 0,
      cancelGraceTimeoutMs: 25,
      transportFactory: () => {
        transport = new MockAcpTransport((msg, t) => {
          if (msg.method === 'initialize') {
            t.emit({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
          } else if (msg.method === 'session/new') {
            t.emit({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-cancel' } })
          } else if (msg.method === 'session/prompt') {
            promptRpcId = msg.id
          }
        })
        return transport
      },
    })

    await client.startOrResume()

    const abortedSignals: boolean[] = []
    const ac = new AbortController()
    const turnPromise = client.runTurn(
      [{ type: 'text', text: 'cancel test' }],
      {
        onElicitation: (_req, signal) =>
          new Promise<AcpElicitationOutcome>((resolve) => {
            signal.addEventListener(
              'abort',
              () => {
                abortedSignals.push(true)
                resolve({ action: 'cancel' })
              },
              { once: true },
            )
          }),
      },
      ac.signal,
    )
    await new Promise((r) => setTimeout(r, 10))

    // 1) $/cancel_request cancels pending elicitation and responds with -32800
    transport.emit({
      jsonrpc: '2.0',
      id: 'elicit-cancel-1',
      method: 'elicitation/create',
      params: {
        mode: 'form',
        sessionId: 'sess-cancel',
        message: 'q1',
        requestedSchema: SAMPLE_FORM_SCHEMA,
      },
    })
    await Promise.resolve()
    expect(client.pendingElicitationCount).toBe(1)

    transport.emit({
      jsonrpc: '2.0',
      method: '$/cancel_request',
      params: { requestId: 'elicit-cancel-1' },
    })
    await Promise.resolve()
    expect(client.pendingElicitationCount).toBe(0)
    expect(abortedSignals).toHaveLength(1)
    expect(transport.sent.find((m) => m.id === 'elicit-cancel-1')).toEqual({
      jsonrpc: '2.0',
      id: 'elicit-cancel-1',
      error: { code: ACP_REQUEST_CANCELLED, message: 'Request cancelled' },
    })

    // 2) Turn external abort cancels another in-flight elicitation
    transport.emit({
      jsonrpc: '2.0',
      id: 'elicit-cancel-2',
      method: 'elicitation/create',
      params: {
        mode: 'form',
        sessionId: 'sess-cancel',
        message: 'q2',
        requestedSchema: SAMPLE_FORM_SCHEMA,
      },
    })
    await Promise.resolve()
    expect(client.pendingElicitationCount).toBe(1)

    ac.abort()
    transport.emit({
      jsonrpc: '2.0',
      id: promptRpcId,
      error: { code: ACP_REQUEST_CANCELLED, message: 'Cancelled' },
    })
    const res = await turnPromise
    expect(res.stopReason).toBe('cancelled')
    expect(abortedSignals).toHaveLength(2)
    expect(client.pendingElicitationCount).toBe(0)
    await client.close()
  })

  it('returns -32602 for unsupported url mode or missing schema, and cancels when handler missing/throws', async () => {
    let transport!: MockAcpTransport
    let promptRpcId: number | string | undefined
    const client = new AcpRuntimeClient({
      cwd: '/Users/demo/workspace',
      command: 'mock-acp',
      args: [],
      promptIdleTimeoutMs: 0,
      transportFactory: () => {
        transport = new MockAcpTransport((msg, t) => {
          if (msg.method === 'initialize') {
            t.emit({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
          } else if (msg.method === 'session/new') {
            t.emit({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-err' } })
          } else if (msg.method === 'session/prompt') {
            promptRpcId = msg.id
          }
        })
        return transport
      },
    })

    await client.startOrResume()

    // Turn without onElicitation handler
    const t1 = client.runTurn([{ type: 'text', text: 'no handler' }])
    await Promise.resolve()

    transport.emit({
      jsonrpc: '2.0',
      id: 'url-1',
      method: 'elicitation/create',
      params: { mode: 'url', sessionId: 'sess-err', message: 'open oauth', url: 'https://example.com' },
    })
    transport.emit({
      jsonrpc: '2.0',
      id: 'empty-schema',
      method: 'elicitation/create',
      params: { mode: 'form', sessionId: 'sess-err', message: 'bad', requestedSchema: { type: 'object', properties: {} } },
    })
    transport.emit({
      jsonrpc: '2.0',
      id: 'no-handler',
      method: 'elicitation/create',
      params: { mode: 'form', sessionId: 'sess-err', message: 'q', requestedSchema: SAMPLE_FORM_SCHEMA },
    })
    await Promise.resolve()

    expect(transport.sent.find((m) => m.id === 'url-1')).toMatchObject({
      error: { code: JSON_RPC_INVALID_PARAMS },
    })
    expect(transport.sent.find((m) => m.id === 'empty-schema')).toMatchObject({
      error: { code: JSON_RPC_INVALID_PARAMS },
    })
    expect(transport.sent.find((m) => m.id === 'no-handler')).toEqual({
      jsonrpc: '2.0',
      id: 'no-handler',
      result: { action: 'cancel' },
    })

    transport.emit({ jsonrpc: '2.0', id: promptRpcId, result: { stopReason: 'end_turn' } })
    await t1

    // Turn whose handler throws -> fail-closed cancel
    const t2 = client.runTurn([{ type: 'text', text: 'throwing handler' }], {
      onElicitation: async () => {
        throw new Error('boom')
      },
    })
    await Promise.resolve()
    transport.emit({
      jsonrpc: '2.0',
      id: 'throw-1',
      method: 'elicitation/create',
      params: { mode: 'form', sessionId: 'sess-err', message: 'q', requestedSchema: SAMPLE_FORM_SCHEMA },
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(transport.sent.find((m) => m.id === 'throw-1')).toEqual({
      jsonrpc: '2.0',
      id: 'throw-1',
      result: { action: 'cancel' },
    })
    expect(client.pendingElicitationCount).toBe(0)

    transport.emit({ jsonrpc: '2.0', id: promptRpcId, result: { stopReason: 'end_turn' } })
    await t2
    await client.close()
  })

  it('normalizes elicitation schema defaults, union types, and enum/anyOf options cleanly', () => {
    const req = normalizeAcpElicitationRequest({
      sessionId: 's-norm',
      message: 'Fill form',
      requestedSchema: {
        type: 'object',
        properties: {
          choice: { type: ['string', 'null'], enum: ['a', 'b'], enumNames: ['Alpha', 'Beta'] },
          tags: { type: 'array', items: { type: 'string', anyOf: [{ const: 't1', title: 'Tag 1' }] } },
        },
        required: ['choice', 'choice'],
      },
    })
    expect(req.mode).toBe('form')
    expect(req.requestedSchema?.required).toEqual(['choice'])
    expect(req.requestedSchema?.properties.choice?.type).toBe('string')
    expect(req.requestedSchema?.properties.choice?.enumNames).toEqual(['Alpha', 'Beta'])
    expect(req.requestedSchema?.properties.tags?.items?.anyOf).toEqual([
      { const: 't1', title: 'Tag 1' },
    ])
  })
})
