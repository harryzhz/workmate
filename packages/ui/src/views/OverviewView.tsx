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
  PendingToolApprovalView,
  RuntimeOption,
} from '../types.js'
import { KpiCard, MiniRatioMeter, OverviewHourlyChart } from './ObservabilityCharts.js'
import { formatLatencyMs } from './observability-model.js'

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
  runtimes,
  models,
  onOpenObservability,
  onOpenSession,
  onRefreshOverview,
  onToast,
}: {
  cockpit: CockpitPayload | null
  runtimes: readonly RuntimeOption[]
  models: readonly ModelGroup[]
  onOpenObservability?: () => void
  onOpenSession?: (sessionId: string) => void
  onRefreshOverview?: () => Promise<void> | void
  onToast?: (text: string, ok?: boolean) => void
}) {
  const [dismissedAlertIds, setDismissedAlertIds] = useState<Record<string, boolean>>({})
  const [decidingApprovalId, setDecidingApprovalId] = useState<string>('')
  const [settledApprovalIds, setSettledApprovalIds] = useState<Record<string, boolean>>({})
  const [syncingCallbackBotId, setSyncingCallbackBotId] = useState<string>('')

  const inboundSpark = useMemo(
    () => (cockpit?.hourlySeries ?? []).map((h) => h.inbound),
    [cockpit],
  )
  const repliedSpark = useMemo(
    () => (cockpit?.hourlySeries ?? []).map((h) => h.replied),
    [cockpit],
  )
  const latencySpark = useMemo(
    () => (cockpit?.hourlySeries ?? []).map((h) => h.avgLatencyMs ?? 0),
    [cockpit],
  )

  if (!cockpit) return <div className="fb-card fb-empty">加载中…</div>
  const { summary, hourlySeries, botRows, topGroups, recentEvents } = cockpit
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
  const slotTotals = hourlySeries.map((h) => Math.max(h.inbound, h.replied) + h.errors)
  const silent24h = summary.silentSkipped24h ?? 0
  const peakCount = summary.peakHourlyCount ?? Math.max(0, ...slotTotals)
  const firstHour = hourlySeries[0]?.label ?? ''
  const lastHour = hourlySeries[hourlySeries.length - 1]?.label ?? ''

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

      <div className="fb-obs-kpi-grid">
        <KpiCard
          label="数字伙伴在线"
          value={`${summary.onlineBots}`}
          unit={`/ ${summary.totalBots}`}
          delta={{
            text: summary.serviceHealthy ? 'ONLINE' : 'DEGRADED',
            tone: summary.serviceHealthy ? 'good' : 'bad',
          }}
          visual={
            <MiniRatioMeter
              online={summary.onlineBots}
              total={summary.totalBots}
              healthy={summary.serviceHealthy}
            />
          }
          foot={summary.serviceHealthy ? '飞书长连接运行正常' : '存在未连接数字伙伴'}
        />
        <KpiCard
          label="24H 消息吞吐"
          value={`${summary.inbound24h}`}
          unit={`→ ${summary.replied24h}`}
          delta={{
            text: `${summary.successRate24h}%`,
            tone:
              summary.successRate24h >= 98
                ? 'good'
                : summary.successRate24h >= 95
                  ? 'neutral'
                  : 'bad',
          }}
          spark={inboundSpark}
          sparkTone="primary"
          foot={
            silent24h > 0
              ? `静默 ${silent24h} · 异常 ${summary.errors24h}`
              : `回复 ${summary.replied24h} · 异常 ${summary.errors24h}`
          }
        />
        <KpiCard
          label="活跃会话"
          value={`${summary.activeBindings}`}
          tag={`监听 ${summary.activeListeners} 群`}
          spark={repliedSpark}
          sparkTone="success"
          foot={
            topGroups.length > 0
              ? `活跃渠道 ${topGroups.length} · 峰值 ${peakCount}/h`
              : `主动监听 ${summary.activeListeners} 个群`
          }
        />
        <KpiCard
          label="24H 对话响应"
          value={formatLatencyMs(summary.avgLatencyMs)}
          tag={summary.p95LatencyMs > 0 ? `P95 ${formatLatencyMs(summary.p95LatencyMs)}` : '24H'}
          spark={latencySpark}
          sparkTone="warn"
          foot={(() => {
            const interactiveSamples = summary.interactiveLatencySamples24h ?? 0
            const queuedReplies = summary.queuedReplies24h ?? 0
            const avgQueueWait = summary.avgQueueWaitMs24h ?? 0
            const avgExec = summary.avgExecMs24h ?? 0
            const proactiveSamples = summary.proactiveSamples24h ?? 0
            const proactiveAvg = summary.proactiveAvgLatencyMs24h ?? 0
            if (summary.avgLatencyMs <= 0 && summary.p95LatencyMs <= 0) {
              return proactiveSamples > 0
                ? `仅后台任务 ${proactiveSamples} 次（均耗 ${formatLatencyMs(proactiveAvg)}）`
                : '近 24 小时暂无对话样本'
            }
            if (queuedReplies > 0 && avgQueueWait >= 500) {
              return `含排队均 ${formatLatencyMs(avgQueueWait)} · 执行均 ${formatLatencyMs(avgExec)}`
            }
            if (proactiveSamples > 0) {
              return `实时对话${interactiveSamples > 0 ? ` ${interactiveSamples} 次` : ''} · 后台均 ${formatLatencyMs(proactiveAvg)}`
            }
            return `实时对话${interactiveSamples > 0 ? ` ${interactiveSamples} 次` : ''} · 成功率 ${summary.successRate24h}%`
          })()}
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
          hourlySeries={hourlySeries}
          inboundTotal={summary.inbound24h}
          repliedTotal={summary.replied24h}
          silentTotal={silent24h}
          errorTotal={summary.errors24h}
          peakCount={peakCount}
        />
      </section>

      <div className="fb-obs-grid-2">
        <section className="fb-card fb-obs-panel">
          <div className="fb-obs-panel-head">
            <div className="fb-obs-panel-title-wrap">
              <h2 className="fb-obs-panel-title">数字伙伴</h2>
              <span className="fb-obs-panel-sub fb-mono">
                {summary.onlineBots}/{summary.totalBots} ONLINE
              </span>
            </div>
          </div>
          <div className="fb-obs-list">
            {botRows.length === 0 && <div className="fb-obs-empty-inline">暂无数字伙伴</div>}
            {botRows.map((b) => (
              <div key={b.botId} className="fb-obs-list-item">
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
        </section>

        <section className="fb-card fb-obs-panel">
          <div className="fb-obs-panel-head">
            <div className="fb-obs-panel-title-wrap">
              <h2 className="fb-obs-panel-title">活跃群聊</h2>
              <span className="fb-obs-panel-sub fb-mono">
                TOP {Math.min(5, topGroups.length)}
              </span>
            </div>
          </div>
          <div className="fb-obs-list">
            {topGroups.length === 0 && <div className="fb-obs-empty-inline">暂无群聊消息</div>}
            {topGroups.slice(0, 5).map((g) => (
              <div key={g.key} className="fb-obs-list-item">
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
        </section>
      </div>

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
