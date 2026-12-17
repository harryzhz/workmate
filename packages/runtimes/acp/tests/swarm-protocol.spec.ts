import { describe, expect, it } from 'vitest'
import {
  AcpRuntimeClient,
  extractAcpPromptUsageFromResult,
  normalizeAcpSessionUpdate,
  parseAcpAvailableCommands,
  parseAcpInitializeResult,
  type AcpActiveToolCall,
  type AcpJsonRpcMessage,
  type AcpJsonRpcTransport,
  type AcpTurnEvent,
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

describe('ACP Swarm protocol extensions & subagent token ledger', () => {
  it('negotiates agy-meta-append systemPrompt and recursively deep-merges sessionMeta without clobbering existing fields', async () => {
    const parsed = parseAcpInitializeResult({
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        _meta: {
          antigravity: {
            systemPrompt: { append: true },
          },
        },
      },
    })
    expect(parsed.agentCapabilities.systemPrompt).toBe('agy-meta-append')
    expect(parsed.agentCapabilities.steering).toBe('concurrent_prompt')

    const seenNewParams: Record<string, unknown>[] = []
    const transport = new MockAcpTransport((msg, t) => {
      if (msg.method === 'initialize') {
        t.emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: {
              loadSession: true,
              _meta: { antigravity: { systemPrompt: { append: true } } },
            },
          },
        })
      } else if (msg.method === 'session/new') {
        seenNewParams.push(msg.params as Record<string, unknown>)
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess_agy_1' } })
      }
    })

    const client = new AcpRuntimeClient({
      cwd: '/workspace/demo',
      command: 'agy',
      args: ['acp'],
      sessionMeta: {
        antigravity: {
          systemPrompt: { append: 'Base profile guidance' },
          keepFlag: true,
        },
        claudeCode: {
          options: {
            settings: {
              env: { CUSTOM_PROXY: 'https://proxy.example.invalid' },
            },
          },
        },
      },
      transportFactory: () => transport,
    })

    await client.startOrResume({
      sessionMeta: {
        claudeCode: {
          options: {
            settings: {
              teammateMode: 'in-process',
              env: { CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1' },
            },
          },
        },
      },
      systemPrompt: { mode: 'append', text: 'Headless Swarm constraint' },
    })

    expect(seenNewParams).toHaveLength(1)
    const sent = seenNewParams[0]!
    // Must omit standard top-level systemPrompt when using agy-meta-append
    expect(sent.systemPrompt).toBeUndefined()
    expect(sent._meta).toEqual({
      antigravity: {
        keepFlag: true,
        systemPrompt: {
          append: 'Base profile guidance\n\nHeadless Swarm constraint',
        },
      },
      claudeCode: {
        options: {
          settings: {
            teammateMode: 'in-process',
            env: {
              CUSTOM_PROXY: 'https://proxy.example.invalid',
              CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1',
            },
          },
        },
      },
    })
    await client.close()
  })

  it('aggregates res._meta.quota.model_usage across real claude-agent-acp array+token_count and legacy record shapes, falling back to res.usage', async () => {
    // 1. Real `@agentclientprotocol/claude-agent-acp` wire payload: Array<{ model, token_count }>
    //    When all entries report `reasoningOutputTokens: 0`, `reasoningTokens` is omitted.
    const aggregatedArray = extractAcpPromptUsageFromResult({
      stopReason: 'end_turn',
      usage: { inputTokens: 100, outputTokens: 20 },
      _meta: {
        quota: {
          model_usage: [
            {
              model: 'claude-opus-4',
              token_count: {
                totalTokens: 3_200,
                inputTokens: 500,
                cachedInputTokens: 2_000,
                cachedWriteTokens: 400,
                outputTokens: 300,
                reasoningOutputTokens: 0,
              },
            },
            {
              model: 'claude-sonnet-4',
              token_count: {
                totalTokens: 1_100,
                inputTokens: 150,
                cachedInputTokens: 800,
                cachedWriteTokens: 50,
                outputTokens: 100,
                reasoningOutputTokens: 0,
              },
            },
          ],
        },
      },
    })
    expect(aggregatedArray).toEqual({
      inputTokens: 650,
      outputTokens: 400,
      cacheReadTokens: 2_800,
      cacheWriteTokens: 450,
      totalTokens: 4_300,
    })

    // 2. Non-zero reasoningOutputTokens is accumulated and reported
    const aggregatedWithReasoning = extractAcpPromptUsageFromResult({
      stopReason: 'end_turn',
      _meta: {
        quota: {
          model_usage: [
            {
              model: 'claude-opus-4',
              token_count: {
                totalTokens: 123,
                inputTokens: 100,
                cachedInputTokens: 10,
                cachedWriteTokens: 5,
                outputTokens: 8,
                reasoningOutputTokens: 42,
              },
            },
          ],
        },
      },
    })
    expect(aggregatedWithReasoning).toEqual({
      inputTokens: 100,
      outputTokens: 8,
      cacheReadTokens: 10,
      cacheWriteTokens: 5,
      reasoningTokens: 42,
      totalTokens: 123,
    })

    // 3. Record-shaped model_usage fallback compatibility
    const aggregatedRecord = extractAcpPromptUsageFromResult({
      stopReason: 'end_turn',
      usage: { inputTokens: 100, outputTokens: 20 },
      _meta: {
        quota: {
          model_usage: {
            'claude-opus-4': {
              inputTokens: 500,
              outputTokens: 300,
              cacheReadInputTokens: 2_000,
              cacheCreationInputTokens: 400,
            },
            'claude-sonnet-4': {
              inputTokens: 150,
              outputTokens: 100,
              cacheReadInputTokens: 800,
              cacheCreationInputTokens: 50,
            },
          },
        },
      },
    })
    expect(aggregatedRecord).toEqual({
      inputTokens: 650,
      outputTokens: 400,
      cacheReadTokens: 2_800,
      cacheWriteTokens: 450,
      totalTokens: 4_300,
    })

    // 4. Fallback to res.usage when model_usage is empty array or empty object
    expect(
      extractAcpPromptUsageFromResult({
        stopReason: 'end_turn',
        usage: { inputTokens: 120, outputTokens: 35, cachedReadTokens: 60 },
        _meta: { quota: { model_usage: [] } },
      }),
    ).toEqual({
      inputTokens: 120,
      outputTokens: 35,
      cacheReadTokens: 60,
    })
    expect(
      extractAcpPromptUsageFromResult({
        stopReason: 'end_turn',
        usage: { inputTokens: 120, outputTokens: 35, cachedReadTokens: 60 },
        _meta: { quota: { model_usage: {} } },
      }),
    ).toEqual({
      inputTokens: 120,
      outputTokens: 35,
      cacheReadTokens: 60,
    })

    // 5. End-to-end turn execution emits aggregated array model_usage instead of coordinator-only res.usage
    const transport = new MockAcpTransport((msg, t) => {
      if (msg.method === 'initialize') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
      } else if (msg.method === 'session/new') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess_claude_1' } })
      } else if (msg.method === 'session/prompt') {
        t.emit({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess_claude_1',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } },
          },
        })
        t.emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            stopReason: 'end_turn',
            usage: { inputTokens: 10, outputTokens: 5 },
            _meta: {
              quota: {
                model_usage: [
                  {
                    model: 'claude-opus-4',
                    token_count: {
                      totalTokens: 105,
                      inputTokens: 10,
                      cachedInputTokens: 90,
                      cachedWriteTokens: 0,
                      outputTokens: 5,
                      reasoningOutputTokens: 0,
                    },
                  },
                  {
                    model: 'claude-sonnet-4',
                    token_count: {
                      totalTokens: 95,
                      inputTokens: 40,
                      cachedInputTokens: 0,
                      cachedWriteTokens: 30,
                      outputTokens: 25,
                      reasoningOutputTokens: 0,
                    },
                  },
                ],
              },
            },
          },
        })
      }
    })

    const client = new AcpRuntimeClient({
      cwd: '/workspace/demo',
      command: 'claude-agent-acp',
      args: [],
      transportFactory: () => transport,
    })
    await client.startOrResume()
    const events: AcpTurnEvent[] = []
    const res = await client.runTurn([{ type: 'text', text: 'run team' }], {
      onEvent: (ev) => events.push(ev),
    })
    expect(res.usage).toEqual({
      inputTokens: 50,
      outputTokens: 30,
      cacheReadTokens: 90,
      cacheWriteTokens: 30,
      totalTokens: 200,
    })
    expect(events.find((e) => e.type === 'usage')).toEqual({
      type: 'usage',
      usage: res.usage,
    })
    await client.close()
  })

  it('normalizes Swarm and Claude Agent Teams tool calls without misclassifying read_board as file read', () => {
    const activeTools = new Map<string, AcpActiveToolCall>()

    const swarmStart = normalizeAcpSessionUpdate(
      {
        sessionId: 's1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc_swarm',
          name: 'swarm',
          status: 'in_progress',
          rawInput: { action: 'add', name: 'worker', tasks: ['a', 'b', 'c'] },
        },
      },
      activeTools,
    )
    expect(swarmStart).toHaveLength(1)
    expect(swarmStart[0]).toMatchObject({ type: 'tool-start', name: 'swarm' })
    expect(JSON.parse((swarmStart[0] as Extract<AcpTurnEvent, { type: 'tool-start' }>).arguments)).toMatchObject({
      action: 'add',
      name: 'worker',
      description: 'add worker ×3',
    })

    // read_board even with kind='read' and locations must stay `read_board` and emit start with empty args
    const boardStart = normalizeAcpSessionUpdate(
      {
        sessionId: 's1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc_board',
          name: 'read_board',
          kind: 'read',
          status: 'in_progress',
          locations: [{ path: '/tmp/board.jsonl' }],
        },
      },
      activeTools,
    )
    expect(boardStart).toEqual([
      { type: 'tool-start', callId: 'tc_board', name: 'read_board', arguments: '{}' },
    ])

    // Claude Agent Teams tools
    const sendStart = normalizeAcpSessionUpdate(
      {
        sessionId: 's1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc_send',
          _meta: { claudeCode: { toolName: 'SendMessage' } },
          status: 'in_progress',
          rawInput: { to: 'reviewer', summary: 'check edge cases' },
        },
      },
      activeTools,
    )
    expect(sendStart[0]).toMatchObject({ type: 'tool-start', name: 'send_message' })
    expect(JSON.parse((sendStart[0] as Extract<AcpTurnEvent, { type: 'tool-start' }>).arguments)).toMatchObject({
      to: 'reviewer',
      description: '@reviewer: check edge cases',
    })

    const sendContentFallback = normalizeAcpSessionUpdate(
      {
        sessionId: 's1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc_send_content',
          _meta: { claudeCode: { toolName: 'SendMessage' } },
          status: 'in_progress',
          rawInput: { to: 'builder', content: 'Run unit tests first\nThen push' },
        },
      },
      activeTools,
    )
    expect(
      JSON.parse((sendContentFallback[0] as Extract<AcpTurnEvent, { type: 'tool-start' }>).arguments),
    ).toMatchObject({
      to: 'builder',
      message: 'Run unit tests first\nThen push',
      description: '@builder: Run unit tests first',
    })

    const listStart = normalizeAcpSessionUpdate(
      {
        sessionId: 's1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc_list',
          _meta: { claudeCode: { toolName: 'ListAgents' } },
          status: 'in_progress',
        },
      },
      activeTools,
    )
    expect(listStart).toEqual([
      { type: 'tool-start', callId: 'tc_list', name: 'list_agents', arguments: '{}' },
    ])

    const agentStart = normalizeAcpSessionUpdate(
      {
        sessionId: 's1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc_agent',
          _meta: { claudeCode: { toolName: 'Agent' } },
          status: 'in_progress',
          rawInput: { name: 'auditor', team_name: 'core', description: 'audit auth flow' },
        },
      },
      activeTools,
    )
    expect(agentStart[0]).toMatchObject({ type: 'tool-start', name: 'subagent' })
    expect(JSON.parse((agentStart[0] as Extract<AcpTurnEvent, { type: 'tool-start' }>).arguments)).toMatchObject({
      name: 'auditor',
      team_name: 'core',
      description: 'auditor: audit auth flow',
    })
  })

  it('honors per-turn idleTimeoutMs override and caches available_commands_update on catalog snapshot', async () => {
    let resolvePrompt: (() => void) | undefined
    const transport = new MockAcpTransport((msg, t) => {
      if (msg.method === 'initialize') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
      } else if (msg.method === 'session/new') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess_cmd_1' } })
        queueMicrotask(() => {
          t.emit({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess_cmd_1',
              update: {
                sessionUpdate: 'available_commands_update',
                availableCommands: [
                  { name: 'swarm', description: 'Coordinate swarm workers', input: { hint: '<task>' } },
                  { name: 'swarm', description: 'Duplicate ignored' },
                  { name: 'usage', description: 'Show usage' },
                ],
              },
            },
          })
        })
      } else if (msg.method === 'session/prompt') {
        resolvePrompt = () => {
          t.emit({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
        }
      }
    })

    expect(
      parseAcpAvailableCommands([
        { name: 'swarm', description: 'Swarm', input: { hint: '<task>' } },
        { name: '' },
      ]),
    ).toEqual([{ name: 'swarm', description: 'Swarm', inputHint: '<task>' }])

    const client = new AcpRuntimeClient({
      cwd: '/workspace/demo',
      command: 'agy',
      args: ['acp'],
      promptIdleTimeoutMs: 40,
      transportFactory: () => transport,
    })
    const handle = await client.openSession()
    await Promise.resolve()

    expect(handle.catalog?.availableCommands).toEqual([
      { name: 'swarm', description: 'Coordinate swarm workers', inputHint: '<task>' },
      { name: 'usage', description: 'Show usage' },
    ])

    // Override per-turn idle timeout to 300ms (longer than default 40ms) -> turn completes after 90ms without timing out
    const turnPromise = handle.runTurn([{ type: 'text', text: '/swarm work' }], {}, undefined, {
      idleTimeoutMs: 300,
    })
    await new Promise((r) => setTimeout(r, 90))
    resolvePrompt?.()
    const res = await turnPromise
    expect(res.stopReason).toBe('end_turn')

    // Override per-turn idle timeout to 30ms -> times out promptly on silence
    await expect(
      handle.runTurn([{ type: 'text', text: 'stall' }], {}, undefined, { idleTimeoutMs: 30 }),
    ).rejects.toThrow(/idle timed out after 30ms/)

    await client.close()
  })
})
