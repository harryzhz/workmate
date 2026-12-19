import { Context } from '@deepseek-ai/cordis'
import type { InboxState, ModelSelectionProjectionState } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, type ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import {
  AcpRuntimeClient,
  type AcpPromptBlock,
  type AcpTurnRunOptions,
} from '@workmate/runtime-acp'
import { CodexRuntimeClient } from '@workmate/runtime-codex'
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

import { ExternalAgent } from '../src/external-agent.js'
import { ACP_POOL_PROTOCOL_VERSION } from '../src/runtime/acp-pool.js'
import { createAcpRuntime, executeAcpHandleTurn } from '../src/runtime/acp-runtime.js'
import { createCodexRuntime } from '../src/runtime/codex-runtime.js'
import { resolveRuntimeSpecs } from '../src/runtime/config.js'
import type { ExternalRuntimeDefinition } from '../src/runtime/definition.js'
import {
  AGY_HEADLESS_SWARM_SYSTEM_PROMPT,
  CLAUDE_CODE_SWARM_SESSION_META,
  SWARM_ORCHESTRATION_GUIDANCE,
  SWARM_PROMPT_IDLE_TIMEOUT_MS,
  appendSwarmOrchestrationGuidance,
  injectSwarmGuidanceIntoAcpBlocks,
  prependNativeSlashIfNeeded,
  readSessionTeamMode,
} from '../src/runtime/swarm-mode.js'
import type {
  ExternalDriverConnectOptions,
  ExternalRuntimeDriver,
  ExternalTurnRequest,
} from '../src/types.js'

function createMemorySession(
  id: string,
  agentPreset: string,
  options: { readonly seedEvents?: SessionEvent[]; readonly inheritedEventCount?: number } = {},
) {
  const events: SessionEvent[] = [...(options.seedEvents ?? [])]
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
    header: {
      cwd: '/workspace/demo',
      agentPreset,
      ...(options.inheritedEventCount !== undefined
        ? { inheritedEventCount: options.inheritedEventCount }
        : {}),
    },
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
      inbox: () =>
        ({
          'next-turn': [...inboxState['next-turn']],
          'next-step': [...inboxState['next-step']],
        }) as unknown as InboxState,
    },
  }
}

describe('External runtime Swarm mode SSOT & capability helpers', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })
  it('exposes ACP_POOL_PROTOCOL_VERSION === 10 and accurate builtin Swarm capability declarations', () => {
    expect(ACP_POOL_PROTOCOL_VERSION).toBe(10)
    const byId = new Map(resolveRuntimeSpecs([]).map((s) => [s.id, s.swarmCapability]))
    expect(byId.get('agy')).toEqual({
      supported: true,
      strategy: 'native-slash',
      requiresLeadingSlashPrompt: true,
    })
    expect(byId.get('claude-code')).toEqual({
      supported: true,
      strategy: 'acp-session-meta',
      injectsOrchestrationGuidance: true,
    })
    expect(byId.get('codex')).toEqual({
      supported: true,
      strategy: 'app-server-config',
      injectsOrchestrationGuidance: true,
    })
    expect(byId.get('trae')).toEqual({
      supported: true,
      strategy: 'app-server-config',
      injectsOrchestrationGuidance: true,
    })
    expect(CLAUDE_CODE_SWARM_SESSION_META).toEqual({
      claudeCode: {
        options: {
          settings: {
            teammateMode: 'in-process',
            env: {
              CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1',
            },
          },
        },
      },
    })
    expect(AGY_HEADLESS_SWARM_SYSTEM_PROMPT).toContain('alt+s')
    expect(AGY_HEADLESS_SWARM_SYSTEM_PROMPT).toContain('/swarm board')
  })

  it('reads team/mode from session event log respecting inheritedEventCount', () => {
    const inherited = createMemorySession('s-inherited', 'agy', {
      inheritedEventCount: 2,
      seedEvents: [
        { type: 'team/mode', seq: 0, time: 1, data: { enabled: true } } as unknown as SessionEvent,
        { type: 'turn/start', seq: 1, time: 2, data: { turn: 1 } } as unknown as SessionEvent,
      ],
    })
    expect(readSessionTeamMode(inherited.session)).toBe(false)

    inherited.session.append('team/mode' as never, { enabled: true } as never)
    expect(readSessionTeamMode(inherited.session)).toBe(true)

    inherited.session.append('team/mode' as never, { enabled: false } as never)
    expect(readSessionTeamMode(inherited.session)).toBe(false)
  })

  it('normalizes leading /swarm and idempotently injects orchestration guidance', () => {
    expect(prependNativeSlashIfNeeded([{ type: 'text', text: 'Refactor auth' }])).toEqual([
      { type: 'text', text: '/swarm Refactor auth' },
    ])
    expect(
      prependNativeSlashIfNeeded([
        { type: 'text', text: '/swarm Refactor auth\n\n<system_reminder>ctx</system_reminder>' },
      ]),
    ).toEqual([
      { type: 'text', text: '/swarm Refactor auth\n\n<system_reminder>ctx</system_reminder>' },
    ])
    expect(
      prependNativeSlashIfNeeded([
        {
          type: 'text',
          text: '<system_reminder>\nctx\n</system_reminder>\n\n<user_message>\nAnalyze race conditions\n</user_message>',
        },
      ]),
    ).toEqual([
      {
        type: 'text',
        text: '/swarm Analyze race conditions\n\n<system_reminder>\nctx\n</system_reminder>',
      },
    ])
    expect(
      prependNativeSlashIfNeeded([
        {
          type: 'text',
          text: '<system_reminder>\nctx\n</system_reminder>\n\n<user_message>/swarm Already prefixed</user_message>',
        },
      ]),
    ).toEqual([
      {
        type: 'text',
        text: '/swarm Already prefixed\n\n<system_reminder>\nctx\n</system_reminder>',
      },
    ])
    expect(
      prependNativeSlashIfNeeded([{ type: 'image', mimeType: 'image/png', data: 'abc' }]),
    ).toEqual([
      { type: 'text', text: '/swarm' },
      { type: 'image', mimeType: 'image/png', data: 'abc' },
    ])

    const withGuidance = appendSwarmOrchestrationGuidance('Audit modules')
    expect(withGuidance).toContain(SWARM_ORCHESTRATION_GUIDANCE)
    expect(appendSwarmOrchestrationGuidance(withGuidance)).toBe(withGuidance)

    const blocks = injectSwarmGuidanceIntoAcpBlocks([{ type: 'text', text: 'Audit modules' }])
    expect(blocks).toHaveLength(2)
    expect(injectSwarmGuidanceIntoAcpBlocks(blocks)).toHaveLength(2)
  })

  it('consumes team/mode, one-shot followupWithSwarm without persisting team/mode, and suppress-session', async () => {
    const observedConnect: Array<ExternalDriverConnectOptions | undefined> = []
    const observedSwarmModes: Array<ExternalTurnRequest['swarmMode']> = []

    const createDriver = (): ExternalRuntimeDriver => ({
      kind: 'claude-code',
      externalId: 'ext-1',
      async ensureConnected(_existingId, _model, _effort, _sig, opts) {
        observedConnect.push(opts)
        return 'ext-1'
      },
      async runTurn(request, onEvent) {
        observedSwarmModes.push(request.swarmMode)
        onEvent({ type: 'text-delta', text: 'ok' })
        return { status: 'completed' }
      },
      async close() {},
    })

    const spec = resolveRuntimeSpecs([]).find((s) => s.id === 'claude-code')!
    const runtime: ExternalRuntimeDefinition = {
      id: spec.id,
      displayName: spec.displayName,
      description: spec.description,
      providerId: spec.providerId,
      defaultModel: spec.defaultModel,
      fallbackModels: spec.fallbackModels,
      swarmCapability: spec.swarmCapability,
      probeModels: async () => spec.fallbackModels,
      createDriver,
    }

    const mem = createMemorySession('s-ext-swarm', 'claude-code')
    const agent = new ExternalAgent({
      rootCtx: new Context(),
      id: mem.session.id,
      runtime,
      idleEvictMs: 0,
      options: { provider: spec.providerId, model: spec.defaultModel },
      session: mem.session,
      projections: mem.projections,
      lastTurn: 0,
    })

    // 1. One-shot swarm does NOT persist team/mode; subsequent normal turn runs without swarm
    agent.followupWithSwarm(
      createUserMessage({ content: [{ type: 'text', text: 'swarm task' }], source: { kind: 'user' } }),
      'one-shot',
    )
    await agent.whenIdle()
    expect(readSessionTeamMode(mem.session)).toBe(false)

    agent.followup(
      createUserMessage({ content: [{ type: 'text', text: 'normal task' }], source: { kind: 'user' } }),
    )
    await agent.whenIdle()

    // 2. Enabling session team/mode activates 'session' mode for subsequent turns
    mem.session.append('team/mode' as never, { enabled: true } as never)
    agent.followup(
      createUserMessage({ content: [{ type: 'text', text: 'web ui toggle task' }], source: { kind: 'user' } }),
    )
    await agent.whenIdle()

    // 3. suppress-session overrides active team/mode for a single peer-collab turn
    agent.followupWithSwarm(
      createUserMessage({ content: [{ type: 'text', text: 'peer collab hop' }], source: { kind: 'user' } }),
      'suppress-session',
    )
    await agent.whenIdle()

    expect(observedSwarmModes).toEqual(['one-shot', undefined, 'session', undefined])
    expect(observedConnect).toEqual([
      { swarmActive: true },
      undefined,
      { swarmActive: true },
      undefined,
    ])
    await agent.disposeExternal()
  })

  it('executeAcpHandleTurn prepends /swarm for native-slash, injects guidance for acp-session-meta, and widens idleTimeoutMs to 60m', async () => {
    const ctx = new Context()
    const mem = createMemorySession('s-acp-turn', 'agy')
    const dummyAgent = { session: mem.session } as unknown as ExternalAgent
    const seenPrompts: Array<{ blocks: readonly AcpPromptBlock[]; opts?: AcpTurnRunOptions }> = []

    const fakeHandle = {
      setModel: vi.fn(async () => {}),
      setThoughtLevel: vi.fn(async () => {}),
      runTurn: vi.fn(
        async (
          blocks: readonly AcpPromptBlock[],
          _handlers?: unknown,
          _signal?: AbortSignal,
          opts?: AcpTurnRunOptions,
        ) => {
          seenPrompts.push({ blocks, opts })
          return { text: 'ok', stopReason: 'end_turn' }
        },
      ),
    }

    // 1. native-slash (agy) with Web UI plain text
    await executeAcpHandleTurn(
      ctx,
      dummyAgent,
      fakeHandle,
      {
        messages: [
          createUserMessage({ content: [{ type: 'text', text: 'Inspect module' }], source: { kind: 'user' } }),
        ],
        model: 'gemini-4-neon',
        modelChangedSinceStart: false,
        swarmMode: 'session',
      },
      () => {},
      new AbortController().signal,
      undefined,
      { supported: true, strategy: 'native-slash', requiresLeadingSlashPrompt: true },
    )
    expect(seenPrompts[0]?.blocks).toEqual([{ type: 'text', text: '/swarm Inspect module' }])
    expect(seenPrompts[0]?.opts).toEqual({ idleTimeoutMs: SWARM_PROMPT_IDLE_TIMEOUT_MS })

    // 2. acp-session-meta (claude-code) appends orchestration guidance & widens idle timeout
    await executeAcpHandleTurn(
      ctx,
      dummyAgent,
      fakeHandle,
      {
        messages: [
          createUserMessage({ content: [{ type: 'text', text: 'Review codebase' }], source: { kind: 'user' } }),
        ],
        model: 'opus',
        modelChangedSinceStart: false,
        swarmMode: 'one-shot',
      },
      () => {},
      new AbortController().signal,
      undefined,
      { supported: true, strategy: 'acp-session-meta', injectsOrchestrationGuidance: true },
    )
    expect(seenPrompts[1]?.blocks).toEqual([
      { type: 'text', text: 'Review codebase' },
      { type: 'text', text: SWARM_ORCHESTRATION_GUIDANCE },
    ])
    expect(seenPrompts[1]?.opts).toEqual({ idleTimeoutMs: SWARM_PROMPT_IDLE_TIMEOUT_MS })
  })

  it('bidirectionally hot-swaps claude-code (dedicated & pooled) and codex/trae without clobbering default multi_agent_v2 on ordinary turns', async () => {
    const ctx = new Context()

    // 1. Claude Code ACP dedicated driver: normal -> swarm -> normal (bidirectional) + runTurn sync
    const acpStarts: unknown[] = []
    const acpClosed: string[] = []
    const acpSetModelCalls: string[] = []
    let acpSessionId: string | undefined
    vi.spyOn(AcpRuntimeClient.prototype, 'isConnected', 'get').mockImplementation(
      () => acpSessionId !== undefined,
    )
    vi.spyOn(AcpRuntimeClient.prototype, 'sessionId', 'get').mockImplementation(() => acpSessionId)
    vi.spyOn(AcpRuntimeClient.prototype, 'startOrResume').mockImplementation(async (opts) => {
      acpStarts.push(opts)
      acpSessionId = opts?.sessionId ?? 'sess_claude_live'
      return acpSessionId
    })
    vi.spyOn(AcpRuntimeClient.prototype, 'closeSession').mockImplementation(async (sid) => {
      acpClosed.push(sid)
      acpSessionId = undefined
    })
    vi.spyOn(AcpRuntimeClient.prototype, 'setModel').mockImplementation(async (m) => {
      acpSetModelCalls.push(m)
    })
    vi.spyOn(AcpRuntimeClient.prototype, 'setThoughtLevel').mockResolvedValue(undefined)
    vi.spyOn(AcpRuntimeClient.prototype, 'runTurn').mockResolvedValue({
      text: 'ok',
      stopReason: 'end_turn',
    })
    vi.spyOn(AcpRuntimeClient.prototype, 'close').mockResolvedValue(undefined)

    const claudeSpec = resolveRuntimeSpecs([]).find((s) => s.id === 'claude-code')!
    const claudeDef = createAcpRuntime(claudeSpec)
    const claudeMem = createMemorySession('s-claude-hotswap', 'claude-code')
    const claudeDriver = claudeDef.createDriver({
      ctx,
      agent: { id: claudeMem.session.id, session: claudeMem.session } as unknown as ExternalAgent,
    })

    // First turn (normal): connects without CLAUDE_CODE_SWARM_SESSION_META
    expect(await claudeDriver.ensureConnected(undefined, 'opus', 'high')).toBe('sess_claude_live')
    expect(acpStarts[0]).toEqual({ modelId: 'opus', thoughtLevel: 'high' })

    // Second turn (Swarm active): closes current session and resumes same sessionId with AGENT_TEAMS meta
    expect(
      await claudeDriver.ensureConnected('sess_claude_live', 'opus', 'high', undefined, {
        swarmActive: true,
      }),
    ).toBe('sess_claude_live')
    expect(acpClosed).toEqual(['sess_claude_live'])
    expect(acpStarts[1]).toEqual({
      sessionId: 'sess_claude_live',
      modelId: 'opus',
      thoughtLevel: 'high',
      sessionMeta: CLAUDE_CODE_SWARM_SESSION_META,
    })

    // Third turn (one-shot ended / `/swarm off` / `suppress-session`): closes & resumes WITHOUT sessionMeta
    expect(await claudeDriver.ensureConnected('sess_claude_live', 'opus', 'high')).toBe(
      'sess_claude_live',
    )
    expect(acpClosed).toEqual(['sess_claude_live', 'sess_claude_live'])
    expect(acpStarts[2]).toEqual({
      sessionId: 'sess_claude_live',
      modelId: 'opus',
      thoughtLevel: 'high',
    })

    // Direct runTurn hot-switch on -> off also resets modelChangedSinceStart (avoids redundant setModel)
    await claudeDriver.runTurn(
      {
        messages: [createUserMessage({ content: [{ type: 'text', text: 'swarm via runTurn' }], source: { kind: 'user' } })],
        model: 'sonnet',
        modelChangedSinceStart: true,
        swarmMode: 'one-shot',
      },
      () => {},
      new AbortController().signal,
    )
    expect(acpStarts[3]).toEqual({
      sessionId: 'sess_claude_live',
      modelId: 'sonnet',
      sessionMeta: CLAUDE_CODE_SWARM_SESSION_META,
    })
    expect(acpSetModelCalls).toEqual([])

    await claudeDriver.runTurn(
      {
        messages: [createUserMessage({ content: [{ type: 'text', text: 'back to normal' }], source: { kind: 'user' } })],
        model: 'sonnet',
        modelChangedSinceStart: true,
      },
      () => {},
      new AbortController().signal,
    )
    expect(acpStarts[4]).toEqual({
      sessionId: 'sess_claude_live',
      modelId: 'sonnet',
    })
    expect(acpSetModelCalls).toEqual([])
    await claudeDriver.close()

    // 2. Claude Code pooled ACP driver: bidirectional ensureConnected + runTurn switch
    const poolOpenCalls: unknown[] = []
    let poolReleaseCount = 0
    const poolSetModelCalls: string[] = []
    const fakePool = {
      openSession: vi.fn(async (_profile, startOpts) => {
        poolOpenCalls.push(startOpts)
        const handle = {
          sessionId: startOpts.sessionId ?? 'sess_pooled_1',
          isOpen: true,
          setModel: vi.fn(async (m: string) => {
            poolSetModelCalls.push(m)
          }),
          setThoughtLevel: vi.fn(async () => {}),
          runTurn: vi.fn(async () => ({ text: 'ok', stopReason: 'end_turn' })),
        }
        return {
          handle,
          release: async () => {
            poolReleaseCount += 1
            handle.isOpen = false
          },
        }
      }),
      invalidateProfile: vi.fn(),
      disposeAll: vi.fn(async () => {}),
      markCrashSessionAbandoned: vi.fn(),
    }
    const pooledClaudeDef = createAcpRuntime(
      { ...claudeSpec, poolProcesses: true },
      { pool: fakePool as never },
    )
    const pooledDriver = pooledClaudeDef.createDriver({
      ctx,
      agent: { id: claudeMem.session.id, session: claudeMem.session } as unknown as ExternalAgent,
    })
    expect(await pooledDriver.ensureConnected(undefined, 'opus')).toBe('sess_pooled_1')
    expect(poolOpenCalls[0]).not.toHaveProperty('sessionMeta')
    // Switch on via ensureConnected
    expect(
      await pooledDriver.ensureConnected('sess_pooled_1', 'opus', undefined, undefined, {
        swarmActive: true,
      }),
    ).toBe('sess_pooled_1')
    expect(poolReleaseCount).toBe(1)
    expect(poolOpenCalls[1]).toMatchObject({
      sessionId: 'sess_pooled_1',
      sessionMeta: CLAUDE_CODE_SWARM_SESSION_META,
    })
    // Switch back off via runTurn (e.g. suppress-session / ordinary follow-up)
    await pooledDriver.runTurn(
      {
        messages: [createUserMessage({ content: [{ type: 'text', text: 'normal follow-up' }], source: { kind: 'user' } })],
        model: 'opus',
        modelChangedSinceStart: true,
      },
      () => {},
      new AbortController().signal,
    )
    expect(poolReleaseCount).toBe(2)
    expect(poolOpenCalls[2]).toMatchObject({ sessionId: 'sess_pooled_1', modelId: 'opus' })
    expect(poolOpenCalls[2]).not.toHaveProperty('sessionMeta')
    expect(poolSetModelCalls).toEqual([])
    await pooledDriver.close()

    // 3. Codex / TRAE driver: ordinary turns NEVER send enableMultiAgentV2: false;
    //    only revokes when WorkMate itself enabled Swarm (`one-shot -> normal`, `on -> off`, `suppress-session`).
    const codexStarts: unknown[] = []
    const codexTurnTexts: string[] = []
    let codexThreadId: string | undefined
    vi.spyOn(CodexRuntimeClient.prototype, 'isConnected', 'get').mockImplementation(
      () => codexThreadId !== undefined,
    )
    vi.spyOn(CodexRuntimeClient.prototype, 'threadId', 'get').mockImplementation(
      () => codexThreadId,
    )
    vi.spyOn(CodexRuntimeClient.prototype, 'startOrResume').mockImplementation(async (opts) => {
      codexStarts.push(opts)
      codexThreadId = opts?.threadId ?? 'thr_codex_live'
      return codexThreadId
    })
    vi.spyOn(CodexRuntimeClient.prototype, 'runTurn').mockImplementation(async (input) => {
      codexTurnTexts.push(input.text)
      return { text: 'done', status: 'completed' }
    })
    vi.spyOn(CodexRuntimeClient.prototype, 'close').mockResolvedValue(undefined)

    const codexSpec = resolveRuntimeSpecs([]).find((s) => s.id === 'codex')!
    const codexDef = createCodexRuntime(codexSpec)
    const codexMem = createMemorySession('s-codex-hotswap', 'codex')
    const codexDriver = codexDef.createDriver({
      ctx,
      agent: { id: codexMem.session.id, session: codexMem.session } as unknown as ExternalAgent,
    })

    // First normal turn: omits enableMultiAgentV2 (respects TRAE/user TOML default)
    expect(await codexDriver.ensureConnected(undefined, 'gpt-6.1-sol', 'high')).toBe(
      'thr_codex_live',
    )
    expect(codexStarts[0]).not.toHaveProperty('enableMultiAgentV2')

    // Second normal turn while never having enabled Swarm: no redundant resume, never sends false
    expect(await codexDriver.ensureConnected('thr_codex_live', 'gpt-6.1-sol', 'high')).toBe(
      'thr_codex_live',
    )
    expect(codexStarts).toHaveLength(1)

    // Third turn (Swarm one-shot): hot-resumes with enableMultiAgentV2: true
    expect(
      await codexDriver.ensureConnected('thr_codex_live', 'gpt-6.1-sol', 'high', undefined, {
        swarmActive: true,
      }),
    ).toBe('thr_codex_live')
    expect(codexStarts[1]).toMatchObject({
      threadId: 'thr_codex_live',
      enableMultiAgentV2: true,
    })

    await codexDriver.runTurn(
      {
        messages: [
          createUserMessage({ content: [{ type: 'text', text: 'Parallel audit' }], source: { kind: 'user' } }),
        ],
        model: 'gpt-6.1-sol',
        modelChangedSinceStart: false,
        swarmMode: 'one-shot',
      },
      () => {},
      new AbortController().signal,
    )
    expect(codexTurnTexts[0]).toContain('Parallel audit')
    expect(codexTurnTexts[0]).toContain(SWARM_ORCHESTRATION_GUIDANCE)

    // Fourth turn (back to normal after one-shot): revokes WorkMate override with enableMultiAgentV2: false
    expect(await codexDriver.ensureConnected('thr_codex_live', 'gpt-6.1-sol', 'high')).toBe(
      'thr_codex_live',
    )
    expect(codexStarts[2]).toMatchObject({
      threadId: 'thr_codex_live',
      enableMultiAgentV2: false,
    })

    // Fifth turn (another normal turn after revocation): stays idle without re-sending false
    expect(await codexDriver.ensureConnected('thr_codex_live', 'gpt-6.1-sol', 'high')).toBe(
      'thr_codex_live',
    )
    expect(codexStarts).toHaveLength(3)

    // Sixth turn (`on -> suppress-session` via runTurn): enables then revokes cleanly
    await codexDriver.runTurn(
      {
        messages: [createUserMessage({ content: [{ type: 'text', text: 'Session swarm' }], source: { kind: 'user' } })],
        model: 'gpt-6.1-sol',
        modelChangedSinceStart: false,
        swarmMode: 'session',
      },
      () => {},
      new AbortController().signal,
    )
    expect(codexStarts[3]).toMatchObject({ threadId: 'thr_codex_live', enableMultiAgentV2: true })

    await codexDriver.runTurn(
      {
        messages: [createUserMessage({ content: [{ type: 'text', text: 'Peer collab suppressed' }], source: { kind: 'user' } })],
        model: 'gpt-6.1-sol',
        modelChangedSinceStart: false,
      },
      () => {},
      new AbortController().signal,
    )
    expect(codexStarts[4]).toMatchObject({ threadId: 'thr_codex_live', enableMultiAgentV2: false })
    await codexDriver.close()
  })
})
