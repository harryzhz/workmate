import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {
  Agent,
  AgentFactory,
  AgentHandle,
  AgentOptions,
  CreateAgentOptions,
  ModelSelectionProjectionState,
  ResumeAgentOptions,
} from '@deepseek-ai/dsh-agent'
import { AgentLoop } from '@deepseek-ai/dsh-agent-loop'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import {
  SessionLogOffset,
  SessionPreparation,
  interruptedTurnClosers,
  type Session,
  type SessionId,
} from '@deepseek-ai/dsh-session'
import type { SessionHandle } from '@deepseek-ai/dsh-session-persistence'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { ExternalAgent } from './external-agent.js'
import type { CompatibleInboxProjectionState } from './inbox.js'
import {
  claimExternalAgentsFromHotReload,
  resolveHostAgentsService,
  resolveHostRootContext,
  resolveHostSessionsService,
  stashExternalAgentForHotReload,
  type ExternalAgentHostBridge,
  type ExternalAgentTeardownReason,
  type ManagedLiveExternalAgentEntry,
} from './runtime-handoff.js'
import { RUNTIME_ENV_GENERATION } from './runtime/config.js'
import type { ExternalRuntimeDefinition } from './runtime/definition.js'
import { profileProviderId } from './runtime/profile-store.js'
import type { ExternalRuntimeRegistry } from './runtime/registry.js'
import {
  effectivePresetOfSession,
  readPersistedLaunchProfileId,
} from './runtime/session-runtime-state.js'

export { effectivePresetOfSession }

export interface CapturedAgentLoop {
  readonly nativeFactory: AgentFactory
  readonly modelProjection: ProjectionHandle<ModelSelectionProjectionState>
  readonly inboxProjection: ProjectionHandle<CompatibleInboxProjectionState>
}

/**
 * Mount DSH's native AgentLoop inside an isolated sub-context so we can capture
 * its factory and session projections without monkey-patching or forking DSH.
 */
export async function mountWrappedAgentLoop(
  ctx: Context,
  maxParallelToolCalls: number,
): Promise<CapturedAgentLoop> {
  let nativeFactory: AgentFactory | null = null
  const capturedProjections = new Map<string, ProjectionHandle<unknown>>()

  const loopCtx = ctx.isolate('agents').isolate('sessionProjections')
  const rawAgents = ctx.agents
  const rawProjections = ctx.sessionProjections

  // Proxy an empty target and hide symbols so Cordis does not unwrap the proxy
  // back to the root service via Symbol.for('cordis.tracker' | 'cordis.original').
  const agentsProxy = new Proxy(Object.create(null) as typeof rawAgents, {
    get(_target, prop) {
      if (typeof prop === 'symbol') return undefined
      if (prop === 'setFactory') {
        return (factory: AgentFactory) => {
          nativeFactory = factory
          return () => {
            if (nativeFactory === factory) nativeFactory = null
          }
        }
      }
      const val = Reflect.get(rawAgents, prop, rawAgents)
      return typeof val === 'function' ? val.bind(rawAgents) : val
    },
  })

  const projectionsProxy = new Proxy(Object.create(null) as typeof rawProjections, {
    get(_target, prop) {
      if (typeof prop === 'symbol') return undefined
      if (prop === 'register') {
        return async (def: Parameters<typeof rawProjections.register>[0]) => {
          const handle = await rawProjections.register(def)
          capturedProjections.set(def.key, handle as ProjectionHandle<unknown>)
          return handle
        }
      }
      const val = Reflect.get(rawProjections, prop, rawProjections)
      return typeof val === 'function' ? val.bind(rawProjections) : val
    },
  })

  const bridgeFiber = loopCtx.plugin({
    name: 'workmate-runtimes-loop-proxy',
    apply(subCtx: Context) {
      subCtx.provide('agents', agentsProxy)
      subCtx.provide('sessionProjections', projectionsProxy)
    },
  })
  await bridgeFiber.await()

  const loopFork = loopCtx.plugin(AgentLoop, {
    agents: [],
    maxParallelToolCalls,
  })
  await loopFork.await()

  const modelProjection = capturedProjections.get('modelSelection') as
    | ProjectionHandle<ModelSelectionProjectionState>
    | undefined
  const inboxProjection = capturedProjections.get('inbox') as
    | ProjectionHandle<CompatibleInboxProjectionState>
    | undefined

  if (!nativeFactory || !modelProjection || !inboxProjection) {
    throw new Error(
      `Failed to capture native AgentLoop seams (factory=${Boolean(nativeFactory)}, projections=${[...capturedProjections.keys()].join(',')})`,
    )
  }

  return { nativeFactory, modelProjection, inboxProjection }
}

const DEFAULT_TEARDOWN_IDLE_GRACE_MS = 6_000

export interface ExternalAgentRouterOptions {
  readonly registry: ExternalRuntimeRegistry
  readonly captured: CapturedAgentLoop
  readonly idleEvictMs: number
  readonly teardownIdleGraceMs?: number
  /**
   * Optional instance scope key enabling cross-hot-reload adoption of surviving
   * running `ExternalAgent` instances across `workmate-runtimes` reloads.
   */
  readonly handoffScopeKey?: string
}

export interface ManagedExternalAgentRouterDisposeOptions {
  /**
   * When true (during a WorkMate hot-reload self-swap), idle external agents are
   * torn down immediately while actively running external agents survive reload.
   */
  readonly preserveRunning?: boolean
  /**
   * When provided alongside `preserveRunning: true`, running agents are parked in
   * the process-global handoff table for adoption by the reloaded router instead of
   * being evicted once their current turn completes.
   */
  readonly handoffScopeKey?: string
}

export interface ManagedExternalAgentRouterDisposeResult {
  /** Background cleanup promises for running agents preserved across hot-reload. */
  readonly deferredCleanups: readonly Promise<void>[]
}

export interface ManagedExternalAgentRouter extends AgentFactory {
  /** Stop accepting new external agents and tear down every live external agent created by this router. */
  dispose(options?: ManagedExternalAgentRouterDisposeOptions): Promise<ManagedExternalAgentRouterDisposeResult>
}

async function waitWithTimeout(task: Promise<void>, timeoutMs: number): Promise<'settled' | 'timeout'> {
  if (timeoutMs <= 0) {
    await task
    return 'settled'
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      task.then(() => 'settled' as const),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Keep a blank session's durable `modelSelection` aligned with its selected `agentPreset`
 * so switching presets on the New Session screen immediately updates the session's model
 * to that Agent's provider without polluting the global `agentDefaultModel`.
 */
export async function syncBlankSessionModelToPreset(
  ctx: Context,
  registry: ExternalRuntimeRegistry,
  sessionId: SessionId,
  presetId: string | undefined,
): Promise<void> {
  if (!presetId) return
  const isBlankOnPreset = (target: Agent | undefined): target is Agent => {
    if (!target) return false
    const boundary = ctx.agents.turnBoundaryOf(target.session)
    if (boundary.openTurnStartSeq !== null || boundary.lastTurn > 0) return false
    return effectivePresetOfSession(target.session.header, target.session.snapshotEvents()) === presetId
  }

  const initialAgent = ctx.agents.get(sessionId)
  if (!isBlankOnPreset(initialAgent)) return

  const ext = registry.resolve(presetId)
  if (ext) {
    const baseRuntimeId = ext.parentRuntimeId ?? ext.id
    const persistedProfileId = ext.profileId
      ? undefined
      : readPersistedLaunchProfileId(initialAgent.session, baseRuntimeId)
    const activeProfile = persistedProfileId
      ? registry.getProfile(baseRuntimeId, persistedProfileId)
      : undefined
    const expectedProvider =
      activeProfile && !ext.profileId
        ? profileProviderId(baseRuntimeId, activeProfile.id)
        : ext.providerId
    const current = initialAgent.model.current()
    if (current?.provider === expectedProvider) return
    if (
      current === undefined &&
      initialAgent.options.provider === expectedProvider &&
      initialAgent.options.model
    ) {
      return
    }
    const selection = await registry.resolveDefaultSelection(ext.id, activeProfile?.id)
    if (!selection) return
    const liveAgent = ctx.agents.get(sessionId)
    if (!isBlankOnPreset(liveAgent) || liveAgent.model.current()?.provider === expectedProvider) return
    liveAgent.model.select({
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort
        ? { reasoningEffort: brandString<ReasoningEffortId>(selection.reasoningEffort) }
        : {}),
    })
    return
  }

  // Native preset selected: if the inherited default belongs to an external CLI provider,
  // switch the blank session to the first configured native LLM model when available.
  const externalProviders = new Set([
    ...registry.list().map((r) => r.providerId),
    ...registry.listExposedPresets().map((r) => r.providerId),
    ...registry.listProfiles().flatMap((p) => (p.providerId ? [p.providerId] : [])),
  ])
  const current = initialAgent.model.current()
  const inheritedProvider = current?.provider ?? initialAgent.options.provider
  if (!inheritedProvider || !externalProviders.has(inheritedProvider)) return

  for (const providerInfo of ctx.llm.listProviders()) {
    if (externalProviders.has(providerInfo.id) || providerInfo.id.endsWith('-cli')) continue
    const models = await ctx.llm.listModels(providerInfo.id).catch(() => [])
    const first = models[0]
    if (!first) continue
    const liveAgent = ctx.agents.get(sessionId)
    if (!isBlankOnPreset(liveAgent)) return
    liveAgent.model.select({ provider: providerInfo.id, model: first.id })
    return
  }
}

/** Route presets owned by a registered external runtime; everything else goes to native AgentLoop. */
export function createExternalAgentRouter(
  ctx: Context,
  {
    registry,
    captured,
    idleEvictMs,
    teardownIdleGraceMs = DEFAULT_TEARDOWN_IDLE_GRACE_MS,
    handoffScopeKey,
  }: ExternalAgentRouterOptions,
): ManagedExternalAgentRouter {
  const hostCtx = resolveHostRootContext(ctx)
  const hostAgents = resolveHostAgentsService(ctx)
  const hostSessions = resolveHostSessionsService(ctx)
  let active = true
  const liveEntries = new Set<ManagedLiveExternalAgentEntry>()
  const inFlightOps = new Set<Promise<unknown>>()

  const routerHostBridge: ExternalAgentHostBridge = {
    resolveRuntime: (s) => registry.resolve(effectivePresetOfSession(s.header, s.snapshotEvents())),
    resolveProfile: (runtimeId, profileId) => registry.getProfile(runtimeId, profileId),
    resolveCatalogModels: (providerId, runtimeId, profileId) =>
      runtimeId && profileId
        ? registry.listModelsForRuntime(runtimeId, profileId)
        : registry.listModelsForProvider(providerId),
    onExternalBinding: (externalId, sid) => registry.registerExternalSession(externalId, sid),
  }

  if (handoffScopeKey) {
    const reclaimedEntries = claimExternalAgentsFromHotReload(handoffScopeKey)
    for (const reclaimed of reclaimedEntries) {
      reclaimed.rebindRouterHost(routerHostBridge, () => {
        liveEntries.delete(reclaimed)
      })
      liveEntries.add(reclaimed)
      const sessionRuntime = routerHostBridge.resolveRuntime(reclaimed.agent.session)
      const needsUpgradeRecycle =
        typeof (reclaimed.agent as { trySteerActiveTurn?: unknown }).trySteerActiveTurn !==
          'function' ||
        (reclaimed.agent as { readonly envGeneration?: number }).envGeneration !==
          RUNTIME_ENV_GENERATION ||
        Boolean(sessionRuntime?.upgradedPoolAcrossHotReload)
      if (needsUpgradeRecycle) {
        // Let the surviving in-flight turn finish cleanly, then evict the legacy agent once idle
        // so its stale handle closes, the legacy ACP pool drains, and subsequent turns use the new runtime.
        void (async () => {
          while (true) {
            await Promise.resolve(reclaimed.agent.whenIdle()).catch(() => {})
            if (!liveEntries.has(reclaimed)) return
            if (reclaimed.agent.status === 'running') continue
            await reclaimed.dispose('hot-reload-upgrade').catch(() => {})
            return
          }
        })()
      }
    }
  }

  const trackOp = <T>(op: Promise<T>): Promise<T> => {
    inFlightOps.add(op)
    const cleanup = () => {
      inFlightOps.delete(op)
    }
    op.then(cleanup, cleanup)
    return op
  }

  async function attachExternal(
    ownerCtx: Context,
    runtime: ExternalRuntimeDefinition,
    session: Session,
    agentOptions: AgentOptions,
    source: 'startup' | 'resume',
    stored: { readonly handle: SessionHandle } | undefined,
    setup: CreateAgentOptions['setup'],
  ): Promise<AgentHandle> {
    if (!active) {
      await stored?.handle.close().catch(() => {})
      throw new Error(`external agent "${session.id}" creation aborted: router is not active`)
    }

    const lastTurn = hostAgents.turnBoundaryOf(session).lastTurn
    const agent = new ExternalAgent({
      rootCtx: hostCtx,
      id: session.id,
      runtime,
      resolveRuntime: routerHostBridge.resolveRuntime,
      resolveProfile: routerHostBridge.resolveProfile,
      idleEvictMs,
      options: agentOptions,
      session,
      projections: {
        modelSelection: captured.modelProjection.readerFor(session),
        inbox: captured.inboxProjection.readerFor(session),
      },
      lastTurn,
      resolveCatalogModels: routerHostBridge.resolveCatalogModels,
      onExternalBinding: (externalId, sid) =>
        routerHostBridge.onExternalBinding(externalId, String(sid)),
    })

    let detachAgent: (() => void) | undefined
    const detachSession = hostSessions.enter(session)
    hostSessions.announce(session)
    agent.inbox.restoreInterrupted()

    let setupDone = false
    let releaseSetup!: () => void
    const setupSettled = new Promise<void>((resolve) => {
      releaseSetup = resolve
    })
    const markSetupDone = () => {
      if (setupDone) return
      setupDone = true
      releaseSetup()
    }

    let teardownRequested = false
    let disposing: Promise<void> | undefined
    let untrack: () => void = () => {}

    const detachAgentOnce = () => {
      const release = detachAgent
      detachAgent = undefined
      if (!release) return
      try {
        release()
      } catch {
        // Ignore agent detach errors during teardown.
      }
    }

    const teardown = (reason: ExternalAgentTeardownReason): Promise<void> => {
      teardownRequested = true
      // For an already-idle, announced agent (e.g. `hot-reload-upgrade` recycling once the
      // surviving turn completes), unregister from `hostAgents` synchronously before any
      // async teardown work so concurrent callers cannot grab a dying agent whose
      // `SessionStore` attachment is about to be detached.
      if (setupDone && agent.status !== 'running') {
        detachAgentOnce()
      }
      return (disposing ??= (async () => {
        await setupSettled
        if (agent.status === 'running') {
          hostCtx.logger?.warn?.(
            `[workmate-runtimes] tearing down running external agent "${session.id}" (reason=${reason})`,
          )
        }
        let idleOutcome: 'settled' | 'timeout' = 'settled'
        try {
          agent.cancel({ kind: 'disposed' })
          idleOutcome = await waitWithTimeout(agent.whenIdle(), teardownIdleGraceMs)
        } catch {
          // Best-effort cancellation drain; always continue cleanup.
        }
        // Detach before closing the external driver / persistence handle so any turn
        // arriving during teardown falls through to `resume()` (with ownership-conflict
        // retry) instead of appending onto a session being detached from SessionStore.
        detachAgentOnce()
        try {
          await agent.disposeExternal()
        } catch {
          // Ignore driver close errors during teardown.
        }
        if (idleOutcome === 'timeout') {
          try {
            await waitWithTimeout(agent.whenIdle(), Math.min(teardownIdleGraceMs, 1_000))
          } catch {
            // Ignore post-force-close idle errors.
          }
        }
        try {
          await agent.scope.dispose()
        } catch {
          // Ignore scope disposal errors during teardown.
        }
        try {
          await stored?.handle.close()
        } catch {
          // Ignore persistence handle close errors during teardown.
        }
        try {
          detachSession()
        } catch {
          // Ignore session detach errors during teardown.
        }
        untrack()
      })())
    }

    let unfollowOwner: (() => unknown) | undefined
    const dispose = async (reason: ExternalAgentTeardownReason = 'handle-dispose'): Promise<void> => {
      try {
        await teardown(reason)
      } finally {
        untrack()
        const releaseOwner = unfollowOwner
        unfollowOwner = undefined
        if (releaseOwner) {
          await Promise.resolve(releaseOwner()).catch(() => {})
        }
      }
    }

    const liveEntry: ManagedLiveExternalAgentEntry = {
      sessionId: String(session.id),
      agent,
      dispose,
      rebindRouterHost(nextBridge, nextUntrack) {
        untrack = nextUntrack
        agent.rebindHost(nextBridge)
      },
    }
    liveEntries.add(liveEntry)
    untrack = () => {
      liveEntries.delete(liveEntry)
    }

    try {
      unfollowOwner = ownerCtx.effect(
        () => () => teardown('owner-dispose'),
        `externalAgent.lifecycle(${session.id})`,
      )
      if (!active || teardownRequested) {
        throw new Error(`external agent "${session.id}" setup aborted: disposed during setup`)
      }
      const commit = await setup?.(agent.ctx, agent)
      if (!active || teardownRequested) {
        throw new Error(`external agent "${session.id}" setup aborted: disposed during setup`)
      }
      commit?.commit()
      detachAgent = hostAgents.enter(agent)
      await hostAgents.announce(agent, source)
      if (!active || teardownRequested) {
        throw new Error(`external agent "${session.id}" setup aborted: disposed during announce`)
      }
      markSetupDone()
      if (source === 'startup' && lastTurn === 0) {
        const presetId = effectivePresetOfSession(session.header, session.snapshotEvents())
        queueMicrotask(() => {
          if (!active || teardownRequested) return
          void syncBlankSessionModelToPreset(ctx, registry, session.id, presetId).catch(() => {})
        })
      }
    } catch (err) {
      markSetupDone()
      await dispose('setup-error').catch(() => {})
      throw err
    }

    return {
      agent,
      dispose: () => dispose('handle-dispose'),
    }
  }

  return {
    async createAgent(ownerCtx: Context, options: CreateAgentOptions): Promise<AgentHandle> {
      const runtime = registry.resolve(options.meta?.agentPreset)
      if (!runtime) {
        return await captured.nativeFactory.createAgent(ownerCtx, options)
      }
      if (!active) {
        throw new Error(`external agent "${options.sessionId}" creation aborted: router is not active`)
      }

      return await trackOp(
        (async () => {
          const preparation = SessionPreparation.create(
            hostSessions.prepare(options.sessionId, {
              ...(options.seed === undefined ? {} : { seed: options.seed }),
              ...(options.meta === undefined ? {} : { meta: options.meta }),
              ...(options.inheritedEventCount === undefined
                ? {}
                : { inheritedEventCount: options.inheritedEventCount }),
            }),
          )
          const persistence =
            hostCtx.get('sessionPersistence') ?? ctx.get('sessionPersistence')
          let stored: { readonly handle: SessionHandle } | undefined
          try {
            if (persistence) {
              const handle = await persistence.create(preparation.session.header, {
                inheritedEventCount: preparation.session.inheritedEventCount,
              })
              stored = { handle }
              if (!active) {
                throw new Error(
                  `external agent "${options.sessionId}" creation aborted: router is not active`,
                )
              }
              const suffix = preparation.session.snapshotEvents(SessionLogOffset(0))
              if (suffix.length > 0) await handle.append(suffix)
            }
            return await attachExternal(
              ownerCtx,
              runtime,
              preparation.session,
              options.agentOptions ?? {},
              'startup',
              stored,
              options.setup,
            )
          } catch (err) {
            await stored?.handle.close().catch(() => {})
            throw err
          } finally {
            preparation[Symbol.dispose]()
          }
        })(),
      )
    },

    async resume(ownerCtx: Context, options: ResumeAgentOptions): Promise<AgentHandle> {
      const persistence =
        hostCtx.get('sessionPersistence') ?? ctx.get('sessionPersistence')
      if (!persistence) {
        return await captured.nativeFactory.resume(ownerCtx, options)
      }
      if (!active) {
        throw new Error(
          `external agent "${options.resumeSessionId}" resume aborted: router is not active`,
        )
      }

      return await trackOp(
        (async () => {
          const handle = await persistence.open(options.resumeSessionId, 'write')
          let handedOff = false
          let preparation: SessionPreparation | undefined
          try {
            const coldRead = await handle.read(0, undefined)
            const effectivePreset = effectivePresetOfSession(handle.header, coldRead.events)
            const runtime = registry.resolve(effectivePreset)
            if (!runtime) {
              await handle.close()
              handedOff = true
              return await captured.nativeFactory.resume(ownerCtx, options)
            }
            if (!active) {
              throw new Error(
                `external agent "${options.resumeSessionId}" resume aborted: router is not active`,
              )
            }
            const closers = interruptedTurnClosers(coldRead.events)
            if (closers.length > 0) await handle.append(closers)
            preparation = SessionPreparation.create(
              hostSessions.prepare(options.resumeSessionId, {
                seed: [...coldRead.events, ...closers],
                meta: structuredClone(handle.header),
                inheritedEventCount: handle.inheritedEventCount,
                eventState: coldRead.eventState,
              }),
            )
            const storedCount = coldRead.events.length + closers.length
            const unstoredSuffix = preparation.session.snapshotEvents(SessionLogOffset(storedCount))
            if (unstoredSuffix.length > 0) {
              await handle.append(unstoredSuffix)
            }
            const result = await attachExternal(
              ownerCtx,
              runtime,
              preparation.session,
              options.agentOptions ?? {},
              'resume',
              { handle },
              options.setup,
            )
            handedOff = true
            return result
          } finally {
            preparation?.[Symbol.dispose]()
            if (!handedOff) {
              await handle.close().catch(() => {})
            }
          }
        })(),
      )
    },

    async dispose(
      options?: ManagedExternalAgentRouterDisposeOptions,
    ): Promise<ManagedExternalAgentRouterDisposeResult> {
      active = false
      const preserveRunning = Boolean(options?.preserveRunning)
      const disposeScopeKey = options?.handoffScopeKey
      const deferredCleanups: Promise<void>[] = []

      const drainEntries = async (): Promise<void> => {
        const snapshot = [...liveEntries]
        const immediate: Array<() => Promise<void>> = []
        for (const entry of snapshot) {
          if (preserveRunning && entry.agent.status === 'running') {
            liveEntries.delete(entry)
            if (disposeScopeKey) {
              stashExternalAgentForHotReload(disposeScopeKey, entry)
            } else {
              const deferred = Promise.resolve(entry.agent.whenIdle())
                .catch(() => {})
                .finally(() => entry.dispose('router-dispose').catch(() => {}))
              deferredCleanups.push(deferred)
            }
          } else {
            immediate.push(() => entry.dispose('router-dispose'))
          }
        }
        if (immediate.length > 0) {
          await Promise.allSettled(immediate.map((fn) => fn()))
        }
      }

      await drainEntries()
      if (inFlightOps.size > 0) {
        await Promise.allSettled([...inFlightOps])
      }
      if (liveEntries.size > 0) {
        await drainEntries()
      }
      return { deferredCleanups }
    },
  }
}
