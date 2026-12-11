import { Fragment, useEffect, useMemo, useState } from 'react'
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
  PeerCollabRouteSummary,
} from '../types.js'
import {
  resolveCollabTaskKeyFromEvent,
} from './collab-task-timeline-model.js'
import { SegmentedBar, type SegmentedBarItem } from './ObservabilityCharts.js'
import { formatCompactNumber, formatLatencyMs } from './observability-model.js'

export type PeerCollabFilterTab = 'all' | 'handoff' | 'ask' | 'guard'
type PeerCollabViewMode = 'overview' | 'events'

const DEFAULT_VISIBLE_ROWS = 8
const RAW_ENTITY_ID_RE = /^(?:oc|ou|on|om|cli)_[a-zA-Z0-9_-]+$/

export const PEER_COLLAB_KIND_LABELS: Readonly<Record<PeerCollabEventKind, string>> = {
  handoff: '交棒',
  ask: '问询',
  backoff: '退让',
  cancel: '取消',
  blocked: '拦截',
}

export const PEER_COLLAB_MODE_LABELS: Readonly<Record<PeerCollabEventMode, string>> = {
  local: '同机',
  feishu: '跨机',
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
    return `已启用 ${enabledGroupCount} 群`
  }
  const localPct = Math.round((totals.local / totals.total) * 100)
  const parts = [`${formatCompactNumber(totals.total)} 次`, `同机 ${localPct}%`]
  if (totals.avgAskDurationMs !== null) {
    parts.push(`问询均耗 ${formatLatencyMs(totals.avgAskDurationMs)}`)
  }
  if (totals.error > 0) {
    parts.push(`异常 ${totals.error}`)
  }
  return parts.join(' · ')
}

function sanitizePeerLabel(raw: string | undefined): string {
  const clean = raw?.trim() ?? ''
  if (!clean) return ''
  if (RAW_ENTITY_ID_RE.test(clean)) return '外部伙伴'
  return clean
}

export function formatPeerCollabRouteLabel(ev: {
  readonly fromBotId: string
  readonly fromBotName?: string
  readonly fromOpenId?: string
  readonly toBotId?: string
  readonly toBotName?: string
  readonly toOpenId?: string
}): string {
  const from =
    sanitizePeerLabel(ev.fromBotName) ||
    sanitizePeerLabel(ev.fromBotId) ||
    (ev.fromOpenId ? '外部伙伴' : '伙伴')
  const to =
    sanitizePeerLabel(ev.toBotName) ||
    sanitizePeerLabel(ev.toBotId) ||
    (ev.toOpenId ? '外部伙伴' : '')
  if (!to || to === from) return from
  return `${from} → ${to}`
}

export function formatPeerCollabHopAndDuration(
  ev: Pick<PeerCollabEventView, 'hopCount' | 'maxHops' | 'durationMs'>,
): string {
  const hopText =
    ev.hopCount !== undefined &&
    ev.maxHops !== undefined &&
    Number.isFinite(ev.hopCount) &&
    Number.isFinite(ev.maxHops) &&
    ev.maxHops > 0
      ? `${ev.hopCount}/${ev.maxHops}`
      : ''
  const durText =
    ev.durationMs !== undefined && Number.isFinite(ev.durationMs) && ev.durationMs > 0
      ? formatLatencyMs(ev.durationMs)
      : ''
  if (hopText && durText) return `${hopText} · ${durText}`
  return hopText || durText || '—'
}

function aggregateRoutesFromRecent(events: readonly PeerCollabEventView[]): PeerCollabRouteSummary[] {
  const map = new Map<
    string,
    {
      fromBotId: string
      fromBotName?: string
      fromOpenId?: string
      toBotId?: string
      toBotName?: string
      toOpenId?: string
      total: number
      handoff: number
      ask: number
      timeout: number
      error: number
      durSum: number
      durCnt: number
    }
  >()
  for (const ev of events) {
    const externalFromOpenId = !ev.fromBotId && ev.fromOpenId ? ev.fromOpenId : ''
    const key = `${ev.fromBotId}:${externalFromOpenId}->${ev.toBotId ?? ''}:${ev.toOpenId ?? ''}`
    const cur = map.get(key) ?? {
      fromBotId: ev.fromBotId,
      ...(ev.fromBotName ? { fromBotName: ev.fromBotName } : {}),
      ...(externalFromOpenId ? { fromOpenId: externalFromOpenId } : {}),
      ...(ev.toBotId ? { toBotId: ev.toBotId } : {}),
      ...(ev.toBotName ? { toBotName: ev.toBotName } : {}),
      ...(ev.toOpenId ? { toOpenId: ev.toOpenId } : {}),
      total: 0,
      handoff: 0,
      ask: 0,
      timeout: 0,
      error: 0,
      durSum: 0,
      durCnt: 0,
    }
    cur.total += 1
    if (ev.kind === 'handoff') cur.handoff += 1
    if (ev.kind === 'ask') {
      cur.ask += 1
      if (ev.durationMs !== undefined) {
        cur.durSum += ev.durationMs
        cur.durCnt += 1
      }
    }
    if (ev.status === 'timeout') cur.timeout += 1
    if (ev.status === 'error') cur.error += 1
    map.set(key, cur)
  }
  return [...map.values()]
    .sort((a, b) => b.total - a.total)
    .slice(0, 6)
    .map((r) => ({
      fromBotId: r.fromBotId,
      ...(r.fromBotName ? { fromBotName: r.fromBotName } : {}),
      ...(r.fromOpenId ? { fromOpenId: r.fromOpenId } : {}),
      ...(r.toBotId ? { toBotId: r.toBotId } : {}),
      ...(r.toBotName ? { toBotName: r.toBotName } : {}),
      ...(r.toOpenId ? { toOpenId: r.toOpenId } : {}),
      total: r.total,
      handoff: r.handoff,
      ask: r.ask,
      timeout: r.timeout,
      error: r.error,
      avgAskDurationMs: r.durCnt > 0 ? Math.round(r.durSum / r.durCnt) : null,
    }))
}

export function PeerCollabPanel({
  windowKey,
  botId,
  chatId,
  refreshKey,
  onOpenCollabTask,
}: {
  readonly windowKey: ObservabilityWindow
  readonly botId?: string
  readonly chatId?: string
  readonly refreshKey?: number
  readonly onOpenCollabTask?: (taskKey: string) => void
}) {
  const [data, setData] = useState<PeerCollabObservabilityPayload | null>(null)
  const [viewMode, setViewMode] = useState<PeerCollabViewMode>('overview')
  const [tab, setTab] = useState<PeerCollabFilterTab>('all')
  const [showAll, setShowAll] = useState(false)
  const [expandedEventId, setExpandedEventId] = useState('')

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
        label: '交棒',
        valueText: formatCompactNumber(t.handoff),
        sharePct: pct(t.handoff),
        kind: 'primary',
      },
      {
        id: 'ask',
        label: '问询',
        valueText: formatCompactNumber(t.ask),
        sharePct: pct(t.ask),
        kind: 'cache',
      },
      {
        id: 'backoff',
        label: '退让',
        valueText: formatCompactNumber(t.backoff),
        sharePct: pct(t.backoff),
        kind: 'muted',
      },
    ]
    if (guardCount > 0) {
      items.push({
        id: 'guard',
        label: '拦截',
        valueText: formatCompactNumber(guardCount),
        sharePct: pct(guardCount),
        kind: 'error',
      })
    }
    return items
  }, [data])

  const routes = useMemo(() => {
    if (!data || data.totals.total === 0) return []
    if (data.routes && data.routes.length > 0) return data.routes.slice(0, 6)
    return aggregateRoutesFromRecent(data.recent)
  }, [data])

  const filtered = useMemo(
    () => (data ? filterPeerCollabEvents(data.recent, tab) : []),
    [data, tab],
  )
  const visibleRows = showAll ? filtered : filtered.slice(0, DEFAULT_VISIBLE_ROWS)

  if (!data || (data.totals.total === 0 && data.enabledGroupCount === 0)) {
    return null
  }

  const t = data.totals
  const guardCount = t.backoff + t.cancel + t.blocked
  const askTimeoutRate = computePeerAskTimeoutRate(t)
  const highAskTimeout = isHighPeerAskTimeoutRate(t)
  const localPct = t.total > 0 ? Math.round((t.local / t.total) * 100) : 0
  const maxRouteTotal = Math.max(1, ...routes.map((r) => r.total))

  return (
    <section className="fb-card fb-obs-panel" data-panel="peer-collab">
      <div className="fb-obs-panel-head">
        <div className="fb-obs-panel-title-wrap">
          <h2 className="fb-obs-panel-title">多智能体协作</h2>
          <span className="fb-obs-panel-sub fb-mono">{formatPeerCollabSubhead(data)}</span>
          {highAskTimeout && askTimeoutRate !== null && (
            <span
              title={`同机问询超时 ${t.timeout ?? 0}/${t.ask}（${Math.round(askTimeoutRate * 100)}%），长耗时协作建议改用异步交棒`}
            >
              <Tag tone="warning">问询超时 {Math.round(askTimeoutRate * 100)}%</Tag>
            </span>
          )}
        </div>
        {t.total > 0 && (
          <FilterTabs
            label="多智能体协作视角切换"
            value={viewMode}
            options={[
              { value: 'overview' as const, label: '概览' },
              { value: 'events' as const, label: '记录', count: t.total },
            ]}
            onChange={setViewMode}
          />
        )}
      </div>

      {t.total === 0 ? (
        <div className="fb-obs-empty-inline">当前周期暂无协作记录</div>
      ) : viewMode === 'overview' ? (
        <>
          <div className="fb-obs-listener-segbar">
            <SegmentedBar items={segments} layout="row" />
          </div>

          <div className="fb-obs-divider" />

          <div className="fb-obs-db-split">
            <div className="fb-obs-db-col">
              <div className="fb-obs-proactive-col-head">
                <span className="fb-obs-subhead">协作路径</span>
                <span className="fb-obs-db-scale fb-mono">TOP {routes.length}</span>
              </div>
              {routes.length === 0 ? (
                <div className="fb-obs-empty-inline">暂无路径数据</div>
              ) : (
                <div className="fb-obs-bars-list fb-num">
                  {routes.map((r) => {
                    const label = formatPeerCollabRouteLabel(r)
                    const widthPct = Math.max(4, (r.total / maxRouteTotal) * 100)
                    const breakdown = [
                      r.handoff > 0 ? `交棒 ${r.handoff}` : '',
                      r.ask > 0 ? `问询 ${r.ask}` : '',
                      r.timeout > 0 ? `超时 ${r.timeout}` : '',
                      r.error > 0 ? `异常 ${r.error}` : '',
                    ]
                      .filter(Boolean)
                      .join(' · ')
                    const hasIssue = r.timeout > 0 || r.error > 0
                    return (
                      <div
                        key={`${r.fromBotId}:${r.fromOpenId ?? ''}:${r.toBotId ?? ''}:${r.toOpenId ?? ''}`}
                        className="fb-obs-hrow"
                        title={
                          breakdown
                            ? `${label}（${breakdown}${r.avgAskDurationMs ? ` · 问询均耗 ${formatLatencyMs(r.avgAskDurationMs)}` : ''}）`
                            : label
                        }
                      >
                        <div className="fb-obs-hrow-top">
                          <span className="fb-obs-cell-main">{label}</span>
                          <span className="fb-mono fb-obs-muted">
                            {hasIssue && (
                              <span className="fb-obs-pill fb-mono" data-tone="warn">
                                {r.timeout > 0 ? `超时 ${r.timeout}` : `异常 ${r.error}`}
                              </span>
                            )}{' '}
                            <strong className="fb-obs-strong-val">
                              {formatCompactNumber(r.total)}
                            </strong>
                          </span>
                        </div>
                        <div className="fb-obs-mini-track">
                          <div
                            className="fb-obs-mini-fill"
                            data-kind={hasIssue ? 'warn' : undefined}
                            style={{ width: `${widthPct}%` }}
                          />
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>

            <div className="fb-obs-db-col" data-bordered="">
              <div className="fb-obs-proactive-col-head">
                <span className="fb-obs-subhead">通道与健康度</span>
                <span className="fb-obs-db-scale fb-mono">{data.enabledGroupCount} 协作群</span>
              </div>

              <div className="fb-obs-hrow fb-num">
                <div className="fb-obs-hrow-top">
                  <span>同机直通</span>
                  <span className="fb-mono fb-obs-muted">
                    {localPct}%{t.feishu > 0 ? ` · 跨机 ${100 - localPct}%` : ''}
                  </span>
                </div>
                <div className="fb-obs-mini-track">
                  <div className="fb-obs-mini-fill" style={{ width: `${Math.max(2, localPct)}%` }} />
                </div>
              </div>

              <div className="fb-obs-divider" />

              <div className="fb-obs-kv-row fb-num">
                <span className="fb-obs-muted">交棒接力</span>
                <span className="fb-mono">{formatCompactNumber(t.handoff)} 次</span>
              </div>
              <div className="fb-obs-kv-row fb-num">
                <span className="fb-obs-muted">同机问询</span>
                <span className="fb-mono">
                  {formatCompactNumber(t.ask)} 次
                  {t.avgAskDurationMs !== null ? ` · 均 ${formatLatencyMs(t.avgAskDurationMs)}` : ''}
                  {(t.timeout ?? 0) > 0 ? ` · 超时 ${t.timeout}` : ''}
                </span>
              </div>
              <div className="fb-obs-kv-row fb-num">
                <span className="fb-obs-muted">执行状态</span>
                <span className="fb-mono">
                  完成 {formatCompactNumber(t.ok)}
                  {t.silenced > 0 ? ` · 静默 ${t.silenced}` : ''}
                  {t.error > 0 ? ` · 异常 ${t.error}` : ''}
                </span>
              </div>
              {guardCount > 0 && (
                <div className="fb-obs-kv-row fb-num">
                  <span className="fb-obs-muted">防循环防护</span>
                  <span className="fb-mono">
                    {t.backoff > 0 ? `退让 ${t.backoff}` : ''}
                    {t.backoff > 0 && t.cancel + t.blocked > 0 ? ' · ' : ''}
                    {t.cancel + t.blocked > 0 ? `取消/拦截 ${t.cancel + t.blocked}` : ''}
                  </span>
                </div>
              )}
            </div>
          </div>
        </>
      ) : (
        <>
          <div className="fb-obs-peer-toolbar">
            <FilterTabs
              label="协作记录分类筛选"
              value={tab}
              options={[
                { value: 'all' as const, label: '全部', count: t.total },
                { value: 'handoff' as const, label: '交棒', count: t.handoff },
                { value: 'ask' as const, label: '问询', count: t.ask },
                ...(guardCount > 0
                  ? [{ value: 'guard' as const, label: '防护', count: guardCount }]
                  : []),
              ]}
              onChange={(next) => {
                setTab(next)
                setShowAll(false)
                setExpandedEventId('')
              }}
            />
          </div>

          {visibleRows.length === 0 ? (
            <div className="fb-obs-empty-inline">暂无对应协作记录</div>
          ) : (
            <>
              <div className="fb-obs-table-wrap">
                <table className="fb-obs-table fb-num">
                  <thead>
                    <tr>
                      <th>时间</th>
                      <th>动作</th>
                      <th>协作路径</th>
                      <th className="fb-obs-tr">轮次 / 耗时</th>
                      <th className="fb-obs-tr">状态</th>
                      {onOpenCollabTask && <th className="fb-obs-tr">任务</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {visibleRows.map((ev) => {
                      const statusMeta = resolvePeerCollabStatusMeta(ev.status)
                      const routeText = formatPeerCollabRouteLabel(ev)
                      const hopOrDur = formatPeerCollabHopAndDuration(ev)
                      const expanded = expandedEventId === ev.id
                      const taskKey = onOpenCollabTask ? resolveCollabTaskKeyFromEvent(ev) : undefined
                      const hasDetail = Boolean(
                        ev.summary || (ev.artifacts && ev.artifacts.length > 0) || taskKey,
                      )
                      return (
                        <Fragment key={ev.id}>
                          <tr
                            className={hasDetail ? 'fb-obs-listener-row' : undefined}
                            data-expanded={expanded ? '' : undefined}
                            title={ev.summary || routeText}
                            onClick={
                              hasDetail
                                ? () => setExpandedEventId((prev) => (prev === ev.id ? '' : ev.id))
                                : undefined
                            }
                          >
                            <td className="fb-mono fb-obs-muted">{formatTime(ev.createdAtMs)}</td>
                            <td>
                              <span className="fb-obs-cell-main">
                                {PEER_COLLAB_KIND_LABELS[ev.kind]}
                              </span>
                              <span className="fb-obs-muted"> · {PEER_COLLAB_MODE_LABELS[ev.mode]}</span>
                            </td>
                            <td>
                              <div className="fb-obs-cell-stack">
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
                            <td className="fb-obs-tr fb-mono" style={{ whiteSpace: 'nowrap' }}>
                              {hopOrDur}
                            </td>
                            <td className="fb-obs-tr">
                              <Tag tone={statusMeta.tone}>{statusMeta.label}</Tag>
                            </td>
                            {onOpenCollabTask && (
                              <td className="fb-obs-tr">
                                {taskKey ? (
                                  <button
                                    type="button"
                                    className="fb-ct-inline-link"
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      onOpenCollabTask(taskKey)
                                    }}
                                  >
                                    查看任务
                                  </button>
                                ) : (
                                  <span className="fb-obs-muted">—</span>
                                )}
                              </td>
                            )}
                          </tr>
                          {expanded && hasDetail && (
                            <tr className="fb-obs-listener-detail-row">
                              <td colSpan={onOpenCollabTask ? 6 : 5}>
                                <div className="fb-obs-peer-peek">
                                  <span>{ev.summary || '无摘要'}</span>
                                  {ev.artifacts && ev.artifacts.length > 0 && (
                                    <span className="fb-obs-muted fb-mono">
                                      {ev.artifacts.length} 个产物
                                    </span>
                                  )}
                                  {taskKey && onOpenCollabTask && (
                                    <button
                                      type="button"
                                      className="fb-ct-inline-link fb-ct-peer-task-btn"
                                      onClick={(e) => {
                                        e.stopPropagation()
                                        onOpenCollabTask(taskKey)
                                      }}
                                    >
                                      查看任务
                                    </button>
                                  )}
                                </div>
                              </td>
                            </tr>
                          )}
                        </Fragment>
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
                  {showAll ? '收起' : `展开全部 ${filtered.length} 条记录`}
                </button>
              )}
            </>
          )}
        </>
      )}
    </section>
  )
}
