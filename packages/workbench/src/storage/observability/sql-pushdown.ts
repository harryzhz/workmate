import type { BridgeDatabase } from '../database.js'
import type { HeatmapQuarterHourBucket } from './breakdowns.js'
import type { SenderRowSeed } from './sender-identity.js'
import { P2P_CHAT_FILTER_VALUE, type WindowTotals } from './window-totals.js'

export interface HeatmapSenderQuarterHourBucket extends HeatmapQuarterHourBucket, SenderRowSeed {}

export type SqlSenderFilter =
  | { readonly kind: 'none' }
  | { readonly kind: 'raw_ids'; readonly rawSenderIds: readonly string[] }
  | { readonly kind: 'tuples'; readonly tuples: readonly SenderRowSeed[] }

/**
 * O(log N) upper-bound estimate of row count via SQLite B-tree `MIN(rowid)` / `MAX(rowid)` endpoints.
 * Must issue two single-aggregate queries so SQLite's `minMaxQuery` planner (`OP_Last` / `OP_Rewind`)
 * kicks in instead of falling back to a full-table scan.
 */
export function estimateTableRowSpan(
  db: BridgeDatabase,
  table: 'telemetry_usage_events' | 'telemetry_session_watermarks',
): number {
  const maxRow = db.prepare(`SELECT MAX(rowid) AS v FROM ${table}`).get() as
    | { v?: number | null }
    | undefined
  if (maxRow?.v === undefined || maxRow.v === null) return 0
  const minRow = db.prepare(`SELECT MIN(rowid) AS v FROM ${table}`).get() as
    | { v?: number | null }
    | undefined
  if (minRow?.v === undefined || minRow.v === null) return 0
  return Math.max(0, Number(maxRow.v) - Number(minRow.v) + 1)
}

export function buildUsageScopeClauses(
  fromMs: number,
  toMs: number,
  botId: string,
  chatId: string,
  senderFilter?: SqlSenderFilter,
  options?: { readonly preferTableScan?: boolean },
): { readonly whereSql: string; readonly params: Array<string | number>; readonly impossible: boolean } {
  if (senderFilter?.kind === 'none') {
    return { whereSql: '1 = 0', params: [], impossible: true }
  }
  const useTableScan = Boolean(
    options?.preferTableScan && !botId && !chatId && !senderFilter,
  )
  const tsCol = useTableScan ? '+timestamp_ms' : 'timestamp_ms'
  const clauses: string[] = [`${tsCol} >= ?`, `${tsCol} < ?`]
  const params: Array<string | number> = [fromMs, toMs]
  if (botId) {
    clauses.push('bot_id = ?')
    params.push(botId)
  }
  if (chatId === P2P_CHAT_FILTER_VALUE) {
    clauses.push("chat_type = 'p2p'")
  } else if (chatId) {
    clauses.push('chat_id = ?')
    params.push(chatId)
  }
  if (senderFilter?.kind === 'raw_ids') {
    if (senderFilter.rawSenderIds.length === 0) {
      return { whereSql: '1 = 0', params: [], impossible: true }
    }
    // Explicit `sender_id != ''` proves eligibility for partial index `idx_tel_events_sender_ts`.
    clauses.push("sender_id != ''")
    if (senderFilter.rawSenderIds.length === 1) {
      clauses.push('sender_id = ?')
      params.push(senderFilter.rawSenderIds[0]!)
    } else {
      clauses.push(`sender_id IN (${senderFilter.rawSenderIds.map(() => '?').join(', ')})`)
      params.push(...senderFilter.rawSenderIds)
    }
  } else if (senderFilter?.kind === 'tuples') {
    if (senderFilter.tuples.length === 0) {
      return { whereSql: '1 = 0', params: [], impossible: true }
    }
    const tupleClauses: string[] = []
    for (const t of senderFilter.tuples) {
      tupleClauses.push('(bot_id = ? AND sender_id = ? AND sender_name = ? AND sender_type = ?)')
      params.push(t.bot_id, t.sender_id, t.sender_name, t.sender_type)
    }
    clauses.push(`(${tupleClauses.join(' OR ')})`)
  }
  return { whereSql: clauses.join(' AND '), params, impossible: false }
}

export function fetchDistinctSenderSeedsInRange(
  db: BridgeDatabase,
  fromMs: number,
  toMs: number,
  botId: string,
  chatId: string,
): SenderRowSeed[] {
  if (fromMs >= toMs) return []
  const { whereSql, params } = buildUsageScopeClauses(fromMs, toMs, botId, chatId)
  return db
    .prepare(
      `SELECT bot_id, sender_id, sender_name, sender_type
       FROM telemetry_usage_events
       WHERE ${whereSql} AND (sender_id != '' OR sender_name != '')
       GROUP BY bot_id, sender_id, sender_name, sender_type`,
    )
    .all(...params) as unknown as SenderRowSeed[]
}

/**
 * Pushes down 15-minute heatmap aggregation to SQLite for `[fromMs, toMs)`.
 * Returns at most `7 * 24 * 4 = 672` buckets for a 7d floor window while preserving
 * exact parity with `buildHeatmap` (including DST and non-whole-hour local timezones).
 */
export function fetchHeatmapQuarterHourBuckets(
  db: BridgeDatabase,
  fromMs: number,
  toMs: number,
  botId: string,
  chatId: string,
  senderFilter?: SqlSenderFilter,
): HeatmapQuarterHourBucket[] {
  if (fromMs >= toMs) return []
  const { whereSql, params, impossible } = buildUsageScopeClauses(
    fromMs,
    toMs,
    botId,
    chatId,
    senderFilter,
  )
  if (impossible) return []
  const rows = db
    .prepare(
      `SELECT
         CAST(timestamp_ms / 900000 AS INTEGER) AS qh,
         SUM(CASE WHEN record_kind IN ('inbound', 'turn', 'proactive') THEN 1 ELSE 0 END) AS cnt,
         COALESCE(SUM(COALESCE(total_tokens, 0)), 0) AS tok
       FROM telemetry_usage_events
       WHERE ${whereSql}
         AND NOT (record_kind = 'inbound' AND outcome = 'ignored')
       GROUP BY qh`,
    )
    .all(...params) as Array<{ qh: number; cnt: number | null; tok: number | null }>
  return rows.map((row) => ({
    quarterHourKey: Number(row.qh) || 0,
    count: Number(row.cnt) || 0,
    tokens: Number(row.tok) || 0,
  }))
}

export function fetchHeatmapSenderQuarterHourBuckets(
  db: BridgeDatabase,
  fromMs: number,
  toMs: number,
  botId: string,
  chatId: string,
  senderFilter?: SqlSenderFilter,
): HeatmapSenderQuarterHourBucket[] {
  if (fromMs >= toMs) return []
  const { whereSql, params, impossible } = buildUsageScopeClauses(
    fromMs,
    toMs,
    botId,
    chatId,
    senderFilter,
  )
  if (impossible) return []
  const rows = db
    .prepare(
      `SELECT
         CAST(timestamp_ms / 900000 AS INTEGER) AS qh,
         bot_id,
         sender_id,
         sender_name,
         sender_type,
         SUM(CASE WHEN record_kind IN ('inbound', 'turn', 'proactive') THEN 1 ELSE 0 END) AS cnt,
         COALESCE(SUM(COALESCE(total_tokens, 0)), 0) AS tok
       FROM telemetry_usage_events
       WHERE ${whereSql}
         AND NOT (record_kind = 'inbound' AND outcome = 'ignored')
         AND (sender_id != '' OR sender_name != '')
       GROUP BY qh, bot_id, sender_id, sender_name, sender_type`,
    )
    .all(...params) as Array<{
    qh: number
    bot_id: string
    sender_id: string
    sender_name: string
    sender_type: string
    cnt: number | null
    tok: number | null
  }>
  return rows.map((row) => ({
    quarterHourKey: Number(row.qh) || 0,
    bot_id: row.bot_id ?? '',
    sender_id: row.sender_id ?? '',
    sender_name: row.sender_name ?? '',
    sender_type: row.sender_type ?? '',
    count: Number(row.cnt) || 0,
    tokens: Number(row.tok) || 0,
  }))
}

/**
 * Pushes down `WindowTotals` aggregation to SQLite for `[fromMs, toMs)` (with optional sender filter),
 * avoiding deserializing tens of thousands of 29-column rows into JS heap objects while preserving
 * 100% bit-for-bit parity with `accumulateRow` (including compacted `step_count` rows).
 */
export function accumulateUsageRangeSqlIntoTotals(
  db: BridgeDatabase,
  target: WindowTotals,
  fromMs: number,
  toMs: number,
  botId: string,
  chatId: string,
  options?: { readonly skipScalarRollups?: boolean; readonly senderFilter?: SqlSenderFilter },
): void {
  if (fromMs >= toMs) return
  const { whereSql, params, impossible } = buildUsageScopeClauses(
    fromMs,
    toMs,
    botId,
    chatId,
    options?.senderFilter,
  )
  if (impossible) return

  if (!options?.skipScalarRollups) {
    const totExpr =
      'CASE WHEN COALESCE(total_tokens, 0) != 0 THEN total_tokens ELSE COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) + COALESCE(cache_read_tokens, 0) + COALESCE(cache_write_tokens, 0) END'

    const agg = db
      .prepare(
        `SELECT
           COALESCE(SUM(COALESCE(input_tokens, 0)), 0) AS input_tokens,
           COALESCE(SUM(COALESCE(output_tokens, 0)), 0) AS output_tokens,
           COALESCE(SUM(COALESCE(cache_read_tokens, 0)), 0) AS cache_read_tokens,
           COALESCE(SUM(COALESCE(cache_write_tokens, 0)), 0) AS cache_write_tokens,
           COALESCE(SUM(COALESCE(reasoning_tokens, 0)), 0) AS reasoning_tokens,
           COALESCE(SUM(${totExpr}), 0) AS total_tokens,
           COALESCE(SUM(CASE WHEN record_kind = 'triage' OR trigger IN ('dreaming', 'triage') THEN (${totExpr}) ELSE 0 END), 0) AS background_tokens,
           COALESCE(SUM(COALESCE(tool_calls, 0)), 0) AS tool_calls,
           COALESCE(SUM(COALESCE(tool_errors, 0)), 0) AS tool_errors,
           COALESCE(SUM(CASE WHEN record_kind = 'llm_step' THEN COALESCE(step_count, 1) ELSE 0 END), 0) AS llm_steps,
           COALESCE(SUM(CASE WHEN record_kind = 'inbound' AND outcome != 'ignored' THEN 1 ELSE 0 END), 0) AS inbound,
           COALESCE(SUM(CASE WHEN (record_kind = 'inbound' AND outcome = 'ignored') OR (record_kind NOT IN ('llm_step', 'inbound', 'triage') AND outcome = 'ignored') THEN 1 ELSE 0 END), 0) AS ignored,
           COALESCE(SUM(CASE WHEN record_kind = 'triage' THEN 1 ELSE 0 END), 0) AS triage_total,
           COALESCE(SUM(CASE WHEN record_kind = 'triage' THEN (${totExpr}) ELSE 0 END), 0) AS triage_tokens,
           COALESCE(SUM(CASE WHEN record_kind = 'triage' AND outcome = 'silent' THEN 1 ELSE 0 END), 0) AS triage_silent,
           COALESCE(SUM(CASE WHEN record_kind = 'triage' AND outcome = 'quick_reply' THEN 1 ELSE 0 END), 0) AS triage_quick_reply,
           COALESCE(SUM(CASE WHEN record_kind = 'triage' AND outcome IN ('handoff', 'fallback') THEN 1 ELSE 0 END), 0) AS triage_handoff,
           COALESCE(SUM(CASE WHEN record_kind = 'triage' AND outcome = 'fallback' THEN 1 ELSE 0 END), 0) AS triage_fallback,
           COALESCE(SUM(CASE WHEN record_kind NOT IN ('llm_step', 'inbound', 'triage') AND trigger = 'schedule' THEN 1 ELSE 0 END), 0) AS schedule_runs,
           COALESCE(SUM(CASE WHEN record_kind NOT IN ('llm_step', 'inbound', 'triage') AND trigger = 'reminder' THEN 1 ELSE 0 END), 0) AS reminder_runs,
           COALESCE(SUM(CASE WHEN record_kind NOT IN ('llm_step', 'inbound', 'triage') AND trigger = 'dreaming' THEN 1 ELSE 0 END), 0) AS dream_runs,
           COALESCE(SUM(CASE WHEN record_kind NOT IN ('llm_step', 'inbound', 'triage') AND outcome IN ('replied', 'quick_reply', 'completed') THEN 1 ELSE 0 END), 0) AS replied,
           COALESCE(SUM(CASE WHEN record_kind NOT IN ('llm_step', 'inbound', 'triage') AND outcome = 'silent_skip' THEN 1 ELSE 0 END), 0) AS silent_skipped,
           COALESCE(SUM(CASE WHEN record_kind NOT IN ('llm_step', 'inbound', 'triage') AND outcome = 'aborted' THEN 1 ELSE 0 END), 0) AS aborted_turns,
           COALESCE(SUM(CASE WHEN record_kind NOT IN ('llm_step', 'inbound', 'triage') AND outcome = 'error' THEN 1 ELSE 0 END), 0) AS errors
         FROM telemetry_usage_events
         WHERE ${whereSql}`,
      )
      .get(...params) as Record<string, number | null> | undefined

    if (agg) {
      target.inputTokens += Number(agg.input_tokens) || 0
      target.outputTokens += Number(agg.output_tokens) || 0
      target.cacheReadTokens += Number(agg.cache_read_tokens) || 0
      target.cacheWriteTokens += Number(agg.cache_write_tokens) || 0
      target.reasoningTokens += Number(agg.reasoning_tokens) || 0
      target.totalTokens += Number(agg.total_tokens) || 0
      target.backgroundTokens += Number(agg.background_tokens) || 0
      target.toolCalls += Number(agg.tool_calls) || 0
      target.toolErrors += Number(agg.tool_errors) || 0
      target.llmSteps += Number(agg.llm_steps) || 0
      target.inbound += Number(agg.inbound) || 0
      target.ignored += Number(agg.ignored) || 0
      target.triageTotal += Number(agg.triage_total) || 0
      target.triageTokens += Number(agg.triage_tokens) || 0
      target.triageSilent += Number(agg.triage_silent) || 0
      target.triageQuickReply += Number(agg.triage_quick_reply) || 0
      target.triageHandoff += Number(agg.triage_handoff) || 0
      target.triageFallback += Number(agg.triage_fallback) || 0
      target.scheduleRuns += Number(agg.schedule_runs) || 0
      target.reminderRuns += Number(agg.reminder_runs) || 0
      target.dreamRuns += Number(agg.dream_runs) || 0
      target.replied += Number(agg.replied) || 0
      target.silentSkipped += Number(agg.silent_skipped) || 0
      target.abortedTurns += Number(agg.aborted_turns) || 0
      target.errors += Number(agg.errors) || 0
    }
  }

  // Leverage partial index `idx_tel_events_kind_ts (record_kind, timestamp_ms DESC) WHERE record_kind != 'llm_step'`
  const latRows = db
    .prepare(
      `SELECT record_kind, outcome, latency_ms, queue_wait_ms, exec_ms
       FROM telemetry_usage_events
       WHERE record_kind IN ('turn', 'proactive', 'triage')
         AND record_kind != 'llm_step'
         AND (record_kind = 'triage' OR outcome IN ('replied', 'quick_reply', 'completed'))
         AND ${whereSql}
         AND (latency_ms IS NOT NULL OR queue_wait_ms IS NOT NULL OR exec_ms IS NOT NULL)`,
    )
    .all(...params) as Array<{
    record_kind: string
    outcome: string
    latency_ms: number | null
    queue_wait_ms: number | null
    exec_ms: number | null
  }>

  for (const row of latRows) {
    if (row.record_kind === 'triage') {
      if (row.latency_ms !== null && row.latency_ms >= 0) {
        target.triageLatencies.push(row.latency_ms)
      }
      continue
    }
    if (
      row.outcome !== 'replied' &&
      row.outcome !== 'quick_reply' &&
      row.outcome !== 'completed'
    ) {
      continue
    }
    if (row.record_kind === 'proactive') {
      if (row.latency_ms !== null && row.latency_ms >= 0) {
        target.proactiveLatencies.push(row.latency_ms)
      }
      continue
    }
    if (row.latency_ms !== null && row.latency_ms >= 0) {
      target.latencies.push(row.latency_ms)
    }
    if (row.queue_wait_ms !== null && row.queue_wait_ms >= 0) {
      const qw = row.queue_wait_ms
      target.queueWaitLatencies.push(qw)
      if (qw >= 1_000) target.queuedTurnCount += 1
    }
    if (row.exec_ms !== null && row.exec_ms >= 0) {
      target.execLatencies.push(row.exec_ms)
    }
  }

  const sessionRows = db
    .prepare(
      `SELECT DISTINCT session_id FROM telemetry_usage_events WHERE ${whereSql} AND session_id != ''`,
    )
    .all(...params) as Array<{ session_id: string }>
  for (const s of sessionRows) {
    if (s.session_id) target.sessions.add(s.session_id)
  }
}

export function accumulateDailyRollupsIntoTotals(
  db: BridgeDatabase,
  target: WindowTotals,
  fromDayKey: string,
  toDayKeyExclusive: string,
  botId: string,
  chatId: string,
): void {
  if (fromDayKey >= toDayKeyExclusive) return
  const clauses: string[] = ['day_key >= ?', 'day_key < ?']
  const params: Array<string | number> = [fromDayKey, toDayKeyExclusive]
  if (botId) {
    clauses.push('bot_id = ?')
    params.push(botId)
  }
  if (chatId === P2P_CHAT_FILTER_VALUE) {
    clauses.push("trigger = 'p2p'")
  } else if (chatId) {
    clauses.push('chat_id = ?')
    params.push(chatId)
  }
  const rows = db
    .prepare(
      `SELECT trigger,
              SUM(inbound_count) AS inbound_count,
              SUM(replied_count) AS replied_count,
              SUM(silent_count) AS silent_count,
              SUM(ignored_count) AS ignored_count,
              SUM(error_count) AS error_count,
              SUM(triage_count) AS triage_count,
              SUM(triage_quick_count) AS triage_quick_count,
              SUM(triage_handoff_count) AS triage_handoff_count,
              SUM(triage_silent_count) AS triage_silent_count,
              SUM(triage_fallback_count) AS triage_fallback_count,
              SUM(llm_steps) AS llm_steps,
              SUM(tool_calls) AS tool_calls,
              SUM(tool_errors) AS tool_errors,
              SUM(input_tokens) AS input_tokens,
              SUM(output_tokens) AS output_tokens,
              SUM(cache_read_tokens) AS cache_read_tokens,
              SUM(cache_write_tokens) AS cache_write_tokens,
              SUM(reasoning_tokens) AS reasoning_tokens,
              SUM(total_tokens) AS total_tokens
       FROM telemetry_daily_rollups
       WHERE ${clauses.join(' AND ')}
       GROUP BY trigger`,
    )
    .all(...params) as Array<Record<string, number | string | null>>

  for (const row of rows) {
    const trigger = String(row.trigger ?? '')
    const replied = Number(row.replied_count) || 0
    const silent = Number(row.silent_count) || 0
    const errors = Number(row.error_count) || 0
    target.inbound += Number(row.inbound_count) || 0
    target.replied += replied
    target.silentSkipped += silent
    target.ignored += Number(row.ignored_count) || 0
    target.errors += errors
    target.triageTotal += Number(row.triage_count) || 0
    target.triageQuickReply += Number(row.triage_quick_count) || 0
    target.triageHandoff += Number(row.triage_handoff_count) || 0
    target.triageSilent += Number(row.triage_silent_count) || 0
    target.triageFallback += Number(row.triage_fallback_count) || 0
    target.llmSteps += Number(row.llm_steps) || 0
    target.toolCalls += Number(row.tool_calls) || 0
    target.toolErrors += Number(row.tool_errors) || 0
    target.inputTokens += Number(row.input_tokens) || 0
    target.outputTokens += Number(row.output_tokens) || 0
    target.cacheReadTokens += Number(row.cache_read_tokens) || 0
    target.cacheWriteTokens += Number(row.cache_write_tokens) || 0
    target.reasoningTokens += Number(row.reasoning_tokens) || 0
    const rowTotalTokens = Number(row.total_tokens) || 0
    target.totalTokens += rowTotalTokens
    if (trigger === 'dreaming' || trigger === 'triage') {
      target.backgroundTokens += rowTotalTokens
    }
    const runs = replied + silent + errors
    if (trigger === 'schedule') target.scheduleRuns += runs
    else if (trigger === 'reminder') target.reminderRuns += runs
    else if (trigger === 'dreaming') target.dreamRuns += runs
  }
}
