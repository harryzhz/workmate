import { mkdtempSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { Session, pluginRecordOf, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  LarkBotConfigSchema,
  type LarkBotTransport,
} from '@workmate/channel-lark'
import type { LarkBridgeManager } from '../src/bridge-manager.js'
import { ensureCliAuthEndpoint } from '../src/cli-support.js'
import { createLarkHttpHandler, type ConnectionAdmitter } from '../src/http-api.js'
import { MemoryService } from '../src/memory-service.js'
import { ObservabilityService } from '../src/observability-service.js'
import { PeerCollabService } from '../src/peer/collab-service.js'
import { PeerCollabError } from '../src/peer/helpers.js'
import {
  DEFAULT_PEER_ASK_MAX_TOOL_CALLS,
  LocalPeerBus,
  clampPeerAskReasoningEffort,
  resolvePeerAskReasoningEffort,
} from '../src/peer/local-bus.js'
import { RuntimeCatalog } from '../src/runtime-catalog.js'
import { SessionCoordinator } from '../src/session-coordinator.js'
import { LarkBridgeStore } from '../src/store.js'
import { TriageContextStore } from '../src/triage-service.js'
import { TurnAbortedError } from '../src/turn-runner.js'
import { extractOriginFromSessionEvent } from '../src/observability-event-parsers.js'
import type { WorkspaceGrouping } from '../src/workspace-grouping.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.useRealTimers()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function invokeHandler(
  handler: ReturnType<typeof createLarkHttpHandler>,
  opts: {
    readonly method: string
    readonly url: string
    readonly headers?: Record<string, string>
    readonly body?: unknown
  },
): Promise<{ readonly status: number; readonly json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const bodyText = opts.body !== undefined ? JSON.stringify(opts.body) : ''
    const req = Readable.from(bodyText ? [bodyText] : []) as unknown as IncomingMessage
    req.method = opts.method
    req.url = opts.url
    req.headers = {
      ...(bodyText ? { 'content-type': 'application/json' } : {}),
      ...(opts.headers ?? {}),
    }

    let status = 200
    let raw = ''
    const res = {
      writeHead: (code: number) => {
        status = code
      },
      setHeader: () => {},
      end: (chunk?: string | Buffer) => {
        if (chunk) raw += chunk.toString()
        try {
          resolve({ status, json: raw ? (JSON.parse(raw) as Record<string, unknown>) : {} })
        } catch (err) {
          reject(err)
        }
      },
    } as unknown as ServerResponse

    Promise.resolve(handler(req, res)).catch(reject)
  })
}

function createEventBusCtx() {
  const listeners = new Set<(session: Session, event: SessionEvent) => void>()
  const ctx = {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    on: vi.fn((name: string, fn: (session: Session, event: SessionEvent) => void) => {
      if (name === 'session/event') {
        listeners.add(fn)
        return () => {
          listeners.delete(fn)
        }
      }
      return () => {}
    }),
    emitSessionEvent: (session: Session, event: SessionEvent) => {
      for (const fn of [...listeners]) {
        fn(session, event)
      }
    },
    listenerCount: () => listeners.size,
  }
  return ctx
}

function seedPairBots(store: LarkBridgeStore, workDir: string) {
  const botA = store.upsertBot(
    LarkBotConfigSchema.parse({
      id: 'bot-alpha',
      name: 'Alpha',
      larkAppId: 'cli_alpha_demo',
      larkAppSecret: 'sec_alpha',
      defaultWorkingDir: workDir,
      groupAccessMode: 'all_joined',
      agentPreset: 'codex',
      model: 'gpt-demo-pro',
      reasoningEffort: 'xhigh',
      role: { enabled: true, name: '架构统筹', systemPrompt: '负责需求拆解与统筹。' },
    }),
  )
  const botB = store.upsertBot(
    LarkBotConfigSchema.parse({
      id: 'bot-beta',
      name: 'Beta',
      larkAppId: 'cli_beta_demo',
      larkAppSecret: 'sec_beta',
      defaultWorkingDir: workDir,
      groupAccessMode: 'all_joined',
      agentPreset: 'codex',
      model: 'gpt-demo-pro',
      reasoningEffort: 'xhigh',
      role: { enabled: true, name: '后端专家', systemPrompt: '专注后端数据一致性与接口契约。' },
    }),
  )
  store.upsertGroup({
    botId: botA.id,
    chatId: 'oc_collab_demo',
    chatName: '协作研发群',
    enabled: true,
    collab: {
      enabled: true,
      maxHops: 4,
      peers: [
        {
          openId: 'ou_beta_demo',
          larkAppId: 'cli_beta_demo',
          localBotId: 'bot-beta',
          name: 'Beta',
          roleSummary: '后端专家',
        },
      ],
    },
  })
  store.upsertGroup({
    botId: botB.id,
    chatId: 'oc_collab_demo',
    chatName: '协作研发群',
    enabled: true,
    role: {
      mode: 'append',
      name: '后端核查专家',
      systemPrompt: '只读核查优先引用源码行号。',
    },
    collab: {
      enabled: true,
      maxHops: 4,
      peers: [
        {
          openId: 'ou_alpha_demo',
          larkAppId: 'cli_alpha_demo',
          localBotId: 'bot-alpha',
          name: 'Alpha',
          roleSummary: '架构统筹',
        },
      ],
    },
  })
  // Seed sender profiles for both bots so origin human lookup stays 100% SQLite-local
  store.upsertSenderProfile({
    botId: botA.id,
    openId: 'ou_human_a',
    unionId: 'on_human_canonical',
    name: '林工',
    senderType: 'user',
  })
  store.upsertSenderProfile({
    botId: botB.id,
    openId: 'ou_human_b',
    unionId: 'on_human_canonical',
    name: '林工',
    senderType: 'user',
  })
  return { botA, botB }
}

describe('PR-2C: peer ask controlled read-only fast-consult & untracked ephemeral sessions', () => {
  it('dynamically downgrades reasoningEffort from RuntimeCatalog declared efforts (zero hardcoded medium) and rejects deprecated --deep in CLI', async () => {
    // 1. Pure clamp checks across standard, custom, 2-tier, 1-tier, and empty effort arrays
    expect(clampPeerAskReasoningEffort(['low', 'medium', 'high', 'xhigh'], 'xhigh')).toBe('medium')
    expect(clampPeerAskReasoningEffort(['low', 'medium', 'high', 'xhigh'], 'low')).toBe('low')
    expect(clampPeerAskReasoningEffort(['minimal', 'standard', 'max'], 'max')).toBe('standard')
    expect(clampPeerAskReasoningEffort(['fast', 'thorough'], 'thorough')).toBe('fast')
    expect(clampPeerAskReasoningEffort(['only-one'], 'only-one')).toBe('only-one')
    expect(clampPeerAskReasoningEffort([], 'xhigh')).toBeUndefined()
    expect(clampPeerAskReasoningEffort(undefined, 'xhigh')).toBeUndefined()

    // 2. RuntimeCatalog integration for external + native models (cached, zero hardcoded effort names)
    const externalDir = {
      list: () => [
        {
          id: 'custom-cli',
          displayName: 'Custom CLI',
          description: 'Custom',
          providerId: 'custom-provider',
          defaultModel: 'custom-model',
        },
      ],
      get: (id: string) =>
        id === 'custom-cli'
          ? {
              id: 'custom-cli',
              displayName: 'Custom CLI',
              description: 'Custom',
              providerId: 'custom-provider',
              defaultModel: 'custom-model',
            }
          : undefined,
      listModelsForRuntime: vi.fn(async (_rt: string, _profile?: string) => [
        { id: 'custom-model', name: 'Custom Model', reasoningEfforts: ['minimal', 'standard', 'max'] },
        { id: 'no-effort-model', name: 'Plain Model' },
      ]),
    }
    const fakeCatalogCtx = {
      get: (key: string) => (key === 'externalRuntimes' ? externalDir : undefined),
      llm: {
        listProviders: () => [{ id: 'native-prov' }],
        listConfigurableProviders: () => [{ provider: 'native-prov' }],
        listModels: async () => [{ id: 'native-thinker' }],
        resolveModelInfo: async (_prov: string, modelId: string) =>
          modelId === 'native-thinker'
            ? {
                name: 'Native Thinker',
                reasoning: {
                  efforts: [{ id: 'tier-1' }, { id: 'tier-2' }, { id: 'tier-3' }, { id: 'tier-4' }],
                },
              }
            : { name: 'Plain Native' },
      },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as Context
    const catalog = new RuntimeCatalog(fakeCatalogCtx)

    expect(
      await resolvePeerAskReasoningEffort({
        runtimes: catalog,
        agentPreset: 'custom-cli',
        model: 'custom-model',
        currentEffort: 'max',
      }),
    ).toBe('standard')
    expect(
      await resolvePeerAskReasoningEffort({
        runtimes: catalog,
        agentPreset: 'custom-cli',
        model: 'no-effort-model',
        currentEffort: 'max',
      }),
    ).toBeUndefined()
    expect(
      await resolvePeerAskReasoningEffort({
        runtimes: catalog,
        agentPreset: 'standard',
        provider: 'native-prov',
        model: 'native-thinker',
        currentEffort: 'tier-4',
      }),
    ).toBe('tier-2')

    // 3. CLI `workmate peer ask --deep` is rejected fail-closed with guidance to use peer handoff
    const { handlePeerCommand } = (await import('../../cli/bin/peer-command.mjs')) as {
      handlePeerCommand: (args: {
        endpoint: { url: string; token: string }
        positionals: string[]
        flags: Record<string, unknown>
        sessionId?: string
        apiRequest: ReturnType<typeof vi.fn>
        printJson: (v: unknown) => void
        readPipedStdin: () => Promise<string>
      }) => Promise<void>
    }
    const calls: Array<{ method: string; path: string; body: unknown }> = []
    const apiRequest = vi.fn(async (_ep: unknown, method: string, path: string, body?: unknown) => {
      calls.push({ method, path, body })
      return { ok: true, answer: 'ok' }
    })
    await handlePeerCommand({
      endpoint: { url: 'http://127.0.0.1:3999', token: 'tok' },
      positionals: ['peer', 'ask'],
      flags: { to: 'Beta', question: '确认边界' },
      sessionId: 'sess-1',
      apiRequest,
      printJson: () => {},
      readPipedStdin: async () => '',
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.body).not.toHaveProperty('deep')

    await expect(
      handlePeerCommand({
        endpoint: { url: 'http://127.0.0.1:3999', token: 'tok' },
        positionals: ['peer', 'ask'],
        flags: { to: 'Beta', question: '深度查核', deep: true },
        sessionId: 'sess-1',
        apiRequest,
        printJson: () => {},
        readPipedStdin: async () => '',
      }),
    ).rejects.toThrow(/已废弃 --deep[\s\S]*workmate peer handoff/)
    expect(calls).toHaveLength(1)
  })

  it('injects target <role>, Layer 1 <memory>, and <=6 in-memory thread summaries with ZERO Feishu HTTP calls', async () => {
    const dataDir = makeTempDir('workmate-pr2c-ctx-')
    const workDir = makeTempDir('workmate-pr2c-work-')
    const store = new LarkBridgeStore(dataDir)
    const memory = new MemoryService(dataDir, store)
    const triageCtx = new TriageContextStore()
    try {
      const { botB } = seedPairBots(store, workDir)
      memory.upsert({
        botId: botB.id,
        scope: 'bot',
        type: 'project',
        title: '缓存回源锁规范',
        content: '查询热点缓存必须使用 singleflight 防击穿。',
      })

      // Seed 9 messages in memory ring under source bot's thread route; only latest 6 should be injected
      const threadRoute = 'cli_alpha_demo:oc_collab_demo:om_thread_root_1'
      const now = Date.now()
      for (let i = 1; i <= 9; i += 1) {
        triageCtx.recordChatMessage(
          `chat:bot-alpha:oc_collab_demo`,
          {
            role: i % 2 === 0 ? 'worker' : 'user',
            senderName: i % 2 === 0 ? undefined : '林工',
            text: `话题消息编号_${i}`,
            timestampMs: now - (10 - i) * 1000,
            messageId: `om_hist_${i}`,
          },
          { routeKey: threadRoute, now },
        )
      }

      const transportA = {
        state: { botOpenId: 'ou_alpha_demo' },
        listMessages: vi.fn(async () => []),
        resolveUserSummary: vi.fn(async () => ({ name: 'never' })),
      } as unknown as LarkBotTransport
      const transportB = {
        state: { botOpenId: 'ou_beta_demo' },
        listMessages: vi.fn(async () => []),
        resolveUserSummary: vi.fn(async () => ({ name: 'never' })),
      } as unknown as LarkBotTransport
      const connections = {
        listBotStatuses: vi.fn(() => [
          { botId: 'bot-alpha', larkAppId: 'cli_alpha_demo', name: 'Alpha', enabled: true, connected: true, botOpenId: 'ou_alpha_demo', activeBindings: 1 },
          { botId: 'bot-beta', larkAppId: 'cli_beta_demo', name: 'Beta', enabled: true, connected: true, botOpenId: 'ou_beta_demo', activeBindings: 0 },
        ]),
        getTransport: vi.fn((id: string) => (id === 'bot-alpha' ? transportA : id === 'bot-beta' ? transportB : undefined)),
        transportFor: vi.fn((b: { id: string }) => (b.id === 'bot-beta' ? transportB : transportA)),
      }
      const facade = {
        resolveCliSessionIdentity: vi.fn((sid?: string) => ({ provided: Boolean(sid), canonicalSessionId: sid })),
        resolveAgentContext: vi.fn(() => ({ bound: true, botId: 'bot-alpha', chatId: 'oc_collab_demo' })),
      }
      const inbound = {
        getExecutingTurnContext: vi.fn(() => ({
          botId: 'bot-alpha',
          larkAppId: 'cli_alpha_demo',
          chatId: 'oc_collab_demo',
          chatType: 'group',
          trigger: 'mention',
          senderOpenId: 'ou_human_a',
          senderUnionId: 'on_human_canonical',
          senderType: 'user',
          senderName: '林工',
          routeKey: threadRoute,
          messageId: 'om_thread_root_1',
          rootId: 'om_thread_root_1',
          replyMode: 'new-topic',
        })),
        registerEphemeralExecutingContext: vi.fn(() => () => {}),
        getSessionCancelSignal: vi.fn(() => undefined),
      }
      const capturedDecisions: Array<Record<string, unknown>> = []
      const capturedAcquireOpts: Array<Record<string, unknown>> = []
      const capturedPrompts: string[] = []
      const sessions = {
        acquireAgent: vi.fn(async (_b: unknown, _m: unknown, decision: Record<string, unknown>, opts?: Record<string, unknown>) => {
          capturedDecisions.push(decision)
          capturedAcquireOpts.push(opts ?? {})
          return { sessionId: 'sess-ephemeral-ctx', agent: { status: 'running' } as unknown as Agent }
        }),
        disposeEphemeral: vi.fn(async () => {}),
      }
      const eventCtx = createEventBusCtx()
      const runtimes = {
        getModelReasoningEfforts: vi.fn(async () => ['low', 'medium', 'high', 'xhigh']),
      }
      const collabService = new PeerCollabService({
        ctx: eventCtx as unknown as Context,
        store,
        connections: connections as never,
        getFacade: () => facade as never,
        getInbound: () => inbound as never,
      })
      const bus = new LocalPeerBus({
        ctx: eventCtx as unknown as Context,
        store,
        connections: connections as never,
        sessions: sessions as never,
        runtimes,
        memory,
        triage: { context: triageCtx },
        shutdownSignal: new AbortController().signal,
        getFacade: () => facade as never,
        getInbound: () => inbound as never,
        getCollabService: () => collabService,
        runTurn: vi.fn(async (_agent, content) => {
          const text = content
            .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
            .map((b) => b.text)
            .join('\n')
          capturedPrompts.push(text)
          return '已核查：singleflight 生效。'
        }),
      })
      collabService.attachLocalBus(bus)

      const res = await bus.executePeerAsk({
        sessionId: 'sess_parent_alpha',
        to: 'Beta',
        question: '核查缓存回源锁规范是否生效',
        enforceCliScope: true,
      })
      expect(res.answer).toBe('已核查：singleflight 生效。')

      // Zero Feishu network IO
      expect(transportA.listMessages).not.toHaveBeenCalled()
      expect(transportB.listMessages).not.toHaveBeenCalled()
      expect(transportA.resolveUserSummary).not.toHaveBeenCalled()
      expect(transportB.resolveUserSummary).not.toHaveBeenCalled()

      // Dynamic downgrade + trigger='peer-ask' + ephemeralUntracked + archive:false
      expect(capturedDecisions[0]).toMatchObject({
        trigger: 'peer-ask',
        reasoningEffort: 'medium',
      })
      expect(capturedAcquireOpts[0]).toMatchObject({ ephemeralUntracked: true })
      expect(sessions.disposeEphemeral).toHaveBeenCalledWith(
        'sess-ephemeral-ctx',
        expect.any(String),
        { archive: false },
      )

      // Prompt contains effective <role>, Layer 1 <memory>, and ONLY latest 6 of 9 messages
      const prompt = capturedPrompts[0]!
      expect(prompt).toContain('<role name="后端核查专家">')
      expect(prompt).toContain('专注后端数据一致性与接口契约。')
      expect(prompt).toContain('只读核查优先引用源码行号。')
      expect(prompt).toContain('<memory')
      expect(prompt).toContain('缓存回源锁规范')
      expect(prompt).toContain('<recent_thread_context count="6">')
      expect(prompt).not.toContain('话题消息编号_1')
      expect(prompt).not.toContain('话题消息编号_3')
      expect(prompt).toContain('话题消息编号_4')
      expect(prompt).toContain('话题消息编号_9')
      expect(prompt).toContain(`max_tool_calls="${DEFAULT_PEER_ASK_MAX_TOOL_CALLS}"`)
      expect(prompt).toContain('受控只读快问')

      // Backend rejects deprecated `deep: true` fail-closed with 400 `peer_ask_deep_deprecated`
      await expect(
        bus.executePeerAsk({
          sessionId: 'sess_parent_alpha',
          to: 'Beta',
          question: '深度核查缓存回源锁',
          deep: true,
          enforceCliScope: true,
        }),
      ).rejects.toMatchObject({
        code: 'peer_ask_deep_deprecated',
        status: 400,
      })
    } finally {
      store.close()
    }
  })

  it('enforces 6-step tool cap & 75% soft brake via trySteerLiveAgent (never degrading to agent.steer on external agents), surfaces partialAnswer on timeout, and cleans up 100%', async () => {
    const dataDir = makeTempDir('workmate-pr2c-brake-')
    const workDir = makeTempDir('workmate-pr2c-brake-work-')
    const store = new LarkBridgeStore(dataDir)
    try {
      seedPairBots(store, workDir)
      const connections = {
        listBotStatuses: vi.fn(() => [
          { botId: 'bot-alpha', larkAppId: 'cli_alpha_demo', name: 'Alpha', enabled: true, connected: true, botOpenId: 'ou_alpha_demo', activeBindings: 1 },
          { botId: 'bot-beta', larkAppId: 'cli_beta_demo', name: 'Beta', enabled: true, connected: true, botOpenId: 'ou_beta_demo', activeBindings: 0 },
        ]),
        getTransport: vi.fn(() => ({ state: { botOpenId: 'ou_alpha_demo' } })),
      }
      const facade = {
        resolveCliSessionIdentity: vi.fn((sid?: string) => ({ provided: Boolean(sid), canonicalSessionId: sid })),
        resolveAgentContext: vi.fn(() => ({ bound: true, botId: 'bot-alpha', chatId: 'oc_collab_demo' })),
      }
      const inbound = {
        getExecutingTurnContext: vi.fn(() => undefined),
        registerEphemeralExecutingContext: vi.fn(() => () => {}),
        getSessionCancelSignal: vi.fn(() => undefined),
      }
      const eventCtx = createEventBusCtx()

      // Case A: 6th tool/call triggers single-shot trySteerActiveTurn (silence CLI call ignored)
      const trySteerActiveTurn = vi.fn(async (_msg: UserMessage) => 'steered' as const)
      const rawSteerA = vi.fn()
      let currentAgent: Agent = {
        status: 'running',
        trySteerActiveTurn,
        steer: rawSteerA,
      } as unknown as Agent
      let currentSessionId = 'sess-brake-tool'
      const sessions = {
        acquireAgent: vi.fn(async () => ({ sessionId: currentSessionId, agent: currentAgent })),
        disposeEphemeral: vi.fn(async () => {}),
      }
      const collabService = new PeerCollabService({
        ctx: eventCtx as unknown as Context,
        store,
        connections: connections as never,
        getFacade: () => facade as never,
        getInbound: () => inbound as never,
      })

      let runTurnImpl: (agent: unknown, content: unknown, opts: { cancelSignal: AbortSignal }) => Promise<string> =
        async () => 'ok'
      const bus = new LocalPeerBus({
        ctx: eventCtx as unknown as Context,
        store,
        connections: connections as never,
        sessions: sessions as never,
        shutdownSignal: new AbortController().signal,
        getFacade: () => facade as never,
        getInbound: () => inbound as never,
        getCollabService: () => collabService,
        runTurn: (agent, content, opts) => runTurnImpl(agent, content, opts),
      })
      collabService.attachLocalBus(bus)

      runTurnImpl = async () => {
        const fakeSession = { id: currentSessionId } as unknown as Session
        // Excluded silence CLI tool call must NOT count toward 6-step budget
        eventCtx.emitSessionEvent(fakeSession, {
          seq: 1,
          time: Date.now(),
          type: 'tool/call',
          data: { callId: 'c0', name: 'run_command', arguments: JSON.stringify({ CommandLine: 'workmate silence' }) },
        } as unknown as SessionEvent)
        for (let i = 1; i <= 5; i += 1) {
          eventCtx.emitSessionEvent(fakeSession, {
            seq: i * 2,
            time: Date.now(),
            type: 'tool/call',
            data: { callId: `c${i}`, name: 'read_file', arguments: '{}' },
          } as unknown as SessionEvent)
          eventCtx.emitSessionEvent(fakeSession, {
            seq: i * 2 + 1,
            time: Date.now(),
            type: 'tool/result',
            data: { message: { toolCallId: `c${i}` } },
          } as unknown as SessionEvent)
        }
        expect(trySteerActiveTurn).not.toHaveBeenCalled()
        // 6th real tool call queues tool_limit brake until its tool/result boundary
        eventCtx.emitSessionEvent(fakeSession, {
          seq: 12,
          time: Date.now(),
          type: 'tool/call',
          data: { callId: 'c6', name: 'read_file', arguments: '{}' },
        } as unknown as SessionEvent)
        expect(trySteerActiveTurn).not.toHaveBeenCalled()
        eventCtx.emitSessionEvent(fakeSession, {
          seq: 13,
          time: Date.now(),
          type: 'tool/result',
          data: { message: { toolCallId: 'c6' } },
        } as unknown as SessionEvent)
        expect(trySteerActiveTurn).toHaveBeenCalledTimes(1)
        // 7th tool call must NOT re-trigger
        eventCtx.emitSessionEvent(fakeSession, {
          seq: 14,
          time: Date.now(),
          type: 'tool/call',
          data: { callId: 'c7', name: 'read_file', arguments: '{}' },
        } as unknown as SessionEvent)
        return '已按软刹车提前汇总'
      }

      const resA = await bus.executePeerAsk({
        sessionId: 'sess_parent_1',
        to: 'Beta',
        question: '步数上限测试',
        enforceCliScope: true,
      })
      expect(resA.answer).toBe('已按软刹车提前汇总')
      expect(trySteerActiveTurn).toHaveBeenCalledTimes(1)
      expect(rawSteerA).not.toHaveBeenCalled()
      expect(eventCtx.listenerCount()).toBe(0)

      // Case B: External agent WITHOUT trySteerActiveTurn MUST NOT fall back to agent.steer()
      const externalFallbackSteer = vi.fn()
      currentSessionId = 'sess-brake-ext-nosteer'
      currentAgent = {
        status: 'running',
        isExternalAgent: true,
        steer: externalFallbackSteer,
      } as unknown as Agent
      runTurnImpl = async () => {
        const fakeSession = { id: currentSessionId } as unknown as Session
        for (let i = 1; i <= 6; i += 1) {
          eventCtx.emitSessionEvent(fakeSession, {
            seq: i,
            time: Date.now(),
            type: 'tool/call',
            data: { callId: `e${i}`, name: 'read_file', arguments: '{}' },
          } as unknown as SessionEvent)
        }
        return '外部无 steer 兼容完成'
      }
      const resB = await bus.executePeerAsk({
        sessionId: 'sess_parent_1',
        to: 'Beta',
        question: '无 steer 外部运行时测试',
        enforceCliScope: true,
      })
      expect(resB.answer).toBe('外部无 steer 兼容完成')
      expect(externalFallbackSteer).not.toHaveBeenCalled()
      expect(eventCtx.listenerCount()).toBe(0)

      // Case B2: External agent whose trySteerActiveTurn returns 'fallback' MUST NOT fall back to agent.steer()
      const unsupportedSteerSpy = vi.fn(async () => 'fallback' as const)
      const unsupportedRawSteer = vi.fn()
      currentSessionId = 'sess-brake-ext-fallback'
      currentAgent = {
        status: 'running',
        isExternalAgent: true,
        trySteerActiveTurn: unsupportedSteerSpy,
        steer: unsupportedRawSteer,
      } as unknown as Agent
      runTurnImpl = async () => {
        const fakeSession = { id: currentSessionId } as unknown as Session
        for (let i = 1; i <= 6; i += 1) {
          eventCtx.emitSessionEvent(fakeSession, {
            seq: i * 2 - 1,
            time: Date.now(),
            type: 'tool/call',
            data: { callId: `f${i}`, name: 'read_file', arguments: '{}' },
          } as unknown as SessionEvent)
          eventCtx.emitSessionEvent(fakeSession, {
            seq: i * 2,
            time: Date.now(),
            type: 'tool/result',
            data: { message: { toolCallId: `f${i}` } },
          } as unknown as SessionEvent)
        }
        return 'unsupported-fallback-done'
      }
      const resB2 = await bus.executePeerAsk({
        sessionId: 'sess_parent_1',
        to: 'Beta',
        question: 'trySteerActiveTurn 返回 fallback 禁退化 steer 测试',
        enforceCliScope: true,
      })
      expect(resB2.answer).toBe('unsupported-fallback-done')
      expect(unsupportedSteerSpy).toHaveBeenCalledTimes(1)
      expect(unsupportedRawSteer).not.toHaveBeenCalled()
      expect(eventCtx.listenerCount()).toBe(0)

      // Case C: 75% time budget soft brake + hard timeout returns partialAnswer (ignoring interrupted message)
      vi.useFakeTimers()
      const timerSteerSpy = vi.fn(async (_msg: UserMessage) => 'steered' as const)
      const timerRawSteer = vi.fn()
      currentSessionId = 'sess-brake-timeout'
      currentAgent = {
        status: 'running',
        trySteerActiveTurn: timerSteerSpy,
        steer: timerRawSteer,
      } as unknown as Agent
      runTurnImpl = (_agent, _content, opts) =>
        new Promise<string>((_resolve, reject) => {
          const fakeSession = { id: currentSessionId } as unknown as Session
          eventCtx.emitSessionEvent(fakeSession, {
            seq: 1,
            time: Date.now(),
            type: 'assistant/message',
            data: {
              turn: 1,
              message: { content: [{ type: 'text', text: '已核查 3 个路由文件，发现鉴权缺口在 L42。' }] },
            },
          } as unknown as SessionEvent)
          // Interrupted assistant message MUST NOT clobber valid lastPartialText
          eventCtx.emitSessionEvent(fakeSession, {
            seq: 2,
            time: Date.now(),
            type: 'assistant/message',
            data: {
              turn: 1,
              interrupted: true,
              message: { content: [{ type: 'text', text: '半截被中断文本' }] },
            },
          } as unknown as SessionEvent)

          const onAbort = () => reject(new TurnAbortedError('user', 'timeout'))
          if (opts.cancelSignal.aborted) {
            onAbort()
            return
          }
          opts.cancelSignal.addEventListener('abort', onAbort, { once: true })
        })

      const cliAuth = ensureCliAuthEndpoint(dataDir, 'http://127.0.0.1:3999')
      const manager = {
        store,
        localPeerBus: bus,
        peerCollab: collabService,
        cliAuth,
      } as unknown as LarkBridgeManager
      const admitter: ConnectionAdmitter = { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }
      const handler = createLarkHttpHandler(eventCtx as unknown as Context, admitter, manager)

      const httpPromise = invokeHandler(handler, {
        method: 'POST',
        url: '/api/workmate/agent/peer/ask',
        body: {
          sessionId: 'sess_parent_1',
          to: 'Beta',
          question: '超时保底中间结论测试',
          timeoutMs: 10_000,
        },
      })

      // Advance to 7499ms -> no soft brake yet
      await vi.advanceTimersByTimeAsync(7_499)
      expect(timerSteerSpy).not.toHaveBeenCalled()

      // Advance +1ms (7500ms = 75% of 10s) with activeToolCallIds.size === 0 (pure reasoning):
      // MUST NOT interrupt with steerFn; defers until a subsequent tool/call arrives!
      await vi.advanceTimersByTimeAsync(1)
      expect(timerSteerSpy).not.toHaveBeenCalled()

      // Subsequent tool/call after 75% immediately triggers the deferred soft brake once
      eventCtx.emitSessionEvent({ id: currentSessionId } as unknown as Session, {
        seq: 3,
        time: Date.now(),
        type: 'tool/call',
        data: { callId: 't_post_75', name: 'read_file', arguments: '{}' },
      } as unknown as SessionEvent)
      expect(timerSteerSpy).toHaveBeenCalledTimes(1)
      expect(timerRawSteer).not.toHaveBeenCalled()

      // Advance remaining 2500ms -> hard timeout returns 504 with partialAnswer + diagnostics
      await vi.advanceTimersByTimeAsync(2_500)
      const httpRes = await httpPromise
      expect(httpRes.status).toBe(504)
      expect(httpRes.json).toMatchObject({
        ok: false,
        code: 'peer_ask_timeout',
        partialAnswer: '已核查 3 个路由文件，发现鉴权缺口在 L42。',
        softBrakeReason: 'time_budget',
        toolCalls: 1,
      })
      expect(String(httpRes.json.error)).toContain('已核查 3 个路由文件，发现鉴权缺口在 L42。')
      expect(eventCtx.listenerCount()).toBe(0)

      // Verify PeerCollabError also exposes partialAnswer & diagnostics directly when thrown by executePeerAsk
      const directPromise = bus.executePeerAsk({
        sessionId: 'sess_parent_1',
        to: 'Beta',
        question: '直接调用超时测试',
        timeoutMs: 10_000,
        enforceCliScope: true,
      })
      const capturedErrPromise = directPromise.catch((e: unknown) => e)
      await vi.advanceTimersByTimeAsync(10_000)
      const capturedErr = await capturedErrPromise
      expect(capturedErr).toBeInstanceOf(PeerCollabError)
      expect((capturedErr as PeerCollabError).code).toBe('peer_ask_timeout')
      expect((capturedErr as PeerCollabError).partialAnswer).toBe(
        '已核查 3 个路由文件，发现鉴权缺口在 L42。',
      )
      expect((capturedErr as PeerCollabError).toolCalls).toBe(0)
      expect(eventCtx.listenerCount()).toBe(0)
    } finally {
      store.close()
    }
  })

  it('creates untracked ephemeral sessions (0 workspace attach, 0 managed_sessions, 0 archive) while preserving LARK_ORIGIN_RECORD_TYPE and live peer-ask token attribution', async () => {
    const dataDir = makeTempDir('workmate-pr2c-untracked-')
    const workDir = makeTempDir('workmate-pr2c-untracked-work-')
    const store = new LarkBridgeStore(dataDir)
    try {
      const { botB } = seedPairBots(store, workDir)
      const eventCtx = createEventBusCtx()
      const disposeHandleSpy = vi.fn(async () => {})
      const attachSessionSpy = vi.fn(async () => {})
      const archiveSessionSpy = vi.fn(async () => true)
      const instrumentAgentSpy = vi.fn()
      const upsertManagedSessionSpy = vi.spyOn(store, 'upsertManagedSession')

      let createdSession: Session | undefined
      const fakeCtx = {
        ...eventCtx,
        agents: {
          create: vi.fn(
            async (opts: {
              sessionId: string
              setup?: (agentCtx: Context | undefined, agent: Agent) => Promise<void>
            }) => {
              const sid = brandString<SessionId>(opts.sessionId)
              const session = Session.create(sid, undefined, {
                version: 4,
                id: sid,
                createdAt: Date.now(),
                cwd: workDir,
                agentPreset: 'codex',
                isSeeded: false,
                delegationDepth: 0,
              })
              createdSession = session
              const agent = { session, status: 'idle' } as unknown as Agent
              await opts.setup?.(undefined, agent)
              return { agent, dispose: disposeHandleSpy }
            },
          ),
          get: () => undefined,
        },
      } as unknown as Context

      const runtimes = {
        resolveAgentLaunch: vi.fn(async () => ({
          isExternal: true,
          provider: 'codex-cli',
          model: 'gpt-demo-pro',
          reasoningEffort: 'medium',
          mountPreset: vi.fn(async () => {}),
        })),
      } as unknown as RuntimeCatalog
      const workspaces = {
        attachSession: attachSessionSpy,
        archiveSession: archiveSessionSpy,
      } as unknown as WorkspaceGrouping

      const coordinator = new SessionCoordinator({
        ctx: fakeCtx,
        dataDir,
        store,
        runtimes,
        workspaces,
        instrumentAgent: instrumentAgentSpy,
        disposeReminderHandle: async () => {},
      })

      const observability = new ObservabilityService({
        ctx: fakeCtx,
        dataDir,
        store,
        startedAtMs: Date.now(),
        listBotStatuses: () => [],
        getTransportDiagnostics: () => undefined,
        listSplitBrainAlerts: () => [],
        getLifecycleStatus: () => ({
          phase: 'running',
          draining: false,
          drained: false,
          activeTurns: [],
          activeTriageCount: 0,
          activeRemindersCount: 0,
          activeDreamingCount: 0,
          totalInFlight: 0,
          persistedPendingTurns: 0,
          pid: process.pid,
          startedAtMs: Date.now(),
        }),
        getConcurrencyStats: () => ({ activeActors: 0, queuedTurns: 0 }),
        getDiagnosticAlerts: () => [],
        getConfiguredScheduleCount: () => 0,
        enableBackgroundTimers: false,
      })
      const uninstallObs = observability.install()
      try {
        const acquired = await coordinator.acquireAgent(
          botB,
          {
            botId: botB.id,
            larkAppId: botB.larkAppId,
            messageId: 'ask_demo_1',
            chatId: 'oc_collab_demo',
            chatType: 'group',
            msgType: 'text',
            senderOpenId: 'ou_alpha_demo',
            senderType: 'bot',
            text: '核查配置',
            rawContent: '{}',
            mentions: [],
            imageKeys: [],
            createTimeMs: Date.now(),
          },
          {
            action: 'agent',
            trigger: 'peer-ask',
            routeKey: 'peer-ask:cli_beta_demo:oc_collab_demo:ask_demo_1',
            replyMode: 'new-topic',
            sessionMode: 'per_message',
            workingDir: workDir,
            workspaceName: 'demo-ws',
            agentPreset: 'codex',
            model: 'gpt-demo-pro',
            reasoningEffort: 'medium',
            turnReminders: [],
            userText: '核查配置',
            promptText: '核查配置',
            useCard: false,
            sendIntermediateMessages: false,
            allowSilentEmptyReply: false,
            autoCloseAfterCompletion: true,
          },
          {
            senderName: 'Alpha',
            ephemeralUntracked: true,
          },
        )

        // Emit live assistant/message with TokenUsage so ObservabilityService attributes it via LARK_ORIGIN_RECORD_TYPE
        const stepEvent = {
          seq: createdSession!.snapshotEvents().length + 1,
          time: Date.now(),
          type: 'assistant/message',
          data: {
            turn: 1,
            usage: { inputTokens: 1200, outputTokens: 300, totalTokens: 1500 },
            message: {
              content: [{ type: 'text', text: '配置正常' }],
              source: { provider: 'codex-cli', model: 'gpt-demo-pro' },
            },
          },
        } as unknown as SessionEvent
        eventCtx.emitSessionEvent(createdSession!, stepEvent)

        await coordinator.disposeEphemeral(
          acquired.sessionId,
          'peer-ask:cli_beta_demo:oc_collab_demo:ask_demo_1',
          { archive: false },
        )

        // 1. Untracked session leaves ZERO workspace, managed_sessions, binding, or archive residue
        expect(attachSessionSpy).not.toHaveBeenCalled()
        expect(archiveSessionSpy).not.toHaveBeenCalled()
        expect(upsertManagedSessionSpy).not.toHaveBeenCalled()
        expect(disposeHandleSpy).toHaveBeenCalledTimes(1)
        expect(store.getManagedSession(acquired.sessionId)).toBeUndefined()
        const managedCount = (
          store.db.prepare('SELECT COUNT(*) AS cnt FROM managed_sessions').get() as { cnt: number }
        ).cnt
        expect(managedCount).toBe(0)
        expect(store.listBindings()).toHaveLength(0)

        // 2. Instrumentation, LARK_ORIGIN_RECORD_TYPE(trigger='peer-ask'), and re-entrant connect-options preserved on real DSH Session
        expect(instrumentAgentSpy).toHaveBeenCalledTimes(1)
        const originData = createdSession!
          .snapshotEvents()
          .map((ev) => extractOriginFromSessionEvent(ev))
          .find((rec) => rec !== null)
        expect(originData).toMatchObject({
          botId: botB.id,
          chatId: 'oc_collab_demo',
          trigger: 'peer-ask',
        })
        const connectOptsRec = createdSession!
          .snapshotEvents()
          .map((ev) => pluginRecordOf(ev))
          .find((rec) => rec?.type === 'plugin:external-agent/connect-options')
        expect(connectOptsRec?.data).toEqual({ allowRetiringBorrow: true })

        // 3. Live ObservabilityService attributed tokens cleanly to trigger='peer-ask'
        const agg = store.queryObservabilityAggregate({ window: '24h', botId: botB.id })
        const peerAskRow = agg.triggers.find((t) => t.trigger === 'peer-ask')
        expect(peerAskRow).toBeDefined()
        expect(peerAskRow?.totalTokens).toBe(1500)
        const usageRow = store.db
          .prepare(
            `SELECT trigger, input_tokens, output_tokens, total_tokens
             FROM telemetry_usage_events
             WHERE session_id = ? AND record_kind = 'llm_step'`,
          )
          .get(acquired.sessionId) as
          | { trigger: string; input_tokens: number; output_tokens: number; total_tokens: number }
          | undefined
        expect(usageRow).toEqual({
          trigger: 'peer-ask',
          input_tokens: 1200,
          output_tokens: 300,
          total_tokens: 1500,
        })
      } finally {
        uninstallObs()
      }
    } finally {
      store.close()
    }
  })
})
