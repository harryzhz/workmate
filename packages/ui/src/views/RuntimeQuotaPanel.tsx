import { Button, IconRefreshOutlineRegular, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  RuntimeQuotaGroup,
  RuntimeQuotaWindow,
  RuntimeSubscriptionQuotaItem,
  RuntimeSubscriptionQuotasPayload,
} from '../types.js'
import {
  formatRuntimeQuotaAmountTitle,
  formatRuntimeQuotaCredits,
  formatRuntimeQuotaPanelSub,
  formatRuntimeQuotaPct,
  formatRuntimeQuotaResetCountdown,
  resolveRuntimeQuotaPanelState,
  resolveRuntimeQuotaTone,
  shouldRenderQuotaGroupHeader,
  sortRuntimeQuotaWindows,
} from './runtime-quota-model.js'

const SKELETON_RUNTIME_SLOTS = [0, 1] as const
const SKELETON_ROW_SLOTS = [0, 1] as const

function QuotaLoadingSkeleton() {
  return (
    <div className="fb-obs-quota-grid" data-multi="" aria-hidden="true">
      {SKELETON_RUNTIME_SLOTS.map((slot) => (
        <div key={slot} className="fb-obs-quota-runtime">
          <div className="fb-obs-quota-rt-head">
            <div className="fb-obs-quota-rt-title">
              <span className="fb-obs-quota-skeleton-bar fb-obs-quota-skeleton-title" />
              <span className="fb-obs-quota-skeleton-bar fb-obs-quota-skeleton-tag" />
            </div>
          </div>
          <div className="fb-obs-quota-rows">
            {SKELETON_ROW_SLOTS.map((row) => (
              <div key={row} className="fb-obs-quota-row">
                <div className="fb-obs-quota-row-top">
                  <span
                    className="fb-obs-quota-skeleton-bar fb-obs-quota-skeleton-label"
                    data-short={row === 1 ? '' : undefined}
                  />
                  <span
                    className="fb-obs-quota-skeleton-bar fb-obs-quota-skeleton-meta"
                    data-short={row === 1 ? '' : undefined}
                  />
                </div>
                <div className="fb-obs-quota-skeleton-track" />
              </div>
            ))}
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
        <span className="fb-obs-quota-win-label" title={amountTitle || undefined}>
          {window.label}
        </span>
        <span className="fb-obs-quota-win-meta fb-mono">
          {pct !== undefined && (
            <strong
              className="fb-obs-quota-pct"
              data-tone={tone}
              title={amountTitle || undefined}
            >
              剩余 {formatRuntimeQuotaPct(pct)}
            </strong>
          )}
          {countdown.text && (
            <span
              className="fb-obs-quota-reset"
              title={countdown.title || undefined}
            >
              {pct !== undefined ? `· ${countdown.text}` : countdown.text}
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

function QuotaRuntimeBlock({
  item,
  singleRuntime,
  nowMs,
}: {
  readonly item: RuntimeSubscriptionQuotaItem
  readonly singleRuntime: boolean
  readonly nowMs: number
}) {
  const creditsText = formatRuntimeQuotaCredits(item.credits)
  const multiGroupWide = singleRuntime && item.groups.length > 1

  return (
    <div className="fb-obs-quota-runtime">
      <div className="fb-obs-quota-rt-head">
        <div className="fb-obs-quota-rt-title">
          <strong className="fb-obs-quota-rt-name">{item.runtimeName}</strong>
          {item.profileName && (
            <span className="fb-obs-quota-profile" title={`启动配置：${item.profileName}`}>
              · {item.profileName}
            </span>
          )}
          {item.planName && <Tag tone="neutral">{item.planName}</Tag>}
        </div>
        {(creditsText || item.stale) && (
          <div className="fb-obs-quota-rt-side fb-mono">
            {creditsText && <span className="fb-obs-quota-credit">{creditsText}</span>}
            {item.stale && (
              <span
                className="fb-obs-quota-stale"
                title={item.error || '刷新暂不可用，当前展示上次成功快照'}
              >
                已缓存
              </span>
            )}
          </div>
        )}
      </div>

      {item.status === 'error' && item.groups.length === 0 ? (
        <div className="fb-obs-quota-error" title={item.error || undefined}>
          {item.error || '暂时无法获取订阅额度，请点击刷新重试'}
        </div>
      ) : (
        <div
          className="fb-obs-quota-groups"
          data-split={multiGroupWide ? '' : undefined}
        >
          {item.groups.map((group) => (
            <QuotaGroupBlock
              key={group.id}
              group={group}
              totalGroups={item.groups.length}
              nowMs={nowMs}
            />
          ))}
        </div>
      )}
    </div>
  )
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
  if (state === 'hidden') return null

  const nowMs = Date.now()
  const items = state === 'ready' ? data!.items : []
  const singleRuntime = items.length === 1
  const subtitle =
    state === 'ready'
      ? formatRuntimeQuotaPanelSub(data!)
      : state === 'loading'
        ? '正在检测订阅额度…'
        : '加载失败'

  return (
    <section
      className="fb-card fb-obs-panel"
      aria-label="订阅额度"
      aria-busy={state === 'loading' ? true : undefined}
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
        <div
          className="fb-obs-quota-grid fb-num"
          data-multi={!singleRuntime ? '' : undefined}
        >
          {items.map((item) => (
            <QuotaRuntimeBlock
              key={item.key}
              item={item}
              singleRuntime={singleRuntime}
              nowMs={nowMs}
            />
          ))}
        </div>
      )}
    </section>
  )
}
