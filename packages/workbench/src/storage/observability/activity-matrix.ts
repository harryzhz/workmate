import type {
  ObservabilityActivityDayPoint,
  ObservabilityActivityMatrixPayload,
  ObservabilityActivityMonthSummary,
  ObservabilityHeatmapCell,
} from '../../observability-types.js'
import type { BridgeDatabase } from '../database.js'

export const HOURLY_ROLLUP_RETENTION_DAYS = 400
export const HOURLY_ROLLUP_BACKFILL_META_KEY = 'observability_hourly_rollup_backfill_v1'

export const UPSERT_HOURLY_ROLLUP_SQL = `INSERT INTO telemetry_hourly_rollups (
  hour_key, month_key, day_key, day_of_week, hour, bot_id, activity_count, total_tokens
) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(hour_key, bot_id) DO UPDATE SET
  activity_count = activity_count + excluded.activity_count,
  total_tokens   = total_tokens + excluded.total_tokens`

const MONTH_KEY_RE = /^(\d{4})-(0[1-9]|1[0-2])$/

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

export interface LocalHourParts {
  readonly hourKey: string
  readonly monthKey: string
  readonly dayKey: string
  readonly dayOfWeek: number
  readonly hour: number
}

export function extractLocalHourParts(timestampMs: number): LocalHourParts {
  const d = new Date(timestampMs)
  const y = d.getFullYear()
  const m = pad2(d.getMonth() + 1)
  const day = pad2(d.getDate())
  const h = d.getHours()
  const hh = pad2(h)
  const monthKey = `${y}-${m}`
  const dayKey = `${monthKey}-${day}`
  return {
    hourKey: `${dayKey}T${hh}`,
    monthKey,
    dayKey,
    dayOfWeek: (d.getDay() + 6) % 7, // Mon=0 .. Sun=6
    hour: h,
  }
}

export function isActivityCountedEvent(recordKind: string, outcome: string): boolean {
  if (recordKind === 'inbound') return outcome !== 'ignored'
  return recordKind === 'turn' || recordKind === 'proactive'
}

export function isTokenCountedForHeatmap(recordKind: string, outcome: string): boolean {
  return !(recordKind === 'inbound' && outcome === 'ignored')
}

export interface RollingMonthSlot {
  readonly monthKey: string
  readonly year: number
  readonly month: number
}

/**
 * Returns the 12 consecutive local calendar months ending at `nowMs`'s month,
 * ordered chronologically from oldest to newest.
 */
export function buildRolling12Months(nowMs: number): RollingMonthSlot[] {
  const now = new Date(nowMs)
  const curYear = now.getFullYear()
  const curMonthZero = now.getMonth()
  const slots: RollingMonthSlot[] = []
  for (let offset = 11; offset >= 0; offset -= 1) {
    const d = new Date(curYear, curMonthZero - offset, 1)
    const year = d.getFullYear()
    const month = d.getMonth() + 1
    slots.push({
      monthKey: `${year}-${pad2(month)}`,
      year,
      month,
    })
  }
  return slots
}

function parseDayIndexUtc(dayKey: string): number | null {
  const parts = dayKey.split('-')
  if (parts.length !== 3) return null
  const y = Number(parts[0])
  const m = Number(parts[1])
  const d = Number(parts[2])
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return null
  return Math.floor(Date.UTC(y, m - 1, d) / 86_400_000)
}

export function computeActivityStreaks(
  activeDayKeys: Iterable<string>,
  todayDayKey: string,
  includeCurrentStreak: boolean,
): { readonly currentStreakDays: number; readonly longestStreakDays: number } {
  const dayIndices: number[] = []
  const seen = new Set<number>()
  for (const key of activeDayKeys) {
    const idx = parseDayIndexUtc(key)
    if (idx === null || seen.has(idx)) continue
    seen.add(idx)
    dayIndices.push(idx)
  }
  if (dayIndices.length === 0) {
    return { currentStreakDays: 0, longestStreakDays: 0 }
  }
  dayIndices.sort((a, b) => a - b)

  let longest = 1
  let run = 1
  for (let i = 1; i < dayIndices.length; i += 1) {
    if (dayIndices[i]! - dayIndices[i - 1]! === 1) {
      run += 1
      if (run > longest) longest = run
    } else {
      run = 1
    }
  }

  let current = 0
  if (includeCurrentStreak) {
    const todayIdx = parseDayIndexUtc(todayDayKey)
    const lastIdx = dayIndices[dayIndices.length - 1]!
    if (todayIdx !== null && (lastIdx === todayIdx || lastIdx === todayIdx - 1)) {
      current = 1
      for (let i = dayIndices.length - 2; i >= 0; i -= 1) {
        if (dayIndices[i + 1]! - dayIndices[i]! === 1) {
          current += 1
        } else {
          break
        }
      }
    }
  }

  return { currentStreakDays: current, longestStreakDays: longest }
}

function computeElapsedDaysInScope(
  selectedMonth: string | null,
  months: readonly RollingMonthSlot[],
  nowMs: number,
): number {
  const today = new Date(nowMs)
  const todayYear = today.getFullYear()
  const todayMonth = today.getMonth() + 1
  const todayDay = today.getDate()
  const currentMonthKey = `${todayYear}-${pad2(todayMonth)}`

  if (selectedMonth) {
    if (selectedMonth === currentMonthKey) return todayDay
    const m = MONTH_KEY_RE.exec(selectedMonth)
    if (!m) return 0
    return new Date(Number(m[1]), Number(m[2]), 0).getDate()
  }

  const first = months[0]
  if (!first) return todayDay
  const startIdx = Math.floor(Date.UTC(first.year, first.month - 1, 1) / 86_400_000)
  const endIdx = Math.floor(Date.UTC(todayYear, todayMonth - 1, todayDay) / 86_400_000)
  return Math.max(1, endIdx - startIdx + 1)
}

/**
 * One-time idempotent backfill of `telemetry_hourly_rollups` from existing
 * `telemetry_usage_events`, pushed down to SQLite in 15-minute buckets so
 * local timezone conversion preserves DST & non-whole-hour offsets without
 * loading raw event rows into JS memory.
 */
export function backfillHourlyRollupsFromEvents(db: BridgeDatabase): number {
  const rows = db
    .prepare(
      `SELECT
         CAST(timestamp_ms / 900000 AS INTEGER) AS qh,
         bot_id,
         SUM(CASE WHEN record_kind IN ('inbound', 'turn', 'proactive') THEN 1 ELSE 0 END) AS cnt,
         COALESCE(SUM(COALESCE(total_tokens, 0)), 0) AS tok
       FROM telemetry_usage_events
       WHERE NOT (record_kind = 'inbound' AND outcome = 'ignored')
       GROUP BY qh, bot_id`,
    )
    .all() as Array<{ qh: number; bot_id: string; cnt: number | null; tok: number | null }>

  if (rows.length === 0) return 0

  const aggregated = new Map<
    string,
    {
      readonly parts: LocalHourParts
      readonly botId: string
      activityCount: number
      totalTokens: number
    }
  >()
  const slotCache = new Map<number, LocalHourParts>()

  for (const row of rows) {
    const cnt = Number(row.cnt) || 0
    const tok = Number(row.tok) || 0
    if (cnt <= 0 && tok <= 0) continue
    const qh = Number(row.qh) || 0
    let parts = slotCache.get(qh)
    if (!parts) {
      parts = extractLocalHourParts(qh * 900_000)
      slotCache.set(qh, parts)
    }
    const botId = row.bot_id || 'unknown'
    const key = `${parts.hourKey}|${botId}`
    const existing = aggregated.get(key)
    if (existing) {
      existing.activityCount += cnt
      existing.totalTokens += tok
    } else {
      aggregated.set(key, {
        parts,
        botId,
        activityCount: cnt,
        totalTokens: tok,
      })
    }
  }

  if (aggregated.size === 0) return 0

  // Use INSERT OR REPLACE inside a transaction for clean idempotent seeding when empty;
  // if live writes already arrived concurrently, add only when missing via temp rebuild or MAX.
  const stmt = db.prepare(
    `INSERT INTO telemetry_hourly_rollups (
       hour_key, month_key, day_key, day_of_week, hour, bot_id, activity_count, total_tokens
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(hour_key, bot_id) DO UPDATE SET
       activity_count = MAX(telemetry_hourly_rollups.activity_count, excluded.activity_count),
       total_tokens   = MAX(telemetry_hourly_rollups.total_tokens, excluded.total_tokens)`,
  )
  db.transaction(() => {
    for (const item of aggregated.values()) {
      stmt.run(
        item.parts.hourKey,
        item.parts.monthKey,
        item.parts.dayKey,
        item.parts.dayOfWeek,
        item.parts.hour,
        item.botId,
        item.activityCount,
        item.totalTokens,
      )
    }
  })

  return aggregated.size
}

export function queryActivityMatrixData(
  db: BridgeDatabase,
  options: {
    readonly month?: string
    readonly botId?: string
    readonly nowMs?: number
  } = {},
): ObservabilityActivityMatrixPayload {
  const nowMs = options.nowMs ?? Date.now()
  const botId = options.botId?.trim() || ''
  const months = buildRolling12Months(nowMs)
  const rangeStartMonth = months[0]!.monthKey
  const rangeEndMonth = months[months.length - 1]!.monthKey
  const validMonths = new Set(months.map((m) => m.monthKey))

  const requestedMonth = options.month?.trim() || ''
  const selectedMonth = requestedMonth && validMonths.has(requestedMonth) ? requestedMonth : null
  const scope: 'year' | 'month' = selectedMonth ? 'month' : 'year'

  const todayParts = extractLocalHourParts(nowMs)
  const todayDate = new Date(nowMs)
  // Calendar heatmap starts on the Sunday 52 full weeks prior to today's week (53 columns x 7 rows)
  const calStart = new Date(
    todayDate.getFullYear(),
    todayDate.getMonth(),
    todayDate.getDate() - todayDate.getDay() - 52 * 7,
  )
  const calendarStartDay = `${calStart.getFullYear()}-${pad2(calStart.getMonth() + 1)}-${pad2(calStart.getDate())}`
  const calendarStartMonth = calendarStartDay.slice(0, 7)
  const queryStartMonth = calendarStartMonth < rangeStartMonth ? calendarStartMonth : rangeStartMonth
  const queryStartDay = `${queryStartMonth}-01` < calendarStartDay ? `${queryStartMonth}-01` : calendarStartDay

  const botClause = botId ? ' AND bot_id = ?' : ''
  const botParams: Array<string> = botId ? [botId] : []

  // 1. Per-day totals across the rolling 12-month / 53-week range from hourly rollups
  const hourlyDayRows = db
    .prepare(
      `SELECT day_key, month_key,
              COALESCE(SUM(activity_count), 0) AS cnt,
              COALESCE(SUM(total_tokens), 0) AS tok
       FROM telemetry_hourly_rollups
       WHERE day_key >= ? AND day_key <= ?${botClause}
       GROUP BY day_key, month_key`,
    )
    .all(queryStartDay, todayParts.dayKey, ...botParams) as Array<{
    day_key: string
    month_key: string
    cnt: number | null
    tok: number | null
  }>

  // Merge historical >90d daily rollups for days not yet represented in hourly rollups
  const dailyFallbackRows = db
    .prepare(
      `SELECT day_key,
              COALESCE(SUM(inbound_count + replied_count + silent_count + error_count), 0) AS cnt,
              COALESCE(SUM(total_tokens), 0) AS tok
       FROM telemetry_daily_rollups
       WHERE day_key >= ? AND day_key <= ?${botClause}
       GROUP BY day_key`,
    )
    .all(queryStartDay, todayParts.dayKey, ...botParams) as Array<{
    day_key: string
    cnt: number | null
    tok: number | null
  }>

  const dayTotals = new Map<string, { monthKey: string; count: number; tokens: number }>()
  for (const r of hourlyDayRows) {
    const count = Number(r.cnt) || 0
    const tokens = Number(r.tok) || 0
    if (count <= 0 && tokens <= 0) continue
    dayTotals.set(r.day_key, { monthKey: r.month_key, count, tokens })
  }
  for (const r of dailyFallbackRows) {
    if (dayTotals.has(r.day_key)) continue
    const monthKey = r.day_key.slice(0, 7)
    const count = Number(r.cnt) || 0
    const tokens = Number(r.tok) || 0
    if (count <= 0 && tokens <= 0) continue
    dayTotals.set(r.day_key, { monthKey, count, tokens })
  }

  // 2. Build 12 monthly summaries
  const monthAcc = new Map<string, { count: number; tokens: number; activeDays: number }>()
  for (const slot of months) {
    monthAcc.set(slot.monthKey, { count: 0, tokens: 0, activeDays: 0 })
  }
  for (const entry of dayTotals.values()) {
    const acc = monthAcc.get(entry.monthKey)
    if (!acc) continue
    acc.count += entry.count
    acc.tokens += entry.tokens
    acc.activeDays += 1
  }
  const monthSummaries: ObservabilityActivityMonthSummary[] = months.map((slot) => {
    const acc = monthAcc.get(slot.monthKey)!
    return {
      monthKey: slot.monthKey,
      year: slot.year,
      month: slot.month,
      count: acc.count,
      tokens: acc.tokens,
      activeDays: acc.activeDays,
    }
  })

  // 3. Query 7x24 matrix cells pushed down to SQLite for the selected scope
  const matrixFromMonth = selectedMonth ?? rangeStartMonth
  const matrixToMonth = selectedMonth ?? rangeEndMonth
  const cellRows = db
    .prepare(
      `SELECT day_of_week, hour,
              COALESCE(SUM(activity_count), 0) AS cnt,
              COALESCE(SUM(total_tokens), 0) AS tok
       FROM telemetry_hourly_rollups
       WHERE month_key >= ? AND month_key <= ?${botClause}
       GROUP BY day_of_week, hour`,
    )
    .all(matrixFromMonth, matrixToMonth, ...botParams) as Array<{
    day_of_week: number
    hour: number
    cnt: number | null
    tok: number | null
  }>

  const counts = new Int32Array(168)
  const tokens = new Float64Array(168)
  let maxCount = 0
  let matrixTotalCount = 0
  let matrixTotalTokens = 0
  let peakCell: {
    readonly dayOfWeek: number
    readonly hour: number
    readonly count: number
    readonly tokens: number
  } | null = null

  for (const r of cellRows) {
    const dow = Number(r.day_of_week)
    const hour = Number(r.hour)
    if (!Number.isInteger(dow) || dow < 0 || dow > 6 || !Number.isInteger(hour) || hour < 0 || hour > 23) {
      continue
    }
    const cnt = Number(r.cnt) || 0
    const tok = Number(r.tok) || 0
    const idx = dow * 24 + hour
    counts[idx] = cnt
    tokens[idx] = tok
    matrixTotalCount += cnt
    matrixTotalTokens += tok
    if (cnt > maxCount) maxCount = cnt
    if (
      cnt > 0 &&
      (!peakCell || cnt > peakCell.count || (cnt === peakCell.count && tok > peakCell.tokens))
    ) {
      peakCell = { dayOfWeek: dow, hour, count: cnt, tokens: tok }
    }
  }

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

  // 4. Scope summary (active days, streaks, totals) & daily series for 53-week calendar grid
  const scopedActiveDays: string[] = []
  let scopedDayCount = 0
  let scopedDayTokens = 0
  const days: ObservabilityActivityDayPoint[] = []
  for (const [dayKey, entry] of dayTotals.entries()) {
    if (dayKey >= calendarStartDay && dayKey <= todayParts.dayKey) {
      days.push({
        dayKey,
        count: entry.count,
        tokens: entry.tokens,
      })
    }
    if (selectedMonth) {
      if (entry.monthKey !== selectedMonth) continue
    } else if (!validMonths.has(entry.monthKey)) {
      continue
    }
    scopedActiveDays.push(dayKey)
    scopedDayCount += entry.count
    scopedDayTokens += entry.tokens
  }
  days.sort((a, b) => (a.dayKey < b.dayKey ? -1 : a.dayKey > b.dayKey ? 1 : 0))

  const includeCurrentStreak = !selectedMonth || selectedMonth === rangeEndMonth
  const streaks = computeActivityStreaks(scopedActiveDays, todayParts.dayKey, includeCurrentStreak)
  const totalDays = computeElapsedDaysInScope(selectedMonth, months, nowMs)

  return {
    generatedAtMs: nowMs,
    scope,
    selectedMonth,
    rangeStartMonth,
    rangeEndMonth,
    rangeStartDay: calendarStartDay,
    rangeEndDay: todayParts.dayKey,
    summary: {
      totalCount: Math.max(matrixTotalCount, scopedDayCount),
      totalTokens: Math.max(matrixTotalTokens, scopedDayTokens),
      activeDays: scopedActiveDays.length,
      totalDays,
      currentStreakDays: streaks.currentStreakDays,
      longestStreakDays: streaks.longestStreakDays,
      peakCell,
    },
    months: monthSummaries,
    days,
    maxCount,
    cells,
  }
}
