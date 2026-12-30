import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import {
  Button,
  IconCloseOutlineRegular,
  IconRefreshOutlineRegular,
  Tag,
  useDismissOnOutsidePointer,
  usePointerGrace,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  RuntimeQuotaGroup,
  RuntimeQuotaWindow,
  RuntimeSubscriptionQuotaItem,
  RuntimeSubscriptionQuotasPayload,
} from '../types.js'
import {
  INITIAL_QUOTA_POPOVER_STATE,
  computeQuotaPopoverPosition,
  formatRuntimeQuotaAmountTitle,
  formatRuntimeQuotaClock,
  formatRuntimeQuotaCredits,
  formatRuntimeQuotaPanelSub,
  formatRuntimeQuotaPct,
  formatRuntimeQuotaResetCountdown,
  reduceQuotaPopoverState,
  resolveRuntimeQuotaPanelState,
  resolveRuntimeQuotaTone,
  runtimeQuotaItemState,
  shouldRenderQuotaGroupHeader,
  sortRuntimeQuotaWindows,
  summarizeRuntimeQuotaItem,
  type QuotaPopoverPosition,
} from './runtime-quota-model.js'

const HOVER_OPEN_DELAY_MS = 140
const POPOVER_TARGET_WIDTH = 400
const SKELETON_TILE_SLOTS = [0, 1, 2, 3] as const

function isSamePopoverPosition(
  prev: QuotaPopoverPosition | null,
  next: QuotaPopoverPosition,
): boolean {
  return (
    prev !== null &&
    prev.left === next.left &&
    prev.top === next.top &&
    prev.width === next.width &&
    prev.maxHeight === next.maxHeight &&
    prev.placement === next.placement
  )
}

function measurePopoverNaturalHeight(
  popoverEl: HTMLElement | null,
  bodyEl: HTMLElement | null,
): number {
  if (!popoverEl) return 0
  const outerHeight = popoverEl.offsetHeight
  if (!bodyEl) return outerHeight
  const bodyOverflow = Math.max(0, bodyEl.scrollHeight - bodyEl.clientHeight)
  return outerHeight + bodyOverflow
}

function QuotaLoadingSkeleton() {
  return (
    <div className="fb-obs-quota-grid" aria-hidden="true">
      {SKELETON_TILE_SLOTS.map((slot) => (
        <div key={slot} className="fb-obs-quota-tile fb-obs-quota-tile-skeleton">
          <div className="fb-obs-quota-tile-head">
            <span className="fb-obs-quota-skeleton-bar fb-obs-quota-skeleton-title" />
            <span className="fb-obs-quota-skeleton-bar fb-obs-quota-skeleton-pct" />
          </div>
          <div className="fb-obs-quota-skeleton-track" />
          <div className="fb-obs-quota-tile-foot">
            <span
              className="fb-obs-quota-skeleton-bar fb-obs-quota-skeleton-label"
              data-short={slot % 2 === 1 ? '' : undefined}
            />
            <span
              className="fb-obs-quota-skeleton-bar fb-obs-quota-skeleton-meta"
              data-short={slot % 2 === 1 ? '' : undefined}
            />
          </div>
        </div>
      ))}
    </div>
  )
}

function QuotaWindowRow({
  window,
  nowMs,
}: {
  readonly window: RuntimeQuotaWindow
  readonly nowMs: number
}) {
  if (window.disabled) {
    return (
      <div className="fb-obs-quota-row" data-disabled="">
        <div className="fb-obs-quota-row-top">
          <span className="fb-obs-quota-win-label">{window.label}</span>
          <span className="fb-obs-quota-win-meta fb-mono">
            <span className="fb-obs-muted">未启用</span>
          </span>
        </div>
      </div>
    )
  }

  const hasPct = window.remainingPct !== undefined && Number.isFinite(window.remainingPct)
  const pct = hasPct ? Math.max(0, Math.min(100, window.remainingPct!)) : undefined
  const tone = pct !== undefined ? resolveRuntimeQuotaTone(pct) : undefined
  const countdown = formatRuntimeQuotaResetCountdown(window.resetsAtMs, nowMs, pct)
  const amountTitle = formatRuntimeQuotaAmountTitle(window)
  const barWidth = pct !== undefined ? (pct > 0 ? Math.max(2, pct) : 0) : 0

  return (
    <div className="fb-obs-quota-row">
      <div className="fb-obs-quota-row-top">
        <span className="fb-obs-quota-win-label" title={amountTitle || window.label}>
          {window.label}
        </span>
        <span className="fb-obs-quota-win-meta fb-mono">
          {pct !== undefined ? (
            <strong
              className="fb-obs-quota-pct"
              data-tone={tone}
              title={amountTitle || undefined}
            >
              剩余 {formatRuntimeQuotaPct(pct)}
            </strong>
          ) : (
            amountTitle && <span className="fb-obs-quota-pct">{amountTitle}</span>
          )}
          {countdown.text && (
            <span
              className="fb-obs-quota-reset"
              title={countdown.title || undefined}
            >
              {pct !== undefined || amountTitle ? `· ${countdown.text}` : countdown.text}
            </span>
          )}
        </span>
      </div>
      {pct !== undefined && (
        <div className="fb-obs-quota-track" aria-hidden="true">
          <div
            className="fb-obs-quota-fill"
            data-tone={tone}
            style={{ width: `${barWidth}%` }}
          />
        </div>
      )}
    </div>
  )
}

function QuotaGroupBlock({
  group,
  totalGroups,
  nowMs,
}: {
  readonly group: RuntimeQuotaGroup
  readonly totalGroups: number
  readonly nowMs: number
}) {
  const showHeader = shouldRenderQuotaGroupHeader(group, totalGroups)
  const orderedWindows = sortRuntimeQuotaWindows(group.windows)

  return (
    <div className="fb-obs-quota-group">
      {showHeader && (
        <div className="fb-obs-quota-group-head">
          {group.name && <span className="fb-obs-quota-group-name">{group.name}</span>}
          {group.description && (
            <span className="fb-obs-quota-group-desc" title={group.description}>
              {group.description}
            </span>
          )}
        </div>
      )}
      <div className="fb-obs-quota-rows">
        {orderedWindows.map((win) => (
          <QuotaWindowRow key={win.id} window={win} nowMs={nowMs} />
        ))}
      </div>
    </div>
  )
}

export function QuotaPopoverContent({
  item,
  pinned,
  nowMs,
  bodyRef,
  onDismiss,
}: {
  readonly item: RuntimeSubscriptionQuotaItem
  readonly pinned: boolean
  readonly nowMs: number
  readonly bodyRef?: RefObject<HTMLDivElement | null>
  readonly onDismiss?: () => void
}) {
  const creditsText = formatRuntimeQuotaCredits(item.credits)
  const fetchedClock = formatRuntimeQuotaClock(item.fetchedAtMs)

  return (
    <>
      <div className="fb-obs-quota-popover-head">
        <div className="fb-obs-quota-rt-title">
          <strong className="fb-obs-quota-rt-name">{item.runtimeName}</strong>
          {item.profileName && (
            <span className="fb-obs-quota-profile" title={`启动配置：${item.profileName}`}>
              · {item.profileName}
            </span>
          )}
          {item.planName && <Tag tone="neutral">{item.planName}</Tag>}
        </div>
        {(creditsText || item.stale || pinned) && (
          <div className="fb-obs-quota-popover-side fb-mono">
            {creditsText && <span className="fb-obs-quota-credit">{creditsText}</span>}
            {item.stale && (
              <span
                className="fb-obs-quota-stale"
                title={item.error || '刷新暂不可用，当前展示上次成功快照'}
              >
                已缓存
              </span>
            )}
            {pinned && onDismiss && (
              <button
                type="button"
                className="fb-obs-quota-popover-close"
                aria-label="关闭详情"
                onClick={onDismiss}
              >
                <IconCloseOutlineRegular size={13} />
              </button>
            )}
          </div>
        )}
      </div>

      <div ref={bodyRef} className="fb-obs-quota-popover-body">
        {item.stale && item.error && (
          <div className="fb-obs-quota-popover-stale-note">{item.error}</div>
        )}
        {item.status === 'error' && item.groups.length === 0 ? (
          <div className="fb-obs-quota-error">
            {item.error || '暂时无法获取订阅额度，请点击刷新重试'}
          </div>
        ) : item.groups.length > 0 ? (
          <div className="fb-obs-quota-groups">
            {item.groups.map((group) => (
              <QuotaGroupBlock
                key={group.id}
                group={group}
                totalGroups={item.groups.length}
                nowMs={nowMs}
              />
            ))}
          </div>
        ) : creditsText ? (
          <div className="fb-obs-quota-error">{creditsText}</div>
        ) : (
          <div className="fb-obs-quota-error">暂无可展示的额度窗口</div>
        )}
      </div>

      {fetchedClock && (
        <div className="fb-obs-quota-popover-foot fb-mono">
          {item.status === 'error' ? '查询失败于' : 'CLI 返回于'} {fetchedClock}
          {item.refreshing && ' · 更新中'}
        </div>
      )}
    </>
  )
}

function QuotaPopoverPortal({
  item,
  anchorEl,
  pinned,
  popoverId,
  popoverRef,
  nowMs,
  onPointerEnter,
  onPointerLeave,
  onDismiss,
}: {
  readonly item: RuntimeSubscriptionQuotaItem
  readonly anchorEl: HTMLElement | null
  readonly pinned: boolean
  readonly popoverId: string
  readonly popoverRef: RefObject<HTMLDivElement | null>
  readonly nowMs: number
  readonly onPointerEnter: (event: ReactPointerEvent<HTMLDivElement>) => void
  readonly onPointerLeave: (event: ReactPointerEvent<HTMLDivElement>) => void
  readonly onDismiss: () => void
}) {
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState<QuotaPopoverPosition | null>(null)

  useLayoutEffect(() => {
    if (!anchorEl) {
      setPos(null)
      return
    }
    const updatePosition = () => {
      if (!anchorEl.isConnected) {
        onDismiss()
        return
      }
      const rect = anchorEl.getBoundingClientRect()
      const naturalHeight = measurePopoverNaturalHeight(popoverRef.current, bodyRef.current)
      const next = computeQuotaPopoverPosition({
        anchorRect: {
          top: rect.top,
          bottom: rect.bottom,
          left: rect.left,
          right: rect.right,
          width: rect.width,
          height: rect.height,
        },
        popoverWidth: POPOVER_TARGET_WIDTH,
        popoverHeight: naturalHeight,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
      })
      setPos((prev) => (isSamePopoverPosition(prev, next) ? prev : next))
    }

    updatePosition()

    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updatePosition) : null
    observer?.observe(anchorEl)
    if (popoverRef.current) observer?.observe(popoverRef.current)

    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, true)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', updatePosition, true)
    }
  }, [anchorEl, item, pinned, popoverRef, onDismiss])

  if (typeof document === 'undefined' || !anchorEl) return null

  const fallbackWidth = Math.min(
    POPOVER_TARGET_WIDTH,
    Math.max(280, (typeof window !== 'undefined' ? window.innerWidth : 1280) - 24),
  )
  const style: CSSProperties = pos
    ? { left: pos.left, top: pos.top, width: pos.width, maxHeight: pos.maxHeight }
    : { left: 0, top: 0, width: fallbackWidth, visibility: 'hidden' }

  return createPortal(
    <div
      ref={popoverRef}
      id={popoverId}
      role="dialog"
      aria-label={`${item.runtimeName} 订阅额度详情`}
      className="fb-obs-quota-popover fb-num"
      data-placement={pos?.placement ?? 'bottom'}
      data-pinned={pinned ? '' : undefined}
      style={style}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
    >
      <QuotaPopoverContent
        item={item}
        pinned={pinned}
        nowMs={nowMs}
        bodyRef={bodyRef}
        onDismiss={onDismiss}
      />
    </div>,
    document.body,
  )
}

function resolveTileFootMeta(
  item: RuntimeSubscriptionQuotaItem,
  summary: ReturnType<typeof summarizeRuntimeQuotaItem>,
): { readonly label: string; readonly title: string } {
  if (summary.kind === 'window') {
    const amountTitle = summary.primaryWindow
      ? formatRuntimeQuotaAmountTitle(summary.primaryWindow)
      : ''
    return {
      label: summary.primaryLabel,
      title: amountTitle ? `${summary.primaryLabel} · ${amountTitle}` : summary.primaryLabel,
    }
  }
  const fallback =
    summary.kind === 'credits'
      ? item.planName || '按积分计费'
      : summary.kind === 'error'
        ? item.planName || '暂不可用'
        : item.planName || '未启用窗口'
  return { label: fallback, title: fallback }
}

function QuotaTileBody({
  summary,
  barWidth,
}: {
  readonly summary: ReturnType<typeof summarizeRuntimeQuotaItem>
  readonly barWidth: number
}) {
  if (summary.kind === 'window') {
    return (
      <div className="fb-obs-quota-track fb-obs-quota-tile-track" aria-hidden="true">
        <div className="fb-obs-quota-fill" data-tone={summary.tone} style={{ width: `${barWidth}%` }} />
      </div>
    )
  }
  if (summary.kind === 'credits') {
    return (
      <div className="fb-obs-quota-tile-note fb-mono" title={summary.creditsText}>
        {summary.creditsText}
      </div>
    )
  }
  if (summary.kind === 'error') {
    return (
      <div className="fb-obs-quota-tile-note" title={summary.errorText || undefined}>
        {summary.errorText || '点击查看失败详情'}
      </div>
    )
  }
  return <div className="fb-obs-quota-tile-note">当前无启用额度窗口</div>
}

function QuotaTileMetric({ summary }: { readonly summary: ReturnType<typeof summarizeRuntimeQuotaItem> }) {
  if (summary.kind === 'window' && summary.remainingPct !== undefined) {
    return (
      <span className="fb-obs-quota-tile-metric fb-mono">
        <span className="fb-obs-quota-tile-metric-label">剩余</span>
        <strong className="fb-obs-quota-tile-pct" data-tone={summary.tone}>
          {formatRuntimeQuotaPct(summary.remainingPct)}
        </strong>
      </span>
    )
  }
  if (summary.kind === 'error') {
    return (
      <span className="fb-obs-quota-tile-status" data-tone="bad">
        获取失败
      </span>
    )
  }
  if (summary.kind === 'disabled') {
    return <span className="fb-obs-quota-tile-status">未启用</span>
  }
  return null
}

function QuotaCompactTile({
  item,
  nowMs,
  isOpen,
  isPinned,
  popoverId,
  buttonRef,
  onPointerEnter,
  onPointerLeave,
  onClick,
}: {
  readonly item: RuntimeSubscriptionQuotaItem
  readonly nowMs: number
  readonly isOpen: boolean
  readonly isPinned: boolean
  readonly popoverId: string
  readonly buttonRef: (el: HTMLButtonElement | null) => void
  readonly onPointerEnter: (event: ReactPointerEvent<HTMLButtonElement>) => void
  readonly onPointerLeave: (event: ReactPointerEvent<HTMLButtonElement>) => void
  readonly onClick: () => void
}) {
  const summary = summarizeRuntimeQuotaItem(item)
  const pct = summary.remainingPct
  const barWidth = pct !== undefined ? (pct > 0 ? Math.max(2, pct) : 0) : 0
  const countdown =
    summary.kind === 'window' && summary.primaryWindow
      ? formatRuntimeQuotaResetCountdown(summary.primaryWindow.resetsAtMs, nowMs, pct)
      : { text: '', title: '' }
  const foot = resolveTileFootMeta(item, summary)
  const clock = formatRuntimeQuotaClock(item.fetchedAtMs)
  const state = runtimeQuotaItemState(item)

  return (
    <button
      ref={buttonRef}
      type="button"
      className="fb-obs-quota-tile"
      data-fetched-at-ms={item.fetchedAtMs}
      data-quota-state={state}
      aria-haspopup="dialog"
      aria-expanded={isOpen}
      aria-controls={isOpen ? popoverId : undefined}
      data-open={isOpen ? '' : undefined}
      data-pinned={isPinned ? '' : undefined}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onClick={onClick}
    >
      <div className="fb-obs-quota-tile-head">
        <span className="fb-obs-quota-tile-id">
          <strong className="fb-obs-quota-rt-name" title={item.runtimeName}>
            {item.runtimeName}
          </strong>
          {item.profileName && (
            <span className="fb-obs-quota-profile" title={`启动配置：${item.profileName}`}>
              · {item.profileName}
            </span>
          )}
          {summary.totalWindows > 1 && (
            <span className="fb-obs-quota-count fb-mono">{summary.totalWindows} 项</span>
          )}
        </span>
        <QuotaTileMetric summary={summary} />
      </div>

      <QuotaTileBody summary={summary} barWidth={barWidth} />

      <div className="fb-obs-quota-tile-foot">
        <span className="fb-obs-quota-tile-label" title={foot.title}>
          {foot.label}
        </span>
        {countdown.text && (
          <span className="fb-obs-quota-tile-reset fb-mono" title={countdown.title || undefined}>
            {countdown.text}
          </span>
        )}
      </div>
      <div className="fb-obs-quota-tile-foot fb-obs-quota-sample fb-mono">
        {clock && (
          <time title={new Date(item.fetchedAtMs).toLocaleString()}>
            {item.status === 'error' ? '查询于' : 'CLI 返回于'} {clock}
          </time>
        )}
        {state === 'refreshing' && <span>更新中</span>}
        {state === 'stale' && <span title={item.error}>刷新失败 · 缓存</span>}
      </div>
    </button>
  )
}

function useQuotaPopoverDismissEffects(
  active: boolean,
  gridRef: RefObject<HTMLDivElement | null>,
  popoverRef: RefObject<HTMLDivElement | null>,
  isPinnedRef: RefObject<boolean>,
  dismiss: (restoreFocus: boolean) => void,
) {
  const onOutsideOpenChange = useCallback(
    (open: boolean) => {
      if (!open) dismiss(false)
    },
    [dismiss],
  )
  useDismissOnOutsidePointer(gridRef, active, onOutsideOpenChange, popoverRef)

  useEffect(() => {
    if (!active) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      const shouldFocus =
        isPinnedRef.current ||
        (typeof document !== 'undefined' &&
          popoverRef.current?.contains(document.activeElement) === true)
      dismiss(shouldFocus)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [active, popoverRef, isPinnedRef, dismiss])
}

function useQuotaPopoverController(items: readonly RuntimeSubscriptionQuotaItem[]) {
  const popoverId = `fb-obs-quota-popover-${useId().replace(/[^\w-]/g, '')}`
  const gridRef = useRef<HTMLDivElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const tileRefs = useRef<Map<string, HTMLButtonElement>>(new Map())
  const hoverOpenTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const [popoverState, dispatch] = useReducer(reduceQuotaPopoverState, INITIAL_QUOTA_POPOVER_STATE)
  const stateRef = useRef(popoverState)
  stateRef.current = popoverState
  const pinnedRef = useRef(popoverState.pinned)
  pinnedRef.current = popoverState.pinned

  const clearHoverTimer = useCallback(() => {
    if (hoverOpenTimerRef.current !== null) {
      clearTimeout(hoverOpenTimerRef.current)
      hoverOpenTimerRef.current = null
    }
  }, [])
  useEffect(() => clearHoverTimer, [clearHoverTimer])

  const closeHover = useCallback(() => {
    const cur = stateRef.current
    if (!cur.pinned && cur.activeKey !== null) dispatch({ type: 'hover_close', key: cur.activeKey })
  }, [])
  const { arm: armClose, cancel: cancelClose } = usePointerGrace(closeHover)

  const dismiss = useCallback(
    (restoreFocus = false) => {
      const keyToFocus = stateRef.current.activeKey
      clearHoverTimer()
      cancelClose()
      dispatch({ type: 'dismiss' })
      if (restoreFocus && keyToFocus) {
        const trigger = tileRefs.current.get(keyToFocus)
        if (trigger?.isConnected) trigger.focus()
      }
    },
    [clearHoverTimer, cancelClose],
  )

  const activeItem =
    popoverState.activeKey !== null
      ? (items.find((item) => item.key === popoverState.activeKey) ?? null)
      : null

  const keysSignature = items.map((item) => item.key).join('\0')
  useEffect(() => {
    dispatch({ type: 'sync_items', validKeys: keysSignature ? keysSignature.split('\0') : [] })
  }, [keysSignature])

  useQuotaPopoverDismissEffects(activeItem !== null, gridRef, popoverRef, pinnedRef, dismiss)

  const onTilePointerEnter = useCallback(
    (key: string, event: ReactPointerEvent<HTMLButtonElement>) => {
      if (event.pointerType === 'touch') return
      cancelClose()
      clearHoverTimer()
      const cur = stateRef.current
      if (cur.pinned || cur.activeKey === key) return
      if (cur.activeKey !== null) {
        dispatch({ type: 'hover_open', key })
        return
      }
      hoverOpenTimerRef.current = setTimeout(() => {
        hoverOpenTimerRef.current = null
        dispatch({ type: 'hover_open', key })
      }, HOVER_OPEN_DELAY_MS)
    },
    [cancelClose, clearHoverTimer],
  )

  const onTilePointerLeave = useCallback(
    (key: string, event: ReactPointerEvent<HTMLButtonElement>) => {
      if (event.pointerType === 'touch') return
      clearHoverTimer()
      if (!stateRef.current.pinned && stateRef.current.activeKey === key) armClose()
    },
    [clearHoverTimer, armClose],
  )

  const onTileClick = useCallback(
    (key: string) => {
      clearHoverTimer()
      cancelClose()
      dispatch({ type: 'toggle_pin', key })
    },
    [clearHoverTimer, cancelClose],
  )

  const onPopoverPointerEnter = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.pointerType !== 'touch') cancelClose()
    },
    [cancelClose],
  )

  const onPopoverPointerLeave = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.pointerType !== 'touch' && !stateRef.current.pinned && stateRef.current.activeKey !== null) {
        armClose()
      }
    },
    [armClose],
  )

  const dismissFromButton = useCallback(() => dismiss(true), [dismiss])

  return {
    popoverId,
    gridRef,
    popoverRef,
    tileRefs,
    activeItem,
    pinned: popoverState.pinned,
    onTilePointerEnter,
    onTilePointerLeave,
    onTileClick,
    onPopoverPointerEnter,
    onPopoverPointerLeave,
    dismissFromButton,
  }
}

export function RuntimeQuotaPanel({
  data,
  loading,
  error,
  onRefresh,
}: {
  readonly data: RuntimeSubscriptionQuotasPayload | null
  readonly loading?: boolean
  readonly error?: string
  readonly onRefresh?: () => void
}) {
  const state = resolveRuntimeQuotaPanelState({ data, loading, error })
  const items = state === 'ready' ? data!.items : []
  const popover = useQuotaPopoverController(items)

  if (state === 'hidden') return null

  const nowMs = Date.now()
  const subtitle = state === 'loading'
    ? '正在检测订阅额度…'
    : state === 'error'
      ? '加载失败'
      : error && !loading
        ? '刷新失败，已保留可用结果'
        : formatRuntimeQuotaPanelSub(data!)

  return (
    <section
      className="fb-card fb-obs-panel"
      aria-label="订阅额度"
      aria-busy={loading || undefined}
    >
      <div className="fb-obs-panel-head">
        <div className="fb-obs-panel-title-wrap">
          <h2 className="fb-obs-panel-title">订阅额度</h2>
          <span className="fb-obs-panel-sub fb-mono">{subtitle}</span>
        </div>
        {onRefresh && (
          <Button
            size="sm"
            variant="ghost"
            icon={<IconRefreshOutlineRegular size={14} />}
            disabled={Boolean(loading)}
            onClick={onRefresh}
          >
            {loading ? '刷新中…' : '刷新'}
          </Button>
        )}
      </div>

      {state === 'loading' ? (
        <QuotaLoadingSkeleton />
      ) : state === 'error' ? (
        <div className="fb-obs-empty-inline">
          订阅额度加载失败：{error?.trim() || '请点击刷新重试'}
        </div>
      ) : (
        <>
          <div ref={popover.gridRef} className="fb-obs-quota-grid fb-num">
            {items.map((item) => {
              const isOpen = popover.activeItem?.key === item.key
              return (
                <QuotaCompactTile
                  key={item.key}
                  item={item}
                  nowMs={nowMs}
                  isOpen={isOpen}
                  isPinned={isOpen && popover.pinned}
                  popoverId={popover.popoverId}
                  buttonRef={(el) => {
                    if (el) popover.tileRefs.current.set(item.key, el)
                    else popover.tileRefs.current.delete(item.key)
                  }}
                  onPointerEnter={(event) => popover.onTilePointerEnter(item.key, event)}
                  onPointerLeave={(event) => popover.onTilePointerLeave(item.key, event)}
                  onClick={() => popover.onTileClick(item.key)}
                />
              )
            })}
          </div>

          {popover.activeItem && (
            <QuotaPopoverPortal
              item={popover.activeItem}
              anchorEl={popover.tileRefs.current.get(popover.activeItem.key) ?? null}
              pinned={popover.pinned}
              popoverId={popover.popoverId}
              popoverRef={popover.popoverRef}
              nowMs={nowMs}
              onPointerEnter={popover.onPopoverPointerEnter}
              onPointerLeave={popover.onPopoverPointerLeave}
              onDismiss={popover.dismissFromButton}
            />
          )}
        </>
      )}
    </section>
  )
}
