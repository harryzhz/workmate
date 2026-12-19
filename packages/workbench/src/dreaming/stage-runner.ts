import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { appendPluginRecord, type Session, type SessionId } from '@deepseek-ai/dsh-session'
import {
  composeDreamDeepConsolidationPrompt,
  composeDreamExecutionPrompt,
  composeDreamProactivePrompt,
  computeDreamStageBudgetPlan,
  detectDreamingMemoryWriteFailure,
  expandWorkingDir,
  resolveEffectiveWorkingDir,
  resolveEffectiveWorkspaceName,
  type LarkBotConfig,
  type LarkDreamProactiveStats,
  type LarkDreamSkippedStage,
  type LarkDreamStageSession,
} from '@workmate/channel-lark'
import { linkAbortSignals } from '../inbound/turn-state-registry.js'
import type { BackgroundTaskScope } from '../lifecycle/background-task-scope.js'
import type { MemoryMutationTracker, MemoryService } from '../memory-service.js'
import type { DreamingReminderBudgetTracker, ProactiveReminderService } from '../reminder-service.js'
import type { RuntimeCatalog } from '../runtime-catalog.js'
import {
  buildRuntimeConcurrencyKey,
  type ConcurrencyLease,
  type RuntimeConcurrencyLimiter,
} from '../runtime-concurrency.js'
import type { LarkBridgeStore } from '../store.js'
import { TurnAbortedError } from '../turn-runner.js'
import {
  DREAM_NO_SESSION_PREFIX,
  LARK_ORIGIN_RECORD_TYPE,
  omitDreamLastSessionId,
  type DreamSessionWatermark,
  type LarkDreamRunState,
} from '../types.js'
import type { WorkspaceGrouping } from '../workspace-grouping.js'
import {
  appendDreamJournalEntry,
  appendDreamRuleReflectionOutcome,
  buildIngestCutoffSkip,
  buildStageCutoffSkip,
  cleanupDreamingArtifactsDir,
  computeNextWorkdayMorning,
  extractRuleReflectionSummary,
  formatMemoryStatsBadge,
  formatProactiveStatsBadge,
  stripMarkdownForSummary,
  writeDreamListenerRuleWeeklyReport,
  writeDreamMemoryAudit,
  writeDreamOpenLoopsSnapshot,
  writeDreamStage1Notes,
  writeDreamTranscriptDigest,
} from './artifact-writer.js'
import {
  collectReposRemoteDiffs,
  discoverAuditGitRepos,
  inspectAllActiveWorktrees,
} from './repo-inspector.js'
import {
  splitPreparedIntoBatches,
  type PreparedDigestItem,
  type PreparedDreamBatch,
} from './transcript-collector.js'

const MAX_DREAM_NOTE_CHARS = 220

export interface DreamStageRunnerHost {
  readonly ctx: Context
  readonly dataDir: string
  readonly store: LarkBridgeStore
  readonly memory?: MemoryService
  readonly getReminders?: () => ProactiveReminderService | undefined
  readonly runtimes: RuntimeCatalog
  readonly workspaces: WorkspaceGrouping
  readonly runtimeLimiter?: RuntimeConcurrencyLimiter
  readonly shutdownSignal?: AbortSignal
  runTurn(
    agent: Agent,
    content: ContentBlock[],
    options?: { readonly cancelSignal?: AbortSignal },
  ): Promise<string>
}

export interface DreamRunExecutionInput {
  readonly host: DreamStageRunnerHost
  readonly scope: BackgroundTaskScope
  readonly activeDreamingSessions: Map<string, string>
  readonly cancelSignal?: AbortSignal
  readonly bot: LarkBotConfig
  readonly prev: LarkDreamRunState
  readonly now: Date
  readonly dateKey: string
  readonly explicitNow?: Date
  readonly force?: boolean
  readonly prepared: PreparedDreamBatch
  readonly ruleReflectionDue: boolean
  readonly maxRemindersPerRun: number
  readonly maxDurationMinutes: number
  readonly memorySoftLimit: number
  readonly deepConsolidationEnabled: boolean
}

type ResolvedLaunch = Awaited<ReturnType<RuntimeCatalog['resolveAgentLaunch']>>

interface DreamStageRunContext {
  readonly host: DreamStageRunnerHost
  readonly scope: BackgroundTaskScope
  readonly activeDreamingSessions: Map<string, string>
  readonly cancelSignal?: AbortSignal
  readonly bot: LarkBotConfig
  readonly prev: LarkDreamRunState
  readonly now: Date
  readonly dateKey: string
  readonly startedMs: number
  readonly currentLogicalNowMs: () => number
  readonly workingDir: string
  readonly workspaceName: string
  readonly activeDirs: readonly string[]
  readonly prepared: PreparedDreamBatch
  readonly effectiveModel?: string
  readonly resolvedModelLabel?: string
  readonly launch: ResolvedLaunch
  readonly concurrencyKey: string
  readonly mainSessionId: SessionId
  readonly mutationTracker?: MemoryMutationTracker
  readonly reminderTracker?: DreamingReminderBudgetTracker
  readonly budgetPlan: ReturnType<typeof computeDreamStageBudgetPlan>
  readonly deadlineMs: number
  readonly stage1DeadlineMs: number
  readonly deepDeadlineMs: number
  readonly memorySoftLimit: number
  readonly ruleReflectionDue: boolean
  readonly useStagedMode: boolean
  readonly processedIdsSoFar: Set<string>
  readonly stageSummaries: string[]
  readonly stage1NotesSections: string[]
  readonly stageSessions: LarkDreamStageSession[]
  readonly skippedStages: LarkDreamSkippedStage[]
  readonly archivedStageSessionIds: Set<string>
  primarySessionId: SessionId
  lastAttemptedStageSessionId?: SessionId
  createdMainSession: boolean
  flushedSkippedWatermarks: boolean
  batchesCompleted: number
  sessionsProcessedCount: number
  deepConsolidated: boolean
  openLoopsAudited: boolean
  ruleReflectionRan: boolean
  rulesEvaluated: number
  ruleSuggestionsCount: number
  ruleReflectionSummary: string
  lastDigestPath: string
}

function isManualDreamCancel(cancelSignal: AbortSignal | undefined, err?: unknown): boolean {
  return Boolean(cancelSignal?.aborted) || (err instanceof TurnAbortedError && err.kind === 'user')
}

function abortIfStopped(scope: BackgroundTaskScope, cancelSignal?: AbortSignal): void {
  scope.throwIfShuttingDown('Dreaming 因服务重载或停机已中断')
  if (cancelSignal?.aborted) {
    throw new TurnAbortedError('user', 'Dreaming 已被手动取消')
  }
}

function registerDreamManagedSession(
  rc: DreamStageRunContext,
  sid: SessionId,
  startedAtMs: number,
): void {
  rc.host.store.upsertManagedSession?.({
    sessionId: sid,
    botId: rc.bot.id,
    chatId: 'dream:internal',
    routeKey: `dream:${rc.bot.id}`,
    trigger: 'dreaming',
    createdAtMs: startedAtMs,
    lastActivityMs: Date.now(),
  })
}

async function archiveStageSessionOnce(rc: DreamStageRunContext, sid: SessionId): Promise<void> {
  if (rc.archivedStageSessionIds.has(sid)) return
  rc.archivedStageSessionIds.add(sid)
  await rc.host.workspaces.archiveSession(sid).catch(() => {})
  if (!rc.scope.isShuttingDown()) {
    rc.host.store.markSessionArchived?.(sid)
  }
}

function flushSkippedWatermarksIfNeeded(rc: DreamStageRunContext): void {
  if (rc.flushedSkippedWatermarks) return
  rc.flushedSkippedWatermarks = true
  if (rc.prepared.skippedWatermarkUpdates.length > 0) {
    rc.host.store.upsertDreamSessionWatermarks?.(rc.prepared.skippedWatermarkUpdates)
  }
}

function buildShutdownRunState(rc: DreamStageRunContext): LarkDreamRunState {
  return {
    ...rc.prev,
    status: 'running',
    lastCheckedDateKey: rc.dateKey,
    ...(rc.createdMainSession ? { lastSessionId: rc.primarySessionId } : {}),
    lastProcessedCount: rc.sessionsProcessedCount,
    processedSessionIds: [...rc.processedIdsSoFar],
  }
}

async function createDreamAgentHandle(
  rc: DreamStageRunContext,
  sid: SessionId,
  title: string,
) {
  const { host, bot, workingDir, workspaceName, launch } = rc
  const handle = await host.ctx.agents.create({
    sessionId: sid,
    meta: { cwd: workingDir, agentPreset: bot.agentPreset },
    agentOptions: {
      ...(launch.provider ? { provider: launch.provider } : {}),
      ...(launch.model ? { model: launch.model } : {}),
      ...(launch.reasoningEffort ? { reasoningEffort: launch.reasoningEffort } : {}),
    },
    setup: async (agentCtx, agent) => {
      await launch.mountPreset(agentCtx, agent)
      appendPluginRecord(agent.session, LARK_ORIGIN_RECORD_TYPE, {
        botId: bot.id,
        botName: bot.name,
        larkAppId: bot.larkAppId,
        chatId: 'dream:internal',
        workspaceName,
        routeKey: `dream:${bot.id}`,
        trigger: 'dreaming',
      })
    },
  })
  const titleSvc = host.ctx.get('sessionTitle' as never) as
    | { rename?: (s: Session, t: string) => unknown }
    | undefined
  try {
    titleSvc?.rename?.(handle.agent.session, title)
  } catch {
    // Best-effort session title.
  }
  return handle
}

async function runControlledDreamTurn(
  rc: DreamStageRunContext,
  agent: Agent,
  promptText: string,
): Promise<string> {
  const sid = String(agent.session.id)
  rc.activeDreamingSessions.set(sid, rc.bot.id)
  const linked = linkAbortSignals([rc.host.shutdownSignal, rc.cancelSignal])
  const onCancel = () => {
    try {
      const cancelable = agent as unknown as { cancel?: (reason?: unknown) => unknown }
      void Promise.resolve(cancelable.cancel?.({ kind: 'user' })).catch(() => {})
    } catch {
      // Best-effort agent cancel.
    }
  }
  rc.cancelSignal?.addEventListener('abort', onCancel, { once: true })
  let lease: ConcurrencyLease | undefined
  try {
    abortIfStopped(rc.scope, rc.cancelSignal)
    if (rc.host.runtimeLimiter) {
      lease = await rc.host.runtimeLimiter.acquire({
        runtimeKey: rc.concurrencyKey,
        priority: 'background',
        signal: linked.signal,
        isAborted: () => rc.scope.isShuttingDown() || Boolean(rc.cancelSignal?.aborted),
      })
      if (!lease) {
        abortIfStopped(rc.scope, rc.cancelSignal)
        throw new Error('Dreaming 因服务停止或排空已取消')
      }
    }
    abortIfStopped(rc.scope, rc.cancelSignal)
    return await rc.host.runTurn(
      agent,
      [{ type: 'text', text: promptText }],
      rc.cancelSignal ? { cancelSignal: rc.cancelSignal } : undefined,
    )
  } finally {
    rc.cancelSignal?.removeEventListener('abort', onCancel)
    linked.dispose()
    rc.activeDreamingSessions.delete(sid)
    lease?.release()
  }
}

async function registerPrimaryDreamSession(
  rc: DreamStageRunContext,
  sid: SessionId,
  runningSummary: string,
): Promise<void> {
  abortIfStopped(rc.scope, rc.cancelSignal)
  rc.primarySessionId = sid
  rc.createdMainSession = true
  await rc.host.workspaces.attachSession(rc.workingDir, rc.workspaceName, sid)
  abortIfStopped(rc.scope, rc.cancelSignal)
  registerDreamManagedSession(rc, sid, rc.startedMs)
  rc.host.store.upsertDreamSession?.({
    sessionId: sid,
    botId: rc.bot.id,
    botName: rc.bot.name,
    workspaceName: rc.workspaceName,
    workingDir: rc.workingDir,
    agentPreset: rc.bot.agentPreset,
    ...(rc.bot.runtimeProfileId ? { runtimeProfileId: rc.bot.runtimeProfileId } : {}),
    ...(rc.resolvedModelLabel ? { model: rc.resolvedModelLabel } : {}),
    status: 'running',
    dateKey: rc.dateKey,
    processedCount: rc.prepared.selected.length,
    summary: runningSummary,
    createdAtMs: rc.startedMs,
    lastActivityMs: Date.now(),
  })
  rc.host.store.upsertDreamState({
    ...rc.prev,
    status: 'running',
    lastCheckedDateKey: rc.dateKey,
    lastSessionId: sid,
    lastProcessedCount: rc.sessionsProcessedCount,
    lastSummary: runningSummary,
    processedSessionIds: [...rc.processedIdsSoFar],
  })
}

async function executeIsolatedStageTurn(
  rc: DreamStageRunContext,
  params: {
    readonly stage: LarkDreamStageSession['stage']
    readonly label: string
    readonly sessionTitle: string
    readonly runningSummary: string
    readonly prompt: string
    readonly isPrimary: boolean
  },
): Promise<string> {
  abortIfStopped(rc.scope, rc.cancelSignal)
  const sid = params.isPrimary
    ? rc.mainSessionId
    : brandString<SessionId>(`session-${randomUUID()}`)
  rc.reminderTracker?.bindSessionId(sid)
  const stageStartMs = Date.now()
  const handle = await createDreamAgentHandle(rc, sid, params.sessionTitle)
  rc.scope.trackHandle(handle)
  rc.lastAttemptedStageSessionId = sid
  let reply = ''
  try {
    abortIfStopped(rc.scope, rc.cancelSignal)
    // Register every stage session (Stage 1/2/3) in `managed_sessions` so observability
    // attributes all Dreaming token usage to `trigger: 'dreaming'`.
    registerDreamManagedSession(rc, sid, stageStartMs)
    if (params.isPrimary) {
      await registerPrimaryDreamSession(rc, sid, params.runningSummary)
    } else {
      rc.host.store.upsertDreamState({
        ...omitDreamLastSessionId(rc.prev),
        status: 'running',
        lastCheckedDateKey: rc.dateKey,
        ...(rc.createdMainSession ? { lastSessionId: rc.primarySessionId } : {}),
        lastProcessedCount: rc.sessionsProcessedCount,
        lastSummary: params.runningSummary,
        processedSessionIds: [...rc.processedIdsSoFar],
      })
    }
    reply = await runControlledDreamTurn(rc, handle.agent, params.prompt)
  } finally {
    rc.scope.untrackHandle(handle)
    await handle.dispose().catch(() => {})
    if (!rc.scope.isShuttingDown()) {
      await archiveStageSessionOnce(rc, sid)
    }
  }
  abortIfStopped(rc.scope, rc.cancelSignal)
  rc.stageSessions.push({
    stage: params.stage,
    label: params.label,
    sessionId: sid,
    durationMs: Math.max(0, Date.now() - stageStartMs),
  })
  return reply
}

function markStage1BatchConsumed(
  rc: DreamStageRunContext,
  batchItems: readonly PreparedDigestItem[],
): void {
  abortIfStopped(rc.scope, rc.cancelSignal)
  const batchWatermarks: DreamSessionWatermark[] = []
  for (const item of batchItems) {
    for (const sid of item.foldedSessionIds) {
      rc.processedIdsSoFar.add(sid)
    }
    batchWatermarks.push(...item.watermarkUpdates)
  }
  if (!rc.flushedSkippedWatermarks) {
    rc.flushedSkippedWatermarks = true
    batchWatermarks.push(...rc.prepared.skippedWatermarkUpdates)
  }
  if (batchWatermarks.length > 0) {
    rc.host.store.upsertDreamSessionWatermarks?.(batchWatermarks)
  }
  rc.host.store.upsertDreamState({
    ...omitDreamLastSessionId(rc.prev),
    status: 'running',
    lastCheckedDateKey: rc.dateKey,
    ...(rc.createdMainSession ? { lastSessionId: rc.primarySessionId } : {}),
    lastProcessedCount: rc.sessionsProcessedCount,
    lastSummary: `正在执行 Dreaming（已处理 ${rc.sessionsProcessedCount}/${rc.prepared.selected.length} 个会话）…`,
    processedSessionIds: [...rc.processedIdsSoFar],
  })
}

async function runStage1Ingest(
  rc: DreamStageRunContext,
  batches: readonly PreparedDigestItem[][],
  runDeepStage: boolean,
): Promise<string | undefined> {
  const stage1Batches: readonly PreparedDigestItem[][] = batches.length > 0 ? batches : [[]]
  for (let idx = 0; idx < stage1Batches.length; idx += 1) {
    const checkNowMs = Date.now()
    if (idx > 0 && checkNowMs >= rc.stage1DeadlineMs) {
      const remaining = stage1Batches.slice(idx)
      rc.skippedStages.push(
        buildIngestCutoffSkip({
          remainingBatches: remaining.length,
          remainingSessions: remaining.reduce((sum, b) => sum + b.length, 0),
          elapsedMs: Math.max(0, checkNowMs - rc.startedMs),
          maxDurationMinutes: rc.budgetPlan.maxDurationMinutes,
          hitTotalDeadline: checkNowMs >= rc.deadlineMs,
        }),
      )
      break
    }

    const batchItems = stage1Batches[idx]!
    const isPrimaryStage1 = !runDeepStage && idx === stage1Batches.length - 1
    rc.lastDigestPath = writeDreamTranscriptDigest(rc.host, rc.bot.id, rc.dateKey, batchItems)
    const memoryMarkdownPath = rc.host.memory?.ensureMarkdownMirror(
      rc.bot.id,
      rc.currentLogicalNowMs(),
    )
    const activeMemoryCount = rc.host.memory?.countActiveForBot(rc.bot.id) ?? 0
    const batchPrompt = composeDreamExecutionPrompt({
      botId: rc.bot.id,
      botName: rc.bot.name,
      workingDir: rc.workingDir,
      ...(rc.prepared.activeWorkingDirs.length > 0
        ? { activeWorkingDirs: rc.prepared.activeWorkingDirs }
        : {}),
      currentDateIso: rc.dateKey,
      transcriptDigestPath: rc.lastDigestPath,
      ...(memoryMarkdownPath ? { memoryMarkdownPath, activeMemoryCount } : {}),
      sessionCount: batchItems.length,
      config: rc.bot.experimental.dreaming,
      proactive: rc.bot.experimental.proactive,
      ...(stage1Batches.length > 1
        ? { batchIndex: idx + 1, totalBatches: stage1Batches.length }
        : {}),
      stagedMode: rc.useStagedMode,
    })

    const preMutations = rc.mutationTracker?.totalMutations() ?? 0
    const batchLabel =
      stage1Batches.length > 1
        ? `阶段一 · 增量提炼 ${idx + 1}/${stage1Batches.length}`
        : '阶段一 · 增量提炼'
    const batchTitle =
      stage1Batches.length > 1
        ? `Dreaming · 阶段一 增量提炼 ${idx + 1}/${stage1Batches.length} (${rc.dateKey})`
        : `Dreaming · 阶段一 增量提炼 (${rc.dateKey})`
    const batchReply = await executeIsolatedStageTurn(rc, {
      stage: 'ingest',
      label: batchLabel,
      sessionTitle: batchTitle,
      runningSummary: `正在执行 Dreaming ${batchLabel}（${batchItems.length} 个会话）…`,
      prompt: batchPrompt,
      isPrimary: isPrimaryStage1,
    })

    const currentMutations = rc.mutationTracker?.totalMutations() ?? 0
    if (currentMutations === preMutations) {
      const writeFailure = detectDreamingMemoryWriteFailure(batchReply)
      if (writeFailure) {
        throw new Error(`记忆写入未完成：${writeFailure}`)
      }
    }

    rc.batchesCompleted += 1
    rc.sessionsProcessedCount += batchItems.length
    if (batchItems.length > 0) {
      markStage1BatchConsumed(rc, batchItems)
    }

    const trimmed = batchReply.trim()
    if (trimmed) {
      rc.stageSummaries.push(trimmed)
      rc.stage1NotesSections.push(
        stage1Batches.length > 1
          ? `## 第 ${idx + 1}/${stage1Batches.length} 批（${batchItems.length} 个会话）\n\n${trimmed}\n`
          : `## 增量阶段（${batchItems.length} 个会话）\n\n${trimmed}\n`,
      )
    }
  }

  return rc.stage1NotesSections.length > 0
    ? writeDreamStage1Notes(rc.host.dataDir, rc.bot.id, rc.dateKey, rc.stage1NotesSections)
    : undefined
}

async function runStage2DeepConsolidation(
  rc: DreamStageRunContext,
  stage1NotesPath: string | undefined,
): Promise<void> {
  const deepCheckMs = Date.now()
  if (deepCheckMs >= rc.deepDeadlineMs) {
    rc.skippedStages.push(
      buildStageCutoffSkip({
        stage: 'deep_consolidate',
        elapsedMs: Math.max(0, deepCheckMs - rc.startedMs),
        maxDurationMinutes: rc.budgetPlan.maxDurationMinutes,
        hitTotalDeadline: deepCheckMs >= rc.deadlineMs,
        proactiveReserveMinutes: rc.budgetPlan.proactiveReserveMinutes,
      }),
    )
    return
  }

  const refreshedNowMs = rc.currentLogicalNowMs()
  const memoryMarkdownPath = rc.host.memory?.ensureMarkdownMirror(rc.bot.id, refreshedNowMs)
  const allActive = rc.host.memory?.listAllActive(rc.bot.id) ?? []
  const ruleReport = rc.ruleReflectionDue
    ? writeDreamListenerRuleWeeklyReport(rc.host, rc.bot, refreshedNowMs)
    : undefined
  if (allActive.length === 0 && !ruleReport) return

  let auditPath: string | undefined
  if (allActive.length > 0) {
    const groupDirs = rc.host.store
      .listGroups(rc.bot.id)
      .map((g) => resolveEffectiveWorkingDir(rc.bot, g))
      .filter(Boolean)
    const repoSeedDirs = Array.from(new Set([...rc.activeDirs, rc.workingDir, ...groupDirs]))
    const auditRepos = discoverAuditGitRepos(repoSeedDirs, allActive)
    const defaultLookbackMs = refreshedNowMs - 7 * 24 * 60 * 60_000
    const sinceMs =
      rc.prev.lastDreamAtMs !== undefined
        ? Math.max(defaultLookbackMs, Math.min(rc.prev.lastDreamAtMs, refreshedNowMs - 24 * 60 * 60_000))
        : defaultLookbackMs
    const repoDiffs = await collectReposRemoteDiffs(auditRepos, sinceMs)
    abortIfStopped(rc.scope, rc.cancelSignal)
    auditPath = writeDreamMemoryAudit(rc.host.dataDir, rc.bot, allActive, refreshedNowMs, {
      repoDiffs,
      memorySoftLimit: rc.memorySoftLimit,
    })
  }

  const deepGuidanceMinutes = Math.max(1, Math.floor((rc.deepDeadlineMs - Date.now()) / 60_000))
  const deepPrompt = composeDreamDeepConsolidationPrompt({
    botId: rc.bot.id,
    botName: rc.bot.name,
    workingDir: rc.workingDir,
    ...(rc.prepared.activeWorkingDirs.length > 0
      ? { activeWorkingDirs: rc.prepared.activeWorkingDirs }
      : {}),
    currentDateIso: rc.dateKey,
    ...(memoryMarkdownPath ? { memoryMarkdownPath } : {}),
    ...(auditPath ? { memoryAuditPath: auditPath } : {}),
    ...(stage1NotesPath ? { stage1NotesPath } : {}),
    activeMemoryCount: allActive.length,
    memorySoftLimit: rc.memorySoftLimit,
    ...(ruleReport
      ? {
          listenerRuleReportPath: ruleReport.path,
          listenerRulesEvaluated: ruleReport.rulesEvaluated,
          listenerRuleDiagnosesCount: ruleReport.diagnoses.length,
        }
      : {}),
    stageBudgetMinutes: deepGuidanceMinutes,
    ...(rc.budgetPlan.proactiveReserveMinutes > 0
      ? { reservedForProactiveMinutes: rc.budgetPlan.proactiveReserveMinutes }
      : {}),
    config: rc.bot.experimental.dreaming,
  })
  const deepReply = await executeIsolatedStageTurn(rc, {
    stage: 'deep_consolidate',
    label: '阶段二 · 深度睡眠',
    sessionTitle: `Dreaming · 阶段二 深度睡眠 (${rc.dateKey})`,
    runningSummary: '正在执行 Dreaming 阶段二（远端代码验真与记忆压缩反思）…',
    prompt: deepPrompt,
    isPrimary: !rc.createdMainSession,
  })
  rc.deepConsolidated = true
  const trimmed = deepReply.trim()
  if (trimmed) rc.stageSummaries.push(trimmed)
  if (ruleReport) {
    rc.ruleReflectionRan = true
    rc.rulesEvaluated = ruleReport.rulesEvaluated
    rc.ruleSuggestionsCount = ruleReport.diagnoses.length
    rc.ruleReflectionSummary = extractRuleReflectionSummary(trimmed, ruleReport.diagnoses)
    appendDreamRuleReflectionOutcome(ruleReport.path, rc.dateKey, trimmed)
  }
}

async function runStage3ProactiveAudit(
  rc: DreamStageRunContext,
  stage1NotesPath: string | undefined,
): Promise<void> {
  const proactiveCheckMs = Date.now()
  if (proactiveCheckMs >= rc.deadlineMs) {
    rc.skippedStages.push(
      buildStageCutoffSkip({
        stage: 'proactive_audit',
        elapsedMs: Math.max(0, proactiveCheckMs - rc.startedMs),
        maxDurationMinutes: rc.budgetPlan.maxDurationMinutes,
        hitTotalDeadline: true,
        proactiveReserveMinutes: rc.budgetPlan.proactiveReserveMinutes,
      }),
    )
    return
  }

  const snapshotPath = await writeDreamOpenLoopsSnapshot(rc.host, {
    bot: rc.bot,
    dateKey: rc.dateKey,
    nowMs: rc.currentLogicalNowMs(),
    activeDirs: rc.activeDirs,
    preparedItems: rc.prepared.selected,
  })
  abortIfStopped(rc.scope, rc.cancelSignal)
  const nextMorningIso = computeNextWorkdayMorning(
    rc.now,
    rc.bot.experimental.proactive.quietHoursEnd,
    rc.bot.experimental.proactive.skipNonWorkdays,
  )
  const proactivePrompt = composeDreamProactivePrompt({
    botId: rc.bot.id,
    botName: rc.bot.name,
    workingDir: rc.workingDir,
    ...(rc.prepared.activeWorkingDirs.length > 0
      ? { activeWorkingDirs: rc.prepared.activeWorkingDirs }
      : {}),
    currentDateIso: rc.dateKey,
    nextWorkdayMorningIso: nextMorningIso,
    openLoopsSnapshotPath: snapshotPath,
    ...(stage1NotesPath ? { stage1NotesPath } : {}),
    ...(rc.lastDigestPath ? { transcriptDigestPath: rc.lastDigestPath } : {}),
    config: rc.bot.experimental.dreaming,
    proactive: rc.bot.experimental.proactive,
  })
  const proactiveReply = await executeIsolatedStageTurn(rc, {
    stage: 'proactive_audit',
    label: '阶段三 · 前瞻盘点',
    sessionTitle: `Dreaming · 阶段三 前瞻盘点 (${rc.dateKey})`,
    runningSummary: '正在执行 Dreaming 阶段三（未闭环盘点与提醒维护）…',
    prompt: proactivePrompt,
    isPrimary: !rc.createdMainSession,
  })
  rc.openLoopsAudited = true
  const trimmed = proactiveReply.trim()
  if (trimmed) rc.stageSummaries.push(trimmed)
}

async function finalizeDreamRunSuccess(
  rc: DreamStageRunContext,
  initialWorktreePaths: ReadonlySet<string>,
): Promise<LarkDreamRunState> {
  abortIfStopped(rc.scope, rc.cancelSignal)
  flushSkippedWatermarksIfNeeded(rc)
  if (!rc.createdMainSession && rc.stageSessions.length > 0) {
    const fallbackSid = brandString<SessionId>(
      rc.stageSessions[rc.stageSessions.length - 1]!.sessionId,
    )
    await registerPrimaryDreamSession(rc, fallbackSid, '已完成 Dreaming 整理')
    rc.host.store.markSessionArchived?.(fallbackSid)
  }

  const finalWorktrees = await inspectAllActiveWorktrees(rc.activeDirs)
  abortIfStopped(rc.scope, rc.cancelSignal)
  const worktreesCreated = finalWorktrees.filter(
    (w) => !initialWorktreePaths.has(w.worktreePath),
  ).length

  const finishedMs = Date.now()
  const durationMs = finishedMs - rc.startedMs
  const memoryStats = rc.mutationTracker?.snapshot()
  const totalMutations = rc.mutationTracker?.totalMutations() ?? 0
  const createdReminders = rc.reminderTracker?.createdItems() ?? []
  const updatedReminders = rc.reminderTracker?.updatedItems() ?? []
  const remindersCreated = createdReminders.length
  const remindersUpdated = updatedReminders.length

  const unconsumedSelectedCount = Math.max(0, rc.prepared.selected.length - rc.sessionsProcessedCount)
  const totalBacklogRemaining = rc.prepared.backlogRemaining + unconsumedSelectedCount

  const proactiveStats: LarkDreamProactiveStats = {
    batchesRun: Math.max(1, rc.batchesCompleted),
    backlogRemaining: totalBacklogRemaining,
    remindersCreated,
    ...(remindersUpdated > 0 ? { remindersUpdated } : {}),
    worktreesCreated,
    deepConsolidated: rc.deepConsolidated,
    openLoopsAudited: rc.openLoopsAudited,
    ...(rc.ruleReflectionRan
      ? {
          ruleReflectionRan: true,
          rulesEvaluated: rc.rulesEvaluated,
          ruleSuggestionsCount: rc.ruleSuggestionsCount,
          ...(rc.ruleReflectionSummary ? { ruleReflectionSummary: rc.ruleReflectionSummary } : {}),
        }
      : {}),
    maxDurationMinutes: rc.budgetPlan.maxDurationMinutes,
    ...(rc.stageSessions.length > 0 ? { stageSessions: rc.stageSessions } : {}),
    ...(rc.skippedStages.length > 0 ? { skippedStages: rc.skippedStages } : {}),
  }

  const uniqueSummaries = Array.from(
    new Set(rc.stageSummaries.map((s) => stripMarkdownForSummary(s)).filter(Boolean)),
  )
  const combinedReply = uniqueSummaries.join(' ')
  const cleanNote =
    combinedReply.length > MAX_DREAM_NOTE_CHARS
      ? `${combinedReply.slice(0, MAX_DREAM_NOTE_CHARS).trimEnd()}…`
      : combinedReply

  const hasAnyOutput =
    totalMutations > 0 ||
    remindersCreated > 0 ||
    remindersUpdated > 0 ||
    worktreesCreated > 0 ||
    rc.ruleReflectionRan
  const outcome: 'memory_updated' | 'no_change' = hasAnyOutput ? 'memory_updated' : 'no_change'
  const badgeParts = [
    formatMemoryStatsBadge(memoryStats),
    formatProactiveStatsBadge(proactiveStats),
  ].filter(Boolean)
  const descriptor =
    badgeParts.length > 0 ? badgeParts.join(' · ') : memoryStats ? '无新增变更' : ''
  const batchNote = proactiveStats.batchesRun > 1 ? `（${proactiveStats.batchesRun} 批）` : ''
  const headerLabel = descriptor
    ? `已整理 ${rc.sessionsProcessedCount} 个会话${batchNote}（${descriptor}）`
    : `已整理 ${rc.sessionsProcessedCount} 个会话${batchNote}`
  const summaryNote = cleanNote ? `${headerLabel} · ${cleanNote}` : headerLabel

  appendDreamJournalEntry(rc.host.dataDir, {
    bot: rc.bot,
    dateKey: rc.dateKey,
    finishedMs,
    durationMs,
    sessionsProcessed: rc.sessionsProcessedCount,
    ...(memoryStats ? { memoryStats } : {}),
    proactiveStats,
    createdReminders: createdReminders.map((r) => ({
      id: r.id,
      title: r.title,
      scheduledAt: r.scheduledAt,
    })),
    updatedReminders: updatedReminders.map((r) => ({
      id: r.id,
      title: r.title,
      scheduledAt: r.scheduledAt,
    })),
    stageSummaries: rc.stageSummaries,
  })

  rc.host.store.upsertDreamSession?.({
    sessionId: rc.primarySessionId,
    botId: rc.bot.id,
    botName: rc.bot.name,
    workspaceName: rc.workspaceName,
    workingDir: rc.workingDir,
    agentPreset: rc.bot.agentPreset,
    ...(rc.bot.runtimeProfileId ? { runtimeProfileId: rc.bot.runtimeProfileId } : {}),
    ...(rc.resolvedModelLabel ? { model: rc.resolvedModelLabel } : {}),
    status: 'succeeded',
    outcome,
    ...(memoryStats ? { memoryStats } : {}),
    proactiveStats,
    dateKey: rc.dateKey,
    processedCount: rc.sessionsProcessedCount,
    ...(cleanNote ? { summary: cleanNote } : {}),
    createdAtMs: rc.startedMs,
    lastActivityMs: finishedMs,
    durationMs,
  })

  const updated = rc.host.store.upsertDreamState({
    botId: rc.bot.id,
    status: 'succeeded',
    lastDreamAtMs: rc.now.getTime(),
    lastCheckedDateKey: rc.dateKey,
    ...(rc.ruleReflectionRan
      ? {
          lastRuleReflectionDateKey: rc.dateKey,
          lastRuleReflectionAtMs: rc.now.getTime(),
        }
      : {
          ...(rc.prev.lastRuleReflectionDateKey
            ? { lastRuleReflectionDateKey: rc.prev.lastRuleReflectionDateKey }
            : {}),
          ...(rc.prev.lastRuleReflectionAtMs !== undefined
            ? { lastRuleReflectionAtMs: rc.prev.lastRuleReflectionAtMs }
            : {}),
        }),
    lastSessionId: rc.primarySessionId,
    lastProcessedCount: rc.sessionsProcessedCount,
    lastSummary: summaryNote,
    processedSessionIds: [...rc.processedIdsSoFar],
    proactiveStats,
    backlogRemaining: totalBacklogRemaining,
  })

  rc.host.store.recordUsageEvent?.({
    id: `dream:${rc.primarySessionId}`,
    timestampMs: rc.startedMs,
    recordKind: 'proactive',
    botId: rc.bot.id,
    chatId: 'dream:internal',
    chatType: 'internal',
    sessionId: rc.primarySessionId,
    trigger: 'dreaming',
    agentPreset: rc.bot.agentPreset,
    ...(rc.resolvedModelLabel ? { model: rc.resolvedModelLabel } : {}),
    outcome: 'completed',
    latencyMs: durationMs,
  })

  rc.host.store.recordEvent({
    botId: rc.bot.id,
    sessionId: rc.primarySessionId,
    durationMs,
    kind: 'lifecycle',
    summary: `Dreaming 完成：${headerLabel}`,
  })
  return updated
}

async function handleDreamRunFailure(
  rc: DreamStageRunContext,
  err: unknown,
): Promise<LarkDreamRunState> {
  // Leave in-flight state as `running` during host reload/shutdown so startup
  // `recoverInterruptedDreamSessions()` reconciles it without writing to a closed DB.
  if (rc.scope.isShuttingDown(err)) {
    return buildShutdownRunState(rc)
  }

  const cancelled = isManualDreamCancel(rc.cancelSignal, err)
  const rawMsg = err instanceof Error ? err.message : String(err)
  const msg = cancelled ? '已手动取消' : rawMsg
  const finishedMs = Date.now()
  const memoryStats = rc.mutationTracker?.snapshot()
  const remindersCreated = rc.reminderTracker?.createdCount() ?? 0
  const remindersUpdated = rc.reminderTracker?.updatedCount() ?? 0
  const proactiveStats: LarkDreamProactiveStats = {
    batchesRun: rc.batchesCompleted,
    backlogRemaining:
      rc.prepared.backlogRemaining + Math.max(0, rc.prepared.selected.length - rc.sessionsProcessedCount),
    remindersCreated,
    ...(remindersUpdated > 0 ? { remindersUpdated } : {}),
    worktreesCreated: 0,
    deepConsolidated: rc.deepConsolidated,
    openLoopsAudited: rc.openLoopsAudited,
    maxDurationMinutes: rc.budgetPlan.maxDurationMinutes,
    ...(rc.stageSessions.length > 0 ? { stageSessions: rc.stageSessions } : {}),
    ...(rc.skippedStages.length > 0 ? { skippedStages: rc.skippedStages } : {}),
  }

  if (cancelled) {
    rc.host.ctx.logger.info(`[workmate] dreaming cancelled for "${rc.bot.name}"`)
  } else {
    rc.host.ctx.logger.error(`[workmate] dreaming failed for "${rc.bot.name}": ${msg}`)
  }

  const hasRealSession =
    rc.createdMainSession ||
    Boolean(rc.lastAttemptedStageSessionId) ||
    rc.stageSessions.length > 0
  const recordSessionId: SessionId = hasRealSession
    ? rc.createdMainSession
      ? rc.primarySessionId
      : rc.lastAttemptedStageSessionId ??
        brandString<SessionId>(rc.stageSessions[rc.stageSessions.length - 1]!.sessionId)
    : brandString<SessionId>(`${DREAM_NO_SESSION_PREFIX}${randomUUID()}`)

  if (rc.createdMainSession) {
    await archiveStageSessionOnce(rc, rc.primarySessionId)
    if (rc.scope.isShuttingDown()) {
      return buildShutdownRunState(rc)
    }
  } else if (rc.lastAttemptedStageSessionId) {
    await archiveStageSessionOnce(rc, rc.lastAttemptedStageSessionId)
    if (rc.scope.isShuttingDown()) {
      return buildShutdownRunState(rc)
    }
  }

  // Always record a failed `dream_sessions` entry for non-shutdown failures (including
  // launch-time errors, Stage 1 errors before primary session registration, and manual cancel).
  const modelLabel = rc.resolvedModelLabel ?? rc.effectiveModel
  rc.host.store.upsertDreamSession?.({
    sessionId: recordSessionId,
    botId: rc.bot.id,
    botName: rc.bot.name,
    workspaceName: rc.workspaceName,
    workingDir: rc.workingDir,
    agentPreset: rc.bot.agentPreset,
    ...(rc.bot.runtimeProfileId ? { runtimeProfileId: rc.bot.runtimeProfileId } : {}),
    ...(modelLabel ? { model: modelLabel } : {}),
    status: 'failed',
    outcome: 'failed',
    ...(memoryStats ? { memoryStats } : {}),
    proactiveStats,
    dateKey: rc.dateKey,
    processedCount: rc.sessionsProcessedCount,
    summary: msg,
    createdAtMs: rc.startedMs,
    lastActivityMs: finishedMs,
    durationMs: finishedMs - rc.startedMs,
  })

  const failedProcessedIds =
    rc.batchesCompleted > 0 ? [...rc.processedIdsSoFar] : rc.prev.processedSessionIds
  const failed = rc.host.store.upsertDreamState({
    ...omitDreamLastSessionId(rc.prev),
    status: 'failed',
    lastCheckedDateKey: rc.dateKey,
    ...(hasRealSession ? { lastSessionId: recordSessionId } : {}),
    lastSummary: cancelled ? '整理已取消' : `整理失败：${msg}`,
    processedSessionIds: failedProcessedIds,
    proactiveStats,
    backlogRemaining: proactiveStats.backlogRemaining,
  })
  rc.host.store.recordUsageEvent?.({
    id: `dream:${recordSessionId}`,
    timestampMs: rc.startedMs,
    recordKind: 'proactive',
    botId: rc.bot.id,
    chatId: 'dream:internal',
    chatType: 'internal',
    ...(hasRealSession ? { sessionId: recordSessionId } : {}),
    trigger: 'dreaming',
    agentPreset: rc.bot.agentPreset,
    ...(modelLabel ? { model: modelLabel } : {}),
    outcome: cancelled ? 'cancelled' : 'error',
    errorCode: cancelled ? 'dream_cancelled' : 'dream_error',
    latencyMs: finishedMs - rc.startedMs,
  })
  rc.host.store.recordEvent({
    botId: rc.bot.id,
    ...(hasRealSession ? { sessionId: recordSessionId } : {}),
    kind: cancelled ? 'lifecycle' : 'error',
    summary: cancelled ? 'Dreaming 已手动取消' : `Dreaming 失败：${msg}`,
  })
  return failed
}

export async function executeDreamingRun(input: DreamRunExecutionInput): Promise<LarkDreamRunState> {
  const {
    host,
    scope,
    activeDreamingSessions,
    cancelSignal,
    bot,
    prev,
    now,
    dateKey,
    explicitNow,
    force,
    prepared,
    ruleReflectionDue,
    maxRemindersPerRun,
    maxDurationMinutes,
    memorySoftLimit,
    deepConsolidationEnabled,
  } = input

  const startedMs = Date.now()
  const logicalStartMs = now.getTime()
  const currentLogicalNowMs = (): number =>
    explicitNow ? logicalStartMs + Math.max(0, Date.now() - startedMs) : Date.now()
  const workingDir = expandWorkingDir(bot.defaultWorkingDir) || bot.defaultWorkingDir
  const workspaceName =
    typeof host.store.resolveBotWorkspaceName === 'function'
      ? host.store.resolveBotWorkspaceName(bot)
      : resolveEffectiveWorkspaceName(bot)
  const cfg = bot.experimental.dreaming
  const effectiveModel = cfg.model?.trim() || bot.model
  const effectiveReasoningEffort = cfg.reasoningEffort?.trim() || bot.reasoningEffort

  const mainSessionId = brandString<SessionId>(`session-${randomUUID()}`)
  const mutationTracker = host.memory?.beginMutationTracker(bot.id)
  const reminderTracker = host.getReminders?.()?.beginDreamingReminderTracker(mainSessionId, {
    botId: bot.id,
    maxPerRun: maxRemindersPerRun,
  })

  const activeDirs =
    prepared.activeWorkingDirs.length > 0 ? prepared.activeWorkingDirs : [workingDir]
  const processedIdsSoFar = new Set(prev.processedSessionIds)
  for (const noiseId of prepared.skippedNoiseSessionIds) {
    processedIdsSoFar.add(noiseId)
  }

  const batches = splitPreparedIntoBatches(prepared.selected)
  const activeMemoryBefore = host.memory?.countActiveForBot(bot.id) ?? 0
  const runDeepStage =
    deepConsolidationEnabled &&
    ((Boolean(host.memory) && (activeMemoryBefore > 0 || prepared.selected.length > 0)) ||
      ruleReflectionDue)
  const runProactiveStage =
    (bot.experimental.proactive.remindersEnabled && maxRemindersPerRun > 0) ||
    bot.experimental.proactive.autoCodeEnabled
  const budgetPlan = computeDreamStageBudgetPlan({
    maxDurationMinutes,
    hasDeepStage: runDeepStage,
    hasProactiveStage: runProactiveStage,
  })
  const runStage1 = batches.length > 0 || !ruleReflectionDue || Boolean(force)

  let rc: DreamStageRunContext | undefined
  try {
    abortIfStopped(scope, cancelSignal)
    const initialWorktrees = await inspectAllActiveWorktrees(activeDirs)
    abortIfStopped(scope, cancelSignal)
    const initialWorktreePaths = new Set(initialWorktrees.map((w) => w.worktreePath))

    const launch = await host.runtimes.resolveAgentLaunch({
      agentPreset: bot.agentPreset,
      ...(bot.runtimeProfileId ? { runtimeProfileId: bot.runtimeProfileId } : {}),
      ...(bot.provider ? { explicitProvider: bot.provider } : {}),
      ...(effectiveModel ? { explicitModel: effectiveModel } : {}),
      ...(effectiveReasoningEffort ? { explicitReasoningEffort: effectiveReasoningEffort } : {}),
      requireNativeModel: true,
    })
    abortIfStopped(scope, cancelSignal)

    const concurrencyKey =
      typeof host.runtimes.resolveConcurrencyKey === 'function'
        ? host.runtimes.resolveConcurrencyKey(bot.agentPreset, bot.runtimeProfileId)
        : buildRuntimeConcurrencyKey(bot.agentPreset, bot.runtimeProfileId)

    rc = {
      host,
      scope,
      activeDreamingSessions,
      ...(cancelSignal ? { cancelSignal } : {}),
      bot,
      prev,
      now,
      dateKey,
      startedMs,
      currentLogicalNowMs,
      workingDir,
      workspaceName,
      activeDirs,
      prepared,
      ...(effectiveModel ? { effectiveModel } : {}),
      ...(launch.model ?? effectiveModel ? { resolvedModelLabel: launch.model ?? effectiveModel } : {}),
      launch,
      concurrencyKey,
      mainSessionId,
      ...(mutationTracker ? { mutationTracker } : {}),
      ...(reminderTracker ? { reminderTracker } : {}),
      budgetPlan,
      deadlineMs: startedMs + budgetPlan.totalBudgetMs,
      stage1DeadlineMs: startedMs + budgetPlan.stage1CutoffMs,
      deepDeadlineMs: startedMs + budgetPlan.deepStartCutoffMs,
      memorySoftLimit,
      ruleReflectionDue,
      useStagedMode: runDeepStage || runProactiveStage,
      processedIdsSoFar,
      stageSummaries: [],
      stage1NotesSections: [],
      stageSessions: [],
      skippedStages: [],
      archivedStageSessionIds: new Set<string>(),
      primarySessionId: mainSessionId,
      createdMainSession: false,
      flushedSkippedWatermarks: false,
      batchesCompleted: 0,
      sessionsProcessedCount: 0,
      deepConsolidated: false,
      openLoopsAudited: false,
      ruleReflectionRan: false,
      rulesEvaluated: 0,
      ruleSuggestionsCount: 0,
      ruleReflectionSummary: '',
      lastDigestPath: '',
    }

    const stage1NotesPath = runStage1
      ? await runStage1Ingest(rc, batches, runDeepStage)
      : undefined
    if (runDeepStage) {
      await runStage2DeepConsolidation(rc, stage1NotesPath)
    }
    if (runProactiveStage) {
      await runStage3ProactiveAudit(rc, stage1NotesPath)
    }
    return await finalizeDreamRunSuccess(rc, initialWorktreePaths)
  } catch (err) {
    if (!rc) {
      // Failure happened before `launch` resolved (e.g. shutdown or runtime launch error).
      rc = {
        host,
        scope,
        activeDreamingSessions,
        ...(cancelSignal ? { cancelSignal } : {}),
        bot,
        prev,
        now,
        dateKey,
        startedMs,
        currentLogicalNowMs,
        workingDir,
        workspaceName,
        activeDirs,
        prepared,
        ...(effectiveModel ? { effectiveModel } : {}),
        launch: undefined as unknown as ResolvedLaunch,
        concurrencyKey: '',
        mainSessionId,
        ...(mutationTracker ? { mutationTracker } : {}),
        ...(reminderTracker ? { reminderTracker } : {}),
        budgetPlan,
        deadlineMs: startedMs + budgetPlan.totalBudgetMs,
        stage1DeadlineMs: startedMs + budgetPlan.stage1CutoffMs,
        deepDeadlineMs: startedMs + budgetPlan.deepStartCutoffMs,
        memorySoftLimit,
        ruleReflectionDue,
        useStagedMode: runDeepStage || runProactiveStage,
        processedIdsSoFar,
        stageSummaries: [],
        stage1NotesSections: [],
        stageSessions: [],
        skippedStages: [],
        archivedStageSessionIds: new Set<string>(),
        primarySessionId: mainSessionId,
        createdMainSession: false,
        flushedSkippedWatermarks: false,
        batchesCompleted: 0,
        sessionsProcessedCount: 0,
        deepConsolidated: false,
        openLoopsAudited: false,
        ruleReflectionRan: false,
        rulesEvaluated: 0,
        ruleSuggestionsCount: 0,
        ruleReflectionSummary: '',
        lastDigestPath: '',
      }
    }
    return await handleDreamRunFailure(rc, err)
  } finally {
    mutationTracker?.dispose()
    reminderTracker?.dispose()
    cleanupDreamingArtifactsDir(host.dataDir, bot.id)
    if (!scope.isShuttingDown()) {
      try {
        const nowMs = Date.now()
        const prunedHistory = host.store.pruneHistoricalMemories?.(90, nowMs) ?? 0
        if (prunedHistory === 0) {
          host.store.optimizeMemoryFts?.()
        }
        host.store.pruneManagedSessions?.(nowMs)
        host.store.purgeExpiredPendingAuthMeta?.(nowMs)
        host.store.pruneExpiredSessionDirs?.({
          activeSessionIds: new Set(activeDreamingSessions.keys()),
          nowMs,
        })
        host.store.ensureIncrementalAutoVacuumIfNeeded?.()
      } catch (err) {
        host.ctx.logger.warn(
          `[workmate] off-peak storage maintenance failed for bot ${bot.id}: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
  }
}
