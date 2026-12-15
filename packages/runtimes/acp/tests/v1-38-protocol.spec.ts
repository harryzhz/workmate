import { describe, expect, it, vi } from 'vitest'
import {
  ACP_QUOTA_EXCEEDED,
  ACP_REQUEST_CANCELLED,
  ACP_RESOURCE_NOT_FOUND,
  ACP_UNSUPPORTED_PROTOCOL_VERSION,
  AcpRpcError,
  AcpRuntimeClient,
  JSON_RPC_METHOD_NOT_FOUND,
  isQuotaExceeded,
  isRequestCancelled,
  isUnsupportedProtocolVersion,
  normalizeAcpPermissionRequest,
  parseAcpAuthStatus,
  parseAcpCatalog,
  parseAcpInitializeResult,
  parseAcpQuotaSnapshot,
  type AcpJsonRpcMessage,
  type AcpJsonRpcTransport,
  type AcpQuotaSnapshot,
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

describe('ACP v1.38.0 errors and forward-compatible parsers', () => {
  it('recognizes -32800, -32003, and -32022 error guards', () => {
    const cancelled = new AcpRpcError('session/prompt', {
      code: ACP_REQUEST_CANCELLED,
      message: 'Request cancelled',
    })
    const quota = new AcpRpcError('session/prompt', {
      code: ACP_QUOTA_EXCEEDED,
      message: 'Quota exceeded',
      data: { poolId: 'primary', meterId: '5h', resetsAt: '2026-12-15T18:00:00Z' },
    })
    const unsupported = new AcpRpcError('initialize', {
      code: ACP_UNSUPPORTED_PROTOCOL_VERSION,
      message: 'Unsupported protocol version',
    })

    expect(isRequestCancelled(cancelled)).toBe(true)
    expect(isRequestCancelled(quota)).toBe(false)
    expect(isQuotaExceeded(quota)).toBe(true)
    expect(isQuotaExceeded(cancelled)).toBe(false)
    expect(isUnsupportedProtocolVersion(unsupported)).toBe(true)
    expect(isUnsupportedProtocolVersion(new Error('plain'))).toBe(false)
  })

  it('parses v1.38.0 agentCapabilities and v1/v2 transition fields', () => {
    const init = parseAcpInitializeResult({
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: {
          resume: {},
          close: {},
          options: {},
          title: {},
          systemPrompt: { mode: { override: {} } },
        },
        auth: { status: {} },
        quota: {},
      },
      authMethods: [
        { methodId: 'oauth-v2', name: 'OAuth V2' },
        { id: 'api-key', name: 'API Key' },
      ],
    })

    expect(init.agentCapabilities).toEqual({
      loadSession: true,
      resume: 'supported',
      promptImage: false,
      closeSession: true,
      sessionOptions: true,
      systemPrompt: 'override',
      setTitle: true,
      authStatus: true,
      quota: true,
    })
    expect(init.authMethods).toEqual([
      { id: 'oauth-v2', name: 'OAuth V2' },
      { id: 'api-key', name: 'API Key' },
    ])

    const appendOnly = parseAcpInitializeResult({
      protocolVersion: 1,
      agentCapabilities: { sessionCapabilities: { systemPrompt: {} } },
    })
    expect(appendOnly.agentCapabilities.systemPrompt).toBe('append')

    const perm = normalizeAcpPermissionRequest({
      sessionId: 'sess_1',
      title: 'Run shell command',
      subject: {
        type: 'tool_call',
        toolCall: { toolCallId: 'tc_9', name: 'Bash', title: 'Fallback title' },
      },
      options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
    })
    expect(perm.callId).toBe('tc_9')
    expect(perm.toolName).toBe('bash')
    expect(perm.reason).toBe('Run shell command')

    const catalog = parseAcpCatalog({
      modes: {
        currentModeId: 'default',
        availableModes: [
          { id: 'default', name: 'Default' },
          { id: 'plan', name: 'Plan' },
        ],
      },
      configOptions: [
        {
          configId: 'mode_cfg',
          category: 'mode',
          type: 'select',
          currentValue: 'default',
          options: [
            { value: 'default', name: 'Default' },
            { value: 'plan', name: 'Plan' },
            { value: 'acceptEdits', name: 'Accept Edits' },
          ],
        },
      ],
    })
    expect(catalog.modeConfigOptionId).toBe('mode_cfg')
    expect(catalog.currentModeId).toBe('default')
    expect(catalog.modes.map((m) => m.id)).toEqual(['default', 'plan', 'acceptEdits'])

    expect(parseAcpAuthStatus({ state: 'authenticated', methodId: 'oauth-personal' })).toMatchObject({
      state: 'authenticated',
      methodId: 'oauth-personal',
    })
    expect(
      parseAcpQuotaSnapshot({
        pools: [
          {
            poolId: 'sub',
            name: 'Subscription',
            url: 'https://example.invalid/billing',
            meters: [
              {
                meterId: '5h',
                name: '5-hour window',
                used: 42,
                limit: 100,
                remaining: 58,
                resetsAt: '2026-12-15T18:00:00Z',
              },
            ],
          },
        ],
      }),
    ).toMatchObject({
      pools: [
        {
          id: 'sub',
          name: 'Subscription',
          url: 'https://example.invalid/billing',
          meters: [
            {
              id: '5h',
              name: '5-hour window',
              used: 42,
              limit: 100,
              remaining: 58,
              resetsAt: '2026-12-15T18:00:00Z',
            },
          ],
        },
      ],
    })
  })
})

describe('ACP v1.38.0 RPC error handling and $/cancel_request loop', () => {
  it('returns -32601 Method not found for unknown server requests instead of {}', async () => {
    const transport = new MockAcpTransport((msg, t) => {
      if (msg.method === 'initialize') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
      } else if (msg.method === 'session/new') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess_unknown_rpc' } })
      }
    })
    const client = new AcpRuntimeClient({
      cwd: '/repo',
      command: 'agent',
      args: [],
      transportFactory: () => transport,
    })
    await client.startOrResume()

    transport.emit({
      jsonrpc: '2.0',
      id: 301,
      method: 'fs/read_text_file',
      params: { path: '/repo/README.md' },
    })
    transport.emit({
      jsonrpc: '2.0',
      id: 'srv-302',
      method: 'elicitation/create',
      params: {},
    })
    await Promise.resolve()

    const responses = transport.sent.filter((m) => m.id === 301 || m.id === 'srv-302')
    expect(responses).toEqual([
      {
        jsonrpc: '2.0',
        id: 301,
        error: {
          code: JSON_RPC_METHOD_NOT_FOUND,
          message: 'Method not found: fs/read_text_file',
        },
      },
      {
        jsonrpc: '2.0',
        id: 'srv-302',
        error: {
          code: JSON_RPC_METHOD_NOT_FOUND,
          message: 'Method not found: elicitation/create',
        },
      },
    ])
    await client.close()
  })

  it('cancels a pending permission on $/cancel_request with -32800 once, resumes idle timer, and leaks zero entries', async () => {
    vi.useFakeTimers()
    try {
      let promptId: number | string | undefined
      const transport = new MockAcpTransport((msg, t) => {
        if (msg.method === 'initialize') {
          t.emit({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
        } else if (msg.method === 'session/new') {
          t.emit({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess_perm_cancel' } })
        } else if (msg.method === 'session/prompt') {
          promptId = msg.id
        }
      })
      const client = new AcpRuntimeClient({
        cwd: '/repo',
        command: 'agent',
        args: [],
        promptIdleTimeoutMs: 100,
        transportFactory: () => transport,
      })
      await client.startOrResume()

      let permissionSignalAborted = false
      let resolveStalePermission!: (val: { outcome: 'selected'; optionId: string }) => void
      const turnPromise = client.runTurn([{ type: 'text', text: 'need approval' }], {
        onPermission: (_req, sig) =>
          new Promise((resolve) => {
            sig.addEventListener('abort', () => {
              permissionSignalAborted = true
            })
            resolveStalePermission = resolve
          }),
      })

      transport.emit({
        jsonrpc: '2.0',
        id: 88,
        method: 'session/request_permission',
        params: {
          sessionId: 'sess_perm_cancel',
          toolCall: { toolCallId: 'tc_88', name: 'Bash', title: 'Run rm' },
          options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
        },
      })
      await Promise.resolve()
      expect(client.pendingPermissionCount).toBe(1)

      // Idle timer is paused while permission is pending.
      await vi.advanceTimersByTimeAsync(250)
      expect(transport.sent.some((m) => m.method === 'session/cancel')).toBe(false)

      // Agent cancels permission request via $/cancel_request.
      transport.emit({
        jsonrpc: '2.0',
        method: '$/cancel_request',
        params: { id: 88 },
      })

      expect(permissionSignalAborted).toBe(true)
      expect(client.pendingPermissionCount).toBe(0)
      const permResponses = transport.sent.filter((m) => m.id === 88)
      expect(permResponses).toEqual([
        {
          jsonrpc: '2.0',
          id: 88,
          error: { code: ACP_REQUEST_CANCELLED, message: 'Request cancelled' },
        },
      ])

      // Late resolution of the cancelled handler MUST NOT send a second response.
      resolveStalePermission({ outcome: 'selected', optionId: 'allow_once' })
      await Promise.resolve()
      await Promise.resolve()
      expect(transport.sent.filter((m) => m.id === 88)).toHaveLength(1)

      // Idle timer resumed immediately after $/cancel_request -> completes normally if prompt settles in time.
      transport.emit({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } })
      const res = await turnPromise
      expect(res.stopReason).toBe('end_turn')
      expect(client.pendingPermissionCount).toBe(0)

      // Also verify idle timeout actually fires if server goes silent after $/cancel_request.
      const turn2 = client.runTurn([{ type: 'text', text: 'stall after cancel' }], {
        onPermission: () => new Promise(() => {}),
      })
      transport.emit({
        jsonrpc: '2.0',
        id: 89,
        method: 'session/request_permission',
        params: {
          sessionId: 'sess_perm_cancel',
          toolCall: { toolCallId: 'tc_89', name: 'Bash' },
          options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
        },
      })
      await Promise.resolve()
      transport.emit({ jsonrpc: '2.0', method: '$/cancel_request', params: { id: 89 } })
      expect(client.pendingPermissionCount).toBe(0)

      const expectIdleTimeout = expect(turn2).rejects.toThrow(/idle timed out after 100ms/)
      await vi.advanceTimersByTimeAsync(110)
      await expectIdleTimeout
      await client.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('cleans up pendingPermissionsById on client.close and unexpected transport close', async () => {
    const transport = new MockAcpTransport((msg, t) => {
      if (msg.method === 'initialize') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
      } else if (msg.method === 'session/new') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess_leak_check' } })
      }
    })
    const client = new AcpRuntimeClient({
      cwd: '/repo',
      command: 'agent',
      args: [],
      transportFactory: () => transport,
    })
    await client.startOrResume()

    let aborted = false
    const turn = client.runTurn([{ type: 'text', text: 'work' }], {
      onPermission: (_req, sig) =>
        new Promise(() => {
          sig.addEventListener('abort', () => {
            aborted = true
          })
        }),
    })
    transport.emit({
      jsonrpc: '2.0',
      id: 91,
      method: 'session/request_permission',
      params: {
        sessionId: 'sess_leak_check',
        toolCall: { toolCallId: 'tc_91', name: 'Bash' },
        options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
      },
    })
    await Promise.resolve()
    expect(client.pendingPermissionCount).toBe(1)

    await client.close()
    await expect(turn).rejects.toThrow(/runtime closed/)
    expect(aborted).toBe(true)
    expect(client.pendingPermissionCount).toBe(0)

    // Also verify unexpected transport exit aborts & cleans up pendingPermissionsById.
    const crashTransport = new MockAcpTransport((msg, t) => {
      if (msg.method === 'initialize') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
      } else if (msg.method === 'session/new') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess_crash_perm' } })
      }
    })
    const crashClient = new AcpRuntimeClient({
      cwd: '/repo',
      command: 'agent',
      args: [],
      transportFactory: () => crashTransport,
    })
    await crashClient.startOrResume()

    let crashAborted = false
    const crashTurn = crashClient.runTurn([{ type: 'text', text: 'work' }], {
      onPermission: (_req, sig) =>
        new Promise(() => {
          sig.addEventListener('abort', () => {
            crashAborted = true
          })
        }),
    })
    crashTransport.emit({
      jsonrpc: '2.0',
      id: 92,
      method: 'session/request_permission',
      params: {
        sessionId: 'sess_crash_perm',
        toolCall: { toolCallId: 'tc_92', name: 'Bash' },
        options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
      },
    })
    await Promise.resolve()
    expect(crashClient.pendingPermissionCount).toBe(1)

    crashTransport.emitClose(new Error('unexpected EOF'))
    await expect(crashTurn).rejects.toThrow(/unexpected EOF/)
    expect(crashAborted).toBe(true)
    expect(crashClient.pendingPermissionCount).toBe(0)
  })

  it('converges session/prompt -32800 error into a clean cancelled AcpTurnResult', async () => {
    const transport = new MockAcpTransport((msg, t) => {
      if (msg.method === 'initialize') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
      } else if (msg.method === 'session/new') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess_cancelled_err' } })
      } else if (msg.method === 'session/prompt') {
        queueMicrotask(() => {
          t.emit({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess_cancelled_err',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'partial answer' },
              },
            },
          })
          t.emit({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess_cancelled_err',
              update: { sessionUpdate: 'usage_update', used: 1200, size: 100_000 },
            },
          })
          t.emit({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: ACP_REQUEST_CANCELLED, message: 'Request cancelled' },
          })
        })
      }
    })
    const client = new AcpRuntimeClient({
      cwd: '/repo',
      command: 'agent',
      args: [],
      transportFactory: () => transport,
    })
    await client.startOrResume()

    const result = await client.runTurn([{ type: 'text', text: 'cancel me' }])
    expect(result).toEqual({
      text: 'partial answer',
      stopReason: 'cancelled',
      usage: { inputTokens: 1200, outputTokens: 0, contextUsed: 1200, contextSize: 100_000 },
    })
    expect(client.isConnected).toBe(true)
    await client.close()
  })
})

describe('ACP v1.38.0 protocol handshake, configOptions mode, probeCatalog, and gated APIs', () => {
  it('validates negotiated protocolVersion === 1 and surfaces readable -32022 errors while closing transport', async () => {
    const wrongVerTransport = new MockAcpTransport((msg, t) => {
      if (msg.method === 'initialize') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 2 } })
      }
    })
    const wrongVerClient = new AcpRuntimeClient({
      cwd: '/repo',
      command: 'agent',
      args: [],
      transportFactory: () => wrongVerTransport,
    })
    await expect(wrongVerClient.initialize()).rejects.toThrow(
      /negotiated unsupported ACP protocolVersion 2 \(expected 1\)/,
    )
    expect(wrongVerTransport.closed).toBe(true)
    expect(wrongVerClient.isConnected).toBe(false)

    const rpcErrTransport = new MockAcpTransport((msg, t) => {
      if (msg.method === 'initialize') {
        t.emit({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: ACP_UNSUPPORTED_PROTOCOL_VERSION, message: 'requires v2' },
        })
      }
    })
    const rpcErrClient = new AcpRuntimeClient({
      cwd: '/repo',
      command: 'agent',
      args: [],
      transportFactory: () => rpcErrTransport,
    })
    let caught: unknown
    try {
      await rpcErrClient.initialize()
    } catch (err) {
      caught = err
    }
    expect(isUnsupportedProtocolVersion(caught)).toBe(true)
    expect((caught as Error).message).toContain('-32022')
    expect(rpcErrTransport.closed).toBe(true)
  })

  it('switches mode via session/set_config_option when modeConfigOptionId exists, syncs config_option_update/current_mode_update, and treats session/close -32002 as idempotent', async () => {
    const logs: string[] = []
    const transport = new MockAcpTransport((msg, t) => {
      if (msg.method === 'initialize') {
        t.emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: { sessionCapabilities: { close: {} } },
          },
        })
      } else if (msg.method === 'session/new') {
        t.emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: 'sess_mode',
            modes: {
              currentModeId: 'default',
              availableModes: [
                { id: 'default', name: 'Default' },
                { id: 'plan', name: 'Plan' },
              ],
            },
            configOptions: [
              {
                id: 'mode',
                category: 'mode',
                type: 'select',
                currentValue: 'default',
                options: [
                  { value: 'default', name: 'Default' },
                  { value: 'plan', name: 'Plan' },
                  { value: 'bypassPermissions', name: 'Bypass' },
                ],
              },
            ],
          },
        })
      } else if (msg.method === 'session/set_config_option') {
        const p = msg.params as { value: string }
        t.emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            configOptions: [
              {
                id: 'mode',
                category: 'mode',
                type: 'select',
                currentValue: p.value,
                options: [
                  { value: 'default', name: 'Default' },
                  { value: 'plan', name: 'Plan' },
                  { value: 'bypassPermissions', name: 'Bypass' },
                ],
              },
            ],
          },
        })
      } else if (msg.method === 'session/close') {
        t.emit({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: ACP_RESOURCE_NOT_FOUND, message: 'already closed' },
        })
      }
    })

    const client = new AcpRuntimeClient({
      cwd: '/repo',
      command: 'agent',
      args: [],
      logger: (m) => logs.push(m),
      transportFactory: () => transport,
    })
    const handle = await client.openSession()
    expect(handle.catalog?.modeConfigOptionId).toBe('mode')

    await handle.setMode('plan')
    expect(transport.sent.some((m) => m.method === 'session/set_mode')).toBe(false)
    expect(transport.sent.find((m) => m.method === 'session/set_config_option')?.params).toEqual({
      sessionId: 'sess_mode',
      configId: 'mode',
      value: 'plan',
    })
    expect(handle.catalog?.currentModeId).toBe('plan')

    // Server pushes config_option_update outside an active turn
    transport.emit({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess_mode',
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: [
            {
              id: 'mode',
              category: 'mode',
              type: 'select',
              currentValue: 'bypassPermissions',
              options: [
                { value: 'default', name: 'Default' },
                { value: 'plan', name: 'Plan' },
                { value: 'bypassPermissions', name: 'Bypass' },
              ],
            },
          ],
        },
      },
    })
    expect(handle.catalog?.currentModeId).toBe('bypassPermissions')
    expect(client.cachedCatalog?.currentModeId).toBe('bypassPermissions')

    // Server pushes current_mode_update
    transport.emit({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess_mode',
        update: { sessionUpdate: 'current_mode_update', currentModeId: 'default' },
      },
    })
    expect(handle.catalog?.currentModeId).toBe('default')

    // session/close returning -32002 is treated as silent idempotent success (no error, no warning log).
    await handle.close()
    await client.cancelBackgroundSession('sess_gone', '/repo')
    expect(logs).toEqual([])
    await client.close()

    // Fallback to legacy session/set_mode when modeConfigOptionId is absent.
    const legacyModeTransport = new MockAcpTransport((msg, t) => {
      if (msg.method === 'initialize') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
      } else if (msg.method === 'session/new') {
        t.emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: 'sess_legacy_mode',
            modes: {
              currentModeId: 'default',
              availableModes: [
                { id: 'default', name: 'Default' },
                { id: 'plan', name: 'Plan' },
              ],
            },
          },
        })
      } else if (msg.method === 'session/set_mode') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: {} })
      }
    })
    const legacyModeClient = new AcpRuntimeClient({
      cwd: '/repo',
      command: 'agent',
      args: [],
      transportFactory: () => legacyModeTransport,
    })
    const legacyHandle = await legacyModeClient.openSession()
    expect(legacyHandle.catalog?.modeConfigOptionId).toBeUndefined()
    await legacyHandle.setMode('plan')
    expect(legacyModeTransport.sent.find((m) => m.method === 'session/set_mode')?.params).toEqual({
      sessionId: 'sess_legacy_mode',
      modeId: 'plan',
    })
    expect(legacyHandle.catalog?.currentModeId).toBe('plan')
    await legacyModeClient.close()
  })

  it('uses session/options fast path in probeCatalog when declared and falls back to session/new on undeclared or -32601', async () => {
    // 1. Fast path with auto-auth fallback on -32000
    let optionsAttempts = 0
    const fastTransport = new MockAcpTransport((msg, t) => {
      if (msg.method === 'initialize') {
        t.emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: { sessionCapabilities: { options: {} } },
            authMethods: [{ id: 'gemini-api-key', name: 'API Key' }],
          },
        })
      } else if (msg.method === 'authenticate') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: {} })
      } else if (msg.method === 'session/options') {
        optionsAttempts += 1
        if (optionsAttempts === 1) {
          t.emit({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Auth required' } })
        } else {
          t.emit({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              configOptions: [
                {
                  id: 'model',
                  category: 'model',
                  type: 'select',
                  currentValue: 'opus',
                  options: [{ value: 'opus', name: 'Opus' }],
                },
              ],
            },
          })
        }
      }
    })
    const fastSnap = await AcpRuntimeClient.probeCatalog({
      cwd: '/repo',
      command: 'claude-agent-acp',
      args: [],
      sessionMeta: { claudeCode: { options: { settings: {} } } },
      transportFactory: () => fastTransport,
    })
    expect(fastSnap.models).toEqual([{ id: 'opus', name: 'Opus' }])
    expect(fastSnap.authMethods).toEqual([{ id: 'gemini-api-key', name: 'API Key' }])
    expect(fastTransport.sent.map((m) => m.method)).toEqual([
      'initialize',
      'session/options',
      'authenticate',
      'session/options',
    ])
    expect(fastTransport.sent[1]?.params).toEqual({
      cwd: '/repo',
      _meta: { claudeCode: { options: { settings: {} } } },
    })

    // 2. Declared session/options returns -32601 -> falls back seamlessly to session/new
    const fallbackTransport = new MockAcpTransport((msg, t) => {
      if (msg.method === 'initialize') {
        t.emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: { sessionCapabilities: { options: {}, close: {} } },
          },
        })
      } else if (msg.method === 'session/options') {
        t.emit({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: JSON_RPC_METHOD_NOT_FOUND, message: 'Method not found' },
        })
      } else if (msg.method === 'session/new') {
        t.emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: 'sess_fallback',
            models: { currentModelId: 'fallback-m', availableModels: [{ modelId: 'fallback-m', name: 'Fallback' }] },
          },
        })
      } else if (msg.method === 'session/close') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: {} })
      }
    })
    const fbSnap = await AcpRuntimeClient.probeCatalog({
      cwd: '/repo',
      command: 'agent',
      args: [],
      transportFactory: () => fallbackTransport,
    })
    expect(fbSnap.models).toEqual([{ id: 'fallback-m', name: 'Fallback' }])
    expect(fallbackTransport.sent.map((m) => m.method)).toEqual([
      'initialize',
      'session/options',
      'session/new',
      'session/close',
    ])

    // 3. Undeclared sessionCapabilities.options -> skips session/options directly to session/new
    const agyTransport = new MockAcpTransport((msg, t) => {
      if (msg.method === 'initialize') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
      } else if (msg.method === 'session/new') {
        t.emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: 'sess_agy',
            models: { availableModels: [{ modelId: 'gemini-4-neon', name: 'Neon' }] },
          },
        })
      }
    })
    const agySnap = await AcpRuntimeClient.probeCatalog({
      cwd: '/repo',
      command: 'agy',
      args: [],
      transportFactory: () => agyTransport,
    })
    expect(agySnap.models).toEqual([{ id: 'gemini-4-neon', name: 'Neon' }])
    expect(agyTransport.sent.map((m) => m.method)).toEqual(['initialize', 'session/new'])
  })

  it('gates systemPrompt, setTitle, getAuthStatus, getQuotaStatus, and quota/status_update on negotiated capabilities', async () => {
    const pushedQuotas: AcpQuotaSnapshot[] = []
    const fullTransport = new MockAcpTransport((msg, t) => {
      if (msg.method === 'initialize') {
        t.emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: {
              sessionCapabilities: {
                title: {},
                systemPrompt: { mode: { override: {} } },
              },
              auth: { status: {} },
              quota: {},
            },
          },
        })
      } else if (msg.method === 'session/new') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess_full' } })
      } else if (msg.method === 'session/set_title') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { title: 'My Session' } })
      } else if (msg.method === 'auth/status') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { state: 'authenticated', methodId: 'oauth' } })
      } else if (msg.method === 'quota/status') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { pools: [] } })
      }
    })

    const fullClient = new AcpRuntimeClient({
      cwd: '/repo',
      command: 'claude-agent-acp',
      args: [],
      onQuotaStatusUpdate: (snap) => pushedQuotas.push(snap),
      transportFactory: () => fullTransport,
    })
    const handle = await fullClient.openSession({
      systemPrompt: { mode: 'override', text: 'Custom instructions' },
    })
    expect(fullTransport.sent.find((m) => m.method === 'session/new')?.params).toEqual({
      cwd: '/repo',
      mcpServers: [],
      systemPrompt: {
        mode: 'override',
        content: [{ type: 'text', text: 'Custom instructions' }],
      },
    })

    await handle.setTitle('  My Session  ')
    expect(fullTransport.sent.find((m) => m.method === 'session/set_title')?.params).toEqual({
      sessionId: 'sess_full',
      title: 'My Session',
    })

    expect(await fullClient.getAuthStatus()).toMatchObject({
      state: 'authenticated',
      methodId: 'oauth',
    })
    expect(await fullClient.getQuotaStatus()).toEqual({ pools: [], raw: { pools: [] } })

    fullTransport.emit({
      jsonrpc: '2.0',
      method: 'quota/status_update',
      params: {
        pools: [
          {
            id: 'default',
            url: 'https://example.invalid/quota',
            meters: [{ id: '5h', used: 80, limit: 100 }],
          },
        ],
      },
    })
    expect(pushedQuotas).toHaveLength(1)
    expect(fullClient.cachedQuotaStatus?.pools[0]?.url).toBe('https://example.invalid/quota')
    await fullClient.close()
    expect(fullClient.cachedQuotaStatus).toBeUndefined()

    // Minimal agent (no systemPrompt / title / auth.status / quota) -> all gated APIs are clean no-ops / undefined
    const bareTransport = new MockAcpTransport((msg, t) => {
      if (msg.method === 'initialize') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
      } else if (msg.method === 'session/new') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess_bare' } })
      }
    })
    const bareClient = new AcpRuntimeClient({
      cwd: '/repo',
      command: 'agy',
      args: [],
      transportFactory: () => bareTransport,
    })
    const bareHandle = await bareClient.openSession({
      systemPrompt: { mode: 'override', text: 'Should not be sent' },
    })
    expect(bareTransport.sent.find((m) => m.method === 'session/new')?.params).toEqual({
      cwd: '/repo',
      mcpServers: [],
    })
    await bareHandle.setTitle('Ignored')
    expect(await bareClient.getAuthStatus()).toBeUndefined()
    expect(await bareClient.getQuotaStatus()).toBeUndefined()
    expect(bareTransport.sent.map((m) => m.method)).toEqual(['initialize', 'session/new'])
    await bareClient.close()

    // Append-only systemPrompt agent -> downgrades requested override to append
    const appendTransport = new MockAcpTransport((msg, t) => {
      if (msg.method === 'initialize') {
        t.emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: { sessionCapabilities: { systemPrompt: {} } },
          },
        })
      } else if (msg.method === 'session/new') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess_append' } })
      }
    })
    const appendClient = new AcpRuntimeClient({
      cwd: '/repo',
      command: 'agent',
      args: [],
      transportFactory: () => appendTransport,
    })
    await appendClient.openSession({
      systemPrompt: { mode: 'override', text: 'Appended text' },
    })
    expect(appendTransport.sent.find((m) => m.method === 'session/new')?.params).toEqual({
      cwd: '/repo',
      mcpServers: [],
      systemPrompt: {
        mode: 'append',
        content: [{ type: 'text', text: 'Appended text' }],
      },
    })
    await appendClient.close()

    // Also verify systemPrompt is forwarded on session/resume -> session/load fallback.
    const restoreTransport = new MockAcpTransport((msg, t) => {
      if (msg.method === 'initialize') {
        t.emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: {
              loadSession: true,
              sessionCapabilities: { resume: {}, systemPrompt: { mode: { override: {} } } },
            },
          },
        })
      } else if (msg.method === 'session/resume') {
        t.emit({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: JSON_RPC_METHOD_NOT_FOUND, message: 'Method not found' },
        })
      } else if (msg.method === 'session/load') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: {} })
      }
    })
    const restoreClient = new AcpRuntimeClient({
      cwd: '/repo',
      command: 'agent',
      args: [],
      transportFactory: () => restoreTransport,
    })
    await restoreClient.openSession({
      sessionId: 'sess_restore',
      systemPrompt: { mode: 'override', text: 'Restored prompt' },
    })
    expect(restoreTransport.sent.find((m) => m.method === 'session/resume')?.params).toEqual({
      sessionId: 'sess_restore',
      cwd: '/repo',
      mcpServers: [],
      systemPrompt: {
        mode: 'override',
        content: [{ type: 'text', text: 'Restored prompt' }],
      },
    })
    expect(restoreTransport.sent.find((m) => m.method === 'session/load')?.params).toEqual({
      sessionId: 'sess_restore',
      cwd: '/repo',
      mcpServers: [],
      systemPrompt: {
        mode: 'override',
        content: [{ type: 'text', text: 'Restored prompt' }],
      },
    })
    await restoreClient.close()
  })
})
