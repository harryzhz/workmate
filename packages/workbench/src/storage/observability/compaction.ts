import { createHash } from 'node:crypto'
import type { BridgeDatabase } from '../database.js'
import { formatDayKey } from './window-totals.js'

/** Days of raw per-step `llm_step` rows preserved verbatim (protects 24h sub-day drilldown fidelity). */
export const COMPACT_RAW_RETENTION_DAYS = 3
export const COMPACT_LLM_STEP_ID_PREFIX = 'compact:llm_step:'

export interface CompactHistoricalLlmStepsResult {
  readonly compactedGroups: number
  readonly compactedRowsRemoved: number
}

interface CompactGroupRow {
  session_id: string
  bot_id: string
  chat_id: string
  chat_type: string
  trigger: string
  agent_preset: string
  provider: string
  model: string
  listener_name: string
  silence_source: string
  sender_id: string
  sender_name: string
  sender_type: string
  outcome: string
  row_cnt: number
  max_ts: number
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
  reasoning_tokens: number
  total_tokens: number
  tool_calls: number
  tool_errors: number
  step_count: number
}

export function startOfLocalDayMs(ms: number): number {
  const d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

export function buildCompactLlmStepId(dayKey: string, group: Pick<
  CompactGroupRow,
  | 'session_id'
  | 'bot_id'
  | 'chat_id'
  | 'chat_type'
  | 'trigger'
  | 'agent_preset'
  | 'provider'
  | 'model'
  | 'listener_name'
  | 'silence_source'
  | 'sender_id'
  | 'sender_name'
  | 'sender_type'
  | 'outcome'
>): string {
  const material = [
    dayKey,
    group.session_id,
    group.bot_id,
    group.chat_id,
    group.chat_type,
    group.trigger,
    group.agent_preset,
    group.provider,
    group.model,
    group.listener_name,
    group.silence_source,
    group.sender_id,
    group.sender_name,
    group.sender_type,
    group.outcome,
  ].join('\u0000')
  const digest = createHash('sha256').update(material, 'utf8').digest('hex').slice(0, 24)
  return `${COMPACT_LLM_STEP_ID_PREFIX}${digest}`
}

/**
 * In-place lossless compaction (Scheme A) for historical (4–90d) clean `llm_step` rows:
 * - Preserves the most recent 3 local calendar days verbatim (protects 24h sub-day drilldown).
 * - Preserves all non-`llm_step` rows and any error / `tool_errors > 0` / `error_code != ''`
 *   rows verbatim so error breakdowns, tool-error markers, and error timestamps stay exact.
 * - Groups clean `llm_step` rows by local calendar day + full business dimensions, summing
 *   tokens, tool calls, and `step_count` into a single deterministic `compact:llm_step:<hash>`
 *   row per group with `MAX(timestamp_ms)`.
 * - 100% idempotent: groups with `< 2` rows are skipped with zero write amplification.
 * - Commits per local calendar day to avoid long write-lock stalls.
 */
export function compactHistoricalLlmSteps(
  db: BridgeDatabase,
  nowMs = Date.now(),
): CompactHistoricalLlmStepsResult {
  const cutoffMs = startOfLocalDayMs(nowMs - COMPACT_RAW_RETENTION_DAYS * 24 * 3_600_000)

  const boundsRow = db
    .prepare(
      `SELECT MIN(timestamp_ms) AS min_ts
       FROM telemetry_usage_events
       WHERE timestamp_ms < ?
         AND record_kind = 'llm_step'
         AND outcome NOT IN ('error', 'fallback', 'aborted')
         AND tool_errors = 0
         AND error_code = ''`,
    )
    .get(cutoffMs) as { min_ts?: number | null } | undefined

  if (boundsRow?.min_ts === undefined || boundsRow.min_ts === null) {
    return { compactedGroups: 0, compactedRowsRemoved: 0 }
  }

  const minTs = Number(boundsRow.min_ts)
  if (!Number.isFinite(minTs) || minTs >= cutoffMs) {
    return { compactedGroups: 0, compactedRowsRemoved: 0 }
  }

  const selectDayGroupsStmt = db.prepare(
    `SELECT
       session_id, bot_id, chat_id, chat_type, trigger,
       agent_preset, provider, model, listener_name, silence_source,
       sender_id, sender_name, sender_type, outcome,
       COUNT(*) AS row_cnt,
       MAX(timestamp_ms) AS max_ts,
       COALESCE(SUM(COALESCE(input_tokens, 0)), 0) AS input_tokens,
       COALESCE(SUM(COALESCE(output_tokens, 0)), 0) AS output_tokens,
       COALESCE(SUM(COALESCE(cache_read_tokens, 0)), 0) AS cache_read_tokens,
       COALESCE(SUM(COALESCE(cache_write_tokens, 0)), 0) AS cache_write_tokens,
       COALESCE(SUM(COALESCE(reasoning_tokens, 0)), 0) AS reasoning_tokens,
       COALESCE(SUM(CASE WHEN COALESCE(total_tokens, 0) != 0 THEN total_tokens ELSE COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) + COALESCE(cache_read_tokens, 0) + COALESCE(cache_write_tokens, 0) END), 0) AS total_tokens,
       COALESCE(SUM(COALESCE(tool_calls, 0)), 0) AS tool_calls,
       COALESCE(SUM(COALESCE(tool_errors, 0)), 0) AS tool_errors,
       COALESCE(SUM(COALESCE(step_count, 1)), 0) AS step_count
     FROM telemetry_usage_events
     WHERE timestamp_ms >= ? AND timestamp_ms < ?
       AND record_kind = 'llm_step'
       AND outcome NOT IN ('error', 'fallback', 'aborted')
       AND tool_errors = 0
       AND error_code = ''
     GROUP BY
       session_id, bot_id, chat_id, chat_type, trigger,
       agent_preset, provider, model, listener_name, silence_source,
       sender_id, sender_name, sender_type, outcome
     HAVING COUNT(*) >= 2`,
  )

  const deleteGroupBySessionStmt = db.prepare(
    `DELETE FROM telemetry_usage_events
     WHERE session_id = ?
       AND session_id != ''
       AND timestamp_ms >= ? AND timestamp_ms < ?
       AND record_kind = 'llm_step'
       AND outcome = ?
       AND tool_errors = 0
       AND error_code = ''
       AND bot_id = ?
       AND chat_id = ?
       AND chat_type = ?
       AND trigger = ?
       AND agent_preset = ?
       AND provider = ?
       AND model = ?
       AND listener_name = ?
       AND silence_source = ?
       AND sender_id = ?
       AND sender_name = ?
       AND sender_type = ?`,
  )

  const deleteGroupNoSessionStmt = db.prepare(
    `DELETE FROM telemetry_usage_events
     WHERE timestamp_ms >= ? AND timestamp_ms < ?
       AND session_id = ''
       AND record_kind = 'llm_step'
       AND outcome = ?
       AND tool_errors = 0
       AND error_code = ''
       AND bot_id = ?
       AND chat_id = ?
       AND chat_type = ?
       AND trigger = ?
       AND agent_preset = ?
       AND provider = ?
       AND model = ?
       AND listener_name = ?
       AND silence_source = ?
       AND sender_id = ?
       AND sender_name = ?
       AND sender_type = ?`,
  )

  const insertCompactedStmt = db.prepare(
    `INSERT OR REPLACE INTO telemetry_usage_events (
       id, timestamp_ms, record_kind, bot_id, chat_id, chat_type, session_id,
       sender_id, sender_name, sender_type,
       trigger, listener_name, silence_source,
       agent_preset, provider, model, outcome, error_code,
       latency_ms, queue_wait_ms, exec_ms,
       input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
       reasoning_tokens, total_tokens, tool_calls, tool_errors, step_count
     ) VALUES (?, ?, 'llm_step', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )

  let compactedGroups = 0
  let compactedRowsRemoved = 0

  const cursor = new Date(minTs)
  cursor.setHours(0, 0, 0, 0)

  while (cursor.getTime() < cutoffMs) {
    const dayStartMs = cursor.getTime()
    const nextDate = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate() + 1)
    const dayEndMs = Math.min(cutoffMs, nextDate.getTime())
    const dayKey = formatDayKey(dayStartMs)

    const groups = selectDayGroupsStmt.all(dayStartMs, dayEndMs) as unknown as CompactGroupRow[]
    if (groups.length > 0) {
      db.transaction(() => {
        for (const g of groups) {
          const delRes = g.session_id
            ? deleteGroupBySessionStmt.run(
                g.session_id,
                dayStartMs,
                dayEndMs,
                g.outcome,
                g.bot_id,
                g.chat_id,
                g.chat_type,
                g.trigger,
                g.agent_preset,
                g.provider,
                g.model,
                g.listener_name,
                g.silence_source,
                g.sender_id,
                g.sender_name,
                g.sender_type,
              )
            : deleteGroupNoSessionStmt.run(
                dayStartMs,
                dayEndMs,
                g.outcome,
                g.bot_id,
                g.chat_id,
                g.chat_type,
                g.trigger,
                g.agent_preset,
                g.provider,
                g.model,
                g.listener_name,
                g.silence_source,
                g.sender_id,
                g.sender_name,
                g.sender_type,
              )
          const deleted = Number(delRes.changes)
          if (deleted < 2) continue

          const compactId = buildCompactLlmStepId(dayKey, g)
          insertCompactedStmt.run(
            compactId,
            Number(g.max_ts),
            g.bot_id,
            g.chat_id,
            g.chat_type,
            g.session_id,
            g.sender_id,
            g.sender_name,
            g.sender_type,
            g.trigger,
            g.listener_name,
            g.silence_source,
            g.agent_preset,
            g.provider,
            g.model,
            g.outcome,
            Number(g.input_tokens) || 0,
            Number(g.output_tokens) || 0,
            Number(g.cache_read_tokens) || 0,
            Number(g.cache_write_tokens) || 0,
            Number(g.reasoning_tokens) || 0,
            Number(g.total_tokens) || 0,
            Number(g.tool_calls) || 0,
            Number(g.tool_errors) || 0,
            Math.max(1, Number(g.step_count) || deleted),
          )
          compactedGroups += 1
          compactedRowsRemoved += deleted - 1
        }
      })
    }

    cursor.setTime(nextDate.getTime())
  }

  return { compactedGroups, compactedRowsRemoved }
}
