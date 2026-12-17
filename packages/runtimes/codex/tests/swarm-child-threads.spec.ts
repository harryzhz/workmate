import { describe, expect, it, vi } from 'vitest'
import {
  CodexRuntimeClient,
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

describe('Codex / TRAE multi_agent_v2 and bounded child-thread governance', () => {
  it('merges config.features.multi_agent_v2 on thread/start and thread/resume without requiring forceModelOverride', async () => {
    const startParams: Record<string, unknown>[] = []
    const resumeParams: Record<string, unknown>[] = []

    const transport = new MockTransport((msg, t) => {
      if (msg.method === 'initialize') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: {} })
      } else if (msg.method === 'thread/start') {
        startParams.push(msg.params as Record<string, unknown>)
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_main' } } })
      } else if (msg.method === 'thread/resume') {
        resumeParams.push(msg.params as Record<string, unknown>)
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_main' } } })
      }
    })

    const client = new CodexRuntimeClient({ cwd: '/tmp', transportFactory: () => transport })
    await client.startOrResume({ model: 'gpt-6.1-sol', reasoningEffort: 'high' })
    expect(client.isMultiAgentV2Enabled).toBe(false)
    expect(startParams[0]?.config).toEqual({
      model: 'gpt-6.1-sol',
      model_reasoning_effort: 'high',
    })

    // Mid-session resume enabling multi_agent_v2 WITHOUT forceModelOverride
    await client.startOrResume({
      threadId: 'thr_main',
      model: 'gpt-6.1-sol',
      enableMultiAgentV2: true,
    })
    expect(client.isMultiAgentV2Enabled).toBe(true)
    expect(resumeParams[0]?.config).toEqual({
      features: { multi_agent_v2: true },
    })

    // Mid-session resume explicitly revoking WorkMate's multi_agent_v2 override (`false`)
    await client.startOrResume({
      threadId: 'thr_main',
      model: 'gpt-6.1-sol',
      enableMultiAgentV2: false,
    })
    expect(client.isMultiAgentV2Enabled).toBe(false)
    expect(resumeParams[1]?.config).toEqual({
      features: { multi_agent_v2: false },
    })

    // Mid-session resume with `enableMultiAgentV2: undefined` MUST omit `config.features` (respects TRAE/user TOML)
    await client.startOrResume({
      threadId: 'thr_main',
      model: 'gpt-6.1-sol',
    })
    expect(resumeParams[2]?.config).toBeUndefined()

    // Cold thread/start with enableMultiAgentV2: true and explicit false
    await client.startOrResume({
      model: 'gpt-6.2-sol',
      enableMultiAgentV2: true,
    })
    expect(client.isMultiAgentV2Enabled).toBe(true)
    expect(startParams[1]?.config).toEqual({
      model: 'gpt-6.2-sol',
      features: { multi_agent_v2: true },
    })

    await client.startOrResume({
      model: 'gpt-6.2-sol',
      enableMultiAgentV2: false,
    })
    expect(client.isMultiAgentV2Enabled).toBe(false)
    expect(startParams[2]?.config).toEqual({
      model: 'gpt-6.2-sol',
      features: { multi_agent_v2: false },
    })
    await client.close()
    expect(client.isMultiAgentV2Enabled).toBe(false)
  })

  it('maps subAgentActivity and collabAgentToolCall with agentNickname/agentRole and snake_case tools', () => {
    const startCollabEvents = normalizeCodexNotification('item/started', {
      item: {
        type: 'collabAgentToolCall',
        id: 'c_1',
        tool: 'spawn_agent',
        agentNickname: 'researcher',
        agentRole: 'explorer',
        runInBackground: true,
        prompt: 'Inspect auth middleware\nCheck token parsing',
      },
    })
    expect(startCollabEvents).toHaveLength(1)
    expect(startCollabEvents[0]).toMatchObject({ type: 'tool-start', callId: 'c_1', name: 'subagent' })
    expect(
      JSON.parse((startCollabEvents[0] as Extract<CodexTurnEvent, { type: 'tool-start' }>).arguments),
    ).toMatchObject({
      description: 'researcher: Inspect auth middleware',
      agentNickname: 'researcher',
      agentRole: 'explorer',
      runInBackground: true,
    })

    const startActivityEvents = normalizeCodexNotification('item/started', {
      item: {
        type: 'subAgentActivity',
        id: 'sa_1',
        kind: 'tool_call',
        agentNickname: 'verifier',
        agentPath: '/root/verifier',
        agentThreadId: 'thr_child_9',
        model: 'gpt-6.1-sol',
        summary: 'Running vitest suite',
      },
    })
    expect(startActivityEvents).toHaveLength(1)
    expect(startActivityEvents[0]).toMatchObject({
      type: 'tool-start',
      callId: 'sa_1',
      name: 'subagent_activity',
    })
    expect(
      JSON.parse((startActivityEvents[0] as Extract<CodexTurnEvent, { type: 'tool-start' }>).arguments),
    ).toMatchObject({
      description: 'verifier: Running vitest suite',
      kind: 'tool_call',
      agentNickname: 'verifier',
      agentPath: '/root/verifier',
      agentThreadId: 'thr_child_9',
    })

    const completeActivityEvents = normalizeCodexNotification('item/completed', {
      item: {
        type: 'subAgentActivity',
        id: 'sa_1',
        kind: 'completed',
        agentNickname: 'verifier',
        status: 'completed',
      },
    })
    expect(completeActivityEvents).toEqual([
      {
        type: 'tool-complete',
        callId: 'sa_1',
        name: 'subagent_activity',
        output: 'completed',
        isError: false,
      },
    ])
  })

  it('attributes incremental token usage across parent and child threads, bridges known child approvals, rejects foreign threads, and preserves watermarks on same-thread resume', async () => {
    let turnNum = 0
    const approvalCalls: string[] = []
    const transport = new MockTransport((msg, t) => {
      if (msg.id === 'req_child_approve') {
        // Once the child approval response arrives, finish child & main turns
        queueMicrotask(() => {
          t.emit({
            jsonrpc: '2.0',
            method: 'thread/tokenUsage/updated',
            params: {
              threadId: 'thr_child_1',
              tokenUsage: {
                total: { inputTokens: 40, outputTokens: 10, totalTokens: 50 },
                last: { inputTokens: 40, outputTokens: 10, totalTokens: 50 },
              },
            },
          })
          t.emit({
            jsonrpc: '2.0',
            method: 'thread/tokenUsage/updated',
            params: {
              threadId: 'thr_child_1',
              tokenUsage: {
                total: { inputTokens: 60, outputTokens: 15, totalTokens: 75 },
                last: { inputTokens: 20, outputTokens: 5, totalTokens: 25 },
              },
            },
          })
          // Child turn completes (must NOT settle main turn!)
          t.emit({
            jsonrpc: '2.0',
            method: 'turn/completed',
            params: { threadId: 'thr_child_1', turn: { id: 'turn_child_1', status: 'completed' } },
          })
          // Main thread cumulative usage rises from 100/20 -> 150/30 (delta MUST be 50/10, NOT 150/30!)
          t.emit({
            jsonrpc: '2.0',
            method: 'thread/tokenUsage/updated',
            params: {
              threadId: 'thr_main',
              tokenUsage: {
                total: { inputTokens: 150, outputTokens: 30, totalTokens: 180 },
                last: { inputTokens: 50, outputTokens: 10, totalTokens: 60 },
              },
            },
          })
          t.emit({
            jsonrpc: '2.0',
            method: 'item/agentMessage/delta',
            params: { threadId: 'thr_main', delta: 'Main final summary' },
          })
          t.emit({
            jsonrpc: '2.0',
            method: 'turn/completed',
            params: { threadId: 'thr_main', turn: { id: 'turn_main_2', status: 'completed' } },
          })
        })
        return
      }
      if (msg.method === 'initialize') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: {} })
      } else if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_main' } } })
      } else if (msg.method === 'turn/start') {
        turnNum += 1
        const currentTurn = turnNum
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: `turn_main_${currentTurn}` } } })

        if (currentTurn === 1) {
          queueMicrotask(() => {
            // Turn 1 establishes cumulative watermark (100 in, 20 out) on thr_main
            t.emit({
              jsonrpc: '2.0',
              method: 'thread/tokenUsage/updated',
              params: {
                threadId: 'thr_main',
                tokenUsage: {
                  total: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
                  last: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
                },
              },
            })
            t.emit({
              jsonrpc: '2.0',
              method: 'item/agentMessage/delta',
              params: { threadId: 'thr_main', delta: 'Turn 1 ok' },
            })
            t.emit({
              jsonrpc: '2.0',
              method: 'turn/completed',
              params: { threadId: 'thr_main', turn: { id: 'turn_main_1', status: 'completed' } },
            })
          })
          return
        }

        // Turn 2 (after same-thread resume with multi_agent_v2): spawns child thread
        queueMicrotask(() => {
          t.emit({
            jsonrpc: '2.0',
            method: 'item/started',
            params: {
              threadId: 'thr_main',
              item: {
                type: 'collabAgentToolCall',
                id: 'collab_1',
                tool: 'spawnAgent',
                receiverThreadIds: ['thr_child_1'],
              },
            },
          })
          // Child thread starts turn and streams its own text (must NOT pollute main text or settle main turn)
          t.emit({
            jsonrpc: '2.0',
            method: 'turn/started',
            params: { threadId: 'thr_child_1', turn: { id: 'turn_child_1' } },
          })
          t.emit({
            jsonrpc: '2.0',
            method: 'item/agentMessage/delta',
            params: { threadId: 'thr_child_1', delta: 'CHILD INTERNAL NOISE' },
          })
          // Approval from unknown foreign thread -> declined immediately
          t.emit({
            jsonrpc: '2.0',
            id: 'req_foreign_approve',
            method: 'item/commandExecution/requestApproval',
            params: { threadId: 'thr_stranger', itemId: 'cmd_s1', command: 'rm -rf /' },
          })
          // Approval from known child thread -> bridged; response triggers child/main completion above
          t.emit({
            jsonrpc: '2.0',
            id: 'req_child_approve',
            method: 'item/commandExecution/requestApproval',
            params: { threadId: 'thr_child_1', itemId: 'cmd_c1', command: 'pnpm test' },
          })
        })
      }
    })

    const client = new CodexRuntimeClient({ cwd: '/tmp', transportFactory: () => transport })
    await client.startOrResume()
    const r1 = await client.runTurn({ text: 'turn 1' })
    expect(r1.usage).toEqual({ inputTokens: 100, outputTokens: 20, totalTokens: 120 })

    // Same-thread hot-resume enabling multi_agent_v2 MUST preserve thr_main watermark
    await client.startOrResume({ threadId: 'thr_main', enableMultiAgentV2: true })
    const events: CodexTurnEvent[] = []
    const r2 = await client.runTurn(
      { text: 'turn 2 swarm' },
      {
        onEvent: (ev) => events.push(ev),
        onApproval: async (req) => {
          approvalCalls.push(req.callId ?? '')
          return 'allow-once'
        },
      },
    )

    expect(r2.status).toBe('completed')
    expect(r2.text).toBe('Main final summary')
    // Total turn 2 usage = child (60 in, 15 out) + main delta (50 in, 10 out) = 110 in, 25 out
    expect(r2.usage).toEqual({ inputTokens: 110, outputTokens: 25, totalTokens: 135 })
    expect(approvalCalls).toEqual(['cmd_c1'])
    const childResp = transport.sent.find((m) => m.id === 'req_child_approve')
    const foreignResp = transport.sent.find((m) => m.id === 'req_foreign_approve')
    expect(childResp?.result).toEqual({ decision: 'accept' })
    expect(foreignResp?.result).toEqual({ decision: 'decline' })
    await client.close()
  })

  it('evicts oldest child threads beyond 256 cap and cascades turn/interrupt to main + all active child turns', async () => {
    const interrupts: Array<{ threadId: string; turnId: string }> = []
    let emitEvents!: (t: MockTransport) => void
    const transport = new MockTransport((msg, t) => {
      if (msg.method === 'initialize') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: {} })
      } else if (msg.method === 'thread/start') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_root' } } })
      } else if (msg.method === 'turn/start') {
        t.emit({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn_root' } } })
        emitEvents(t)
      } else if (msg.method === 'turn/interrupt') {
        interrupts.push(msg.params as { threadId: string; turnId: string })
        t.emit({ jsonrpc: '2.0', id: msg.id, result: {} })
      }
    })

    const client = new CodexRuntimeClient({ cwd: '/tmp', transportFactory: () => transport })
    await client.startOrResume({ enableMultiAgentV2: true })
    const abort = new AbortController()
    const onApproval = vi.fn(async () => 'allow-once' as const)

    emitEvents = (t) => {
      queueMicrotask(() => {
        // Register 258 child threads so child_0 and child_1 get evicted (> 256 cap)
        const ids = Array.from({ length: 258 }, (_, i) => `thr_c_${i}`)
        t.emit({
          jsonrpc: '2.0',
          method: 'item/started',
          params: {
            threadId: 'thr_root',
            item: { type: 'collabAgentToolCall', id: 'spawn_all', tool: 'spawnAgent', receiverThreadIds: ids },
          },
        })
        // Evicted child_0 approval must be declined as foreign
        t.emit({
          jsonrpc: '2.0',
          id: 'req_evicted',
          method: 'item/commandExecution/requestApproval',
          params: { threadId: 'thr_c_0', itemId: 'cmd_0', command: 'echo 0' },
        })
        // Two active recent child turns
        t.emit({
          jsonrpc: '2.0',
          method: 'turn/started',
          params: { threadId: 'thr_c_256', turn: { id: 'cturn_256' } },
        })
        t.emit({
          jsonrpc: '2.0',
          method: 'turn/started',
          params: { threadId: 'thr_c_257', turn: { id: 'cturn_257' } },
        })
        // Trigger abort -> must interrupt main + both active child turns concurrently
        abort.abort()
        setTimeout(() => {
          t.emit({
            jsonrpc: '2.0',
            method: 'turn/completed',
            params: { threadId: 'thr_root', turn: { id: 'turn_root', status: 'interrupted' } },
          })
        }, 15)
      })
    }

    const res = await client.runTurn({ text: 'parallel work' }, { onApproval }, abort.signal)
    expect(res.status).toBe('interrupted')
    expect(onApproval).not.toHaveBeenCalled()
    expect(transport.sent.find((m) => m.id === 'req_evicted')?.result).toEqual({ decision: 'decline' })
    expect(interrupts).toEqual(
      expect.arrayContaining([
        { threadId: 'thr_root', turnId: 'turn_root' },
        { threadId: 'thr_c_256', turnId: 'cturn_256' },
        { threadId: 'thr_c_257', turnId: 'cturn_257' },
      ]),
    )
    await client.close()
  })
})
