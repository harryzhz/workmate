import { useEffect, useMemo, useState } from 'react'
import { Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import { bridgeApi } from '../api.js'
import { FilterTabs } from '../components/fields.js'
import { formatTime } from '../state.js'
import type {
  ObservabilityWindow,
  PeerCollabEventKind,
  PeerCollabEventMode,
  PeerCollabEventStatus,
  PeerCollabEventView,
  PeerCollabObservabilityPayload,
} from '../types.js'
import { SegmentedBar, type SegmentedBarItem } from './ObservabilityCharts.js'
import { formatCompactNumber, formatLatencyMs } from './observability-model.js'

export type PeerCollabFilterTab = 'all' | 'handoff' | 'ask' | 'guard'

const DEFAULT_VISIBLE_ROWS = 8

export const PEER_COLLAB_KIND_LABELS: Readonly<Record<PeerCollabEventKind, string>> = {
  handoff: '交棒',
  ask: '静默问询',
  backoff: '协同退让',
  cancel: '全员取消',
  blocked: '上限拦截',
}

export const PEER_COLLAB_MODE_LABELS: Readonly<Record<PeerCollabEventMode, string>> = {
  local: '同机直通',
  feishu: '飞书跨机',
}

export const PEER_COLLAB_STATUS_META: Readonly<
  Record<PeerCollabEventStatus, { readonly label: string; readonly tone: 'neutral' | 'success' | 'warning' | 'danger' }>
> = {
  ok: { label: '完成', tone: 'success' },
  silenced: { label: '已静默', tone: 'neutral' },
  timeout: { label: '超时', tone: 'warning' },
  cancelled: { label: '已取消', tone: 'warning' },
  error: { label: '异常', tone: 'danger' },
}

export function resolvePeerCollabStatusMeta(
  status: string,
): { readonly label: string; readonly tone: 'neutral' | 'success' | 'warning' | 'danger' } {
  return (
    PEER_COLLAB_STATUS_META[status as PeerCollabEventStatus] ?? {
      label: status || '未知',
      tone: 'neutral',
    }
  )
}

export function filterPeerCollabEvents(
  events: readonly PeerCollabEventView[],
  tab: PeerCollabFilterTab,
): PeerCollabEventView[] {
  if (tab === 'all') return [...events]
  if (tab === 'handoff') return events.filter((e) => e.kind === 'handoff')
  if (tab === 'ask') return events.filter((e) => e.kind === 'ask')
  return events.filter((e) => e.kind === 'backoff' || e.kind === 'cancel' || e.kind === 'blocked')
}

const HIGH_ASK_TIMEOUT_MIN_COUNT = 2
const HIGH_ASK_TIMEOUT_RATE_THRESHOLD = 0.3

export function computePeerAskTimeoutRate(
  totals: PeerCollabObservabilityPayload['totals'],
): number | null {
  const timeoutCount = totals.timeout ?? 0
  if (totals.ask <= 0 || timeoutCount <= 0) return null
  return Math.min(1, timeoutCount / totals.ask)
}

export function isHighPeerAskTimeoutRate(
  totals: PeerCollabObservabilityPayload['totals'],
): boolean {
  const rate = computePeerAskTimeoutRate(totals)
  return (
    rate !== null &&
    (totals.timeout ?? 0) >= HIGH_ASK_TIMEOUT_MIN_COUNT &&
    rate >= HIGH_ASK_TIMEOUT_RATE_THRESHOLD
  )
}

export function formatPeerCollabSubhead(payload: PeerCollabObservabilityPayload): string {
  const { totals, enabledGroupCount } = payload
  if (totals.total === 0) {
    return `${enabledGroupCount} GROUPS ENABLED · 0 EVENTS`
  }
  const localPct = Math.round((totals.local / totals.total) * 100)
  const parts = [`${formatCompactNumber(totals.total)} EVENTS`, `LOCAL ${localPct}%`]
  if (totals.avgAskDurationMs !== null) {
    parts.push(`ASK AVG ${formatLatencyMs(totals.avgAskDurationMs)}`)
  }
  if ((totals.timeout ?? 0) > 0) {
    const rate = computePeerAskTimeoutRate(totals)
    parts.push(
      rate !== null && totals.ask >= 2
        ? `${totals.timeout} TIMEOUT (${Math.round(rate * 100)}%)`
        : `${totals.timeout} TIMEOUT`,
    )
  }
  if (totals.error > 0) {
    parts.push(`${totals.error} ERR`)
  }
  return parts.join(' · ')
}

export function formatPeerCollabRouteLabel(ev: PeerCollabEventView): string {
  const from = ev.fromBotName?.trim() || ev.fromBotId
  const to = ev.toBotName?.trim() || ev.toBotId || ev.toOpenId
  if (!to || to === from) return from
  return `${from} → ${to}`
}

export function PeerCollabPanel({
  windowKey,
  botId,
  chatId,
  refreshKey,
}: {
  readonly windowKey: ObservabilityWindow
  readonly botId?: string
  readonly chatId?: string
  readonly refreshKey?: number
}) {
  const [data, setData] = useState<PeerCollabObservabilityPayload | null>(null)
  const [tab, setTab] = useState<PeerCollabFilterTab>('all')
  const [showAll, setShowAll] = useState(false)

  useEffect(() => {
    let active = true
    void bridgeApi
      .observabilityPeerCollab({
        window: windowKey,
        ...(botId ? { botId } : {}),
        ...(chatId ? { chatId } : {}),
        limit: 40,
      })
      .then((res) => {
        if (active) setData(res)
      })
      .catch(() => {
        // Keep last good snapshot on transient poll errors.
      })
    return () => {
      active = false
    }
  }, [windowKey, botId, chatId, refreshKey])

  const segments = useMemo<SegmentedBarItem[]>(() => {
    if (!data || data.totals.total === 0) return []
    const t = data.totals
    const pct = (n: number) => Math.round((n / t.total) * 1000) / 10
    const guardCount = t.cancel + t.blocked
    const items: SegmentedBarItem[] = [
      {
        id: 'handoff',
        label: '交棒接力',
        valueText: formatCompactNumber(t.handoff),
        sharePct: pct(t.handoff),
        kind: 'primary',
      },
      {
        id: 'ask',
        label: '同机问询',
        valueText: formatCompactNumber(t.ask),
        sharePct: pct(t.ask),
        kind: 'cache',
      },
      {
        id: 'backoff',
        label: '协同退让',
        valueText: formatCompactNumber(t.backoff),
        sharePct: pct(t.backoff),
        kind: 'muted',
      },
    ]
    if (guardCount > 0) {
      items.push({
        id: 'guard',
        label: '取消 / 上限拦截',
        valueText: formatCompactNumber(guardCount),
        sharePct: pct(guardCount),
        kind: 'error',
      })
    }
    return items
  }, [data])

  const filtered = useMemo(
    () => (data ? filterPeerCollabEvents(data.recent, tab) : []),
    [data, tab],
  )
  const visibleRows = showAll ? filtered : filtered.slice(0, DEFAULT_VISIBLE_ROWS)

  if (!data || (data.totals.total === 0 && data.enabledGroupCount === 0)) {
    return null
  }

  const guardCount = data.totals.backoff + data.totals.cancel + data.totals.blocked
  const askTimeoutRate = computePeerAskTimeoutRate(data.totals)
  const highAskTimeout = isHighPeerAskTimeoutRate(data.totals)

  return (
    <section className="fb-card fb-obs-panel" data-panel="peer-collab">
      <div className="fb-obs-panel-head">
        <div className="fb-obs-panel-title-wrap">
          <h2 className="fb-obs-panel-title">多智能体协作</h2>
          <span className="fb-obs-panel-sub fb-mono">{formatPeerCollabSubhead(data)}</span>
          {highAskTimeout && askTimeoutRate !== null && (
            <span
              title={`同机问询超时 ${data.totals.timeout ?? 0}/${data.totals.ask}（${Math.round(askTimeoutRate * 100)}%），多步复核或长耗时任务请改用异步交棒`}
            >
              <Tag tone="warning">问询超时偏高</Tag>
            </span>
          )}
        </div>
        {data.totals.total > 0 && (
          <FilterTabs
            label="多智能体协作事件筛选"
            value={tab}
            options={[
              { value: 'all' as const, label: '全部', count: data.totals.total },
              { value: 'handoff' as const, label: '交棒', count: data.totals.handoff },
              { value: 'ask' as const, label: '问询', count: data.totals.ask },
              ...(guardCount > 0
                ? [{ value: 'guard' as const, label: '退让与拦截', count: guardCount }]
                : []),
            ]}
            onChange={(next) => {
              setTab(next)
              setShowAll(false)
            }}
          />
        )}
      </div>

      {data.totals.total === 0 ? (
        <div className="fb-obs-empty-inline">
          已在 {data.enabledGroupCount} 个群开启多智能体协作，当前周期暂无交棒或协同记录
        </div>
      ) : (
        <>
          <div className="fb-obs-listener-segbar">
            <SegmentedBar items={segments} layout="row" />
          </div>
          <div className="fb-obs-divider" />

          {visibleRows.length === 0 ? (
            <div className="fb-obs-empty-inline">当前分类暂无协作记录</div>
          ) : (
            <>
              <div className="fb-obs-table-wrap">
                <table className="fb-obs-table fb-num">
                  <thead>
                    <tr>
                      <th>时间</th>
                      <th>类型 / 通道</th>
                      <th>协作路径</th>
                      <th>摘要</th>
                      <th className="fb-obs-tr">轮次 / 耗时</th>
                      <th className="fb-obs-tr">状态</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleRows.map((ev) => {
                      const statusMeta = resolvePeerCollabStatusMeta(ev.status)
                      const routeText = formatPeerCollabRouteLabel(ev)
                      const hopOrDur =
                        ev.durationMs !== undefined
                          ? formatLatencyMs(ev.durationMs)
                          : ev.hopCount !== undefined && ev.maxHops !== undefined
                            ? `${ev.hopCount}/${ev.maxHops}`
                            : '—'
                      return (
                        <tr key={ev.id}>
                          <td className="fb-mono fb-obs-muted">{formatTime(ev.createdAtMs)}</td>
                          <td>
                            <div className="fb-obs-cell-stack">
                              <span className="fb-obs-cell-main">
                                {PEER_COLLAB_KIND_LABELS[ev.kind]}
                              </span>
                              <span className="fb-obs-cell-sub">
                                {PEER_COLLAB_MODE_LABELS[ev.mode]}
                              </span>
                            </div>
                          </td>
                          <td>
                            <div className="fb-obs-cell-stack" data-wide="">
                              <span className="fb-obs-cell-main" title={routeText}>
                                {routeText}
                              </span>
                              {ev.chatName && (
                                <span className="fb-obs-cell-sub" title={ev.chatName}>
                                  {ev.chatName}
                                </span>
                              )}
                            </div>
                          </td>
                          <td>
                            <div className="fb-obs-cell-stack" data-wide="">
                              <span className="fb-obs-cell-main" title={ev.summary}>
                                {ev.summary || '—'}
                              </span>
                              {ev.artifacts && ev.artifacts.length > 0 && (
                                <span className="fb-obs-cell-sub fb-mono">
                                  {ev.artifacts.length} 个产物引用
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="fb-obs-tr fb-mono">{hopOrDur}</td>
                          <td className="fb-obs-tr">
                            <Tag tone={statusMeta.tone}>{statusMeta.label}</Tag>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>

              {filtered.length > DEFAULT_VISIBLE_ROWS && (
                <button
                  type="button"
                  className="fb-obs-rank-more"
                  onClick={() => setShowAll((v) => !v)}
                >
                  {showAll ? '收起协作明细' : `查看全部 ${filtered.length} 条协作记录`}
                </button>
              )}
            </>
          )}
        </>
      )}
    </section>
  )
}
