import type {
  ObservabilityLatencyBucket,
  ObservabilityRankModelSummary,
  ObservabilitySeriesPoint,
  ObservabilityWindow,
} from '../../observability-types.js'

export const P2P_CHAT_FILTER_VALUE = '__p2p__'
export const TRIAGE_AGENT_KEY = '__triage__'
export const UNATTRIBUTED_AGENT_KEY = '__unknown__'

export interface WindowSpec {
  readonly window: ObservabilityWindow
  readonly spanMs: number
  readonly bucketSpanMs: number
  readonly bucketCount: number
}

const WINDOW_SPECS: Record<ObservabilityWindow, WindowSpec> = {
  '24h': {
    window: '24h',
    spanMs: 24 * 3_600_000,
    bucketSpanMs: 3_600_000,
    bucketCount: 24,
  },
  '7d': {
    window: '7d',
    spanMs: 7 * 24 * 3_600_000,
    bucketSpanMs: 6 * 3_600_000,
    bucketCount: 28,
  },
  '30d': {
    window: '30d',
    spanMs: 30 * 24 * 3_600_000,
    bucketSpanMs: 24 * 3_600_000,
    bucketCount: 30,
  },
  '90d': {
    window: '90d',
    spanMs: 90 * 24 * 3_600_000,
    bucketSpanMs: 3 * 24 * 3_600_000,
    bucketCount: 30,
  },
}

export function resolveWindowSpec(raw?: string): WindowSpec {
  if (raw === '7d' || raw === '30d' || raw === '90d' || raw === '24h') {
    return WINDOW_SPECS[raw]
  }
  return WINDOW_SPECS['24h']
}

export function alignWindowEnd(nowMs: number, spec: WindowSpec): number {
  const d = new Date(nowMs)
  if (spec.window === '24h') {
    d.setMinutes(0, 0, 0)
    return d.getTime() + 3_600_000
  }
  if (spec.window === '7d') {
    const hourFloor = Math.floor(d.getHours() / 6) * 6
    d.setHours(hourFloor, 0, 0, 0)
    return d.getTime() + 6 * 3_600_000
  }
  d.setHours(0, 0, 0, 0)
  return d.getTime() + 24 * 3_600_000
}

export function formatDayKey(ms: number): string {
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

export function formatBucketLabel(
  startMs: number,
  endMs: number,
  window: ObservabilityWindow,
): { readonly label: string; readonly fullLabel: string } {
  const s = new Date(startMs)
  const e = new Date(Math.max(startMs, endMs - 1))
  if (window === '24h') {
    const hh = pad2(s.getHours())
    return {
      label: `${hh}:00`,
      fullLabel: `${s.getMonth() + 1}/${s.getDate()} ${hh}:00–${hh}:59`,
    }
  }
  if (window === '7d') {
    const md = `${s.getMonth() + 1}/${s.getDate()}`
    const sh = pad2(s.getHours())
    const eh = pad2(e.getHours())
    return {
      label: s.getHours() === 0 ? md : `${sh}:00`,
      fullLabel: `${md} ${sh}:00–${eh}:59`,
    }
  }
  if (window === '30d') {
    const md = `${s.getMonth() + 1}/${s.getDate()}`
    return {
      label: md,
      fullLabel: `${s.getFullYear()}-${pad2(s.getMonth() + 1)}-${pad2(s.getDate())}`,
    }
  }
  const smd = `${s.getMonth() + 1}/${s.getDate()}`
  const emd = `${e.getMonth() + 1}/${e.getDate()}`
  return {
    label: smd,
    fullLabel: `${smd}–${emd}`,
  }
}

export function calcPercentiles(values: readonly number[]): {
  readonly samples: number
  readonly avgMs: number
  readonly p50Ms: number
  readonly p75Ms: number
  readonly p95Ms: number
  readonly p99Ms: number
  readonly maxMs: number
} {
  if (values.length === 0) {
    return { samples: 0, avgMs: 0, p50Ms: 0, p75Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 }
  }
  const sorted = [...values].sort((a, b) => a - b)
  const pick = (q: number) => {
    const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * q) - 1))
    return sorted[idx] ?? 0
  }
  const sum = sorted.reduce((acc, v) => acc + v, 0)
  return {
    samples: sorted.length,
    avgMs: Math.round(sum / sorted.length),
    p50Ms: Math.round(pick(0.5)),
    p75Ms: Math.round(pick(0.75)),
    p95Ms: Math.round(pick(0.95)),
    p99Ms: Math.round(pick(0.99)),
    maxMs: Math.round(sorted[sorted.length - 1] ?? 0),
  }
}

export function calcDeltaPct(current: number, previous: number): number | null {
  if (previous <= 0) {
    return current === 0 ? 0 : null
  }
  return Math.round(((current - previous) / previous) * 1000) / 10
}

export function buildLatencyHistogram(values: readonly number[]): ObservabilityLatencyBucket[] {
  const bins = [
    { id: 'lt_1s', label: '<1s', min: 0, max: 1_000, count: 0 },
    { id: '1_3s', label: '1–3s', min: 1_000, max: 3_000, count: 0 },
    { id: '3_10s', label: '3–10s', min: 3_000, max: 10_000, count: 0 },
    { id: '10_30s', label: '10–30s', min: 10_000, max: 30_000, count: 0 },
    { id: '30_60s', label: '30–60s', min: 30_000, max: 60_000, count: 0 },
    { id: 'gt_60s', label: '>60s', min: 60_000, max: Number.POSITIVE_INFINITY, count: 0 },
  ]
  for (const v of values) {
    for (const b of bins) {
      if (v >= b.min && v < b.max) {
        b.count += 1
        break
      }
    }
  }
  const total = values.length
  return bins.map((b) => ({
    id: b.id,
    label: b.label,
    count: b.count,
    pct: total > 0 ? Math.round((b.count / total) * 1000) / 10 : 0,
  }))
}

export interface RawUsageEventRow {
  timestamp_ms: number
  record_kind: string
  bot_id: string
  chat_id: string
  chat_type: string
  session_id: string
  sender_id: string
  sender_name: string
  sender_type: string
  trigger: string
  listener_name: string
  silence_source: string
  agent_preset: string
  provider: string
  model: string
  outcome: string
  error_code: string
  latency_ms: number | null
  queue_wait_ms: number | null
  exec_ms: number | null
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
  reasoning_tokens: number
  total_tokens: number
  tool_calls: number
  tool_errors: number
  step_count?: number
}

export interface WindowTotals {
  inbound: number
  replied: number
  silentSkipped: number
  ignored: number
  errors: number
  abortedTurns: number
  llmSteps: number
  toolCalls: number
  toolErrors: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  totalTokens: number
  /** Tokens from background/triage workloads (`record_kind = 'triage'` or `trigger IN ('dreaming', 'triage')`). */
  backgroundTokens: number
  triageTotal: number
  triageSilent: number
  triageQuickReply: number
  triageHandoff: number
  triageFallback: number
  triageTokens: number
  scheduleRuns: number
  reminderRuns: number
  dreamRuns: number
  sessions: Set<string>
  latencies: number[]
  queueWaitLatencies: number[]
  queuedTurnCount: number
  execLatencies: number[]
  proactiveLatencies: number[]
  triageLatencies: number[]
}

export function emptyWindowTotals(): WindowTotals {
  return {
    inbound: 0,
    replied: 0,
    silentSkipped: 0,
    ignored: 0,
    errors: 0,
    abortedTurns: 0,
    llmSteps: 0,
    toolCalls: 0,
    toolErrors: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    backgroundTokens: 0,
    triageTotal: 0,
    triageSilent: 0,
    triageQuickReply: 0,
    triageHandoff: 0,
    triageFallback: 0,
    triageTokens: 0,
    scheduleRuns: 0,
    reminderRuns: 0,
    dreamRuns: 0,
    sessions: new Set<string>(),
    latencies: [],
    queueWaitLatencies: [],
    queuedTurnCount: 0,
    execLatencies: [],
    proactiveLatencies: [],
    triageLatencies: [],
  }
}

export function accumulateRow(target: WindowTotals, row: RawUsageEventRow): void {
  const inTok = row.input_tokens || 0
  const outTok = row.output_tokens || 0
  const crTok = row.cache_read_tokens || 0
  const cwTok = row.cache_write_tokens || 0
  const rTok = row.reasoning_tokens || 0
  const totTok = row.total_tokens || inTok + outTok + crTok + cwTok

  target.inputTokens += inTok
  target.outputTokens += outTok
  target.cacheReadTokens += crTok
  target.cacheWriteTokens += cwTok
  target.reasoningTokens += rTok
  target.totalTokens += totTok
  if (row.record_kind === 'triage' || row.trigger === 'dreaming' || row.trigger === 'triage') {
    target.backgroundTokens += totTok
  }
  target.toolCalls += row.tool_calls || 0
  target.toolErrors += row.tool_errors || 0

  if (row.session_id) {
    target.sessions.add(row.session_id)
  }

  const kind = row.record_kind
  const outcome = row.outcome

  if (kind === 'llm_step') {
    target.llmSteps += row.step_count && row.step_count > 0 ? row.step_count : 1
    return
  }

  if (kind === 'inbound') {
    if (outcome === 'ignored') {
      target.ignored += 1
    } else {
      target.inbound += 1
    }
    return
  }

  if (kind === 'triage') {
    target.triageTotal += 1
    target.triageTokens += totTok
    if (outcome === 'silent') target.triageSilent += 1
    else if (outcome === 'quick_reply') target.triageQuickReply += 1
    else if (outcome === 'handoff') target.triageHandoff += 1
    else if (outcome === 'fallback') {
      target.triageFallback += 1
      target.triageHandoff += 1
    }
    if (row.latency_ms !== null && row.latency_ms >= 0) {
      target.triageLatencies.push(row.latency_ms)
    }
    return
  }

  // kind === 'turn' | 'proactive'
  if (row.trigger === 'schedule') target.scheduleRuns += 1
  else if (row.trigger === 'reminder') target.reminderRuns += 1
  else if (row.trigger === 'dreaming') target.dreamRuns += 1

  if (outcome === 'replied' || outcome === 'quick_reply' || outcome === 'completed') {
    target.replied += 1
    if (kind === 'proactive') {
      if (row.latency_ms !== null && row.latency_ms >= 0) {
        target.proactiveLatencies.push(row.latency_ms)
      }
    } else {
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
  } else if (outcome === 'silent_skip') {
    target.silentSkipped += 1
  } else if (outcome === 'ignored') {
    target.ignored += 1
  } else if (outcome === 'aborted') {
    target.abortedTurns += 1
  } else if (outcome === 'error') {
    target.errors += 1
  }
}

export function isToolErrorMarkerRow(row: RawUsageEventRow): boolean {
  return (
    row.record_kind === 'llm_step' &&
    (row.total_tokens || 0) === 0 &&
    (row.tool_calls || 0) === 0 &&
    (row.tool_errors || 0) > 0
  )
}

export function resolveEventAgentKey(row: RawUsageEventRow): string {
  if (row.record_kind === 'triage' || row.trigger.trim() === 'triage') {
    return TRIAGE_AGENT_KEY
  }
  return row.agent_preset.trim()
}

export function addTopModelToken(
  target: Map<string, { model: string; agentPreset: string; totalTokens: number }>,
  row: RawUsageEventRow,
  tokens: number,
): void {
  if (tokens <= 0) return
  const model = row.model.trim()
  if (!model) return
  const key = model.toLowerCase()
  const existing = target.get(key)
  const agentKey = resolveEventAgentKey(row)
  if (existing) {
    existing.totalTokens += tokens
    if (!existing.agentPreset && agentKey) {
      existing.agentPreset = agentKey
    }
  } else {
    target.set(key, {
      model,
      agentPreset: agentKey,
      totalTokens: tokens,
    })
  }
}

export function finalizeTopModels(
  source: Map<string, { model: string; agentPreset: string; totalTokens: number }>,
  limit = 4,
): ObservabilityRankModelSummary[] {
  return [...source.values()]
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .slice(0, limit)
}

export function buildTimeSeries(
  rows: readonly RawUsageEventRow[],
  fromMs: number,
  toMs: number,
  spec: WindowSpec,
): ObservabilitySeriesPoint[] {
  const buckets = Array.from({ length: spec.bucketCount }, (_, idx) => {
    const startMs = fromMs + idx * spec.bucketSpanMs
    const endMs = Math.min(toMs, startMs + spec.bucketSpanMs)
    return {
      startMs,
      endMs,
      totals: emptyWindowTotals(),
    }
  })

  for (const row of rows) {
    const idx = Math.floor((row.timestamp_ms - fromMs) / spec.bucketSpanMs)
    if (idx < 0 || idx >= buckets.length) continue
    accumulateRow(buckets[idx]!.totals, row)
  }

  return buckets.map((b) => {
    const { label, fullLabel } = formatBucketLabel(b.startMs, b.endMs, spec.window)
    const lat = calcPercentiles(b.totals.latencies)
    return {
      bucketStartMs: b.startMs,
      bucketEndMs: b.endMs,
      label,
      fullLabel,
      inbound: b.totals.inbound,
      replied: b.totals.replied,
      silentSkipped: b.totals.silentSkipped,
      errors: b.totals.errors,
      sessions: b.totals.sessions.size,
      llmSteps: b.totals.llmSteps,
      toolCalls: b.totals.toolCalls,
      inputTokens: b.totals.inputTokens,
      cacheReadTokens: b.totals.cacheReadTokens,
      cacheWriteTokens: b.totals.cacheWriteTokens,
      outputTokens: b.totals.outputTokens,
      reasoningTokens: b.totals.reasoningTokens,
      totalTokens: b.totals.totalTokens,
      latencyP50Ms: lat.p50Ms,
      latencyP95Ms: lat.p95Ms,
      avgLatencyMs: lat.avgMs,
    }
  })
}
