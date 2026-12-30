import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { InboundLarkMessage, LarkBotTransport } from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  LarkBridgeManager,
  LarkBridgeStore,
  PluginUpdateService,
  claimDetachedAgentHandle,
  clearBridgeHotReloadSwap,
  classifyResumeError,
  dispatchLarkApiRequest,
  formatHotReloadSuccessMessage,
  getHotReloadRecoveryReport,
  isBridgeHotReloadSwapping,
  markBridgeHotReloadSwap,
  resetGlobalHotReloadHandoffForTest,
  resetGlobalPluginUpdateStateForTest,
  stashDetachedAgentHandle,
  type HostChangeResultLike,
  type HotReloadRecoveryReport,
  type PluginUpdateLifecycleHost,
} from '../src/index.js'
import { buildSessionRecoveryPlans } from '../src/inbound/recovery-grouping.js'
import type { LarkPendingTurn } from '../src/types.js'
import { ReleaseCatalog } from '../src/updater/release-catalog.js'
import { getGlobalUpdateState } from '../src/updater/types.js'

const tempDirs: string[] = []

function makeTempDir(prefix = 'workmate-continuity-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await resetGlobalHotReloadHandoffForTest()
  resetGlobalPluginUpdateStateForTest()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function makeMsg(overrides: Partial<InboundLarkMessage> = {}): InboundLarkMessage {
  return {
    botId: 'bot-cont',
    larkAppId: 'cli_cont_1',
    botOpenId: 'ou_bot_cont',
    messageId: 'om_cont_1',
    chatId: 'oc_cont_group',
    chatType: 'group',
    msgType: 'text',
    senderOpenId: 'ou_alex',
    senderType: 'user',
    text: '@_bot 继续执行改造任务',
    rawContent: '{}',
    mentions: [{ key: '@_bot', openId: 'ou_bot_cont', name: 'ContBot' }],
    imageKeys: [],
    createTimeMs: Date.now(),
    ...overrides,
  }
}

async function waitUntil(pred: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) {
    if (pred()) return
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error('Timed out waiting for condition')
}

interface ControllableTurn {
  readonly sessionId: string
  readonly turn: number
  readonly prompt: string
  readonly complete: (text: string) => void
}

function createHostFixture(options: {
  readonly resumeErrorQueue?: Error[]
  readonly autoComplete?: boolean
} = {}) {
  const listeners = new Set<(session: Session, event: SessionEvent) => void>()
  const liveAgents = new Map<
    string,
    {
      readonly agent: Agent & { status: string; followup: (msg: unknown) => void }
      readonly events: SessionEvent[]
      readonly disposeSpy: ReturnType<typeof vi.fn>
      readonly cancelSpy: ReturnType<typeof vi.fn>
    }
  >()
  const createdSessions: Array<{ sessionId: string; agentPreset: string; model?: string }> = []
  const resumedSessions: Array<{ sessionId: string; agentOptions?: unknown }> = []
  const turns: ControllableTurn[] = []
  let seqCounter = 0

  const emitEvent = (session: Session, event: SessionEvent) => {
    const entry = liveAgents.get(String(session.id))
    if (entry) entry.events.push(event)
    for (const fn of [...listeners]) {
      fn(session, event)
    }
  }

  const buildAgent = (sessionId: string, cwd: string, agentPreset: string): AgentHandle => {
    const events: SessionEvent[] = []
    let turnCounter = 0
    const session = {
      id: sessionId,
      header: { cwd, agentPreset },
      snapshotEvents: () => [...events],
    } as unknown as Session

    const cancelSpy = vi.fn()
    const disposeSpy = vi.fn(async () => {
      liveAgents.delete(sessionId)
    })

    const agent = {
      id: sessionId,
      session,
      status: 'idle',
      inbox: { hasPending: false },
      model: {
        current: () => ({ provider: 'agy-cli', model: 'gemini-pro' }),
        select: vi.fn(),
      },
      followup: (rawMsg: unknown) => {
        const userMsg = rawMsg as { id?: string; content?: Array<{ type: string; text?: string }> }
        agent.status = 'running'
        const turn = ++turnCounter
        const prompt = (userMsg.content ?? []).map((b) => b.text ?? '').join('\n')
        emitEvent(session, {
          type: 'turn/start',
          seq: ++seqCounter,
          time: Date.now(),
          data: { turn },
        } as unknown as SessionEvent)
        emitEvent(session, {
          type: 'user/message',
          seq: ++seqCounter,
          time: Date.now(),
          data: { id: userMsg.id, turn, content: userMsg.content ?? [] },
        } as unknown as SessionEvent)

        const complete = (finalText: string) => {
          emitEvent(session, {
            type: 'assistant/message',
            seq: ++seqCounter,
            time: Date.now(),
            data: {
              turn,
              message: { role: 'assistant', content: [{ type: 'text', text: finalText }] },
            },
          } as unknown as SessionEvent)
          agent.status = 'idle'
          emitEvent(session, {
            type: 'turn/end',
            seq: ++seqCounter,
            time: Date.now(),
            data: { turn, reason: { kind: 'completed' } },
          } as unknown as SessionEvent)
        }

        const ctrl: ControllableTurn = { sessionId, turn, prompt, complete }
        turns.push(ctrl)
        if (options.autoComplete) {
          queueMicrotask(() => complete(`reply:${sessionId}:t${turn}`))
        }
      },
      cancel: cancelSpy,
      whenIdle: async () => {},
    } as unknown as Agent & { status: string; followup: (msg: unknown) => void }

    liveAgents.set(sessionId, { agent, events, disposeSpy, cancelSpy })
    return { agent, dispose: disposeSpy }
  }

  const externalRuntimes = {
    resolve: (id: string) =>
      id === 'agy'
        ? { id: 'agy', displayName: 'Antigravity', providerId: 'agy-cli', defaultModel: 'gemini-pro' }
        : undefined,
    list: () => [{ id: 'agy', displayName: 'Antigravity', providerId: 'agy-cli', defaultModel: 'gemini-pro' }],
    listExposedPresets: () => [],
    get: (id: string) =>
      id === 'agy'
        ? { id: 'agy', displayName: 'Antigravity', providerId: 'agy-cli', defaultModel: 'gemini-pro' }
        : undefined,
    listProfiles: () => [
      { id: 'demo-proxy', runtimeId: 'agy', name: 'Demo Proxy', defaultModel: 'gemini-pro' },
    ],
    getProfile: (runtimeId: string, profileId: string) =>
      runtimeId === 'agy' && profileId === 'demo-proxy'
        ? { id: 'demo-proxy', runtimeId: 'agy', name: 'Demo Proxy', defaultModel: 'gemini-pro' }
        : undefined,
    resolveDefaultSelection: async () => ({ provider: 'agy-cli', model: 'gemini-pro' }),
  }

  const agentsApi = {
    get: (id: string) => liveAgents.get(String(id))?.agent,
    list: () => [...liveAgents.values()].map((e) => e.agent),
    create: async (opts: {
      sessionId: string
      meta: { cwd: string; agentPreset: string }
      agentOptions?: { model?: string }
    }) => {
      createdSessions.push({
        sessionId: String(opts.sessionId),
        agentPreset: opts.meta.agentPreset,
        ...(opts.agentOptions?.model ? { model: opts.agentOptions.model } : {}),
      })
      return buildAgent(String(opts.sessionId), opts.meta.cwd, opts.meta.agentPreset)
    },
    resume: async (opts: { resumeSessionId: string; agentOptions?: unknown }) => {
      resumedSessions.push({
        sessionId: String(opts.resumeSessionId),
        agentOptions: opts.agentOptions,
      })
      const nextErr = options.resumeErrorQueue?.shift()
      if (nextErr) throw nextErr
      const existing = liveAgents.get(String(opts.resumeSessionId))
      if (existing && (existing.agent as { disposed?: boolean }).disposed !== true) {
        return { agent: existing.agent, dispose: existing.disposeSpy }
      }
      return buildAgent(String(opts.resumeSessionId), '/Users/demo/project', 'agy')
    },
  }

  const makePluginCtx = () => {
    const localListeners = new Set<(session: Session, event: SessionEvent) => void>()
    const ctx = {
      root: {
        get: (key: string) => (key === 'agents' ? agentsApi : undefined),
      },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      get: (key: string) => {
        if (key === 'externalRuntimes') return externalRuntimes
        if (key === 'workspaceRegistry') {
          return {
            list: () => [],
            archivedSessionIds: [] as string[],
            create: async (cwd: string, title?: string) => ({
              id: 'ws-cont',
              title: title ?? 'demo',
              cwd,
              sessionIds: [] as string[],
              setTitle: vi.fn(),
              attachSession: vi.fn(),
            }),
            archiveSession: vi.fn().mockReturnValue(true),
          }
        }
        return undefined
      },
      inject: vi.fn(),
      effect: () => () => {},
      on: (name: string, fn: (session: Session, event: SessionEvent) => void) => {
        if (name === 'session/event') {
          listeners.add(fn)
          localListeners.add(fn)
        }
        return () => {
          listeners.delete(fn)
          localListeners.delete(fn)
        }
      },
      llm: {
        listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
        listConfigurableProviders: () => [
          { provider: 'deepseek', displayName: 'DeepSeek', settingsNs: 'llm-deepseek', settingsPath: [] },
        ],
        listModels: async () => [{ provider: 'deepseek', id: 'deepseek-chat', name: 'DeepSeek Chat' }],
        resolveModelInfo: async (provider: string, model: string) => ({ provider, id: model, name: model }),
      },
      sessions: {
        get: (id: string) => liveAgents.get(String(id))?.agent.session,
      },
      agents: agentsApi,
      disposePluginFiber: () => {
        for (const fn of [...localListeners]) listeners.delete(fn)
        localListeners.clear()
      },
    }
    return ctx as unknown as Context & { disposePluginFiber: () => void }
  }

  return { makePluginCtx, liveAgents, createdSessions, resumedSessions, turns }
}

function makeMockTransport() {
  const sentReplies: Array<{ chatId: string; replyToMessageId?: string; text?: string; card?: unknown }> = []
  const removedReactions: Array<{ messageId: string; reactionId: string }> = []
  const transport = {
    state: { connected: true, botOpenId: 'ou_bot_cont', botName: 'ContBot' },
    async *listPeerCollabHistoryPages() {
      yield {
        complete: true,
        messages: [{ messageId: 'om_origin', senderType: 'user', senderOpenId: 'ou_alex', msgType: 'text' }],
      }
    },
    addReaction: vi.fn(async () => `rx_${sentReplies.length + removedReactions.length + 1}`),
    removeReaction: vi.fn(async (messageId: string, reactionId: string) => {
      removedReactions.push({ messageId, reactionId })
    }),
    sendReply: vi.fn(async (input: { chatId: string; replyToMessageId?: string; text?: string; card?: unknown }) => {
      sentReplies.push(input)
      return { messageId: `om_reply_${sentReplies.length}`, rootId: input.replyToMessageId }
    }),
    getCachedUserProfile: vi.fn(() => undefined),
    resolveUserSummary: vi.fn(async (openId: string) => ({ openId, name: 'Alex' })),
    stop: vi.fn(async () => {}),
    start: vi.fn(async () => {}),
    pauseInbound: vi.fn(async () => {}),
    resumeInbound: vi.fn(async () => {}),
  } as unknown as LarkBotTransport
  return { transport, sentReplies, removedReactions }
}

function seedBot(store: LarkBridgeStore, workDir: string, overrides: { runtimeProfileId?: string; agentPreset?: string } = {}) {
  store.upsertBot({
    id: 'bot-cont',
    name: 'ContBot',
    enabled: true,
    larkAppId: 'cli_cont_1',
    larkAppSecret: 'sec_demo_value',
    defaultWorkingDir: workDir,
    agentPreset: overrides.agentPreset ?? 'agy',
    ...(overrides.runtimeProfileId !== undefined ? { runtimeProfileId: overrides.runtimeProfileId } : { runtimeProfileId: 'demo-proxy' }),
    provider: 'deepseek',
    model: 'deepseek-chat',
    useInteractiveCard: false,
    sendIntermediateMessages: false,
    router: {
      enabled: false,
      provider: 'deepseek',
      model: 'deepseek-chat',
      scope: 'passive_only',
      timeoutMs: 5000,
      recentMessageCount: 6,
      contextTtlMinutes: 30,
      includeLastReply: true,
      coalesceQueuedMessages: true,
    },
  })
  store.upsertGroup({
    botId: 'bot-cont',
    chatId: 'oc_cont_group',
    chatName: '连续性测试群',
    enabled: true,
    replyMode: 'reply',
    sessionMode: 'thread',
  })
}

describe('Bridge update lifecycle across host reloads', () => {
  const instances = new Set<() => Promise<void>>()

  afterEach(async () => {
    for (const stop of instances) await stop()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  function setupUpdate() {
    const dataDir = makeTempDir('wm-swap-')
    const name = '@harryzhz/workmate'
    const bundle = { name, source: 'https://example.com/old.tgz', version: '1.0.0', enabled: true, installed: true }
    const pm = {
      listBundles: vi.fn(async () => [bundle]),
      removeBundle: vi.fn(async (): Promise<HostChangeResultLike> => ({ application: 'applied' })),
      installBundle: vi.fn(async (): Promise<HostChangeResultLike> => ({ application: 'applied' })),
      setBundleEnabled: vi.fn(async () => ({ application: 'applied' as const, changed: false })),
    }
    vi.spyOn(ReleaseCatalog.prototype, 'resolveLatestRelease').mockResolvedValue({
      version: '1.1.0', tagName: 'v1.1.0', tarballUrl: 'https://example.com/new.tgz',
      assetName: 'new.tgz', source: 'github-api',
    })
    vi.spyOn(ReleaseCatalog.prototype, 'verifyReleaseAsset').mockResolvedValue({ bytes: 1, sha256: 'a'.repeat(64) })

    function instance(options: {
      api?: Pick<typeof import('../src/index.js'), 'LarkBridgeManager' | 'LarkBridgeStore' | 'dispatchLarkApiRequest'>
      root?: string
      idleSweepIntervalMs?: number
    } = {}) {
      const api = options.api ?? { LarkBridgeManager, LarkBridgeStore, dispatchLarkApiRequest }
      const root = options.root ?? dataDir
      const ctx = createHostFixture().makePluginCtx()
      const lookup = ctx.get
      const hmr = { runExclusive: vi.fn(), reconcileProfile: vi.fn() }
      ctx.get = ((key: string) => {
        if (key === 'pluginManager') return pm
        if (key === 'hmr') return hmr
        return lookup(key as never)
      }) as Context['get']
      const store = new api.LarkBridgeStore(root)
      const manager = new api.LarkBridgeManager(ctx, {
        dataDir: root, publicBaseUrl: '', idleSweepIntervalMs: options.idleSweepIntervalMs ?? 0, maxAuditEvents: 100,
        autoInstallCliAndSkill: false, enableInstanceLock: false,
      }, store)
      const pause = vi.spyOn(manager.connections, 'pauseAllInbound')
      const resume = vi.spyOn(manager.connections, 'resumeAllInbound')
      const suspend = vi.spyOn(manager.inbound, 'suspendActiveTurnsForShutdown')
      const stop = async () => {
        if (!instances.delete(stop)) return
        await manager.stop()
        store.close()
      }
      instances.add(stop)
      const post = (path: string, body = {}) => api.dispatchLarkApiRequest(ctx, manager, {
        method: 'POST', path, body, isCliAuthenticated: false, principalKind: 'owner',
      })
      return { manager, store, post, stop, pause, resume, suspend }
    }

    const old = instance()
    const update = async () => {
      const result = await old.post('/plugins/update', { target: 'workmate' })
      expect(result.status).toBe(202)
      const { operation } = result.payload as { operation: { operationId: string } }
      await waitUntil(() => !getGlobalUpdateState().active)
      return old.manager.pluginUpdater.getOperation(operation.operationId)!
    }
    return { old, instance, pm, dataDir, update, name }
  }

  it.each(['not-removable', 'operation-error'])('resumes a surviving bridge exactly once after %s', async (code) => {
    const { old, pm, update, name, dataDir } = setupUpdate()
    await old.manager.start()
    pm.removeBundle.mockResolvedValueOnce({ application: 'failed', stage: 'remove', changed: false, error: { code } })
    expect((await update()).status).toBe('rolled_back')
    expect(pm.setBundleEnabled).toHaveBeenCalledWith(name, true)
    expect(old.suspend).not.toHaveBeenCalled()
    expect(old.pause).toHaveBeenCalledTimes(1)
    expect(old.resume).toHaveBeenCalledTimes(1)
    expect(old.manager.getLifecycleStatus().phase).toBe('running')
    expect(old.manager.dreaming.getDispatchStatus().paused).toBe(false)
    expect(isBridgeHotReloadSwapping(dataDir)).toBe(false)
    expect((await old.post('/lifecycle/resume-intake')).payload).toMatchObject({ phase: 'running' })
    expect(old.resume).toHaveBeenCalledTimes(1)

    pm.removeBundle.mockImplementationOnce(async () => {
      await old.stop()
      return { application: 'applied' }
    })
    expect((await update()).status).toBe('succeeded')
    expect(pm.removeBundle).toHaveBeenCalledTimes(2)
    expect(old.resume).toHaveBeenCalledTimes(1)
  })

  it('releases the original drain if installing the previous bundle leaves the bridge alive', async () => {
    const { old, pm, update, dataDir } = setupUpdate()
    await old.manager.start()
    pm.installBundle.mockResolvedValueOnce({ application: 'failed', stage: 'install' })
    expect((await update()).status).toBe('rolled_back')
    expect(pm.installBundle).toHaveBeenCalledTimes(2)
    expect(old.resume).toHaveBeenCalledTimes(1)
    expect(old.manager.getLifecycleStatus().draining).toBe(false)
    expect(old.manager.dreaming.getDispatchStatus().paused).toBe(false)
    expect(isBridgeHotReloadSwapping(dataDir)).toBe(false)
  })

  it('reports both the host failure and a failed intake recovery without attempting it twice', async () => {
    const { old, pm, update } = setupUpdate()
    await old.manager.start()
    pm.removeBundle.mockResolvedValueOnce({ application: 'failed', error: { code: 'operation-error' } })
    old.resume.mockRejectedValueOnce(new Error('resume failed'))
    expect(await update()).toMatchObject({
      status: 'failed', failureCode: 'install_failed', error: expect.stringMatching(/operation-error.*resume failed/),
      items: [expect.objectContaining({ status: 'failed' })],
    })
    expect(old.resume).toHaveBeenCalledTimes(1)
    expect(old.manager.dreaming.getDispatchStatus().paused).toBe(false)
  })

  it('does not resume an already stopped bridge when rollback re-enables the package', async () => {
    const { old, pm, update } = setupUpdate()
    await old.manager.start()
    pm.removeBundle.mockImplementationOnce(async () => {
      await old.stop()
      return { application: 'failed', error: { code: 'operation-error' } }
    })
    expect((await update()).status).toBe('rolled_back')
    expect(old.resume).not.toHaveBeenCalled()
  })

  it.each([
    { stage: 'install', legacy: false, rollback: 'applied' },
    { stage: 'enable', legacy: false, rollback: 'applied' },
    { stage: 'enable', legacy: true, rollback: 'applied' },
    { stage: 'enable', legacy: false, rollback: 'failed' },
  ] as const)('protects $stage failure through $rollback rollback (legacy $legacy)', async ({ stage, legacy, rollback }) => {
    const { old, instance, pm, update, dataDir } = setupUpdate()
    await old.manager.start()
    old.store.upsertBot({
      id: 'daily', name: 'Demo', enabled: true, defaultWorkingDir: dataDir,
      larkAppId: 'cli_demo', larkAppSecret: 'sec_test',
      experimental: { dreaming: { enabled: true, scheduleTime: '03:00', minNewSessions: 1 } },
    })
    let candidate: ReturnType<typeof instance> | undefined
    pm.removeBundle.mockImplementationOnce(async () => {
      await old.stop()
      return { application: 'applied' }
    })
    pm.installBundle.mockImplementationOnce(async () => {
      if (stage === 'enable') {
        candidate = instance()
        vi.spyOn(candidate.manager.connections, 'startAllEnabled').mockResolvedValue(undefined)
        await candidate.manager.start()
        // Older versions consumed the shared handoff as soon as their own startup completed.
        if (legacy) clearBridgeHotReloadSwap(dataDir, getGlobalUpdateState().active!.operationId)
      }
      return { application: 'failed', stage, error: { code: 'operation-error' } }
    })
    pm.removeBundle.mockImplementationOnce(async () => {
      await candidate!.stop()
      return { application: 'applied' }
    })

    const paused: boolean[] = []
    const manual: number[] = []
    const phases: string[] = []
    let restored!: ReturnType<typeof instance>
    let timerCalls = 0
    let automaticRuns = 0
    pm.installBundle.mockImplementationOnce(async () => {
      vi.resetModules()
      const api = await import('../src/index.js')
      vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
      vi.setSystemTime(new Date(2026, 0, 2, 3, 4))
      restored = instance({ api, idleSweepIntervalMs: 300_000 })
      const other = instance({ api, root: makeTempDir('wm-independent-') })
      const { dreaming, connections } = restored.manager
      const tick = vi.spyOn(dreaming, 'tick')
      const run = vi.spyOn(dreaming, 'runForBot')
      paused.push(dreaming.getDispatchStatus().paused, other.manager.dreaming.getDispatchStatus().paused)
      vi.spyOn(connections, 'startAllEnabled').mockImplementationOnce(async () => {
        phases.push(restored.manager.getLifecycleStatus().phase, getGlobalUpdateState().active!.status)
        await vi.advanceTimersByTimeAsync(60_001)
        timerCalls = tick.mock.calls.length
        automaticRuns = run.mock.calls.length
      })
      await restored.manager.start()
      phases.push(getGlobalUpdateState().active!.status)
      paused.push(dreaming.getDispatchStatus().paused)
      for (const wait of [true, false]) {
        manual.push((await restored.post('/bots/daily/dream', { wait, force: false })).status)
      }
      return { application: rollback, stage: 'enable' }
    })

    expect((await update()).status).toBe(rollback === 'applied' ? 'rolled_back' : 'failed')
    expect(restored.manager.constructor).not.toBe(old.manager.constructor)
    expect(old.suspend).toHaveBeenCalledWith({ preserveLiveAgents: true })
    if (stage === 'enable') expect(candidate!.suspend).toHaveBeenCalledWith({ preserveLiveAgents: true })
    expect(old.resume).not.toHaveBeenCalled()
    expect(phases).toEqual(['starting', 'restoring', 'restoring'])
    expect(paused).toEqual([true, false, true])
    expect(manual).toEqual([503, 503])
    expect([timerCalls, automaticRuns]).toEqual([1, 0])
    expect(restored.store.getDreamState('daily')).toBeUndefined()
    expect(isBridgeHotReloadSwapping(dataDir)).toBe(false)
    const { dreaming } = restored.manager
    expect(dreaming.getDispatchStatus().paused).toBe(false)
    vi.mocked(dreaming.runForBot).mockClear()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(dreaming.tick).toHaveBeenCalledTimes(3)
    expect(dreaming.runForBot).toHaveBeenCalledTimes(1)
    expect(restored.store.getDreamState('daily')).toMatchObject({ status: 'skipped', lastCheckedDateKey: '2026-01-02' })
  })

  it('releases the update guard after a failed rollback without restarting the stopped bridge', async () => {
    const { old, instance, pm, update, dataDir } = setupUpdate()
    await old.manager.start()
    pm.removeBundle.mockImplementationOnce(async () => {
      await old.stop()
      return { application: 'applied' }
    })
    pm.installBundle.mockResolvedValue({ application: 'failed', stage: 'install' })
    expect((await update()).status).toBe('failed')
    expect(pm.installBundle).toHaveBeenCalledTimes(2)
    expect(old.resume).not.toHaveBeenCalled()
    expect(isBridgeHotReloadSwapping(dataDir)).toBe(false)
    expect(instance().manager.dreaming.getDispatchStatus().paused).toBe(false)
  })

  it('keeps dispatch closed until a surviving bridge finishes reconnecting', async () => {
    const { old, pm, update } = setupUpdate()
    await old.manager.start()
    pm.removeBundle.mockResolvedValueOnce({ application: 'failed', stage: 'remove' })
    let pausedDuringResume = false
    old.resume.mockImplementationOnce(async () => {
      pausedDuringResume = old.manager.dreaming.getDispatchStatus().paused
    })
    expect((await update()).status).toBe('rolled_back')
    expect(pausedDuringResume).toBe(true)
    expect(old.manager.dreaming.getDispatchStatus().paused).toBe(false)
  })

  it.each(['same', 'different'])('preserves replacement markers and handles on rollback (%s ID)', async (id) => {
    const { old, instance, pm, update, dataDir } = setupUpdate()
    await old.manager.start()
    const handle = { agent: { status: 'idle' }, dispose: vi.fn(async () => {}) } as unknown as AgentHandle
    pm.installBundle.mockImplementationOnce(async () => {
      markBridgeHotReloadSwap(dataDir, id === 'same' ? getGlobalUpdateState().active!.operationId : 'other')
      stashDetachedAgentHandle(dataDir, 'newer', handle)
      return { application: 'failed', stage: 'install' }
    })
    pm.installBundle.mockImplementationOnce(async () => {
      const rollback = instance()
      await rollback.manager.start()
      await rollback.stop()
      return { application: 'failed', stage: 'enable' }
    })
    expect((await update()).status).toBe('failed')
    expect(isBridgeHotReloadSwapping(dataDir)).toBe(true)
    expect(claimDetachedAgentHandle(dataDir, 'newer')).toBe(handle)
    expect(handle.dispose).not.toHaveBeenCalled()
  })

  it.each(['before', 'during'])('protects turns and defers the daily check when startup finishes %s removal', async (when) => {
    const { old, instance, pm, update, dataDir } = setupUpdate()
    const recovering = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    vi.spyOn(old.manager.inbound, 'recoverStalePendingTurns').mockImplementationOnce(async () => {
      recovering.resolve()
      await release.promise
      return 0
    })
    const startup = old.manager.start()
    await recovering.promise
    if (when === 'before') {
      release.resolve()
      await startup
    }
    pm.removeBundle.mockImplementationOnce(async () => {
      expect((await old.post('/lifecycle/resume-intake')).payload).toMatchObject({ draining: true })
      const handle = { agent: { status: 'idle' }, dispose: vi.fn(async () => {}) } as unknown as AgentHandle
      stashDetachedAgentHandle(dataDir, 'finishing', handle)
      release.resolve()
      await startup
      expect(isBridgeHotReloadSwapping(dataDir)).toBe(true)
      expect(claimDetachedAgentHandle(dataDir, 'finishing')).toBe(handle)
      expect(handle.dispose).not.toHaveBeenCalled()
      await old.stop()
      expect(old.suspend).toHaveBeenCalledWith({ preserveLiveAgents: true })
      return { application: 'applied' }
    })
    let next!: ReturnType<typeof instance>
    pm.installBundle.mockImplementationOnce(async () => {
      next = instance()
      expect(next.manager.dreaming.getDispatchStatus().paused).toBe(true)
      await next.manager.start()
      next.store.upsertBot({
        id: 'check', name: 'Demo', enabled: true, defaultWorkingDir: dataDir,
        larkAppId: 'cli_demo', larkAppSecret: 'sec_test',
        experimental: { dreaming: { enabled: true, scheduleTime: '03:00', minNewSessions: 1 } },
      })
      expect(getGlobalUpdateState().active?.status).toBe('installing')
      await next.manager.dreaming.tick(new Date(2026, 0, 2, 3, 5))
      expect(next.store.getDreamState('check')).toBeUndefined()
      for (const wait of [true, false]) {
        expect((await next.post('/bots/check/dream', { wait })).status).toBe(503)
      }
      expect(next.store.getDreamState('check')).toBeUndefined()
      return { application: 'applied' }
    })
    expect(await update()).toMatchObject({ status: 'succeeded' })
    expect(old.resume).not.toHaveBeenCalled()
    const run = vi.spyOn(next.manager.dreaming, 'runForBot')
    await next.manager.dreaming.tick(new Date(2026, 0, 2, 3, 6))
    await next.manager.dreaming.tick(new Date(2026, 0, 2, 3, 7))
    expect(run).toHaveBeenCalledTimes(1)
    expect(next.store.getDreamState('check')).toMatchObject({ status: 'skipped', lastCheckedDateKey: '2026-01-02' })
  })
})

describe('Hot-reload continuity, session binding lock & recovery grouping', () => {
  it('expires orphan swap markers without an active installation', () => {
    const dataDir = makeTempDir('wm-expired-swap-')
    const now = Date.now()
    markBridgeHotReloadSwap(dataDir, 'upd_orphan')
    expect(isBridgeHotReloadSwapping(dataDir, now + 4 * 60_000)).toBe(false)
  })

  it('keeps the incoming instance closed to dreams even when installation outlasts the swap marker', async () => {
    const dataDir = makeTempDir('wm-incoming-swap-')
    const store = new LarkBridgeStore(dataDir)
    const operationId = 'upd_incoming'
    const clock = vi.spyOn(Date, 'now').mockReturnValueOnce(Date.now() - 4 * 60_000)
    markBridgeHotReloadSwap(dataDir, operationId)
    clock.mockRestore()
    const update = getGlobalUpdateState()
    update.active = {
      operationId, status: 'installing', message: 'installing', items: [],
      startedAtMs: Date.now(), updatedAtMs: Date.now(), hotReloaded: false, restartRequired: false,
    }
    const manager = new LarkBridgeManager(createHostFixture().makePluginCtx(), {
      dataDir, publicBaseUrl: '', idleSweepIntervalMs: 0, maxAuditEvents: 100,
      autoInstallCliAndSkill: false, enableInstanceLock: false,
    }, store)
    try {
      const bot = store.upsertBot({
        id: 'incoming', name: 'Demo', enabled: true, defaultWorkingDir: dataDir,
        larkAppId: 'cli_demo', larkAppSecret: 'sec_test',
        experimental: { dreaming: { enabled: true, scheduleTime: '03:00', minNewSessions: 1 } },
      })
      const now = new Date(2026, 0, 2, 3, 5)
      vi.spyOn(manager.connections, 'startAllEnabled').mockResolvedValue(undefined)
      const assertClosed = async () => {
        await manager.dreaming.tick(now)
        expect(() => manager.dreaming.startForBot(bot.id)).toThrow(/暂停/)
        await expect(manager.dreaming.runForBot(bot.id)).rejects.toThrow(/暂停/)
        expect(store.getDreamState(bot.id)).toBeUndefined()
      }
      await assertClosed()
      await manager.start()
      await assertClosed()
      update.active = undefined
      await manager.dreaming.tick(now)
      expect(store.getDreamState(bot.id)?.status).toBe('skipped')
    } finally {
      await manager.stop()
      store.close()
    }
  })

  it('reopens Dreaming and inbound intake even when rearming reminders fails', async () => {
    const dataDir = makeTempDir('wm-drain-resume-')
    const store = new LarkBridgeStore(dataDir)
    const manager = new LarkBridgeManager(createHostFixture().makePluginCtx(), {
      dataDir, publicBaseUrl: '', idleSweepIntervalMs: 0, maxAuditEvents: 100,
      autoInstallCliAndSkill: false, enableInstanceLock: false,
    }, store)
    try {
      const resume = vi.spyOn(manager.connections, 'resumeAllInbound')
      await manager.beginDrain({ reason: 'test' })
      expect(manager.dreaming.getDispatchStatus().paused).toBe(true)
      vi.spyOn(store, 'listReminders').mockImplementationOnce(() => { throw new Error('read failed') })
      await expect(manager.cancelDrain()).rejects.toThrow('read failed')
      expect(manager.dreaming.getDispatchStatus().paused).toBe(false)
      expect(resume).toHaveBeenCalledTimes(1)
    } finally {
      await manager.stop()
      store.close()
    }
  })

  it('keeps existing bound session on its original runtime/profile after bot defaults change, for both normal follow-up and hot-reload cold recovery', async () => {
    const dir = makeTempDir('wm-profile-lock-')
    const fixture = createHostFixture({ autoComplete: false })

    // Generation 1: create session under agy + demo-proxy (without runtimePinned)
    const storeV1 = new LarkBridgeStore(dir)
    seedBot(storeV1, dir, { agentPreset: 'agy', runtimeProfileId: 'demo-proxy' })
    const ctxV1 = fixture.makePluginCtx()
    const tV1 = makeMockTransport()
    const mgrV1 = new LarkBridgeManager(
      ctxV1,
      {
        dataDir: dir,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      storeV1,
    )
    mgrV1.connections.transports.set('bot-cont', {
      config: storeV1.getBot('bot-cont')!,
      transport: tV1.transport,
    })

    const turn1Promise = mgrV1.inbound.handleInbound('bot-cont', tV1.transport, makeMsg({ messageId: 'om_p_1' }))
    await waitUntil(() => fixture.turns.length === 1)
    const originalSessionId = fixture.turns[0]!.sessionId
    fixture.turns[0]!.complete('第一轮完成')
    await turn1Promise

    expect(fixture.createdSessions).toHaveLength(1)
    const bindingBefore = storeV1.listBindings().find((b) => b.sessionId === originalSessionId)
    expect(bindingBefore?.agentPreset).toBe('agy')
    expect(bindingBefore?.runtimeProfileId).toBe('demo-proxy')
    expect(bindingBefore?.runtimePinned).toBeUndefined()

    // Change bot default profile to empty AND default preset to standard (like the 13:03 incident).
    storeV1.upsertBot({
      ...storeV1.getBot('bot-cont')!,
      agentPreset: 'standard',
      runtimeProfileId: undefined,
    })

    // 1. Follow-up in the same thread MUST stay on originalSessionId (never unbind & recreate).
    const turn2Promise = mgrV1.inbound.handleInbound(
      'bot-cont',
      tV1.transport,
      makeMsg({ messageId: 'om_p_2', rootId: 'om_p_1', text: '@_bot 继续处理第二步' }),
    )
    await waitUntil(() => fixture.turns.length === 2)
    expect(fixture.turns[1]!.sessionId).toBe(originalSessionId)
    expect(fixture.createdSessions).toHaveLength(1)

    // Simulate hot-reload where the live agent unexpectedly died -> cold replay recovery must STILL resume originalSessionId!
    markBridgeHotReloadSwap(dir, 'upd_profile_drift')
    await mgrV1.stop()
    ctxV1.disposePluginFiber()
    await turn2Promise
    storeV1.close()

    // Wipe liveAgents & detached handles to force Stage 3 cold replay recovery
    fixture.liveAgents.clear()
    await resetGlobalHotReloadHandoffForTest(dir)

    const storeV2 = new LarkBridgeStore(dir)
    const ctxV2 = fixture.makePluginCtx()
    const tV2 = makeMockTransport()
    const mgrV2 = new LarkBridgeManager(
      ctxV2,
      {
        dataDir: dir,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      storeV2,
    )
    mgrV2.connections.transports.set('bot-cont', {
      config: storeV2.getBot('bot-cont')!,
      transport: tV2.transport,
    })

    await mgrV2.inbound.recoverStalePendingTurns()
    await waitUntil(() => fixture.turns.length === 3)

    // Cold recovery resumed the EXACT original session (no new session created!) and injected <restart_recovery>
    expect(fixture.turns[2]!.sessionId).toBe(originalSessionId)
    expect(fixture.turns[2]!.prompt).toContain('<restart_recovery')
    expect(fixture.createdSessions).toHaveLength(1)
    expect(fixture.resumedSessions.some((r) => r.sessionId === originalSessionId)).toBe(true)

    fixture.turns[2]!.complete('冷恢复后在原会话继续完成')
    await mgrV2.inbound.waitForRecoveries()
    expect(tV2.sentReplies.at(-1)?.text).toBe('冷恢复后在原会话继续完成')

    const report = getHotReloadRecoveryReport(dir)
    expect(report?.resumedSameSessionCount).toBe(1)
    expect(report?.fallbackNewSessionCount).toBe(0)

    await mgrV2.stop()
    storeV2.close()
  })

  it('retries resume on SessionAlreadyOwnedError, preserves binding on transient errors, and only falls back to new session on not_found', async () => {
    const ownErr1 = Object.assign(new Error('session "s1" is already owned by an active write handle'), {
      name: 'SessionAlreadyOwnedError',
    })
    const ownErr2 = Object.assign(new Error('session "s1" is already owned by an active write handle'), {
      name: 'SessionAlreadyOwnedError',
    })
    expect(classifyResumeError(ownErr1)).toBe('already_owned')
    expect(
      classifyResumeError(
        Object.assign(new Error('session "s1" not found'), { name: 'SessionPersistenceNotFoundError' }),
      ),
    ).toBe('not_found')
    expect(classifyResumeError(new Error('EIO temporary disk hiccup'))).toBe('transient')

    const dir = makeTempDir('wm-resume-err-')
    const fixture = createHostFixture({
      autoComplete: true,
      resumeErrorQueue: [ownErr1, ownErr2],
    })
    const store = new LarkBridgeStore(dir)
    seedBot(store, dir)
    const ctx = fixture.makePluginCtx()
    const t = makeMockTransport()
    const mgr = new LarkBridgeManager(
      ctx,
      {
        dataDir: dir,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      store,
    )
    mgr.connections.transports.set('bot-cont', {
      config: store.getBot('bot-cont')!,
      transport: t.transport,
    })

    // Seed an existing cold session binding
    await mgr.inbound.handleInbound('bot-cont', t.transport, makeMsg({ messageId: 'om_r_1' }))
    const originalSessionId = fixture.createdSessions[0]!.sessionId
    fixture.liveAgents.clear()

    // 1. Two SessionAlreadyOwnedError retries -> succeeds on 3rd attempt on SAME session
    await mgr.inbound.handleInbound(
      'bot-cont',
      t.transport,
      makeMsg({ messageId: 'om_r_2', rootId: 'om_r_1', text: '@_bot 第二轮' }),
    )
    expect(fixture.createdSessions).toHaveLength(1)
    expect(fixture.resumedSessions).toHaveLength(3)
    expect(store.listBindings().find((b) => b.sessionId === originalSessionId)).toBeDefined()

    // 2. Transient error must NOT delete binding or silently create a new session
    fixture.liveAgents.clear()
    const transientFixture = createHostFixture({
      autoComplete: true,
      resumeErrorQueue: [new Error('EIO temporary read error')],
    })
    const ctxTransient = transientFixture.makePluginCtx()
    const mgrTransient = new LarkBridgeManager(
      ctxTransient,
      {
        dataDir: dir,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      store,
    )
    mgrTransient.connections.transports.set('bot-cont', {
      config: store.getBot('bot-cont')!,
      transport: t.transport,
    })
    await mgrTransient.inbound.handleInbound(
      'bot-cont',
      t.transport,
      makeMsg({ messageId: 'om_r_3', rootId: 'om_r_1', text: '@_bot 第三轮' }),
    )
    expect(transientFixture.createdSessions).toHaveLength(0)
    expect(store.listBindings().find((b) => b.sessionId === originalSessionId)).toBeDefined()

    // 3. SessionPersistenceNotFoundError explicitly cleans stale binding and creates a new session
    const notFoundErr = Object.assign(new Error(`session "${originalSessionId}" not found`), {
      name: 'SessionPersistenceNotFoundError',
    })
    const notFoundFixture = createHostFixture({
      autoComplete: true,
      resumeErrorQueue: [notFoundErr],
    })
    const mgrNotFound = new LarkBridgeManager(
      notFoundFixture.makePluginCtx(),
      {
        dataDir: dir,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      store,
    )
    mgrNotFound.connections.transports.set('bot-cont', {
      config: store.getBot('bot-cont')!,
      transport: t.transport,
    })
    await mgrNotFound.inbound.handleInbound(
      'bot-cont',
      t.transport,
      makeMsg({ messageId: 'om_r_4', rootId: 'om_r_1', text: '@_bot 第四轮' }),
    )
    expect(notFoundFixture.createdSessions).toHaveLength(1)
    expect(notFoundFixture.createdSessions[0]!.sessionId).not.toBe(originalSessionId)
    expect(
      store.listEvents().some((e) => e.summary.includes('原会话持久化记录已不存在，已回退新建会话')),
    ).toBe(true)

    await mgr.stop()
    await mgrTransient.stop()
    await mgrNotFound.stop()
    store.close()
  })

  it('serializes queued follow-ups behind the active executing turn on the same session across hot-reload without racing or double reattach', async () => {
    const baseTurn = (overrides: Partial<LarkPendingTurn>): LarkPendingTurn => ({
      id: 'pt_1',
      botId: 'bot-cont',
      chatId: 'oc_cont_group',
      messageId: 'om_q_1',
      routeKey: 'cli_cont_1:oc_cont_group:om_q_1',
      replyMode: 'reply',
      trigger: 'mention',
      allowSilentEmptyReply: false,
      sessionId: 'session-shared-1',
      startedAtMs: 1_000,
      status: 'interrupted',
      interruptKind: 'hot_reload',
      ...overrides,
    })

    // Pure grouping verification: executing turn + 2 queued follow-ups form ONE plan
    const plans = buildSessionRecoveryPlans([
      baseTurn({ id: 'pt_q2', messageId: 'om_q_3', startedAtMs: 3_000 }),
      baseTurn({ id: 'pt_exec', messageId: 'om_q_1', startedAtMs: 1_000, targetTurn: 1, userMessageId: 'u_1' }),
      baseTurn({ id: 'pt_q1', messageId: 'om_q_2', startedAtMs: 2_000 }),
    ])
    expect(plans).toHaveLength(1)
    expect(plans[0]!.primary.lead.id).toBe('pt_exec')
    expect(plans[0]!.queuedFollowups.map((q) => q.id)).toEqual(['pt_q1', 'pt_q2'])

    // End-to-end live-reattach verification with 1 running turn + 1 queued follow-up across reload
    const dir = makeTempDir('wm-queued-reattach-')
    const fixture = createHostFixture({ autoComplete: false })

    const storeV1 = new LarkBridgeStore(dir)
    seedBot(storeV1, dir)
    const ctxV1 = fixture.makePluginCtx()
    const tV1 = makeMockTransport()
    const mgrV1 = new LarkBridgeManager(
      ctxV1,
      {
        dataDir: dir,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      storeV1,
    )
    mgrV1.connections.transports.set('bot-cont', {
      config: storeV1.getBot('bot-cont')!,
      transport: tV1.transport,
    })

    const p1 = mgrV1.inbound.handleInbound(
      'bot-cont',
      tV1.transport,
      makeMsg({ messageId: 'om_q_live_1', text: '@_bot 主任务第一轮' }),
    )
    await waitUntil(() => fixture.turns.length === 1)
    const originalSessionId = fixture.turns[0]!.sessionId

    // Second message arrives in same thread while turn 1 is running -> queued behind turn 1
    const p2 = mgrV1.inbound.handleInbound(
      'bot-cont',
      tV1.transport,
      makeMsg({ messageId: 'om_q_live_2', rootId: 'om_q_live_1', text: '@_bot 排队追问第二轮' }),
    )
    await waitUntil(() => storeV1.listPendingTurns().length === 2)

    markBridgeHotReloadSwap(dir, 'upd_queued_1')
    await mgrV1.stop()
    ctxV1.disposePluginFiber()
    await Promise.all([p1, p2])
    storeV1.close()

    const storeV2 = new LarkBridgeStore(dir)
    const ctxV2 = fixture.makePluginCtx()
    const tV2 = makeMockTransport()
    const mgrV2 = new LarkBridgeManager(
      ctxV2,
      {
        dataDir: dir,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      storeV2,
    )
    mgrV2.connections.transports.set('bot-cont', {
      config: storeV2.getBot('bot-cont')!,
      transport: tV2.transport,
    })

    await mgrV2.inbound.recoverStalePendingTurns()
    await new Promise((r) => setTimeout(r, 40))

    // Turn 1 is live-reattached (zero replay!), and queued follow-up has NOT preempted Turn 1
    expect(fixture.turns).toHaveLength(1)
    expect(fixture.createdSessions).toHaveLength(1)

    // Finish Turn 1 -> reply 1 delivered, then queued follow-up runs cleanly as Turn 2 on SAME session!
    fixture.turns[0]!.complete('主任务已完成')
    await waitUntil(() => fixture.turns.length === 2)
    expect(fixture.turns[1]!.sessionId).toBe(originalSessionId)
    expect(fixture.turns[1]!.prompt).toContain('排队追问第二轮')
    expect(tV2.transport.addReaction).not.toHaveBeenCalledWith('om_q_live_1', 'DONE')

    fixture.turns[1]!.complete('追问也已回复')
    await mgrV2.inbound.waitForRecoveries()
    expect(tV2.sentReplies.map((r) => r.text)).toEqual(['主任务已完成', '追问也已回复'])
    expect(storeV2.topicRepo.getTopic('oc_cont_group', 'om_q_live_1')).toMatchObject({
      status: 'done', statusReason: 'auto_done', statusReactionEmoji: 'DONE', latestSessionId: originalSessionId,
    })
    expect(fixture.createdSessions).toHaveLength(1)

    const report = getHotReloadRecoveryReport(dir)
    expect(report?.reattachedCount).toBe(1)
    expect(report?.queuedFollowupCount).toBe(1)
    expect(report?.fallbackNewSessionCount).toBe(0)

    await mgrV2.stop()
    storeV2.close()
  })

  it('formats truthful hot-reload continuity reports and backfills plugin-update-status.json', async () => {
    expect(
      formatHotReloadSuccessMessage('WorkMate v0.1.21', 2, {
        recordedAtMs: Date.now(),
        reattachedCount: 1,
        completedDuringSwapCount: 0,
        resumedSameSessionCount: 0,
        fallbackNewSessionCount: 0,
        failedCount: 0,
        queuedFollowupCount: 1,
      }),
    ).toBe('已无损热更新至 WorkMate v0.1.21（原位无损续接 1 个会话，顺序承接 1 条排队追问）')

    expect(
      formatHotReloadSuccessMessage('WorkMate v0.1.21', 2, {
        recordedAtMs: Date.now(),
        reattachedCount: 0,
        completedDuringSwapCount: 0,
        resumedSameSessionCount: 1,
        fallbackNewSessionCount: 1,
        failedCount: 0,
        queuedFollowupCount: 0,
      }),
    ).toBe('已热更新至 WorkMate v0.1.21（同会话冷恢复 1 个，降级新建 1 个）')

    const dir = makeTempDir('wm-status-backfill-')
    const statusPath = join(dir, 'plugin-update-status.json')
    const now = Date.now()
    const lifecycle: PluginUpdateLifecycleHost = {
      getLifecycleStatus: vi.fn(() => ({
        phase: 'running',
        draining: false,
        drained: true,
        activeTurns: [],
        activeTriageCount: 0,
        activeRemindersCount: 0,
        activeDreamingCount: 0,
        totalInFlight: 0,
        persistedPendingTurns: 0,
        pid: process.pid,
        startedAtMs: now,
      })),
      prepareHotReloadSwap: vi.fn(),
      getDreamingDispatchStatus: () => ({ paused: false, queued: false }),
      beginDrain: vi.fn(async () => lifecycle.getLifecycleStatus()),
      waitForDrain: vi.fn(async () => lifecycle.getLifecycleStatus()),
      cancelDrain: vi.fn(async () => lifecycle.getLifecycleStatus()),
    }

    // Seed a succeeded seamless bridge swap operation on disk
    const fs = await import('node:fs')
    fs.writeFileSync(
      statusPath,
      JSON.stringify({
        operationId: 'upd_backfill_1',
        status: 'succeeded',
        message: '已无损热更新至 WorkMate v0.1.21（已自动续接 2 个后台运行中的会话）',
        startedAtMs: now - 5_000,
        updatedAtMs: now - 1_000,
        finishedAtMs: now - 1_000,
        items: [
          {
            id: 'workmate',
            displayName: 'WorkMate',
            packageName: '@harryzhz/workmate',
            fromVersion: '0.1.20',
            toVersion: '0.1.21',
            status: 'succeeded',
            hotReloaded: true,
            restartRequired: false,
          },
        ],
        hotReloaded: true,
        restartRequired: false,
        seamlessBridgeSwap: true,
        preservedTurns: 2,
      }),
      'utf8',
    )

    const updater = new PluginUpdateService({
      ctx: {
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        get: () => undefined,
      } as unknown as Context,
      dataDir: dir,
      lifecycle,
    })

    const report: HotReloadRecoveryReport = {
      recordedAtMs: now,
      reattachedCount: 1,
      completedDuringSwapCount: 0,
      resumedSameSessionCount: 1,
      fallbackNewSessionCount: 0,
      failedCount: 0,
      queuedFollowupCount: 1,
    }
    updater.applyRecoveryReport(report)

    const op = updater.getOperation('upd_backfill_1')
    expect(op?.recoveryReport).toEqual(report)
    expect(op?.message).toBe(
      '已热更新至 WorkMate v0.1.21（原位无损续接 1 个会话，同会话冷恢复 1 个，顺序承接 1 条排队追问）',
    )
    const persisted = JSON.parse(readFileSync(statusPath, 'utf8'))
    expect(persisted.recoveryReport).toEqual(report)
    expect(persisted.message).toBe(op?.message)
  })

  it('re-acquires via cold resume instead of appending to a detached agent evicted while a follow-up turn waited for its session slot', async () => {
    const dir = makeTempDir('workmate-evict-race-')
    const host = createHostFixture()
    const t = makeMockTransport()

    const store = new LarkBridgeStore(dir)
    seedBot(store, dir)

    const manager = new LarkBridgeManager(
      host.makePluginCtx(),
      {
        dataDir: dir,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      store,
    )
    manager.connections.transports.set('bot-cont', {
      config: store.getBot('bot-cont')!,
      transport: t.transport,
    })

    // Turn 1 starts on session S1
    const msg1 = makeMsg({
      messageId: 'om_race_1',
      threadId: 'omt_race_thread',
      rootId: 'om_race_1',
      text: '@_bot first long turn',
    })
    const p1 = manager.inbound.handleInbound('bot-cont', t.transport, msg1)
    await waitUntil(() => host.turns.length === 1)
    const turn1 = host.turns[0]!
    const sid = turn1.sessionId
    const staleEntry = host.liveAgents.get(sid)!

    // Turn 2 arrives on the same thread while Turn 1 is still running: it acquires the
    // existing live agent and waits on the per-session turn slot.
    const msg2 = makeMsg({
      messageId: 'om_race_2',
      threadId: 'omt_race_thread',
      rootId: 'om_race_1',
      text: '@_bot immediate follow-up after hot-reload recycle',
    })
    const p2 = manager.inbound.handleInbound('bot-cont', t.transport, msg2)
    await waitUntil(() => (manager.sessions.inFlightTurns.get(sid) ?? 0) >= 2)

    // Simulate post-hot-reload upgrade recycle detaching the old agent right as Turn 1 finishes:
    // any subsequent `followup()` on the stale agent throws DSH's exact SessionStore error.
    staleEntry.agent.followup = () => {
      throw new Error(`session "${sid}" cannot append outside a SessionStore`)
    }
    const origComplete = turn1.complete
    origComplete('turn-1-done')
    host.liveAgents.delete(sid)

    await p1
    await waitUntil(() => host.turns.length === 2)
    expect(host.resumedSessions.some((r) => r.sessionId === sid)).toBe(true)
    expect(host.turns[1]!.sessionId).toBe(sid)
    host.turns[1]!.complete('turn-2-recovered-cleanly')
    await p2

    expect(t.sentReplies.some((r) => (r.text ?? '').includes('turn-2-recovered-cleanly'))).toBe(true)
    const errorEvents = store.listEvents(20).filter((e) => e.kind === 'error')
    expect(errorEvents).toHaveLength(0)

    await manager.stop()
    store.close()
  })

  it('detects legacy pre-reload disposed agent still registered in hostAgents during async buildBatchPrompt and re-acquires cleanly', async () => {
    const dir = makeTempDir('wm-build-prompt-disposed-')
    const store = new LarkBridgeStore(dir)
    seedBot(store, dir)

    const host = createHostFixture()
    const ctx = host.makePluginCtx()
    const t = makeMockTransport()

    let releaseImageDownload!: () => void
    let imageDownloadStarted = false
    ;(t.transport as unknown as {
      downloadResourceBuffer?: (msgId: string, key: string, type: string) => Promise<Buffer | undefined>
    }).downloadResourceBuffer = vi.fn(async () => {
      imageDownloadStarted = true
      await new Promise<void>((resolve) => {
        releaseImageDownload = resolve
      })
      return undefined
    })

    const manager = new LarkBridgeManager(
      ctx,
      {
        dataDir: dir,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      store,
    )
    manager.connections.transports.set('bot-cont', {
      config: store.getBot('bot-cont')!,
      transport: t.transport,
    })

    // Turn 1 establishes the bound thread session
    const msg1 = makeMsg({
      messageId: 'om_gap_1',
      threadId: 'omt_gap_thread',
      rootId: 'om_gap_1',
      text: '@_bot first turn',
    })
    const p1 = manager.inbound.handleInbound('bot-cont', t.transport, msg1)
    await waitUntil(() => host.turns.length === 1)
    const sid = host.turns[0]!.sessionId
    const staleEntry = host.liveAgents.get(sid)!
    host.turns[0]!.complete('turn-1-ok')
    await p1

    // Turn 2 enters `await hydrator.buildBatchPrompt(...)` via image download AFTER slot acquisition
    const msg2 = makeMsg({
      messageId: 'om_gap_2',
      threadId: 'omt_gap_thread',
      rootId: 'om_gap_1',
      text: '@_bot inspect screenshot',
      imageKeys: ['img_slow_1'],
    })
    const p2 = manager.inbound.handleInbound('bot-cont', t.transport, msg2)
    await waitUntil(() => imageDownloadStarted)

    // Simulate legacy v0.1.96 teardown: `disposed = true` set synchronously while agent
    // is STILL present in `hostAgents` (not yet detached), and `followup()` throws SessionStore error.
    ;(staleEntry.agent as unknown as { disposed?: boolean }).disposed = true
    staleEntry.agent.followup = () => {
      throw new Error(`session "${sid}" cannot append outside a SessionStore`)
    }
    expect(host.liveAgents.get(sid)?.agent).toBe(staleEntry.agent)
    expect(manager.sessions.isAgentLive(sid, staleEntry.agent)).toBe(false)

    releaseImageDownload()

    await waitUntil(() => host.turns.length === 2)
    expect(host.resumedSessions.some((r) => r.sessionId === sid)).toBe(true)
    expect(host.turns[1]!.sessionId).toBe(sid)
    host.turns[1]!.complete('turn-2-after-prompt-guard')
    await p2

    expect(t.sentReplies.some((r) => (r.text ?? '').includes('turn-2-after-prompt-guard'))).toBe(true)
    expect(store.listEvents(20).filter((e) => e.kind === 'error')).toHaveLength(0)
    expect(manager.sessions.inFlightTurns.size).toBe(0)

    await manager.stop()
    store.close()
  })

  it('syncs outer acquiredRef and pairs slotSessionId unlock when post-buildBatchPrompt re-acquire falls back to a new sessionId', async () => {
    const dir = makeTempDir('wm-slot-sync-fallback-')
    const store = new LarkBridgeStore(dir)
    seedBot(store, dir)

    // First resume throws non-recoverable SessionPersistenceNotFoundError so acquireAgent creates a brand-new sessionId
    const host = createHostFixture({
      resumeErrorQueue: [
        Object.assign(new Error('session persistence not found'), {
          name: 'SessionPersistenceNotFoundError',
        }),
      ],
    })
    const ctx = host.makePluginCtx()
    const t = makeMockTransport()

    let releaseImageDownload!: () => void
    let imageDownloadStarted = false
    ;(t.transport as unknown as {
      downloadResourceBuffer?: (msgId: string, key: string, type: string) => Promise<Buffer | undefined>
    }).downloadResourceBuffer = vi.fn(async () => {
      imageDownloadStarted = true
      await new Promise<void>((resolve) => {
        releaseImageDownload = resolve
      })
      return undefined
    })

    const manager = new LarkBridgeManager(
      ctx,
      {
        dataDir: dir,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      store,
    )
    manager.connections.transports.set('bot-cont', {
      config: store.getBot('bot-cont')!,
      transport: t.transport,
    })

    // Turn 1 creates oldSid
    const msg1 = makeMsg({
      messageId: 'om_fb_1',
      threadId: 'omt_fb_thread',
      rootId: 'om_fb_1',
      text: '@_bot init thread',
    })
    const p1 = manager.inbound.handleInbound('bot-cont', t.transport, msg1)
    await waitUntil(() => host.turns.length === 1)
    const oldSid = host.turns[0]!.sessionId
    const staleEntry = host.liveAgents.get(oldSid)!
    host.turns[0]!.complete('init-done')
    await p1

    // Turn 2 suspends in buildBatchPrompt; old agent becomes disposed -> re-acquire falls back to newSid
    const msg2 = makeMsg({
      messageId: 'om_fb_2',
      threadId: 'omt_fb_thread',
      rootId: 'om_fb_1',
      text: '@_bot follow-up with image',
      imageKeys: ['img_slow_2'],
    })
    const p2 = manager.inbound.handleInbound('bot-cont', t.transport, msg2)
    await waitUntil(() => imageDownloadStarted)
    ;(staleEntry.agent as unknown as { disposed?: boolean }).disposed = true

    releaseImageDownload()
    await waitUntil(() => host.turns.length === 2)
    const fallbackSid = host.turns[1]!.sessionId
    expect(fallbackSid).not.toBe(oldSid)

    // Verify activeTurn persisted the updated fallback sessionId while slot lock still tracks oldSid
    const persisted = store.listPendingTurns().find((pt) => pt.messageId === 'om_fb_2')
    expect(persisted?.sessionId).toBe(fallbackSid)

    // Force an error on the fallback turn to verify outer `acquiredRef` & `trackedSessionId` synced into handleBatchFailure
    host.turns[1]!.complete('⚠ agent executor error: simulated downstream failure')
    await p2

    const errorEvents = store.listEvents(20).filter((e) => e.kind === 'error')
    expect(errorEvents.length).toBeGreaterThan(0)
    expect(errorEvents[0]?.sessionId).toBe(fallbackSid)
    // Critical invariant: markTurnFinished(slotSessionId=oldSid) paired with markTurnRegistered(oldSid)
    expect(manager.sessions.inFlightTurns.get(oldSid)).toBeUndefined()
    expect(manager.sessions.inFlightTurns.get(fallbackSid)).toBeUndefined()
    expect(manager.sessions.inFlightTurns.size).toBe(0)

    await manager.stop()
    store.close()
  })

  it('persists staged pendingHandoff and finalRound guard across hot-reload live reattach', async () => {
    const dir = makeTempDir('wm-handoff-reattach-')
    const storeV1 = new LarkBridgeStore(dir)
    seedBot(storeV1, dir)
    storeV1.upsertGroup({
      botId: 'bot-cont',
      chatId: 'oc_cont_group',
      chatName: '连续性测试群',
      enabled: true,
      replyMode: 'new-topic',
      sessionMode: 'thread',
      collab: {
        enabled: true,
        coordinatorOpenId: 'ou_bot_cont',
        maxHops: 4,
        multiMentionWaitSec: 8,
        peers: [
          {
            openId: 'ou_peer_verifier',
            name: 'PeerVerifier',
            larkAppId: 'cli_peer_2',
            localBotId: 'bot-verifier',
            roleSummary: '独立验收',
            allowHandoff: true,
            allowAsk: true,
          },
        ],
      },
    })

    const host = createHostFixture()
    const ctxV1 = host.makePluginCtx()
    const tV1 = makeMockTransport()
    const mgrV1 = new LarkBridgeManager(
      ctxV1,
      {
        dataDir: dir,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      storeV1,
    )
    mgrV1.connections.transports.set('bot-cont', {
      config: storeV1.getBot('bot-cont')!,
      transport: tV1.transport,
    })

    // Start a peer-collab turn on V1
    const msg = makeMsg({
      messageId: 'om_hr_handoff_1',
      threadId: 'omt_hr_handoff',
      rootId: 'om_hr_handoff_1',
      senderOpenId: 'ou_peer_verifier',
      senderType: 'bot',
      text: '@_bot 请实现 PR-1A',
    })
    const p1 = mgrV1.inbound.handleInbound('bot-cont', tV1.transport, msg)
    await waitUntil(() => host.turns.length === 1)
    const sid = host.turns[0]!.sessionId

    // Stage a Turn-End handoff mid-turn and simulate hop index = 2
    const activeTurn = [...mgrV1.inbound.registry.activeTurns.values()].find((a) => a.sessionId === sid)!
    activeTurn.peerCollabHopIndex = 2
    const stageRes = mgrV1.inbound.registry.stagePendingHandoff(sid, {
      targetOpenId: 'ou_peer_verifier',
      targetName: 'PeerVerifier',
      targetLocalBotId: 'bot-verifier',
      targetAppId: 'cli_peer_2',
      mode: 'local',
      summary: 'PR-1A 已完成，请独立验收',
      artifacts: [{ kind: 'branch', value: 'fix/wave1-1a-hotreload-live-guard' }],
      files: [],
      stagedAtMs: Date.now(),
    })
    expect(stageRes.matched).toBe(true)
    expect(stageRes.finalRoundBlocked).toBe(false)

    // Immediately persisted in SQLite before hot-reload
    const persistedBefore = storeV1.listPendingTurns().find((pt) => pt.sessionId === sid)
    expect(persistedBefore?.pendingHandoff?.summary).toBe('PR-1A 已完成，请独立验收')
    expect(persistedBefore?.peerCollabHopIndex).toBe(2)

    // Hot-reload swap V1 -> V2 while turn is still running
    markBridgeHotReloadSwap(dir, 'op-handoff-reattach')
    await mgrV1.stop()
    ctxV1.disposePluginFiber()
    await p1
    storeV1.close()

    const storeV2 = new LarkBridgeStore(dir)
    const ctxV2 = host.makePluginCtx()
    const tV2 = makeMockTransport()
    const mgrV2 = new LarkBridgeManager(
      ctxV2,
      {
        dataDir: dir,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      storeV2,
    )
    mgrV2.connections.transports.set('bot-cont', {
      config: storeV2.getBot('bot-cont')!,
      transport: tV2.transport,
    })
    const dispatchSpy = vi
      .spyOn(mgrV2.peerCollab, 'dispatchStagedHandoff')
      .mockResolvedValue(undefined)
    await mgrV2.inbound.recoverStalePendingTurns()

    await waitUntil(() =>
      [...mgrV2.inbound.registry.activeTurns.values()].some((a) => a.sessionId === sid),
    )

    // Complete surviving turn on V2 -> restored handoff must dispatch with preserved hopIndex=2
    host.turns[0]!.complete('PR-1A 实现交付摘要')
    await waitUntil(() => dispatchSpy.mock.calls.length === 1)

    expect(dispatchSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: sid,
        hopIndex: 2,
        replyText: 'PR-1A 实现交付摘要',
        pending: expect.objectContaining({
          targetOpenId: 'ou_peer_verifier',
          summary: 'PR-1A 已完成，请独立验收',
        }),
      }),
    )

    await mgrV2.stop()
    storeV2.close()

    // Part B: Verify `peerCollabFinalRound = true` persists across hot-reload reattach and hard-blocks handoff
    const dirFinal = makeTempDir('wm-final-round-reattach-')
    const storeF1 = new LarkBridgeStore(dirFinal)
    seedBot(storeF1, dirFinal)
    const hostF = createHostFixture()
    const ctxF1 = hostF.makePluginCtx()
    const tF1 = makeMockTransport()
    const mgrF1 = new LarkBridgeManager(
      ctxF1,
      {
        dataDir: dirFinal,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      storeF1,
    )
    mgrF1.connections.transports.set('bot-cont', {
      config: storeF1.getBot('bot-cont')!,
      transport: tF1.transport,
    })

    const pF1 = mgrF1.inbound.handleInbound(
      'bot-cont',
      tF1.transport,
      makeMsg({ messageId: 'om_final_1', threadId: 'omt_final', rootId: 'om_final_1' }),
    )
    await waitUntil(() => hostF.turns.length === 1)
    const finalSid = hostF.turns[0]!.sessionId
    const finalActive = [...mgrF1.inbound.registry.activeTurns.values()].find(
      (a) => a.sessionId === finalSid,
    )!
    finalActive.peerCollabFinalRound = true
    finalActive.peerCollabHopIndex = 4
    mgrF1.inbound.registry.persistActiveTurn(finalActive)

    markBridgeHotReloadSwap(dirFinal, 'op-final-round')
    await mgrF1.stop()
    ctxF1.disposePluginFiber()
    await pF1
    storeF1.close()

    const storeF2 = new LarkBridgeStore(dirFinal)
    const ctxF2 = hostF.makePluginCtx()
    const tF2 = makeMockTransport()
    const mgrF2 = new LarkBridgeManager(
      ctxF2,
      {
        dataDir: dirFinal,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      storeF2,
    )
    mgrF2.connections.transports.set('bot-cont', {
      config: storeF2.getBot('bot-cont')!,
      transport: tF2.transport,
    })
    await mgrF2.inbound.recoverStalePendingTurns()

    await waitUntil(() =>
      [...mgrF2.inbound.registry.activeTurns.values()].some((a) => a.sessionId === finalSid),
    )

    const blocked = mgrF2.inbound.registry.stagePendingHandoff(finalSid, {
      targetOpenId: 'ou_peer_verifier',
      targetName: 'PeerVerifier',
      mode: 'local',
      summary: 'attempt after final round',
      artifacts: [],
      files: [],
      stagedAtMs: Date.now(),
    })
    expect(blocked).toMatchObject({ matched: true, finalRoundBlocked: true })

    hostF.turns[0]!.complete('final-round-summary')
    await waitUntil(() => tF2.sentReplies.some((r) => (r.text ?? '').includes('final-round-summary')))
    await mgrF2.stop()
    storeF2.close()
  })

  it('dispatches persisted pendingHandoff after deliverRecoveredCompletedTurn when turn finished during hot-reload swap gap', async () => {
    const dir = makeTempDir('wm-handoff-swap-gap-')
    const storeV1 = new LarkBridgeStore(dir)
    seedBot(storeV1, dir)
    storeV1.upsertGroup({
      botId: 'bot-cont',
      chatId: 'oc_cont_group',
      chatName: '连续性测试群',
      enabled: true,
      replyMode: 'new-topic',
      sessionMode: 'thread',
      collab: {
        enabled: true,
        coordinatorOpenId: 'ou_bot_cont',
        maxHops: 4,
        multiMentionWaitSec: 8,
        peers: [
          {
            openId: 'ou_peer_verifier',
            name: 'PeerVerifier',
            larkAppId: 'cli_peer_2',
            localBotId: 'bot-verifier',
            roleSummary: '独立验收',
            allowHandoff: true,
            allowAsk: true,
          },
        ],
      },
    })

    const host = createHostFixture()
    const ctxV1 = host.makePluginCtx()
    const tV1 = makeMockTransport()
    const mgrV1 = new LarkBridgeManager(
      ctxV1,
      {
        dataDir: dir,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      storeV1,
    )
    mgrV1.connections.transports.set('bot-cont', {
      config: storeV1.getBot('bot-cont')!,
      transport: tV1.transport,
    })

    const inboundMsg = makeMsg({
      messageId: 'om_gap_done_1',
      threadId: 'omt_gap_done',
      rootId: 'om_gap_done_1',
      senderOpenId: 'ou_peer_verifier',
      senderType: 'bot',
      text: '@_bot 执行并交棒',
    })
    const p1 = mgrV1.inbound.handleInbound('bot-cont', tV1.transport, inboundMsg, {
      localHandoffOriginHuman: {
        openId: 'ou_alex',
        unionId: 'on_alex_canon',
        name: 'Alex Chen',
      },
    })
    await waitUntil(() => host.turns.length === 1)
    const sid = host.turns[0]!.sessionId

    const activeTurn = [...mgrV1.inbound.registry.activeTurns.values()].find((a) => a.sessionId === sid)!
    activeTurn.peerCollabHopIndex = 1
    mgrV1.inbound.registry.stagePendingHandoff(sid, {
      targetOpenId: 'ou_peer_verifier',
      targetName: 'PeerVerifier',
      targetLocalBotId: 'bot-verifier',
      targetAppId: 'cli_peer_2',
      mode: 'local',
      summary: '热更空隙内已完成，请验收',
      artifacts: [{ kind: 'pr', value: 'https://example.com/org/repo/pull/101' }],
      files: [],
      stagedAtMs: Date.now(),
    })

    // Suspend for hot-reload, then complete the turn WHILE bridge is offline (swap gap)
    markBridgeHotReloadSwap(dir, 'op-gap-done-handoff')
    await mgrV1.stop()
    ctxV1.disposePluginFiber()
    await p1
    storeV1.close()

    host.turns[0]!.complete('热更空隙内完成的最终回复')

    // Start V2 -> inspects persisted/live session events, sees completed turn, runs deliverRecoveredCompletedTurn
    const storeV2 = new LarkBridgeStore(dir)
    const ctxV2 = host.makePluginCtx()
    const tV2 = makeMockTransport()
    const mgrV2 = new LarkBridgeManager(
      ctxV2,
      {
        dataDir: dir,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      storeV2,
    )
    mgrV2.connections.transports.set('bot-cont', {
      config: storeV2.getBot('bot-cont')!,
      transport: tV2.transport,
    })
    const dispatchSpy = vi
      .spyOn(mgrV2.peerCollab, 'dispatchStagedHandoff')
      .mockResolvedValue(undefined)
    await mgrV2.inbound.recoverStalePendingTurns()

    await waitUntil(() => dispatchSpy.mock.calls.length === 1)

    expect(tV2.sentReplies.some((r) => (r.text ?? '').includes('热更空隙内完成的最终回复'))).toBe(true)
    expect(dispatchSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: sid,
        hopIndex: 1,
        replyText: '热更空隙内完成的最终回复',
        sentReply: expect.objectContaining({ messageId: 'om_reply_1' }),
        originHuman: {
          openId: 'ou_alex',
          unionId: 'on_alex_canon',
          name: 'Alex Chen',
        },
        pending: expect.objectContaining({
          targetOpenId: 'ou_peer_verifier',
          summary: '热更空隙内已完成，请验收',
        }),
      }),
    )

    await mgrV2.stop()
    storeV2.close()
  })
})
