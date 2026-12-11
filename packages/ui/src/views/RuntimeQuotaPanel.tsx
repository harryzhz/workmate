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
  resolveRuntimeQuotaTone,
  shouldRenderQuotaGroupHeader,
  sortRuntimeQuotaWindows,
} from './runtime-quota-model.js'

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
  onRefresh,
}: {
  readonly data: RuntimeSubscriptionQuotasPayload | null
  readonly loading?: boolean
  readonly onRefresh?: () => void
}) {
  if (!data || data.items.length === 0) return null

  const nowMs = Date.now()
  const singleRuntime = data.items.length === 1

  return (
    <section className="fb-card fb-obs-panel" aria-label="订阅额度">
      <div className="fb-obs-panel-head">
        <div className="fb-obs-panel-title-wrap">
          <h2 className="fb-obs-panel-title">订阅额度</h2>
          <span className="fb-obs-panel-sub fb-mono">
            {formatRuntimeQuotaPanelSub(data)}
          </span>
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

      <div
        className="fb-obs-quota-grid fb-num"
        data-multi={!singleRuntime ? '' : undefined}
      >
        {data.items.map((item) => (
          <QuotaRuntimeBlock
            key={item.key}
            item={item}
            singleRuntime={singleRuntime}
            nowMs={nowMs}
          />
        ))}
      </div>
    </section>
  )
}
