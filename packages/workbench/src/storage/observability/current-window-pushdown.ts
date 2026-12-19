import { buildGroupKey } from '@workmate/channel-lark'
import type {
  ObservabilityAgentBreakdown,
  ObservabilityChatRow,
  ObservabilityErrorBreakdown,
  ObservabilityListenerSummary,
  ObservabilityModelBreakdown,
  ObservabilityRankModelSummary,
  ObservabilitySenderBotSummary,
  ObservabilitySenderFilterOption,
  ObservabilitySenderRow,
  ObservabilitySeriesPoint,
  ObservabilityTriggerBreakdown,
  TelemetrySenderProfileRecord,
} from '../../observability-types.js'
import {
  buildCrossBotGroupNameIndex,
  formatChatDisplayName,
  isInternalChatId,
  isReadableChatName,
  type ChatTargetResolver,
} from '../chat-target-resolver.js'
import type { ConfigRepo } from '../config-repo.js'
import type { BridgeDatabase } from '../database.js'
import { buildHeatmapFromBuckets, type ObservabilityHeatmapResult } from './breakdowns.js'
import {
  queryErrorBreakdownSql,
  queryHeatmapFromHourlyRollups,
  queryListenerSummarySql,
  querySeriesBucketsSql,
  queryUnfilteredSenderAggRows,
  queryWideAggRows,
  resolveSqlSenderFilter,
  streamLatencyRows,
  streamSessionDimRows,
  type SeriesBucketSqlRow,
  type UnfilteredSenderAggRow,
  type WideAggRow,
} from './current-window-queries.js'
import {
  collectManagedBotSenderIds,
  createSenderIdentityResolver,
  isManagedPeerBotSender,
  isReadableSenderName,
  type ResolvedSenderIdentity,
  type SenderIdentityResolver,
  type SenderRowSeed,
} from './sender-identity.js'
import {
  fetchDistinctSenderSeedsInRange,
  fetchHeatmapQuarterHourBuckets,
  type SqlSenderFilter,
} from './sql-pushdown.js'
import {
  alignWindowEnd,
  calcPercentiles,
  emptyWindowTotals,
  finalizeTopModels,
  formatBucketLabel,
  resolveWindowSpec,
  TRIAGE_AGENT_KEY,
  UNATTRIBUTED_AGENT_KEY,
  type WindowSpec,
  type WindowTotals,
} from './window-totals.js'

export { resolveSqlSenderFilter }

export interface CurrentWindowPushdownInput {
  readonly db: BridgeDatabase
  readonly config: ConfigRepo
  readonly targetResolver?: ChatTargetResolver
  readonly spec: WindowSpec
  readonly fromMs: number
  readonly toMs: number
  readonly prevFromMs: number
  readonly nowMs: number
  readonly botId: string
  readonly chatId: string
  readonly senderId: string
  readonly profiles: readonly TelemetrySenderProfileRecord[]
  readonly bots: ReturnType<ConfigRepo['listBots']>
  readonly managedBotSenderIds?: ReadonlySet<string>
}

export interface CurrentWindowPushdownBotStats {
  readonly sessions: number
  readonly inbound: number
  readonly replied: number
  readonly silentSkipped: number
  readonly errors: number
  readonly totalTokens: number
  readonly inputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly outputTokens: number
  readonly promptTokens: number
  readonly topModels: readonly ObservabilityRankModelSummary[]
  readonly latencies: number[]
}

export interface CurrentWindowPushdownResult {
  readonly current: WindowTotals
  readonly series: readonly ObservabilitySeriesPoint[]
  readonly models: readonly ObservabilityModelBreakdown[]
  readonly agents: readonly ObservabilityAgentBreakdown[]
  readonly triggers: readonly ObservabilityTriggerBreakdown[]
  readonly listeners: ObservabilityListenerSummary
  readonly errors: readonly ObservabilityErrorBreakdown[]
  readonly heatmap: ObservabilityHeatmapResult
  readonly botStats: ReadonlyMap<string, CurrentWindowPushdownBotStats>
  readonly chatRanking: readonly ObservabilityChatRow[]
  readonly senderRanking: readonly ObservabilitySenderRow[]
  readonly senderFilterOptions: readonly ObservabilitySenderFilterOption[]
  readonly unresolvedSenderChats: ReadonlyArray<{ readonly botId: string; readonly chatId: string }>
  readonly senderResolver: SenderIdentityResolver
  readonly senderFilter?: SqlSenderFilter
}

interface TopModelTokenAcc {
  model: string
  agentPreset: string
  totalTokens: number
}

interface ModelAcc {
  model: string
  providerWeights: Map<string, number>
  agentWeights: Map<string, number>
  steps: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  totalTokens: number
}

interface AgentAcc {
  agentKey: string
  sessions: Set<string>
  steps: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  totalTokens: number
  modelTokens: Map<string, { model: string; totalTokens: number }>
}

interface TriggerAcc {
  count: number
  sessions: Set<string>
  replied: number
  silentSkipped: number
  errors: number
  totalTokens: number
}

interface BotStatsAcc {
  sessions: Set<string>
  inbound: number
  replied: number
  silentSkipped: number
  errors: number
  totalTokens: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  promptTokens: number
  modelTokens: Map<string, TopModelTokenAcc>
  latencies: number[]
}

interface ChatAcc {
  botId: string
  botIds: Set<string>
  botTokens: Map<string, number>
  botActivity: Map<string, number>
  chatId: string
  chatType: 'group' | 'p2p' | 'internal'
  peerName: string
  sessions: Set<string>
  inbound: number
  replied: number
  errors: number
  totalTokens: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  promptTokens: number
  modelTokens: Map<string, TopModelTokenAcc>
  latencySum: number
  latencyCount: number
  lastActiveMs: number
}

interface SenderAcc {
  senderId: string
  senderName: string
  senderType: 'user' | 'bot'
  avatarUrl: string
  sessions: Set<string>
  chats: Set<string>
  inbound: number
  replied: number
  silentSkipped: number
  errors: number
  llmSteps: number
  totalTokens: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  promptTokens: number
  modelTokens: Map<string, TopModelTokenAcc>
  botTokens: Map<string, { botId: string; botName: string; totalTokens: number }>
  latencySum: number
  latencyCount: number
  lastActiveMs: number
}

interface SenderFilterAcc {
  senderId: string
  senderName: string
  senderType: 'user' | 'bot'
  avatarUrl: string
  botIds: Set<string>
  totalTokens: number
  activity: number
}

interface PushdownSenderScope {
  readonly prevSenderSeeds: readonly SenderRowSeed[]
  readonly wideRows: readonly WideAggRow[]
  readonly unfilteredSenderRows: readonly (WideAggRow | UnfilteredSenderAggRow)[]
  readonly senderResolver: SenderIdentityResolver
  readonly senderFilter?: SqlSenderFilter
}

interface ChatResolutionContext {
  readonly botsById: ReadonlyMap<string, ReturnType<ConfigRepo['listBots']>[number]>
  readonly groupsByKey: ReadonlyMap<string, ReturnType<ConfigRepo['listGroups']>[number]>
  readonly discovered: ReturnType<ConfigRepo['getDiscoveredChats']>
  readonly groupNameByChatId: ReadonlyMap<string, string>
}

interface PushdownAccumulators {
  readonly current: WindowTotals
  readonly modelsMap: Map<string, ModelAcc>
  readonly agentsMap: Map<string, AgentAcc>
  readonly triggersMap: Map<string, TriggerAcc>
  readonly botStatsAcc: Map<string, BotStatsAcc>
  readonly chatAcc: Map<string, ChatAcc>
  readonly senderAcc: Map<string, SenderAcc>
  triggerGrandCount: number
  triggerGrandTokens: number
  hasDirectListenerSteps: boolean
  hasListenerActivity: boolean
  hasErrorRows: boolean
}

interface WideRowMetrics {
  readonly cnt: number
  readonly nonMarkerCnt: number
  readonly llmSteps: number
  readonly nonMarkerLlmSteps: number
  readonly inTok: number
  readonly outTok: number
  readonly crTok: number
  readonly cwTok: number
  readonly rTok: number
  readonly rawTot: number
  readonly effTot: number
  readonly toolCalls: number
  readonly toolErrors: number
  readonly modelWeight: number
  readonly turnLatSum: number
  readonly turnLatCnt: number
  readonly maxTs: number
  readonly kind: string
  readonly outcome: string
  readonly agentKey: string
}

function resolveAgentKeyFromCols(recordKind: string, trigger: string, agentPreset: string): string {
  if (recordKind === 'triage' || trigger.trim() === 'triage') {
    return TRIAGE_AGENT_KEY
  }
  return agentPreset.trim()
}

function addTopModelSummary(
  target: Map<string, TopModelTokenAcc>,
  modelRaw: string,
  agentKey: string,
  tokens: number,
): void {
  if (tokens <= 0) return
  const model = modelRaw.trim()
  if (!model) return
  const key = model.toLowerCase()
  const existing = target.get(key)
  if (existing) {
    existing.totalTokens += tokens
    if (!existing.agentPreset && agentKey) {
      existing.agentPreset = agentKey
    }
  } else {
    target.set(key, { model, agentPreset: agentKey, totalTokens: tokens })
  }
}

function calcRatioPct(numerator: number, denominator: number): number {
  return denominator > 0 ? Math.round((numerator / denominator) * 1000) / 10 : 0
}

function hasAnyUnresolvedSender(
  rows: readonly WideAggRow[],
  senderResolver: SenderIdentityResolver,
): boolean {
  for (const row of rows) {
    if (!row.sender_id && !row.sender_name) continue
    const resolved = senderResolver.resolve(row)
    if (resolved && !resolved.hasReadableName) return true
  }
  return false
}

function resolvePushdownSenderScope(
  input: CurrentWindowPushdownInput,
  preferTableScan: boolean,
): PushdownSenderScope {
  const { db, fromMs, toMs, prevFromMs, botId, chatId, senderId, profiles, bots } = input
  if (senderId) {
    const prevSenderSeeds = fetchDistinctSenderSeedsInRange(db, prevFromMs, fromMs, botId, chatId)
    const curSenderSeeds = fetchDistinctSenderSeedsInRange(db, fromMs, toMs, botId, chatId)
    const unfilteredSenderRows = queryUnfilteredSenderAggRows(
      db,
      fromMs,
      toMs,
      botId,
      chatId,
      preferTableScan,
    )
    const allSeeds: SenderRowSeed[] =
      prevSenderSeeds.length > 0 ? [...prevSenderSeeds, ...curSenderSeeds] : curSenderSeeds
    const senderResolver = createSenderIdentityResolver(profiles, bots, allSeeds)
    const senderFilter = resolveSqlSenderFilter(senderId, allSeeds, senderResolver)
    const wideRows = queryWideAggRows(db, fromMs, toMs, botId, chatId, senderFilter, false)
    return { prevSenderSeeds, wideRows, unfilteredSenderRows, senderResolver, senderFilter }
  }

  const wideRows = queryWideAggRows(db, fromMs, toMs, botId, chatId, undefined, preferTableScan)
  let senderResolver = createSenderIdentityResolver(profiles, bots, wideRows)
  let prevSenderSeeds: SenderRowSeed[] = []
  // Only scan previous-window sender seeds if any current-window sender lacks a readable name
  if (hasAnyUnresolvedSender(wideRows, senderResolver)) {
    prevSenderSeeds = fetchDistinctSenderSeedsInRange(db, prevFromMs, fromMs, botId, chatId)
    if (prevSenderSeeds.length > 0) {
      senderResolver = createSenderIdentityResolver(profiles, bots, [
        ...prevSenderSeeds,
        ...wideRows,
      ])
    }
  }
  return { prevSenderSeeds, wideRows, unfilteredSenderRows: wideRows, senderResolver }
}

function recordUnresolvedSenderChat(
  row: WideAggRow | UnfilteredSenderAggRow,
  resolved: ResolvedSenderIdentity,
  seen: Set<string>,
  target: Array<{ readonly botId: string; readonly chatId: string }>,
): void {
  if (resolved.hasReadableName || target.length >= 16) return
  if (!row.bot_id || row.bot_id === 'system' || !row.chat_id) return
  if (row.chat_type === 'p2p' || row.chat_type === 'internal' || row.chat_id.startsWith('dream:')) {
    return
  }
  const chatKey = buildGroupKey(row.bot_id, row.chat_id)
  if (seen.has(chatKey)) return
  seen.add(chatKey)
  target.push({ botId: row.bot_id, chatId: row.chat_id })
}

function appendSelectedSenderFallback(
  senderFilterById: Map<string, SenderFilterAcc>,
  senderId: string,
  prevSenderSeeds: readonly SenderRowSeed[],
  senderResolver: SenderIdentityResolver,
): void {
  let fallback: ResolvedSenderIdentity | null = null
  const matchedBots = new Set<string>()
  for (const seed of prevSenderSeeds) {
    const resolved = senderResolver.resolve(seed)
    if (resolved?.senderId !== senderId) continue
    fallback = resolved
    if (seed.bot_id && seed.bot_id !== 'system') matchedBots.add(seed.bot_id)
  }
  fallback ??= senderResolver.resolveKnownById(senderId)
  if (!fallback) return
  senderFilterById.set(fallback.senderId, {
    senderId: fallback.senderId,
    senderName: fallback.senderName,
    senderType: fallback.senderType,
    avatarUrl: fallback.avatarUrl,
    botIds: matchedBots,
    totalTokens: 0,
    activity: 0,
  })
}

function collectSenderFilterOptions(
  unfilteredSenderRows: readonly (WideAggRow | UnfilteredSenderAggRow)[],
  prevSenderSeeds: readonly SenderRowSeed[],
  senderResolver: SenderIdentityResolver,
  senderId: string,
): {
  readonly senderFilterOptions: readonly ObservabilitySenderFilterOption[]
  readonly unresolvedSenderChats: ReadonlyArray<{ readonly botId: string; readonly chatId: string }>
} {
  const unresolvedChatSeen = new Set<string>()
  const unresolvedSenderChats: Array<{ readonly botId: string; readonly chatId: string }> = []
  const senderFilterById = new Map<string, SenderFilterAcc>()

  for (const row of unfilteredSenderRows) {
    const resolved = senderResolver.resolve(row)
    if (!resolved) continue
    recordUnresolvedSenderChat(row, resolved, unresolvedChatSeen, unresolvedSenderChats)

    const cur = senderFilterById.get(resolved.senderId) ?? {
      senderId: resolved.senderId,
      senderName: resolved.senderName,
      senderType: resolved.senderType,
      avatarUrl: resolved.avatarUrl,
      botIds: new Set<string>(),
      totalTokens: 0,
      activity: 0,
    }
    if (!cur.avatarUrl && resolved.avatarUrl) cur.avatarUrl = resolved.avatarUrl
    if (resolved.senderType === 'bot') cur.senderType = 'bot'
    if (resolved.hasReadableName && !isReadableSenderName(cur.senderName, cur.senderId)) {
      cur.senderName = resolved.senderName
    }
    if (row.bot_id && row.bot_id !== 'system') cur.botIds.add(row.bot_id)
    cur.totalTokens += Number(row.raw_total_tokens) || 0
    if (
      row.record_kind === 'inbound' ||
      row.record_kind === 'turn' ||
      row.record_kind === 'triage'
    ) {
      cur.activity += Number(row.row_cnt) || 0
    }
    senderFilterById.set(resolved.senderId, cur)
  }

  if (senderId && !senderFilterById.has(senderId)) {
    appendSelectedSenderFallback(senderFilterById, senderId, prevSenderSeeds, senderResolver)
  }

  const senderFilterOptions: ObservabilitySenderFilterOption[] = [...senderFilterById.values()]
    .sort(
      (a, b) =>
        b.totalTokens - a.totalTokens ||
        b.activity - a.activity ||
        a.senderName.localeCompare(b.senderName, 'zh-CN'),
    )
    .slice(0, 60)
    .map((item) => ({
      senderId: item.senderId,
      senderName: item.senderName,
      senderType: item.senderType,
      ...(item.avatarUrl ? { avatarUrl: item.avatarUrl } : {}),
      botIds: [...item.botIds],
    }))

  return { senderFilterOptions, unresolvedSenderChats }
}

function createChatResolutionContext(
  config: ConfigRepo,
  bots: ReturnType<ConfigRepo['listBots']>,
): ChatResolutionContext {
  const botsById = new Map(bots.map((b) => [b.id, b]))
  const groupsByKey = new Map(config.listGroups().map((g) => [g.key, g]))
  const discovered = config.getDiscoveredChats()
  const groupNameByChatId = buildCrossBotGroupNameIndex(groupsByKey.values(), discovered.values())
  return { botsById, groupsByKey, discovered, groupNameByChatId }
}

function createPushdownAccumulators(): PushdownAccumulators {
  return {
    current: emptyWindowTotals(),
    modelsMap: new Map(),
    agentsMap: new Map(),
    triggersMap: new Map(),
    botStatsAcc: new Map(),
    chatAcc: new Map(),
    senderAcc: new Map(),
    triggerGrandCount: 0,
    triggerGrandTokens: 0,
    hasDirectListenerSteps: false,
    hasListenerActivity: false,
    hasErrorRows: false,
  }
}

function parseWideRowMetrics(row: WideAggRow): WideRowMetrics {
  const kind = row.record_kind
  return {
    cnt: Number(row.row_cnt) || 0,
    nonMarkerCnt: Number(row.non_marker_cnt) || 0,
    llmSteps: Number(row.llm_steps) || 0,
    nonMarkerLlmSteps: Number(row.non_marker_llm_steps) || 0,
    inTok: Number(row.input_tokens) || 0,
    outTok: Number(row.output_tokens) || 0,
    crTok: Number(row.cache_read_tokens) || 0,
    cwTok: Number(row.cache_write_tokens) || 0,
    rTok: Number(row.reasoning_tokens) || 0,
    rawTot: Number(row.raw_total_tokens) || 0,
    effTot: Number(row.eff_total_tokens) || 0,
    toolCalls: Number(row.tool_calls) || 0,
    toolErrors: Number(row.tool_errors) || 0,
    modelWeight: Number(row.model_weight) || 0,
    turnLatSum: Number(row.turn_lat_sum) || 0,
    turnLatCnt: Number(row.turn_lat_cnt) || 0,
    maxTs: Number(row.max_ts) || 0,
    kind,
    outcome: row.outcome,
    agentKey: resolveAgentKeyFromCols(kind, row.trigger, row.agent_preset),
  }
}

function accumulateWindowTotalsRow(current: WindowTotals, row: WideAggRow, m: WideRowMetrics): void {
  current.inputTokens += m.inTok
  current.outputTokens += m.outTok
  current.cacheReadTokens += m.crTok
  current.cacheWriteTokens += m.cwTok
  current.reasoningTokens += m.rTok
  current.totalTokens += m.effTot
  if (m.kind === 'triage' || row.trigger === 'dreaming' || row.trigger === 'triage') {
    current.backgroundTokens += m.effTot
  }
  current.toolCalls += m.toolCalls
  current.toolErrors += m.toolErrors

  if (m.kind === 'llm_step') {
    current.llmSteps += m.llmSteps
    return
  }
  if (m.kind === 'inbound') {
    if (m.outcome === 'ignored') current.ignored += m.cnt
    else current.inbound += m.cnt
    return
  }
  if (m.kind === 'triage') {
    current.triageTotal += m.cnt
    current.triageTokens += m.effTot
    if (m.outcome === 'silent') current.triageSilent += m.cnt
    else if (m.outcome === 'quick_reply') current.triageQuickReply += m.cnt
    else if (m.outcome === 'handoff') current.triageHandoff += m.cnt
    else if (m.outcome === 'fallback') {
      current.triageFallback += m.cnt
      current.triageHandoff += m.cnt
    }
    return
  }

  if (row.trigger === 'schedule') current.scheduleRuns += m.cnt
  else if (row.trigger === 'reminder') current.reminderRuns += m.cnt
  else if (row.trigger === 'dreaming') current.dreamRuns += m.cnt

  if (m.outcome === 'replied' || m.outcome === 'quick_reply' || m.outcome === 'completed') {
    current.replied += m.cnt
  } else if (m.outcome === 'silent_skip') {
    current.silentSkipped += m.cnt
  } else if (m.outcome === 'ignored') {
    current.ignored += m.cnt
  } else if (m.outcome === 'aborted') {
    current.abortedTurns += m.cnt
  } else if (m.outcome === 'error') {
    current.errors += m.cnt
  }
}

function accumulateModelAndAgentRow(
  modelsMap: Map<string, ModelAcc>,
  agentsMap: Map<string, AgentAcc>,
  row: WideAggRow,
  m: WideRowMetrics,
): void {
  const isStep = m.kind === 'llm_step' || m.kind === 'triage'
  if (m.nonMarkerCnt <= 0 || (!isStep && m.rawTot <= 0)) return

  const stepDelta =
    m.kind === 'llm_step' ? m.nonMarkerLlmSteps : m.kind === 'triage' ? m.nonMarkerCnt : 0
  const rawModel = row.model.trim()
  const mKey = rawModel ? rawModel.toLowerCase() : '__unattributed__'
  const mCur = modelsMap.get(mKey) ?? {
    model: rawModel,
    providerWeights: new Map<string, number>(),
    agentWeights: new Map<string, number>(),
    steps: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
  }
  if (!mCur.model && rawModel) mCur.model = rawModel
  const provider = row.provider.trim()
  if (provider) {
    mCur.providerWeights.set(provider, (mCur.providerWeights.get(provider) ?? 0) + m.modelWeight)
  }
  if (m.agentKey) {
    mCur.agentWeights.set(m.agentKey, (mCur.agentWeights.get(m.agentKey) ?? 0) + m.modelWeight)
  }
  mCur.steps += stepDelta
  mCur.inputTokens += m.inTok
  mCur.cacheReadTokens += m.crTok
  mCur.cacheWriteTokens += m.cwTok
  mCur.outputTokens += m.outTok
  mCur.reasoningTokens += m.rTok
  mCur.totalTokens += m.rawTot
  modelsMap.set(mKey, mCur)

  const effAgentKey = m.agentKey || UNATTRIBUTED_AGENT_KEY
  const aCur = agentsMap.get(effAgentKey) ?? {
    agentKey: effAgentKey,
    sessions: new Set<string>(),
    steps: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    modelTokens: new Map<string, { model: string; totalTokens: number }>(),
  }
  aCur.steps += stepDelta
  aCur.inputTokens += m.inTok
  aCur.cacheReadTokens += m.crTok
  aCur.cacheWriteTokens += m.cwTok
  aCur.outputTokens += m.outTok
  aCur.reasoningTokens += m.rTok
  aCur.totalTokens += m.rawTot
  if (rawModel && (m.rawTot > 0 || isStep)) {
    const subKey = rawModel.toLowerCase()
    const existingSub = aCur.modelTokens.get(subKey)
    if (existingSub) existingSub.totalTokens += m.rawTot
    else aCur.modelTokens.set(subKey, { model: rawModel, totalTokens: m.rawTot })
  }
  agentsMap.set(effAgentKey, aCur)
}

function accumulateTriggerRow(acc: PushdownAccumulators, row: WideAggRow, m: WideRowMetrics): void {
  const effTrigger =
    m.kind === 'triage'
      ? 'triage'
      : row.trigger.trim() || (row.chat_type === 'p2p' ? 'p2p' : 'mention')
  const tCur = acc.triggersMap.get(effTrigger) ?? {
    count: 0,
    sessions: new Set<string>(),
    replied: 0,
    silentSkipped: 0,
    errors: 0,
    totalTokens: 0,
  }
  tCur.totalTokens += m.rawTot
  acc.triggerGrandTokens += m.rawTot
  if (m.kind === 'turn' || m.kind === 'proactive' || m.kind === 'triage') {
    tCur.count += m.cnt
    acc.triggerGrandCount += m.cnt
    if (m.outcome === 'replied' || m.outcome === 'quick_reply' || m.outcome === 'completed') {
      tCur.replied += m.cnt
    }
    if (m.outcome === 'silent_skip' || (m.kind === 'triage' && m.outcome === 'silent')) {
      tCur.silentSkipped += m.cnt
    }
    if (m.outcome === 'error' || m.outcome === 'fallback') {
      tCur.errors += m.cnt
    }
  }
  acc.triggersMap.set(effTrigger, tCur)
}

function accumulateBotStatsRow(
  botStatsAcc: Map<string, BotStatsAcc>,
  row: WideAggRow,
  m: WideRowMetrics,
): void {
  if (!row.bot_id || row.bot_id === 'system') return
  const bCur = botStatsAcc.get(row.bot_id) ?? {
    sessions: new Set<string>(),
    inbound: 0,
    replied: 0,
    silentSkipped: 0,
    errors: 0,
    totalTokens: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    promptTokens: 0,
    modelTokens: new Map(),
    latencies: [],
  }
  bCur.totalTokens += m.rawTot
  bCur.inputTokens += m.inTok
  bCur.cacheReadTokens += m.crTok
  bCur.cacheWriteTokens += m.cwTok
  bCur.outputTokens += m.outTok
  bCur.promptTokens += m.inTok + m.crTok + m.cwTok
  addTopModelSummary(bCur.modelTokens, row.model, m.agentKey, m.rawTot)
  if (m.kind === 'inbound' && m.outcome !== 'ignored') {
    bCur.inbound += m.cnt
  } else if (m.kind === 'turn' || m.kind === 'proactive') {
    if (m.outcome === 'replied' || m.outcome === 'quick_reply' || m.outcome === 'completed') {
      bCur.replied += m.cnt
    } else if (m.outcome === 'silent_skip') {
      bCur.silentSkipped += m.cnt
    } else if (m.outcome === 'error') {
      bCur.errors += m.cnt
    }
  }
  botStatsAcc.set(row.bot_id, bCur)
}

function accumulateChatRankingRow(
  chatAcc: Map<string, ChatAcc>,
  row: WideAggRow,
  m: WideRowMetrics,
  chatCtx: ChatResolutionContext,
  resolvedSender: ResolvedSenderIdentity | null,
  mergeByChatId: boolean,
): void {
  if (!row.chat_id || !row.bot_id || row.bot_id === 'system') return
  const groupKey = buildGroupKey(row.bot_id, row.chat_id)
  const key = mergeByChatId ? row.chat_id : groupKey
  const isKnownGroup = Boolean(
    chatCtx.groupsByKey.has(groupKey) || chatCtx.groupNameByChatId.has(row.chat_id),
  )
  const inferredType: 'group' | 'p2p' | 'internal' =
    isInternalChatId(row.chat_id) || row.chat_type === 'internal'
      ? 'internal'
      : !isKnownGroup && (row.chat_type === 'p2p' || row.trigger === 'p2p')
        ? 'p2p'
        : 'group'
  const cCur = chatAcc.get(key) ?? {
    botId: row.bot_id,
    botIds: new Set<string>(),
    botTokens: new Map<string, number>(),
    botActivity: new Map<string, number>(),
    chatId: row.chat_id,
    chatType: inferredType,
    peerName: '',
    sessions: new Set<string>(),
    inbound: 0,
    replied: 0,
    errors: 0,
    totalTokens: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    promptTokens: 0,
    modelTokens: new Map(),
    latencySum: 0,
    latencyCount: 0,
    lastActiveMs: 0,
  }
  cCur.botIds.add(row.bot_id)
  if (inferredType === 'internal') {
    cCur.chatType = 'internal'
  } else if (inferredType === 'p2p' && cCur.chatType === 'group' && !isKnownGroup) {
    cCur.chatType = 'p2p'
  }
  if (cCur.chatType === 'p2p' && !cCur.peerName && row.sender_type !== 'bot') {
    if (resolvedSender && resolvedSender.senderType === 'user' && resolvedSender.hasReadableName) {
      cCur.peerName = resolvedSender.senderName
    } else if (isReadableSenderName(row.sender_name, row.sender_id)) {
      cCur.peerName = row.sender_name.trim()
    }
  }
  cCur.totalTokens += m.rawTot
  if (m.rawTot > 0) {
    cCur.botTokens.set(row.bot_id, (cCur.botTokens.get(row.bot_id) ?? 0) + m.rawTot)
  }
  cCur.inputTokens += m.inTok
  cCur.cacheReadTokens += m.crTok
  cCur.cacheWriteTokens += m.cwTok
  cCur.outputTokens += m.outTok
  cCur.promptTokens += m.inTok + m.crTok + m.cwTok
  addTopModelSummary(cCur.modelTokens, row.model, m.agentKey, m.rawTot)
  cCur.lastActiveMs = Math.max(cCur.lastActiveMs, m.maxTs)
  if (m.kind === 'inbound' && m.outcome !== 'ignored') {
    cCur.inbound += m.cnt
    cCur.botActivity.set(row.bot_id, (cCur.botActivity.get(row.bot_id) ?? 0) + m.cnt)
  } else if (m.kind === 'turn' || m.kind === 'proactive') {
    if (m.outcome === 'replied' || m.outcome === 'quick_reply' || m.outcome === 'completed') {
      cCur.replied += m.cnt
      cCur.botActivity.set(row.bot_id, (cCur.botActivity.get(row.bot_id) ?? 0) + m.cnt)
      cCur.latencySum += m.turnLatSum
      cCur.latencyCount += m.turnLatCnt
    } else if (m.outcome === 'error') {
      cCur.errors += m.cnt
      cCur.botActivity.set(row.bot_id, (cCur.botActivity.get(row.bot_id) ?? 0) + m.cnt)
    }
  }
  chatAcc.set(key, cCur)
}

function accumulateSenderRankingRow(
  senderAcc: Map<string, SenderAcc>,
  row: WideAggRow,
  m: WideRowMetrics,
  botsById: ChatResolutionContext['botsById'],
  resolvedSender: ResolvedSenderIdentity | null,
  managedBotSenderIds: ReadonlySet<string>,
): void {
  if (!resolvedSender) return
  if (isManagedPeerBotSender(row, resolvedSender, managedBotSenderIds)) return
  const sCur = senderAcc.get(resolvedSender.senderId) ?? {
    senderId: resolvedSender.senderId,
    senderName: resolvedSender.senderName,
    senderType: resolvedSender.senderType,
    avatarUrl: resolvedSender.avatarUrl,
    sessions: new Set<string>(),
    chats: new Set<string>(),
    inbound: 0,
    replied: 0,
    silentSkipped: 0,
    errors: 0,
    llmSteps: 0,
    totalTokens: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    promptTokens: 0,
    modelTokens: new Map(),
    botTokens: new Map(),
    latencySum: 0,
    latencyCount: 0,
    lastActiveMs: 0,
  }
  if (!sCur.avatarUrl && resolvedSender.avatarUrl) sCur.avatarUrl = resolvedSender.avatarUrl
  if (resolvedSender.senderType === 'bot') sCur.senderType = 'bot'
  if (
    isReadableSenderName(resolvedSender.senderName, sCur.senderId) &&
    !isReadableSenderName(sCur.senderName, sCur.senderId)
  ) {
    sCur.senderName = resolvedSender.senderName
  }
  if (row.chat_id && row.chat_type !== 'internal') sCur.chats.add(row.chat_id)
  sCur.totalTokens += m.rawTot
  sCur.inputTokens += m.inTok
  sCur.cacheReadTokens += m.crTok
  sCur.cacheWriteTokens += m.cwTok
  sCur.outputTokens += m.outTok
  sCur.promptTokens += m.inTok + m.crTok + m.cwTok
  addTopModelSummary(sCur.modelTokens, row.model, m.agentKey, m.rawTot)
  if (row.bot_id && row.bot_id !== 'system' && m.rawTot > 0) {
    const botName = botsById.get(row.bot_id)?.name ?? row.bot_id
    const prevBot = sCur.botTokens.get(row.bot_id)
    if (prevBot) prevBot.totalTokens += m.rawTot
    else sCur.botTokens.set(row.bot_id, { botId: row.bot_id, botName, totalTokens: m.rawTot })
  }
  sCur.lastActiveMs = Math.max(sCur.lastActiveMs, m.maxTs)
  if (m.kind === 'llm_step') {
    sCur.llmSteps += m.nonMarkerLlmSteps
  } else if (m.kind === 'inbound' && m.outcome !== 'ignored') {
    sCur.inbound += m.cnt
  } else if (m.kind === 'turn' || m.kind === 'proactive') {
    if (m.outcome === 'replied' || m.outcome === 'quick_reply' || m.outcome === 'completed') {
      sCur.replied += m.cnt
      sCur.latencySum += m.turnLatSum
      sCur.latencyCount += m.turnLatCnt
    } else if (m.outcome === 'silent_skip') {
      sCur.silentSkipped += m.cnt
    } else if (m.outcome === 'error') {
      sCur.errors += m.cnt
    }
  }
  senderAcc.set(resolvedSender.senderId, sCur)
}

function accumulateWideRows(
  wideRows: readonly WideAggRow[],
  acc: PushdownAccumulators,
  chatCtx: ChatResolutionContext,
  senderResolver: SenderIdentityResolver,
  options: {
    readonly mergeByChatId: boolean
    readonly managedBotSenderIds: ReadonlySet<string>
  },
): void {
  for (const row of wideRows) {
    if (Number(row.has_listener_step) === 1) acc.hasDirectListenerSteps = true
    if (Number(row.has_listener_activity) === 1) acc.hasListenerActivity = true
    if (Number(row.has_error_rows) === 1) acc.hasErrorRows = true
    const m = parseWideRowMetrics(row)
    const resolvedSender = senderResolver.resolve(row)
    accumulateWindowTotalsRow(acc.current, row, m)
    accumulateModelAndAgentRow(acc.modelsMap, acc.agentsMap, row, m)
    accumulateTriggerRow(acc, row, m)
    // Error breakdown is handled selectively by queryErrorBreakdownSql when acc.hasErrorRows is true
    accumulateBotStatsRow(acc.botStatsAcc, row, m)
    accumulateChatRankingRow(
      acc.chatAcc,
      row,
      m,
      chatCtx,
      resolvedSender,
      options.mergeByChatId,
    )
    accumulateSenderRankingRow(
      acc.senderAcc,
      row,
      m,
      chatCtx.botsById,
      resolvedSender,
      options.managedBotSenderIds,
    )
  }
}

function streamExactSessionCounts(
  input: CurrentWindowPushdownInput,
  preferTableScan: boolean,
  senderFilter: SqlSenderFilter | undefined,
  senderResolver: SenderIdentityResolver,
  acc: PushdownAccumulators,
  options: {
    readonly mergeByChatId: boolean
    readonly managedBotSenderIds: ReadonlySet<string>
  },
): Set<string>[] {
  const { db, fromMs, toMs, spec, botId, chatId } = input
  const seriesSessionSets: Set<string>[] = Array.from(
    { length: spec.bucketCount },
    () => new Set<string>(),
  )
  streamSessionDimRows(
    db,
    fromMs,
    toMs,
    spec.bucketSpanMs,
    botId,
    chatId,
    senderFilter,
    preferTableScan,
    (
      sessionId,
      rowBotId,
      rowChatId,
      rowSenderId,
      rowSenderName,
      rowSenderType,
      effTrigger,
      agentKey,
      countForAgent,
      bucketIdx,
    ) => {
      if (!sessionId) return
      acc.current.sessions.add(sessionId)
      if (bucketIdx >= 0 && bucketIdx < seriesSessionSets.length) {
        seriesSessionSets[bucketIdx]!.add(sessionId)
      }
      if (countForAgent === 1) {
        acc.agentsMap.get(agentKey)?.sessions.add(sessionId)
      }
      acc.triggersMap.get(effTrigger)?.sessions.add(sessionId)
      if (rowBotId && rowBotId !== 'system') {
        acc.botStatsAcc.get(rowBotId)?.sessions.add(sessionId)
        if (rowChatId) {
          const chatKey = options.mergeByChatId ? rowChatId : buildGroupKey(rowBotId, rowChatId)
          acc.chatAcc.get(chatKey)?.sessions.add(sessionId)
        }
      }
      if (rowSenderId || rowSenderName) {
        const resolved = senderResolver.resolve({
          bot_id: rowBotId,
          sender_id: rowSenderId,
          sender_name: rowSenderName,
          sender_type: rowSenderType,
        })
        if (
          resolved &&
          !isManagedPeerBotSender(
            { trigger: effTrigger, sender_id: rowSenderId },
            resolved,
            options.managedBotSenderIds,
          )
        ) {
          acc.senderAcc.get(resolved.senderId)?.sessions.add(sessionId)
        }
      }
    },
  )
  return seriesSessionSets
}

function streamLatencySamples(
  input: CurrentWindowPushdownInput,
  senderFilter: SqlSenderFilter | undefined,
  acc: PushdownAccumulators,
): number[][] {
  const { db, fromMs, toMs, spec, botId, chatId } = input
  const seriesLatencies: number[][] = Array.from({ length: spec.bucketCount }, () => [])
  streamLatencyRows(
    db,
    fromMs,
    toMs,
    botId,
    chatId,
    senderFilter,
    (timestampMs, recordKind, rowBotId, outcome, latencyMs, queueWaitMs, execMs) => {
      if (recordKind === 'triage') {
        if (latencyMs !== null && latencyMs >= 0) {
          acc.current.triageLatencies.push(latencyMs)
        }
        return
      }
      if (outcome !== 'replied' && outcome !== 'quick_reply' && outcome !== 'completed') {
        return
      }
      if (recordKind === 'proactive') {
        if (latencyMs !== null && latencyMs >= 0) {
          acc.current.proactiveLatencies.push(latencyMs)
        }
        return
      }
      if (latencyMs !== null && latencyMs >= 0) {
        acc.current.latencies.push(latencyMs)
        const bIdx = Math.floor((timestampMs - fromMs) / spec.bucketSpanMs)
        if (bIdx >= 0 && bIdx < seriesLatencies.length) {
          seriesLatencies[bIdx]!.push(latencyMs)
        }
        if (rowBotId && rowBotId !== 'system') {
          acc.botStatsAcc.get(rowBotId)?.latencies.push(latencyMs)
        }
      }
      if (queueWaitMs !== null && queueWaitMs >= 0) {
        acc.current.queueWaitLatencies.push(queueWaitMs)
        if (queueWaitMs >= 1_000) acc.current.queuedTurnCount += 1
      }
      if (execMs !== null && execMs >= 0) {
        acc.current.execLatencies.push(execMs)
      }
    },
  )
  return seriesLatencies
}

function materializeSeriesPoints(
  seriesSqlRows: readonly SeriesBucketSqlRow[],
  fromMs: number,
  toMs: number,
  spec: WindowSpec,
  seriesSessionSets: readonly ReadonlySet<string>[],
  seriesLatencies: readonly (readonly number[])[],
): ObservabilitySeriesPoint[] {
  const seriesByIdx = new Map<number, SeriesBucketSqlRow>()
  for (const row of seriesSqlRows) {
    seriesByIdx.set(Number(row.bucket_idx), row)
  }
  return Array.from({ length: spec.bucketCount }, (_, idx) => {
    const startMs = fromMs + idx * spec.bucketSpanMs
    const endMs = Math.min(toMs, startMs + spec.bucketSpanMs)
    const { label, fullLabel } = formatBucketLabel(startMs, endMs, spec.window)
    const bucket = seriesByIdx.get(idx)
    const lat = calcPercentiles(seriesLatencies[idx] ?? [])
    return {
      bucketStartMs: startMs,
      bucketEndMs: endMs,
      label,
      fullLabel,
      inbound: Number(bucket?.inbound) || 0,
      replied: Number(bucket?.replied) || 0,
      silentSkipped: Number(bucket?.silent_skipped) || 0,
      errors: Number(bucket?.errors) || 0,
      sessions: seriesSessionSets[idx]?.size ?? 0,
      llmSteps: Number(bucket?.llm_steps) || 0,
      toolCalls: Number(bucket?.tool_calls) || 0,
      inputTokens: Number(bucket?.input_tokens) || 0,
      cacheReadTokens: Number(bucket?.cache_read_tokens) || 0,
      cacheWriteTokens: Number(bucket?.cache_write_tokens) || 0,
      outputTokens: Number(bucket?.output_tokens) || 0,
      reasoningTokens: Number(bucket?.reasoning_tokens) || 0,
      totalTokens: Number(bucket?.total_tokens) || 0,
      latencyP50Ms: lat.p50Ms,
      latencyP95Ms: lat.p95Ms,
      avgLatencyMs: lat.avgMs,
    }
  })
}

function finalizeModelsBreakdown(
  modelsMap: ReadonlyMap<string, ModelAcc>,
  grandTotalTokens: number,
): ObservabilityModelBreakdown[] {
  return [...modelsMap.values()]
    .filter((m) => m.totalTokens > 0 || m.steps > 0)
    .sort((a, b) => b.totalTokens - a.totalTokens || b.steps - a.steps)
    .slice(0, 12)
    .map((m) => {
      const promptTotal = m.inputTokens + m.cacheReadTokens + m.cacheWriteTokens
      const sortedAgents = [...m.agentWeights.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([k]) => k)
      const primaryRuntimePreset =
        sortedAgents.find((k) => k !== TRIAGE_AGENT_KEY && k !== UNATTRIBUTED_AGENT_KEY) ?? ''
      const primaryProvider =
        [...m.providerWeights.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? ''
      return {
        model: m.model,
        provider: primaryProvider,
        agentPreset: primaryRuntimePreset,
        agents: sortedAgents,
        steps: m.steps,
        inputTokens: m.inputTokens,
        cacheReadTokens: m.cacheReadTokens,
        cacheWriteTokens: m.cacheWriteTokens,
        outputTokens: m.outputTokens,
        reasoningTokens: m.reasoningTokens,
        totalTokens: m.totalTokens,
        cacheHitRate: calcRatioPct(m.cacheReadTokens, promptTotal),
        sharePct: calcRatioPct(m.totalTokens, grandTotalTokens),
      }
    })
}

function finalizeAgentsBreakdown(
  agentsMap: ReadonlyMap<string, AgentAcc>,
  grandTotalTokens: number,
): ObservabilityAgentBreakdown[] {
  return [...agentsMap.values()]
    .filter((a) => a.totalTokens > 0 || a.steps > 0)
    .sort((a, b) => b.totalTokens - a.totalTokens || b.steps - a.steps)
    .slice(0, 12)
    .map((a) => {
      const promptTotal = a.inputTokens + a.cacheReadTokens + a.cacheWriteTokens
      const kind: ObservabilityAgentBreakdown['kind'] =
        a.agentKey === TRIAGE_AGENT_KEY
          ? 'triage'
          : a.agentKey === UNATTRIBUTED_AGENT_KEY
            ? 'unknown'
            : 'runtime'
      const subModels = [...a.modelTokens.values()]
        .sort((x, y) => y.totalTokens - x.totalTokens)
        .slice(0, 6)
        .map((m) => ({
          model: m.model,
          totalTokens: m.totalTokens,
          sharePct: calcRatioPct(m.totalTokens, a.totalTokens),
        }))
      return {
        agentKey: a.agentKey,
        agentPreset: kind === 'runtime' ? a.agentKey : '',
        kind,
        sessions: a.sessions.size,
        steps: a.steps,
        inputTokens: a.inputTokens,
        cacheReadTokens: a.cacheReadTokens,
        cacheWriteTokens: a.cacheWriteTokens,
        outputTokens: a.outputTokens,
        reasoningTokens: a.reasoningTokens,
        totalTokens: a.totalTokens,
        cacheHitRate: calcRatioPct(a.cacheReadTokens, promptTotal),
        sharePct: calcRatioPct(a.totalTokens, grandTotalTokens),
        models: subModels,
      }
    })
}

function finalizeTriggersBreakdown(
  triggersMap: ReadonlyMap<string, TriggerAcc>,
  triggerGrandTokens: number,
  triggerGrandCount: number,
): ObservabilityTriggerBreakdown[] {
  return [...triggersMap.entries()]
    .filter(([, v]) => v.count > 0 || v.totalTokens > 0 || v.sessions.size > 0)
    .sort((a, b) => b[1].totalTokens - a[1].totalTokens || b[1].count - a[1].count)
    .map(([trigger, v]) => ({
      trigger,
      count: v.count,
      sessions: v.sessions.size,
      replied: v.replied,
      silentSkipped: v.silentSkipped,
      errors: v.errors,
      totalTokens: v.totalTokens,
      sharePct:
        triggerGrandTokens > 0
          ? calcRatioPct(v.totalTokens, triggerGrandTokens)
          : calcRatioPct(v.count, triggerGrandCount),
    }))
}

function finalizeBotStatsMap(
  botStatsAcc: ReadonlyMap<string, BotStatsAcc>,
): Map<string, CurrentWindowPushdownBotStats> {
  const botStats = new Map<string, CurrentWindowPushdownBotStats>()
  for (const [bId, v] of botStatsAcc.entries()) {
    botStats.set(bId, {
      sessions: v.sessions.size,
      inbound: v.inbound,
      replied: v.replied,
      silentSkipped: v.silentSkipped,
      errors: v.errors,
      totalTokens: v.totalTokens,
      inputTokens: v.inputTokens,
      cacheReadTokens: v.cacheReadTokens,
      cacheWriteTokens: v.cacheWriteTokens,
      outputTokens: v.outputTokens,
      promptTokens: v.promptTokens,
      topModels: finalizeTopModels(v.modelTokens),
      latencies: v.latencies,
    })
  }
  return botStats
}

function resolvePrimaryChatBotId(v: ChatAcc): string {
  if (v.botIds.size <= 1) return v.botId
  return [...v.botIds].sort(
    (a, b) =>
      (v.botTokens.get(b) ?? 0) - (v.botTokens.get(a) ?? 0) ||
      (v.botActivity.get(b) ?? 0) - (v.botActivity.get(a) ?? 0) ||
      a.localeCompare(b),
  )[0]!
}

function resolveChatDisplayInfo(
  groupKey: string,
  primaryBotId: string,
  v: ChatAcc,
  config: ConfigRepo,
  chatCtx: ChatResolutionContext,
  targetResolver?: ChatTargetResolver,
): { readonly resolvedType: 'group' | 'p2p'; readonly resolvedName: string } {
  if (v.chatType === 'p2p') {
    const peerName =
      v.peerName ||
      targetResolver?.resolveChatTarget(primaryBotId, v.chatId, { chatType: 'p2p' }).userName
    return {
      resolvedType: 'p2p',
      resolvedName: peerName ? `私聊 · ${peerName}` : '私聊',
    }
  }
  const grp = chatCtx.groupsByKey.get(groupKey)
  const disc = chatCtx.discovered.get(groupKey)
  const directGroupName =
    (isReadableChatName(grp?.chatName, v.chatId) ? grp!.chatName.trim() : undefined) ||
    (isReadableChatName(disc?.name, v.chatId) ? disc!.name.trim() : undefined) ||
    (() => {
      const direct = config.resolveChatName(primaryBotId, v.chatId)
      return isReadableChatName(direct, v.chatId) ? direct!.trim() : undefined
    })() ||
    chatCtx.groupNameByChatId.get(v.chatId)
  if (directGroupName) {
    return { resolvedType: 'group', resolvedName: directGroupName }
  }
  if (targetResolver) {
    const target = targetResolver.resolveChatTarget(primaryBotId, v.chatId)
    return { resolvedType: target.chatType, resolvedName: formatChatDisplayName(target) }
  }
  return { resolvedType: 'group', resolvedName: '未命名群聊' }
}

function finalizeChatRanking(
  chatAcc: ReadonlyMap<string, ChatAcc>,
  config: ConfigRepo,
  chatCtx: ChatResolutionContext,
  mergeByChatId: boolean,
  targetResolver?: ChatTargetResolver,
): ObservabilityChatRow[] {
  return [...chatAcc.entries()]
    .filter(([, v]) => v.chatType !== 'internal')
    .sort(
      (a, b) =>
        b[1].totalTokens - a[1].totalTokens ||
        b[1].inbound - a[1].inbound ||
        b[1].lastActiveMs - a[1].lastActiveMs,
    )
    .slice(0, 16)
    .map(([key, v]) => {
      const primaryBotId = resolvePrimaryChatBotId(v)
      const bot = chatCtx.botsById.get(primaryBotId)
      const groupKey = buildGroupKey(primaryBotId, v.chatId)
      const { resolvedType, resolvedName } = resolveChatDisplayInfo(
        groupKey,
        primaryBotId,
        v,
        config,
        chatCtx,
        targetResolver,
      )
      return {
        key,
        botId: primaryBotId,
        botName: bot?.name ?? primaryBotId,
        ...(mergeByChatId ? { botIds: [...v.botIds].sort() } : {}),
        chatId: v.chatId,
        chatName: resolvedName,
        chatType: resolvedType,
        sessions: v.sessions.size,
        activeBindings: 0,
        inbound: v.inbound,
        replied: v.replied,
        errors: v.errors,
        totalTokens: v.totalTokens,
        inputTokens: v.inputTokens,
        cacheReadTokens: v.cacheReadTokens,
        cacheWriteTokens: v.cacheWriteTokens,
        outputTokens: v.outputTokens,
        topModels: finalizeTopModels(v.modelTokens),
        cacheHitRate: calcRatioPct(v.cacheReadTokens, v.promptTokens),
        avgLatencyMs: v.latencyCount > 0 ? Math.round(v.latencySum / v.latencyCount) : 0,
        lastActiveMs: v.lastActiveMs,
      }
    })
}

function finalizeSenderRanking(senderAcc: ReadonlyMap<string, SenderAcc>): ObservabilitySenderRow[] {
  return [...senderAcc.values()]
    .filter((v) => v.totalTokens > 0 || v.inbound > 0 || v.replied > 0 || v.sessions.size > 0)
    .sort(
      (a, b) =>
        b.totalTokens - a.totalTokens ||
        b.inbound - a.inbound ||
        b.replied - a.replied ||
        b.lastActiveMs - a.lastActiveMs,
    )
    .slice(0, 50)
    .map((v) => {
      const topBots: ObservabilitySenderBotSummary[] = [...v.botTokens.values()]
        .sort((a, b) => b.totalTokens - a.totalTokens)
        .slice(0, 4)
      return {
        senderId: v.senderId,
        senderName: v.senderName,
        senderType: v.senderType,
        ...(v.avatarUrl ? { avatarUrl: v.avatarUrl } : {}),
        sessions: v.sessions.size,
        activeChats: v.chats.size,
        inbound: v.inbound,
        replied: v.replied,
        silentSkipped: v.silentSkipped,
        errors: v.errors,
        llmSteps: v.llmSteps,
        totalTokens: v.totalTokens,
        inputTokens: v.inputTokens,
        cacheReadTokens: v.cacheReadTokens,
        cacheWriteTokens: v.cacheWriteTokens,
        outputTokens: v.outputTokens,
        topModels: finalizeTopModels(v.modelTokens),
        topBots,
        cacheHitRate: calcRatioPct(v.cacheReadTokens, v.promptTokens),
        avgLatencyMs: v.latencyCount > 0 ? Math.round(v.latencySum / v.latencyCount) : 0,
        lastActiveMs: v.lastActiveMs,
      }
    })
}

function finalizeBreakdownsAndRankings(
  input: CurrentWindowPushdownInput,
  acc: PushdownAccumulators,
  chatCtx: ChatResolutionContext,
  senderFilter: SqlSenderFilter | undefined,
  preferTableScan: boolean,
): {
  readonly models: readonly ObservabilityModelBreakdown[]
  readonly agents: readonly ObservabilityAgentBreakdown[]
  readonly triggers: readonly ObservabilityTriggerBreakdown[]
  readonly errors: readonly ObservabilityErrorBreakdown[]
  readonly botStats: ReadonlyMap<string, CurrentWindowPushdownBotStats>
  readonly chatRanking: readonly ObservabilityChatRow[]
  readonly senderRanking: readonly ObservabilitySenderRow[]
} {
  const { db, config, targetResolver, fromMs, toMs, botId, chatId } = input
  const errors = acc.hasErrorRows
    ? queryErrorBreakdownSql(db, fromMs, toMs, botId, chatId, senderFilter, preferTableScan)
    : []
  return {
    models: finalizeModelsBreakdown(acc.modelsMap, acc.current.totalTokens),
    agents: finalizeAgentsBreakdown(acc.agentsMap, acc.current.totalTokens),
    triggers: finalizeTriggersBreakdown(
      acc.triggersMap,
      acc.triggerGrandTokens,
      acc.triggerGrandCount,
    ),
    errors,
    botStats: finalizeBotStatsMap(acc.botStatsAcc),
    chatRanking: finalizeChatRanking(
      acc.chatAcc,
      config,
      chatCtx,
      !botId.trim(),
      targetResolver,
    ),
    senderRanking: finalizeSenderRanking(acc.senderAcc),
  }
}

function queryListenersAndHeatmap(
  input: CurrentWindowPushdownInput,
  scope: PushdownSenderScope,
  acc: PushdownAccumulators,
  preferTableScan: boolean,
): {
  readonly listeners: ObservabilityListenerSummary
  readonly heatmap: ObservabilityHeatmapResult
} {
  const {
    db,
    config,
    targetResolver,
    spec,
    fromMs,
    toMs,
    nowMs,
    botId,
    chatId,
    senderId,
    profiles,
    bots,
  } = input
  const listeners = queryListenerSummarySql(
    db,
    config,
    fromMs,
    toMs,
    { botId, chatId, senderId },
    scope.senderFilter,
    acc.hasListenerActivity,
    acc.hasDirectListenerSteps,
    preferTableScan,
    targetResolver,
  )

  const heatmapWindow = spec.window === '24h' ? '7d' : spec.window
  let heatmapFromMs = fromMs
  let heatmapToMs = toMs
  if (spec.window === '24h') {
    const hmSpec = resolveWindowSpec('7d')
    heatmapToMs = alignWindowEnd(nowMs, hmSpec)
    heatmapFromMs = heatmapToMs - hmSpec.spanMs
  }

  if (!chatId && !senderId) {
    return {
      listeners,
      heatmap: queryHeatmapFromHourlyRollups(db, heatmapFromMs, heatmapToMs, botId, heatmapWindow),
    }
  }

  let heatmapSenderFilter = scope.senderFilter
  if (senderId && spec.window === '24h') {
    const hmSeeds = fetchDistinctSenderSeedsInRange(db, heatmapFromMs, heatmapToMs, botId, chatId)
    const hmMergedSeeds =
      scope.prevSenderSeeds.length > 0 ? [...scope.prevSenderSeeds, ...hmSeeds] : hmSeeds
    const hmResolver = createSenderIdentityResolver(profiles, bots, hmMergedSeeds)
    heatmapSenderFilter = resolveSqlSenderFilter(senderId, hmMergedSeeds, hmResolver)
  }
  const heatmapBuckets = fetchHeatmapQuarterHourBuckets(
    db,
    heatmapFromMs,
    heatmapToMs,
    botId,
    chatId,
    heatmapSenderFilter,
  )
  return {
    listeners,
    heatmap: buildHeatmapFromBuckets(heatmapBuckets, heatmapWindow),
  }
}

/**
 * Fully SQL-pushed current-window aggregation for `ObservabilityRepo.queryAggregate`.
 * Compresses up to 120k+ rows inside SQLite into a few hundred aggregated rows so JS heap
 * allocation drops by >85% while maintaining exact bit-for-bit parity with row-level helpers.
 */
export function queryCurrentWindowPushdown(
  input: CurrentWindowPushdownInput,
): CurrentWindowPushdownResult {
  const { db, config, spec, fromMs, toMs, botId, chatId, senderId, bots } = input
  const preferTableScan = spec.window === '30d' || spec.window === '90d'

  const scope = resolvePushdownSenderScope(input, preferTableScan)
  const { senderFilterOptions, unresolvedSenderChats } = collectSenderFilterOptions(
    scope.unfilteredSenderRows,
    scope.prevSenderSeeds,
    scope.senderResolver,
    senderId,
  )
  const seriesSqlRows = querySeriesBucketsSql(
    db,
    fromMs,
    toMs,
    spec,
    botId,
    chatId,
    scope.senderFilter,
    preferTableScan,
  )

  const chatCtx = createChatResolutionContext(config, bots)
  const acc = createPushdownAccumulators()
  const rankingOptions = {
    mergeByChatId: !botId.trim(),
    managedBotSenderIds:
      input.managedBotSenderIds ?? collectManagedBotSenderIds(bots, input.profiles),
  }
  accumulateWideRows(scope.wideRows, acc, chatCtx, scope.senderResolver, rankingOptions)

  const seriesSessionSets = streamExactSessionCounts(
    input,
    preferTableScan,
    scope.senderFilter,
    scope.senderResolver,
    acc,
    rankingOptions,
  )
  const seriesLatencies = streamLatencySamples(input, scope.senderFilter, acc)
  const series = materializeSeriesPoints(
    seriesSqlRows,
    fromMs,
    toMs,
    spec,
    seriesSessionSets,
    seriesLatencies,
  )
  const breakdowns = finalizeBreakdownsAndRankings(
    input,
    acc,
    chatCtx,
    scope.senderFilter,
    preferTableScan,
  )
  const { listeners, heatmap } = queryListenersAndHeatmap(input, scope, acc, preferTableScan)

  return {
    current: acc.current,
    series,
    ...breakdowns,
    listeners,
    heatmap,
    senderFilterOptions,
    unresolvedSenderChats,
    senderResolver: scope.senderResolver,
    ...(scope.senderFilter ? { senderFilter: scope.senderFilter } : {}),
  }
}
