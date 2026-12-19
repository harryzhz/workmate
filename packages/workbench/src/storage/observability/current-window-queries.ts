import type {
  ObservabilityErrorBreakdown,
  ObservabilityListenerSummary,
} from '../../observability-types.js'
import type { ChatTargetResolver } from '../chat-target-resolver.js'
import type { ConfigRepo } from '../config-repo.js'
import type { BridgeDatabase } from '../database.js'
import { extractLocalHourParts } from './activity-matrix.js'
import { buildListenerSummary, type ObservabilityHeatmapResult } from './breakdowns.js'
import type { SenderIdentityResolver, SenderRowSeed } from './sender-identity.js'
import { buildUsageScopeClauses, type SqlSenderFilter } from './sql-pushdown.js'
import {
  TRIAGE_AGENT_KEY,
  UNATTRIBUTED_AGENT_KEY,
  type RawUsageEventRow,
  type WindowSpec,
} from './window-totals.js'

export interface WideAggRow {
  bot_id: string
  chat_id: string
  chat_type: string
  sender_id: string
  sender_name: string
  sender_type: string
  record_kind: string
  outcome: string
  trigger: string
  agent_preset: string
  provider: string
  model: string
  has_listener_step: number
  has_listener_activity: number
  has_error_rows: number
  row_cnt: number
  non_marker_cnt: number
  llm_steps: number
  non_marker_llm_steps: number
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
  reasoning_tokens: number
  raw_total_tokens: number
  eff_total_tokens: number
  tool_calls: number
  tool_errors: number
  model_weight: number
  turn_lat_sum: number
  turn_lat_cnt: number
  min_ts: number
  max_ts: number
}

interface ErrorAggSqlRow {
  record_kind: string
  outcome: string
  error_code: string
  tool_errors: number
  row_cnt: number
  max_ts: number
}

export interface UnfilteredSenderAggRow {
  bot_id: string
  chat_id: string
  chat_type: string
  sender_id: string
  sender_name: string
  sender_type: string
  record_kind: string
  row_cnt: number
  raw_total_tokens: number
  min_ts: number
}

export interface SeriesBucketSqlRow {
  bucket_idx: number
  inbound: number
  replied: number
  silent_skipped: number
  errors: number
  llm_steps: number
  tool_calls: number
  input_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
  output_tokens: number
  reasoning_tokens: number
  total_tokens: number
}

/**
 * SQL fragment matching `isReadableSenderName` semantics: prefers non-empty display names
 * that differ from `sender_id` and are not raw Feishu ID placeholders (`ou_*`/`on_*`/`cli_*`),
 * falling back to `MAX(sender_name)` only when no readable name exists in the group.
 */
const READABLE_SENDER_NAME_SQL =
  "COALESCE(MAX(CASE WHEN TRIM(sender_name) != '' AND TRIM(sender_name) != TRIM(sender_id) AND TRIM(sender_name) NOT GLOB 'ou_*' AND TRIM(sender_name) NOT GLOB 'on_*' AND TRIM(sender_name) NOT GLOB 'cli_*' THEN sender_name END), MAX(sender_name)) AS sender_name"

/**
 * Resolves a canonical `senderId` into an index-friendly SQL filter against raw `sender_id` values
 * (using `sender_id != '' AND sender_id IN (...)` on partial index `idx_tel_events_sender_ts` whenever unambiguous,
 * falling back to exact 4-column tuple matching on rare name-only / ambiguous cases).
 */
export function resolveSqlSenderFilter(
  targetSenderId: string,
  allSeeds: readonly SenderRowSeed[],
  resolver: SenderIdentityResolver,
): SqlSenderFilter {
  const matchedSeeds: SenderRowSeed[] = []
  const seenMatchedTuples = new Set<string>()
  const unmatchedRawIds = new Set<string>()

  for (const seed of allSeeds) {
    const resolved = resolver.resolve(seed)
    if (resolved?.senderId === targetSenderId) {
      const tupleKey = `${seed.bot_id}\u0000${seed.sender_id}\u0000${seed.sender_name}\u0000${seed.sender_type}`
      if (!seenMatchedTuples.has(tupleKey)) {
        seenMatchedTuples.add(tupleKey)
        matchedSeeds.push(seed)
      }
    } else if (seed.sender_id.trim()) {
      unmatchedRawIds.add(seed.sender_id)
    }
  }

  if (matchedSeeds.length === 0) {
    return { kind: 'none' }
  }

  const rawIds = new Set<string>()
  let canUseRawIds = true
  for (const seed of matchedSeeds) {
    if (!seed.sender_id.trim() || unmatchedRawIds.has(seed.sender_id)) {
      canUseRawIds = false
      break
    }
    rawIds.add(seed.sender_id)
  }

  if (canUseRawIds && rawIds.size > 0) {
    return { kind: 'raw_ids', rawSenderIds: [...rawIds] }
  }
  return { kind: 'tuples', tuples: matchedSeeds }
}

export function queryWideAggRows(
  db: BridgeDatabase,
  fromMs: number,
  toMs: number,
  botId: string,
  chatId: string,
  senderFilter: SqlSenderFilter | undefined,
  preferTableScan: boolean,
): WideAggRow[] {
  const { whereSql, params, impossible } = buildUsageScopeClauses(
    fromMs,
    toMs,
    botId,
    chatId,
    senderFilter,
    { preferTableScan },
  )
  if (impossible) return []

  const effTotExpr =
    'CASE WHEN COALESCE(total_tokens, 0) != 0 THEN total_tokens ELSE COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) + COALESCE(cache_read_tokens, 0) + COALESCE(cache_write_tokens, 0) END'
  const notMarkerExpr =
    "NOT (record_kind = 'llm_step' AND COALESCE(total_tokens, 0) = 0 AND COALESCE(tool_calls, 0) = 0 AND COALESCE(tool_errors, 0) > 0)"

  const rows = db
    .prepare(
      `SELECT
         bot_id, chat_id, chat_type,
         sender_id,
         ${READABLE_SENDER_NAME_SQL},
         CASE WHEN MAX(CASE WHEN sender_type = 'bot' THEN 1 ELSE 0 END) = 1 THEN 'bot' ELSE MAX(sender_type) END AS sender_type,
         record_kind, outcome, trigger,
         agent_preset, provider, model,
         MAX(CASE WHEN record_kind = 'llm_step' AND (trigger = 'listener' OR listener_name != '') THEN 1 ELSE 0 END) AS has_listener_step,
         MAX(CASE WHEN trigger = 'listener' OR listener_name != '' OR (record_kind = 'triage' AND outcome = 'silent') THEN 1 ELSE 0 END) AS has_listener_activity,
         MAX(CASE WHEN outcome IN ('error', 'fallback', 'aborted') OR COALESCE(tool_errors, 0) > 0 THEN 1 ELSE 0 END) AS has_error_rows,
         COUNT(*) AS row_cnt,
         COALESCE(SUM(CASE WHEN ${notMarkerExpr} THEN 1 ELSE 0 END), 0) AS non_marker_cnt,
         COALESCE(SUM(CASE WHEN record_kind = 'llm_step' THEN COALESCE(step_count, 1) ELSE 0 END), 0) AS llm_steps,
         COALESCE(SUM(CASE WHEN record_kind = 'llm_step' AND ${notMarkerExpr} THEN COALESCE(step_count, 1) ELSE 0 END), 0) AS non_marker_llm_steps,
         COALESCE(SUM(COALESCE(input_tokens, 0)), 0) AS input_tokens,
         COALESCE(SUM(COALESCE(output_tokens, 0)), 0) AS output_tokens,
         COALESCE(SUM(COALESCE(cache_read_tokens, 0)), 0) AS cache_read_tokens,
         COALESCE(SUM(COALESCE(cache_write_tokens, 0)), 0) AS cache_write_tokens,
         COALESCE(SUM(COALESCE(reasoning_tokens, 0)), 0) AS reasoning_tokens,
         COALESCE(SUM(COALESCE(total_tokens, 0)), 0) AS raw_total_tokens,
         COALESCE(SUM(${effTotExpr}), 0) AS eff_total_tokens,
         COALESCE(SUM(COALESCE(tool_calls, 0)), 0) AS tool_calls,
         COALESCE(SUM(COALESCE(tool_errors, 0)), 0) AS tool_errors,
         COALESCE(SUM(CASE WHEN ${notMarkerExpr} AND (record_kind IN ('llm_step', 'triage') OR COALESCE(total_tokens, 0) > 0) THEN MAX(CASE WHEN record_kind = 'llm_step' AND COALESCE(step_count, 1) > 0 THEN COALESCE(step_count, 1) ELSE 1 END, COALESCE(total_tokens, 0)) ELSE 0 END), 0) AS model_weight,
         COALESCE(SUM(CASE WHEN record_kind = 'turn' AND outcome IN ('replied', 'quick_reply', 'completed') AND latency_ms IS NOT NULL AND latency_ms >= 0 THEN latency_ms ELSE 0 END), 0) AS turn_lat_sum,
         COALESCE(SUM(CASE WHEN record_kind = 'turn' AND outcome IN ('replied', 'quick_reply', 'completed') AND latency_ms IS NOT NULL AND latency_ms >= 0 THEN 1 ELSE 0 END), 0) AS turn_lat_cnt,
         MIN(timestamp_ms) AS min_ts,
         MAX(timestamp_ms) AS max_ts
       FROM telemetry_usage_events
       WHERE ${whereSql}
       GROUP BY
         bot_id, chat_id, chat_type,
         sender_id,
         CASE WHEN sender_id != '' THEN '' ELSE sender_name END,
         record_kind, outcome, trigger,
         agent_preset, provider, model`,
    )
    .all(...params) as unknown as WideAggRow[]
  rows.sort((a, b) => (Number(a.min_ts) || 0) - (Number(b.min_ts) || 0))
  return rows
}

export function queryErrorBreakdownSql(
  db: BridgeDatabase,
  fromMs: number,
  toMs: number,
  botId: string,
  chatId: string,
  senderFilter: SqlSenderFilter | undefined,
  preferTableScan: boolean,
): ObservabilityErrorBreakdown[] {
  const { whereSql, params, impossible } = buildUsageScopeClauses(
    fromMs,
    toMs,
    botId,
    chatId,
    senderFilter,
    { preferTableScan },
  )
  if (impossible) return []

  const rows = db
    .prepare(
      `SELECT
         record_kind,
         outcome,
         error_code,
         COALESCE(SUM(COALESCE(tool_errors, 0)), 0) AS tool_errors,
         COUNT(*) AS row_cnt,
         MAX(timestamp_ms) AS max_ts
       FROM telemetry_usage_events
       WHERE ${whereSql}
         AND (outcome IN ('error', 'fallback', 'aborted') OR tool_errors > 0)
       GROUP BY record_kind, outcome, error_code, CASE WHEN tool_errors > 0 THEN 1 ELSE 0 END`,
    )
    .all(...params) as unknown as ErrorAggSqlRow[]

  const map = new Map<string, { count: number; latestAtMs: number }>()
  let total = 0
  for (const row of rows) {
    const toolErrors = Number(row.tool_errors) || 0
    const cnt = Number(row.row_cnt) || 0
    const code =
      row.error_code.trim() ||
      (row.outcome === 'fallback'
        ? 'triage_fallback'
        : row.outcome === 'aborted'
          ? 'turn_aborted'
          : toolErrors > 0
            ? 'tool_error'
            : 'turn_error')
    const weight = row.record_kind === 'llm_step' && toolErrors > 0 ? toolErrors : cnt
    const prev = map.get(code) ?? { count: 0, latestAtMs: 0 }
    prev.count += weight
    prev.latestAtMs = Math.max(prev.latestAtMs, Number(row.max_ts) || 0)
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

export function queryUnfilteredSenderAggRows(
  db: BridgeDatabase,
  fromMs: number,
  toMs: number,
  botId: string,
  chatId: string,
  preferTableScan: boolean,
): UnfilteredSenderAggRow[] {
  const { whereSql, params } = buildUsageScopeClauses(fromMs, toMs, botId, chatId, undefined, {
    preferTableScan,
  })
  const rows = db
    .prepare(
      `SELECT
         bot_id, chat_id, chat_type,
         sender_id,
         ${READABLE_SENDER_NAME_SQL},
         CASE WHEN MAX(CASE WHEN sender_type = 'bot' THEN 1 ELSE 0 END) = 1 THEN 'bot' ELSE MAX(sender_type) END AS sender_type,
         record_kind,
         COUNT(*) AS row_cnt,
         COALESCE(SUM(COALESCE(total_tokens, 0)), 0) AS raw_total_tokens,
         MIN(timestamp_ms) AS min_ts
       FROM telemetry_usage_events
       WHERE ${whereSql} AND (sender_id != '' OR sender_name != '')
       GROUP BY bot_id, chat_id, chat_type, sender_id, CASE WHEN sender_id != '' THEN '' ELSE sender_name END, record_kind`,
    )
    .all(...params) as unknown as UnfilteredSenderAggRow[]
  rows.sort((a, b) => (Number(a.min_ts) || 0) - (Number(b.min_ts) || 0))
  return rows
}

export function streamSessionDimRows(
  db: BridgeDatabase,
  fromMs: number,
  toMs: number,
  bucketSpanMs: number,
  botId: string,
  chatId: string,
  senderFilter: SqlSenderFilter | undefined,
  preferTableScan: boolean,
  onRow: (
    sessionId: string,
    botId: string,
    chatId: string,
    senderId: string,
    senderName: string,
    senderType: string,
    effTrigger: string,
    agentKey: string,
    countForAgent: number,
    bucketIdx: number,
  ) => void,
): void {
  const { whereSql, params, impossible } = buildUsageScopeClauses(
    fromMs,
    toMs,
    botId,
    chatId,
    senderFilter,
    { preferTableScan },
  )
  if (impossible) return

  const stmt = db.prepare(
    `SELECT
       session_id,
       bot_id,
       chat_id,
       sender_id,
       ${READABLE_SENDER_NAME_SQL},
       CASE WHEN MAX(CASE WHEN sender_type = 'bot' THEN 1 ELSE 0 END) = 1 THEN 'bot' ELSE MAX(sender_type) END AS sender_type,
       CASE WHEN record_kind = 'triage' THEN 'triage'
            WHEN TRIM(trigger) != '' THEN TRIM(trigger)
            WHEN chat_type = 'p2p' THEN 'p2p'
            ELSE 'mention' END AS eff_trigger,
       CASE WHEN record_kind = 'triage' OR TRIM(trigger) = 'triage' THEN '${TRIAGE_AGENT_KEY}'
            WHEN TRIM(agent_preset) != '' THEN TRIM(agent_preset)
            ELSE '${UNATTRIBUTED_AGENT_KEY}' END AS agent_key,
       MAX(CASE WHEN NOT (record_kind = 'llm_step' AND total_tokens = 0 AND tool_calls = 0 AND tool_errors > 0)
                 AND (record_kind IN ('llm_step', 'triage') OR COALESCE(total_tokens, 0) > 0) THEN 1 ELSE 0 END) AS count_for_agent,
       CAST((timestamp_ms - ?) / ? AS INTEGER) AS bucket_idx
     FROM telemetry_usage_events
     WHERE ${whereSql} AND session_id != ''
     GROUP BY session_id, bot_id, chat_id, sender_id, CASE WHEN sender_id != '' THEN '' ELSE sender_name END, eff_trigger, agent_key, bucket_idx`,
  )
  const arrayMode = typeof (stmt as { setReturnArrays?: unknown }).setReturnArrays === 'function'
  if (arrayMode) {
    ;(stmt as unknown as { setReturnArrays: (enabled: boolean) => void }).setReturnArrays(true)
  }
  for (const raw of stmt.iterate(fromMs, bucketSpanMs, ...params)) {
    if (arrayMode) {
      const r = raw as unknown as [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        number,
        number,
      ]
      onRow(r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], Number(r[8]) || 0, Number(r[9]) || 0)
    } else {
      const r = raw as unknown as {
        session_id: string
        bot_id: string
        chat_id: string
        sender_id: string
        sender_name: string
        sender_type: string
        eff_trigger: string
        agent_key: string
        count_for_agent: number
        bucket_idx: number
      }
      onRow(
        r.session_id,
        r.bot_id,
        r.chat_id,
        r.sender_id,
        r.sender_name,
        r.sender_type,
        r.eff_trigger,
        r.agent_key,
        Number(r.count_for_agent) || 0,
        Number(r.bucket_idx) || 0,
      )
    }
  }
}

export function streamLatencyRows(
  db: BridgeDatabase,
  fromMs: number,
  toMs: number,
  botId: string,
  chatId: string,
  senderFilter: SqlSenderFilter | undefined,
  onRow: (
    timestampMs: number,
    recordKind: string,
    botId: string,
    outcome: string,
    latencyMs: number | null,
    queueWaitMs: number | null,
    execMs: number | null,
  ) => void,
): void {
  const { whereSql, params, impossible } = buildUsageScopeClauses(
    fromMs,
    toMs,
    botId,
    chatId,
    senderFilter,
  )
  if (impossible) return

  const stmt = db.prepare(
    `SELECT timestamp_ms, record_kind, bot_id, outcome, latency_ms, queue_wait_ms, exec_ms
     FROM telemetry_usage_events
     WHERE record_kind IN ('turn', 'proactive', 'triage')
       AND (record_kind = 'triage' OR outcome IN ('replied', 'quick_reply', 'completed'))
       AND ${whereSql}
       AND (latency_ms IS NOT NULL OR queue_wait_ms IS NOT NULL OR exec_ms IS NOT NULL)`,
  )
  const arrayMode = typeof (stmt as { setReturnArrays?: unknown }).setReturnArrays === 'function'
  if (arrayMode) {
    ;(stmt as unknown as { setReturnArrays: (enabled: boolean) => void }).setReturnArrays(true)
  }
  for (const raw of stmt.iterate(...params)) {
    if (arrayMode) {
      const r = raw as unknown as [
        number,
        string,
        string,
        string,
        number | null,
        number | null,
        number | null,
      ]
      onRow(Number(r[0]) || 0, r[1], r[2], r[3], r[4], r[5], r[6])
    } else {
      const r = raw as unknown as {
        timestamp_ms: number
        record_kind: string
        bot_id: string
        outcome: string
        latency_ms: number | null
        queue_wait_ms: number | null
        exec_ms: number | null
      }
      onRow(
        Number(r.timestamp_ms) || 0,
        r.record_kind,
        r.bot_id,
        r.outcome,
        r.latency_ms,
        r.queue_wait_ms,
        r.exec_ms,
      )
    }
  }
}

export function querySeriesBucketsSql(
  db: BridgeDatabase,
  fromMs: number,
  toMs: number,
  spec: WindowSpec,
  botId: string,
  chatId: string,
  senderFilter: SqlSenderFilter | undefined,
  preferTableScan: boolean,
): SeriesBucketSqlRow[] {
  const { whereSql, params, impossible } = buildUsageScopeClauses(
    fromMs,
    toMs,
    botId,
    chatId,
    senderFilter,
    { preferTableScan },
  )
  if (impossible) return []

  const effTotExpr =
    'CASE WHEN COALESCE(total_tokens, 0) != 0 THEN total_tokens ELSE COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) + COALESCE(cache_read_tokens, 0) + COALESCE(cache_write_tokens, 0) END'

  return db
    .prepare(
      `SELECT
         CAST((timestamp_ms - ?) / ? AS INTEGER) AS bucket_idx,
         COALESCE(SUM(CASE WHEN record_kind = 'inbound' AND outcome != 'ignored' THEN 1 ELSE 0 END), 0) AS inbound,
         COALESCE(SUM(CASE WHEN record_kind NOT IN ('llm_step', 'inbound', 'triage') AND outcome IN ('replied', 'quick_reply', 'completed') THEN 1 ELSE 0 END), 0) AS replied,
         COALESCE(SUM(CASE WHEN record_kind NOT IN ('llm_step', 'inbound', 'triage') AND outcome = 'silent_skip' THEN 1 ELSE 0 END), 0) AS silent_skipped,
         COALESCE(SUM(CASE WHEN record_kind NOT IN ('llm_step', 'inbound', 'triage') AND outcome = 'error' THEN 1 ELSE 0 END), 0) AS errors,
         COALESCE(SUM(CASE WHEN record_kind = 'llm_step' THEN COALESCE(step_count, 1) ELSE 0 END), 0) AS llm_steps,
         COALESCE(SUM(COALESCE(tool_calls, 0)), 0) AS tool_calls,
         COALESCE(SUM(COALESCE(input_tokens, 0)), 0) AS input_tokens,
         COALESCE(SUM(COALESCE(cache_read_tokens, 0)), 0) AS cache_read_tokens,
         COALESCE(SUM(COALESCE(cache_write_tokens, 0)), 0) AS cache_write_tokens,
         COALESCE(SUM(COALESCE(output_tokens, 0)), 0) AS output_tokens,
         COALESCE(SUM(COALESCE(reasoning_tokens, 0)), 0) AS reasoning_tokens,
         COALESCE(SUM(${effTotExpr}), 0) AS total_tokens
       FROM telemetry_usage_events
       WHERE ${whereSql}
       GROUP BY bucket_idx`,
    )
    .all(fromMs, spec.bucketSpanMs, ...params) as unknown as SeriesBucketSqlRow[]
}

export function queryHeatmapFromHourlyRollups(
  db: BridgeDatabase,
  fromMs: number,
  toMs: number,
  botId: string,
  window: WindowSpec['window'],
): ObservabilityHeatmapResult {
  const fromHourKey = extractLocalHourParts(fromMs).hourKey
  const toHourKey = extractLocalHourParts(toMs).hourKey
  const clauses = ['hour_key >= ?', 'hour_key < ?']
  const params: Array<string | number> = [fromHourKey, toHourKey]
  if (botId) {
    clauses.push('bot_id = ?')
    params.push(botId)
  }
  const rows = db
    .prepare(
      `SELECT day_of_week, hour,
              COALESCE(SUM(activity_count), 0) AS cnt,
              COALESCE(SUM(total_tokens), 0) AS tok
       FROM telemetry_hourly_rollups
       WHERE ${clauses.join(' AND ')}
       GROUP BY day_of_week, hour`,
    )
    .all(...params) as Array<{ day_of_week: number; hour: number; cnt: number; tok: number }>

  const counts = new Int32Array(168)
  const tokens = new Float64Array(168)
  let maxCount = 0
  for (const r of rows) {
    const dow = Number(r.day_of_week)
    const hr = Number(r.hour)
    if (dow < 0 || dow > 6 || hr < 0 || hr > 23) continue
    const idx = dow * 24 + hr
    const cnt = Number(r.cnt) || 0
    counts[idx] = cnt
    tokens[idx] = Number(r.tok) || 0
    if (cnt > maxCount) maxCount = cnt
  }
  const cells = []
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

/**
 * Fetches only listener-relevant non-`llm_step` rows (utilizing partial index `idx_tel_events_listener_ts`)
 * plus SQL-aggregated `llm_step` token totals linked by `session_id` or `trigger='listener'` / `listener_name`,
 * then delegates to `buildListenerSummary` for 100% single-source-of-truth parity.
 */
export function queryListenerSummarySql(
  db: BridgeDatabase,
  config: ConfigRepo,
  fromMs: number,
  toMs: number,
  filters: { readonly botId: string; readonly chatId: string; readonly senderId: string },
  senderFilter: SqlSenderFilter | undefined,
  hasListenerActivity: boolean,
  hasDirectListenerSteps: boolean,
  preferTableScan: boolean,
  targetResolver?: ChatTargetResolver,
): ObservabilityListenerSummary {
  if (!hasListenerActivity) {
    return buildListenerSummary(config, [], filters, targetResolver)
  }
  const { whereSql, params, impossible } = buildUsageScopeClauses(
    fromMs,
    toMs,
    filters.botId,
    filters.chatId,
    senderFilter,
  )
  if (impossible) {
    return buildListenerSummary(config, [], filters, targetResolver)
  }

  // With `botId`, `record_kind != 'llm_step'` hits partial index `idx_tel_events_listener_ts`;
  // without `botId`, adding `AND record_kind != 'llm_step'` proves eligibility for partial index `idx_tel_events_kind_ts`.
  const nonStepKindClause = filters.botId
    ? "record_kind != 'llm_step'"
    : "record_kind IN ('inbound', 'triage', 'turn', 'proactive') AND record_kind != 'llm_step'"

  const nonStepRows = db
    .prepare(
      `SELECT timestamp_ms, record_kind, bot_id, chat_id, chat_type, session_id,
              sender_id, sender_name, sender_type,
              trigger, listener_name, silence_source,
              agent_preset, provider, model, outcome, error_code, latency_ms,
              queue_wait_ms, exec_ms,
              input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
              reasoning_tokens, total_tokens, tool_calls, tool_errors, step_count
       FROM telemetry_usage_events
       WHERE ${whereSql}
         AND ${nonStepKindClause}
         AND (
           trigger = 'listener'
           OR listener_name != ''
           OR (record_kind = 'triage' AND outcome = 'silent')
         )`,
    )
    .all(...params) as unknown as RawUsageEventRow[]

  const listenerSessionIds = new Set<string>()
  for (const r of nonStepRows) {
    if (
      r.session_id &&
      r.bot_id &&
      r.bot_id !== 'system' &&
      r.chat_id &&
      r.chat_type !== 'p2p' &&
      (r.trigger === 'listener' || (r.listener_name ?? '').trim().length > 0)
    ) {
      listenerSessionIds.add(r.session_id)
    }
  }

  const synthesizedSteps: RawUsageEventRow[] = []
  const appendStepAggRows = (rows: Array<{
    session_id: string
    bot_id: string
    chat_id: string
    chat_type: string
    trigger: string
    listener_name: string
    silence_source: string
    total_tokens: number
    max_ts: number
  }>) => {
    for (const r of rows) {
      synthesizedSteps.push({
        timestamp_ms: Number(r.max_ts) || 0,
        record_kind: 'llm_step',
        bot_id: r.bot_id,
        chat_id: r.chat_id,
        chat_type: r.chat_type,
        session_id: r.session_id,
        sender_id: '',
        sender_name: '',
        sender_type: '',
        trigger: r.trigger,
        listener_name: r.listener_name,
        silence_source: r.silence_source,
        agent_preset: '',
        provider: '',
        model: '',
        outcome: 'completed',
        error_code: '',
        latency_ms: null,
        queue_wait_ms: null,
        exec_ms: null,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        reasoning_tokens: 0,
        total_tokens: Number(r.total_tokens) || 0,
        tool_calls: 0,
        tool_errors: 0,
        step_count: 1,
      })
    }
  }

  // Direct listener-tagged llm_steps (skip full scan when wideAgg saw zero listener-tagged llm_step rows)
  if (hasDirectListenerSteps) {
    const directScope = buildUsageScopeClauses(
      fromMs,
      toMs,
      filters.botId,
      filters.chatId,
      senderFilter,
      { preferTableScan },
    )
    const directStepRows = db
      .prepare(
        `SELECT session_id, bot_id, chat_id, chat_type, trigger, listener_name, silence_source,
                COALESCE(SUM(COALESCE(total_tokens, 0)), 0) AS total_tokens,
                MAX(timestamp_ms) AS max_ts
         FROM telemetry_usage_events
         WHERE ${directScope.whereSql}
           AND record_kind = 'llm_step'
           AND (trigger = 'listener' OR listener_name != '')
         GROUP BY session_id, bot_id, chat_id, chat_type, trigger, listener_name, silence_source`,
      )
      .all(...directScope.params) as Array<{
      session_id: string
      bot_id: string
      chat_id: string
      chat_type: string
      trigger: string
      listener_name: string
      silence_source: string
      total_tokens: number
      max_ts: number
    }>
    appendStepAggRows(directStepRows)
  }

  // Session-linked llm_steps that were NOT tagged with trigger='listener' / listener_name directly.
  // Use `+timestamp_ms` so SQLite seeks `idx_tel_events_session` on the small `session_id IN (...)` list.
  const sessionList = [...listenerSessionIds]
  const CHUNK_SIZE = 400
  const linkedWhereSql = whereSql.replace(/\btimestamp_ms\b/g, '+timestamp_ms')
  for (let i = 0; i < sessionList.length; i += CHUNK_SIZE) {
    const chunk = sessionList.slice(i, i + CHUNK_SIZE)
    const placeholders = chunk.map(() => '?').join(', ')
    const linkedRows = db
      .prepare(
        `SELECT session_id, bot_id, chat_id, chat_type, trigger, listener_name, silence_source,
                COALESCE(SUM(COALESCE(total_tokens, 0)), 0) AS total_tokens,
                MAX(timestamp_ms) AS max_ts
         FROM telemetry_usage_events
         WHERE session_id IN (${placeholders})
           AND ${linkedWhereSql}
           AND record_kind = 'llm_step'
           AND trigger != 'listener'
           AND listener_name = ''
         GROUP BY session_id, bot_id, chat_id, chat_type, trigger, listener_name, silence_source`,
      )
      .all(...chunk, ...params) as Array<{
      session_id: string
      bot_id: string
      chat_id: string
      chat_type: string
      trigger: string
      listener_name: string
      silence_source: string
      total_tokens: number
      max_ts: number
    }>
    appendStepAggRows(linkedRows)
  }

  return buildListenerSummary(
    config,
    synthesizedSteps.length > 0 ? [...nonStepRows, ...synthesizedSteps] : nonStepRows,
    filters,
    targetResolver,
  )
}
