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

export function formatActivityRangeLabel(
  scope: 'year' | 'month',
  selectedMonth: string | null,
  rangeStartMonth: string,
  rangeEndMonth: string,
): string {
  if (scope === 'month' && selectedMonth) {
    const [y, m] = selectedMonth.split('-')
    if (y && m) return `${y}年${Number(m)}月`
    return selectedMonth
  }
  const [sy, sm] = rangeStartMonth.split('-')
  const [ey, em] = rangeEndMonth.split('-')
  if (sy && ey && sy === ey) {
    return `${ey} 全年`
  }
  if (sy && sm && ey && em) {
    return `${sy}.${sm} – ${ey}.${em}`
  }
  return '近 12 个月'
}

export function formatActivityMonthChipLabel(
  slot: { readonly year: number; readonly month: number },
  index: number,
  allMonths: ReadonlyArray<{ readonly year: number; readonly month: number }>,
): string {
  const firstYear = allMonths[0]?.year
  const lastYear = allMonths[allMonths.length - 1]?.year
  const spansMultipleYears = firstYear !== undefined && lastYear !== undefined && firstYear !== lastYear
  if (spansMultipleYears && (index === 0 || slot.month === 1)) {
    return `${String(slot.year).slice(-2)}/${slot.month}月`
  }
  return `${slot.month}月`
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
