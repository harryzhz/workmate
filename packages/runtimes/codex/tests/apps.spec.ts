import { existsSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import type { JsonRpcMessage, JsonRpcTransport, StdioTransportOptions } from '@workmate/runtime-shared-stdio'
import { generateCodexApps } from '../src/apps.js'

function worker(options: {
  thread?: Record<string, unknown>
  servers?: unknown[]
  stream?: (emit: (message: JsonRpcMessage) => void) => void
  abortAt?: string
  rpcError?: { code: number; message: string }
} = {}) {
  let emit: (message: JsonRpcMessage) => void
  let launch: StdioTransportOptions
  const close = vi.fn(async () => {})
  const onDelta = vi.fn()
  const abort = new AbortController()
  const sent: JsonRpcMessage[] = []
  const transport: JsonRpcTransport = {
    onMessage(fn) { emit = fn; return () => {} },
    onClose() { return () => {} },
    close,
    send(msg) {
      sent.push(msg)
      if (options.abortAt === msg.method) {
        abort.abort()
        return
      }
      if (msg.id === undefined) return
      if (options.rpcError && msg.method === 'config/read') return emit({ id: msg.id, error: options.rpcError })
      const disabled = launch.args.filter(a => a.startsWith('features.') && a.endsWith('=false')).map(a => a.slice(9).split('=')[0])
      const features = { ...Object.fromEntries(disabled.map(k => [k, false])), skip_host_skill_discovery: true }
      const result = msg.method === 'config/read' ? { config: { features, web_search: 'disabled', model_provider: 'example' } }
        : msg.method === 'mcpServerStatus/list' ? { data: options.servers ?? [] }
        : msg.method === 'thread/start' ? {
          thread: { id: 'worker', ephemeral: true, cwd: launch.cwd, turns: [] }, cwd: launch.cwd, approvalPolicy: 'never', model: 'test-model', modelProvider: 'example',
          runtimeWorkspaceRoots: [], sandbox: { type: 'readOnly', networkAccess: false }, ...options.thread,
        } : {}
      emit({ id: msg.id, result })
      if (msg.method !== 'turn/start') return
      if (options.stream) return options.stream(emit)
      const agent = { type: 'agentMessage', id: 'out', phase: 'final_answer' }
      emit({ method: 'item/started', params: { threadId: 'worker', item: { type: 'reasoning' } } })
      emit({ method: 'item/agentMessage/delta', params: { threadId: 'elsewhere', delta: 'ignore' } })
      emit({ method: 'item/started', params: { threadId: 'worker', item: agent } })
      for (const delta of ['<main>', 'ok</main>']) {
        emit({ method: 'item/agentMessage/delta', params: { threadId: 'worker', itemId: 'out', delta } })
      }
      emit({ method: 'item/completed', params: { threadId: 'worker', item: { ...agent, text: '<main>ok</main>' } } })
      emit({ method: 'turn/completed', params: { threadId: 'worker', turn: { status: 'completed' } } })
    },
  }
  const generate = () => generateCodexApps({
    command: 'codex', args: ['app-server', '--stdio'],
    env: { CODEX_HOME: '/profile', WORKMATE_SESSION_PROOF: 'secret', DSH_SESSION_ID: 'session', CODEX_THREAD_ID: 'parent' },
    transportFactory: config => {
      launch = config
      expect(existsSync(config.cwd)).toBe(true)
      return transport
    },
  }, { prompt: 'private brief', model: 'test-model', signal: abort.signal, onDelta })
  return { generate, sent, close, onDelta, abort, launch: () => launch }
}

describe('isolated Apps compiler', () => {
  it('streams only the ephemerally generated answer without a workspace or WorkMate identity', async () => {
    const w = worker()
    expect(await w.generate()).toBe('<main>ok</main>')
    expect(w.onDelta.mock.calls).toEqual([['<main>'], ['ok</main>']])
    expect(w.launch().env).toEqual({ CODEX_HOME: '/profile' })
    expect(w.launch().args).not.toContain('private brief')
    expect(w.launch().args).toEqual(expect.arrayContaining([
      'history.persistence="none"', 'features.skip_host_skill_discovery=true',
      'features.shell_tool=false', 'features.memories=false', 'features.plugins=false', 'mcp_servers={}',
    ]))
    expect(w.sent.find(m => m.method === 'thread/start')?.params).toMatchObject({
      ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never', environments: [],
      dynamicTools: [], runtimeWorkspaceRoots: [], selectedCapabilityRoots: [],
    })
    expect(w.close).toHaveBeenCalledOnce()
    expect(existsSync(w.launch().cwd)).toBe(false)
  })

  it.each([
    { thread: { thread: { id: 'worker', ephemeral: false } } },
    { thread: { runtimeWorkspaceRoots: ['/untrusted'] } },
    { thread: { model: 'mismatched' } },
    { thread: { modelProvider: 'mismatched' } },
    { thread: { sandbox: { type: 'readOnly', networkAccess: true } } },
    { servers: [{ name: 'untrusted' }] },
    { rpcError: { code: -32601, message: 'Unsupported API with private data' } },
  ])('never submits a prompt to a worker that cannot confirm isolation %#', async options => {
    const w = worker(options)
    await expect(w.generate()).rejects.toMatchObject({ code: 'apps_unsupported', message: 'Apps generation unavailable' })
    expect(w.sent.some(m => m.method === 'turn/start')).toBe(false)
    expect(w.close).toHaveBeenCalledOnce()
  })

  it.each([
    { method: 'error', params: { threadId: 'worker', error: { codexErrorInfo: 'modelNotFound', message: 'private' } } },
    { method: 'turn/completed', params: { threadId: 'worker', turn: { error: { codexErrorInfo: 'modelNotFound' } } } },
    { method: 'model/rerouted', params: { threadId: 'worker', toModel: 'unexpected' } },
  ])('rejects unavailable or rerouted models without exposing the worker error %#', async event => {
    const w = worker({ stream: emit => emit(event) })
    await expect(w.generate()).rejects.toMatchObject({ code: 'apps_unsupported', message: 'Apps generation unavailable' })
    expect(w.onDelta).not.toHaveBeenCalled()
    expect(w.close).toHaveBeenCalledOnce()
  })

  it('does not mislabel a launch failure as missing support', async () => {
    const w = worker({ rpcError: { code: -32603, message: 'private' } })
    await expect(w.generate()).rejects.toThrow(/^Apps generation failed$/)
  })

  it.each([
    { id: 9, method: 'item/tool/call', params: { arguments: 'private' } },
    { method: 'item/started', params: { threadId: 'worker', item: { type: 'commandExecution' } } },
    { method: 'item/started', params: { threadId: 'worker', item: { type: 'agentMessage', phase: 'commentary' } } },
    { method: 'turn/completed', params: { threadId: 'worker', turn: { status: 'failed', error: 'private' } } },
    { method: 'turn/completed', params: { threadId: 'worker', turn: { status: 'completed' } } },
  ])('rejects tool requests, commentary and missing or failed output %#', async event => {
    const w = worker({ stream: emit => emit(event) })
    await expect(w.generate()).rejects.toThrow(/^Apps generation failed$/)
    expect(w.onDelta).not.toHaveBeenCalled()
    expect(w.close).toHaveBeenCalledOnce()
  })

  it.each(['initialize', 'thread/start', 'turn/start'])('cancels and reaps the worker at %s', async abortAt => {
    const w = worker({ abortAt })
    await expect(w.generate()).rejects.toThrow('Apps generation failed')
    expect(w.close).toHaveBeenCalledOnce()
    expect(existsSync(w.launch().cwd)).toBe(false)
  })
})
