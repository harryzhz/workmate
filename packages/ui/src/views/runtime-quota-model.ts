import type {
  RuntimeQuotaGroup,
  RuntimeQuotaWindow,
  RuntimeQuotaWindowKind,
  RuntimeSubscriptionQuotaItem,
  RuntimeSubscriptionQuotasPayload,
} from '../types.js'

export type RuntimeQuotaTone = 'good' | 'warn' | 'bad'

export type RuntimeQuotaPanelState = 'ready' | 'loading' | 'error' | 'hidden'

export interface ResolveRuntimeQuotaPanelStateInput {
  readonly data: RuntimeSubscriptionQuotasPayload | null
  readonly loading?: boolean | undefined
  readonly error?: string | undefined
}

/**
 * Single source of truth for RuntimeQuotaPanel visibility and presentation state:
 * 1. `ready`: at least one runtime quota item is available (kept visible during refresh or transient errors).
 * 2. `loading`: no items yet while an initial load or refresh is in progress.
 * 3. `error`: no items yet and the latest fetch failed (shows inline retry state).
 * 4. `hidden`: loaded cleanly with no authenticated subscription runtimes.
 */
export function resolveRuntimeQuotaPanelState(
  input: ResolveRuntimeQuotaPanelStateInput,
): RuntimeQuotaPanelState {
  if (input.data !== null && input.data.items.length > 0) return 'ready'
  if (input.loading) return 'loading'
  if (input.error && input.error.trim().length > 0) return 'error'
  return 'hidden'
}

export type RuntimeQuotaFetchMode = 'enter' | 'manual' | 'background'

export interface RuntimeQuotaFetchPlan {
  readonly refresh: boolean
  readonly showLoading: boolean
  readonly toastErrorWhenCached: boolean
}

export function resolveRuntimeQuotaFetchPlan(
  mode: RuntimeQuotaFetchMode,
): RuntimeQuotaFetchPlan {
  switch (mode) {
    case 'enter':
      return { refresh: true, showLoading: true, toastErrorWhenCached: false }
    case 'manual':
      return { refresh: true, showLoading: true, toastErrorWhenCached: true }
    case 'background':
      return { refresh: false, showLoading: false, toastErrorWhenCached: false }
  }
}

const WINDOW_SORT_ORDER: Readonly<Record<RuntimeQuotaWindowKind, number>> = {
  five_hour: 0,
  weekly: 1,
  daily: 2,
  monthly: 3,
  other: 4,
}

/** Sort windows with 5-hour and weekly quotas surfaced first while preserving relative order. */
export function sortRuntimeQuotaWindows(
  windows: readonly RuntimeQuotaWindow[],
): readonly RuntimeQuotaWindow[] {
  return [...windows].sort((a, b) => WINDOW_SORT_ORDER[a.kind] - WINDOW_SORT_ORDER[b.kind])
}

/** Semantic tone thresholds: >40% good, 15%~40% warn, <15% bad. */
export function resolveRuntimeQuotaTone(remainingPct: number): RuntimeQuotaTone {
  if (!Number.isFinite(remainingPct) || remainingPct < 15) return 'bad'
  if (remainingPct <= 40) return 'warn'
  return 'good'
}

export function formatRuntimeQuotaPct(remainingPct: number): string {
  if (!Number.isFinite(remainingPct)) return '—'
  const clamped = Math.max(0, Math.min(100, remainingPct))
  const rounded = Math.round(clamped * 10) / 10
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`
}

export function formatExactResetTimestamp(resetsAtMs: number): string {
  if (!Number.isFinite(resetsAtMs) || resetsAtMs <= 0) return ''
  const d = new Date(resetsAtMs)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function formatRuntimeQuotaResetCountdown(
  resetsAtMs: number | undefined,
  nowMs: number,
  remainingPct?: number,
): { readonly text: string; readonly title: string } {
  if (resetsAtMs === undefined || !Number.isFinite(resetsAtMs) || resetsAtMs <= 0) {
    if (remainingPct !== undefined && Number.isFinite(remainingPct) && remainingPct >= 99.9) {
      return { text: '额度充足', title: '' }
    }
    return { text: '', title: '' }
  }

  const exact = formatExactResetTimestamp(resetsAtMs)
  const title = exact ? `重置时间：${exact}` : ''
  const diffMs = resetsAtMs - nowMs
  if (diffMs <= 0) {
    return { text: '即将重置', title }
  }
  if (diffMs < 60_000) {
    return { text: '<1m 后重置', title }
  }
  const totalMins = Math.ceil(diffMs / 60_000)
  if (totalMins < 60) {
    return { text: `${totalMins}m 后重置`, title }
  }
  const totalHours = Math.floor(totalMins / 60)
  const remMins = totalMins % 60
  if (totalHours < 24) {
    return {
      text: remMins > 0 ? `${totalHours}h ${remMins}m 后重置` : `${totalHours}h 后重置`,
      title,
    }
  }
  const days = Math.floor(totalHours / 24)
  const remHours = totalHours % 24
  return {
    text: remHours > 0 ? `${days}d ${remHours}h 后重置` : `${days}d 后重置`,
    title,
  }
}

export function formatRuntimeQuotaCredits(
  credits: RuntimeSubscriptionQuotaItem['credits'],
): string {
  if (!credits) return ''
  if (credits.unlimited) return '积分无限'
  const raw = credits.balance?.trim()
  if (!raw) return ''
  const num = Number(raw)
  if (Number.isFinite(num)) {
    const formatted = num.toLocaleString('en-US', { maximumFractionDigits: 2 })
    return `积分余额 ${formatted}`
  }
  return `积分余额 ${raw}`
}

export function formatRuntimeQuotaAmountTitle(window: RuntimeQuotaWindow): string {
  if (window.remainingAmount === undefined) return ''
  const rem = window.remainingAmount.toLocaleString('en-US', { maximumFractionDigits: 1 })
  if (window.limitAmount !== undefined && window.limitAmount > 0) {
    const lim = window.limitAmount.toLocaleString('en-US', { maximumFractionDigits: 1 })
    return `剩余额度：${rem} / ${lim}`
  }
  return `剩余额度：${rem}`
}

export function shouldRenderQuotaGroupHeader(
  group: RuntimeQuotaGroup,
  totalGroups: number,
): boolean {
  if (group.description && group.description.trim().length > 0) return true
  if (totalGroups > 1 && group.name.trim().length > 0) return true
  return false
}

export function formatRuntimeQuotaClock(tsMs: number): string {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return ''
  const d = new Date(tsMs)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function formatRuntimeQuotaPanelSub(payload: RuntimeSubscriptionQuotasPayload): string {
  const count = payload.items.length
  const clock = formatRuntimeQuotaClock(payload.generatedAtMs)
  const parts = [`已检测 ${count} 个订阅运行时`]
  if (clock) parts.push(`更新于 ${clock}`)
  return parts.join(' · ')
}
