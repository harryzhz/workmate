import { buildGroupKey } from '@workmate/channel-lark'
import type {
  ObservabilityAgentBreakdown,
  ObservabilityChatFilterOption,
  ObservabilityChatRow,
  ObservabilityErrorBreakdown,
  ObservabilityHeatmapCell,
  ObservabilityListenerRuleRow,
  ObservabilityListenerSummary,
  ObservabilityModelBreakdown,
  ObservabilityRankModelSummary,
  ObservabilitySenderBotSummary,
  ObservabilitySenderFilterOption,
  ObservabilitySenderRow,
  ObservabilityTriggerBreakdown,
  ObservabilityWindow,
} from '../../observability-types.js'
import {
  buildCrossBotGroupNameIndex,
  formatChatDisplayName,
  isInternalChatId,
  isReadableChatName,
  type ChatTargetResolver,
} from '../chat-target-resolver.js'
import type { ConfigRepo } from '../config-repo.js'
import {
  collectManagedBotSenderIds,
  isManagedPeerBotSender,
  isReadableSenderName,
  type ResolvedSenderIdentity,
  type SenderIdentityResolver,
} from './sender-identity.js'
import {
  addTopModelToken,
  buildLatencyHistogram,
  calcPercentiles,
  finalizeTopModels,
  isToolErrorMarkerRow,
  P2P_CHAT_FILTER_VALUE,
  resolveEventAgentKey,
  TRIAGE_AGENT_KEY,
  UNATTRIBUTED_AGENT_KEY,
  type RawUsageEventRow,
} from './window-totals.js'

export function buildModelBreakdown(
  rows: readonly RawUsageEventRow[],
  grandTotalTokens: number,
): ObservabilityModelBreakdown[] {
  const map = new Map<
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

  for (const row of rows) {
    if (isToolErrorMarkerRow(row)) continue
    const tot = row.total_tokens || 0
    const isStep = row.record_kind === 'llm_step' || row.record_kind === 'triage'
    if (!isStep && tot === 0) continue
    const rawModel = row.model.trim()
    const key = rawModel ? rawModel.toLowerCase() : '__unattributed__'
    const cur = map.get(key) ?? {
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
    if (!cur.model && rawModel) {
      cur.model = rawModel
    }
    const stepDelta = row.record_kind === 'llm_step' ? (row.step_count && row.step_count > 0 ? row.step_count : 1) : 1
    const weight = Math.max(stepDelta, tot)
    const provider = row.provider.trim()
    if (provider) {
      cur.providerWeights.set(provider, (cur.providerWeights.get(provider) ?? 0) + weight)
    }
    const agentKey = resolveEventAgentKey(row)
    if (agentKey) {
      cur.agentWeights.set(agentKey, (cur.agentWeights.get(agentKey) ?? 0) + weight)
    }
    if (isStep) cur.steps += stepDelta
    cur.inputTokens += row.input_tokens || 0
    cur.cacheReadTokens += row.cache_read_tokens || 0
    cur.cacheWriteTokens += row.cache_write_tokens || 0
    cur.outputTokens += row.output_tokens || 0
    cur.reasoningTokens += row.reasoning_tokens || 0
    cur.totalTokens += tot
    map.set(key, cur)
  }

  return [...map.values()]
    .filter((m) => m.totalTokens > 0 || m.steps > 0)
    .sort((a, b) => b.totalTokens - a.totalTokens || b.steps - a.steps)
    .slice(0, 12)
    .map((m) => {
      const promptTotal = m.inputTokens + m.cacheReadTokens + m.cacheWriteTokens
      const cacheHitRate =
        promptTotal > 0 ? Math.round((m.cacheReadTokens / promptTotal) * 1000) / 10 : 0
      const sharePct =
        grandTotalTokens > 0 ? Math.round((m.totalTokens / grandTotalTokens) * 1000) / 10 : 0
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
}

export function buildAgentBreakdown(
  rows: readonly RawUsageEventRow[],
  grandTotalTokens: number,
): ObservabilityAgentBreakdown[] {
  const map = new Map<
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

  for (const row of rows) {
    if (isToolErrorMarkerRow(row)) continue
    const tot = row.total_tokens || 0
    const isStep = row.record_kind === 'llm_step' || row.record_kind === 'triage'
    if (!isStep && tot === 0) continue
    const agentKey = resolveEventAgentKey(row) || UNATTRIBUTED_AGENT_KEY
    const cur = map.get(agentKey) ?? {
      agentKey,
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
    if (row.session_id) cur.sessions.add(row.session_id)
    if (isStep) {
      cur.steps +=
        row.record_kind === 'llm_step'
          ? row.step_count && row.step_count > 0
            ? row.step_count
            : 1
          : 1
    }
    cur.inputTokens += row.input_tokens || 0
    cur.cacheReadTokens += row.cache_read_tokens || 0
    cur.cacheWriteTokens += row.cache_write_tokens || 0
    cur.outputTokens += row.output_tokens || 0
    cur.reasoningTokens += row.reasoning_tokens || 0
    cur.totalTokens += tot

    const rawModel = row.model.trim()
    if (rawModel && (tot > 0 || isStep)) {
      const mKey = rawModel.toLowerCase()
      const existing = cur.modelTokens.get(mKey)
      if (existing) {
        existing.totalTokens += tot
      } else {
        cur.modelTokens.set(mKey, { model: rawModel, totalTokens: tot })
      }
    }
    map.set(agentKey, cur)
  }

  return [...map.values()]
    .filter((a) => a.totalTokens > 0 || a.steps > 0)
    .sort((a, b) => b.totalTokens - a.totalTokens || b.steps - a.steps)
    .slice(0, 12)
    .map((a) => {
      const promptTotal = a.inputTokens + a.cacheReadTokens + a.cacheWriteTokens
      const cacheHitRate =
        promptTotal > 0 ? Math.round((a.cacheReadTokens / promptTotal) * 1000) / 10 : 0
      const sharePct =
        grandTotalTokens > 0 ? Math.round((a.totalTokens / grandTotalTokens) * 1000) / 10 : 0
      const kind: ObservabilityAgentBreakdown['kind'] =
        a.agentKey === TRIAGE_AGENT_KEY
          ? 'triage'
          : a.agentKey === UNATTRIBUTED_AGENT_KEY
            ? 'unknown'
            : 'runtime'
      const models = [...a.modelTokens.values()]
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
        models,
      }
    })
}

export function buildTriggerBreakdown(
  rows: readonly RawUsageEventRow[],
): ObservabilityTriggerBreakdown[] {
  const map = new Map<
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
  let grandCount = 0
  let grandTokens = 0

  for (const row of rows) {
    const trigger =
      row.record_kind === 'triage'
        ? 'triage'
        : row.trigger.trim() || (row.chat_type === 'p2p' ? 'p2p' : 'mention')
    const cur = map.get(trigger) ?? {
      count: 0,
      sessions: new Set<string>(),
      replied: 0,
      silentSkipped: 0,
      errors: 0,
      totalTokens: 0,
    }
    const tok = row.total_tokens || 0
    cur.totalTokens += tok
    grandTokens += tok
    if (row.session_id) cur.sessions.add(row.session_id)
    if (
      row.record_kind === 'turn' ||
      row.record_kind === 'proactive' ||
      row.record_kind === 'triage'
    ) {
      cur.count += 1
      grandCount += 1
      if (row.outcome === 'replied' || row.outcome === 'quick_reply' || row.outcome === 'completed') {
        cur.replied += 1
      }
      if (row.outcome === 'silent_skip' || (row.record_kind === 'triage' && row.outcome === 'silent')) {
        cur.silentSkipped += 1
      }
      if (row.outcome === 'error' || row.outcome === 'fallback') {
        cur.errors += 1
      }
    }
    map.set(trigger, cur)
  }

  return [...map.entries()]
    .filter(([, v]) => v.count > 0 || v.totalTokens > 0 || v.sessions.size > 0)
    .sort((a, b) => b[1].totalTokens - a[1].totalTokens || b[1].count - a[1].count)
    .map(([trigger, v]) => {
      const sharePct =
        grandTokens > 0
          ? Math.round((v.totalTokens / grandTokens) * 1000) / 10
          : grandCount > 0
            ? Math.round((v.count / grandCount) * 1000) / 10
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
}

type ListenerSummaryFilters = {
  readonly botId: string
  readonly chatId: string
  readonly senderId: string
}

type ListenerBotRecord = ReturnType<ConfigRepo['listBots']>[number]
type ListenerGroupRecord = ReturnType<ConfigRepo['listGroups']>[number]
type ListenerGroupsByKey = ReadonlyMap<string, ListenerGroupRecord>
type ListenerDiscoveredChats = ReturnType<ConfigRepo['getDiscoveredChats']>

interface ListenerRuleMeta {
  readonly ruleKey: string
  readonly ruleName: string
  readonly kind: 'group' | 'delegation'
  readonly templateKey?: string
  readonly enabled: boolean
}

interface ListenerRuleSeed {
  readonly botId: string
  readonly chatId: string
  readonly ruleName: string
  readonly templateKey?: string
  readonly kind: 'group' | 'delegation'
  readonly enabled: boolean
}

interface ListenerRuleAcc {
  botId: string
  chatId: string
  ruleName: string
  templateKey?: string
  kind: 'group' | 'delegation'
  enabled: boolean
  inboundHits: number
  replied: number
  silentSkipped: number
  triageSilent: number
  workerSilent: number
  errors: number
  totalTokens: number
  allLatencies: number[]
  repliedLatencies: number[]
  silentLatencies: number[]
  lastTriggeredAtMs: number
}

interface ListenerSessionIndex {
  readonly triageSilentSessionIds: ReadonlySet<string>
  readonly sessionRuleMap: ReadonlyMap<string, string>
}

function resolveListenerRuleMeta(
  row: RawUsageEventRow,
  groupsByKey: ListenerGroupsByKey,
): ListenerRuleMeta | null {
  if (!row.bot_id || row.bot_id === 'system' || !row.chat_id || row.chat_type === 'p2p') {
    return null
  }
  const explicitName = (row.listener_name ?? '').trim()
  const isListenerRow = row.trigger === 'listener' || explicitName.length > 0
  if (!isListenerRow) return null

  const groupKey = buildGroupKey(row.bot_id, row.chat_id)
  const grp = groupsByKey.get(groupKey)
  const isDelegation =
    row.silence_source === 'delegation' || explicitName === '委派事项跟进'
  const ruleName =
    explicitName ||
    (isDelegation ? '委派事项跟进' : grp?.listener.name?.trim() || '主动监听')
  const kind: 'group' | 'delegation' = isDelegation ? 'delegation' : 'group'
  const enabled = kind === 'delegation' ? false : Boolean(grp?.enabled && grp?.listener.enabled)
  const templateKey =
    kind === 'group' && grp?.listener.templateKey ? grp.listener.templateKey : undefined
  return {
    ruleKey: `${row.bot_id}:${row.chat_id}:${ruleName}`,
    ruleName,
    kind,
    ...(templateKey ? { templateKey } : {}),
    enabled,
  }
}

function indexListenerSessions(
  rows: readonly RawUsageEventRow[],
  groupsByKey: ListenerGroupsByKey,
): ListenerSessionIndex {
  const triageSilentSessionIds = new Set<string>()
  const sessionRuleMap = new Map<string, string>()
  for (const row of rows) {
    if (row.record_kind === 'triage' && row.outcome === 'silent' && row.session_id) {
      triageSilentSessionIds.add(row.session_id)
    }
    if (row.session_id && row.record_kind !== 'llm_step') {
      const meta = resolveListenerRuleMeta(row, groupsByKey)
      if (meta) sessionRuleMap.set(row.session_id, meta.ruleKey)
    }
  }
  return { triageSilentSessionIds, sessionRuleMap }
}

function ensureListenerRuleAcc(
  rulesMap: Map<string, ListenerRuleAcc>,
  ruleKey: string,
  seed: ListenerRuleSeed,
): ListenerRuleAcc {
  let acc = rulesMap.get(ruleKey)
  if (acc) return acc
  acc = {
    botId: seed.botId,
    chatId: seed.chatId,
    ruleName: seed.ruleName,
    ...(seed.templateKey ? { templateKey: seed.templateKey } : {}),
    kind: seed.kind,
    enabled: seed.enabled,
    inboundHits: 0,
    replied: 0,
    silentSkipped: 0,
    triageSilent: 0,
    workerSilent: 0,
    errors: 0,
    totalTokens: 0,
    allLatencies: [],
    repliedLatencies: [],
    silentLatencies: [],
    lastTriggeredAtMs: 0,
  }
  rulesMap.set(ruleKey, acc)
  return acc
}

function ensureListenerRuleAccFromRow(
  rulesMap: Map<string, ListenerRuleAcc>,
  row: RawUsageEventRow,
  meta: ListenerRuleMeta,
): ListenerRuleAcc {
  return ensureListenerRuleAcc(rulesMap, meta.ruleKey, {
    botId: row.bot_id,
    chatId: row.chat_id,
    ruleName: meta.ruleName,
    ...(meta.templateKey ? { templateKey: meta.templateKey } : {}),
    kind: meta.kind,
    enabled: meta.enabled,
  })
}

function seedConfiguredListenerRules(
  config: ConfigRepo,
  filters: ListenerSummaryFilters,
  rulesMap: Map<string, ListenerRuleAcc>,
): number {
  if (filters.chatId === P2P_CHAT_FILTER_VALUE) return 0
  let configuredRules = 0
  for (const grp of config.listGroups(filters.botId || undefined)) {
    if (!grp.enabled || !grp.listener.enabled) continue
    if (filters.chatId && grp.chatId !== filters.chatId) continue
    configuredRules += 1
    if (filters.senderId) continue
    const ruleName = grp.listener.name.trim() || '主动监听'
    const ruleKey = `${grp.botId}:${grp.chatId}:${ruleName}`
    ensureListenerRuleAcc(rulesMap, ruleKey, {
      botId: grp.botId,
      chatId: grp.chatId,
      ruleName,
      ...(grp.listener.templateKey ? { templateKey: grp.listener.templateKey } : {}),
      kind: 'group',
      enabled: true,
    })
  }
  return configuredRules
}

function recordListenerTokenAndTime(acc: ListenerRuleAcc, tok: number, ts: number): void {
  acc.totalTokens += tok
  if (ts > acc.lastTriggeredAtMs) acc.lastTriggeredAtMs = ts
}

function accumulateListenerLlmStepRow(
  row: RawUsageEventRow,
  groupsByKey: ListenerGroupsByKey,
  sessionRuleMap: ReadonlyMap<string, string>,
  rulesMap: Map<string, ListenerRuleAcc>,
  tok: number,
  ts: number,
): void {
  const mappedKey = row.session_id ? sessionRuleMap.get(row.session_id) : undefined
  if (mappedKey) {
    const acc = rulesMap.get(mappedKey)
    if (acc) recordListenerTokenAndTime(acc, tok, ts)
    return
  }
  const meta = resolveListenerRuleMeta(row, groupsByKey)
  if (!meta) return
  const acc = ensureListenerRuleAccFromRow(rulesMap, row, meta)
  recordListenerTokenAndTime(acc, tok, ts)
}

function isTriageSilentTurn(
  row: RawUsageEventRow,
  triageSilentSessionIds: ReadonlySet<string>,
): boolean {
  if (row.silence_source === 'triage') return true
  if (row.silence_source || !row.session_id) return false
  return triageSilentSessionIds.has(row.session_id) || row.session_id.startsWith('triage-')
}

function applyListenerTurnOutcome(
  acc: ListenerRuleAcc,
  row: RawUsageEventRow,
  triageSilentSessionIds: ReadonlySet<string>,
): void {
  const lat = row.latency_ms !== null && row.latency_ms >= 0 ? row.latency_ms : null
  if (row.outcome === 'replied' || row.outcome === 'quick_reply' || row.outcome === 'completed') {
    acc.replied += 1
    if (lat === null) return
    acc.allLatencies.push(lat)
    acc.repliedLatencies.push(lat)
    return
  }
  if (row.outcome === 'silent_skip') {
    acc.silentSkipped += 1
    if (isTriageSilentTurn(row, triageSilentSessionIds)) acc.triageSilent += 1
    else acc.workerSilent += 1
    if (lat === null) return
    acc.allLatencies.push(lat)
    acc.silentLatencies.push(lat)
    return
  }
  if (row.outcome === 'error' || row.outcome === 'aborted') {
    acc.errors += 1
    if (lat !== null) acc.allLatencies.push(lat)
  }
}

function accumulateListenerRows(
  rows: readonly RawUsageEventRow[],
  groupsByKey: ListenerGroupsByKey,
  sessionIndex: ListenerSessionIndex,
  rulesMap: Map<string, ListenerRuleAcc>,
): void {
  for (const row of rows) {
    const tok = row.total_tokens || 0
    const ts = row.timestamp_ms || 0
    if (row.record_kind === 'llm_step') {
      accumulateListenerLlmStepRow(
        row,
        groupsByKey,
        sessionIndex.sessionRuleMap,
        rulesMap,
        tok,
        ts,
      )
      continue
    }
    const meta = resolveListenerRuleMeta(row, groupsByKey)
    if (!meta) continue
    const acc = ensureListenerRuleAccFromRow(rulesMap, row, meta)
    recordListenerTokenAndTime(acc, tok, ts)
    if (row.record_kind === 'inbound') {
      if (row.outcome !== 'ignored') acc.inboundHits += 1
      continue
    }
    if (row.record_kind === 'turn') {
      applyListenerTurnOutcome(acc, row, sessionIndex.triageSilentSessionIds)
    }
  }
}

function resolveListenerChatName(
  config: ConfigRepo,
  acc: ListenerRuleAcc,
  groupsByKey: ListenerGroupsByKey,
  discovered: ListenerDiscoveredChats,
  groupNameByChatId: ReadonlyMap<string, string>,
  targetResolver?: ChatTargetResolver,
): string {
  const groupKey = buildGroupKey(acc.botId, acc.chatId)
  const grp = groupsByKey.get(groupKey)
  if (isReadableChatName(grp?.chatName, acc.chatId)) return grp!.chatName.trim()
  const disc = discovered.get(groupKey)
  if (isReadableChatName(disc?.name, acc.chatId)) return disc!.name.trim()
  const direct = config.resolveChatName(acc.botId, acc.chatId)
  if (isReadableChatName(direct, acc.chatId)) return direct!.trim()
  const crossBotName = groupNameByChatId.get(acc.chatId)
  if (crossBotName) return crossBotName
  return targetResolver
    ? formatChatDisplayName(targetResolver.resolveChatTarget(acc.botId, acc.chatId))
    : '未命名群聊'
}

function buildListenerRuleRows(
  config: ConfigRepo,
  rulesMap: ReadonlyMap<string, ListenerRuleAcc>,
  botsById: ReadonlyMap<string, ListenerBotRecord>,
  groupsByKey: ListenerGroupsByKey,
  discovered: ListenerDiscoveredChats,
  groupNameByChatId: ReadonlyMap<string, string>,
  targetResolver?: ChatTargetResolver,
): ObservabilityListenerRuleRow[] {
  const ruleRows: ObservabilityListenerRuleRow[] = []
  for (const [key, acc] of rulesMap.entries()) {
    const resolvedHits = acc.replied + acc.silentSkipped + acc.errors
    const hits = Math.max(resolvedHits, acc.inboundHits)
    const bot = botsById.get(acc.botId)
    const chatName = resolveListenerChatName(
      config,
      acc,
      groupsByKey,
      discovered,
      groupNameByChatId,
      targetResolver,
    )
    const pct = calcPercentiles(acc.allLatencies)
    const repPct = calcPercentiles(acc.repliedLatencies)
    const silPct = calcPercentiles(acc.silentLatencies)
    const replyRate = hits > 0 ? Math.round((acc.replied / hits) * 1000) / 10 : 0
    const silentRate = hits > 0 ? Math.round((acc.silentSkipped / hits) * 1000) / 10 : 0
    ruleRows.push({
      key,
      botId: acc.botId,
      botName: bot?.name ?? acc.botId,
      chatId: acc.chatId,
      chatName,
      ruleName: acc.ruleName,
      ...(acc.templateKey ? { templateKey: acc.templateKey } : {}),
      kind: acc.kind,
      enabled: acc.enabled,
      hits,
      replied: acc.replied,
      silentSkipped: acc.silentSkipped,
      triageSilent: acc.triageSilent,
      workerSilent: acc.workerSilent,
      errors: acc.errors,
      replyRate,
      silentRate,
      totalTokens: acc.totalTokens,
      avgLatencyMs: pct.avgMs,
      p50LatencyMs: pct.p50Ms,
      p95LatencyMs: pct.p95Ms,
      maxLatencyMs: pct.maxMs,
      repliedAvgLatencyMs: repPct.avgMs,
      silentAvgLatencyMs: silPct.avgMs,
      latencySamples: pct.samples,
      latencyHistogram: buildLatencyHistogram(acc.allLatencies),
      lastTriggeredAtMs: acc.lastTriggeredAtMs,
    })
  }

  ruleRows.sort(
    (a, b) =>
      b.hits - a.hits ||
      b.totalTokens - a.totalTokens ||
      b.p95LatencyMs - a.p95LatencyMs ||
      Number(b.enabled) - Number(a.enabled) ||
      a.ruleName.localeCompare(b.ruleName, 'zh-CN'),
  )
  return ruleRows
}

function summarizeListenerTotals(
  configuredRules: number,
  rulesMap: ReadonlyMap<string, ListenerRuleAcc>,
  ruleRows: ObservabilityListenerRuleRow[],
): ObservabilityListenerSummary {
  let activeRules = 0
  let totalHits = 0
  let totalReplied = 0
  let totalSilentSkipped = 0
  let totalTriageSilent = 0
  let totalWorkerSilent = 0
  let totalErrors = 0
  let totalTokens = 0

  for (const row of ruleRows) {
    if (row.hits > 0) activeRules += 1
    totalHits += row.hits
    totalReplied += row.replied
    totalSilentSkipped += row.silentSkipped
    totalTriageSilent += row.triageSilent
    totalWorkerSilent += row.workerSilent
    totalErrors += row.errors
    totalTokens += row.totalTokens
  }

  const allLatencies: number[] = []
  const allRepliedLatencies: number[] = []
  const allSilentLatencies: number[] = []
  for (const acc of rulesMap.values()) {
    allLatencies.push(...acc.allLatencies)
    allRepliedLatencies.push(...acc.repliedLatencies)
    allSilentLatencies.push(...acc.silentLatencies)
  }

  const overallLat = calcPercentiles(allLatencies)
  const overallRepliedLat = calcPercentiles(allRepliedLatencies)
  const overallSilentLat = calcPercentiles(allSilentLatencies)

  return {
    configuredRules,
    activeRules,
    totalHits,
    totalReplied,
    totalSilentSkipped,
    totalTriageSilent,
    totalWorkerSilent,
    totalErrors,
    replyRate: totalHits > 0 ? Math.round((totalReplied / totalHits) * 1000) / 10 : 0,
    silentRate: totalHits > 0 ? Math.round((totalSilentSkipped / totalHits) * 1000) / 10 : 0,
    totalTokens,
    avgLatencyMs: overallLat.avgMs,
    p50LatencyMs: overallLat.p50Ms,
    p75LatencyMs: overallLat.p75Ms,
    p95LatencyMs: overallLat.p95Ms,
    p99LatencyMs: overallLat.p99Ms,
    maxLatencyMs: overallLat.maxMs,
    repliedAvgLatencyMs: overallRepliedLat.avgMs,
    silentAvgLatencyMs: overallSilentLat.avgMs,
    latencySamples: overallLat.samples,
    latencyHistogram: buildLatencyHistogram(allLatencies),
    rules: ruleRows,
  }
}

export function buildListenerSummary(
  config: ConfigRepo,
  rows: readonly RawUsageEventRow[],
  filters: ListenerSummaryFilters,
  targetResolver?: ChatTargetResolver,
): ObservabilityListenerSummary {
  const botsById = new Map(config.listBots().map((b) => [b.id, b]))
  const groupsByKey = new Map(config.listGroups().map((g) => [g.key, g]))
  const discovered = config.getDiscoveredChats()
  const groupNameByChatId = buildCrossBotGroupNameIndex(
    groupsByKey.values(),
    discovered.values(),
  )

  const sessionIndex = indexListenerSessions(rows, groupsByKey)
  const rulesMap = new Map<string, ListenerRuleAcc>()
  const configuredRules = seedConfiguredListenerRules(config, filters, rulesMap)
  accumulateListenerRows(rows, groupsByKey, sessionIndex, rulesMap)

  const ruleRows = buildListenerRuleRows(
    config,
    rulesMap,
    botsById,
    groupsByKey,
    discovered,
    groupNameByChatId,
    targetResolver,
  )
  return summarizeListenerTotals(configuredRules, rulesMap, ruleRows)
}

export function buildErrorBreakdown(
  rows: readonly RawUsageEventRow[],
): ObservabilityErrorBreakdown[] {
  const map = new Map<string, { count: number; latestAtMs: number }>()
  let total = 0
  for (const row of rows) {
    const isErr =
      row.outcome === 'error' ||
      row.outcome === 'fallback' ||
      row.outcome === 'aborted' ||
      (row.tool_errors || 0) > 0
    if (!isErr) continue
    const code =
      row.error_code.trim() ||
      (row.outcome === 'fallback'
        ? 'triage_fallback'
        : row.outcome === 'aborted'
          ? 'turn_aborted'
          : (row.tool_errors || 0) > 0
            ? 'tool_error'
            : 'turn_error')
    const weight =
      row.record_kind === 'llm_step' && (row.tool_errors || 0) > 0 ? row.tool_errors : 1
    const prev = map.get(code) ?? { count: 0, latestAtMs: 0 }
    prev.count += weight
    prev.latestAtMs = Math.max(prev.latestAtMs, row.timestamp_ms)
    map.set(code, prev)
    total += weight
  }
  return [...map.entries()]
    .sort((a, b) => b[1].count - a[1].count || b[1].latestAtMs - a[1].latestAtMs)
    .slice(0, 10)
    .map(([code, v]) => ({
      code,
      count: v.count,
      sharePct: total > 0 ? Math.round((v.count / total) * 1000) / 10 : 0,
      latestAtMs: v.latestAtMs,
    }))
}

export interface HeatmapQuarterHourBucket {
  readonly quarterHourKey: number
  readonly count: number
  readonly tokens: number
}

export interface ObservabilityHeatmapResult {
  readonly window: ObservabilityWindow
  readonly maxCount: number
  readonly cells: readonly ObservabilityHeatmapCell[]
}

function resolveHeatmapCellIndex(
  quarterHourKey: number,
  slotToCellIdx: Map<number, number>,
): number {
  let cellIdx = slotToCellIdx.get(quarterHourKey)
  if (cellIdx === undefined) {
    const d = new Date(quarterHourKey * 900_000)
    const dow = (d.getDay() + 6) % 7 // Mon=0 .. Sun=6
    const hour = d.getHours()
    cellIdx = dow * 24 + hour
    slotToCellIdx.set(quarterHourKey, cellIdx)
  }
  return cellIdx
}

function materializeHeatmapResult(
  window: ObservabilityWindow,
  counts: Int32Array,
  tokens: Float64Array,
  maxCount: number,
): ObservabilityHeatmapResult {
  const cells: ObservabilityHeatmapCell[] = []
  for (let dow = 0; dow < 7; dow += 1) {
    for (let hour = 0; hour < 24; hour += 1) {
      const idx = dow * 24 + hour
      cells.push({
        dayOfWeek: dow,
        hour,
        count: counts[idx] ?? 0,
        tokens: tokens[idx] ?? 0,
      })
    }
  }
  return { window, maxCount, cells }
}

export function buildHeatmap(
  rows: readonly RawUsageEventRow[],
  window: ObservabilityWindow = '7d',
): ObservabilityHeatmapResult {
  // Flat 7x24 array (168 slots) + 15-minute slot timezone memoization to avoid per-row `new Date(ts)`.
  const counts = new Int32Array(168)
  const tokens = new Float64Array(168)
  const slotToCellIdx = new Map<number, number>()
  let maxCount = 0

  for (const row of rows) {
    if (row.record_kind === 'inbound' && row.outcome === 'ignored') continue
    const cellIdx = resolveHeatmapCellIndex(Math.floor(row.timestamp_ms / 900_000), slotToCellIdx)
    if (
      row.record_kind === 'inbound' ||
      row.record_kind === 'turn' ||
      row.record_kind === 'proactive'
    ) {
      const next = (counts[cellIdx] ?? 0) + 1
      counts[cellIdx] = next
      if (next > maxCount) maxCount = next
    }
    tokens[cellIdx] = (tokens[cellIdx] ?? 0) + (row.total_tokens || 0)
  }

  return materializeHeatmapResult(window, counts, tokens, maxCount)
}

export function buildHeatmapFromBuckets(
  buckets: readonly HeatmapQuarterHourBucket[],
  window: ObservabilityWindow = '7d',
): ObservabilityHeatmapResult {
  const counts = new Int32Array(168)
  const tokens = new Float64Array(168)
  const slotToCellIdx = new Map<number, number>()
  let maxCount = 0

  for (const bucket of buckets) {
    const cellIdx = resolveHeatmapCellIndex(bucket.quarterHourKey, slotToCellIdx)
    if (bucket.count > 0) {
      const next = (counts[cellIdx] ?? 0) + bucket.count
      counts[cellIdx] = next
      if (next > maxCount) maxCount = next
    }
    if (bucket.tokens > 0) {
      tokens[cellIdx] = (tokens[cellIdx] ?? 0) + bucket.tokens
    }
  }

  return materializeHeatmapResult(window, counts, tokens, maxCount)
}

export function buildBotStatsMap(rows: readonly RawUsageEventRow[]) {
  const map = new Map<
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

  for (const row of rows) {
    if (!row.bot_id || row.bot_id === 'system') continue
    const cur = map.get(row.bot_id) ?? {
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
      modelTokens: new Map<string, { model: string; agentPreset: string; totalTokens: number }>(),
      latencies: [],
    }
    if (row.session_id) cur.sessions.add(row.session_id)
    const inTok = row.input_tokens || 0
    const crTok = row.cache_read_tokens || 0
    const cwTok = row.cache_write_tokens || 0
    const outTok = row.output_tokens || 0
    const totTok = row.total_tokens || 0
    cur.totalTokens += totTok
    cur.inputTokens += inTok
    cur.cacheReadTokens += crTok
    cur.cacheWriteTokens += cwTok
    cur.outputTokens += outTok
    cur.promptTokens += inTok + crTok + cwTok
    addTopModelToken(cur.modelTokens, row, totTok)

    if (row.record_kind === 'inbound' && row.outcome !== 'ignored') {
      cur.inbound += 1
    } else if (row.record_kind === 'turn' || row.record_kind === 'proactive') {
      if (row.outcome === 'replied' || row.outcome === 'quick_reply' || row.outcome === 'completed') {
        cur.replied += 1
        if (row.record_kind === 'turn' && row.latency_ms !== null && row.latency_ms >= 0) {
          cur.latencies.push(row.latency_ms)
        }
      } else if (row.outcome === 'silent_skip') {
        cur.silentSkipped += 1
      } else if (row.outcome === 'error') {
        cur.errors += 1
      }
    }
    map.set(row.bot_id, cur)
  }

  const out = new Map<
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
  for (const [botId, v] of map.entries()) {
    out.set(botId, {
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
  return out
}

export function buildChatRanking(
  config: ConfigRepo,
  rows: readonly RawUsageEventRow[],
  senderResolver?: SenderIdentityResolver,
  targetResolver?: ChatTargetResolver,
  options?: { readonly mergeByChatId?: boolean },
): ObservabilityChatRow[] {
  const mergeByChatId = Boolean(options?.mergeByChatId)
  const botsById = new Map(config.listBots().map((b) => [b.id, b]))
  const groupsByKey = new Map(config.listGroups().map((g) => [g.key, g]))
  const discovered = config.getDiscoveredChats()
  const groupNameByChatId = buildCrossBotGroupNameIndex(
    groupsByKey.values(),
    discovered.values(),
  )

  const map = new Map<
    string,
    {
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
      modelTokens: Map<string, { model: string; agentPreset: string; totalTokens: number }>
      latencySum: number
      latencyCount: number
      lastActiveMs: number
    }
  >()

  for (const row of rows) {
    if (!row.chat_id || !row.bot_id || row.bot_id === 'system') continue
    const groupKey = buildGroupKey(row.bot_id, row.chat_id)
    const key = mergeByChatId ? row.chat_id : groupKey
    const isKnownGroup = Boolean(groupsByKey.has(groupKey) || groupNameByChatId.has(row.chat_id))
    const inferredType: 'group' | 'p2p' | 'internal' =
      isInternalChatId(row.chat_id) || row.chat_type === 'internal'
        ? 'internal'
        : !isKnownGroup && (row.chat_type === 'p2p' || row.trigger === 'p2p')
          ? 'p2p'
          : 'group'
    const cur = map.get(key) ?? {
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
      modelTokens: new Map<string, { model: string; agentPreset: string; totalTokens: number }>(),
      latencySum: 0,
      latencyCount: 0,
      lastActiveMs: 0,
    }
    cur.botIds.add(row.bot_id)
    if (inferredType === 'internal') {
      cur.chatType = 'internal'
    } else if (inferredType === 'p2p' && cur.chatType === 'group' && !isKnownGroup) {
      cur.chatType = 'p2p'
    }
    if (cur.chatType === 'p2p' && !cur.peerName && row.sender_type !== 'bot') {
      const resolvedSender = senderResolver?.resolve(row)
      if (resolvedSender && resolvedSender.senderType === 'user' && resolvedSender.hasReadableName) {
        cur.peerName = resolvedSender.senderName
      } else if (isReadableSenderName(row.sender_name, row.sender_id)) {
        cur.peerName = row.sender_name.trim()
      }
    }
    if (row.session_id) cur.sessions.add(row.session_id)
    const inTok = row.input_tokens || 0
    const crTok = row.cache_read_tokens || 0
    const cwTok = row.cache_write_tokens || 0
    const outTok = row.output_tokens || 0
    const totTok = row.total_tokens || 0
    cur.totalTokens += totTok
    if (totTok > 0) {
      cur.botTokens.set(row.bot_id, (cur.botTokens.get(row.bot_id) ?? 0) + totTok)
    }
    cur.inputTokens += inTok
    cur.cacheReadTokens += crTok
    cur.cacheWriteTokens += cwTok
    cur.outputTokens += outTok
    cur.promptTokens += inTok + crTok + cwTok
    addTopModelToken(cur.modelTokens, row, totTok)
    cur.lastActiveMs = Math.max(cur.lastActiveMs, row.timestamp_ms)

    if (row.record_kind === 'inbound' && row.outcome !== 'ignored') {
      cur.inbound += 1
      cur.botActivity.set(row.bot_id, (cur.botActivity.get(row.bot_id) ?? 0) + 1)
    } else if (row.record_kind === 'turn' || row.record_kind === 'proactive') {
      if (row.outcome === 'replied' || row.outcome === 'quick_reply' || row.outcome === 'completed') {
        cur.replied += 1
        cur.botActivity.set(row.bot_id, (cur.botActivity.get(row.bot_id) ?? 0) + 1)
        if (row.record_kind === 'turn' && row.latency_ms !== null && row.latency_ms >= 0) {
          cur.latencySum += row.latency_ms
          cur.latencyCount += 1
        }
      } else if (row.outcome === 'error') {
        cur.errors += 1
        cur.botActivity.set(row.bot_id, (cur.botActivity.get(row.bot_id) ?? 0) + 1)
      }
    }
    map.set(key, cur)
  }

  return [...map.entries()]
    .filter(([, v]) => v.chatType !== 'internal')
    .sort(
      (a, b) =>
        b[1].totalTokens - a[1].totalTokens ||
        b[1].inbound - a[1].inbound ||
        b[1].lastActiveMs - a[1].lastActiveMs,
    )
    .slice(0, 16)
    .map(([key, v]) => {
      const primaryBotId =
        v.botIds.size <= 1
          ? v.botId
          : [...v.botIds].sort(
              (a, b) =>
                (v.botTokens.get(b) ?? 0) - (v.botTokens.get(a) ?? 0) ||
                (v.botActivity.get(b) ?? 0) - (v.botActivity.get(a) ?? 0) ||
                a.localeCompare(b),
            )[0]!
      const bot = botsById.get(primaryBotId)
      const groupKey = buildGroupKey(primaryBotId, v.chatId)
      const grp = groupsByKey.get(groupKey)
      const disc = discovered.get(groupKey)
      let resolvedType: 'group' | 'p2p' = v.chatType === 'p2p' ? 'p2p' : 'group'
      let resolvedName: string
      if (resolvedType === 'p2p') {
        const peerName =
          v.peerName ||
          targetResolver?.resolveChatTarget(primaryBotId, v.chatId, { chatType: 'p2p' }).userName
        resolvedName = peerName ? `私聊 · ${peerName}` : '私聊'
      } else {
        const directGroupName =
          (isReadableChatName(grp?.chatName, v.chatId) ? grp!.chatName.trim() : undefined) ||
          (isReadableChatName(disc?.name, v.chatId) ? disc!.name.trim() : undefined) ||
          (() => {
            const direct = config.resolveChatName(primaryBotId, v.chatId)
            return isReadableChatName(direct, v.chatId) ? direct!.trim() : undefined
          })() ||
          groupNameByChatId.get(v.chatId)
        if (directGroupName) {
          resolvedName = directGroupName
        } else if (targetResolver) {
          const target = targetResolver.resolveChatTarget(primaryBotId, v.chatId)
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
        cacheHitRate,
        avgLatencyMs: v.latencyCount > 0 ? Math.round(v.latencySum / v.latencyCount) : 0,
        lastActiveMs: v.lastActiveMs,
      }
    })
}

export function buildChatFilterOptions(
  config: ConfigRepo,
  filterBotId: string,
): ObservabilityChatFilterOption[] {
  const byChatId = new Map<string, { name: string; bots: Set<string> }>()
  for (const grp of config.listGroups(filterBotId || undefined)) {
    if (isInternalChatId(grp.chatId)) continue
    const cleanName = isReadableChatName(grp.chatName, grp.chatId) ? grp.chatName.trim() : ''
    const cur = byChatId.get(grp.chatId) ?? { name: cleanName, bots: new Set() }
    if (cleanName && !cur.name) cur.name = cleanName
    cur.bots.add(grp.botId)
    byChatId.set(grp.chatId, cur)
  }
  for (const disc of config.getDiscoveredChats().values()) {
    if (filterBotId && disc.botId !== filterBotId) continue
    if (isInternalChatId(disc.chatId)) continue
    const cleanName = isReadableChatName(disc.name, disc.chatId) ? disc.name.trim() : ''
    const cur = byChatId.get(disc.chatId) ?? { name: cleanName, bots: new Set() }
    if (cleanName && !cur.name) cur.name = cleanName
    cur.bots.add(disc.botId)
    byChatId.set(disc.chatId, cur)
  }

  return [...byChatId.entries()]
    .map(([chatId, v]) => ({
      chatId,
      chatName: v.name || '未命名群聊',
      chatType: 'group' as const,
      botIds: [...v.bots],
    }))
    .sort((a, b) => a.chatName.localeCompare(b.chatName, 'zh-CN'))
}

export function buildSenderRanking(
  config: ConfigRepo,
  rows: readonly RawUsageEventRow[],
  resolver: SenderIdentityResolver,
  managedBotSenderIds?: ReadonlySet<string>,
): ObservabilitySenderRow[] {
  const bots = config.listBots()
  const botsById = new Map(bots.map((b) => [b.id, b]))
  const effectiveManagedBotIds = managedBotSenderIds ?? collectManagedBotSenderIds(bots, [])
  const map = new Map<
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

  for (const row of rows) {
    const resolved = resolver.resolve(row)
    if (!resolved) continue
    if (isManagedPeerBotSender(row, resolved, effectiveManagedBotIds)) continue
    const cur = map.get(resolved.senderId) ?? {
      senderId: resolved.senderId,
      senderName: resolved.senderName,
      senderType: resolved.senderType,
      avatarUrl: resolved.avatarUrl,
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
    if (!cur.avatarUrl && resolved.avatarUrl) cur.avatarUrl = resolved.avatarUrl
    if (resolved.senderType === 'bot') cur.senderType = 'bot'
    if (
      isReadableSenderName(resolved.senderName, cur.senderId) &&
      !isReadableSenderName(cur.senderName, cur.senderId)
    ) {
      cur.senderName = resolved.senderName
    }
    if (row.session_id) cur.sessions.add(row.session_id)
    if (row.chat_id && row.chat_type !== 'internal') cur.chats.add(row.chat_id)
    const inTok = row.input_tokens || 0
    const crTok = row.cache_read_tokens || 0
    const cwTok = row.cache_write_tokens || 0
    const outTok = row.output_tokens || 0
    const totTok = row.total_tokens || 0
    cur.totalTokens += totTok
    cur.inputTokens += inTok
    cur.cacheReadTokens += crTok
    cur.cacheWriteTokens += cwTok
    cur.outputTokens += outTok
    cur.promptTokens += inTok + crTok + cwTok
    addTopModelToken(cur.modelTokens, row, totTok)
    if (row.bot_id && row.bot_id !== 'system' && totTok > 0) {
      const botName = botsById.get(row.bot_id)?.name ?? row.bot_id
      const prevBot = cur.botTokens.get(row.bot_id)
      if (prevBot) {
        prevBot.totalTokens += totTok
      } else {
        cur.botTokens.set(row.bot_id, { botId: row.bot_id, botName, totalTokens: totTok })
      }
    }
    cur.lastActiveMs = Math.max(cur.lastActiveMs, row.timestamp_ms)

    if (row.record_kind === 'llm_step' && !isToolErrorMarkerRow(row)) {
      cur.llmSteps += row.step_count && row.step_count > 0 ? row.step_count : 1
    } else if (row.record_kind === 'inbound' && row.outcome !== 'ignored') {
      cur.inbound += 1
    } else if (row.record_kind === 'turn' || row.record_kind === 'proactive') {
      if (row.outcome === 'replied' || row.outcome === 'quick_reply' || row.outcome === 'completed') {
        cur.replied += 1
        if (row.record_kind === 'turn' && row.latency_ms !== null && row.latency_ms >= 0) {
          cur.latencySum += row.latency_ms
          cur.latencyCount += 1
        }
      } else if (row.outcome === 'silent_skip') {
        cur.silentSkipped += 1
      } else if (row.outcome === 'error') {
        cur.errors += 1
      }
    }
    map.set(resolved.senderId, cur)
  }

  return [...map.values()]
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
}

export function buildSenderFilterOptions(
  currentRows: readonly RawUsageEventRow[],
  previousRows: readonly RawUsageEventRow[],
  resolver: SenderIdentityResolver,
  activeSenderId: string,
): ObservabilitySenderFilterOption[] {
  const byId = new Map<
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

  for (const row of currentRows) {
    const resolved = resolver.resolve(row)
    if (!resolved) continue
    const cur = byId.get(resolved.senderId) ?? {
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
    cur.totalTokens += row.total_tokens || 0
    if (
      row.record_kind === 'inbound' ||
      row.record_kind === 'turn' ||
      row.record_kind === 'triage'
    ) {
      cur.activity += 1
    }
    byId.set(resolved.senderId, cur)
  }

  if (activeSenderId && !byId.has(activeSenderId)) {
    let fallback: ResolvedSenderIdentity | null = null
    const bots = new Set<string>()
    for (const row of previousRows) {
      const resolved = resolver.resolve(row)
      if (resolved?.senderId === activeSenderId) {
        fallback = resolved
        if (row.bot_id && row.bot_id !== 'system') bots.add(row.bot_id)
      }
    }
    fallback ??= resolver.resolveKnownById(activeSenderId)
    if (fallback) {
      byId.set(fallback.senderId, {
        senderId: fallback.senderId,
        senderName: fallback.senderName,
        senderType: fallback.senderType,
        avatarUrl: fallback.avatarUrl,
        botIds: bots,
        totalTokens: 0,
        activity: 0,
      })
    }
  }

  return [...byId.values()]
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
}
