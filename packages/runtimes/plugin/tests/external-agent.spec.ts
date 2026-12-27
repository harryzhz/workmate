import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { InboxState, ModelSelectionProjectionState } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, type ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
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
  }
})
import { StdioProcessExitError } from '@workmate/runtime-acp'
import { CodexRuntimeClient } from '@workmate/runtime-codex'
import { createCodexRuntime } from '../src/runtime/codex-runtime.js'
import { ExternalAgent } from '../src/external-agent.js'
import { resolveRuntimeSpecs } from '../src/runtime/config.js'
import type { ExternalRuntimeDefinition } from '../src/runtime/definition.js'
import { resolveProfileDefaults } from '../src/runtime/profile-resolver.js'
import {
  EXTERNAL_LAUNCH_RECORD_TYPE,
  type ExternalRuntimeDriver,
  type ExternalRuntimeProfile,
  type ExternalTurnRequest,
} from '../src/types.js'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createMemorySession(id: string, agentPreset: string, seedEvents: SessionEvent[] = []) {
  const events: SessionEvent[] = [...seedEvents]
  let seq = events.length
  const modelState: {
    lastUsed: ModelSelectionProjectionState['lastUsed']
    pending: ModelSelectionProjectionState['pending']
  } = { lastUsed: null, pending: null }
  const inboxState: { 'next-turn': unknown[]; 'next-step': unknown[] } = {
    'next-turn': [],
    'next-step': [],
  }

  const foldEvent = (ev: { type?: string; data?: Record<string, unknown> }) => {
    if (ev.type === 'model/selection' && ev.data) {
      modelState.pending = {
        provider: String(ev.data.provider),
        model: String(ev.data.model),
        ...(typeof ev.data.reasoningEffort === 'string'
          ? { reasoningEffort: brandString<ReasoningEffortId>(ev.data.reasoningEffort) }
          : {}),
      }
    } else if (ev.type === 'agent/inbox/spliced' && ev.data) {
      const target = ev.data.target as 'next-turn' | 'next-step'
      const start = Number(ev.data.start ?? 0)
      const removedCount = Number(ev.data.removedCount ?? 0)
      const inserted = Array.isArray(ev.data.inserted) ? ev.data.inserted : []
      inboxState[target].splice(start, removedCount, ...inserted)
    }
  }

  for (const ev of events) {
    foldEvent(ev as unknown as { type?: string; data?: Record<string, unknown> })
  }

  const session = {
    id: brandString<SessionId>(id),
    header: { cwd: '/tmp', agentPreset },
    append(type: string, data: unknown, opts?: { ignorable?: boolean }) {
      const ev = {
        type,
        seq: seq++,
        time: Date.now(),
        data,
        ...(opts?.ignorable ? { ignorable: true } : {}),
      } as unknown as SessionEvent
      events.push(ev)
      foldEvent(ev as unknown as { type?: string; data?: Record<string, unknown> })
      return ev
    },
    snapshotEvents() {
      return [...events]
    },
  } as unknown as Session

  return {
    session,
    events,
    projections: {
      modelSelection: () => ({ lastUsed: modelState.lastUsed, pending: modelState.pending }),
      inbox: () => ({
        'next-turn': [...inboxState['next-turn']],
        'next-step': [...inboxState['next-step']],
      }) as unknown as InboxState,
    },
  }
}

function createFakeRootCtx(): Context {
  const ctx = new Context()
  return ctx
}

describe('ExternalAgent model persistence and profile fallback on cold resume', () => {
  it('records a single sanitized Codex failure in the session', async () => {
    const spec = resolveRuntimeSpecs([]).find(s => s.id === 'codex')!
    const script = join(makeTempDir('turn-error-'), 'app-server.cjs')
    writeFileSync(script, `
      const send = message => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }))
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const { id, method } = JSON.parse(line)
        if (id === undefined) return
        send({ id, result: { thread: { id: 'test-thread' }, turn: { id: 'test-turn' } } })
        if (method !== 'turn/start') return
        const message = JSON.stringify({ error: { code: 'InvalidParameter', message: 'Invalid input' } })
        const error = { status: 400, message, additionalDetails: 'PRIVATE_DETAILS' }
        send({ method: 'turn/completed', params: { turn: { status: 'failed', error } } })
      })
    `)
    const runtime = createCodexRuntime({ ...spec, command: process.execPath, commandCandidates: [], args: [script] })
    const mem = createMemorySession('session-error', runtime.id)
    const agent = new ExternalAgent({
      rootCtx: createFakeRootCtx(), id: mem.session.id, runtime, idleEvictMs: 0,
      options: { provider: runtime.providerId, model: spec.defaultModel },
      session: mem.session, projections: mem.projections, lastTurn: 0,
    })
    try {
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'test' }] }))
      await agent.whenIdle()
      expect(mem.events.filter(e => e.type === 'turn/end')).toMatchObject([{
        data: { reason: { kind: 'error', error: { message: 'HTTP 400 · InvalidParameter · Invalid input' } } },
      }])
      expect(JSON.stringify(mem.events)).not.toContain('PRIVATE_DETAILS')
    } finally {
      await agent.disposeExternal()
    }
  })

  it('propagates only explicit GPT effort disablement through the agent and Codex driver', async () => {
    const runtime = createCodexRuntime(resolveRuntimeSpecs([]).find((s) => s.id === 'codex')!)
    const mem = createMemorySession('session-refresh', runtime.id)
    const model = 'gpt-6.1-sol'
    let efforts: string[] | undefined = ['low']
    const start = vi.spyOn(CodexRuntimeClient.prototype, 'startOrResume').mockResolvedValue('existing')
    const run = vi.spyOn(CodexRuntimeClient.prototype, 'runTurn').mockResolvedValue({
      status: 'completed', text: 'ok',
    })
    try {
      const agent = new ExternalAgent({
        rootCtx: createFakeRootCtx(), id: mem.session.id, runtime, idleEvictMs: 0,
        options: { provider: runtime.providerId, model, reasoningEffort: brandString<ReasoningEffortId>('ultra') },
        session: mem.session, projections: mem.projections, lastTurn: 0,
        resolveCatalogModels: async () => [{
          id: model, name: 'Sol', reasoningEfforts: efforts, defaultEffort: efforts?.[0],
        }],
      })
      for (const levels of [['low'], undefined, [], ['high']]) {
        efforts = levels
        agent.followup(createUserMessage({ content: [{ type: 'text', text: 'continue' }] }))
        await agent.whenIdle()
      }
      expect(start.mock.calls[0]?.[0]).toMatchObject({ model, reasoningEffort: 'low' })
      expect(run.mock.calls.map(([turn]) => turn.reasoningEffortDisabled)).toEqual([
        undefined, undefined, true, undefined,
      ])
      expect(run.mock.calls[2]?.[0]).not.toHaveProperty('reasoningEffort')
      expect(run.mock.calls[3]?.[0]).toMatchObject({ model, reasoningEffort: 'high' })
    } finally {
      start.mockRestore()
      run.mockRestore()
    }
  })

  it('persists model/selection on turn execution so cold resume without AgentOptions preserves exact model & effort', async () => {
    const agySpec = resolveRuntimeSpecs([]).find((s) => s.id === 'agy')!
    const observedConnections: Array<{ model?: string; effort?: string }> = []
    const observedTurns: Array<{ model: string; effort?: string }> = []

    const createDriver = (): ExternalRuntimeDriver => ({
      kind: 'agy',
      externalId: 'ext-conv-1',
      async ensureConnected(_existingId, model, effort) {
        observedConnections.push({ model, effort })
        return 'ext-conv-1'
      },
      async runTurn(request: ExternalTurnRequest, onEvent) {
        observedTurns.push({ model: request.model, effort: request.reasoningEffort })
        onEvent({ type: 'text-delta', text: 'ok' })
        return { status: 'completed' }
      },
      async close() {},
    })

    const runtime: ExternalRuntimeDefinition = {
      id: agySpec.id,
      displayName: agySpec.displayName,
      description: agySpec.description,
      providerId: agySpec.providerId,
      defaultModel: agySpec.defaultModel,
      defaultReasoningEffort: agySpec.defaultReasoningEffort,
      fallbackModels: agySpec.fallbackModels,
      resolveProfileDefaults: (p) => resolveProfileDefaults(agySpec, p),
      probeModels: async () => agySpec.fallbackModels,
      createDriver,
    }

    // Turn 1: created with explicit AgentOptions (as Lark Bridge does)
    const turn1Mem = createMemorySession('session-cold-resume-1', 'agy')
    const agent1 = new ExternalAgent({
      rootCtx: createFakeRootCtx(),
      id: turn1Mem.session.id,
      runtime,
      idleEvictMs: 0,
      options: {
        provider: 'agy-cli',
        model: 'gemini-4-carbon',
        reasoningEffort: brandString<ReasoningEffortId>('medium'),
      },
      session: turn1Mem.session,
      projections: turn1Mem.projections,
      lastTurn: 0,
    })

    agent1.followup(createUserMessage({ content: [{ type: 'text', text: 'turn 1' }] }))
    await agent1.whenIdle()

    expect(observedTurns[0]).toEqual({ model: 'gemini-4-carbon', effort: 'medium' })
    const persistedSelections = turn1Mem.events.filter((e) => e.type === 'model/selection')
    expect(persistedSelections).toHaveLength(1)
    expect((persistedSelections[0] as unknown as { data: unknown }).data).toEqual({
      provider: 'agy-cli',
      model: 'gemini-4-carbon',
      reasoningEffort: 'medium',
    })

    // Turn 2: simulated process restart + cold resume with EMPTY AgentOptions `{}`
    const turn2Mem = createMemorySession('session-cold-resume-1', 'agy', turn1Mem.events)
    const agent2 = new ExternalAgent({
      rootCtx: createFakeRootCtx(),
      id: turn2Mem.session.id,
      runtime,
      idleEvictMs: 0,
      options: {},
      session: turn2Mem.session,
      projections: turn2Mem.projections,
      lastTurn: 1,
    })

    agent2.followup(createUserMessage({ content: [{ type: 'text', text: 'turn 2' }] }))
    await agent2.whenIdle()

    expect(observedConnections[1]).toEqual({ model: 'gemini-4-carbon', effort: 'medium' })
    expect(observedTurns[1]).toEqual({ model: 'gemini-4-carbon', effort: 'medium' })
    // Idempotent: no duplicate model/selection event appended on Turn 2
    expect(turn2Mem.events.filter((e) => e.type === 'model/selection')).toHaveLength(1)
  })

  it('prefers profile settings.json defaults and catalog isDefault over base runtime defaultModel on legacy cold resume', async () => {
    const dir = makeTempDir('ext-agent-legacy-resume-')
    const settingsPath = join(dir, 'settings.json')
    writeFileSync(
      settingsPath,
      JSON.stringify({ modelProvider: 'gemini', model: 'Gemini 4 Carbon (Medium)' }),
    )

    const agySpec = resolveRuntimeSpecs([]).find((s) => s.id === 'agy')!
    const profileFromSettings: ExternalRuntimeProfile = {
      id: 'demo-proxy',
      runtimeId: 'agy',
      name: 'Demo Proxy',
      source: 'user',
      configFile: settingsPath,
      env: { GOOGLE_GEMINI_BASE_URL: 'http://127.0.0.1:8787', GEMINI_API_KEY: 'test-key' },
      authMethodId: 'gemini-api-key',
      // Deliberately omit defaultModel / defaultReasoningEffort to mirror settings.json-only profiles
    }

    const observedTurns: Array<{ model: string; effort?: string }> = []
    const runtime: ExternalRuntimeDefinition = {
      id: agySpec.id,
      displayName: agySpec.displayName,
      description: agySpec.description,
      providerId: agySpec.providerId,
      defaultModel: agySpec.defaultModel, // gemini-4-neon
      defaultReasoningEffort: agySpec.defaultReasoningEffort, // high
      fallbackModels: agySpec.fallbackModels,
      resolveProfileDefaults: (p) => resolveProfileDefaults(agySpec, p),
      probeModels: async () => agySpec.fallbackModels,
      createDriver: () => ({
        kind: 'agy',
        async ensureConnected() {
          return 'ext-conv-legacy'
        },
        async runTurn(request, onEvent) {
          observedTurns.push({ model: request.model, effort: request.reasoningEffort })
          onEvent({ type: 'text-delta', text: 'ok' })
          return { status: 'completed' }
        },
        async close() {},
      }),
    }

    // Legacy session log: has launch profile record, NO model/selection event
    const v4LegacySeed = [
      {
        type: EXTERNAL_LAUNCH_RECORD_TYPE,
        seq: 0,
        time: Date.now(),
        data: { runtimeId: 'agy', profileId: 'demo-proxy' },
        ignorable: true,
      },
    ] as unknown as SessionEvent[]

    const mem = createMemorySession('session-legacy-1', 'agy', v4LegacySeed)
    const agent = new ExternalAgent({
      rootCtx: createFakeRootCtx(),
      id: mem.session.id,
      runtime,
      resolveProfile: (runtimeId, profileId) =>
        runtimeId === 'agy' && profileId === 'demo-proxy' ? profileFromSettings : undefined,
      idleEvictMs: 0,
      options: {},
      session: mem.session,
      projections: mem.projections,
      lastTurn: 1,
      resolveCatalogModels: async () => [
        {
          id: 'gemini-4-neon',
          name: 'Gemini 4 Neon',
          reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
          defaultEffort: 'high',
        },
        {
          id: 'gemini-4-carbon',
          name: 'Gemini 4 Carbon',
          isDefault: true,
          reasoningEfforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium',
        },
      ],
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'continue' }] }))
    await agent.whenIdle()

    expect(observedTurns[0]).toEqual({ model: 'gemini-4-carbon', effort: 'medium' })

    // Even when a profile has NO configFile model at all, catalog isDefault must beat base runtime defaultModel
    const envOnlyProfile: ExternalRuntimeProfile = {
      id: 'env-only',
      runtimeId: 'agy',
      name: 'Env Only Proxy',
      source: 'user',
      env: { GOOGLE_GEMINI_BASE_URL: 'http://127.0.0.1:8787', GEMINI_API_KEY: 'test-key' },
    }
    const envSeed = [
      {
        type: EXTERNAL_LAUNCH_RECORD_TYPE,
        seq: 0,
        time: Date.now(),
        data: { runtimeId: 'agy', profileId: 'env-only' },
        ignorable: true,
      },
    ] as unknown as SessionEvent[]
    const mem2 = createMemorySession('session-legacy-2', 'agy', envSeed)
    const agent2 = new ExternalAgent({
      rootCtx: createFakeRootCtx(),
      id: mem2.session.id,
      runtime,
      resolveProfile: (runtimeId, profileId) =>
        runtimeId === 'agy' && profileId === 'env-only' ? envOnlyProfile : undefined,
      idleEvictMs: 0,
      options: {},
      session: mem2.session,
      projections: mem2.projections,
      lastTurn: 1,
      resolveCatalogModels: async () => [
        { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        {
          id: 'gemini-4-carbon',
          name: 'Gemini 4 Carbon',
          isDefault: true,
          reasoningEfforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium',
        },
      ],
    })

    agent2.followup(createUserMessage({ content: [{ type: 'text', text: 'continue 2' }] }))
    await agent2.whenIdle()

    expect(observedTurns[1]).toEqual({ model: 'gemini-4-carbon', effort: 'medium' })
  })

  it('tracks appliedSelectionKey across A->B->A model switches and resolves profile only once per turn', async () => {
    const profile: ExternalRuntimeProfile = {
      id: 'p1',
      runtimeId: 'agy',
      name: 'P1',
      source: 'user',
      defaultModel: 'model-a',
    }
    const resolveProfile = vi.fn((runtimeId: string, profileId: string) =>
      runtimeId === 'agy' && profileId === 'p1' ? profile : undefined,
    )
    const turns: Array<{ model: string; modelChangedSinceStart?: boolean }> = []
    const runtime: ExternalRuntimeDefinition = {
      id: 'agy',
      displayName: 'Antigravity',
      description: 'Test',
      providerId: 'agy-cli',
      defaultModel: 'model-a',
      fallbackModels: [
        { id: 'model-a', name: 'Model A' },
        { id: 'model-b', name: 'Model B' },
      ],
      probeModels: async () => [],
      createDriver: () => ({
        kind: 'agy',
        async ensureConnected() {
          return 'ext-aba'
        },
        async runTurn(request, onEvent) {
          turns.push({ model: request.model, modelChangedSinceStart: request.modelChangedSinceStart })
          onEvent({ type: 'text-delta', text: `ok:${request.model}` })
          return { status: 'completed' }
        },
        async close() {},
      }),
    }

    const seed = [
      {
        type: EXTERNAL_LAUNCH_RECORD_TYPE,
        seq: 0,
        time: Date.now(),
        data: { runtimeId: 'agy', profileId: 'p1' },
        ignorable: true,
      },
    ] as unknown as SessionEvent[]
    const mem = createMemorySession('session-aba', 'agy', seed)
    const agent = new ExternalAgent({
      rootCtx: createFakeRootCtx(),
      id: mem.session.id,
      runtime,
      resolveProfile,
      idleEvictMs: 0,
      options: {},
      session: mem.session,
      projections: mem.projections,
      lastTurn: 0,
    })

    // Turn 1: model-a (fresh driver -> modelChangedSinceStart=false)
    agent.model.select({ provider: 'agy-cli', model: 'model-a' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 't1' }] }))
    await agent.whenIdle()

    // Turn 2: switch to model-b (A -> B -> modelChangedSinceStart=true)
    agent.model.select({ provider: 'agy-cli', model: 'model-b' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 't2' }] }))
    await agent.whenIdle()

    // Turn 3: switch back to model-a (B -> A -> MUST also be modelChangedSinceStart=true)
    agent.model.select({ provider: 'agy-cli', model: 'model-a' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 't3' }] }))
    await agent.whenIdle()

    // Turn 4: stay on model-a (A -> A -> modelChangedSinceStart=false)
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 't4' }] }))
    await agent.whenIdle()

    expect(turns).toEqual([
      { model: 'model-a', modelChangedSinceStart: false },
      { model: 'model-b', modelChangedSinceStart: true },
      { model: 'model-a', modelChangedSinceStart: true },
      { model: 'model-a', modelChangedSinceStart: false },
    ])
    // resolveProfile called once per turn (4 turns -> 4 calls, not 8)
    expect(resolveProfile).toHaveBeenCalledTimes(4)
  })

  it('re-applies model A after an interrupted or failed A->B switch on a warm session', async () => {
    const turns: Array<{ model: string; modelChangedSinceStart?: boolean }> = []
    const connectedModels: Array<{ driverIndex: number; model?: string }> = []
    let driverCount = 0
    let turnIndex = 0
    const runtime: ExternalRuntimeDefinition = {
      id: 'agy',
      displayName: 'Antigravity',
      description: 'Test',
      providerId: 'agy-cli',
      defaultModel: 'model-a',
      fallbackModels: [
        { id: 'model-a', name: 'Model A' },
        { id: 'model-b', name: 'Model B' },
      ],
      probeModels: async () => [],
      createDriver: () => {
        const myDriverIndex = ++driverCount
        return {
          kind: 'agy',
          async ensureConnected(_persistedId, model) {
            connectedModels.push({ driverIndex: myDriverIndex, model })
            return 'ext-aba-interrupted'
          },
          async runTurn(request, onEvent) {
            turnIndex += 1
            turns.push({ model: request.model, modelChangedSinceStart: request.modelChangedSinceStart })
            if (turnIndex === 2) {
              return { status: 'interrupted' }
            }
            if (turnIndex === 4) {
              return { status: 'failed', errorMessage: 'boom' }
            }
            onEvent({ type: 'text-delta', text: `ok:${request.model}` })
            return { status: 'completed' }
          },
          async close() {},
        }
      },
    }

    const mem = createMemorySession('session-aba-fail', 'agy')
    const agent = new ExternalAgent({
      rootCtx: createFakeRootCtx(),
      id: mem.session.id,
      runtime,
      idleEvictMs: 0,
      options: {},
      session: mem.session,
      projections: mem.projections,
      lastTurn: 0,
    })

    // Turn 1: A completes
    agent.model.select({ provider: 'agy-cli', model: 'model-a' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 't1' }] }))
    await agent.whenIdle()

    // Turn 2: switch A -> B, interrupted mid-turn (driver stays warm; remote runtime may already be on B)
    agent.model.select({ provider: 'agy-cli', model: 'model-b' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 't2' }] }))
    await agent.whenIdle()

    // Turn 3: switch back to A -> MUST report modelChangedSinceStart=true so warm runtime switches back
    agent.model.select({ provider: 'agy-cli', model: 'model-a' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 't3' }] }))
    await agent.whenIdle()

    // Turn 4: switch A -> B, fails (evicts driver so next turn reconnects fresh)
    agent.model.select({ provider: 'agy-cli', model: 'model-b' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 't4' }] }))
    await agent.whenIdle()

    // Turn 5: switch back to A -> fresh driver reconnects directly with model-a
    agent.model.select({ provider: 'agy-cli', model: 'model-a' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 't5' }] }))
    await agent.whenIdle()

    expect(driverCount).toBe(2)
    expect(connectedModels[4]).toEqual({ driverIndex: 2, model: 'model-a' })
    expect(turns).toEqual([
      { model: 'model-a', modelChangedSinceStart: false },
      { model: 'model-b', modelChangedSinceStart: true },
      { model: 'model-a', modelChangedSinceStart: true },
      { model: 'model-b', modelChangedSinceStart: true },
      { model: 'model-a', modelChangedSinceStart: false },
    ])
  })

  it('supports DSH >= 0.2.3-alpha.3 nested InboxProjectionState ({ queues, claim }) and records outcome="canceled" on clear/remove', async () => {
    const specs = resolveRuntimeSpecs([])
    const agySpec = specs.find((s) => s.id === 'agy')!
    const receivedTexts: string[] = []
    const runtimeDef: ExternalRuntimeDefinition = {
      id: 'agy',
      name: agySpec.name,
      description: agySpec.description,
      providerId: agySpec.providerId,
      defaultModel: agySpec.defaultModel,
      fallbackModels: agySpec.models,
      command: 'agy',
      createDriver: () => ({
        kind: 'agy',
        async ensureConnected() {
          return 'ext-inbox-v3'
        },
        async runTurn(req: ExternalTurnRequest, onEvent) {
          const first = req.messages[0]?.content.find((b) => b.type === 'text')
          if (first && first.type === 'text') receivedTexts.push(first.text)
          onEvent({ type: 'text-delta', text: 'ack' })
          return { status: 'completed' }
        },
        async close() {},
      }),
    }

    const base = createMemorySession('session-inbox-v3', 'agy')
    const claimState: { pending: unknown[]; interrupted: unknown[] } = {
      pending: [],
      interrupted: [createUserMessage({ content: [{ type: 'text', text: 'interrupted-msg' }] })],
    }
    const nestedProjections = {
      modelSelection: base.projections.modelSelection,
      inbox: () => ({
        queues: base.projections.inbox(),
        claim: claimState,
      }),
    }

    const agent = new ExternalAgent({
      rootCtx: createFakeRootCtx(),
      id: base.session.id,
      runtime: runtimeDef,
      idleEvictMs: 60_000,
      options: {},
      session: base.session,
      projections: nestedProjections,
      lastTurn: 0,
    })

    agent.inbox.restoreInterrupted()
    expect(agent.inbox.nextTurn).toHaveLength(1)
    agent.inbox.clear()
    expect(agent.inbox.hasPending).toBe(false)
    const cancelEvent = base.events.find(
      (ev) =>
        ev.type === 'agent/inbox/spliced' &&
        (ev.data as { removedCount?: number; outcome?: string }).removedCount === 1,
    )
    expect((cancelEvent?.data as { outcome?: string } | undefined)?.outcome).toBe('canceled')

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'hello-alpha-3' }] }))
    await agent.whenIdle()
    expect(receivedTexts).toEqual(['hello-alpha-3'])
  })

  it('delivers mid-turn steer via trySteerActiveTurn and Web UI agent.steer() without interrupting the active turn', async () => {
    const specs = resolveRuntimeSpecs([])
    const codexSpec = specs.find((s) => s.id === 'codex')!
    const steeredTexts: string[] = []
    let finishTurn!: () => void
    let onTurnStarted!: () => void
    const turnStarted = new Promise<void>((r) => {
      onTurnStarted = r
    })

    const runtimeDef: ExternalRuntimeDefinition = {
      id: 'codex',
      name: codexSpec.name,
      description: codexSpec.description,
      providerId: codexSpec.providerId,
      defaultModel: codexSpec.defaultModel,
      fallbackModels: codexSpec.models,
      command: 'codex',
      createDriver: () => ({
        kind: 'codex',
        externalId: 'thr_live_steer',
        async ensureConnected() {
          return 'thr_live_steer'
        },
        async runTurn(_req, onEvent) {
          onEvent({ type: 'text-delta', text: 'Working...' })
          onTurnStarted()
          await new Promise<void>((resolve) => {
            finishTurn = resolve
          })
          onEvent({ type: 'text-delta', text: `All done (${steeredTexts.join(' + ')})` })
          return { status: 'completed' }
        },
        async steerTurn(messages) {
          for (const m of messages) {
            const t = m.content.find((b) => b.type === 'text')
            if (t && t.type === 'text') steeredTexts.push(t.text)
          }
          return { status: 'steered' }
        },
        async close() {},
      }),
    }

    const mem = createMemorySession('session-live-steer', 'codex')
    const agent = new ExternalAgent({
      rootCtx: createFakeRootCtx(),
      id: mem.session.id,
      runtime: runtimeDef,
      idleEvictMs: 60_000,
      options: {},
      session: mem.session,
      projections: mem.projections,
      lastTurn: 0,
    })

    // Idle trySteerActiveTurn cleanly returns fallback without mutating inbox
    expect(
      await agent.trySteerActiveTurn(
        createUserMessage({ content: [{ type: 'text', text: 'idle-fallback' }] }),
      ),
    ).toBe('fallback')
    expect(agent.inbox.hasPending).toBe(false)

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'main task' }] }))
    await turnStarted

    // 1. Programmatic deterministic steer (Feishu path)
    const outcome = await agent.trySteerActiveTurn(
      createUserMessage({ content: [{ type: 'text', text: 'feishu supplement' }] }),
    )
    expect(outcome).toBe('steered')

    // 2. Web UI inbox steer path
    agent.steer(createUserMessage({ content: [{ type: 'text', text: 'web ui steer' }] }))
    await new Promise((r) => setTimeout(r, 15))
    expect(steeredTexts).toEqual(['feishu supplement', 'web ui steer'])
    expect(agent.inbox.nextStep).toHaveLength(0)

    finishTurn()
    await agent.whenIdle()

    // Only a single turn ran, with all 3 user messages recorded in the session log
    const turnStarts = mem.events.filter((e) => e.type === 'turn/start')
    expect(turnStarts).toHaveLength(1)
    const userMsgs = mem.events.filter((e) => e.type === 'user/message')
    expect(userMsgs).toHaveLength(3)
  })

  it('persists profile providerId on profile-bound sessions and migrates legacy base provider selections without losing model/effort', async () => {
    const profile: ExternalRuntimeProfile = {
      id: 'demo-proxy',
      runtimeId: 'claude-code',
      name: 'Demo Proxy',
      source: 'user',
      defaultModel: 'gpt-6.1-sol',
    }
    const resolveProfile = vi.fn((runtimeId: string, profileId: string) =>
      runtimeId === 'claude-code' && profileId === 'demo-proxy' ? profile : undefined,
    )
    const runtime: ExternalRuntimeDefinition = {
      id: 'claude-code',
      displayName: 'ClaudeCode',
      description: 'Test',
      providerId: 'claude-code-cli',
      defaultModel: 'default',
      fallbackModels: [{ id: 'default', name: 'Default (recommended)' }],
      probeModels: async () => [],
      createDriver: () => ({
        kind: 'claude-code',
        async ensureConnected() {
          return 'ext-claude-1'
        },
        async runTurn(_request, onEvent) {
          onEvent({ type: 'text-delta', text: 'ok' })
          return { status: 'completed' }
        },
        async close() {},
      }),
    }

    const seed = [
      {
        type: EXTERNAL_LAUNCH_RECORD_TYPE,
        seq: 0,
        time: Date.now(),
        data: { runtimeId: 'claude-code', profileId: 'demo-proxy' },
        ignorable: true,
      },
    ] as unknown as SessionEvent[]
    const mem = createMemorySession('session-profile-migrate', 'claude-code', seed)
    const agent = new ExternalAgent({
      rootCtx: createFakeRootCtx(),
      id: mem.session.id,
      runtime,
      resolveProfile,
      idleEvictMs: 0,
      options: {},
      session: mem.session,
      projections: mem.projections,
      lastTurn: 0,
    })

    // Simulate legacy persisted selection under base `claude-code-cli` with profile-only model
    agent.model.select({
      provider: 'claude-code-cli',
      model: 'gemini-4-neon',
      reasoningEffort: brandString<ReasoningEffortId>('xhigh'),
    })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'hello' }] }))
    await agent.whenIdle()

    // Persisted model selection upgrades provider to profile providerId while preserving model & effort
    expect(agent.model.current()).toEqual({
      provider: 'claude-code--demo-proxy-cli',
      model: 'gemini-4-neon',
      reasoningEffort: 'xhigh',
    })
  })
})

describe('ExternalAgent controlled single-attempt runtime crash recovery (Scheme A)', () => {
  function makeCrashError(detail = '[acp-server-20261209-1234.log]\nError: read /dev/stdin: bad file descriptor') {
    return new StdioProcessExitError(
      `acp(agy) exited unexpectedly (code=1, signal=null)\n${detail}`,
      {
        label: 'acp(agy)',
        pid: 1234,
        code: 1,
        signal: null,
        reason: 'exit',
        diagnostics: detail,
      },
    )
  }

  it('recovers once in-place within the same turn, closes dangling tool calls and partial fragments, and completes cleanly', async () => {
    const receivedPrompts: string[][] = []
    const resumedIds: Array<string | undefined> = []
    const abandonedIds: string[] = []
    let attempt = 0

    const runtime: ExternalRuntimeDefinition = {
      id: 'agy',
      displayName: 'Antigravity',
      description: 'Test',
      providerId: 'agy-cli',
      defaultModel: 'gemini-4-neon',
      fallbackModels: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
      probeModels: async () => [],
      createDriver: () => {
        let extId: string | undefined
        return {
          kind: 'agy',
          get externalId() {
            return extId
          },
          supportsCrashRecovery: true,
          markCrashRecoveryAbandoned: (id) => {
            abandonedIds.push(id)
          },
          async ensureConnected(existingId) {
            resumedIds.push(existingId)
            extId = existingId ?? 'ext-crash-1'
            return extId
          },
          async runTurn(request, onEvent) {
            attempt += 1
            receivedPrompts.push(
              request.messages.map((m) =>
                m.content
                  .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
                  .map((b) => b.text)
                  .join(''),
              ),
            )
            if (attempt === 1) {
              onEvent({ type: 'text-delta', text: 'partial broken text before crash' })
              onEvent({ type: 'tool-start', callId: 'tc_crashed_1', name: 'run_command', arguments: '{"cmd":"test"}' })
              throw makeCrashError()
            }
            onEvent({ type: 'text-delta', text: 'final recovered answer' })
            return { status: 'completed' }
          },
          async close() {},
        }
      },
    }

    const mem = createMemorySession('session-crash-recover-ok', 'agy')
    const agent = new ExternalAgent({
      rootCtx: createFakeRootCtx(),
      id: mem.session.id,
      runtime,
      idleEvictMs: 0,
      options: { provider: 'agy-cli', model: 'gemini-4-neon' },
      session: mem.session,
      projections: mem.projections,
      lastTurn: 0,
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'finish my task' }] }))
    await agent.whenIdle()

    expect(attempt).toBe(2)
    expect(resumedIds).toEqual([undefined, 'ext-crash-1'])
    expect(abandonedIds).toEqual([])
    // Attempt 1 received original user prompt; attempt 2 received concise crash recovery prompt only.
    expect(receivedPrompts[0]).toEqual(['finish my task'])
    expect(receivedPrompts[1]).toHaveLength(1)
    expect(receivedPrompts[1]![0]).toContain('<runtime_crash_recovery attempt="1">')

    // DSH session log stays inside a single turn, closes dangling tool call, and never appends a synthetic user message.
    expect(mem.events.filter((e) => e.type === 'turn/start')).toHaveLength(1)
    expect(mem.events.filter((e) => e.type === 'user/message')).toHaveLength(1)
    const toolResults = mem.events.filter((e) => e.type === 'tool/result')
    expect(toolResults).toHaveLength(1)
    expect(
      (toolResults[0] as unknown as { data: { message: { toolCallId: string; isError: boolean } } })
        .data.message,
    ).toMatchObject({ toolCallId: 'tc_crashed_1', isError: true })

    const assistantMsgs = mem.events.filter((e) => e.type === 'assistant/message')
    const finalMsg = assistantMsgs[assistantMsgs.length - 1] as unknown as {
      data: { interrupted?: boolean; message: { content: Array<{ type: string; text?: string }> } }
    }
    expect(finalMsg.data.interrupted).toBeUndefined()
    expect(finalMsg.data.message.content).toEqual([{ type: 'text', text: 'final recovered answer' }])

    const turnEnds = mem.events.filter((e) => e.type === 'turn/end')
    expect(turnEnds).toHaveLength(1)
    expect((turnEnds[0] as unknown as { data: { reason: { kind: string } } }).data.reason).toEqual({
      kind: 'completed',
    })
  })

  it('includes original user prompt when crash happens with zero prior events', async () => {
    const receivedPrompts: string[][] = []
    let attempt = 0

    const runtime: ExternalRuntimeDefinition = {
      id: 'agy',
      displayName: 'Antigravity',
      description: 'Test',
      providerId: 'agy-cli',
      defaultModel: 'gemini-4-neon',
      fallbackModels: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
      probeModels: async () => [],
      createDriver: () => {
        let extId: string | undefined
        return {
          kind: 'agy',
          get externalId() {
            return extId
          },
          supportsCrashRecovery: true,
          async ensureConnected(existingId) {
            extId = existingId ?? 'ext-zero-ev'
            return extId
          },
          async runTurn(request, onEvent) {
            attempt += 1
            receivedPrompts.push(
              request.messages.map((m) =>
                m.content
                  .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
                  .map((b) => b.text)
                  .join(''),
              ),
            )
            if (attempt === 1) {
              throw makeCrashError()
            }
            onEvent({ type: 'text-delta', text: 'done after zero-event crash' })
            return { status: 'completed' }
          },
          async close() {},
        }
      },
    }

    const mem = createMemorySession('session-crash-zero-ev', 'agy')
    const agent = new ExternalAgent({
      rootCtx: createFakeRootCtx(),
      id: mem.session.id,
      runtime,
      idleEvictMs: 0,
      options: { provider: 'agy-cli', model: 'gemini-4-neon' },
      session: mem.session,
      projections: mem.projections,
      lastTurn: 0,
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'original ask' }] }))
    await agent.whenIdle()

    expect(attempt).toBe(2)
    expect(receivedPrompts[1]).toHaveLength(2)
    expect(receivedPrompts[1]![0]).toContain('<runtime_crash_recovery attempt="1">')
    expect(receivedPrompts[1]![1]).toBe('original ask')
  })

  it('caps recovery at 1 attempt, marks abandoned session for background cancellation, and surfaces PID log diagnostics on second crash', async () => {
    const abandonedIds: string[] = []
    let attempt = 0

    const runtime: ExternalRuntimeDefinition = {
      id: 'agy',
      displayName: 'Antigravity',
      description: 'Test',
      providerId: 'agy-cli',
      defaultModel: 'gemini-4-neon',
      fallbackModels: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
      probeModels: async () => [],
      createDriver: () => {
        let extId: string | undefined
        return {
          kind: 'agy',
          get externalId() {
            return extId
          },
          supportsCrashRecovery: true,
          markCrashRecoveryAbandoned: (id) => {
            abandonedIds.push(id)
          },
          async ensureConnected(existingId) {
            extId = existingId ?? 'ext-double-crash'
            return extId
          },
          async runTurn() {
            attempt += 1
            throw makeCrashError(`[acp-server-20261209-${attempt}.log]\nError: crash #${attempt}`)
          },
          async close() {},
        }
      },
    }

    const mem = createMemorySession('session-crash-cap', 'agy')
    const agent = new ExternalAgent({
      rootCtx: createFakeRootCtx(),
      id: mem.session.id,
      runtime,
      idleEvictMs: 0,
      options: { provider: 'agy-cli', model: 'gemini-4-neon' },
      session: mem.session,
      projections: mem.projections,
      lastTurn: 0,
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'trigger double crash' }] }))
    await agent.whenIdle()

    expect(attempt).toBe(2)
    expect(abandonedIds).toEqual(['ext-double-crash'])
    const turnEnd = mem.events.find((e) => e.type === 'turn/end') as unknown as {
      data: { reason: { kind: string; error?: { message: string } } }
    }
    expect(turnEnd.data.reason.kind).toBe('error')
    expect(turnEnd.data.reason.error?.message).toContain('[acp-server-20261209-2.log]')
    expect(turnEnd.data.reason.error?.message).toContain('Error: crash #2')
  })

  it('does not retry on user abort, non-exit errors, or drivers without supportsCrashRecovery', async () => {
    const abandonedIds: string[] = []
    let abortedAttempts = 0
    const abortableRuntime: ExternalRuntimeDefinition = {
      id: 'agy',
      displayName: 'Antigravity',
      description: 'Test',
      providerId: 'agy-cli',
      defaultModel: 'gemini-4-neon',
      fallbackModels: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
      probeModels: async () => [],
      createDriver: () => ({
        kind: 'agy',
        externalId: 'ext-abort-crash',
        supportsCrashRecovery: true,
        markCrashRecoveryAbandoned: (id) => abandonedIds.push(id),
        async ensureConnected() {
          return 'ext-abort-crash'
        },
        async runTurn(_req, _onEvent, signal) {
          abortedAttempts += 1
          await new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => resolve(), { once: true })
          })
          throw makeCrashError()
        },
        async close() {},
      }),
    }

    const memAbort = createMemorySession('session-crash-aborted', 'agy')
    const agentAbort = new ExternalAgent({
      rootCtx: createFakeRootCtx(),
      id: memAbort.session.id,
      runtime: abortableRuntime,
      idleEvictMs: 0,
      options: { provider: 'agy-cli', model: 'gemini-4-neon' },
      session: memAbort.session,
      projections: memAbort.projections,
      lastTurn: 0,
    })
    agentAbort.followup(createUserMessage({ content: [{ type: 'text', text: 'stop me' }] }))
    while (abortedAttempts === 0) {
      await new Promise((r) => setTimeout(r, 5))
    }
    agentAbort.cancel({ kind: 'user' })
    await agentAbort.whenIdle()
    expect(abortedAttempts).toBe(1)
    expect(abandonedIds).toEqual(['ext-abort-crash'])
    const abortEnd = memAbort.events.find((e) => e.type === 'turn/end') as unknown as {
      data: { reason: { kind: string } }
    }
    expect(abortEnd.data.reason.kind).toBe('aborted')

    // Driver without supportsCrashRecovery must never retry even on StdioProcessExitError.
    let nonRecoverAttempts = 0
    const nonRecoverRuntime: ExternalRuntimeDefinition = {
      id: 'claude-code',
      displayName: 'ClaudeCode',
      description: 'Test',
      providerId: 'claude-code-cli',
      defaultModel: 'default',
      fallbackModels: [{ id: 'default', name: 'Default' }],
      probeModels: async () => [],
      createDriver: () => ({
        kind: 'claude-code',
        externalId: 'ext-cc-1',
        async ensureConnected() {
          return 'ext-cc-1'
        },
        async runTurn() {
          nonRecoverAttempts += 1
          throw makeCrashError()
        },
        async close() {},
      }),
    }
    const memNonRecover = createMemorySession('session-no-recover', 'claude-code')
    const agentNonRecover = new ExternalAgent({
      rootCtx: createFakeRootCtx(),
      id: memNonRecover.session.id,
      runtime: nonRecoverRuntime,
      idleEvictMs: 0,
      options: { provider: 'claude-code-cli', model: 'default' },
      session: memNonRecover.session,
      projections: memNonRecover.projections,
      lastTurn: 0,
    })
    agentNonRecover.followup(createUserMessage({ content: [{ type: 'text', text: 'fail once' }] }))
    await agentNonRecover.whenIdle()
    expect(nonRecoverAttempts).toBe(1)
  })

  it('fails closed in send/followup/steer/inject once disposed without writing to inbox', async () => {
    const runtime: ExternalRuntimeDefinition = {
      id: 'claude-code',
      displayName: 'ClaudeCode',
      description: 'Test',
      providerId: 'claude-code-cli',
      defaultModel: 'default',
      fallbackModels: [{ id: 'default', name: 'Default' }],
      probeModels: async () => [],
      createDriver: () => ({
        kind: 'claude-code',
        async ensureConnected() {
          return 'ext-disposed-1'
        },
        async runTurn() {
          return { status: 'completed' }
        },
        async close() {},
      }),
    }

    const mem = createMemorySession('session-disposed-send', 'claude-code')
    const agent = new ExternalAgent({
      rootCtx: createFakeRootCtx(),
      id: mem.session.id,
      runtime,
      idleEvictMs: 0,
      options: { provider: 'claude-code-cli', model: 'default' },
      session: mem.session,
      projections: mem.projections,
      lastTurn: 0,
    })

    const eventsBefore = mem.events.length
    agent.cancel({ kind: 'disposed' })
    await agent.disposeExternal()

    const msg = createUserMessage({ content: [{ type: 'text', text: 'late message' }] })
    expect(() => agent.send(msg, 'next-turn', true)).toThrow(/disposed/i)
    expect(() => agent.followup(msg)).toThrow(/disposed/i)
    expect(() => agent.steer(msg)).toThrow(/disposed/i)
    expect(() => agent.inject(msg)).toThrow(/disposed/i)
    expect(agent.inbox.hasPending).toBe(false)
    expect(mem.events.length).toBe(eventsBefore)
  })
})
