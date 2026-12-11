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
  createSenderIdentityResolver,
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

export interface CurrentWindowPushdownResult {
  readonly current: WindowTotals
  readonly series: readonly ObservabilitySeriesPoint[]
  readonly models: readonly ObservabilityModelBreakdown[]
  readonly agents: readonly ObservabilityAgentBreakdown[]
  readonly triggers: readonly ObservabilityTriggerBreakdown[]
  readonly listeners: ObservabilityListenerSummary
  readonly errors: readonly ObservabilityErrorBreakdown[]
  readonly heatmap: ObservabilityHeatmapResult
  readonly botStats: ReadonlyMap<
    string,
    {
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
  >
  readonly chatRanking: readonly ObservabilityChatRow[]
  readonly senderRanking: readonly ObservabilitySenderRow[]
  readonly senderFilterOptions: readonly ObservabilitySenderFilterOption[]
  readonly unresolvedSenderChats: ReadonlyArray<{ readonly botId: string; readonly chatId: string }>
  readonly senderResolver: SenderIdentityResolver
  readonly senderFilter?: SqlSenderFilter
}

function resolveAgentKeyFromCols(recordKind: string, trigger: string, agentPreset: string): string {
  if (recordKind === 'triage' || trigger.trim() === 'triage') {
    return TRIAGE_AGENT_KEY
  }
  return agentPreset.trim()
}

function addTopModelSummary(
  target: Map<string, { model: string; agentPreset: string; totalTokens: number }>,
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

/**
 * Fully SQL-pushed current-window aggregation for `ObservabilityRepo.queryAggregate`.
 * Compresses up to 120k+ rows inside SQLite into a few hundred aggregated rows so JS heap
 * allocation drops by >85% while maintaining exact bit-for-bit parity with row-level helpers.
 */
export function queryCurrentWindowPushdown(input: {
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
}): CurrentWindowPushdownResult {
  const {
    db,
    config,
    targetResolver,
    spec,
    fromMs,
    toMs,
    prevFromMs,
    nowMs,
    botId,
    chatId,
    senderId,
    profiles,
    bots,
  } = input

  // 1. Build senderResolver + optional SQL senderFilter without pulling raw event arrays
  const preferTableScan = spec.window === '30d' || spec.window === '90d'
  let prevSenderSeeds: SenderRowSeed[] = []
  let wideRows: WideAggRow[]
  let unfilteredSenderRows: readonly (WideAggRow | UnfilteredSenderAggRow)[]
  let senderResolver: SenderIdentityResolver
  let senderFilter: SqlSenderFilter | undefined

  if (senderId) {
    prevSenderSeeds = fetchDistinctSenderSeedsInRange(db, prevFromMs, fromMs, botId, chatId)
    const curSenderSeeds = fetchDistinctSenderSeedsInRange(db, fromMs, toMs, botId, chatId)
    const rawUnfiltered = queryUnfilteredSenderAggRows(
      db,
      fromMs,
      toMs,
      botId,
      chatId,
      preferTableScan,
    )
    unfilteredSenderRows = rawUnfiltered
    const allSeeds: SenderRowSeed[] =
      prevSenderSeeds.length > 0 ? [...prevSenderSeeds, ...curSenderSeeds] : curSenderSeeds
    senderResolver = createSenderIdentityResolver(profiles, bots, allSeeds)
    senderFilter = resolveSqlSenderFilter(senderId, allSeeds, senderResolver)
    wideRows = queryWideAggRows(db, fromMs, toMs, botId, chatId, senderFilter, false)
  } else {
    wideRows = queryWideAggRows(db, fromMs, toMs, botId, chatId, undefined, preferTableScan)
    unfilteredSenderRows = wideRows
    senderResolver = createSenderIdentityResolver(profiles, bots, wideRows)
    // Only scan previous-window sender seeds if any current-window sender lacks a readable name
    let hasUnresolvedSender = false
    for (const row of wideRows) {
      if (row.sender_id || row.sender_name) {
        const resolved = senderResolver.resolve(row)
        if (resolved && !resolved.hasReadableName) {
          hasUnresolvedSender = true
          break
        }
      }
    }
    if (hasUnresolvedSender) {
      prevSenderSeeds = fetchDistinctSenderSeedsInRange(db, prevFromMs, fromMs, botId, chatId)
      if (prevSenderSeeds.length > 0) {
        senderResolver = createSenderIdentityResolver(profiles, bots, [
          ...prevSenderSeeds,
          ...wideRows,
        ])
      }
    }
  }

  // 2. Collect unresolvedSenderChats & senderFilterOptions from unfiltered current window
  const unresolvedChatSeen = new Set<string>()
  const unresolvedSenderChats: Array<{ readonly botId: string; readonly chatId: string }> = []
  const senderFilterById = new Map<
    string,
    {
      senderId: string
      senderName: string
      senderType: 'user' | 'bot'
      avatarUrl: string
      botIds: Set<string>
      totalTokens: number
      activity: number
    }
  >()

  for (const row of unfilteredSenderRows) {
    if (
      unresolvedSenderChats.length < 16 &&
      row.bot_id &&
      row.bot_id !== 'system' &&
      row.chat_id &&
      row.chat_type !== 'p2p' &&
      row.chat_type !== 'internal' &&
      !row.chat_id.startsWith('dream:')
    ) {
      const chatKey = buildGroupKey(row.bot_id, row.chat_id)
      if (!unresolvedChatSeen.has(chatKey)) {
        const resolved = senderResolver.resolve(row)
        if (resolved && !resolved.hasReadableName) {
          unresolvedChatSeen.add(chatKey)
          unresolvedSenderChats.push({ botId: row.bot_id, chatId: row.chat_id })
        }
      }
    }

    const resolved = senderResolver.resolve(row)
    if (!resolved) continue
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
    let fallback: ResolvedSenderIdentity | null = null
    const matchedBots = new Set<string>()
    for (const seed of prevSenderSeeds) {
      const resolved = senderResolver.resolve(seed)
      if (resolved?.senderId === senderId) {
        fallback = resolved
        if (seed.bot_id && seed.bot_id !== 'system') matchedBots.add(seed.bot_id)
      }
    }
    fallback ??= senderResolver.resolveKnownById(senderId)
    if (fallback) {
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

  // 3. Query compact series buckets (sessions & latencies streamed zero-copy after maps are populated)
  const seriesSqlRows = querySeriesBucketsSql(
    db,
    fromMs,
    toMs,
    spec,
    botId,
    chatId,
    senderFilter,
    preferTableScan,
  )

  // 4. Accumulate WindowTotals (`current`) + breakdowns from compressed wideRows (few hundred rows)
  const current = emptyWindowTotals()

  const modelsMap = new Map<
    string,
    {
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
  >()
  const agentsMap = new Map<
    string,
    {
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
  >()
  const triggersMap = new Map<
    string,
    {
      count: number
      sessions: Set<string>
      replied: number
      silentSkipped: number
      errors: number
      totalTokens: number
    }
  >()
  let triggerGrandCount = 0
  let triggerGrandTokens = 0

  const botsById = new Map(bots.map((b) => [b.id, b]))
  const groupsByKey = new Map(config.listGroups().map((g) => [g.key, g]))
  const discovered = config.getDiscoveredChats()
  const groupNameByChatId = buildCrossBotGroupNameIndex(groupsByKey.values(), discovered.values())

  const botStatsAcc = new Map<
    string,
    {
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
      modelTokens: Map<string, { model: string; agentPreset: string; totalTokens: number }>
      latencies: number[]
    }
  >()

  const chatAcc = new Map<
    string,
    {
      botId: string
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
      modelTokens: Map<string, { model: string; agentPreset: string; totalTokens: number }>
      latencySum: number
      latencyCount: number
      lastActiveMs: number
    }
  >()

  const senderAcc = new Map<
    string,
    {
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
      modelTokens: Map<string, { model: string; agentPreset: string; totalTokens: number }>
      botTokens: Map<string, { botId: string; botName: string; totalTokens: number }>
      latencySum: number
      latencyCount: number
      lastActiveMs: number
    }
  >()

  let hasDirectListenerSteps = false
  let hasListenerActivity = false
  let hasErrorRows = false
  for (const row of wideRows) {
    if (Number(row.has_listener_step) === 1) hasDirectListenerSteps = true
    if (Number(row.has_listener_activity) === 1) hasListenerActivity = true
    if (Number(row.has_error_rows) === 1) hasErrorRows = true
    const cnt = Number(row.row_cnt) || 0
    const nonMarkerCnt = Number(row.non_marker_cnt) || 0
    const llmSteps = Number(row.llm_steps) || 0
    const nonMarkerLlmSteps = Number(row.non_marker_llm_steps) || 0
    const inTok = Number(row.input_tokens) || 0
    const outTok = Number(row.output_tokens) || 0
    const crTok = Number(row.cache_read_tokens) || 0
    const cwTok = Number(row.cache_write_tokens) || 0
    const rTok = Number(row.reasoning_tokens) || 0
    const rawTot = Number(row.raw_total_tokens) || 0
    const effTot = Number(row.eff_total_tokens) || 0
    const toolCalls = Number(row.tool_calls) || 0
    const toolErrors = Number(row.tool_errors) || 0
    const modelWeight = Number(row.model_weight) || 0
    const turnLatSum = Number(row.turn_lat_sum) || 0
    const turnLatCnt = Number(row.turn_lat_cnt) || 0
    const maxTs = Number(row.max_ts) || 0
    const kind = row.record_kind
    const outcome = row.outcome
    const agentKey = resolveAgentKeyFromCols(kind, row.trigger, row.agent_preset)

    // 4a. WindowTotals scalars
    current.inputTokens += inTok
    current.outputTokens += outTok
    current.cacheReadTokens += crTok
    current.cacheWriteTokens += cwTok
    current.reasoningTokens += rTok
    current.totalTokens += effTot
    current.toolCalls += toolCalls
    current.toolErrors += toolErrors

    if (kind === 'llm_step') {
      current.llmSteps += llmSteps
    } else if (kind === 'inbound') {
      if (outcome === 'ignored') current.ignored += cnt
      else current.inbound += cnt
    } else if (kind === 'triage') {
      current.triageTotal += cnt
      current.triageTokens += effTot
      if (outcome === 'silent') current.triageSilent += cnt
      else if (outcome === 'quick_reply') current.triageQuickReply += cnt
      else if (outcome === 'handoff') current.triageHandoff += cnt
      else if (outcome === 'fallback') {
        current.triageFallback += cnt
        current.triageHandoff += cnt
      }
    } else {
      if (row.trigger === 'schedule') current.scheduleRuns += cnt
      else if (row.trigger === 'reminder') current.reminderRuns += cnt
      else if (row.trigger === 'dreaming') current.dreamRuns += cnt

      if (outcome === 'replied' || outcome === 'quick_reply' || outcome === 'completed') {
        current.replied += cnt
      } else if (outcome === 'silent_skip') {
        current.silentSkipped += cnt
      } else if (outcome === 'ignored') {
        current.ignored += cnt
      } else if (outcome === 'aborted') {
        current.abortedTurns += cnt
      } else if (outcome === 'error') {
        current.errors += cnt
      }
    }

    // 4b. Models & Agents breakdowns
    const isStep = kind === 'llm_step' || kind === 'triage'
    if (nonMarkerCnt > 0 && (isStep || rawTot > 0)) {
      const stepDelta = kind === 'llm_step' ? nonMarkerLlmSteps : kind === 'triage' ? nonMarkerCnt : 0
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
        mCur.providerWeights.set(provider, (mCur.providerWeights.get(provider) ?? 0) + modelWeight)
      }
      if (agentKey) {
        mCur.agentWeights.set(agentKey, (mCur.agentWeights.get(agentKey) ?? 0) + modelWeight)
      }
      mCur.steps += stepDelta
      mCur.inputTokens += inTok
      mCur.cacheReadTokens += crTok
      mCur.cacheWriteTokens += cwTok
      mCur.outputTokens += outTok
      mCur.reasoningTokens += rTok
      mCur.totalTokens += rawTot
      modelsMap.set(mKey, mCur)

      const effAgentKey = agentKey || UNATTRIBUTED_AGENT_KEY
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
      aCur.inputTokens += inTok
      aCur.cacheReadTokens += crTok
      aCur.cacheWriteTokens += cwTok
      aCur.outputTokens += outTok
      aCur.reasoningTokens += rTok
      aCur.totalTokens += rawTot
      if (rawModel && (rawTot > 0 || isStep)) {
        const subKey = rawModel.toLowerCase()
        const existingSub = aCur.modelTokens.get(subKey)
        if (existingSub) existingSub.totalTokens += rawTot
        else aCur.modelTokens.set(subKey, { model: rawModel, totalTokens: rawTot })
      }
      agentsMap.set(effAgentKey, aCur)
    }

    // 4c. Trigger breakdown
    const effTrigger =
      kind === 'triage'
        ? 'triage'
        : row.trigger.trim() || (row.chat_type === 'p2p' ? 'p2p' : 'mention')
    const tCur = triggersMap.get(effTrigger) ?? {
      count: 0,
      sessions: new Set<string>(),
      replied: 0,
      silentSkipped: 0,
      errors: 0,
      totalTokens: 0,
    }
    tCur.totalTokens += rawTot
    triggerGrandTokens += rawTot
    if (kind === 'turn' || kind === 'proactive' || kind === 'triage') {
      tCur.count += cnt
      triggerGrandCount += cnt
      if (outcome === 'replied' || outcome === 'quick_reply' || outcome === 'completed') {
        tCur.replied += cnt
      }
      if (outcome === 'silent_skip' || (kind === 'triage' && outcome === 'silent')) {
        tCur.silentSkipped += cnt
      }
      if (outcome === 'error' || outcome === 'fallback') {
        tCur.errors += cnt
      }
    }
    triggersMap.set(effTrigger, tCur)

    // 4d. Error breakdown handled by selective queryErrorBreakdownSql when hasErrorRows is true

    // 4e. Bot stats
    if (row.bot_id && row.bot_id !== 'system') {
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
      bCur.totalTokens += rawTot
      bCur.inputTokens += inTok
      bCur.cacheReadTokens += crTok
      bCur.cacheWriteTokens += cwTok
      bCur.outputTokens += outTok
      bCur.promptTokens += inTok + crTok + cwTok
      addTopModelSummary(bCur.modelTokens, row.model, agentKey, rawTot)
      if (kind === 'inbound' && outcome !== 'ignored') {
        bCur.inbound += cnt
      } else if (kind === 'turn' || kind === 'proactive') {
        if (outcome === 'replied' || outcome === 'quick_reply' || outcome === 'completed') {
          bCur.replied += cnt
        } else if (outcome === 'silent_skip') {
          bCur.silentSkipped += cnt
        } else if (outcome === 'error') {
          bCur.errors += cnt
        }
      }
      botStatsAcc.set(row.bot_id, bCur)
    }

    // 4f. Chat ranking
    if (row.chat_id && row.bot_id && row.bot_id !== 'system') {
      const key = buildGroupKey(row.bot_id, row.chat_id)
      const isKnownGroup = Boolean(groupsByKey.has(key) || groupNameByChatId.has(row.chat_id))
      const inferredType: 'group' | 'p2p' | 'internal' =
        isInternalChatId(row.chat_id) || row.chat_type === 'internal'
          ? 'internal'
          : !isKnownGroup && (row.chat_type === 'p2p' || row.trigger === 'p2p')
            ? 'p2p'
            : 'group'
      const cCur = chatAcc.get(key) ?? {
        botId: row.bot_id,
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
      if (inferredType === 'internal') {
        cCur.chatType = 'internal'
      } else if (inferredType === 'p2p' && cCur.chatType === 'group' && !isKnownGroup) {
        cCur.chatType = 'p2p'
      }
      if (cCur.chatType === 'p2p' && !cCur.peerName && row.sender_type !== 'bot') {
        const resolvedSender = senderResolver.resolve(row)
        if (resolvedSender && resolvedSender.senderType === 'user' && resolvedSender.hasReadableName) {
          cCur.peerName = resolvedSender.senderName
        } else if (isReadableSenderName(row.sender_name, row.sender_id)) {
          cCur.peerName = row.sender_name.trim()
        }
      }
      cCur.totalTokens += rawTot
      cCur.inputTokens += inTok
      cCur.cacheReadTokens += crTok
      cCur.cacheWriteTokens += cwTok
      cCur.outputTokens += outTok
      cCur.promptTokens += inTok + crTok + cwTok
      addTopModelSummary(cCur.modelTokens, row.model, agentKey, rawTot)
      cCur.lastActiveMs = Math.max(cCur.lastActiveMs, maxTs)
      if (kind === 'inbound' && outcome !== 'ignored') {
        cCur.inbound += cnt
      } else if (kind === 'turn' || kind === 'proactive') {
        if (outcome === 'replied' || outcome === 'quick_reply' || outcome === 'completed') {
          cCur.replied += cnt
          cCur.latencySum += turnLatSum
          cCur.latencyCount += turnLatCnt
        } else if (outcome === 'error') {
          cCur.errors += cnt
        }
      }
      chatAcc.set(key, cCur)
    }

    // 4g. Sender ranking
    const resolvedSender = senderResolver.resolve(row)
    if (resolvedSender) {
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
      sCur.totalTokens += rawTot
      sCur.inputTokens += inTok
      sCur.cacheReadTokens += crTok
      sCur.cacheWriteTokens += cwTok
      sCur.outputTokens += outTok
      sCur.promptTokens += inTok + crTok + cwTok
      addTopModelSummary(sCur.modelTokens, row.model, agentKey, rawTot)
      if (row.bot_id && row.bot_id !== 'system' && rawTot > 0) {
        const botName = botsById.get(row.bot_id)?.name ?? row.bot_id
        const prevBot = sCur.botTokens.get(row.bot_id)
        if (prevBot) prevBot.totalTokens += rawTot
        else sCur.botTokens.set(row.bot_id, { botId: row.bot_id, botName, totalTokens: rawTot })
      }
      sCur.lastActiveMs = Math.max(sCur.lastActiveMs, maxTs)
      if (kind === 'llm_step') {
        sCur.llmSteps += nonMarkerLlmSteps
      } else if (kind === 'inbound' && outcome !== 'ignored') {
        sCur.inbound += cnt
      } else if (kind === 'turn' || kind === 'proactive') {
        if (outcome === 'replied' || outcome === 'quick_reply' || outcome === 'completed') {
          sCur.replied += cnt
          sCur.latencySum += turnLatSum
          sCur.latencyCount += turnLatCnt
        } else if (outcome === 'silent_skip') {
          sCur.silentSkipped += cnt
        } else if (outcome === 'error') {
          sCur.errors += cnt
        }
      }
      senderAcc.set(resolvedSender.senderId, sCur)
    }
  }

  // 5. Stream exact distinct session counts across all dimensions + series buckets (zero-array heap)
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
      current.sessions.add(sessionId)
      if (bucketIdx >= 0 && bucketIdx < seriesSessionSets.length) {
        seriesSessionSets[bucketIdx]!.add(sessionId)
      }
      if (countForAgent === 1) {
        agentsMap.get(agentKey)?.sessions.add(sessionId)
      }
      triggersMap.get(effTrigger)?.sessions.add(sessionId)
      if (rowBotId && rowBotId !== 'system') {
        botStatsAcc.get(rowBotId)?.sessions.add(sessionId)
        if (rowChatId) {
          chatAcc.get(buildGroupKey(rowBotId, rowChatId))?.sessions.add(sessionId)
        }
      }
      if (rowSenderId || rowSenderName) {
        const resolved = senderResolver.resolve({
          bot_id: rowBotId,
          sender_id: rowSenderId,
          sender_name: rowSenderName,
          sender_type: rowSenderType,
        })
        if (resolved) {
          senderAcc.get(resolved.senderId)?.sessions.add(sessionId)
        }
      }
    },
  )

  // 6. Stream latency samples into `current`, `series` buckets, and `botStats` (zero-array heap)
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
          current.triageLatencies.push(latencyMs)
        }
        return
      }
      if (outcome !== 'replied' && outcome !== 'quick_reply' && outcome !== 'completed') {
        return
      }
      if (recordKind === 'proactive') {
        if (latencyMs !== null && latencyMs >= 0) {
          current.proactiveLatencies.push(latencyMs)
        }
        return
      }
      if (latencyMs !== null && latencyMs >= 0) {
        current.latencies.push(latencyMs)
        const bIdx = Math.floor((timestampMs - fromMs) / spec.bucketSpanMs)
        if (bIdx >= 0 && bIdx < seriesLatencies.length) {
          seriesLatencies[bIdx]!.push(latencyMs)
        }
        if (rowBotId && rowBotId !== 'system') {
          botStatsAcc.get(rowBotId)?.latencies.push(latencyMs)
        }
      }
      if (queueWaitMs !== null && queueWaitMs >= 0) {
        current.queueWaitLatencies.push(queueWaitMs)
        if (queueWaitMs >= 1_000) current.queuedTurnCount += 1
      }
      if (execMs !== null && execMs >= 0) {
        current.execLatencies.push(execMs)
      }
    },
  )

  // 7. Materialize series (24/28/30 buckets)
  const seriesByIdx = new Map<number, SeriesBucketSqlRow>()
  for (const row of seriesSqlRows) {
    seriesByIdx.set(Number(row.bucket_idx), row)
  }
  const series: ObservabilitySeriesPoint[] = Array.from({ length: spec.bucketCount }, (_, idx) => {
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

  // 8. Finalize models, agents, triggers, errors, botStats, chatRanking, senderRanking
  const models: ObservabilityModelBreakdown[] = [...modelsMap.values()]
    .filter((m) => m.totalTokens > 0 || m.steps > 0)
    .sort((a, b) => b.totalTokens - a.totalTokens || b.steps - a.steps)
    .slice(0, 12)
    .map((m) => {
      const promptTotal = m.inputTokens + m.cacheReadTokens + m.cacheWriteTokens
      const cacheHitRate =
        promptTotal > 0 ? Math.round((m.cacheReadTokens / promptTotal) * 1000) / 10 : 0
      const sharePct =
        current.totalTokens > 0 ? Math.round((m.totalTokens / current.totalTokens) * 1000) / 10 : 0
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
        cacheHitRate,
        sharePct,
      }
    })

  const agents: ObservabilityAgentBreakdown[] = [...agentsMap.values()]
    .filter((a) => a.totalTokens > 0 || a.steps > 0)
    .sort((a, b) => b.totalTokens - a.totalTokens || b.steps - a.steps)
    .slice(0, 12)
    .map((a) => {
      const promptTotal = a.inputTokens + a.cacheReadTokens + a.cacheWriteTokens
      const cacheHitRate =
        promptTotal > 0 ? Math.round((a.cacheReadTokens / promptTotal) * 1000) / 10 : 0
      const sharePct =
        current.totalTokens > 0 ? Math.round((a.totalTokens / current.totalTokens) * 1000) / 10 : 0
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
          sharePct:
            a.totalTokens > 0 ? Math.round((m.totalTokens / a.totalTokens) * 1000) / 10 : 0,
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
        cacheHitRate,
        sharePct,
        models: subModels,
      }
    })

  const triggers: ObservabilityTriggerBreakdown[] = [...triggersMap.entries()]
    .filter(([, v]) => v.count > 0 || v.totalTokens > 0 || v.sessions.size > 0)
    .sort((a, b) => b[1].totalTokens - a[1].totalTokens || b[1].count - a[1].count)
    .map(([trigger, v]) => {
      const sharePct =
        triggerGrandTokens > 0
          ? Math.round((v.totalTokens / triggerGrandTokens) * 1000) / 10
          : triggerGrandCount > 0
            ? Math.round((v.count / triggerGrandCount) * 1000) / 10
            : 0
      return {
        trigger,
        count: v.count,
        sessions: v.sessions.size,
        replied: v.replied,
        silentSkipped: v.silentSkipped,
        errors: v.errors,
        totalTokens: v.totalTokens,
        sharePct,
      }
    })

  const errors: ObservabilityErrorBreakdown[] = hasErrorRows
    ? queryErrorBreakdownSql(db, fromMs, toMs, botId, chatId, senderFilter, preferTableScan)
    : []

  const botStats = new Map<
    string,
    {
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
  >()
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

  const chatRanking: ObservabilityChatRow[] = [...chatAcc.entries()]
    .filter(([, v]) => v.chatType !== 'internal')
    .sort(
      (a, b) =>
        b[1].totalTokens - a[1].totalTokens ||
        b[1].inbound - a[1].inbound ||
        b[1].lastActiveMs - a[1].lastActiveMs,
    )
    .slice(0, 16)
    .map(([key, v]) => {
      const bot = botsById.get(v.botId)
      const grp = groupsByKey.get(key)
      const disc = discovered.get(key)
      let resolvedType: 'group' | 'p2p' = v.chatType === 'p2p' ? 'p2p' : 'group'
      let resolvedName: string
      if (resolvedType === 'p2p') {
        const peerName =
          v.peerName ||
          targetResolver?.resolveChatTarget(v.botId, v.chatId, { chatType: 'p2p' }).userName
        resolvedName = peerName ? `私聊 · ${peerName}` : '私聊'
      } else {
        const directGroupName =
          (isReadableChatName(grp?.chatName, v.chatId) ? grp!.chatName.trim() : undefined) ||
          (isReadableChatName(disc?.name, v.chatId) ? disc!.name.trim() : undefined) ||
          (() => {
            const direct = config.resolveChatName(v.botId, v.chatId)
            return isReadableChatName(direct, v.chatId) ? direct!.trim() : undefined
          })() ||
          groupNameByChatId.get(v.chatId)
        if (directGroupName) {
          resolvedName = directGroupName
        } else if (targetResolver) {
          const target = targetResolver.resolveChatTarget(v.botId, v.chatId)
          resolvedType = target.chatType
          resolvedName = formatChatDisplayName(target)
        } else {
          resolvedName = '未命名群聊'
        }
      }
      const cacheHitRate =
        v.promptTokens > 0 ? Math.round((v.cacheReadTokens / v.promptTokens) * 1000) / 10 : 0
      return {
        key,
        botId: v.botId,
        botName: bot?.name ?? v.botId,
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
        cacheHitRate,
        avgLatencyMs: v.latencyCount > 0 ? Math.round(v.latencySum / v.latencyCount) : 0,
        lastActiveMs: v.lastActiveMs,
      }
    })

  const senderRanking: ObservabilitySenderRow[] = [...senderAcc.values()]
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
      const cacheHitRate =
        v.promptTokens > 0 ? Math.round((v.cacheReadTokens / v.promptTokens) * 1000) / 10 : 0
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
        cacheHitRate,
        avgLatencyMs: v.latencyCount > 0 ? Math.round(v.latencySum / v.latencyCount) : 0,
        lastActiveMs: v.lastActiveMs,
      }
    })

  // 9. Listeners & Heatmap via SQL pushdown (hourly rollups when unfiltered by chat/sender)
  const listeners = queryListenerSummarySql(
    db,
    config,
    fromMs,
    toMs,
    { botId, chatId, senderId },
    senderFilter,
    hasListenerActivity,
    hasDirectListenerSteps,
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
  let heatmap: ObservabilityHeatmapResult
  if (!chatId && !senderId) {
    heatmap = queryHeatmapFromHourlyRollups(db, heatmapFromMs, heatmapToMs, botId, heatmapWindow)
  } else {
    let heatmapSenderFilter = senderFilter
    if (senderId && spec.window === '24h') {
      const hmSeeds = fetchDistinctSenderSeedsInRange(db, heatmapFromMs, heatmapToMs, botId, chatId)
      const hmMergedSeeds = prevSenderSeeds.length > 0 ? [...prevSenderSeeds, ...hmSeeds] : hmSeeds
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
    heatmap = buildHeatmapFromBuckets(heatmapBuckets, heatmapWindow)
  }

  return {
    current,
    series,
    models,
    agents,
    triggers,
    listeners,
    errors,
    heatmap,
    botStats,
    chatRanking,
    senderRanking,
    senderFilterOptions,
    unresolvedSenderChats,
    senderResolver,
    ...(senderFilter ? { senderFilter } : {}),
  }
}
