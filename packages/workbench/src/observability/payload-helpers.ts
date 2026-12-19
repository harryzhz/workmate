import type { LarkBotConfig } from '@workmate/channel-lark'
import type {
  ObservabilityBotRow,
  ObservabilityListenerReflection,
  ObservabilityMemoryInsightDetail,
  ObservabilityPayload,
  ObservabilityProactiveAutomationDetail,
  ObservabilityRecentDreamItem,
  ObservabilityTriggerBreakdown,
} from '../observability-types.js'
import type { SplitBrainAlert } from '../split-brain-detector.js'
import {
  formatChatDisplayName,
  isInternalChatId,
  isReadableChatName,
} from '../storage/chat-target-resolver.js'
import {
  calcDeltaPct,
  calcPercentiles,
  P2P_CHAT_FILTER_VALUE,
  type ObservabilityRepoAggregate,
} from '../storage/observability-repo.js'
import type { LarkBridgeStore } from '../store.js'
import type {
  LarkAuditEvent,
  LarkDreamSession,
  LarkSessionBinding,
} from '../types.js'

export interface ActiveBindingIndex {
  readonly byBot: ReadonlyMap<string, number>
  readonly byChat: ReadonlyMap<string, number>
  readonly byBotChat: ReadonlyMap<string, ReadonlyMap<string, number>>
}

export interface PayloadFilters {
  readonly botId: string
  readonly chatId: string
  readonly senderId: string
}

export function calcPctRate(numerator: number, denominator: number, zeroFallback = 0): number {
  return denominator > 0 ? Math.round((numerator / denominator) * 1000) / 10 : zeroFallback
}

export function indexActiveBindings(bindings: readonly LarkSessionBinding[]): ActiveBindingIndex {
  const byBot = new Map<string, number>()
  const byChat = new Map<string, number>()
  const byBotChat = new Map<string, Map<string, number>>()
  for (const b of bindings) {
    byBot.set(b.botId, (byBot.get(b.botId) ?? 0) + 1)
    byChat.set(b.chatId, (byChat.get(b.chatId) ?? 0) + 1)
    let chatCounts = byBotChat.get(b.botId)
    if (!chatCounts) {
      chatCounts = new Map<string, number>()
      byBotChat.set(b.botId, chatCounts)
    }
    chatCounts.set(b.chatId, (chatCounts.get(b.chatId) ?? 0) + 1)
  }
  return { byBot, byChat, byBotChat }
}

export function countFilteredBindings(
  bindings: readonly LarkSessionBinding[],
  filters: PayloadFilters,
  matchedSessionIds: ReadonlySet<string>,
): number {
  let count = 0
  for (const b of bindings) {
    if (filters.botId && b.botId !== filters.botId) continue
    if (filters.chatId === P2P_CHAT_FILTER_VALUE) {
      if (!(b.chatType === 'p2p' || b.trigger === 'p2p')) continue
    } else if (filters.chatId && b.chatId !== filters.chatId) {
      continue
    }
    if (filters.senderId && !matchedSessionIds.has(b.sessionId) && b.userOpenId !== filters.senderId) {
      continue
    }
    count += 1
  }
  return count
}

export function resolveLatestListenerReflection(
  dreamSessions: readonly LarkDreamSession[],
  botId: string,
  botsById: ReadonlyMap<string, { readonly name: string }>,
): ObservabilityListenerReflection | undefined {
  for (const ds of dreamSessions) {
    if (ds.status !== 'succeeded') continue
    if (botId && ds.botId !== botId) continue
    if (!ds.proactiveStats?.ruleReflectionRan) continue
    const summary = ds.proactiveStats.ruleReflectionSummary?.trim() || ds.summary?.trim() || ''
    if (!summary) continue
    return {
      botId: ds.botId,
      botName: ds.botName || botsById.get(ds.botId)?.name || ds.botId,
      dateKey: ds.dateKey,
      sessionId: ds.sessionId,
      evaluatedRules: ds.proactiveStats.rulesEvaluated ?? 0,
      suggestionsCount: ds.proactiveStats.ruleSuggestionsCount ?? 0,
      summary,
      generatedAtMs: ds.lastActivityMs,
    }
  }
  return undefined
}

export function aggregateDreamWindow(params: {
  readonly dreamSessions: readonly LarkDreamSession[]
  readonly botId: string
  readonly fromMs: number
  readonly toMs: number
  readonly botsById: ReadonlyMap<string, { readonly name: string }>
}): {
  readonly dreamInWindow: ObservabilityProactiveAutomationDetail['dreamInWindow']
  readonly recentDreams: ObservabilityRecentDreamItem[]
} {
  const { dreamSessions, botId, fromMs, toMs, botsById } = params
  let runs = 0
  let succeeded = 0
  let failed = 0
  let memoryUpdated = 0
  let noChange = 0
  let processedSessions = 0
  let createdMemories = 0
  let updatedMemories = 0
  let supersededMemories = 0
  let verifiedMemories = 0
  const recentDreams: ObservabilityRecentDreamItem[] = []

  for (const ds of dreamSessions) {
    if (botId && ds.botId !== botId) continue
    const ts = ds.lastActivityMs || ds.createdAtMs
    if (ts >= fromMs && ts < toMs) {
      runs += 1
      if (ds.status === 'succeeded') succeeded += 1
      else if (ds.status === 'failed') failed += 1
      if (ds.outcome === 'memory_updated') memoryUpdated += 1
      else if (ds.outcome === 'no_change') noChange += 1
      processedSessions += ds.processedCount || 0
      createdMemories += ds.memoryStats?.created ?? 0
      updatedMemories += ds.memoryStats?.updated ?? 0
      supersededMemories += ds.memoryStats?.superseded ?? 0
      verifiedMemories += ds.memoryStats?.verified ?? 0
    }
    if (recentDreams.length < 6) {
      recentDreams.push({
        sessionId: ds.sessionId,
        botId: ds.botId,
        botName: ds.botName || botsById.get(ds.botId)?.name || ds.botId,
        dateKey: ds.dateKey,
        status: ds.status,
        ...(ds.outcome ? { outcome: ds.outcome } : {}),
        processedCount: ds.processedCount || 0,
        ...(ds.durationMs !== undefined ? { durationMs: ds.durationMs } : {}),
        createdMemories: ds.memoryStats?.created ?? 0,
        updatedMemories: ds.memoryStats?.updated ?? 0,
        supersededMemories: ds.memoryStats?.superseded ?? 0,
        verifiedMemories: ds.memoryStats?.verified ?? 0,
        ...(ds.summary?.trim() ? { summary: ds.summary.trim() } : {}),
        lastActivityMs: ds.lastActivityMs,
      })
    }
  }

  return {
    dreamInWindow: {
      runs,
      succeeded,
      failed,
      memoryUpdated,
      noChange,
      processedSessions,
      createdMemories,
      updatedMemories,
      supersededMemories,
      verifiedMemories,
    },
    recentDreams,
  }
}

export function formatRecentErrorEvent(
  store: LarkBridgeStore,
  e: LarkAuditEvent,
  botsById: ReadonlyMap<string, LarkBotConfig>,
): LarkAuditEvent {
  const bot = botsById.get(e.botId)
  const botDisplay = e.botName?.trim() || bot?.name || e.botId
  let nextChatName = e.chatName
  if (e.chatId) {
    if (isInternalChatId(e.chatId)) {
      nextChatName = e.chatId.startsWith('dream:') ? 'Auto-Dream' : '系统任务'
    } else if (!isReadableChatName(e.chatName, e.chatId)) {
      const resolved = store.resolveChatTarget?.(e.botId, e.chatId)
      nextChatName = resolved ? formatChatDisplayName(resolved) : '未命名群聊'
    }
  }
  const nextSummary = /\bcli_[a-zA-Z0-9_-]+\b/.test(e.summary)
    ? e.summary.replace(/\bcli_[a-zA-Z0-9_-]+\b/g, botDisplay)
    : e.summary
  if (nextChatName === e.chatName && nextSummary === e.summary) return e
  return {
    ...e,
    ...(nextChatName ? { chatName: nextChatName } : {}),
    summary: nextSummary,
  }
}

export function buildProactiveDetails(params: {
  readonly store: LarkBridgeStore
  readonly botId: string
  readonly fromMs: number
  readonly toMs: number
  readonly botsById: ReadonlyMap<string, { readonly name: string }>
  readonly triggers: readonly ObservabilityTriggerBreakdown[]
  readonly dreamSessions: readonly LarkDreamSession[]
  readonly memoryDetailRaw: ReturnType<LarkBridgeStore['getMemoryObservabilityDetail']>
  readonly delegationReminders: number
  readonly archivedRemindersInWindow: number
}): {
  readonly memoryDetail: ObservabilityMemoryInsightDetail
  readonly automationDetail: ObservabilityProactiveAutomationDetail
} {
  const {
    store,
    botId,
    fromMs,
    toMs,
    botsById,
    triggers,
    dreamSessions,
    memoryDetailRaw,
    delegationReminders,
    archivedRemindersInWindow,
  } = params

  const memoryDetail: ObservabilityMemoryInsightDetail = {
    supersededCount: memoryDetailRaw.supersededCount,
    archivedCount: memoryDetailRaw.archivedCount,
    createdInWindow: memoryDetailRaw.createdInWindow,
    updatedInWindow: memoryDetailRaw.updatedInWindow,
    recalledEntriesCount: memoryDetailRaw.recalledEntriesCount,
    recalledInWindowCount: memoryDetailRaw.recalledInWindowCount,
    recallCoveragePct: memoryDetailRaw.recallCoveragePct,
    byType: memoryDetailRaw.byType,
    byScope: memoryDetailRaw.byScope,
    topRecalled: memoryDetailRaw.topRecalled.map((item) => ({
      ...item,
      botName: botsById.get(item.botId)?.name ?? item.botId,
    })),
  }

  const scheduleBindings = store.listScheduleBindings().filter((s) => {
    if (!botId) return true
    return s.targets.some((t) => t.botId === botId)
  })
  const activeSchedules = scheduleBindings.filter((s) => s.enabled).length
  const pausedSchedules = scheduleBindings.length - activeSchedules
  const triggerTokens = (name: string) =>
    triggers.find((t) => t.trigger === name)?.totalTokens ?? 0
  const { dreamInWindow, recentDreams } = aggregateDreamWindow({
    dreamSessions,
    botId,
    fromMs,
    toMs,
    botsById,
  })

  return {
    memoryDetail,
    automationDetail: {
      activeSchedules,
      pausedSchedules,
      scheduleTokens: triggerTokens('schedule'),
      reminderTokens: triggerTokens('reminder'),
      dreamTokens: triggerTokens('dreaming'),
      delegationReminders,
      archivedRemindersInWindow,
      dreamInWindow,
      recentDreams,
    },
  }
}

export function buildConnectionsMetrics(
  allBotRows: readonly ObservabilityBotRow[],
  splitBrains: readonly SplitBrainAlert[],
): ObservabilityPayload['technical']['connections'] {
  const enabledBots = allBotRows.filter((b) => b.enabled)
  const onlineBots = enabledBots.filter((b) => b.connected).length
  const ackP50Values = allBotRows.filter((b) => b.ackSamples > 0).map((b) => b.ackP50Ms)
  const avgAckP50Ms =
    ackP50Values.length > 0
      ? Math.round(ackP50Values.reduce((a, b) => a + b, 0) / ackP50Values.length)
      : 0
  const maxAckP95Ms = allBotRows.reduce((max, b) => Math.max(max, b.ackP95Ms), 0)
  const totalSdkErrors = allBotRows.reduce((sum, b) => sum + b.sdkErrorCount, 0)

  return {
    onlineBots,
    enabledBots: enabledBots.length,
    totalBots: allBotRows.length,
    avgAckP50Ms,
    maxAckP95Ms,
    totalSdkErrors,
    splitBrainCount: splitBrains.length,
    bots: allBotRows,
  }
}

export function buildLatencyMetrics(
  agg: ObservabilityRepoAggregate,
): ObservabilityPayload['technical']['latency'] {
  const cur = agg.current
  const prev = agg.previous
  const curLat = calcPercentiles(cur.latencies)
  const prevLat = calcPercentiles(prev.latencies)
  const curQueueLat = calcPercentiles(cur.queueWaitLatencies)
  const curExecLat = calcPercentiles(cur.execLatencies)
  const curProactiveLat = calcPercentiles(cur.proactiveLatencies)

  return {
    samples: curLat.samples,
    avgMs: curLat.avgMs,
    p50Ms: curLat.p50Ms,
    p75Ms: curLat.p75Ms,
    p95Ms: curLat.p95Ms,
    p99Ms: curLat.p99Ms,
    maxMs: curLat.maxMs,
    deltaP95Pct: calcDeltaPct(curLat.p95Ms, prevLat.p95Ms),
    histogram: agg.latencyHistogram,
    breakdown: {
      queueWait: {
        samples: curQueueLat.samples,
        queuedCount: cur.queuedTurnCount,
        avgMs: curQueueLat.avgMs,
        p95Ms: curQueueLat.p95Ms,
        maxMs: curQueueLat.maxMs,
      },
      exec: {
        samples: curExecLat.samples,
        avgMs: curExecLat.avgMs,
        p95Ms: curExecLat.p95Ms,
        maxMs: curExecLat.maxMs,
      },
      proactive: {
        samples: curProactiveLat.samples,
        avgMs: curProactiveLat.avgMs,
        p95Ms: curProactiveLat.p95Ms,
        maxMs: curProactiveLat.maxMs,
      },
    },
  }
}
