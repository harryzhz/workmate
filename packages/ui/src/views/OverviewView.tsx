import { useMemo, useState } from 'react'
import { Button, IconChevronRightOutlineRegular, StateDot, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import { bridgeApi } from '../api.js'
import { Avatar } from '../components/fields.js'
import { PendingQuestionsBanner } from '../components/PendingQuestionsBanner.js'
import { resolveModelDisplayName, resolveRuntimeDisplayName } from '../components/options.js'
import { formatTime } from '../state.js'
import type {
  ApprovalDecision,
  AuditEventKind,
  CockpitPayload,
  DiagnosticAlert,
  ModelGroup,
  ObservabilityActivityMatrixPayload,
  ObservabilityPayload,
  PendingToolApprovalView,
  RuntimeOption,
} from '../types.js'
import { ActivityMatrixPanel } from './ActivityMatrixPanel.js'
import { KpiCard, OverviewHourlyChart } from './ObservabilityCharts.js'
import {
  formatCompactNumber,
  formatDeltaBadge,
  formatLatencyMs,
  formatTokens,
} from './observability-model.js'

const EVENT_TONE: Record<AuditEventKind, { label: string; tone: 'neutral' | 'success' | 'info' | 'warning' | 'danger' | 'quiet' }> = {
  inbound: { label: '收到', tone: 'info' },
  triage: { label: '分流', tone: 'info' },
  reply: { label: '回复', tone: 'success' },
  silent_skip: { label: '静默', tone: 'neutral' },
  command: { label: '命令', tone: 'neutral' },
  ignored: { label: '过滤', tone: 'quiet' },
  error: { label: '异常', tone: 'danger' },
  lifecycle: { label: '连接', tone: 'neutral' },
}

export function eventTag(kind: AuditEventKind) {
  const meta = EVENT_TONE[kind]
  return <Tag tone={meta.tone}>{meta.label}</Tag>
}

export function OverviewView({
  cockpit,
  overview24h,
  activityMatrix,
  activityMonth,
  activityLoading,
  runtimes,
  models,
  onSelectActivityMonth,
  onOpenObservability,
  onOpenSession,
  onRefreshOverview,
  onToast,
}: {
  cockpit: CockpitPayload | null
  overview24h: ObservabilityPayload | null
  activityMatrix: ObservabilityActivityMatrixPayload | null
  activityMonth: string | null
  activityLoading?: boolean
  runtimes: readonly RuntimeOption[]
  models: readonly ModelGroup[]
  onSelectActivityMonth: (month: string | null) => void
  onOpenObservability?: () => void
  onOpenSession?: (sessionId: string) => void
  onRefreshOverview?: () => Promise<void> | void
  onToast?: (text: string, ok?: boolean) => void
}) {
  const [dismissedAlertIds, setDismissedAlertIds] = useState<Record<string, boolean>>({})
  const [decidingApprovalId, setDecidingApprovalId] = useState<string>('')
  const [settledApprovalIds, setSettledApprovalIds] = useState<Record<string, boolean>>({})
  const [syncingCallbackBotId, setSyncingCallbackBotId] = useState<string>('')

  const alignedHourlySeries = useMemo<CockpitPayload['hourlySeries']>(() => {
    if (overview24h && overview24h.series.length > 0) {
      return overview24h.series.map((p) => ({
        hourKey: String(p.bucketStartMs),
        label: p.label,
        inbound: p.inbound,
        replied: p.replied,
        silentSkipped: p.silentSkipped,
        errors: p.errors,
        avgLatencyMs: p.avgLatencyMs,
      }))
    }
    return cockpit?.hourlySeries ?? []
  }, [overview24h, cockpit?.hourlySeries])

  const tokenSpark = useMemo(
    () => (overview24h?.series ?? []).map((p) => p.totalTokens),
    [overview24h],
  )
  const inboundSpark = useMemo(
    () => alignedHourlySeries.map((h) => h.inbound),
    [alignedHourlySeries],
  )
  const sessionSpark = useMemo(
    () =>
      overview24h
        ? overview24h.series.map((p) => p.sessions)
        : (cockpit?.hourlySeries ?? []).map((h) => h.replied),
    [overview24h, cockpit?.hourlySeries],
  )

  if (!cockpit) return <div className="fb-card fb-empty">加载中…</div>
  const { summary, botRows, topGroups, recentEvents } = cockpit
  const pendingApprovals = (cockpit.pendingApprovals ?? []).filter(
    (item) => !settledApprovalIds[item.id],
  )
  const visibleAlerts = (cockpit.alerts ?? []).filter(
    (a) => a.severity !== 'info' && !dismissedAlertIds[a.id],
  )

  const handleAckAlert = async (alert: DiagnosticAlert) => {
    setDismissedAlertIds((prev) => ({ ...prev, [alert.id]: true }))
    if (alert.code === 'split_brain' && alert.botId) {
      await bridgeApi.clearSplitBrainAlert(alert.botId).catch(() => {})
    }
  }
  const handleSyncCardCallback = async (botId: string) => {
    if (syncingCallbackBotId) return
    setSyncingCallbackBotId(botId)
    try {
      const res = await bridgeApi.syncBotEvents(botId, { callbacksOnly: true })
      if (res.result.synced && res.result.callbackReady !== false) {
        onToast?.(
          res.result.skipped
            ? '卡片回调配置已齐全'
            : `已自动配置卡片回调${res.result.version ? `并发布 v${res.result.version}` : ''}`,
          true,
        )
      } else {
        onToast?.(res.result.callbackError || res.result.message || '自动配置未完成，请前往开放平台手动配置', false)
      }
      await onRefreshOverview?.()
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : String(err), false)
    } finally {
      setSyncingCallbackBotId('')
    }
  }
  const handleDecideApproval = async (item: PendingToolApprovalView, decision: ApprovalDecision) => {
    if (decidingApprovalId) return
    setDecidingApprovalId(item.id)
    try {
      await bridgeApi.decideApproval(item.id, decision)
      setSettledApprovalIds((prev) => ({ ...prev, [item.id]: true }))
      const label =
        decision === 'allow_session'
          ? `已批准本会话放行 ${item.toolName}`
          : decision === 'allow_once'
            ? `已允许本次执行 ${item.toolName}`
            : `已拒绝执行 ${item.toolName}`
      onToast?.(label, true)
      await onRefreshOverview?.()
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : String(err), false)
    } finally {
      setDecidingApprovalId('')
    }
  }

  const obsTokens = overview24h?.product.tokens
  const obsTraffic = overview24h?.product.traffic
  const obsSessions = overview24h?.product.sessions
  const obsTriage = overview24h?.product.triage
  const obsSla = overview24h?.technical.sla

  const inbound24h = obsTraffic ? obsTraffic.inbound : summary.inbound24h
  const replied24h = obsTraffic ? obsTraffic.replied : summary.replied24h
  const silent24h = obsTraffic ? obsTraffic.silentSkipped : (summary.silentSkipped24h ?? 0)
  const ignored24h = obsTraffic?.ignored ?? 0
  const errors24h = obsTraffic ? obsTraffic.errors : summary.errors24h
  const successRate24h = obsSla ? obsSla.successRate : summary.successRate24h
  const liveBindings = obsSessions ? obsSessions.liveBindings : summary.activeBindings

  const slotTotals = alignedHourlySeries.map((h) => Math.max(h.inbound, h.replied) + h.errors)
  const peakCount = Math.max(0, ...slotTotals)
  const firstHour = alignedHourlySeries[0]?.label ?? ''
  const lastHour = alignedHourlySeries[alignedHourlySeries.length - 1]?.label ?? ''

  const trafficFoot =
    obsTriage && obsTriage.total > 0 && obsTriage.deflectRate > 0
      ? `静默 ${silent24h} · 分流减负 ${obsTriage.deflectRate}% · 异常 ${errors24h}`
      : ignored24h > 0
        ? `静默 ${silent24h} · 过滤 ${ignored24h} · 异常 ${errors24h}`
        : `静默 ${silent24h} · 异常 ${errors24h}`

  const sessionsFoot = obsSessions
    ? [
        `新建 ${obsSessions.createdInWindow}`,
        `归档 ${obsSessions.archivedInWindow}`,
        (obsTraffic?.toolCalls ?? 0) > 0
          ? `工具 ${formatCompactNumber(obsTraffic!.toolCalls)}`
          : '',
      ]
        .filter(Boolean)
        .join(' · ')
    : `活跃群聊 ${topGroups.length} · 主动监听 ${summary.activeListeners} 群`

  return (
    <div className="fb-obs-stack">
      {pendingApprovals.length > 0 && (
        <div className="fb-card fb-alert-card">
          {pendingApprovals.map((item) => {
            const busy = decidingApprovalId === item.id
            const chatLabel = item.chatName || (item.chatType === 'p2p' ? '私聊' : '群聊')
            const metaText = [item.botName, chatLabel, item.requesterName]
              .filter(Boolean)
              .join(' · ')
            return (
              <div key={item.id} className="fb-alert-row">
                <div className="fb-alert-main">
                  <div className="fb-alert-head">
                    <Tag tone="warning">待审批</Tag>
                    <span className="fb-mono">{item.toolName}</span>
                    {metaText && <span className="fb-approval-meta">{metaText}</span>}
                  </div>
                  <div className="fb-alert-detail">{item.reason}</div>
                  <div className="fb-approval-hint-row">
                    <span className="fb-alert-hint">
                      {item.cardDeliveryError
                        ? `飞书卡片投递异常（${item.cardDeliveryError}），可直接在此审批`
                        : `截止 ${formatTime(item.expiresAtMs)} 未确认将自动拒绝`}
                    </span>
                    {onOpenSession && (
                      <button
                        type="button"
                        className="fb-inline-jump"
                        onClick={() => onOpenSession(item.sessionId)}
                      >
                        <span>查看会话</span>
                        <IconChevronRightOutlineRegular size={12} />
                      </button>
                    )}
                  </div>
                </div>
                <div className="fb-approval-actions">
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={Boolean(decidingApprovalId)}
                    onClick={() => {
                      void handleDecideApproval(item, 'allow_once')
                    }}
                  >
                    {busy ? '处理中…' : '允许本次'}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={Boolean(decidingApprovalId)}
                    onClick={() => {
                      void handleDecideApproval(item, 'allow_session')
                    }}
                  >
                    本会话允许
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="fb-approval-reject"
                    disabled={Boolean(decidingApprovalId)}
                    onClick={() => {
                      void handleDecideApproval(item, 'reject')
                    }}
                  >
                    拒绝
                  </Button>
                </div>
              </div>
            )
          })}
        </div>
      )}

      <PendingQuestionsBanner
        questions={cockpit.pendingQuestions ?? []}
        onOpenSession={onOpenSession}
        onRefreshOverview={onRefreshOverview}
        onToast={onToast}
      />

      {visibleAlerts.length > 0 && (
        <div className="fb-card fb-alert-card">
          {visibleAlerts.map((alert) => (
            <div key={alert.id} className="fb-alert-row">
              <div className="fb-alert-main">
                <div className="fb-alert-head">
                  <Tag tone={alert.severity === 'error' ? 'danger' : 'warning'}>
                    {alert.severity === 'error' ? '异常' : '告警'}
                  </Tag>
                  <span>{alert.title}</span>
                </div>
                <div className="fb-alert-detail">{alert.detail}</div>
                <div className="fb-approval-hint-row">
                  <span className="fb-alert-hint">{alert.suggestion}</span>
                  {alert.actionUrl && (
                    <a
                      href={alert.actionUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="fb-inline-jump"
                    >
                      <span>前往开放平台</span>
                      <IconChevronRightOutlineRegular size={12} />
                    </a>
                  )}
                </div>
              </div>
              {alert.code === 'split_brain' && alert.botId && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    void handleAckAlert(alert)
                  }}
                >
                  已处理
                </Button>
              )}
              {alert.code === 'card_callback_missing' && alert.botId && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={Boolean(syncingCallbackBotId)}
                  onClick={() => {
                    void handleSyncCardCallback(alert.botId!)
                  }}
                >
                  {syncingCallbackBotId === alert.botId ? '配置中…' : '一键配置'}
                </Button>
              )}
            </div>
          ))}
        </div>
      )}

      <ActivityMatrixPanel
        data={activityMatrix}
        selectedMonth={activityMonth}
        {...(activityLoading ? { loading: true } : {})}
        onSelectMonth={onSelectActivityMonth}
      />

      <div className="fb-obs-kpi-grid" data-cols="3">
        <KpiCard
          label="TOKEN 消耗 · 24H"
          value={obsTokens ? formatTokens(obsTokens.total) : '—'}
          {...(obsTokens ? { delta: formatDeltaBadge(obsTokens.deltaPct) } : { tag: '24H' })}
          spark={tokenSpark}
          sparkTone="primary"
          foot={
            obsTokens
              ? `缓存命中 ${obsTokens.cacheHitRate}% · 单轮 ${formatTokens(obsTokens.avgPerReply)}`
              : '正在同步近 24 小时用量…'
          }
        />
        <KpiCard
          label="消息与回复 · 24H"
          value={formatCompactNumber(inbound24h)}
          unit={`→ ${formatCompactNumber(replied24h)}`}
          delta={{
            text: `${successRate24h}%`,
            tone:
              successRate24h >= 98
                ? 'good'
                : successRate24h >= 95
                  ? 'neutral'
                  : 'bad',
          }}
          spark={inboundSpark}
          sparkTone="success"
          foot={trafficFoot}
        />
        <KpiCard
          label="活跃会话 · 24H"
          value={
            obsSessions
              ? formatCompactNumber(obsSessions.activeInWindow)
              : formatCompactNumber(summary.activeBindings)
          }
          tag={`在线 ${liveBindings}`}
          spark={sessionSpark}
          sparkTone="primary"
          foot={sessionsFoot}
        />
      </div>

      <section className="fb-card fb-obs-panel">
        <div className="fb-obs-panel-head">
          <div className="fb-obs-panel-title-wrap">
            <h2 className="fb-obs-panel-title">近 24 小时消息与通知趋势</h2>
            <span className="fb-obs-panel-sub fb-mono">
              {firstHour && lastHour ? `${firstHour}–${lastHour}` : '24H HOURLY'}
              {peakCount > 0 ? ` · PEAK ${peakCount}/H` : ''}
            </span>
          </div>
          {onOpenObservability && (
            <button
              type="button"
              className="fb-inline-jump"
              onClick={onOpenObservability}
            >
              <span>查看洞察</span>
              <IconChevronRightOutlineRegular size={13} />
            </button>
          )}
        </div>
        <OverviewHourlyChart
          hourlySeries={alignedHourlySeries}
          inboundTotal={inbound24h}
          repliedTotal={replied24h}
          silentTotal={silent24h}
          errorTotal={errors24h}
          peakCount={peakCount}
        />
      </section>

      <section className="fb-card fb-obs-panel">
        <div className="fb-obs-panel-head">
          <div className="fb-obs-panel-title-wrap">
            <h2 className="fb-obs-panel-title">数字伙伴</h2>
            <span className="fb-obs-panel-sub fb-mono">
              {summary.onlineBots}/{summary.totalBots} 在线
            </span>
          </div>
        </div>
        {botRows.length === 0 ? (
          <div className="fb-obs-empty-inline">暂无数字伙伴</div>
        ) : (
          <div
            className="fb-obs-entity-grid"
            data-single={botRows.length === 1 ? '' : undefined}
          >
            {botRows.map((b) => (
              <div key={b.botId} className="fb-obs-entity-item">
                <Avatar src={b.avatarUrl} name={b.name} kind="bot" size="sm" />
                <div className="fb-item-main">
                  <div className="fb-item-title">
                    <span>{b.name}</span>
                    <StateDot state={b.connected ? 'done' : b.enabled ? 'error' : 'idle'} />
                  </div>
                  <div className="fb-item-meta">
                    {resolveRuntimeDisplayName(b.agentPreset, runtimes, b.runtimeProfileId)}
                    {(() => {
                      const label = resolveModelDisplayName(
                        b.agentPreset,
                        b.model,
                        runtimes,
                        models,
                        b.runtimeProfileId,
                      )
                      return label ? ` · ${label}` : ''
                    })()}{' '}
                    · 工作区 {b.workspaceName} · 收到 {b.inboundTotal} · 均耗 {formatLatencyMs(b.avgLatencyMs)}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="fb-card fb-obs-panel">
        <div className="fb-obs-panel-head">
          <div className="fb-obs-panel-title-wrap">
            <h2 className="fb-obs-panel-title">活跃群聊</h2>
            <span className="fb-obs-panel-sub fb-mono">
              共 {topGroups.length} 个
            </span>
          </div>
        </div>
        {topGroups.length === 0 ? (
          <div className="fb-obs-empty-inline">暂无群聊消息</div>
        ) : (
          <div
            className="fb-obs-entity-grid"
            data-single={topGroups.length === 1 ? '' : undefined}
          >
            {topGroups.map((g) => (
              <div key={g.key} className="fb-obs-entity-item">
                <div className="fb-item-main">
                  <div className="fb-item-title">
                    <span title={g.chatName}>{g.chatName}</span>
                  </div>
                  <div className="fb-item-meta">
                    {g.botName} · 工作区 {g.workspaceName} · 收到 {g.inboundTotal} · 回复 {g.repliedTotal}
                  </div>
                </div>
                {g.activeSessions > 0 && <Tag tone="info">{g.activeSessions} 活跃</Tag>}
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="fb-card fb-obs-panel">
        <div className="fb-obs-panel-head">
          <div className="fb-obs-panel-title-wrap">
            <h2 className="fb-obs-panel-title">最近动态</h2>
            <span className="fb-obs-panel-sub fb-mono">
              LATEST {Math.min(8, recentEvents.length)}
            </span>
          </div>
        </div>
        <div className="fb-obs-list">
          {recentEvents.length === 0 && <div className="fb-obs-empty-inline">暂无动态</div>}
          {recentEvents.slice(0, 8).map((e) => (
            <div key={e.id} className="fb-obs-list-item">
              {eventTag(e.kind)}
              <div className="fb-item-main">
                <div
                  className="fb-item-meta"
                  title={e.summary}
                  style={{ color: 'var(--dsw-alias-label-primary)', fontSize: 13 }}
                >
                  {e.chatName ? `${e.chatName} · ` : ''}
                  {e.summary}
                </div>
              </div>
              <span className="fb-item-time fb-mono">{formatTime(e.timestampMs)}</span>
            </div>
          ))}
        </div>
      </section>
    </div>
  )
}
