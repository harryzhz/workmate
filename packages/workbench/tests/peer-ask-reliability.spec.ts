import { getEventListeners } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { Session, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  LarkBotConfigSchema,
  buildRouteKey,
  type LarkBotTransport,
} from '@workmate/channel-lark'
import { FeishuApprovalService } from '../src/approval-service.js'
import { FeishuAskUserService } from '../src/ask-user-service.js'
import type { LarkBridgeManager } from '../src/bridge-manager.js'
import { ensureCliAuthEndpoint } from '../src/cli-support.js'
import { createLarkHttpHandler, type ConnectionAdmitter } from '../src/http-api.js'
import { PeerCollabService } from '../src/peer/collab-service.js'
import { PeerCollabError } from '../src/peer/helpers.js'
import { LocalPeerBus, MAX_CONCURRENT_PEER_ASKS } from '../src/peer/local-bus.js'
import {
  RUNTIME_EFFORT_LOOKUP_TIMEOUT_MS,
  createPeerAskBudgetGuard,
  resolvePeerAskReasoningEffort,
} from '../src/peer/peer-ask-budget.js'
import {
  MAX_PEER_ASK_THREAD_MEMORY_CHARS,
  buildPeerAskTargetThreadMemoryReminder,
} from '../src/peer/peer-ask-thread-memory.js'
import { peerRoutes } from '../src/routes/peer.js'
import type { LarkRouteContext } from '../src/routes/router.js'
import { LarkBridgeStore } from '../src/store.js'
import { TurnAbortedError } from '../src/turn-runner.js'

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
    readonly body?: unknown
  },
): Promise<{ readonly status: number; readonly json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const bodyText = opts.body !== undefined ? JSON.stringify(opts.body) : ''
    const req = Readable.from(bodyText ? [bodyText] : []) as unknown as IncomingMessage
    req.method = opts.method
    req.url = opts.url
    req.headers = bodyText ? { 'content-type': 'application/json' } : {}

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

function createEventBusCtx(opts?: {
  readonly liveSessions?: Map<string, Session>
  readonly persistedEvents?: Map<string, readonly SessionEvent[]>
}) {
  const listeners = new Set<(session: Session, event: SessionEvent) => void>()
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const liveSessions = opts?.liveSessions ?? new Map<string, Session>()
  const persistedEvents = opts?.persistedEvents ?? new Map<string, readonly SessionEvent[]>()

  const persistence = {
    open: vi.fn(async (sid: SessionId) => {
      const events = persistedEvents.get(String(sid))
      if (!events) throw new Error('ENOENT')
      return {
        read: async (offset: number, limit: number) => ({
          events: events.slice(offset, offset + limit),
        }),
        close: async () => {},
      }
    }),
  }

  return {
    logger,
    sessions: {
      get: (sid: SessionId) => liveSessions.get(String(sid)),
    },
    get: (key: string) => (key === 'sessionPersistence' ? persistence : undefined),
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
    persistence,
  }
}

function seedTeamBots(store: LarkBridgeStore, workDir: string) {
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
    }),
  )
  store.upsertGroup({
    botId: botA.id,
    chatId: 'oc_team_demo',
    chatName: '协作群',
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
          roleSummary: '复核伙伴',
        },
      ],
    },
  })
  store.upsertGroup({
    botId: botB.id,
    chatId: 'oc_team_demo',
    chatName: '协作群',
    enabled: true,
    collab: {
      enabled: true,
      maxHops: 4,
      peers: [
        {
          openId: 'ou_alpha_demo',
          larkAppId: 'cli_alpha_demo',
          localBotId: 'bot-alpha',
          name: 'Alpha',
          roleSummary: '统筹伙伴',
        },
      ],
    },
  })
  store.upsertSenderProfile({
    botId: botA.id,
    openId: 'ou_human_a',
    unionId: 'on_human_demo',
    name: '林工',
    senderType: 'user',
  })
  store.upsertSenderProfile({
    botId: botB.id,
    openId: 'ou_human_b',
    unionId: 'on_human_demo',
    name: '林工',
    senderType: 'user',
  })
  return { botA, botB }
}

function makeFakeBusDeps(
  store: LarkBridgeStore,
  eventCtx: ReturnType<typeof createEventBusCtx>,
  overrides?: {
    readonly threadAnchor?: string
    readonly rootId?: string
    readonly acquireSessionId?: (bot: { readonly id: string }) => string
    readonly currentAgent?: (bot: { readonly id: string }) => Agent
    readonly extraBots?: readonly {
      readonly botId: string
      readonly larkAppId: string
      readonly name: string
      readonly botOpenId: string
    }[]
    readonly runTurn?: (
      agent: Agent,
      content: readonly { type: string; text?: string }[],
      opts: { signal: AbortSignal; cancelSignal: AbortSignal },
    ) => Promise<string>
  },
) {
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
  const extraTransports = new Map<string, LarkBotTransport>()
  for (const extra of overrides?.extraBots ?? []) {
    extraTransports.set(extra.botId, {
      state: { botOpenId: extra.botOpenId },
      listMessages: vi.fn(async () => []),
      resolveUserSummary: vi.fn(async () => ({ name: 'never' })),
    } as unknown as LarkBotTransport)
  }
  const connections = {
    listBotStatuses: vi.fn(() => [
      {
        botId: 'bot-alpha',
        larkAppId: 'cli_alpha_demo',
        name: 'Alpha',
        enabled: true,
        connected: true,
        botOpenId: 'ou_alpha_demo',
        activeBindings: 1,
      },
      {
        botId: 'bot-beta',
        larkAppId: 'cli_beta_demo',
        name: 'Beta',
        enabled: true,
        connected: true,
        botOpenId: 'ou_beta_demo',
        activeBindings: 0,
      },
      ...(overrides?.extraBots ?? []).map((extra) => ({
        botId: extra.botId,
        larkAppId: extra.larkAppId,
        name: extra.name,
        enabled: true,
        connected: true,
        botOpenId: extra.botOpenId,
        activeBindings: 0,
      })),
    ]),
    getTransport: vi.fn((id: string) =>
      id === 'bot-alpha'
        ? transportA
        : id === 'bot-beta'
          ? transportB
          : extraTransports.get(id),
    ),
    transportFor: vi.fn(
      (b: { id: string }) =>
        extraTransports.get(b.id) ?? (b.id === 'bot-beta' ? transportB : transportA),
    ),
  }
  const ephemeralExecContexts = new Map<string, Record<string, unknown>>()
  const facade = {
    resolveCliSessionIdentity: vi.fn((sid?: string) => ({
      provided: Boolean(sid),
      canonicalSessionId: sid,
    })),
    resolveAgentContext: vi.fn((sid?: string) => {
      const ep = sid ? ephemeralExecContexts.get(sid) : undefined
      if (ep) {
        return {
          bound: true,
          botId: String(ep.botId),
          chatId: String(ep.chatId),
        }
      }
      return {
        bound: true,
        botId: 'bot-alpha',
        chatId: 'oc_team_demo',
      }
    }),
  }
  const anchor = overrides?.threadAnchor ?? 'om_thread_anchor_1'
  const inbound = {
    getExecutingTurnContext: vi.fn((sid: string) => {
      const ep = ephemeralExecContexts.get(sid)
      if (ep) return ep
      if (sid === 'sess_parent_alpha') {
        return {
          botId: 'bot-alpha',
          larkAppId: 'cli_alpha_demo',
          chatId: 'oc_team_demo',
          chatType: 'group',
          trigger: 'mention',
          senderOpenId: 'ou_human_a',
          senderUnionId: 'on_human_demo',
          senderType: 'user',
          senderName: '林工',
          routeKey: buildRouteKey('cli_alpha_demo', 'oc_team_demo', anchor),
          messageId: anchor,
          rootId: overrides?.rootId ?? anchor,
          threadId: anchor.startsWith('omt_') ? anchor : undefined,
          replyMode: 'new-topic',
        }
      }
      return undefined
    }),
    registerEphemeralExecutingContext: vi.fn((sid: string, execCtx: Record<string, unknown>) => {
      ephemeralExecContexts.set(sid, execCtx)
      return () => {
        ephemeralExecContexts.delete(sid)
      }
    }),
    getSessionCancelSignal: vi.fn(() => undefined),
  }
  const acquiredOpts: Array<Record<string, unknown>> = []
  const sessions = {
    acquireAgent: vi.fn(
      async (bot: { readonly id: string }, _m: unknown, _d: unknown, opts?: Record<string, unknown>) => {
        acquiredOpts.push(opts ?? {})
        const sid = overrides?.acquireSessionId?.(bot) ?? 'sess_ephemeral_beta'
        const agent =
          overrides?.currentAgent?.(bot) ?? ({ status: 'running' } as unknown as Agent)
        return { sessionId: sid, agent }
      },
    ),
    disposeEphemeral: vi.fn(async () => {}),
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
    shutdownSignal: new AbortController().signal,
    getFacade: () => facade as never,
    getInbound: () => inbound as never,
    getCollabService: () => collabService,
    ...(overrides?.runTurn ? { runTurn: overrides.runTurn as never } : {}),
  })
  collabService.attachLocalBus(bus)
  return {
    bus,
    collabService,
    inbound,
    sessions,
    acquiredOpts,
    transportA,
    transportB,
  }
}

function emitPartialAnswer(ctx: ReturnType<typeof createEventBusCtx>, session: Session, text: string) {
  ctx.emitSessionEvent(session, {
    seq: 1,
    time: Date.now(),
    type: 'assistant/message',
    data: { turn: 1, message: { content: [{ type: 'text', text }] } },
  } as unknown as SessionEvent)
}

async function exceedToolCap(ctx: ReturnType<typeof createEventBusCtx>, session: Session, signal: AbortSignal) {
  for (let i = 1; i <= 9 && !signal.aborted; i++) {
    const callId = `cap_${i}`
    ctx.emitSessionEvent(session, {
      seq: i * 2,
      time: Date.now(),
      type: 'tool/call',
      data: { callId, name: 'read_file', arguments: '{}' },
    } as unknown as SessionEvent)
    ctx.emitSessionEvent(session, {
      seq: i * 2 + 1,
      time: Date.now(),
      type: 'tool/result',
      data: { message: { toolCallId: callId } },
    } as unknown as SessionEvent)
    // Let the asynchronous steering fallback settle before the next tool call.
    await Promise.resolve()
  }
}

describe('peer ask resource cleanup', () => {
  let store: LarkBridgeStore
  beforeEach(() => {
    store = new LarkBridgeStore(makeTempDir('wm-ask-cleanup-'))
    seedTeamBots(store, makeTempDir('wm-ask-work-'))
    vi.useFakeTimers()
  })
  afterEach(() => store.close())

  function setup(agent?: Agent) {
    const ctx = createEventBusCtx()
    const controller = new AbortController()
    const { signal } = controller
    const runTurn = vi.fn(
      async (_agent: Agent, _content: unknown, _opts: { cancelSignal: AbortSignal }) => 'answer',
    )
    let next = 0
    const { bus, sessions, inbound } = makeFakeBusDeps(store, ctx, {
      acquireSessionId: () => `ephemeral-${++next}`,
      currentAgent: agent ? () => agent : undefined,
      runTurn,
    })
    const ask = (sessionId = 'sess_parent_alpha') =>
      bus.executePeerAsk({ sessionId, to: 'Beta', question: 'check', enforceCliScope: true, signal })
    const assertIdle = () => {
      expect(bus.activeAskCount).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
      expect(getEventListeners(signal, 'abort')).toHaveLength(0)
      expect(ctx.listenerCount()).toBe(0)
      for (let i = 1; i <= next; i++) {
        expect(inbound.getExecutingTurnContext(`ephemeral-${i}`)).toBeUndefined()
      }
    }
    return { ask, assertIdle, bus, controller, ctx, runTurn, sessions, signal }
  }

  const partial = 'sample intermediate answer'
  const cancelled = { ok: false, code: 'peer_ask_cancelled', error: expect.stringContaining('已取消') }
  const timeout = { ok: false, code: 'peer_ask_timeout', toolCalls: 0, error: expect.stringContaining('已超时') }
  const cap = { toolCalls: 9, softBrakeReason: 'tool_limit' }
  const outcomes = [
    ['before', 499, cancelled, 'cancelled'],
    ['cancel', 499, cancelled, 'cancelled'],
    ['failure', 500, { ok: false, code: 'peer_ask_failed', error: 'execution failed' }, 'error'],
    ['timeout', 504, timeout, 'timeout'],
    ['timeout-partial', 504, { ...timeout, partialAnswer: partial, error: expect.stringContaining(partial) }, 'timeout'],
    ['cap', 504, { ...cap, ok: false, code: 'peer_ask_tool_cap_exceeded', error: expect.stringContaining('超出上限') }, 'error'],
    ['cap-partial', 200, { ...cap, ok: true, answer: expect.stringContaining(partial), stoppedByHardToolCap: true }, 'ok'],
  ] as const

  describe.each(outcomes)('peer ask route on %s', (reason, status, payload, eventStatus) => {
    const faults = reason === 'before' ? ['none', 'event'] : ['none', 'anchor', 'event', 'event+cleanup']

    it.each(faults)('preserves the result and releases resources with audit fault: %s', async (fault) => {
      const agent = { status: 'running', isExternalAgent: true, trySteerActiveTurn: async () => 'fallback' }
      const { bus, ctx, controller, sessions, runTurn, assertIdle } = setup(agent as unknown as Agent)
      const started = Promise.withResolvers<AbortSignal>()
      const turn = Promise.withResolvers<string>()
      runTurn.mockImplementationOnce((_agent, _content, { cancelSignal }) => {
        cancelSignal.addEventListener('abort', () => turn.reject(cancelSignal.reason), { once: true })
        started.resolve(cancelSignal)
        return turn.promise
      })
      const unavailable = (): never => {
        throw new Error('private storage details')
      }
      const persist = store.recordPeerCollabEvent.bind(store)
      const write = vi.spyOn(store, 'recordPeerCollabEvent')
      if (fault === 'event') {
        write.mockImplementationOnce((event) => {
          persist(event) // A write can fail after insertion. Never retry the event.
          return unavailable()
        })
      }
      if (fault === 'event+cleanup') {
        write.mockImplementationOnce(unavailable)
        vi.spyOn(store, 'touchCollabTaskSessionActivity').mockImplementationOnce(unavailable)
        vi.spyOn(store, 'markCollabTaskSessionArchived').mockImplementationOnce(unavailable)
      }
      if (reason === 'before') controller.abort()
      const route = peerRoutes.find((item) => item.pattern === '/agent/peer/ask')!
      const result = route.handler({
        manager: { localPeerBus: bus },
        request: {
          sessionId: 'sess_parent_alpha',
          signal: controller.signal,
          body: { to: 'Beta', question: 'sample private question' },
        },
        auth: { isCliAuthenticated: true },
      } as unknown as LarkRouteContext)
      if (reason !== 'before') {
        const cancelSignal = await started.promise
        if (fault === 'anchor') {
          vi.spyOn(store, 'findCollabTaskAnchorBySession').mockImplementationOnce(unavailable)
        }
        const session = { id: 'ephemeral-1' } as unknown as Session
        if (reason.endsWith('-partial')) emitPartialAnswer(ctx, session, partial)
        if (reason.startsWith('cap')) await exceedToolCap(ctx, session, cancelSignal)
        else if (reason.startsWith('timeout')) await vi.advanceTimersByTimeAsync(120_000)
        else if (reason === 'cancel') controller.abort()
        else turn.reject(new Error('execution failed'))
      }
      const response = await result
      expect(response).toMatchObject({ status, payload })
      expect(JSON.stringify(response)).not.toContain('private storage details')
      expect(write).toHaveBeenCalledTimes(fault === 'anchor' ? 0 : 1)
      const recorded = store.listPeerCollabEvents({ kind: 'ask' }).map((event) => event.status)
      expect(recorded).toEqual(fault === 'none' || fault === 'event' ? [eventStatus] : [])
      const logs = JSON.stringify(ctx.logger.warn.mock.calls)
      for (const sensitive of ['sample private question', partial, 'private storage details', 'execution failed']) {
        expect(logs).not.toContain(sensitive)
      }
      const warnings = ctx.logger.warn.mock.calls.filter(([message]) => message.includes('audit failed'))
      const stage = fault === 'anchor' ? 'anchor' : 'event'
      expect(warnings).toEqual(fault === 'none' ? [] : [
        [expect.stringMatching(new RegExp(`^\\[workmate\\]\\[peer-ask\\] audit failed askId=ask_[a-f0-9-]+ stage=${stage}$`))],
      ])
      if (fault === 'event+cleanup') {
        expect(store.touchCollabTaskSessionActivity).toHaveBeenCalledTimes(1)
        expect(store.markCollabTaskSessionArchived).toHaveBeenCalledTimes(1)
      }
      expect(sessions.disposeEphemeral).toHaveBeenCalledTimes(reason === 'before' ? 0 : 1)
      assertIdle()
    })
  })

  it('recovers immediately after repeated parent anchor lookup failures without acquiring a session', async () => {
    const { ask, assertIdle, sessions } = setup()
    const lookup = vi.spyOn(store, 'findCollabTaskAnchorBySession')
    const failure = new Error('anchor unavailable')
    for (let i = 0; i < MAX_CONCURRENT_PEER_ASKS; i++) {
      lookup.mockReturnValueOnce(undefined).mockImplementationOnce(() => { throw failure })
      await expect(ask('unanchored')).rejects.toBe(failure)
    }
    expect(sessions.acquireAgent).not.toHaveBeenCalled()
    expect(sessions.disposeEphemeral).not.toHaveBeenCalled()
    assertIdle()
    await expect(ask('unanchored')).resolves.toMatchObject({ answer: 'answer' })
    expect(sessions.disposeEphemeral).toHaveBeenCalledExactlyOnceWith(
      'ephemeral-1', expect.stringMatching(/^peer-ask:/), { archive: false },
    )
    assertIdle()
  })

  it.each(['touch', 'archive'])('attempts both writes and releases exactly once on %s failure', async (stage) => {
    const { ask, assertIdle, sessions, ctx } = setup()
    const touch = vi.spyOn(store, 'touchCollabTaskSessionActivity')
    const archive = vi.spyOn(store, 'markCollabTaskSessionArchived')
    const failure = new Error('private storage details')
    const write = stage === 'touch' ? touch : archive
    write.mockImplementationOnce(() => { throw failure })
    await expect(ask()).rejects.toBe(failure)
    expect(touch).toHaveBeenCalledTimes(1)
    expect(archive).toHaveBeenCalledTimes(1)
    expect(sessions.disposeEphemeral).toHaveBeenCalledExactlyOnceWith(
      'ephemeral-1', expect.any(String), { archive: false },
    )
    expect(store.listPeerCollabEvents({ kind: 'ask' }).map((e) => e.status)).toEqual(['ok'])
    expect(ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining(stage))
    expect(JSON.stringify(ctx.logger.warn.mock.calls)).not.toContain(failure.message)
    assertIdle()
    // A stale session index would treat this as a nested call back into Beta.
    await expect(ask('ephemeral-1')).resolves.toMatchObject({ answer: 'answer', depth: 1 })
    assertIdle()
  })

  it('preserves the turn failure when both final writes and disposal also fail', async () => {
    const { ask, assertIdle, ctx, runTurn, sessions } = setup()
    runTurn.mockRejectedValueOnce(new Error('execution failed'))
    const failure = new Error('private cleanup details')
    vi.spyOn(store, 'touchCollabTaskSessionActivity').mockImplementationOnce(() => { throw failure })
    vi.spyOn(store, 'markCollabTaskSessionArchived').mockImplementationOnce(() => { throw failure })
    sessions.disposeEphemeral.mockRejectedValueOnce(failure)
    await expect(ask()).rejects.toMatchObject({ code: 'peer_ask_failed', status: 500, message: 'execution failed' })
    expect(sessions.disposeEphemeral).toHaveBeenCalledTimes(1)
    expect(store.listPeerCollabEvents({ kind: 'ask' }).map((e) => e.status)).toEqual(['error'])
    for (const stage of ['touch', 'archive', 'dispose']) {
      expect(ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining(stage))
    }
    expect(JSON.stringify(ctx.logger.warn.mock.calls)).not.toContain(failure.message)
    assertIdle()
  })

  it.each(['cancelled', 'timeout'])('preserves peer_ask_%s despite an archive error', async (reason) => {
    const { ask, assertIdle, controller, runTurn, sessions } = setup()
    const started = Promise.withResolvers<void>()
    runTurn.mockImplementationOnce((_agent, _content, { cancelSignal }) =>
      new Promise<string>((_resolve, reject) => {
        cancelSignal.addEventListener('abort', () => reject(cancelSignal.reason), { once: true })
        started.resolve()
      }),
    )
    vi.spyOn(store, 'markCollabTaskSessionArchived').mockImplementationOnce(() => {
      throw new Error('archive unavailable')
    })
    const result = expect(ask()).rejects.toMatchObject({
      code: `peer_ask_${reason}`,
      status: reason === 'timeout' ? 504 : 499,
    })
    await started.promise
    if (reason === 'timeout') await vi.advanceTimersByTimeAsync(120_000)
    else controller.abort()
    await result
    expect(store.listPeerCollabEvents({ kind: 'ask' }).map((e) => e.status)).toEqual([reason])
    expect(sessions.disposeEphemeral).toHaveBeenCalledTimes(1)
    assertIdle()
  })

  it('leaves a concurrent ask and its cancellation listener intact when another ask fails', async () => {
    const { ask, assertIdle, bus, ctx, runTurn, sessions, signal } = setup()
    const started = Promise.withResolvers<void>()
    const reply = Promise.withResolvers<string>()
    runTurn.mockImplementationOnce(() => {
      started.resolve()
      return reply.promise
    })
    const sibling = ask()
    await started.promise
    const active = bus.listActiveAsks()
    const timers = vi.getTimerCount()
    const listeners = getEventListeners(signal, 'abort')
    try {
      expect(active).toHaveLength(1)
      expect(listeners).toHaveLength(1)
      vi.spyOn(store, 'markCollabTaskSessionArchived').mockImplementationOnce(() => {
        throw new Error('archive unavailable')
      })
      await expect(ask()).rejects.toThrow('archive unavailable')
      expect(bus.listActiveAsks()).toEqual(active)
      expect(vi.getTimerCount()).toBe(timers)
      expect(getEventListeners(signal, 'abort')).toEqual(listeners)
      expect(ctx.listenerCount()).toBe(1)
      expect(sessions.disposeEphemeral).toHaveBeenCalledExactlyOnceWith(
        'ephemeral-2', expect.any(String), { archive: false },
      )
    } finally {
      reply.resolve('sibling answer')
      await expect(sibling).resolves.toMatchObject({ answer: 'sibling answer' })
    }
    assertIdle()
  })
})

describe('PR-2 peer ask reliability, budget guard, thread memory, and human-wait wall-clock pause', () => {
  it('1) rejects deprecated --deep across HTTP API and backend with 400 peer_ask_deep_deprecated', async () => {
    const dataDir = makeTempDir('wm-pr2-deep-')
    const workDir = makeTempDir('wm-pr2-deep-work-')
    const store = new LarkBridgeStore(dataDir)
    try {
      seedTeamBots(store, workDir)
      const eventCtx = createEventBusCtx()
      const { bus, collabService } = makeFakeBusDeps(store, eventCtx)
      const cliAuth = ensureCliAuthEndpoint(dataDir, 'http://127.0.0.1:3999')
      const manager = {
        store,
        localPeerBus: bus,
        peerCollab: collabService,
        cliAuth,
      } as unknown as LarkBridgeManager
      const admitter: ConnectionAdmitter = {
        admit: () => ({ peer: { principal: { kind: 'owner' } } }),
      }
      const handler = createLarkHttpHandler(eventCtx as unknown as Context, admitter, manager)

      const res = await invokeHandler(handler, {
        method: 'POST',
        url: '/api/workmate/agent/peer/ask',
        body: {
          sessionId: 'sess_parent_alpha',
          to: 'Beta',
          question: '请做全仓库 18 步复核',
          deep: true,
        },
      })
      expect(res.status).toBe(400)
      expect(res.json).toMatchObject({
        ok: false,
        code: 'peer_ask_deep_deprecated',
      })
      expect(String(res.json.error)).toContain('workmate peer handoff')
    } finally {
      store.close()
    }
  })

  it('2a) widens cold-state model reasoningEffort lookup timeout to 2,000ms', async () => {
    vi.useFakeTimers()
    expect(RUNTIME_EFFORT_LOOKUP_TIMEOUT_MS).toBe(2_000)

    const slowOkCatalog = {
      getModelReasoningEfforts: vi.fn(
        () =>
          new Promise<readonly string[]>((resolve) => {
            setTimeout(() => resolve(['low', 'medium', 'high', 'xhigh']), 1_200)
          }),
      ),
    }
    const okPromise = resolvePeerAskReasoningEffort({
      runtimes: slowOkCatalog,
      agentPreset: 'codex',
      model: 'gpt-demo-pro',
      currentEffort: 'xhigh',
    })
    await vi.advanceTimersByTimeAsync(1_200)
    expect(await okPromise).toBe('medium')

    const tooSlowCatalog = {
      getModelReasoningEfforts: vi.fn(
        () =>
          new Promise<readonly string[]>((resolve) => {
            setTimeout(() => resolve(['low', 'medium', 'high', 'xhigh']), 2_500)
          }),
      ),
    }
    const timeoutPromise = resolvePeerAskReasoningEffort({
      runtimes: tooSlowCatalog,
      agentPreset: 'codex',
      model: 'gpt-demo-pro',
      currentEffort: 'xhigh',
    })
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await timeoutPromise).toBeUndefined()
  })

  it('2b) PeerAskBudgetGuard defers 75% time_budget during pure reasoning and fires cleanly at tool/result boundary when tools are active', async () => {
    vi.useFakeTimers()
    const eventCtx = createEventBusCtx()
    const fakeAgent = { status: 'running' } as unknown as Agent

    // Case 1: 75% fires when activeToolCallIds.size === 0 -> deferred, zero steer if agent wraps up
    const steerPure = vi.fn(async (_a: Agent, _m: UserMessage) => 'steered' as const)
    const guardPure = createPeerAskBudgetGuard({
      ctx: eventCtx as unknown as Context,
      agent: fakeAgent,
      sessionId: 'sess-pure-reasoning',
      timeoutMs: 10_000,
      maxToolCalls: 6,
      trySteer: steerPure,
    })
    await vi.advanceTimersByTimeAsync(7_500)
    expect(steerPure).not.toHaveBeenCalled()
    expect(guardPure.isDeferredTimeBrakePending()).toBe(true)
    expect(guardPure.hasSoftBrakeTriggered()).toBe(false)

    // Subsequent tool/call after 75% immediately triggers the deferred soft brake once
    const pureSession = { id: 'sess-pure-reasoning' } as unknown as Session
    eventCtx.emitSessionEvent(pureSession, {
      seq: 1,
      time: Date.now(),
      type: 'tool/call',
      data: { message: { toolCallId: 'tc_late_1' }, name: 'read_file' },
    } as unknown as SessionEvent)
    expect(steerPure).toHaveBeenCalledTimes(1)
    expect(guardPure.getSoftBrakeReason()).toBe('time_budget')
    expect(guardPure.isDeferredTimeBrakePending()).toBe(false)
    guardPure.dispose()

    // Case 2: 75% fires while tool is actively executing -> waits for tool/result boundary
    const steerInFlight = vi.fn(async (_a: Agent, _m: UserMessage) => 'steered' as const)
    const guardInFlight = createPeerAskBudgetGuard({
      ctx: eventCtx as unknown as Context,
      agent: fakeAgent,
      sessionId: 'sess-inflight-tool',
      timeoutMs: 10_000,
      maxToolCalls: 6,
      trySteer: steerInFlight,
    })
    const inflightSession = { id: 'sess-inflight-tool' } as unknown as Session
    eventCtx.emitSessionEvent(inflightSession, {
      seq: 1,
      time: Date.now(),
      type: 'tool/call',
      data: { toolCallId: 'tc_busy_1', name: 'read_file' },
    } as unknown as SessionEvent)
    expect(guardInFlight.getActiveToolCallCount()).toBe(1)

    await vi.advanceTimersByTimeAsync(7_500)
    // Still running tool -> must NOT interrupt mid-tool
    expect(steerInFlight).not.toHaveBeenCalled()
    expect(guardInFlight.hasSoftBrakeTriggered()).toBe(false)

    // Tool completes -> fires soft brake cleanly at tool/result boundary
    eventCtx.emitSessionEvent(inflightSession, {
      seq: 2,
      time: Date.now(),
      type: 'tool/result',
      data: { message: { source: { callId: 'tc_busy_1' } } },
    } as unknown as SessionEvent)
    expect(guardInFlight.getActiveToolCallCount()).toBe(0)
    expect(steerInFlight).toHaveBeenCalledTimes(1)
    expect(guardInFlight.getSoftBrakeReason()).toBe('time_budget')
    guardInFlight.dispose()
    expect(eventCtx.listenerCount()).toBe(0)
  })

  it('2c) stops standard ACP (steeringMode=none / fallback) early on hard tool cap (> maxToolCalls + 2) and returns captured partialAnswer', async () => {
    const dataDir = makeTempDir('wm-pr2-hardcap-')
    const workDir = makeTempDir('wm-pr2-hardcap-work-')
    const store = new LarkBridgeStore(dataDir)
    try {
      seedTeamBots(store, workDir)
      const eventCtx = createEventBusCtx()
      const unsupportedSteer = vi.fn(async () => 'fallback' as const)
      const fakeAgent = {
        status: 'running',
        isExternalAgent: true,
        trySteerActiveTurn: unsupportedSteer,
      } as unknown as Agent

      let includePartial = true
      const { bus } = makeFakeBusDeps(store, eventCtx, {
        acquireSessionId: () => (includePartial ? 'sess-acp-cap-partial' : 'sess-acp-cap-empty'),
        currentAgent: () => fakeAgent,
        runTurn: (_agent, _content, opts) =>
          new Promise<string>((_resolve, reject) => {
            const sid = includePartial ? 'sess-acp-cap-partial' : 'sess-acp-cap-empty'
            const fakeSession = { id: sid } as unknown as Session
            const onAbort = () => reject(new TurnAbortedError('user', 'hard tool cap'))
            opts.cancelSignal.addEventListener('abort', onAbort, { once: true })

            if (includePartial) {
              emitPartialAnswer(eventCtx, fakeSession, '已确认鉴权中间件位于 src/http-api.ts:88。')
            }
            void exceedToolCap(eventCtx, fakeSession, opts.cancelSignal).catch(reject)
          }),
      })

      // Case A: partialAnswer captured -> returns PeerAskResult annotated with hard-tool-cap stop notice
      const res = await bus.executePeerAsk({
        sessionId: 'sess_parent_alpha',
        to: 'Beta',
        question: '确认鉴权中间件位置',
        enforceCliScope: true,
      })
      expect(unsupportedSteer).toHaveBeenCalledTimes(1)
      expect(res.stoppedByHardToolCap).toBe(true)
      expect(res.toolCalls).toBe(9)
      expect(res.softBrakeReason).toBe('tool_limit')
      expect(res.answer).toContain('已确认鉴权中间件位于 src/http-api.ts:88。')
      expect(res.answer).toContain('提前止损')
      expect(res.answer).toContain('workmate peer handoff')

      // Case B: NO partialAnswer captured -> throws 504 peer_ask_tool_cap_exceeded with diagnostics
      includePartial = false
      await expect(
        bus.executePeerAsk({
          sessionId: 'sess_parent_alpha',
          to: 'Beta',
          question: '无中间输出的超步止损',
          enforceCliScope: true,
        }),
      ).rejects.toMatchObject({
        code: 'peer_ask_tool_cap_exceeded',
        status: 504,
        softBrakeReason: 'tool_limit',
        toolCalls: 9,
      })
    } finally {
      store.close()
    }
  })

  it('4) injects target bot own recent 1~2 turns summary (<= 1,500 chars, 0 Feishu HTTP) and strictly isolates cross-chat / cross-bot / cross-thread sessions', async () => {
    const dataDir = makeTempDir('wm-pr2-thread-mem-')
    const workDir = makeTempDir('wm-pr2-thread-mem-work-')
    const store = new LarkBridgeStore(dataDir)
    try {
      const { botA, botB } = seedTeamBots(store, workDir)
      const now = Date.now()
      const threadAnchor = 'omt_target_thread_1'
      const betaSessionId = 'session-beta-thread-1'
      const otherChatSessionId = 'session-beta-other-chat'
      const alphaSessionId = 'session-alpha-same-thread'
      const otherThreadSessionId = 'session-beta-other-thread'

      // Seed target bot's own session in target chat + thread
      store.upsertBinding({
        routeKey: buildRouteKey(botB.larkAppId, 'oc_team_demo', threadAnchor),
        botId: botB.id,
        chatId: 'oc_team_demo',
        chatType: 'group',
        trigger: 'mention',
        sessionId: betaSessionId,
        workingDir: workDir,
        workspaceName: 'demo',
        createdAtMs: now - 10_000,
        lastActivityMs: now - 1_000,
      })
      // Seed cross-chat & cross-bot & cross-thread sessions that MUST NEVER leak
      store.upsertBinding({
        routeKey: buildRouteKey(botB.larkAppId, 'oc_secret_other_chat', threadAnchor),
        botId: botB.id,
        chatId: 'oc_secret_other_chat',
        chatType: 'group',
        trigger: 'mention',
        sessionId: otherChatSessionId,
        workingDir: workDir,
        workspaceName: 'secret',
        createdAtMs: now - 5_000,
        lastActivityMs: now,
      })
      store.upsertBinding({
        routeKey: buildRouteKey(botA.larkAppId, 'oc_team_demo', threadAnchor),
        botId: botA.id,
        chatId: 'oc_team_demo',
        chatType: 'group',
        trigger: 'mention',
        sessionId: alphaSessionId,
        workingDir: workDir,
        workspaceName: 'demo',
        createdAtMs: now - 5_000,
        lastActivityMs: now,
      })
      store.upsertBinding({
        routeKey: buildRouteKey(botB.larkAppId, 'oc_team_demo', 'omt_unrelated_thread'),
        botId: botB.id,
        chatId: 'oc_team_demo',
        chatType: 'group',
        trigger: 'mention',
        sessionId: otherThreadSessionId,
        workingDir: workDir,
        workspaceName: 'demo',
        createdAtMs: now - 5_000,
        lastActivityMs: now,
      })

      const betaEvents: SessionEvent[] = [
        {
          seq: 1,
          time: now - 9_000,
          type: 'user/message',
          data: {
            content: [
              {
                type: 'text',
                text: '<system_reminder>大量系统模板不应进入摘要</system_reminder>\n<user_message>第1轮旧任务</user_message>',
              },
            ],
          },
        } as unknown as SessionEvent,
        {
          seq: 2,
          time: now - 8_000,
          type: 'assistant/message',
          data: { message: { content: [{ type: 'text', text: '旧第1轮结论_SHOULD_DROP' }] } },
        } as unknown as SessionEvent,
        {
          seq: 3,
          time: now - 7_000,
          type: 'user/message',
          data: { content: [{ type: 'text', text: '请复核 PR #159 的恢复逻辑' }] },
        } as unknown as SessionEvent,
        {
          seq: 4,
          time: now - 6_500,
          type: 'tool/result',
          data: {
            message: {
              toolCallId: 'big_tool',
              content: [{ type: 'text', text: `HUGE_TOOL_OUTPUT_${'x'.repeat(4000)}` }],
            },
          },
        } as unknown as SessionEvent,
        {
          seq: 5,
          time: now - 6_000,
          type: 'assistant/message',
          data: {
            message: {
              content: [{ type: 'text', text: '已完成复核：PR #159 仅剩 1 处 P1（resolveConcurrencyKey）。' }],
            },
          },
        } as unknown as SessionEvent,
        {
          seq: 6,
          time: now - 5_000,
          type: 'user/message',
          data: { content: [{ type: 'text', text: '请把审查报告写到 .workmate/tmp/review.md' }] },
        } as unknown as SessionEvent,
        {
          seq: 7,
          time: now - 4_500,
          type: 'assistant/message',
          data: {
            interrupted: true,
            message: { content: [{ type: 'text', text: 'INTERRUPTED_FRAGMENT_NEVER_SHOW' }] },
          },
        } as unknown as SessionEvent,
        {
          seq: 8,
          time: now - 4_000,
          type: 'assistant/message',
          data: {
            message: {
              content: [{ type: 'text', text: '<no_reply/>' }],
            },
          },
        } as unknown as SessionEvent,
        {
          seq: 9,
          time: now - 3_000,
          type: 'assistant/message',
          data: {
            message: {
              content: [
                {
                  type: 'text',
                  text: `审查报告已写入 .workmate/tmp/review.md，3981 隔离 E2E 全绿。${'补充细节'.repeat(400)}`,
                },
              ],
            },
          },
        } as unknown as SessionEvent,
      ]

      const persistedEvents = new Map<string, readonly SessionEvent[]>([
        [betaSessionId, betaEvents],
        [
          otherChatSessionId,
          [
            {
              seq: 1,
              time: now,
              type: 'assistant/message',
              data: { message: { content: [{ type: 'text', text: 'CROSS_CHAT_SECRET_LEAK' }] } },
            } as unknown as SessionEvent,
          ],
        ],
        [
          alphaSessionId,
          [
            {
              seq: 1,
              time: now,
              type: 'assistant/message',
              data: { message: { content: [{ type: 'text', text: 'CROSS_BOT_ALPHA_LEAK' }] } },
            } as unknown as SessionEvent,
          ],
        ],
        [
          otherThreadSessionId,
          [
            {
              seq: 1,
              time: now,
              type: 'assistant/message',
              data: { message: { content: [{ type: 'text', text: 'CROSS_THREAD_LEAK' }] } },
            } as unknown as SessionEvent,
          ],
        ],
      ])
      const eventCtx = createEventBusCtx({ persistedEvents })

      // Execute full peer ask and verify prompt injection + allowRetiringBorrow + zero Feishu HTTP
      const capturedPrompts: string[] = []
      const { bus, acquiredOpts, transportA, transportB } = makeFakeBusDeps(store, eventCtx, {
        threadAnchor,
        runTurn: async (_agent, content) => {
          capturedPrompts.push(content.map((b) => b.text ?? '').join('\n'))
          return '收到，报告在 .workmate/tmp/review.md。'
        },
      })

      const res = await bus.executePeerAsk({
        sessionId: 'sess_parent_alpha',
        to: 'Beta',
        question: '刚才的复核结论和报告路径是什么？',
        enforceCliScope: true,
      })
      expect(res.answer).toContain('.workmate/tmp/review.md')
      expect(transportA.listMessages).not.toHaveBeenCalled()
      expect(transportB.listMessages).not.toHaveBeenCalled()
      expect(acquiredOpts[0]).toMatchObject({
        ephemeralUntracked: true,
        allowRetiringBorrow: true,
      })

      const prompt = capturedPrompts[0]!
      const match = prompt.match(/<target_thread_memory[\s\S]*?<\/target_thread_memory>/)
      expect(match).not.toBeNull()
      const block = match![0]
      expect(block.length).toBeLessThanOrEqual(MAX_PEER_ASK_THREAD_MEMORY_CHARS)
      expect(block).toContain(`session_id="${betaSessionId}"`)
      expect(block).toContain('PR #159 仅剩 1 处 P1')
      expect(block).toContain('.workmate/tmp/review.md')
      expect(block).not.toContain('旧第1轮结论_SHOULD_DROP')
      expect(block).not.toContain('HUGE_TOOL_OUTPUT_')
      expect(block).not.toContain('INTERRUPTED_FRAGMENT_NEVER_SHOW')
      expect(block).not.toContain('大量系统模板不应进入摘要')
      expect(block).not.toContain('CROSS_CHAT_SECRET_LEAK')
      expect(block).not.toContain('CROSS_BOT_ALPHA_LEAK')
      expect(block).not.toContain('CROSS_THREAD_LEAK')

      // Negative isolation: same anchor in another chat that Beta never spoke in MUST return undefined
      const isolatedCrossChat = await buildPeerAskTargetThreadMemoryReminder({
        ctx: eventCtx as unknown as Context,
        store,
        targetBot: botB,
        chatId: 'oc_empty_third_chat',
        threadAnchors: new Set([threadAnchor]),
      })
      expect(isolatedCrossChat).toBeUndefined()

      // Negative isolation: different thread anchor in same chat MUST NOT read otherThreadSessionId or alphaSessionId
      const isolatedCrossThread = await buildPeerAskTargetThreadMemoryReminder({
        ctx: eventCtx as unknown as Context,
        store,
        targetBot: botB,
        chatId: 'oc_team_demo',
        threadAnchors: new Set(['omt_brand_new_thread']),
      })
      expect(isolatedCrossThread).toBeUndefined()

      // Fallback via collab_task_sessions when binding has been unbound (strictly botId + chatId)
      store.deleteBinding(buildRouteKey(botB.larkAppId, 'oc_team_demo', threadAnchor))
      store.upsertCollabTaskSession({
        chatId: 'oc_team_demo',
        taskAnchor: threadAnchor,
        threadId: threadAnchor,
        sessionId: betaSessionId,
        botId: botB.id,
        roleKind: 'member',
        sessionScope: 'thread',
        agentPreset: 'codex',
        firstTurnAtMs: now - 10_000,
        lastActivityMs: now - 1_000,
      })
      // Also insert a newer peer_ask stub that MUST be skipped
      store.upsertCollabTaskSession({
        chatId: 'oc_team_demo',
        taskAnchor: threadAnchor,
        threadId: threadAnchor,
        sessionId: 'sess-ephemeral-stub-newer',
        botId: botB.id,
        roleKind: 'peer_ask',
        sessionScope: 'per_message',
        agentPreset: 'codex',
        firstTurnAtMs: now - 500,
        lastActivityMs: now,
      })
      const viaCollab = await buildPeerAskTargetThreadMemoryReminder({
        ctx: eventCtx as unknown as Context,
        store,
        targetBot: botB,
        chatId: 'oc_team_demo',
        threadAnchors: new Set([threadAnchor]),
      })
      expect(viaCollab).toContain(`session_id="${betaSessionId}"`)
      expect(viaCollab).toContain('PR #159 仅剩 1 处 P1')
    } finally {
      store.close()
    }
  })

  it('5) pauses peer ask wall-clock & 75% soft-brake timers during Feishu human approval and ask-user wait, then resumes with remaining budget', async () => {
    vi.useFakeTimers()
    const dataDir = makeTempDir('wm-pr2-human-wait-')
    const workDir = makeTempDir('wm-pr2-human-wait-work-')
    const store = new LarkBridgeStore(dataDir)
    try {
      seedTeamBots(store, workDir)
      const eventCtx = createEventBusCtx()
      const steerSpy = vi.fn(async (_msg: UserMessage) => 'steered' as const)
      const fakeAgent = {
        status: 'running',
        trySteerActiveTurn: steerSpy,
      } as unknown as Agent

      let resolveTurn!: (reply: string) => void
      let activeSessionId = ''
      let capturedCancelSignal!: AbortSignal
      const { bus, inbound } = makeFakeBusDeps(store, eventCtx, {
        acquireSessionId: () => 'sess_ephemeral_approval',
        currentAgent: () => fakeAgent,
        runTurn: (_agent, _content, opts) => {
          activeSessionId = 'sess_ephemeral_approval'
          capturedCancelSignal = opts.cancelSignal
          return new Promise<string>((resolve, reject) => {
            resolveTurn = resolve
            opts.cancelSignal.addEventListener(
              'abort',
              () => reject(new TurnAbortedError('user', 'timeout')),
              { once: true },
            )
          })
        },
      })

      // Wire real FeishuApprovalService & FeishuAskUserService via onHumanWaitChanged (same as bridge-manager.ts)
      const interactiveHost = {
        ctx: eventCtx as unknown as Context,
        store,
        sessionWebUrl: () => undefined,
        getExecutingTurnContext: (sid: string) => inbound.getExecutingTurnContext(sid) as never,
        sendOriginCard: vi.fn(async () => ({ messageId: 'om_card_1' })),
        patchOriginCard: vi.fn(async () => {}),
        onHumanWaitChanged: (ev: {
          readonly sessionId: string
          readonly interactionId: string
          readonly waiting: boolean
        }) => {
          if (ev.waiting) bus.beginSessionHumanWait(ev.sessionId, ev.interactionId)
          else bus.endSessionHumanWait(ev.sessionId, ev.interactionId)
        },
      }
      const approvals = new FeishuApprovalService(interactiveHost)
      const questions = new FeishuAskUserService(interactiveHost)

      try {
        const askPromise = bus.executePeerAsk({
          sessionId: 'sess_parent_alpha',
          to: 'Beta',
          question: '执行需审批的核查命令',
          timeoutMs: 10_000,
          enforceCliScope: true,
        })

        // Wait until runTurn is entered
        await vi.advanceTimersByTimeAsync(10)
        expect(activeSessionId).toBe('sess_ephemeral_approval')

        // Emit an active tool call so 75% soft brake would arm if wall clock wasn't paused
        const fakeSession = { id: activeSessionId } as unknown as Session
        eventCtx.emitSessionEvent(fakeSession, {
          seq: 1,
          time: Date.now(),
          type: 'tool/call',
          data: { callId: 'c_appr_1', name: 'run_command', arguments: '{}' },
        } as unknown as SessionEvent)

        // Advance 3,990ms (total active = 4,000ms out of 10,000ms)
        await vi.advanceTimersByTimeAsync(3_990)
        expect(capturedCancelSignal.aborted).toBe(false)

        // Trigger real human approval card for this ephemeral peer-ask session
        const approvalPromise = approvals.requestForSession({
          sessionId: activeSessionId,
          toolName: 'run_command',
          reason: '需要确认只读诊断命令',
          timeoutMs: 300_000,
        })
        await Promise.resolve()
        const pendingApproval = approvals.listPending()[0]
        expect(pendingApproval?.sessionId).toBe(activeSessionId)

        // Human takes 90 seconds (9x the 10s peer ask timeout!) to click allow
        await vi.advanceTimersByTimeAsync(90_000)
        expect(capturedCancelSignal.aborted).toBe(false)
        expect(steerSpy).not.toHaveBeenCalled()

        // Human approves -> wall clock resumes with remaining 6,000ms (3,500ms left to 75% brake)
        const decided = approvals.decideFromOwnerWeb(pendingApproval!.id, 'allow_once', '林工')
        expect(decided.ok).toBe(true)
        const approvalOutcome = await approvalPromise
        expect(approvalOutcome.outcome).toBe('allowed-once')

        // Also verify ask-user card pauses wall clock for another 45s
        const questionPromise = questions.requestForSession({
          sessionId: activeSessionId,
          questions: [
            {
              id: 'q1',
              question: '确认查询范围？',
              options: [{ label: '仅本模块', value: 'mod' }],
            },
          ],
          timeoutMs: 300_000,
        })
        await Promise.resolve()
        const pendingQuestion = questions.listPending()[0]
        expect(pendingQuestion?.sessionId).toBe(activeSessionId)

        await vi.advanceTimersByTimeAsync(45_000)
        expect(capturedCancelSignal.aborted).toBe(false)
        expect(steerSpy).not.toHaveBeenCalled()

        const answered = questions.answerFromOwnerWeb(
          pendingQuestion!.id,
          { answers: [{ id: 'q1', selected: ['mod'] }] },
          '林工',
        )
        expect(answered.ok).toBe(true)
        await questionPromise

        // Advance 3,499ms (total active = 7,499ms) -> still NOT timed out & no 75% brake
        await vi.advanceTimersByTimeAsync(3_499)
        expect(capturedCancelSignal.aborted).toBe(false)
        expect(steerSpy).not.toHaveBeenCalled()

        // Advance +1ms (active = 7,500ms) while tool c_appr_1 is still active, then emit tool/result -> 75% soft brake fires cleanly!
        await vi.advanceTimersByTimeAsync(1)
        expect(steerSpy).not.toHaveBeenCalled()
        eventCtx.emitSessionEvent(fakeSession, {
          seq: 2,
          time: Date.now(),
          type: 'tool/result',
          data: { message: { toolCallId: 'c_appr_1' } },
        } as unknown as SessionEvent)
        expect(steerSpy).toHaveBeenCalledTimes(1)

        // Agent returns conclusion cleanly within remaining 2,500ms!
        resolveTurn('已获审批并完成只读核查：状态正常。')
        const result = await askPromise
        expect(result.answer).toBe('已获审批并完成只读核查：状态正常。')
      } finally {
        approvals.dispose()
        questions.dispose()
      }
    } finally {
      store.close()
    }
  })

  it('6) unwinds unsettled human-wait locks to ancestor peer ask when nested child peer ask exits early before settlePending', async () => {
    vi.useFakeTimers()
    const dataDir = makeTempDir('wm-pr2-nested-wait-')
    const workDir = makeTempDir('wm-pr2-nested-wait-work-')
    const store = new LarkBridgeStore(dataDir)
    try {
      const { botB } = seedTeamBots(store, workDir)
      const botC = store.upsertBot(
        LarkBotConfigSchema.parse({
          id: 'bot-gamma',
          name: 'Gamma',
          larkAppId: 'cli_gamma_demo',
          larkAppSecret: 'sec_gamma',
          defaultWorkingDir: workDir,
          groupAccessMode: 'all_joined',
          agentPreset: 'codex',
          model: 'gpt-demo-pro',
          reasoningEffort: 'xhigh',
        }),
      )
      store.upsertGroup({
        botId: botB.id,
        chatId: 'oc_team_demo',
        chatName: '协作群',
        enabled: true,
        collab: {
          enabled: true,
          maxHops: 4,
          peers: [
            {
              openId: 'ou_alpha_demo',
              larkAppId: 'cli_alpha_demo',
              localBotId: 'bot-alpha',
              name: 'Alpha',
              roleSummary: '统筹伙伴',
            },
            {
              openId: 'ou_gamma_demo',
              larkAppId: 'cli_gamma_demo',
              localBotId: 'bot-gamma',
              name: 'Gamma',
              roleSummary: '执行伙伴',
            },
          ],
        },
      })
      store.upsertGroup({
        botId: botC.id,
        chatId: 'oc_team_demo',
        chatName: '协作群',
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
              roleSummary: '复核伙伴',
            },
          ],
        },
      })
      store.upsertSenderProfile({
        botId: botC.id,
        openId: 'ou_human_c',
        unionId: 'on_human_demo',
        name: '林工',
        senderType: 'user',
      })

      const eventCtx = createEventBusCtx()
      const steerSpyA = vi.fn(async (_msg: UserMessage) => 'steered' as const)
      const steerSpyB = vi.fn(async (_msg: UserMessage) => 'steered' as const)
      const agentA = {
        id: 'agent-a',
        status: 'running',
        trySteerActiveTurn: steerSpyA,
      } as unknown as Agent
      const agentB = {
        id: 'agent-b',
        status: 'running',
        trySteerActiveTurn: steerSpyB,
      } as unknown as Agent

      let cancelSignalA!: AbortSignal
      let cancelSignalB!: AbortSignal
      const { bus, inbound } = makeFakeBusDeps(store, eventCtx, {
        extraBots: [
          {
            botId: 'bot-gamma',
            larkAppId: 'cli_gamma_demo',
            name: 'Gamma',
            botOpenId: 'ou_gamma_demo',
          },
        ],
        acquireSessionId: (bot) =>
          bot.id === 'bot-gamma' ? 'sess_nested_gamma_b' : 'sess_nested_beta_a',
        currentAgent: (bot) => (bot.id === 'bot-gamma' ? agentB : agentA),
        runTurn: (agent, _content, opts) =>
          new Promise<string>((_resolve, reject) => {
            if (agent === agentA) {
              cancelSignalA = opts.cancelSignal
            } else {
              cancelSignalB = opts.cancelSignal
            }
            opts.cancelSignal.addEventListener(
              'abort',
              () => reject(new TurnAbortedError('user', 'aborted')),
              { once: true },
            )
          }),
      })

      const interactiveHost = {
        ctx: eventCtx as unknown as Context,
        store,
        sessionWebUrl: () => undefined,
        getExecutingTurnContext: (sid: string) => inbound.getExecutingTurnContext(sid) as never,
        sendOriginCard: vi.fn(async () => ({ messageId: 'om_card_nested' })),
        patchOriginCard: vi.fn(async () => {}),
        onHumanWaitChanged: (ev: {
          readonly sessionId: string
          readonly interactionId: string
          readonly waiting: boolean
        }) => {
          if (ev.waiting) bus.beginSessionHumanWait(ev.sessionId, ev.interactionId)
          else bus.endSessionHumanWait(ev.sessionId, ev.interactionId)
        },
      }
      const approvals = new FeishuApprovalService(interactiveHost)

      try {
        // Outer peer ask A (parent -> Beta, 10s wall-clock budget)
        const askAPromise = bus.executePeerAsk({
          sessionId: 'sess_parent_alpha',
          to: 'Beta',
          question: '检查嵌套委派状态',
          timeoutMs: 10_000,
          enforceCliScope: true,
        })
        const askAResultPromise = askAPromise.then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        )

        // Advance 2,000ms on A (remaining wall clock = 8,000ms, remaining to 75% soft brake = 5,500ms)
        await vi.advanceTimersByTimeAsync(2_000)
        expect(cancelSignalA.aborted).toBe(false)

        // Mark an in-flight tool on A so A's 75% soft brake arms cleanly on tool/result
        const sessionA = { id: 'sess_nested_beta_a' } as unknown as Session
        eventCtx.emitSessionEvent(sessionA, {
          seq: 1,
          time: Date.now(),
          type: 'tool/call',
          data: { callId: 'c_nested_a', name: 'peer_ask', arguments: '{}' },
        } as unknown as SessionEvent)

        // Nested child peer ask B (Beta -> Gamma)
        const childAbort = new AbortController()
        const askBPromise = bus.executePeerAsk({
          sessionId: 'sess_nested_beta_a',
          to: 'Gamma',
          question: '执行需人类审批的只读诊断',
          timeoutMs: 10_000,
          signal: childAbort.signal,
          enforceCliScope: true,
        })
        const askBResultPromise = askBPromise.then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        )

        await vi.advanceTimersByTimeAsync(10)
        expect(cancelSignalB.aborted).toBe(false)

        // B triggers human approval card -> pauses BOTH B and ancestor A
        const approvalPromise = approvals.requestForSession({
          sessionId: 'sess_nested_gamma_b',
          toolName: 'run_command',
          reason: '嵌套审批测试',
          timeoutMs: 300_000,
        })
        await Promise.resolve()
        const pendingApproval = approvals.listPending()[0]
        expect(pendingApproval?.sessionId).toBe('sess_nested_gamma_b')

        // While paused for 60s (6x budget), neither A nor B may time out or fire 75% soft brake
        await vi.advanceTimersByTimeAsync(60_000)
        expect(cancelSignalA.aborted).toBe(false)
        expect(cancelSignalB.aborted).toBe(false)
        expect(steerSpyA).not.toHaveBeenCalled()
        expect(steerSpyB).not.toHaveBeenCalled()

        // Cancel B BEFORE settlePending fires: B exits `finally` synchronously while approval is still pending
        childAbort.abort(new TurnAbortedError('user', 'cancel nested child'))
        const bOutcome = await askBResultPromise
        expect(bOutcome.ok).toBe(false)
        if (!bOutcome.ok) {
          expect(bOutcome.error).toMatchObject({
            code: 'peer_ask_cancelled',
            status: 499,
          })
        }

        // Advance 1,000ms BEFORE settlePending fires to prove A's wall clock resumed immediately in B's finally
        await vi.advanceTimersByTimeAsync(1_000)
        expect(cancelSignalA.aborted).toBe(false)
        expect(steerSpyA).not.toHaveBeenCalled()

        // Now simulate late asynchronous settlePending & duplicate endSessionHumanWait calls (must be idempotent)
        const decided = approvals.decideFromOwnerWeb(pendingApproval!.id, 'deny', '林工')
        expect(decided.ok).toBe(true)
        await approvalPromise
        bus.endSessionHumanWait('sess_nested_gamma_b', pendingApproval!.id)
        bus.endSessionHumanWait('sess_nested_beta_a', pendingApproval!.id)

        // Outer A had 2,010ms + 1,000ms = 3,010ms active -> 4,490ms left to 75% brake (7,500ms)
        await vi.advanceTimersByTimeAsync(4_489)
        expect(cancelSignalA.aborted).toBe(false)
        expect(steerSpyA).not.toHaveBeenCalled()

        // At 75% elapsed (7,500ms active), completing A's in-flight tool fires A's 75% soft brake cleanly
        await vi.advanceTimersByTimeAsync(1)
        eventCtx.emitSessionEvent(sessionA, {
          seq: 2,
          time: Date.now(),
          type: 'tool/result',
          data: { message: { toolCallId: 'c_nested_a' } },
        } as unknown as SessionEvent)
        expect(steerSpyA).toHaveBeenCalledTimes(1)
        expect(cancelSignalA.aborted).toBe(false)

        // Advancing remaining 2,500ms triggers A's wall-clock timeout cleanly (never permanently hung!)
        await vi.advanceTimersByTimeAsync(2_500)
        const aOutcome = await askAResultPromise
        expect(aOutcome.ok).toBe(false)
        if (!aOutcome.ok) {
          expect(aOutcome.error).toMatchObject({
            code: 'peer_ask_timeout',
            status: 504,
          })
        }
      } finally {
        approvals.dispose()
      }
    } finally {
      store.close()
    }
  })
})
