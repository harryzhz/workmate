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
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

export function formatRuntimeQuotaPanelSub(payload: RuntimeSubscriptionQuotasPayload): string {
  return `已检测 ${payload.items.length} 个订阅运行时`
}

export function runtimeQuotaItemState(item: RuntimeSubscriptionQuotaItem) {
  if (item.refreshing) return 'refreshing'
  if (item.status === 'error') return 'error'
  return item.stale ? 'stale' : 'fresh'
}

export type RuntimeQuotaSummaryKind = 'window' | 'credits' | 'disabled' | 'error'

export interface RuntimeQuotaItemSummary {
  readonly kind: RuntimeQuotaSummaryKind
  readonly totalWindows: number
  readonly primaryWindow?: RuntimeQuotaWindow | undefined
  readonly primaryLabel: string
  readonly remainingPct?: number | undefined
  readonly tone?: RuntimeQuotaTone | undefined
  readonly creditsText: string
  readonly errorText: string
}

interface PrimaryWindowCandidate {
  readonly window: RuntimeQuotaWindow
  readonly groupName: string
  readonly groupIndex: number
  readonly orderIndex: number
  readonly remainingPct: number
  readonly resetOrderMs: number
}

function formatRuntimeQuotaSummaryLabel(
  groupName: string,
  windowLabel: string,
  totalGroups: number,
): string {
  const trimmedGroup = groupName.trim()
  const trimmedWindow = windowLabel.trim()
  if (totalGroups > 1 && trimmedGroup.length > 0 && !trimmedWindow.includes('·')) {
    return `${trimmedGroup} · ${trimmedWindow}`
  }
  return trimmedWindow || trimmedGroup
}

function comparePrimaryCandidates(a: PrimaryWindowCandidate, b: PrimaryWindowCandidate): number {
  if (a.remainingPct !== b.remainingPct) return a.remainingPct - b.remainingPct
  if (a.groupIndex !== b.groupIndex) return a.groupIndex - b.groupIndex
  const kindDiff = WINDOW_SORT_ORDER[a.window.kind] - WINDOW_SORT_ORDER[b.window.kind]
  if (kindDiff !== 0) return kindDiff
  if (a.resetOrderMs !== b.resetOrderMs) return a.resetOrderMs - b.resetOrderMs
  return a.orderIndex - b.orderIndex
}

function findBottleneckCandidate(groups: readonly RuntimeQuotaGroup[]): {
  readonly totalWindows: number
  readonly best: PrimaryWindowCandidate | undefined
} {
  let totalWindows = 0
  let best: PrimaryWindowCandidate | undefined

  for (let groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {
    const group = groups[groupIndex]!
    const sorted = sortRuntimeQuotaWindows(group.windows)
    totalWindows += sorted.length

    for (let orderIndex = 0; orderIndex < sorted.length; orderIndex += 1) {
      const win = sorted[orderIndex]!
      if (win.disabled || win.remainingPct === undefined || !Number.isFinite(win.remainingPct)) {
        continue
      }
      const candidate: PrimaryWindowCandidate = {
        window: win,
        groupName: group.name,
        groupIndex,
        orderIndex,
        remainingPct: Math.max(0, Math.min(100, win.remainingPct)),
        resetOrderMs:
          win.resetsAtMs !== undefined && Number.isFinite(win.resetsAtMs) && win.resetsAtMs > 0
            ? win.resetsAtMs
            : Number.POSITIVE_INFINITY,
      }
      if (!best || comparePrimaryCandidates(candidate, best) < 0) best = candidate
    }
  }

  return { totalWindows, best }
}

/**
 * Extract the highest-signal summary for a compact overview tile:
 * - Picks the bottleneck window (lowest remaining %) across all groups.
 * - Tie-breaks by earlier group -> window kind priority -> earlier reset -> original order.
 * - Falls back cleanly to error / credits-only / disabled states when no percentage window exists.
 */
export function summarizeRuntimeQuotaItem(
  item: RuntimeSubscriptionQuotaItem,
): RuntimeQuotaItemSummary {
  const creditsText = formatRuntimeQuotaCredits(item.credits)
  const errorText = item.error?.trim() ?? ''

  if (item.status === 'error' && item.groups.length === 0) {
    return { kind: 'error', totalWindows: 0, primaryLabel: '获取失败', creditsText, errorText }
  }

  const { totalWindows, best } = findBottleneckCandidate(item.groups)
  if (best) {
    return {
      kind: 'window',
      totalWindows,
      primaryWindow: best.window,
      primaryLabel: formatRuntimeQuotaSummaryLabel(best.groupName, best.window.label, item.groups.length),
      remainingPct: best.remainingPct,
      tone: resolveRuntimeQuotaTone(best.remainingPct),
      creditsText,
      errorText,
    }
  }

  if (creditsText.length > 0) {
    return { kind: 'credits', totalWindows, primaryLabel: creditsText, creditsText, errorText }
  }
  if (item.status === 'error') {
    return { kind: 'error', totalWindows, primaryLabel: '获取失败', creditsText, errorText }
  }
  return { kind: 'disabled', totalWindows, primaryLabel: '未启用', creditsText, errorText }
}

export interface QuotaPopoverState {
  readonly activeKey: string | null
  readonly pinned: boolean
}

export const INITIAL_QUOTA_POPOVER_STATE: QuotaPopoverState = {
  activeKey: null,
  pinned: false,
}

export type QuotaPopoverAction =
  | { readonly type: 'hover_open'; readonly key: string }
  | { readonly type: 'hover_close'; readonly key: string }
  | { readonly type: 'toggle_pin'; readonly key: string }
  | { readonly type: 'dismiss' }
  | { readonly type: 'sync_items'; readonly validKeys: readonly string[] }

/** Single-popover state machine supporting non-stealing hover preview + click pinning. */
export function reduceQuotaPopoverState(
  state: QuotaPopoverState,
  action: QuotaPopoverAction,
): QuotaPopoverState {
  switch (action.type) {
    case 'hover_open': {
      if (state.pinned || state.activeKey === action.key) return state
      return { activeKey: action.key, pinned: false }
    }
    case 'hover_close': {
      if (state.pinned || state.activeKey !== action.key) return state
      return INITIAL_QUOTA_POPOVER_STATE
    }
    case 'toggle_pin': {
      if (state.pinned && state.activeKey === action.key) {
        return INITIAL_QUOTA_POPOVER_STATE
      }
      return { activeKey: action.key, pinned: true }
    }
    case 'dismiss': {
      if (state.activeKey === null && !state.pinned) return state
      return INITIAL_QUOTA_POPOVER_STATE
    }
    case 'sync_items': {
      if (state.activeKey === null) return state
      if (action.validKeys.includes(state.activeKey)) return state
      return INITIAL_QUOTA_POPOVER_STATE
    }
  }
}

export interface QuotaPopoverAnchorRect {
  readonly top: number
  readonly bottom: number
  readonly left: number
  readonly right: number
  readonly width: number
  readonly height: number
}

export type QuotaPopoverPlacement = 'bottom' | 'top'

export interface ComputeQuotaPopoverPositionInput {
  readonly anchorRect: QuotaPopoverAnchorRect
  readonly popoverWidth: number
  readonly popoverHeight: number
  readonly viewportWidth: number
  readonly viewportHeight: number
  readonly gap?: number | undefined
  readonly margin?: number | undefined
}

export interface QuotaPopoverPosition {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly maxHeight: number
  readonly placement: QuotaPopoverPlacement
}

const POPOVER_MIN_WIDTH = 280
const POPOVER_MAX_WIDTH = 400
const POPOVER_MIN_HEIGHT = 140
const POPOVER_MAX_HEIGHT = 460
const POPOVER_FLIP_THRESHOLD = 260
const POPOVER_DEFAULT_GAP = 8
const POPOVER_DEFAULT_MARGIN = 12

/**
 * Compute viewport-clamped fixed coordinates for the runtime quota detail popover.
 * Aligns to the anchor's left edge when space allows, right-aligns near the right edge,
 * and flips above the anchor when vertical space below is insufficient and space above is larger.
 */
export function computeQuotaPopoverPosition(
  input: ComputeQuotaPopoverPositionInput,
): QuotaPopoverPosition {
  const gap = input.gap ?? POPOVER_DEFAULT_GAP
  const margin = input.margin ?? POPOVER_DEFAULT_MARGIN

  const maxFitWidth = Math.min(
    POPOVER_MAX_WIDTH,
    Math.max(POPOVER_MIN_WIDTH, input.viewportWidth - margin * 2),
  )
  const width = Math.round(
    input.popoverWidth > 0 && Number.isFinite(input.popoverWidth)
      ? Math.min(maxFitWidth, Math.max(POPOVER_MIN_WIDTH, Math.min(POPOVER_MAX_WIDTH, input.popoverWidth)))
      : maxFitWidth,
  )

  const preferredLeft =
    input.anchorRect.left + width <= input.viewportWidth - margin
      ? input.anchorRect.left
      : input.anchorRect.right - width
  const maxLeft = Math.max(margin, input.viewportWidth - width - margin)
  const left = Math.round(Math.max(margin, Math.min(preferredLeft, maxLeft)))

  const spaceBelow = Math.max(0, input.viewportHeight - (input.anchorRect.bottom + gap) - margin)
  const spaceAbove = Math.max(0, input.anchorRect.top - gap - margin)
  const estimatedHeight =
    input.popoverHeight > 0 && Number.isFinite(input.popoverHeight)
      ? input.popoverHeight
      : POPOVER_FLIP_THRESHOLD
  const requiredBelow = Math.min(estimatedHeight, POPOVER_FLIP_THRESHOLD)
  const placement: QuotaPopoverPlacement =
    spaceBelow < requiredBelow && spaceAbove > spaceBelow ? 'top' : 'bottom'

  const availableSpace = placement === 'top' ? spaceAbove : spaceBelow
  const maxHeight = Math.round(
    Math.max(POPOVER_MIN_HEIGHT, Math.min(POPOVER_MAX_HEIGHT, availableSpace)),
  )
  const clampedHeight = Math.min(estimatedHeight, maxHeight)
  const rawTop =
    placement === 'top'
      ? input.anchorRect.top - gap - clampedHeight
      : input.anchorRect.bottom + gap
  const maxTop = Math.max(margin, input.viewportHeight - clampedHeight - margin)
  const top = Math.round(Math.max(margin, Math.min(rawTop, maxTop)))

  return { left, top, width, maxHeight, placement }
}
