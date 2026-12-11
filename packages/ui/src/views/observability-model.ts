import type {
  ModelGroup,
  ObservabilityAgentModelSummary,
  ObservabilityWindow,
  RuntimeOption,
} from '../types.js'

export const OBSERVABILITY_WINDOWS: ReadonlyArray<{
  readonly value: ObservabilityWindow
  readonly label: string
  readonly desc: string
}> = [
  { value: '24h', label: '24h', desc: '近 24 小时（按小时）' },
  { value: '7d', label: '7d', desc: '近 7 天（每 6 小时）' },
  { value: '30d', label: '30d', desc: '近 30 天（按天）' },
  { value: '90d', label: '90d', desc: '近 90 天（每 3 天）' },
]

export const P2P_CHAT_FILTER = '__p2p__'
export const TRIAGE_AGENT_KEY = '__triage__'
export const UNATTRIBUTED_AGENT_KEY = '__unknown__'

export const WEEKDAY_LABELS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'] as const
export const CALENDAR_WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const

export const TRIGGER_LABELS: Readonly<Record<string, string>> = {
  mention: '@提及对话',
  p2p: '私聊直达',
  listener: '主动监听',
  substitute: '代答模式',
  delegate: '委派跟进',
  triage: '智能分流',
  schedule: '定时任务',
  reminder: '主动提醒',
  dreaming: 'Dreaming 记忆整理',
  command: '斜杠命令',
  active_thread: '话题续聊',
  'active-thread': '话题续聊',
  'peer-collab': '多智能体协作',
  'peer-ask': '协作静默快问',
  group: '群聊对话',
}

export const ERROR_CODE_LABELS: Readonly<Record<string, string>> = {
  timeout: '模型 / 分流超时',
  rate_limited: '上游限流 / 429',
  auth_error: '鉴权或凭据失败',
  upstream_5xx: '上游服务 5xx',
  upstream_4xx: '上游请求 4xx',
  network_error: '网络连接异常',
  message_recalled: '消息已撤回 (230006)',
  turn_aborted: '回合中止 / 取消',
  triage_fallback: '智能分流回退直通',
  tool_error: '工具调用失败',
  dream_error: 'Dreaming 执行异常',
  turn_error: '回合执行异常',
  llm_error: '模型调用异常',
}

export const TABLE_LABELS: Readonly<Record<string, string>> = {
  telemetry_usage_events: '遥测明细事件',
  telemetry_daily_rollups: '按天聚合指标',
  telemetry_hourly_rollups: '按小时活跃聚合',
  telemetry_session_watermarks: '会话索引水位',
  telemetry_sender_profiles: '触发人档案缓存',
  audit_events: '运行审计日志',
  managed_sessions: '受管会话索引',
  triage_sessions: '智能分流记录',
  triage_context_scopes: '分流滑动上下文',
  session_bindings: '活跃路由绑定',
  binding_aliases: '话题路由别名',
  memory_entries: '长期记忆条目',
  reminders: '提醒事项',
  seen_messages: '消息去重缓存',
  dream_sessions: 'Dreaming 记录',
  hourly_buckets: '小时指标桶',
  pending_turns: '断点续跑表',
  peer_collab_events: '多智能体协作事件',
  groups: '群聊配置',
  bots: '数字伙伴配置',
}

export function resolveTriggerLabel(trigger: string): string {
  return TRIGGER_LABELS[trigger] ?? (trigger || '其他')
}

export function resolveErrorCodeLabel(code: string): string {
  return ERROR_CODE_LABELS[code] ?? (code || '未知异常')
}

export function resolveTableLabel(table: string): string {
  return TABLE_LABELS[table] ?? table
}

const BUILTIN_AGENT_LABELS: Readonly<Record<string, string>> = {
  [TRIAGE_AGENT_KEY]: '智能分流',
  [UNATTRIBUTED_AGENT_KEY]: '其他运行时',
  standard: '标准模式',
  ptc: 'PTC 模式',
  minimal: '极简模式',
  cordis: '创造模式',
}

export function resolveObservabilityAgentLabel(
  agentKey: string,
  runtimes: readonly RuntimeOption[],
): string {
  const clean = agentKey.trim()
  if (!clean) return BUILTIN_AGENT_LABELS[UNATTRIBUTED_AGENT_KEY]!
  if (BUILTIN_AGENT_LABELS[clean]) return BUILTIN_AGENT_LABELS[clean]!
  const match = runtimes.find((r) => r.id === clean || r.providerId === clean)
  if (match?.name) return match.name
  for (const runtime of runtimes) {
    const profile = runtime.profiles?.find(
      (p) => p.providerId === clean || p.presetId === clean,
    )
    if (profile) return `${runtime.name} (${profile.name})`
  }
  return clean
}

export function resolveObservabilityModelLabel(
  rawModel: string,
  agentPreset: string,
  runtimes: readonly RuntimeOption[],
  models: readonly ModelGroup[],
  resolveModelName: (
    agentPreset: string,
    explicitModel: string | undefined,
    runtimes: readonly RuntimeOption[],
    models: readonly ModelGroup[],
  ) => string,
): { readonly label: string; readonly unattributed: boolean } {
  const clean = rawModel.trim()
  if (!clean) {
    return { label: '未记录模型', unattributed: true }
  }
  const preset =
    agentPreset && agentPreset !== TRIAGE_AGENT_KEY && agentPreset !== UNATTRIBUTED_AGENT_KEY
      ? agentPreset
      : ''
  const resolved = resolveModelName(preset, clean, runtimes, models)
  return { label: resolved || clean, unattributed: false }
}

export function formatAgentModelsSummary(
  agentModels: readonly ObservabilityAgentModelSummary[],
  agentPreset: string,
  runtimes: readonly RuntimeOption[],
  models: readonly ModelGroup[],
  resolveModelName: (
    agentPreset: string,
    explicitModel: string | undefined,
    runtimes: readonly RuntimeOption[],
    models: readonly ModelGroup[],
  ) => string,
  maxVisible = 3,
): { readonly text: string; readonly title: string } {
  const names = agentModels
    .filter((m) => m.model.trim().length > 0)
    .map(
      (m) =>
        resolveObservabilityModelLabel(m.model, agentPreset, runtimes, models, resolveModelName)
          .label,
    )
  if (names.length === 0) return { text: '未记录具体模型', title: '' }
  const title = names.join(' · ')
  if (names.length <= maxVisible) return { text: title, title }
  return {
    text: `${names.slice(0, maxVisible).join(' · ')} 等 ${names.length} 个模型`,
    title,
  }
}

export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`
  if (n >= 10_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}K`
  if (n >= 1_000) return `${(n / 1_000).toFixed(2)}K`
  return String(Math.round(n))
}

export function formatCompactNumber(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}K`
  return Math.round(n).toLocaleString('en-US')
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(bytes >= 100 * 1024 ** 2 ? 1 : 2)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(bytes >= 100 * 1024 ? 0 : 1)} KB`
  return `${Math.round(bytes)} B`
}

export function formatLatencyMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms >= 10_000 ? 1 : 2)}s`
  const totalSec = Math.round(ms / 1000)
  if (totalSec < 3600) {
    const mins = Math.floor(totalSec / 60)
    const secs = totalSec % 60
    return secs === 0 ? `${mins}m` : `${mins}m ${secs}s`
  }
  const hours = Math.floor(totalSec / 3600)
  const remMins = Math.round((totalSec % 3600) / 60)
  return remMins === 0 ? `${hours}h` : `${hours}h ${remMins}m`
}

export function formatSubMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—'
  if (ms === 0) return '<0.01ms'
  if (ms < 1) return `${ms.toFixed(2)}ms`
  if (ms < 10) return `${ms.toFixed(1)}ms`
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(2)}s`
}

export function formatUptime(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '0m'
  const days = Math.floor(sec / 86_400)
  const hours = Math.floor((sec % 86_400) / 3_600)
  const mins = Math.floor((sec % 3_600) / 60)
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${mins}m`
  return `${Math.max(1, mins)}m`
}

export function formatDeltaBadge(
  deltaPct: number | null,
  options: { readonly invertGood?: boolean; readonly unit?: '%' | 'pp' } = {},
): {
  readonly text: string
  readonly tone: 'good' | 'bad' | 'neutral'
} {
  if (deltaPct === null || !Number.isFinite(deltaPct)) {
    return { text: 'NEW', tone: 'neutral' }
  }
  const suffix = options.unit ?? '%'
  if (Math.abs(deltaPct) < 0.05) {
    return { text: `0${suffix}`, tone: 'neutral' }
  }
  const sign = deltaPct > 0 ? '+' : '−'
  const text = `${sign}${Math.abs(deltaPct).toFixed(1)}${suffix}`
  const isPositiveGood = !options.invertGood
  const tone = (deltaPct > 0) === isPositiveGood ? 'good' : 'bad'
  return { text, tone }
}

export function resolveHeatmapLevel(count: number, maxCount: number): 0 | 1 | 2 | 3 | 4 {
  if (count <= 0 || maxCount <= 0) return 0
  const ratio = count / maxCount
  if (ratio >= 0.75) return 4
  if (ratio >= 0.45) return 3
  if (ratio >= 0.2) return 2
  return 1
}

/**
 * Perceptual square-root scale for daily calendar heatmaps so a single outlier spike day
 * does not flatten regular active days into the lowest intensity bucket.
 */
export function resolvePerceptualHeatmapLevel(value: number, maxValue: number): 0 | 1 | 2 | 3 | 4 {
  if (value <= 0 || maxValue <= 0) return 0
  const norm = Math.sqrt(Math.min(1, value / maxValue))
  if (norm >= 0.74) return 4
  if (norm >= 0.48) return 3
  if (norm >= 0.24) return 2
  return 1
}

export interface ActivityCalendarDayCell {
  readonly dayKey: string
  readonly year: number
  readonly month: number
  readonly day: number
  readonly dayOfWeekSun0: number
  readonly count: number
  readonly tokens: number
  readonly isToday: boolean
  readonly isFuture: boolean
}

export interface ActivityCalendarWeekColumn {
  readonly weekIndex: number
  readonly startDayKey: string
  readonly endDayKey: string
  readonly rangeLabel: string
  readonly totalCount: number
  readonly totalTokens: number
  readonly activeDays: number
  readonly days: readonly ActivityCalendarDayCell[]
}

export interface ActivityCalendarGrid {
  readonly weeks: readonly ActivityCalendarWeekColumn[]
  readonly monthLabels: ReadonlyArray<{ readonly col: number; readonly label: string }>
  readonly maxDayMetric: number
  readonly useTokenMetric: boolean
  readonly totalCount: number
  readonly totalTokens: number
}

function pad2Num(n: number): string {
  return String(n).padStart(2, '0')
}

function parseYmdUtc(dayKey: string): Date {
  const parts = dayKey.split('-')
  const y = Number(parts[0])
  const m = Number(parts[1])
  const d = Number(parts[2])
  if (Number.isInteger(y) && Number.isInteger(m) && Number.isInteger(d)) {
    return new Date(Date.UTC(y, m - 1, d))
  }
  const now = new Date()
  return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()))
}

function formatUtcDayKey(d: Date): string {
  return `${d.getUTCFullYear()}-${pad2Num(d.getUTCMonth() + 1)}-${pad2Num(d.getUTCDate())}`
}

/**
 * Builds a GitHub / Codex-style 53-week x 7-day (Sun..Sat) calendar matrix ending at `endDayKey`.
 */
export function buildActivityCalendarGrid(
  days: ReadonlyArray<{ readonly dayKey: string; readonly count: number; readonly tokens: number }>,
  endDayKey: string,
  weeksCount = 53,
): ActivityCalendarGrid {
  const endDate = parseYmdUtc(endDayKey)
  const resolvedEndKey = formatUtcDayKey(endDate)
  const endDowSun0 = endDate.getUTCDay()
  const totalWeeks = Math.max(1, Math.min(54, Math.floor(weeksCount)))
  // Start on the Sunday (totalWeeks - 1) full weeks before endDate's week
  const startUtcMs = endDate.getTime() - (endDowSun0 + (totalWeeks - 1) * 7) * 86_400_000

  const byDay = new Map<string, { readonly count: number; readonly tokens: number }>()
  let anyTokens = false
  for (const item of days) {
    byDay.set(item.dayKey, item)
    if (item.tokens > 0) anyTokens = true
  }

  const weeks: ActivityCalendarWeekColumn[] = []
  const monthLabels: Array<{ readonly col: number; readonly label: string }> = []
  let maxDayMetric = 0
  let totalCount = 0
  let totalTokens = 0
  let lastLabeledMonthKey = ''
  let lastLabelCol = -10

  for (let w = 0; w < totalWeeks; w += 1) {
    const colDays: ActivityCalendarDayCell[] = []
    let weekCount = 0
    let weekTokens = 0
    let weekActiveDays = 0
    let firstVisibleMonthKey = ''
    let firstVisibleMonthNum = 0

    for (let dow = 0; dow < 7; dow += 1) {
      const cellDate = new Date(startUtcMs + (w * 7 + dow) * 86_400_000)
      const dayKey = formatUtcDayKey(cellDate)
      const year = cellDate.getUTCFullYear()
      const month = cellDate.getUTCMonth() + 1
      const day = cellDate.getUTCDate()
      const isFuture = dayKey > resolvedEndKey
      const isToday = dayKey === resolvedEndKey
      const hit = isFuture ? undefined : byDay.get(dayKey)
      const count = hit?.count ?? 0
      const tokens = hit?.tokens ?? 0

      if (!isFuture) {
        if (!firstVisibleMonthKey) {
          firstVisibleMonthKey = `${year}-${pad2Num(month)}`
          firstVisibleMonthNum = month
        }
        if (day === 1) {
          firstVisibleMonthKey = `${year}-${pad2Num(month)}`
          firstVisibleMonthNum = month
        }
        weekCount += count
        weekTokens += tokens
        if (count > 0 || tokens > 0) weekActiveDays += 1
        totalCount += count
        totalTokens += tokens
        const metric = anyTokens ? tokens : count
        if (metric > maxDayMetric) maxDayMetric = metric
      }

      colDays.push({
        dayKey,
        year,
        month,
        day,
        dayOfWeekSun0: dow,
        count,
        tokens,
        isToday,
        isFuture,
      })
    }

    if (
      firstVisibleMonthKey &&
      firstVisibleMonthKey !== lastLabeledMonthKey &&
      w - lastLabelCol >= 3 &&
      (w === 0 || w <= totalWeeks - 3)
    ) {
      monthLabels.push({ col: w, label: `${firstVisibleMonthNum}月` })
      lastLabeledMonthKey = firstVisibleMonthKey
      lastLabelCol = w
    }

    const firstDay = colDays[0]!
    const lastDay = [...colDays].reverse().find((d) => !d.isFuture) ?? colDays[6]!
    weeks.push({
      weekIndex: w,
      startDayKey: firstDay.dayKey,
      endDayKey: lastDay.dayKey,
      rangeLabel: `${firstDay.month}/${firstDay.day}–${lastDay.month}/${lastDay.day}`,
      totalCount: weekCount,
      totalTokens: weekTokens,
      activeDays: weekActiveDays,
      days: colDays,
    })
  }

  return {
    weeks,
    monthLabels,
    maxDayMetric,
    useTokenMetric: anyTokens,
    totalCount,
    totalTokens,
  }
}

export interface ActivityWeeklySeriesPoint {
  readonly weekIndex: number
  readonly rangeLabel: string
  readonly startDayKey: string
  readonly endDayKey: string
  readonly count: number
  readonly tokens: number
  readonly activeDays: number
  readonly cumCount: number
  readonly cumTokens: number
}

export function buildWeeklyAndCumulativeSeries(
  weeks: readonly ActivityCalendarWeekColumn[],
): ActivityWeeklySeriesPoint[] {
  let cumCount = 0
  let cumTokens = 0
  return weeks.map((w) => {
    cumCount += w.totalCount
    cumTokens += w.totalTokens
    return {
      weekIndex: w.weekIndex,
      rangeLabel: w.rangeLabel,
      startDayKey: w.startDayKey,
      endDayKey: w.endDayKey,
      count: w.totalCount,
      tokens: w.totalTokens,
      activeDays: w.activeDays,
      cumCount,
      cumTokens,
    }
  })
}

export function buildSparklineGeometry(
  values: readonly number[],
  width: number,
  height: number,
  padY = 3,
): { readonly linePath: string; readonly areaPath: string; readonly hasData: boolean } {
  const clean = values.map((v) => (Number.isFinite(v) && v > 0 ? v : 0))
  const max = Math.max(0, ...clean)
  if (clean.length < 2 || max <= 0) {
    const midY = height - padY
    return {
      linePath: `M 0 ${midY} L ${width} ${midY}`,
      areaPath: '',
      hasData: false,
    }
  }
  const usableH = Math.max(2, height - padY * 2)
  const stepX = width / (clean.length - 1)
  const pts = clean.map((v, i) => {
    const x = Math.round(i * stepX * 10) / 10
    const y = Math.round((padY + usableH * (1 - v / max)) * 10) / 10
    return [x, y] as const
  })
  const linePath = pts.map(([x, y], i) => `${i === 0 ? 'M' : 'L'} ${x} ${y}`).join(' ')
  const areaPath = `${linePath} L ${width} ${height} L 0 ${height} Z`
  return { linePath, areaPath, hasData: true }
}

export function computeNiceAxisMax(rawMax: number): number {
  if (!Number.isFinite(rawMax) || rawMax <= 0) return 1
  const exp = Math.floor(Math.log10(rawMax))
  const pow = 10 ** exp
  const norm = rawMax / pow
  const nice = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10
  return nice * pow
}

/**
 * Compute an even integer axis maximum for 3-tick count charts (`0`, `max / 2`, `max`)
 * so small maxima (e.g. 1, 3, 5) never produce fractional or duplicated midpoint ticks.
 */
export function computeNiceCountAxisMax(rawMax: number): number {
  if (!Number.isFinite(rawMax) || rawMax <= 0) return 2
  if (rawMax <= 10) return Math.ceil(rawMax / 2) * 2
  return computeNiceAxisMax(rawMax)
}

const NICE_DURATION_MS_STEPS = [
  1_000,
  2_000,
  5_000,
  10_000,
  20_000,
  30_000,
  60_000,
  2 * 60_000,
  4 * 60_000,
  6 * 60_000,
  10 * 60_000,
  20 * 60_000,
  30 * 60_000,
  60 * 60_000,
  2 * 60 * 60_000,
  3 * 60 * 60_000,
  4 * 60 * 60_000,
  6 * 60 * 60_000,
  12 * 60 * 60_000,
  24 * 60 * 60_000,
] as const

export function computeNiceDurationAxisMax(rawMaxMs: number): number {
  if (!Number.isFinite(rawMaxMs) || rawMaxMs <= 0) return 1_000
  for (const step of NICE_DURATION_MS_STEPS) {
    if (rawMaxMs <= step) return step
  }
  const hours = Math.ceil(rawMaxMs / 3_600_000)
  return Math.ceil(hours / 6) * 6 * 3_600_000
}

export function splitTelemetryVerb(label: string): {
  readonly verb: string
  readonly target: string
} {
  const trimmed = label.trim()
  const idx = trimmed.indexOf(' ')
  if (idx <= 0) return { verb: '', target: trimmed }
  return {
    verb: trimmed.slice(0, idx),
    target: trimmed.slice(idx + 1).trim(),
  }
}

export function resolveDbQueryTone(
  maxMs: number,
  slowThresholdMs = 100,
): 'primary' | 'warn' | 'error' {
  const threshold = Math.max(10, slowThresholdMs)
  if (maxMs >= threshold) return 'error'
  if (maxMs >= Math.max(30, threshold * 0.4)) return 'warn'
  return 'primary'
}

export function resolveApiRouteTone(p95Ms: number): 'primary' | 'warn' | 'error' {
  if (p95Ms >= 1_500) return 'error'
  if (p95Ms >= 500) return 'warn'
  return 'primary'
}

export function formatSenderRankMeta(sender: {
  readonly sessions: number
  readonly inbound: number
  readonly replied: number
  readonly llmSteps: number
  readonly errors: number
  readonly cacheHitRate: number
}): string {
  const parts: string[] = []
  if (sender.sessions > 0) parts.push(`会话 ${sender.sessions}`)
  if (sender.inbound > 0 || sender.replied > 0) {
    if (sender.inbound > 0) parts.push(`触发 ${sender.inbound}`)
    if (sender.replied > 0) parts.push(`回复 ${sender.replied}`)
  } else if (sender.llmSteps > 0) {
    parts.push(`步数 ${formatCompactNumber(sender.llmSteps)}`)
    if (sender.cacheHitRate > 0) parts.push(`缓存 ${sender.cacheHitRate}%`)
  }
  if (sender.errors > 0) parts.push(`异常 ${sender.errors}`)
  return parts.join(' · ') || '暂无明细'
}
