import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { MAX_APPS_BYTES } from '@workmate/apps'
import {
  JsonRpcDispatcher, StdioJsonRpcTransport, asRecord, asString,
  type JsonRpcMessage, type JsonRpcTransport, type StdioTransportOptions,
} from '@workmate/runtime-shared-stdio'

export interface AppsGeneration {
  readonly prompt: string
  readonly model?: string
  readonly signal: AbortSignal
  readonly onDelta: (delta: string) => void
}

interface AppsLaunch {
  readonly command: string
  readonly args: readonly string[]
  readonly env: NodeJS.ProcessEnv
  readonly requiredEnv?: readonly string[]
  readonly transportFactory?: (options: StdioTransportOptions) => JsonRpcTransport
}

const disabled = [
  'apps', 'plugins', 'remote_plugin', 'memories', 'multi_agent', 'multi_agent_v2',
  'browser_use', 'browser_use_external', 'computer_use', 'shell_tool', 'unified_exec',
  'view_image', 'image_generation', 'shell_snapshot', 'skill_search', 'code_mode',
  'sleep_tool', 'goals', 'tool_suggest',
]
const envKeys = new Set([
  'PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'WINDIR', 'LANG', 'TMPDIR', 'TEMP', 'TMP',
  'CODEX_HOME', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY',
])

export function appsUnsupported() {
  return Object.assign(new Error('Apps generation unavailable'), { code: 'apps_unsupported' as const })
}

function modelUnavailable(error: unknown) {
  const record = asRecord(error)
  const code = record?.codexErrorInfo ?? record?.code
  return code === 'modelNotFound' || code === 'model_not_found' || code === 'unsupported_model'
}

function failed() {
  return new Error('Apps generation failed')
}

// Never give the worker a WorkMate identity, launch proof or inherited agent context.
// Leave host policy hooks intact. The prompt travels over stdin only.
function launch(options: AppsLaunch, cwd: string) {
  // Dropping an explicit profile variable could silently switch the account or gateway.
  if (options.requiredEnv?.some(key => !envKeys.has(key))) throw appsUnsupported()
  const env = Object.fromEntries(Object.entries(options.env).filter(([key]) => envKeys.has(key)))
  const args = [...options.args, '-c', 'web_search="disabled"', '-c', 'mcp_servers={}',
    '-c', 'project_doc_max_bytes=0', '-c', 'features.skip_host_skill_discovery=true',
    '-c', 'skills.bundled.enabled=false', '-c', 'history.persistence="none"', '-c', 'analytics.enabled=false',
    '-c', 'log_dir=' + JSON.stringify(join(dirname(cwd), 'logs')),
    ...disabled.flatMap(name => ['-c', 'features.' + name + '=false'])]
  const config = { command: options.command, cwd, env, args }
  return options.transportFactory?.(config) ?? new StdioJsonRpcTransport(config)
}

async function start(rpc: JsonRpcDispatcher, cwd: string, model?: string) {
  await rpc.request('initialize', {
    clientInfo: { name: 'workmate_apps', version: '1' }, capabilities: { experimentalApi: true },
  })
  rpc.notify('initialized', {}, false)
  const config = asRecord(asRecord(await rpc.request('config/read', { includeLayers: false }))?.config)
  const features = asRecord(config?.features)
  const servers = asRecord(await rpc.request('mcpServerStatus/list', {}))
  if (config?.web_search !== 'disabled' || features?.skip_host_skill_discovery !== true ||
      disabled.some(key => features[key] !== false) || Object.keys(asRecord(config.mcp_servers) ?? {}).length ||
      !Array.isArray(servers?.data) || servers.data.length || servers.nextCursor) throw appsUnsupported()
  const res = asRecord(await rpc.request('thread/start', {
    ephemeral: true, cwd, environments: [], runtimeWorkspaceRoots: [], selectedCapabilityRoots: [],
    dynamicTools: [], approvalPolicy: 'never', sandbox: 'read-only', model,
    allowProviderModelFallback: false,
    baseInstructions: 'Compile the requested self-contained interactive HTML. Return only the raw HTML fragment.',
    developerInstructions: 'No tools, network, file access, chat commentary, Markdown wrappers or external resources.',
  }))
  const thread = asRecord(res?.thread)
  const sandbox = asRecord(res?.sandbox)
  const id = asString(thread?.id)
  if (!id || !thread) throw failed()
  if (thread.ephemeral !== true || thread.path || thread.preview || thread.cwd !== cwd ||
      !Array.isArray(thread.turns) || thread.turns.length || res?.approvalPolicy !== 'never' ||
      (model && res.model !== model) || (config.model_provider && res.modelProvider !== config.model_provider) ||
      res.cwd !== cwd ||
      !Array.isArray(res.runtimeWorkspaceRoots) || res.runtimeWorkspaceRoots.length ||
      sandbox?.type !== 'readOnly' || sandbox.networkAccess !== false) throw appsUnsupported()
  return id
}

function readOutput(thread: string, input: AppsGeneration, done: (source: string) => void) {
  let source = ''
  let bytes = 0
  let itemId: string | undefined
  let complete = false
  return (method: string, raw: unknown) => {
    const params = asRecord(raw)
    if (params?.threadId !== thread) return
    if (method === 'model/rerouted' || modelUnavailable(params.error) || modelUnavailable(asRecord(params.turn)?.error)) {
      throw appsUnsupported()
    }
    const item = asRecord(params.item)
    if (method === 'item/started' || method === 'item/completed') {
      if (item?.type === 'reasoning' || item?.type === 'userMessage') return
      if (item?.type !== 'agentMessage' || item.phase !== 'final_answer' || complete) throw failed()
      if (method === 'item/started') {
        if (itemId || !asString(item.id)) throw failed()
        itemId = asString(item.id)
      } else {
        if (!itemId || item.id !== itemId || item.text !== source || !source.trim()) throw failed()
        complete = true
      }
    } else if (method === 'item/agentMessage/delta') {
      if (!itemId || params.itemId !== itemId || complete || typeof params.delta !== 'string') throw failed()
      bytes += Buffer.byteLength(params.delta)
      if (bytes > MAX_APPS_BYTES) throw failed()
      source += params.delta
      input.onDelta(params.delta)
    } else if (method === 'turn/completed') {
      const turn = asRecord(params.turn)
      if (turn?.status !== 'completed' || turn.error || !complete) throw failed()
      done(source)
    } else if (method === 'error' || method === 'turn/error' || method === 'turn/failed') {
      throw failed()
    }
  }
}

async function run(transport: JsonRpcTransport, cwd: string, input: AppsGeneration) {
  const rpc = new JsonRpcDispatcher({
    label: 'Apps', defaultTimeoutMs: 15_000,
    createRpcError: (_, error) => error.code === -32601 || modelUnavailable(error.data) ? appsUnsupported() : failed(),
  })
  rpc.attach(transport)
  let receive: ReturnType<typeof readOutput> | undefined
  let rejectOutput: ((err: Error) => void) | undefined
  const fail = (error: Error) => {
    receive = undefined
    rpc.detach()
    rpc.failAll(error)
    rejectOutput?.(error)
  }
  const stop = () => fail(failed())
  const offClose = transport.onClose(stop)
  const offMessage = transport.onMessage((msg: JsonRpcMessage) => {
    if (rpc.handleResponse(msg)) return
    if (msg.id !== undefined || !msg.method) return stop() // Never service a tool or approval request.
    try {
      receive?.(msg.method, msg.params)
    } catch (error) {
      fail(asRecord(error)?.code === 'apps_unsupported' ? appsUnsupported() : failed())
    }
  })
  input.signal.addEventListener('abort', stop, { once: true })
  try {
    if (input.signal.aborted) throw failed()
    const threadId = await start(rpc, cwd, input.model)
    if (input.signal.aborted || !rpc.activeTransport) throw failed()
    const output = new Promise<string>((resolve, reject) => {
      rejectOutput = reject
      receive = readOutput(threadId, input, resolve)
    })
    const [, source] = await Promise.all([rpc.request('turn/start', {
      threadId, environments: [], effort: 'low',
      input: [{ type: 'text', text: input.prompt, text_elements: [] }],
    }), output])
    if (input.signal.aborted) throw failed()
    return source
  } finally {
    input.signal.removeEventListener('abort', stop)
    offMessage()
    offClose()
    stop()
    await transport.close()
  }
}

export async function generateCodexApps(options: AppsLaunch, input: AppsGeneration): Promise<string> {
  try {
    if (input.signal.aborted) throw failed()
    const root = await mkdtemp(join(await realpath(tmpdir()), 'workmate-apps-'))
    try {
      const cwd = join(root, 'empty')
      await mkdir(cwd, { mode: 0o700 })
      if (input.signal.aborted) throw failed()
      return await run(launch(options, cwd), cwd, input)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  } catch (error) {
    if (!input.signal.aborted && asRecord(error)?.code === 'apps_unsupported') throw appsUnsupported()
    throw failed() // No provider errors, paths, generated text or credentials in caller logs.
  }
}
