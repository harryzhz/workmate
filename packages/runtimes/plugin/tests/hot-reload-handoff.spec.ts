import { Context } from '@deepseek-ai/cordis'
import type {
  Agent,
  AgentFactory,
  ModelSelectionProjectionState,
} from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type {
  AcpCatalogSnapshot,
  AcpPromptBlock,
  AcpRuntimeOptions,
  AcpSessionHandle,
  AcpStartOptions,
  AcpTurnHandlers,
  AcpTurnResult,
} from '@workmate/runtime-acp'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@deepseek-ai/dsh-session')>()
  return {
    ...actual,
    appendPluginRecord: (session: Session, type: string, data: unknown) =>
      (
        session as unknown as {
          append: (t: string, d: unknown, opts?: { ignorable?: boolean }) => unknown
        }
      ).append(type, data, { ignorable: true }),
    interruptedTurnClosers: () => [],
    SessionPreparation: {
      create<T>(session: T) {
        return {
          session,
          [Symbol.dispose]() {},
        }
      },
    },
  }
})

import {
  createExternalAgentRouter,
  type CapturedAgentLoop,
} from '../src/agent-loop-bridge.js'
import {
  resetGlobalRuntimeHandoffForTest,
  stashAcpPoolForHotReload,
} from '../src/runtime-handoff.js'
import { AcpRuntimePool, type AcpPoolClientLike } from '../src/runtime/acp-pool.js'
import { createAcpRuntime } from '../src/runtime/acp-runtime.js'
import { resolveRuntimeSpecs } from '../src/runtime/config.js'
import { ExternalRuntimeRegistry } from '../src/runtime/registry.js'

afterEach(async () => {
  await resetGlobalRuntimeHandoffForTest()
})

interface FakeSessionRecord {
  readonly session: Session
  readonly events: SessionEvent[]
  readonly modelState: {
    lastUsed: ModelSelectionProjectionState['lastUsed']
    pending: ModelSelectionProjectionState['pending']
  }
  readonly inboxState: { 'next-turn': unknown[]; 'next-step': unknown[] }
}

function createFakeSessionRecord(
  id: SessionId,
  header: { cwd?: string; agentPreset?: string },
): FakeSessionRecord {
  const events: SessionEvent[] = []
  let seq = 0
  const modelState: FakeSessionRecord['modelState'] = { lastUsed: null, pending: null }
  const inboxState: FakeSessionRecord['inboxState'] = { 'next-turn': [], 'next-step': [] }

  const fold = (ev: { type?: string; data?: Record<string, unknown> }) => {
    if (ev.type === 'agent/inbox/spliced' && ev.data) {
      const target = ev.data.target as 'next-turn' | 'next-step'
      const start = Number(ev.data.start ?? 0)
      const removedCount = Number(ev.data.removedCount ?? 0)
      const inserted = Array.isArray(ev.data.inserted) ? ev.data.inserted : []
      inboxState[target].splice(start, removedCount, ...inserted)
    }
  }

  const session = {
    id,
    header: { cwd: header.cwd ?? '/tmp', ...(header.agentPreset ? { agentPreset: header.agentPreset } : {}) },
    inheritedEventCount: 0,
    append(type: string, data: unknown, opts?: { ignorable?: boolean }) {
      const ev = {
        type,
        seq: seq++,
        time: Date.now(),
        data,
        ...(opts?.ignorable ? { ignorable: true } : {}),
      } as unknown as SessionEvent
      events.push(ev)
      fold(ev as unknown as { type?: string; data?: Record<string, unknown> })
      return ev
    },
    snapshotEvents(offset = 0) {
      return events.slice(Number(offset))
    },
  } as unknown as Session

  return { session, events, modelState, inboxState }
}

function createRealCordisHost() {
  const liveAgents = new Map<string, Agent>()
  const liveSessions = new Map<string, Session>()
  const sessionRecords = new Map<string, FakeSessionRecord>()
  const warnLogs: string[] = []

  const rootCtx = new Context()
  const agentsSvc = {
    get: (id: SessionId) => liveAgents.get(id),
    enter(agent: Agent) {
      if (liveAgents.has(agent.id)) throw new Error(`agent "${agent.id}" already registered`)
      liveAgents.set(agent.id, agent)
      return () => {
        if (liveAgents.get(agent.id) === agent) liveAgents.delete(agent.id)
      }
    },
    async announce() {},
    turnBoundaryOf: () => ({ lastTurn: 0, openTurnStartSeq: null }),
  }
  const sessionsSvc = {
    get: (id: SessionId) => liveSessions.get(id),
    prepare(id: SessionId, opts: { meta?: { cwd?: string; agentPreset?: string } }) {
      const rec = createFakeSessionRecord(id, opts.meta ?? {})
      sessionRecords.set(id, rec)
      return rec.session
    },
    enter(session: Session) {
      liveSessions.set(session.id, session)
      return () => {
        if (liveSessions.get(session.id) === session) liveSessions.delete(session.id)
      }
    },
    announce() {},
  }
  const loggerWarnSpy = vi.spyOn(rootCtx.logger, 'warn').mockImplementation((...args: unknown[]) => {
    warnLogs.push(args.map((a) => String(a)).join(' '))
  })
  void loggerWarnSpy

  rootCtx.provide('agents' as never, agentsSvc as never)
  rootCtx.provide('sessions' as never, sessionsSvc as never)

  const captured: CapturedAgentLoop = {
    nativeFactory: {
      createAgent: vi.fn(),
      resume: vi.fn(),
    } as unknown as AgentFactory,
    modelProjection: {
      readerFor: (s: Session) => () => sessionRecords.get(s.id)!.modelState,
    } as unknown as CapturedAgentLoop['modelProjection'],
    inboxProjection: {
      readerFor: (s: Session) => () => sessionRecords.get(s.id)!.inboxState,
    } as unknown as CapturedAgentLoop['inboxProjection'],
  }

  return { rootCtx, liveAgents, liveSessions, sessionRecords, captured, warnLogs }
}

function createFakePooledClient(
  onTurn: (
    sid: string,
    prompt: readonly AcpPromptBlock[],
    handlers: AcpTurnHandlers,
    signal: AbortSignal,
  ) => Promise<AcpTurnResult>,
) {
  let activeSessionCount = 0
  let inFlightTurnCount = 0
  let closed = false
  let sessionSeq = 0

  const client: AcpPoolClientLike = {
    get isConnected() {
      return !closed
    },
    get activeSessionCount() {
      return activeSessionCount
    },
    get inFlightTurnCount() {
      return inFlightTurnCount
    },
    get cachedCatalog(): AcpCatalogSnapshot {
      return { models: [{ id: 'gemini-4-neon', name: 'Gemini 4' }], currentModelId: 'gemini-4-neon' }
    },
    async openSession(startOptions?: AcpStartOptions): Promise<AcpSessionHandle> {
      const sid = startOptions?.sessionId ?? `ext-conv-${++sessionSeq}`
      let open = true
      activeSessionCount += 1
      return {
        sessionId: sid,
        get isOpen() {
          return open && !closed
        },
        setModel: async () => {},
        setThoughtLevel: async () => {},
        async runTurn(prompt, handlers, signal) {
          inFlightTurnCount += 1
          try {
            return await onTurn(sid, prompt, handlers, signal)
          } finally {
            inFlightTurnCount -= 1
          }
        },
        async close() {
          if (!open) return
          open = false
          activeSessionCount = Math.max(0, activeSessionCount - 1)
        },
      }
    },
    async close() {
      closed = true
      activeSessionCount = 0
      inFlightTurnCount = 0
    },
  }
  return { client, isClosed: () => closed }
}

describe('ExternalRuntime cross-hot-reload handoff & double-turn-end resilience', () => {
  it('survives real Cordis child plugin fiber unload, adopts live ExternalAgent & AcpRuntimePool in place without spawning a second process, and continues future turns', async () => {
    const host = createRealCordisHost()
    const scopeKey = '/tmp/workmate-handoff-e2e-test'
    const agySpec = resolveRuntimeSpecs([]).find((s) => s.id === 'agy')!

    let turn1Started!: () => void
    const turn1StartedPromise = new Promise<void>((r) => {
      turn1Started = r
    })
    let finishTurn1!: () => void
    const turn1DonePromise = new Promise<AcpTurnResult>((resolve) => {
      finishTurn1 = () => resolve({ text: 'turn1 completed across reload', stopReason: 'end_turn' })
    })
    const recordedPrompts: string[] = []
    let clientsSpawned = 0
    let firstClientIsClosed: () => boolean = () => false

    const poolV1 = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: scopeKey,
      idleEvictMs: 0,
      clientFactory: (_opts: AcpRuntimeOptions) => {
        clientsSpawned += 1
        const fake = createFakePooledClient(async (_sid, prompt, handlers) => {
          const text = prompt.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
          recordedPrompts.push(text)
          if (text.includes('turn-1-long')) {
            turn1Started()
            const res = await turn1DonePromise
            handlers.onEvent({ type: 'text-delta', text: res.text })
            return res
          }
          handlers.onEvent({ type: 'text-delta', text: `echo:${text}` })
          return { text: `echo:${text}`, stopReason: 'end_turn' }
        })
        firstClientIsClosed = fake.isClosed
        return fake.client
      },
    })

    // Generation 1 mounted inside a disposable Cordis child plugin fiber
    const registryV1 = new ExternalRuntimeRegistry()
    registryV1.register(createAcpRuntime(agySpec, { pool: poolV1 }))
    let routerV1!: ReturnType<typeof createExternalAgentRouter>
    const pluginForkV1 = host.rootCtx.plugin({
      name: 'workmate-runtimes-v1',
      apply(childCtx) {
        routerV1 = createExternalAgentRouter(childCtx, {
          registry: registryV1,
          captured: host.captured,
          idleEvictMs: 0,
          handoffScopeKey: scopeKey,
        })
      },
    })
    await pluginForkV1.await()

    const sid = brandString<SessionId>('session-cordis-handoff-1')
    // Owner is host root fiber (same as WorkMate's resolveHostAgents(ctx))
    const handle = await routerV1.createAgent(host.rootCtx, {
      sessionId: sid,
      meta: { cwd: '/tmp', agentPreset: 'agy' },
      agentOptions: { provider: 'agy-cli', model: 'gemini-4-neon' },
    })

    handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'turn-1-long' }] }))
    await turn1StartedPromise
    expect(handle.agent.status).toBe('running')
    expect(clientsSpawned).toBe(1)

    // Hot-reload unload of workmate-runtimes v1 + REAL Cordis fiber disposal!
    const { deferredCleanups } = await routerV1.dispose({
      preserveRunning: true,
      handoffScopeKey: scopeKey,
    })
    expect(deferredCleanups).toHaveLength(0)
    await registryV1.dispose({ preserveForHotReload: true, handoffScopeKey: scopeKey })
    await pluginForkV1.dispose()

    // Agent scope, host registry entry, and pooled ACP client MUST all stay 100% alive!
    expect(host.liveAgents.has(sid)).toBe(true)
    expect(host.liveSessions.has(sid)).toBe(true)
    expect(handle.agent.status).toBe('running')
    expect(firstClientIsClosed()).toBe(false)

    // Generation 2 mounts inside a new child plugin fiber and claims both the live pool and live ExternalAgent!
    const registryV2 = new ExternalRuntimeRegistry()
    registryV2.register(createAcpRuntime(agySpec, { handoffScopeKey: scopeKey }))
    let routerV2!: ReturnType<typeof createExternalAgentRouter>
    const pluginForkV2 = host.rootCtx.plugin({
      name: 'workmate-runtimes-v2',
      apply(childCtx) {
        routerV2 = createExternalAgentRouter(childCtx, {
          registry: registryV2,
          captured: host.captured,
          idleEvictMs: 0,
          handoffScopeKey: scopeKey,
        })
      },
    })
    await pluginForkV2.await()

    // External session ID index is immediately populated on v2's registry!
    expect(registryV2.resolveSessionIdByExternalId('ext-conv-1')).toBe(sid)

    // Finish Turn 1 -> single turn/end (completed), and agent REMAINS live in v2 (NOT evicted!)
    finishTurn1()
    await handle.agent.whenIdle()
    expect(host.liveAgents.has(sid)).toBe(true)
    expect(firstClientIsClosed()).toBe(false)

    const turn1Ends = host.sessionRecords
      .get(sid)!
      .events.filter((e) => e.type === 'turn/end') as Array<{ data: { turn: number; reason: { kind: string } } }>
    expect(turn1Ends).toHaveLength(1)
    expect(turn1Ends[0]!.data.reason.kind).toBe('completed')

    // Turn 2 runs on the SAME adopted agent & SAME reused ACP client (zero duplicate process!)
    handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'turn-2-after-reload' }] }))
    await handle.agent.whenIdle()
    expect(clientsSpawned).toBe(1)
    expect(recordedPrompts).toEqual(['turn-1-long', 'turn-2-after-reload'])

    // Normal (non-hot-reload) disposal tears down adopted agent and pool cleanly
    await routerV2.dispose({ preserveRunning: false })
    await registryV2.dispose()
    await pluginForkV2.dispose()
    expect(host.liveAgents.has(sid)).toBe(false)
    expect(firstClientIsClosed()).toBe(true)
    expect(stashAcpPoolForHotReload).toBeTypeOf('function')
  })

  it('never double-appends turn/end or evicts a healthy driver when session/flush fails, and logs teardown reason for running agents', async () => {
    const host = createRealCordisHost()
    const agySpec = resolveRuntimeSpecs([]).find((s) => s.id === 'agy')!

    // Force every `session/flush` event to throw
    let flushAttempts = 0
    host.rootCtx.on('session/flush' as never, () => {
      flushAttempts += 1
      throw new Error('flush failed on disposed backend')
    })

    let driverCloseCount = 0
    let releaseRunning!: () => void
    let startedRunning!: () => void
    const runningStarted = new Promise<void>((r) => {
      startedRunning = r
    })
    const pool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/workmate-flush-resilience',
      idleEvictMs: 0,
      clientFactory: () => {
        const base = createFakePooledClient(async (_sid, prompt, handlers, signal) => {
          const text = prompt.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
          if (text.includes('hang-until-abort')) {
            startedRunning()
            await new Promise<void>((resolve) => {
              releaseRunning = resolve
              signal.addEventListener('abort', () => resolve(), { once: true })
            })
            return { text: '', stopReason: 'cancelled' }
          }
          handlers.onEvent({ type: 'text-delta', text: 'ok' })
          return { text: 'ok', stopReason: 'end_turn' }
        })
        return {
          ...base.client,
          openSession: async (opts) => {
            const h = await base.client.openSession(opts)
            return {
              ...h,
              close: async () => {
                driverCloseCount += 1
                await h.close()
              },
            }
          },
        }
      },
    })

    const registry = new ExternalRuntimeRegistry()
    registry.register(createAcpRuntime(agySpec, { pool }))
    const router = createExternalAgentRouter(host.rootCtx, {
      registry,
      captured: host.captured,
      idleEvictMs: 0,
    })

    const sid1 = brandString<SessionId>('session-flush-once-1')
    const h1 = await router.createAgent(host.rootCtx, {
      sessionId: sid1,
      meta: { cwd: '/tmp', agentPreset: 'agy' },
      agentOptions: { provider: 'agy-cli', model: 'gemini-4-neon' },
    })

    h1.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'normal-turn' }] }))
    await h1.agent.whenIdle()

    // Even though session/flush threw, turn/end was appended EXACTLY ONCE and driver was NOT evicted!
    expect(flushAttempts).toBe(1)
    const ends1 = host.sessionRecords.get(sid1)!.events.filter((e) => e.type === 'turn/end')
    expect(ends1).toHaveLength(1)
    expect(driverCloseCount).toBe(0)
    expect(host.warnLogs.some((m) => m.includes('flush warning'))).toBe(true)

    // Now start a running turn owned by a disposable child fiber -> verify teardown logs explicit `reason=owner-dispose`
    // AND still writes ONLY ONE `turn/end (aborted: disposed)` even when `session/flush` throws!
    const ownerFork = host.rootCtx.plugin({ name: 'disposable-owner', apply() {} })
    await ownerFork.await()

    const sid2 = brandString<SessionId>('session-flush-abort-2')
    const h2 = await router.createAgent(ownerFork.ctx, {
      sessionId: sid2,
      meta: { cwd: '/tmp', agentPreset: 'agy' },
      agentOptions: { provider: 'agy-cli', model: 'gemini-4-neon' },
    })
    h2.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'hang-until-abort' }] }))
    await runningStarted

    await ownerFork.dispose()
    releaseRunning?.()

    const ends2 = host.sessionRecords.get(sid2)!.events.filter((e) => e.type === 'turn/end')
    expect(ends2).toHaveLength(1)
    expect(
      host.warnLogs.some((m) => m.includes('tearing down running external agent') && m.includes('reason=owner-dispose')),
    ).toBe(true)

    await router.dispose()
    await registry.dispose()
  })

  it('gracefully retires a legacy pre-steer AcpRuntimePool across hot-reload without interrupting active turns, then recycles the adopted agent so subsequent sessions spawn the new pool', async () => {
    const host = createRealCordisHost()
    const scopeKey = '/tmp/workmate-legacy-pool-upgrade-test'
    const agySpec = resolveRuntimeSpecs([]).find((s) => s.id === 'agy')!

    let turn1Started!: () => void
    const turn1StartedPromise = new Promise<void>((r) => {
      turn1Started = r
    })
    let finishTurn1!: () => void
    const turn1DonePromise = new Promise<AcpTurnResult>((resolve) => {
      finishTurn1 = () => resolve({ text: 'legacy turn completed', stopReason: 'end_turn' })
    })

    let legacyClientClosed = false
    const legacyPool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: scopeKey,
      idleEvictMs: 15 * 60_000,
      clientFactory: () => {
        const base = createFakePooledClient(async (_sid, prompt, handlers) => {
          const text = prompt.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
          if (text.includes('legacy-turn-1')) {
            turn1Started()
            const res = await turn1DonePromise
            handlers.onEvent({ type: 'text-delta', text: res.text })
            return res
          }
          handlers.onEvent({ type: 'text-delta', text: 'ok' })
          return { text: 'ok', stopReason: 'end_turn' }
        })
        return {
          get isConnected() {
            return base.client.isConnected
          },
          get activeSessionCount() {
            return base.client.activeSessionCount
          },
          get inFlightTurnCount() {
            return base.client.inFlightTurnCount
          },
          get cachedCatalog() {
            return base.client.cachedCatalog
          },
          openSession: async (opts) => {
            const h = await base.client.openSession(opts)
            // Simulate a <= v0.1.44 AcpSessionHandle that has no `steerTurn` method.
            return {
              sessionId: h.sessionId,
              get isOpen() {
                return h.isOpen
              },
              setModel: h.setModel,
              setThoughtLevel: h.setThoughtLevel,
              runTurn: h.runTurn,
              close: h.close,
            } as unknown as AcpSessionHandle
          },
          close: async () => {
            legacyClientClosed = true
            await base.client.close()
          },
        }
      },
    })
    // Simulate a <= v0.1.44 pool instance that predates `protocolVersion`.
    delete (legacyPool as { protocolVersion?: number }).protocolVersion

    const registryV1 = new ExternalRuntimeRegistry()
    registryV1.register(createAcpRuntime(agySpec, { pool: legacyPool }))
    const routerV1 = createExternalAgentRouter(host.rootCtx, {
      registry: registryV1,
      captured: host.captured,
      idleEvictMs: 0,
      handoffScopeKey: scopeKey,
    })

    const sid = brandString<SessionId>('session-legacy-upgrade-1')
    const handleV1 = await routerV1.createAgent(host.rootCtx, {
      sessionId: sid,
      meta: { cwd: '/tmp', agentPreset: 'agy' },
      agentOptions: { provider: 'agy-cli', model: 'gemini-4-neon' },
    })

    handleV1.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'legacy-turn-1' }] }))
    await turn1StartedPromise
    expect(legacyClientClosed).toBe(false)

    // Hot-reload unload v1 (stashes legacy pool & running agent)
    await routerV1.dispose({ preserveRunning: true, handoffScopeKey: scopeKey })
    await registryV1.dispose({ preserveForHotReload: true, handoffScopeKey: scopeKey })

    // Mount v2 -> must detect incompatible legacy pool, warn, keep Turn 1 running, and NOT close legacy client yet
    const warnMessages: string[] = []
    const registryV2 = new ExternalRuntimeRegistry()
    const runtimeV2 = createAcpRuntime(agySpec, {
      handoffScopeKey: scopeKey,
      onWarn: (msg) => warnMessages.push(msg),
    })
    expect(runtimeV2.upgradedPoolAcrossHotReload).toBe(true)
    expect(warnMessages.some((m) => m.includes('retiring legacy ACP pool'))).toBe(true)
    registryV2.register(runtimeV2)

    const routerV2 = createExternalAgentRouter(host.rootCtx, {
      registry: registryV2,
      captured: host.captured,
      idleEvictMs: 0,
      handoffScopeKey: scopeKey,
    })

    expect(legacyClientClosed).toBe(false)
    expect(host.liveAgents.has(sid)).toBe(true)

    // Complete Turn 1 -> adopted agent automatically recycles on idle and legacy pool drains & closes!
    finishTurn1()
    await handleV1.agent.whenIdle()

    const deadline = Date.now() + 3_000
    while ((host.liveAgents.has(sid) || !legacyClientClosed) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25))
    }
    expect(host.liveAgents.has(sid)).toBe(false)
    expect(legacyClientClosed).toBe(true)
    expect(legacyPool.isDisposed).toBe(true)

    await routerV2.dispose()
    await registryV2.dispose()
  })

  it('AcpRuntimePool waits for a draining predecessor pool before spawning a replacement client and supports steerTurn on the upgraded handle', async () => {
    const agySpec = resolveRuntimeSpecs([]).find((s) => s.id === 'agy')!
    let legacyClosed = false
    let spawnedWhileLegacyAlive = false
    const steeredPrompts: string[] = []

    const legacyPool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/workmate-predecessor-drain-test',
      idleEvictMs: 15 * 60_000,
      clientFactory: () => {
        const base = createFakePooledClient(async () => ({ text: 'ok', stopReason: 'end_turn' }))
        return {
          get isConnected() {
            return base.client.isConnected
          },
          get activeSessionCount() {
            return base.client.activeSessionCount
          },
          get inFlightTurnCount() {
            return base.client.inFlightTurnCount
          },
          get cachedCatalog() {
            return base.client.cachedCatalog
          },
          openSession: (opts) => base.client.openSession(opts),
          close: async () => {
            legacyClosed = true
            await base.client.close()
          },
        }
      },
    })
    delete (legacyPool as { protocolVersion?: number }).protocolVersion
    // Simulate a legacy pool holding one active session
    const legacyOpened = await legacyPool.openSession(undefined, { cwd: '/tmp' })
    expect(legacyPool.hasActiveWork()).toBe(true)

    const upgradedPool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/workmate-predecessor-drain-test',
      idleEvictMs: 0,
      predecessorPool: legacyPool,
      clientFactory: () => {
        if (!legacyClosed) spawnedWhileLegacyAlive = true
        const base = createFakePooledClient(async () => ({ text: 'ok', stopReason: 'end_turn' }))
        return {
          get isConnected() {
            return base.client.isConnected
          },
          get activeSessionCount() {
            return base.client.activeSessionCount
          },
          get inFlightTurnCount() {
            return base.client.inFlightTurnCount
          },
          get cachedCatalog() {
            return base.client.cachedCatalog
          },
          openSession: async (opts) => {
            const h = await base.client.openSession(opts)
            return {
              sessionId: h.sessionId,
              get isOpen() {
                return h.isOpen
              },
              setModel: h.setModel,
              setThoughtLevel: h.setThoughtLevel,
              runTurn: h.runTurn,
              close: h.close,
              steerTurn: async (blocks) => {
                steeredPrompts.push(blocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n'))
                return { status: 'steered' as const }
              },
            }
          },
          close: () => base.client.close(),
        }
      },
    })

    // Attempt to open a session on the upgraded pool while the legacy session is still active -> must wait until legacy drains!
    const nextOpenPromise = upgradedPool.openSession(undefined, { cwd: '/tmp', sessionId: 'ext-conv-1' })
    await new Promise((r) => setTimeout(r, 40))
    expect(legacyClosed).toBe(false)

    // Release the legacy session -> legacy pool closes first, then upgraded pool spawns the new client!
    await legacyOpened.release()
    const nextOpened = await nextOpenPromise
    expect(legacyClosed).toBe(true)
    expect(spawnedWhileLegacyAlive).toBe(false)

    const steerRes = await nextOpened.handle.steerTurn([{ type: 'text', text: 'mid-turn-supplement' }])
    expect(steerRes).toEqual({ status: 'steered' })
    expect(steeredPrompts).toEqual(['mid-turn-supplement'])

    await nextOpened.release()
    await upgradedPool.disposeAll()
  })

  it('retires v2 pre-shim ACP pools on v3 upgrade including exposed profile presets and retires stale-env entries on rebindConfig', async () => {
    const scopeKey = '/tmp/workmate-v2-to-v3-profile-upgrade'
    const host = createRealCordisHost()
    const agySpec = resolveRuntimeSpecs([
      {
        id: 'agy',
        profiles: [
          {
            id: 'proxy',
            name: 'Proxy',
            exposeAsPreset: true,
          },
        ],
      },
    ]).find((s) => s.id === 'agy')!

    let finishTurn1!: () => void
    let turn1Started!: () => void
    const turn1StartedPromise = new Promise<void>((resolve) => {
      turn1Started = resolve
    })
    let v2ClientClosed = false

    const v2Pool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: scopeKey,
      idleEvictMs: 15 * 60_000,
      probeCatalogFn: async () => ({
        models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
      }),
      clientFactory: () => {
        const base = createFakePooledClient(async () => {
          turn1Started()
          await new Promise<void>((resolve) => {
            finishTurn1 = resolve
          })
          return { text: 'v2-profile-turn-done', stopReason: 'end_turn' }
        })
        return {
          get isConnected() {
            return base.client.isConnected
          },
          get activeSessionCount() {
            return base.client.activeSessionCount
          },
          get inFlightTurnCount() {
            return base.client.inFlightTurnCount
          },
          get cachedCatalog() {
            return base.client.cachedCatalog
          },
          openSession: (opts) => base.client.openSession(opts),
          close: async () => {
            v2ClientClosed = true
            await base.client.close()
          },
        }
      },
    })
    // Simulate a v0.1.56–v0.1.61 protocolVersion=2 pool spawned before v3 identity-shims env enforcement.
    ;(v2Pool as { protocolVersion: number }).protocolVersion = 2

    const { RuntimeProfileStore } = await import('../src/runtime/profile-store.js')
    const storeV2 = new RuntimeProfileStore({
      dataDir: '/tmp/workmate-v2-to-v3-profile-store',
      specs: [agySpec],
      enableDiscovery: false,
    })
    const registryV2 = new ExternalRuntimeRegistry()
    registryV2.register(createAcpRuntime(agySpec, { pool: v2Pool }))
    registryV2.attachProfileStore(storeV2)

    const routerV2 = createExternalAgentRouter(host.rootCtx, {
      registry: registryV2,
      captured: host.captured,
      idleEvictMs: 0,
      handoffScopeKey: scopeKey,
    })

    const sid = brandString<SessionId>('session-v2-profile-upgrade')
    const handleV2 = await routerV2.createAgent(host.rootCtx, {
      sessionId: sid,
      meta: { cwd: '/tmp', agentPreset: 'agy:proxy' },
      agentOptions: { provider: 'agy-cli:proxy', model: 'gemini-4-neon' },
    })

    handleV2.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'turn-1' }] }))
    await turn1StartedPromise
    expect(v2ClientClosed).toBe(false)

    // Hot-reload unload v2 (stashes v2 pool & active agent on exposed profile preset `agy:proxy`)
    await routerV2.dispose({ preserveRunning: true, handoffScopeKey: scopeKey })
    await registryV2.dispose({ preserveForHotReload: true, handoffScopeKey: scopeKey })

    // Mount v3 -> derived preset `agy:proxy` must inherit `upgradedPoolAcrossHotReload: true`
    const storeV3 = new RuntimeProfileStore({
      dataDir: '/tmp/workmate-v2-to-v3-profile-store',
      specs: [agySpec],
      enableDiscovery: false,
    })
    const registryV3 = new ExternalRuntimeRegistry()
    const runtimeV3 = createAcpRuntime(agySpec, { handoffScopeKey: scopeKey })
    expect(runtimeV3.upgradedPoolAcrossHotReload).toBe(true)
    registryV3.register(runtimeV3)
    registryV3.attachProfileStore(storeV3)
    expect(registryV3.resolve('agy:proxy')?.upgradedPoolAcrossHotReload).toBe(true)

    const routerV3 = createExternalAgentRouter(host.rootCtx, {
      registry: registryV3,
      captured: host.captured,
      idleEvictMs: 0,
      handoffScopeKey: scopeKey,
    })

    // Surviving turn keeps running uninterrupted, then recycles automatically on idle
    expect(v2ClientClosed).toBe(false)
    finishTurn1()
    await handleV2.agent.whenIdle()

    const deadline = Date.now() + 3_000
    while ((host.liveAgents.has(sid) || !v2ClientClosed) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25))
    }
    expect(host.liveAgents.has(sid)).toBe(false)
    expect(v2ClientClosed).toBe(true)
    expect(v2Pool.isDisposed).toBe(true)

    await routerV3.dispose()
    await registryV3.dispose()

    // Also verify compatible v3 rebindConfig retires entries whose runtime env fingerprint drifted
    let envVersion = 1
    const closedClients: number[] = []
    let clientSeq = 0
    const v3Pool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/workmate-v3-rebind-env-drift',
      idleEvictMs: 15 * 60_000,
      clientFactory: () => {
        const idx = ++clientSeq
        const base = createFakePooledClient(async () => ({ text: 'ok', stopReason: 'end_turn' }))
        return {
          get isConnected() {
            return base.client.isConnected
          },
          get activeSessionCount() {
            return base.client.activeSessionCount
          },
          get inFlightTurnCount() {
            return base.client.inFlightTurnCount
          },
          get cachedCatalog() {
            return base.client.cachedCatalog
          },
          openSession: (opts) => base.client.openSession(opts),
          close: async () => {
            closedClients.push(idx)
            await base.client.close()
          },
        }
      },
      launchPlanResolver: () => ({
        command: 'agy',
        args: ['acp', '--stdio'],
        env: {
          PATH: envVersion === 1 ? '/old/shims:/old/bin' : '/new/shims:/new/bin',
          WORKMATE_IDENTITY_SHIMS_DIR: envVersion === 1 ? '/old/shims' : '/new/shims',
          WORKMATE_BIN_DIR: envVersion === 1 ? '/old/bin' : '/new/bin',
          ZDOTDIR: envVersion === 1 ? '/old/zsh' : '/new/zsh',
        },
      }),
    })

    const opened1 = await v3Pool.openSession(undefined, { cwd: '/tmp' })
    await opened1.release()
    expect(closedClients).toEqual([])

    // Same fingerprint -> rebindConfig keeps warm entry alive
    v3Pool.rebindConfig({ spec: agySpec })
    expect(closedClients).toEqual([])

    // Drifted fingerprint -> rebindConfig retires the idle stale entry immediately
    envVersion = 2
    v3Pool.rebindConfig({ spec: agySpec })
    await new Promise((r) => setTimeout(r, 20))
    expect(closedClients).toEqual([1])

    const opened2 = await v3Pool.openSession(undefined, { cwd: '/tmp' })
    expect(clientSeq).toBe(2)
    await opened2.release()
    await v3Pool.disposeAll()
  })

  it('releases borrowed retiring ACP handles immediately after a turn completes and supports aborting blocked ensureDriver waits', async () => {
    const scopeKey = '/tmp/workmate-borrow-eager-release-test'
    const host = createRealCordisHost()
    const agySpec = resolveRuntimeSpecs([]).find((s) => s.id === 'agy')!

    let finishLongTurn!: () => void
    let longTurnStarted!: () => void
    const longTurnStartedPromise = new Promise<void>((resolve) => {
      longTurnStarted = resolve
    })
    let oldClosed = false
    let newClientCount = 0

    const oldPool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: scopeKey,
      idleEvictMs: 15 * 60_000,
      clientFactory: () => {
        const base = createFakePooledClient(async (_sid, prompt, handlers) => {
          const text = prompt.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
          if (text.includes('long-task')) {
            longTurnStarted()
            await new Promise<void>((resolve) => {
              finishLongTurn = resolve
            })
            handlers.onEvent({ type: 'text-delta', text: 'long-done' })
            return { text: 'long-done', stopReason: 'end_turn' }
          }
          handlers.onEvent({ type: 'text-delta', text: 'short-done' })
          return { text: 'short-done', stopReason: 'end_turn' }
        })
        return {
          get isConnected() {
            return base.client.isConnected
          },
          get activeSessionCount() {
            return base.client.activeSessionCount
          },
          get inFlightTurnCount() {
            return base.client.inFlightTurnCount
          },
          get cachedCatalog() {
            return base.client.cachedCatalog
          },
          openSession: (opts) => base.client.openSession(opts),
          close: async () => {
            oldClosed = true
            await base.client.close()
          },
        }
      },
    })

    const registryV1 = new ExternalRuntimeRegistry()
    registryV1.register(createAcpRuntime(agySpec, { pool: oldPool }))
    const routerV1 = createExternalAgentRouter(host.rootCtx, {
      registry: registryV1,
      captured: host.captured,
      idleEvictMs: 15 * 60_000,
      handoffScopeKey: scopeKey,
    })

    const longSid = brandString<SessionId>('session-long-blocker')
    const longHandle = await routerV1.createAgent(host.rootCtx, {
      sessionId: longSid,
      meta: { cwd: '/tmp', agentPreset: 'agy' },
      agentOptions: { provider: 'agy-cli', model: 'gemini-4-neon' },
    })
    longHandle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'long-task' }] }))
    await longTurnStartedPromise

    // Hot-reload to upgraded pool with short softDrainGraceMs while long-task is still running.
    await routerV1.dispose({ preserveRunning: true, handoffScopeKey: scopeKey })
    await registryV1.dispose({ preserveForHotReload: true, handoffScopeKey: scopeKey })

    const newPool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: scopeKey,
      idleEvictMs: 15 * 60_000,
      softDrainGraceMs: 20,
      predecessorPool: oldPool,
      clientFactory: () => {
        newClientCount += 1
        const base = createFakePooledClient(async (_sid, _prompt, handlers) => {
          handlers.onEvent({ type: 'text-delta', text: 'new-pool-done' })
          return { text: 'new-pool-done', stopReason: 'end_turn' }
        })
        return base.client
      },
    })
    const registryV2 = new ExternalRuntimeRegistry()
    registryV2.register(createAcpRuntime(agySpec, { pool: newPool }))
    // Mark upgradedPoolAcrossHotReload to exercise adopted-agent recycle on idle alongside borrowed release.
    const runtimeV2 = registryV2.resolve('agy')!
    Object.assign(runtimeV2, { upgradedPoolAcrossHotReload: true })

    const routerV2 = createExternalAgentRouter(host.rootCtx, {
      registry: registryV2,
      captured: host.captured,
      idleEvictMs: 15 * 60_000,
      handoffScopeKey: scopeKey,
    })

    // A new session on the same profile borrows oldPool, completes immediately, and MUST eagerly
    // release its handle despite idleEvictMs = 15 minutes so oldPool can close once long-task ends!
    const shortSid = brandString<SessionId>('session-short-borrow')
    const shortHandle = await routerV2.createAgent(host.rootCtx, {
      sessionId: shortSid,
      meta: { cwd: '/tmp', agentPreset: 'agy' },
      agentOptions: { provider: 'agy-cli', model: 'gemini-4-neon' },
    })
    shortHandle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'short-task' }] }))
    await shortHandle.agent.whenIdle()
    expect(newClientCount).toBe(0)
    expect(oldClosed).toBe(false)

    // Finish long-task -> both handles are now released (no 15-minute idle pin from shortHandle!),
    // so oldPool closes immediately!
    finishLongTurn()
    await longHandle.agent.whenIdle()

    const deadline = Date.now() + 3_000
    while (!oldClosed && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20))
    }
    expect(oldClosed).toBe(true)
    expect(oldPool.isDisposed).toBe(true)

    // Subsequent turn on shortHandle seamlessly reconnects onto newPool!
    shortHandle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'post-drain-turn' }] }))
    await shortHandle.agent.whenIdle()
    expect(newClientCount).toBe(1)

    // Verify ExternalAgent.cancel() aborts an in-progress hard drain wait in ensureDriver().
    const hardSid = brandString<SessionId>('session-hard-wait-cancel')
    const activeNewSess = await newPool.openSession(undefined, { cwd: '/tmp' })
    await newPool.invalidateProfile(undefined)

    const cancelHandle = await routerV2.createAgent(host.rootCtx, {
      sessionId: hardSid,
      meta: { cwd: '/tmp', agentPreset: 'agy' },
      agentOptions: { provider: 'agy-cli', model: 'gemini-4-neon' },
    })
    cancelHandle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'blocked-turn' }] }))
    await new Promise((r) => setTimeout(r, 30))
    cancelHandle.agent.cancel({ kind: 'user' })
    await cancelHandle.agent.whenIdle()

    const cancelEnds = host.sessionRecords.get(hardSid)!.events.filter((e) => e.type === 'turn/end') as Array<{
      data: { reason: { kind: string } }
    }>
    expect(cancelEnds).toHaveLength(1)
    expect(cancelEnds[0]!.data.reason.kind).toBe('aborted')

    await activeNewSess.release()
    await routerV2.dispose()
    await registryV2.dispose()
  })

  it('detaches an idle external agent from host registry synchronously before async teardown closes driver and SessionStore', async () => {
    const host = createRealCordisHost()
    const agySpec = resolveRuntimeSpecs([]).find((s) => s.id === 'agy')!

    let markDriverCloseEntered!: () => void
    const driverCloseEntered = new Promise<void>((r) => {
      markDriverCloseEntered = r
    })
    let releaseDriverClose!: () => void
    const driverCloseBarrier = new Promise<void>((r) => {
      releaseDriverClose = r
    })

    const pool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/workmate-teardown-detach-order',
      idleEvictMs: 0,
      clientFactory: () => {
        const base = createFakePooledClient(async (_sid, _prompt, handlers) => {
          handlers.onEvent({ type: 'text-delta', text: 'turn-1-ok' })
          return { text: 'turn-1-ok', stopReason: 'end_turn' }
        })
        return {
          get isConnected() {
            return base.client.isConnected
          },
          get activeSessionCount() {
            return base.client.activeSessionCount
          },
          get inFlightTurnCount() {
            return base.client.inFlightTurnCount
          },
          get cachedCatalog() {
            return base.client.cachedCatalog
          },
          async openSession(opts) {
            const handle = await base.client.openSession(opts)
            return {
              ...handle,
              async close() {
                markDriverCloseEntered()
                await driverCloseBarrier
                await handle.close()
              },
            }
          },
          close: () => base.client.close(),
        }
      },
    })

    const registry = new ExternalRuntimeRegistry()
    registry.register(createAcpRuntime(agySpec, { pool }))
    const router = createExternalAgentRouter(host.rootCtx, {
      registry,
      captured: host.captured,
      idleEvictMs: 0,
    })

    const sid = brandString<SessionId>('session-sync-detach-on-teardown')
    const handle = await router.createAgent(host.rootCtx, {
      sessionId: sid,
      meta: { cwd: '/tmp', agentPreset: 'agy' },
      agentOptions: { provider: 'agy-cli', model: 'gemini-4-neon' },
    })

    handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'hello' }] }))
    await handle.agent.whenIdle()
    expect(handle.agent.status).toBe('idle')
    expect(host.liveAgents.has(sid)).toBe(true)

    // Initiate teardown while the agent is idle: host registry lookup MUST immediately
    // stop returning this dying agent even before driver/session async close completes.
    const disposePromise = handle.dispose()
    expect(host.liveAgents.has(sid)).toBe(false)
    expect(host.liveSessions.has(sid)).toBe(true)

    await driverCloseEntered
    expect(host.liveAgents.has(sid)).toBe(false)

    releaseDriverClose()
    await disposePromise
    expect(host.liveSessions.has(sid)).toBe(false)

    await router.dispose()
    await registry.dispose()
    await pool.disposeAll()
  })
})
