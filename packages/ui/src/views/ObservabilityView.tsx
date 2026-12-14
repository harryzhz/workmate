import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Button,
  IconRefreshOutlineRegular,
  StateDot,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { bridgeApi } from '../api.js'
import { CollabTaskDrawer } from '../components/CollabTaskDrawer.js'
import {
  Avatar,
  CountSegmentedSwitch,
  FilterTabs,
  resolveEffectiveBotId,
  SelectMenu,
} from '../components/fields.js'
import { resolveModelDisplayName } from '../components/options.js'
import { formatTime } from '../state.js'
import { startVisibilityAwarePolling } from '../visibility-poll.js'
import type {
  BotRecord,
  CockpitPayload,
  ModelGroup,
  ObservabilityActivityMatrixPayload,
  ObservabilityPayload,
  ObservabilityWindow,
  RuntimeOption,
  RuntimeSubscriptionQuotasPayload,
} from '../types.js'
import {
  KpiCard,
  LatencyHistogram,
  MiniStorageMeter,
  ProductTimeSeriesChart,
  SegmentedBar,
  TechnicalTimeSeriesChart,
  type ProductChartMode,
  type SegmentedBarItem,
  type TechChartMode,
} from './ObservabilityCharts.js'
import {
  formatAgentModelsSummary,
  formatBytes,
  formatCompactNumber,
  formatDeltaBadge,
  formatLatencyMs,
  formatSenderRankMeta,
  formatSubMs,
  formatTokens,
  formatUptime,
  OBSERVABILITY_WINDOWS,
  P2P_CHAT_FILTER,
  resolveErrorCodeLabel,
  resolveObservabilityAgentLabel,
  resolveObservabilityModelLabel,
  resolveTableLabel,
  resolveTriggerLabel,
} from './observability-model.js'
import { OverviewView } from './OverviewView.js'
import { ListenerRulesPanel } from './ListenerRulesPanel.js'
import { PeerCollabPanel } from './PeerCollabPanel.js'
import { ProactiveMemoryPanel } from './ProactiveMemoryPanel.js'
import {
  resolveRuntimeQuotaFetchPlan,
  type RuntimeQuotaFetchMode,
} from './runtime-quota-model.js'

export type CockpitPane = 'overview' | 'insights' | 'monitor'
type ConsumptionTab = 'models' | 'agents'
type RankingTab = 'bots' | 'chats' | 'senders'

const POLL_IDLE_MS = 15_000
const POLL_BACKFILL_MS = 3_000
const MAX_SWR_CACHE_ENTRIES = 24
const OBSERVABILITY_SWR_CACHE = new Map<string, ObservabilityPayload>()
const ACTIVITY_MATRIX_SWR_CACHE = new Map<string, ObservabilityActivityMatrixPayload>()
const OVERVIEW_24H_SWR_KEY = '24h|||'
let runtimeQuotasSwrCache: RuntimeSubscriptionQuotasPayload | null = null

function setBoundedCache<T>(cache: Map<string, T>, key: string, value: T): void {
  if (cache.has(key)) cache.delete(key)
  cache.set(key, value)
  if (cache.size > MAX_SWR_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
}

function InsightsPane({
  payload,
  runtimes,
  models,
  showBotName,
  windowKey,
  botId,
  chatId,
  onOpenSession,
  onOpenCollabTask,
}: {
  readonly payload: ObservabilityPayload
  readonly runtimes: readonly RuntimeOption[]
  readonly models: readonly ModelGroup[]
  readonly showBotName: boolean
  readonly windowKey: ObservabilityWindow
  readonly botId?: string
  readonly chatId?: string
  readonly onOpenSession?: ((sessionId: string) => void) | undefined
  readonly onOpenCollabTask?: ((taskKey: string) => void) | undefined
}) {
  const [chartMode, setChartMode] = useState<ProductChartMode>('tokens')
  const [consumptionTab, setConsumptionTab] = useState<ConsumptionTab>('models')
  const [rankTab, setRankTab] = useState<RankingTab>('chats')
  const [expandedRankKey, setExpandedRankKey] = useState<string>('')
  const [showAllSenders, setShowAllSenders] = useState(false)
  const { product, series } = payload
  const { tokens, sessions, traffic, triage, proactive } = product
  const agentBreakdowns = product.agents ?? []
  const senderRanking = product.senderRanking ?? []

  const tokenAnatomy = useMemo<SegmentedBarItem[]>(() => {
    const denom = Math.max(1, tokens.cacheRead + tokens.input + tokens.cacheWrite + tokens.output)
    const pct = (n: number) => Math.round((n / denom) * 1000) / 10
    return [
      {
        id: 'cache_read',
        label: '缓存命中读取',
        valueText: formatTokens(tokens.cacheRead),
        sharePct: pct(tokens.cacheRead),
        kind: 'cache',
      },
      {
        id: 'input',
        label: '非缓存输入',
        valueText: formatTokens(tokens.input),
        sharePct: pct(tokens.input),
        kind: 'primary',
      },
      {
        id: 'cache_write',
        label: '缓存写入',
        valueText: formatTokens(tokens.cacheWrite),
        sharePct: pct(tokens.cacheWrite),
        kind: 'muted',
      },
      {
        id: 'output',
        label: tokens.reasoning > 0 ? `输出（含思考 ${formatTokens(tokens.reasoning)}）` : '模型输出',
        valueText: formatTokens(tokens.output),
        sharePct: pct(tokens.output),
        kind: 'output',
      },
    ]
  }, [tokens])

  const maxTriggerTokens = Math.max(0, ...product.triggers.map((t) => t.totalTokens))
  const maxTriggerCount = Math.max(1, ...product.triggers.map((t) => t.count))
  const visibleChatRanking = product.chatRanking.slice(0, 7)
  const visibleSenderRanking = showAllSenders ? senderRanking : senderRanking.slice(0, 7)
  const maxChatRankTokens = Math.max(0, ...visibleChatRanking.map((c) => c.totalTokens))
  const maxSenderRankTokens = Math.max(0, ...senderRanking.map((u) => u.totalTokens))
  const maxBotRankTokens = Math.max(0, ...product.botRanking.map((b) => b.totalTokens))

  const handleRankTabChange = (next: RankingTab) => {
    setRankTab(next)
    setExpandedRankKey('')
    setShowAllSenders(false)
  }

  const toggleRankExpand = (key: string) => {
    setExpandedRankKey((prev) => (prev === key ? '' : key))
  }

  return (
    <div className="fb-obs-stack">
      <section className="fb-card fb-obs-panel">
        <div className="fb-obs-panel-head">
          <div className="fb-obs-panel-title-wrap">
            <h2 className="fb-obs-panel-title">周期使用趋势</h2>
            <span className="fb-obs-panel-sub fb-mono">
              {chartMode === 'tokens'
                ? `${formatTokens(tokens.total)} · 缓存 ${tokens.cacheHitRate}% · 单轮 ${formatTokens(tokens.avgPerReply)}`
                : chartMode === 'traffic'
                  ? `收到 ${formatCompactNumber(traffic.inbound)} · 回复 ${formatCompactNumber(traffic.replied)} · 静默 ${formatCompactNumber(traffic.silentSkipped)}`
                  : `活跃 ${formatCompactNumber(sessions.activeInWindow)} · 新建 ${formatCompactNumber(sessions.createdInWindow)} · ${formatCompactNumber(traffic.llmSteps)} 步`}
            </span>
          </div>
          <FilterTabs
            label="洞察趋势指标切换"
            value={chartMode}
            options={[
              { value: 'tokens' as const, label: 'Token 消耗' },
              { value: 'traffic' as const, label: '消息吞吐' },
              { value: 'sessions' as const, label: '会话与步数' },
            ]}
            onChange={setChartMode}
          />
        </div>
        <ProductTimeSeriesChart series={series} mode={chartMode} />
      </section>

      <section className="fb-card fb-obs-panel">
        <div className="fb-obs-panel-head">
          <div className="fb-obs-panel-title-wrap">
            <h2 className="fb-obs-panel-title">Token 结构与消耗</h2>
            <span className="fb-obs-panel-sub fb-mono">
              CACHE HIT {tokens.cacheHitRate}% · {formatCompactNumber(traffic.llmSteps)} STEPS
            </span>
          </div>
          <FilterTabs
            label="Token 消耗维度切换"
            value={consumptionTab}
            options={[
              { value: 'models' as const, label: '按模型', count: product.models.length },
              { value: 'agents' as const, label: '按 Agent', count: agentBreakdowns.length },
            ]}
            onChange={setConsumptionTab}
          />
        </div>

        <SegmentedBar items={tokenAnatomy} layout="grid" />

        <div className="fb-obs-divider" />

        {consumptionTab === 'models' ? (
          product.models.length === 0 ? (
            <div className="fb-obs-empty-inline">
              当前周期暂无模型 Token 采样，完成一次对话或等待历史会话索引完成后呈现
            </div>
          ) : (
            <div className="fb-obs-table-wrap">
              <table className="fb-obs-table fb-num">
                <thead>
                  <tr>
                    <th>模型</th>
                    <th className="fb-obs-tr">步数</th>
                    <th className="fb-obs-tr">非缓存输入</th>
                    <th className="fb-obs-tr">缓存命中</th>
                    <th className="fb-obs-tr">输出</th>
                    <th className="fb-obs-tr">占比</th>
                    <th className="fb-obs-tr">总量</th>
                  </tr>
                </thead>
                <tbody>
                  {product.models.slice(0, 8).map((m) => {
                    const modelDisplay = resolveObservabilityModelLabel(
                      m.model,
                      m.agentPreset,
                      runtimes,
                      models,
                      resolveModelDisplayName,
                    )
                    const agentKeys =
                      m.agents && m.agents.length > 0
                        ? m.agents
                        : m.agentPreset
                          ? [m.agentPreset]
                          : []
                    const agentSummary =
                      agentKeys
                        .map((k) => resolveObservabilityAgentLabel(k, runtimes))
                        .filter((v, idx, arr) => Boolean(v) && arr.indexOf(v) === idx)
                        .join(' · ') ||
                      m.provider ||
                      '—'
                    return (
                      <tr key={m.model || '__unattributed__'}>
                        <td>
                          <div className="fb-obs-cell-stack" data-wide="">
                            <span
                              className={`fb-obs-cell-main${modelDisplay.unattributed ? ' fb-obs-muted' : ''}`}
                              title={m.model || modelDisplay.label}
                            >
                              {modelDisplay.label}
                            </span>
                            <span className="fb-obs-cell-sub" title={agentSummary}>
                              {agentSummary}
                            </span>
                          </div>
                        </td>
                        <td className="fb-obs-tr fb-mono">{formatCompactNumber(m.steps)}</td>
                        <td className="fb-obs-tr fb-mono">
                          {formatTokens(m.inputTokens + m.cacheWriteTokens)}
                        </td>
                        <td className="fb-obs-tr">
                          <span
                            className="fb-obs-pill fb-mono"
                            data-tone={m.cacheHitRate >= 50 ? 'good' : 'neutral'}
                          >
                            {m.cacheHitRate}%
                          </span>
                        </td>
                        <td className="fb-obs-tr fb-mono">{formatTokens(m.outputTokens)}</td>
                        <td className="fb-obs-tr fb-mono fb-obs-muted">{m.sharePct.toFixed(1)}%</td>
                        <td className="fb-obs-tr">
                          <div className="fb-obs-bar-num">
                            <strong className="fb-mono">{formatTokens(m.totalTokens)}</strong>
                            <div className="fb-obs-mini-track">
                              <div
                                className="fb-obs-mini-fill"
                                style={{ width: `${Math.max(4, m.sharePct)}%` }}
                              />
                            </div>
                          </div>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )
        ) : agentBreakdowns.length === 0 ? (
          <div className="fb-obs-empty-inline">
            当前周期暂无 Agent 运行时 Token 采样
          </div>
        ) : (
          <div className="fb-obs-table-wrap">
            <table className="fb-obs-table fb-num">
              <thead>
                <tr>
                  <th>Agent</th>
                  <th className="fb-obs-tr">步数</th>
                  <th className="fb-obs-tr">非缓存输入</th>
                  <th className="fb-obs-tr">缓存命中</th>
                  <th className="fb-obs-tr">输出</th>
                  <th className="fb-obs-tr">占比</th>
                  <th className="fb-obs-tr">总量</th>
                </tr>
              </thead>
              <tbody>
                {agentBreakdowns.slice(0, 8).map((a) => {
                  const agentName = resolveObservabilityAgentLabel(a.agentKey, runtimes)
                  const modelSummary = formatAgentModelsSummary(
                    a.models,
                    a.agentPreset,
                    runtimes,
                    models,
                    resolveModelDisplayName,
                  )
                  const subText = [
                    a.sessions > 0 ? `${a.sessions} 会话` : '',
                    modelSummary.text,
                  ]
                    .filter(Boolean)
                    .join(' · ')
                  return (
                    <tr key={a.agentKey}>
                      <td>
                        <div className="fb-obs-cell-stack" data-wide="">
                          <span className="fb-obs-cell-main" title={agentName}>
                            {agentName}
                          </span>
                          <span
                            className="fb-obs-cell-sub"
                            title={modelSummary.title || subText}
                          >
                            {subText}
                          </span>
                        </div>
                      </td>
                      <td className="fb-obs-tr fb-mono">{formatCompactNumber(a.steps)}</td>
                      <td className="fb-obs-tr fb-mono">
                        {formatTokens(a.inputTokens + a.cacheWriteTokens)}
                      </td>
                      <td className="fb-obs-tr">
                        <span
                          className="fb-obs-pill fb-mono"
                          data-tone={a.cacheHitRate >= 50 ? 'good' : 'neutral'}
                        >
                          {a.cacheHitRate}%
                        </span>
                      </td>
                      <td className="fb-obs-tr fb-mono">{formatTokens(a.outputTokens)}</td>
                      <td className="fb-obs-tr fb-mono fb-obs-muted">{a.sharePct.toFixed(1)}%</td>
                      <td className="fb-obs-tr">
                        <div className="fb-obs-bar-num">
                          <strong className="fb-mono">{formatTokens(a.totalTokens)}</strong>
                          <div className="fb-obs-mini-track">
                            <div
                              className="fb-obs-mini-fill"
                              style={{ width: `${Math.max(4, a.sharePct)}%` }}
                            />
                          </div>
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <div className="fb-obs-grid-2">
        <section className="fb-card fb-obs-panel">
          <div className="fb-obs-panel-head">
            <div className="fb-obs-panel-title-wrap">
              <h2 className="fb-obs-panel-title">分流漏斗与触发渠道</h2>
              <span className="fb-obs-panel-sub fb-mono">
                {triage.total > 0
                  ? `${triage.total} 次分流 · 减负 ${triage.deflectRate}% · 均耗 ${formatLatencyMs(triage.avgLatencyMs)}`
                  : 'ROUTING'}
              </span>
            </div>
          </div>

          <div className="fb-obs-funnel fb-num">
            <div className="fb-obs-funnel-row">
              <span className="fb-obs-funnel-label">静默拦截（免唤醒）</span>
              <div className="fb-obs-funnel-bar">
                <div
                  className="fb-obs-funnel-fill"
                  data-kind="cache"
                  style={{
                    width: `${triage.total > 0 ? Math.max(2, (triage.silent / triage.total) * 100) : 0}%`,
                  }}
                />
              </div>
              <span className="fb-obs-funnel-val fb-mono">{triage.silent}</span>
            </div>
            <div className="fb-obs-funnel-row">
              <span className="fb-obs-funnel-label">轻量直出快回</span>
              <div className="fb-obs-funnel-bar">
                <div
                  className="fb-obs-funnel-fill"
                  data-kind="primary"
                  style={{
                    width: `${triage.total > 0 ? Math.max(2, (triage.quickReply / triage.total) * 100) : 0}%`,
                  }}
                />
              </div>
              <span className="fb-obs-funnel-val fb-mono">{triage.quickReply}</span>
            </div>
            <div className="fb-obs-funnel-row">
              <span className="fb-obs-funnel-label">转交主运行时</span>
              <div className="fb-obs-funnel-bar">
                <div
                  className="fb-obs-funnel-fill"
                  data-kind="output"
                  style={{
                    width: `${triage.total > 0 ? Math.max(2, (triage.handoff / triage.total) * 100) : 0}%`,
                  }}
                />
              </div>
              <span className="fb-obs-funnel-val fb-mono">{triage.handoff}</span>
            </div>
            {triage.fallback > 0 && (
              <div className="fb-obs-funnel-row">
                <span className="fb-obs-funnel-label">分流异常回退</span>
                <div className="fb-obs-funnel-bar">
                  <div
                    className="fb-obs-funnel-fill"
                    data-kind="error"
                    style={{
                      width: `${Math.max(4, (triage.fallback / Math.max(1, triage.total)) * 100)}%`,
                    }}
                  />
                </div>
                <span className="fb-obs-funnel-val fb-mono">{triage.fallback}</span>
              </div>
            )}
          </div>

          <div className="fb-obs-divider" />

          <div className="fb-obs-subhead">触发渠道分布</div>
          {product.triggers.length === 0 ? (
            <div className="fb-obs-empty-inline">当前周期暂无触发记录</div>
          ) : (
            <div className="fb-obs-bars-list fb-num">
              {product.triggers.slice(0, 6).map((tr) => {
                const widthPct =
                  maxTriggerTokens > 0
                    ? (tr.totalTokens / maxTriggerTokens) * 100
                    : (tr.count / maxTriggerCount) * 100
                const activityLabel =
                  tr.count > 0
                    ? `${tr.count} 次`
                    : (tr.sessions ?? 0) > 0
                      ? `${tr.sessions} 会话`
                      : ''
                const metaText = [
                  activityLabel,
                  tr.totalTokens > 0 ? formatTokens(tr.totalTokens) : '',
                ]
                  .filter(Boolean)
                  .join(' · ')
                return (
                  <div key={tr.trigger} className="fb-obs-hrow">
                    <div className="fb-obs-hrow-top">
                      <span>{resolveTriggerLabel(tr.trigger)}</span>
                      <span className="fb-mono fb-obs-muted">{metaText || '0'}</span>
                    </div>
                    <div className="fb-obs-mini-track">
                      <div
                        className="fb-obs-mini-fill"
                        style={{ width: `${Math.max(3, widthPct)}%` }}
                      />
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </section>

        <section className="fb-card fb-obs-panel">
          <div className="fb-obs-panel-head">
            <div className="fb-obs-panel-title-wrap">
              <h2 className="fb-obs-panel-title">维度消耗排行</h2>
              <span className="fb-obs-panel-sub fb-mono">
                {rankTab === 'chats'
                  ? `TOP ${visibleChatRanking.length} · TOKEN`
                  : rankTab === 'senders'
                    ? `${senderRanking.length} USERS · TOKEN`
                    : `${product.botRanking.length} BOTS · TOKEN`}
              </span>
            </div>
            <FilterTabs
              label="排行维度切换"
              value={rankTab}
              options={[
                { value: 'chats' as const, label: '群聊 / 私聊', count: product.chatRanking.length },
                { value: 'senders' as const, label: '触发人', count: senderRanking.length },
                { value: 'bots' as const, label: '数字伙伴', count: product.botRanking.length },
              ]}
              onChange={handleRankTabChange}
            />
          </div>

          {rankTab === 'senders' ? (
            visibleSenderRanking.length === 0 ? (
              <div className="fb-obs-empty-inline">
                {payload.backfill.running
                  ? '正在索引历史会话触发人，完成后自动呈现'
                  : '当前周期暂无触发人数据'}
              </div>
            ) : (
              <div className="fb-obs-rank-list fb-num">
                {visibleSenderRanking.map((u) => {
                  const rowKey = `sender:${u.senderId}`
                  const expanded = expandedRankKey === rowKey
                  const barPct =
                    maxSenderRankTokens > 0
                      ? Math.max(3, (u.totalTokens / maxSenderRankTokens) * 100)
                      : 0
                  const nonCacheInput = (u.inputTokens ?? 0) + (u.cacheWriteTokens ?? 0)
                  const topModels = u.topModels ?? []
                  const topBots = u.topBots ?? []
                  const detailSummaryParts = [
                    u.llmSteps > 0 ? `步数 ${formatCompactNumber(u.llmSteps)}` : '',
                    u.activeChats > 0 ? `活跃渠道 ${u.activeChats}` : '',
                    topBots.length > 0
                      ? `数字伙伴 ${topBots.map((tb) => tb.botName).join(' · ')}`
                      : '',
                    u.silentSkipped > 0 ? `静默 ${u.silentSkipped}` : '',
                    u.errors > 0 ? `异常 ${u.errors}` : '',
                    u.lastActiveMs > 0 ? `最近 ${formatTime(u.lastActiveMs)}` : '',
                  ].filter(Boolean)
                  return (
                    <div
                      key={u.senderId}
                      className="fb-obs-rank-item"
                      data-expanded={expanded ? '' : undefined}
                    >
                      <button
                        type="button"
                        className="fb-obs-rank-row"
                        aria-expanded={expanded}
                        onClick={() => toggleRankExpand(rowKey)}
                      >
                        <Avatar
                          src={u.avatarUrl}
                          name={u.senderName}
                          kind={u.senderType === 'bot' ? 'bot' : 'user'}
                          size="sm"
                        />
                        <div className="fb-obs-rank-main">
                          <div className="fb-obs-rank-title">
                            <span title={u.senderName}>{u.senderName}</span>
                            {u.senderType === 'bot' && <Tag tone="neutral">机器人</Tag>}
                          </div>
                          <div className="fb-obs-rank-meta">{formatSenderRankMeta(u)}</div>
                        </div>
                        <div className="fb-obs-rank-side fb-mono">
                          <strong>{formatTokens(u.totalTokens)}</strong>
                          {barPct > 0 ? (
                            <div className="fb-obs-mini-track fb-obs-rank-track">
                              <div className="fb-obs-mini-fill" style={{ width: `${barPct}%` }} />
                            </div>
                          ) : (
                            <span className="fb-obs-muted">{formatLatencyMs(u.avgLatencyMs)}</span>
                          )}
                        </div>
                        <span className="fb-obs-rank-chevron" aria-hidden="true">
                          ›
                        </span>
                      </button>

                      {expanded && (
                        <div className="fb-obs-rank-detail">
                          <div className="fb-obs-rank-detail-grid fb-mono">
                            <span>
                              <em className="fb-obs-muted">缓存读取</em>{' '}
                              {formatTokens(u.cacheReadTokens ?? 0)}
                            </span>
                            <span>
                              <em className="fb-obs-muted">非缓存输入</em>{' '}
                              {formatTokens(nonCacheInput)}
                            </span>
                            <span>
                              <em className="fb-obs-muted">输出</em>{' '}
                              {formatTokens(u.outputTokens ?? 0)}
                            </span>
                            <span>
                              <em className="fb-obs-muted">缓存命中</em> {u.cacheHitRate}%
                              {u.avgLatencyMs > 0
                                ? ` · 均耗 ${formatLatencyMs(u.avgLatencyMs)}`
                                : ''}
                            </span>
                          </div>
                          {topModels.length > 0 && (
                            <div className="fb-obs-rank-models">
                              {topModels.map((tm) => {
                                const ml = resolveObservabilityModelLabel(
                                  tm.model,
                                  tm.agentPreset,
                                  runtimes,
                                  models,
                                  resolveModelDisplayName,
                                )
                                return (
                                  <span
                                    key={tm.model}
                                    className="fb-obs-rank-model-chip fb-mono"
                                    title={tm.model}
                                  >
                                    <span>{ml.label}</span>
                                    <em className="fb-obs-muted">
                                      {formatTokens(tm.totalTokens)}
                                    </em>
                                  </span>
                                )
                              })}
                            </div>
                          )}
                          {detailSummaryParts.length > 0 && (
                            <div className="fb-obs-rank-meta">
                              {detailSummaryParts.join(' · ')}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )
                })}
                {senderRanking.length > 7 && (
                  <button
                    type="button"
                    className="fb-obs-rank-more"
                    onClick={() => setShowAllSenders((v) => !v)}
                  >
                    {showAllSenders ? '收起列表' : `查看全部 ${senderRanking.length} 位触发人`}
                  </button>
                )}
              </div>
            )
          ) : rankTab === 'bots' ? (
            product.botRanking.length === 0 ? (
              <div className="fb-obs-empty-inline">暂无数字伙伴数据</div>
            ) : (
              <div className="fb-obs-rank-list fb-num">
                {product.botRanking.map((b) => {
                  const rowKey = `bot:${b.botId}`
                  const expanded = expandedRankKey === rowKey
                  const barPct =
                    maxBotRankTokens > 0 ? Math.max(3, (b.totalTokens / maxBotRankTokens) * 100) : 0
                  const nonCacheInput = (b.inputTokens ?? 0) + (b.cacheWriteTokens ?? 0)
                  const topModels = b.topModels ?? []
                  return (
                    <div
                      key={b.botId}
                      className="fb-obs-rank-item"
                      data-expanded={expanded ? '' : undefined}
                    >
                      <button
                        type="button"
                        className="fb-obs-rank-row"
                        aria-expanded={expanded}
                        onClick={() => toggleRankExpand(rowKey)}
                      >
                        <Avatar src={b.avatarUrl} name={b.name} kind="bot" size="sm" />
                        <div className="fb-obs-rank-main">
                          <div className="fb-obs-rank-title">
                            <span>{b.name}</span>
                            <StateDot state={b.connected ? 'done' : b.enabled ? 'error' : 'idle'} />
                          </div>
                          <div className="fb-obs-rank-meta">
                            会话 {b.sessions} · 回复 {b.replied} · 缓存 {b.cacheHitRate}% · 均耗{' '}
                            {formatLatencyMs(b.avgLatencyMs)}
                          </div>
                        </div>
                        <div className="fb-obs-rank-side fb-mono">
                          <strong>{formatTokens(b.totalTokens)}</strong>
                          {barPct > 0 ? (
                            <div className="fb-obs-mini-track fb-obs-rank-track">
                              <div className="fb-obs-mini-fill" style={{ width: `${barPct}%` }} />
                            </div>
                          ) : (
                            <span className="fb-obs-muted">tok</span>
                          )}
                        </div>
                        <span className="fb-obs-rank-chevron" aria-hidden="true">
                          ›
                        </span>
                      </button>

                      {expanded && (
                        <div className="fb-obs-rank-detail">
                          <div className="fb-obs-rank-detail-grid fb-mono">
                            <span>
                              <em className="fb-obs-muted">缓存读取</em>{' '}
                              {formatTokens(b.cacheReadTokens ?? 0)}
                            </span>
                            <span>
                              <em className="fb-obs-muted">非缓存输入</em>{' '}
                              {formatTokens(nonCacheInput)}
                            </span>
                            <span>
                              <em className="fb-obs-muted">输出</em>{' '}
                              {formatTokens(b.outputTokens ?? 0)}
                            </span>
                            <span>
                              <em className="fb-obs-muted">P95</em>{' '}
                              {formatLatencyMs(b.p95LatencyMs)}
                            </span>
                          </div>
                          {topModels.length > 0 && (
                            <div className="fb-obs-rank-models">
                              {topModels.map((tm) => {
                                const ml = resolveObservabilityModelLabel(
                                  tm.model,
                                  tm.agentPreset,
                                  runtimes,
                                  models,
                                  resolveModelDisplayName,
                                )
                                return (
                                  <span
                                    key={tm.model}
                                    className="fb-obs-rank-model-chip fb-mono"
                                    title={tm.model}
                                  >
                                    <span>{ml.label}</span>
                                    <em className="fb-obs-muted">{formatTokens(tm.totalTokens)}</em>
                                  </span>
                                )
                              })}
                            </div>
                          )}
                          <div className="fb-obs-rank-meta">
                            收到 {b.inbound} · 回复 {b.replied}
                            {b.silentSkipped > 0 ? ` · 静默 ${b.silentSkipped}` : ''}
                            {b.errors > 0 ? ` · 异常 ${b.errors}` : ''}
                            {b.activeBindings > 0 ? ` · 活跃绑定 ${b.activeBindings}` : ''}
                          </div>
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )
          ) : visibleChatRanking.length === 0 ? (
            <div className="fb-obs-empty-inline">当前周期暂无群聊或私聊数据</div>
          ) : (
            <div className="fb-obs-rank-list fb-num">
              {visibleChatRanking.map((c) => {
                const rowKey = `chat:${c.key}`
                const expanded = expandedRankKey === rowKey
                const barPct =
                  maxChatRankTokens > 0 ? Math.max(3, (c.totalTokens / maxChatRankTokens) * 100) : 0
                const nonCacheInput = (c.inputTokens ?? 0) + (c.cacheWriteTokens ?? 0)
                const topModels = c.topModels ?? []
                return (
                  <div
                    key={c.key}
                    className="fb-obs-rank-item"
                    data-expanded={expanded ? '' : undefined}
                  >
                    <button
                      type="button"
                      className="fb-obs-rank-row"
                      aria-expanded={expanded}
                      onClick={() => toggleRankExpand(rowKey)}
                    >
                      <div className="fb-obs-rank-main">
                        <div className="fb-obs-rank-title">
                          <span title={c.chatName}>{c.chatName}</span>
                          {c.chatType === 'p2p' && <Tag tone="neutral">私聊</Tag>}
                          {c.activeBindings > 0 && <Tag tone="info">{c.activeBindings} 活跃</Tag>}
                        </div>
                        <div className="fb-obs-rank-meta">
                          {c.botName} · 会话 {c.sessions} · 收到 {c.inbound} · 回复 {c.replied}
                          {c.errors > 0 ? ` · 异常 ${c.errors}` : ''}
                        </div>
                      </div>
                      <div className="fb-obs-rank-side fb-mono">
                        <strong>{formatTokens(c.totalTokens)}</strong>
                        {barPct > 0 ? (
                          <div className="fb-obs-mini-track fb-obs-rank-track">
                            <div className="fb-obs-mini-fill" style={{ width: `${barPct}%` }} />
                          </div>
                        ) : (
                          <span className="fb-obs-muted">{formatLatencyMs(c.avgLatencyMs)}</span>
                        )}
                      </div>
                      <span className="fb-obs-rank-chevron" aria-hidden="true">
                        ›
                      </span>
                    </button>

                    {expanded && (
                      <div className="fb-obs-rank-detail">
                        <div className="fb-obs-rank-detail-grid fb-mono">
                          <span>
                            <em className="fb-obs-muted">缓存读取</em>{' '}
                            {formatTokens(c.cacheReadTokens ?? 0)}
                          </span>
                          <span>
                            <em className="fb-obs-muted">非缓存输入</em>{' '}
                            {formatTokens(nonCacheInput)}
                          </span>
                          <span>
                            <em className="fb-obs-muted">输出</em>{' '}
                            {formatTokens(c.outputTokens ?? 0)}
                          </span>
                          <span>
                            <em className="fb-obs-muted">缓存命中</em> {c.cacheHitRate}% · 均耗{' '}
                            {formatLatencyMs(c.avgLatencyMs)}
                          </span>
                        </div>
                        {topModels.length > 0 && (
                          <div className="fb-obs-rank-models">
                            {topModels.map((tm) => {
                              const ml = resolveObservabilityModelLabel(
                                tm.model,
                                tm.agentPreset,
                                runtimes,
                                models,
                                resolveModelDisplayName,
                              )
                              return (
                                <span
                                  key={tm.model}
                                  className="fb-obs-rank-model-chip fb-mono"
                                  title={tm.model}
                                >
                                  <span>{ml.label}</span>
                                  <em className="fb-obs-muted">{formatTokens(tm.totalTokens)}</em>
                                </span>
                              )
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </section>
      </div>

      <ListenerRulesPanel
        listeners={product.listeners}
        showBotName={showBotName}
        onOpenSession={onOpenSession}
      />

      {chatId !== P2P_CHAT_FILTER && (
        <PeerCollabPanel
          windowKey={windowKey}
          {...(botId ? { botId } : {})}
          {...(chatId ? { chatId } : {})}
          refreshKey={payload.generatedAtMs}
          onOpenCollabTask={onOpenCollabTask}
        />
      )}

      <ProactiveMemoryPanel
        proactive={proactive}
        showBotName={showBotName}
        onOpenSession={onOpenSession}
      />
    </div>
  )
}

function MonitorPane({
  payload,
  compacting,
  onCheckpointWal,
}: {
  readonly payload: ObservabilityPayload
  readonly compacting: boolean
  readonly onCheckpointWal: () => void
}) {
  const [chartMode, setChartMode] = useState<TechChartMode>('latency')
  const { technical, series } = payload
  const { sla, latency, connections, runtime, storage, database, errors } = technical

  const p95Spark = useMemo(() => series.map((p) => p.latencyP95Ms), [series])
  const errSpark = useMemo(() => series.map((p) => p.errors), [series])
  const rssSpark = useMemo(() => runtime.vitalsSeries.map((v) => v.rssBytes), [runtime.vitalsSeries])

  const storageSegments = useMemo<SegmentedBarItem[]>(() => {
    const kindMap: Record<string, SegmentedBarItem['kind']> = {
      dsh_sessions: 'primary',
      bridge_db: 'cache',
      bridge_wal: storage.walBloated ? 'error' : 'warn',
      dsh_attachments: 'output',
      bridge_backups: 'muted',
      dsh_logs_storages: 'muted',
      bridge_memory_dream: 'cache',
    }
    return storage.categories.slice(0, 6).map((c) => ({
      id: c.id,
      label: c.label,
      valueText: formatBytes(c.bytes),
      sharePct: c.sharePct,
      kind: kindMap[c.id] ?? 'muted',
    }))
  }, [storage])

  return (
    <div className="fb-obs-stack">
      <div className="fb-obs-kpi-grid">
        <KpiCard
          label="回复成功率 (SLA)"
          value={`${sla.successRate}%`}
          delta={formatDeltaBadge(sla.deltaPct, { unit: 'pp' })}
          spark={errSpark}
          sparkTone={sla.successRate >= 98 ? 'success' : sla.successRate >= 95 ? 'warn' : 'danger'}
          foot={`异常 ${sla.totalErrors} · 回退 ${sla.triageFallbackRate}% · 工具失败 ${sla.toolErrorRate}%`}
        />
        <KpiCard
          label="对话回复耗时"
          value={formatLatencyMs(latency.p50Ms)}
          unit={`/ ${formatLatencyMs(latency.p95Ms)}`}
          delta={formatDeltaBadge(latency.deltaP95Pct, { invertGood: true })}
          spark={p95Spark}
          sparkTone="warn"
          foot={`实时对话 · P99 ${formatLatencyMs(latency.p99Ms)} · 样本 ${latency.samples}`}
        />
        <KpiCard
          label="运行时与连接"
          value={`${connections.onlineBots}/${connections.enabledBots}`}
          unit="在线"
          tag={runtime.draining ? 'DRAINING' : `UP ${formatUptime(runtime.uptimeSec)}`}
          spark={rssSpark}
          sparkTone={connections.onlineBots === connections.enabledBots ? 'success' : 'danger'}
          foot={`RSS ${formatBytes(runtime.rssBytes)} · EL P95 ${runtime.eventLoopP95Ms}ms`}
        />
        <KpiCard
          label="总存储占用"
          value={formatBytes(storage.totalBytes)}
          tag={storage.walBloated ? 'WAL 偏大' : storage.integrityOk ? 'WAL OK' : 'CHECK ERR'}
          visual={
            <MiniStorageMeter
              bridgeBytes={storage.bridgeBytes}
              dshBytes={storage.dshBytes}
              walBloated={storage.walBloated}
            />
          }
          foot={`主库 ${formatBytes(storage.dbBytes)} · WAL ${formatBytes(storage.walBytes)} · DSH ${formatBytes(storage.dshBytes)}`}
        />
      </div>

      <section className="fb-card fb-obs-panel">
        <div className="fb-obs-panel-head">
          <div className="fb-obs-panel-title-wrap">
            <h2 className="fb-obs-panel-title">性能与进程生命体征</h2>
            <span className="fb-obs-panel-sub fb-mono">
              {chartMode === 'latency'
                ? `回复 P50 ${formatLatencyMs(latency.p50Ms)} · P95 ${formatLatencyMs(latency.p95Ms)} · ERR ${sla.totalErrors}`
                : chartMode === 'vitals'
                  ? `PID ${runtime.pid} · ${runtime.nodeVersion} · RSS ${formatBytes(runtime.rssBytes)}`
                  : `SQL P50 ${database ? formatSubMs(database.p50Ms) : '—'} · P95 ${database ? formatSubMs(database.p95Ms) : '—'} · 慢查询 ${database?.slowQueryCount ?? 0}`}
            </span>
          </div>
          <FilterTabs
            label="监控曲线切换"
            value={chartMode}
            options={[
              { value: 'latency' as const, label: '回复耗时与异常' },
              { value: 'vitals' as const, label: '内存与事件循环' },
              { value: 'database' as const, label: '数据库与接口' },
            ]}
            onChange={setChartMode}
          />
        </div>
        <TechnicalTimeSeriesChart
          series={series}
          vitals={runtime.vitalsSeries}
          {...(database ? { database } : {})}
          mode={chartMode}
        />
      </section>

      <div className="fb-obs-grid-2">
        <section className="fb-card fb-obs-panel">
          <div className="fb-obs-panel-head">
            <div className="fb-obs-panel-title-wrap">
              <h2 className="fb-obs-panel-title">实时对话回复耗时分布</h2>
              <span className="fb-obs-panel-sub fb-mono">{latency.samples} SAMPLES</span>
            </div>
          </div>

          <div className="fb-obs-percentile-strip fb-mono">
            <span>
              <em className="fb-obs-muted">P50</em> {formatLatencyMs(latency.p50Ms)}
            </span>
            <span>
              <em className="fb-obs-muted">P75</em> {formatLatencyMs(latency.p75Ms)}
            </span>
            <span>
              <em className="fb-obs-muted">P95</em> {formatLatencyMs(latency.p95Ms)}
            </span>
            <span>
              <em className="fb-obs-muted">P99</em> {formatLatencyMs(latency.p99Ms)}
            </span>
            <span>
              <em className="fb-obs-muted">MAX</em> {formatLatencyMs(latency.maxMs)}
            </span>
          </div>

          <LatencyHistogram buckets={latency.histogram} />

          <div className="fb-obs-divider" />

          {(latency.breakdown?.exec.samples ?? 0) > 0 && (
            <div className="fb-obs-kv-row fb-num">
              <span className="fb-obs-muted">排队等待 / 主引擎执行</span>
              <span className="fb-mono">
                {(latency.breakdown?.queueWait.queuedCount ?? 0) > 0
                  ? `排队均 ${formatLatencyMs(latency.breakdown!.queueWait.avgMs)}（${latency.breakdown!.queueWait.queuedCount} 次）· `
                  : '无明显排队 · '}
                执行均 {formatLatencyMs(latency.breakdown!.exec.avgMs)} · P95{' '}
                {formatLatencyMs(latency.breakdown!.exec.p95Ms)}
              </span>
            </div>
          )}
          {(latency.breakdown?.proactive.samples ?? 0) > 0 && (
            <div className="fb-obs-kv-row fb-num">
              <span className="fb-obs-muted">后台任务耗时（单列）</span>
              <span className="fb-mono">
                均值 {formatLatencyMs(latency.breakdown!.proactive.avgMs)} · P95{' '}
                {formatLatencyMs(latency.breakdown!.proactive.p95Ms)} ·{' '}
                {latency.breakdown!.proactive.samples} 次
              </span>
            </div>
          )}
          <div className="fb-obs-kv-row fb-num">
            <span className="fb-obs-muted">智能分流网关延迟</span>
            <span className="fb-mono">
              均值 {formatLatencyMs(payload.product.triage.avgLatencyMs)} · P95{' '}
              {formatLatencyMs(payload.product.triage.p95LatencyMs)}
            </span>
          </div>
          <div className="fb-obs-kv-row fb-num">
            <span className="fb-obs-muted">事件循环抖动 (Event Loop)</span>
            <span className="fb-mono">
              均值 {runtime.eventLoopMeanMs}ms · P95 {runtime.eventLoopP95Ms}ms · 最大{' '}
              {runtime.eventLoopMaxMs}ms
            </span>
          </div>
        </section>

        <section className="fb-card fb-obs-panel">
          <div className="fb-obs-panel-head">
            <div className="fb-obs-panel-title-wrap">
              <h2 className="fb-obs-panel-title">稳定性与异常归因</h2>
              <span className="fb-obs-panel-sub fb-mono">
                {errors.breakdown.length > 0 ? `${errors.breakdown.length} 类异常` : 'ZERO ERRORS'}
              </span>
            </div>
          </div>

          {errors.breakdown.length === 0 ? (
            <div className="fb-obs-healthy-box">
              <StateDot state="done" />
              <span>当前统计周期内无异常、回退或工具失败记录</span>
            </div>
          ) : (
            <div className="fb-obs-bars-list fb-num">
              {errors.breakdown.slice(0, 6).map((err) => (
                <div key={err.code} className="fb-obs-hrow">
                  <div className="fb-obs-hrow-top">
                    <span>
                      {resolveErrorCodeLabel(err.code)}{' '}
                      <code className="fb-obs-inline-code">{err.code}</code>
                    </span>
                    <span className="fb-mono fb-obs-muted">
                      {err.count} 次 · {err.sharePct}%
                    </span>
                  </div>
                  <div className="fb-obs-mini-track">
                    <div
                      className="fb-obs-mini-fill"
                      data-kind="error"
                      style={{ width: `${Math.max(4, err.sharePct)}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="fb-obs-divider" />

          <div className="fb-obs-subhead">
            最近异常日志{sla.interruptedRecoveries > 0 ? ` · 断点恢复/重连 ${sla.interruptedRecoveries} 次` : ''}
          </div>
          {errors.recent.length === 0 ? (
            <div className="fb-obs-empty-inline">近期无异常日志</div>
          ) : (
            <div className="fb-obs-err-feed">
              {errors.recent.slice(0, 5).map((ev) => (
                <div key={ev.id} className="fb-obs-err-item">
                  <span className="fb-obs-err-text" title={ev.summary}>
                    {ev.chatName ? `${ev.chatName} · ` : ''}
                    {ev.summary}
                  </span>
                  <span className="fb-obs-muted fb-mono">{formatTime(ev.timestampMs)}</span>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      <div className="fb-obs-grid-2">
        <section className="fb-card fb-obs-panel">
          <div className="fb-obs-panel-head">
            <div className="fb-obs-panel-title-wrap">
              <h2 className="fb-obs-panel-title">飞书长连接与并发引擎</h2>
              <span className="fb-obs-panel-sub fb-mono">
                ACK P50 {connections.avgAckP50Ms > 0 ? `${connections.avgAckP50Ms}ms` : '—'}
              </span>
            </div>
          </div>

          <div className="fb-obs-micro-grid fb-num" data-cols="2">
            <div className="fb-obs-micro-cell">
              <span className="fb-obs-micro-lbl">活跃 Actor</span>
              <strong className="fb-mono">{runtime.activeActors}</strong>
              <span className="fb-obs-muted">排队 {runtime.queuedTurns}</span>
            </div>
            <div className="fb-obs-micro-cell">
              <span className="fb-obs-micro-lbl">在途回合</span>
              <strong className="fb-mono">{runtime.activeTurns}</strong>
              <span className="fb-obs-muted">断点表 {runtime.persistedPendingTurns}</span>
            </div>
            <div className="fb-obs-micro-cell">
              <span className="fb-obs-micro-lbl">WS SDK 异常</span>
              <strong className="fb-mono">{connections.totalSdkErrors}</strong>
              <span className="fb-obs-muted">多实例冲突 {connections.splitBrainCount}</span>
            </div>
            <div className="fb-obs-micro-cell">
              <span className="fb-obs-micro-lbl">V8 堆使用</span>
              <strong className="fb-mono">{formatBytes(runtime.heapUsedBytes)}</strong>
              <span className="fb-obs-muted">/ {formatBytes(runtime.heapTotalBytes)}</span>
            </div>
          </div>

          <div className="fb-obs-divider" />

          {connections.bots.length === 0 ? (
            <div className="fb-obs-empty-inline">暂无已配置数字伙伴</div>
          ) : (
            <div className="fb-obs-table-wrap">
              <table className="fb-obs-table fb-num">
                <thead>
                  <tr>
                    <th>数字伙伴</th>
                    <th className="fb-obs-tr">ACK P50 / P95</th>
                    <th className="fb-obs-tr">成功率</th>
                    <th className="fb-obs-tr">绑定</th>
                    <th className="fb-obs-tr">异常</th>
                  </tr>
                </thead>
                <tbody>
                  {connections.bots.map((b) => (
                    <tr key={b.botId}>
                      <td>
                        <div className="fb-obs-bot-cell">
                          <StateDot state={b.connected ? 'done' : b.enabled ? 'error' : 'idle'} />
                          <span className="fb-obs-cell-main" title={b.lastError || b.name}>
                            {b.name}
                          </span>
                        </div>
                      </td>
                      <td className="fb-obs-tr fb-mono">
                        {b.ackSamples > 0 ? `${b.ackP50Ms}ms / ${b.ackP95Ms}ms` : '—'}
                      </td>
                      <td className="fb-obs-tr">
                        <span
                          className="fb-obs-pill fb-mono"
                          data-tone={b.successRate >= 98 ? 'good' : b.successRate >= 90 ? 'warn' : 'bad'}
                        >
                          {b.successRate}%
                        </span>
                      </td>
                      <td className="fb-obs-tr fb-mono">{b.activeBindings}</td>
                      <td className="fb-obs-tr fb-mono">{b.sdkErrorCount}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="fb-card fb-obs-panel">
          <div className="fb-obs-panel-head">
            <div className="fb-obs-panel-title-wrap">
              <h2 className="fb-obs-panel-title">存储空间与 SQLite 引擎</h2>
              <span className="fb-obs-panel-sub fb-mono">
                {storage.journalMode.toUpperCase()} · v{storage.schemaVersion}
              </span>
            </div>
            <Button
              size="sm"
              variant="outline"
              disabled={compacting}
              onClick={onCheckpointWal}
            >
              {compacting ? '整理中…' : '整理 WAL'}
            </Button>
          </div>

          <SegmentedBar items={storageSegments} layout="list" />

          <div className="fb-obs-divider" />

          <div className="fb-obs-storage-meta fb-num">
            <div className="fb-obs-kv-row">
              <span className="fb-obs-muted">WAL 健康度</span>
              <span className="fb-mono" data-warn={storage.walBloated ? '' : undefined}>
                {storage.walDetail}
              </span>
            </div>
            <div className="fb-obs-kv-row">
              <span className="fb-obs-muted">完整性校验 / 页数</span>
              <span className="fb-mono">
                {storage.integrityOk ? 'Integrity OK' : `外键冲突 ${storage.foreignKeyErrors}`} ·{' '}
                {storage.pageCount.toLocaleString('en-US')} 页 ({storage.pageSize} B)
              </span>
            </div>
            {database && (
              <div className="fb-obs-kv-row">
                <span className="fb-obs-muted">SQLite 查询耗时</span>
                <span className="fb-mono" data-warn={database.slowQueryCount > 0 ? '' : undefined}>
                  P50 {formatSubMs(database.p50Ms)} · P95 {formatSubMs(database.p95Ms)} · 慢查询 (≥
                  {database.slowThresholdMs}ms) {database.slowQueryCount}
                </span>
              </div>
            )}
          </div>

          <div className="fb-obs-divider" />

          <div className="fb-obs-subhead">SQLite 数据表行数分布</div>
          <div className="fb-obs-table-chips fb-num">
            {storage.tables.slice(0, 8).map((t) => (
              <div key={t.table} className="fb-obs-table-chip" title={t.table}>
                <span className="fb-obs-table-chip-name">{resolveTableLabel(t.table)}</span>
                <strong className="fb-mono">{t.rows.toLocaleString('en-US')}</strong>
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  )
}

export function ObservabilityView({
  cockpit,
  cockpitUpdatedAtMs,
  bots,
  runtimes,
  models,
  onOpenSession,
  onRefreshOverview,
  onToast,
}: {
  readonly cockpit: CockpitPayload | null
  readonly cockpitUpdatedAtMs?: number
  readonly bots: readonly BotRecord[]
  readonly runtimes: readonly RuntimeOption[]
  readonly models: readonly ModelGroup[]
  readonly onOpenSession?: ((sessionId: string) => void) | undefined
  readonly onRefreshOverview?: () => Promise<void>
  readonly onToast: (text: string, ok?: boolean) => void
}) {
  const [pane, setPane] = useState<CockpitPane>('overview')
  const [windowKey, setWindowKey] = useState<ObservabilityWindow>('24h')
  const [botId, setBotId] = useState('')
  const [chatId, setChatId] = useState('')
  const [senderId, setSenderId] = useState('')
  const effectiveBotId = resolveEffectiveBotId(botId, bots)
  const swrKey = `${windowKey}|${effectiveBotId}|${chatId}|${senderId}`
  const [payload, setPayload] = useState<ObservabilityPayload | null>(
    () => OBSERVABILITY_SWR_CACHE.get(swrKey) ?? null,
  )
  const [overview24h, setOverview24h] = useState<ObservabilityPayload | null>(
    () => OBSERVABILITY_SWR_CACHE.get(OVERVIEW_24H_SWR_KEY) ?? null,
  )
  const [activityMatrix, setActivityMatrix] = useState<ObservabilityActivityMatrixPayload | null>(
    () => ACTIVITY_MATRIX_SWR_CACHE.get('year') ?? null,
  )
  const [activityLoading, setActivityLoading] = useState(
    () => !ACTIVITY_MATRIX_SWR_CACHE.has('year'),
  )
  const [runtimeQuotas, setRuntimeQuotas] = useState<RuntimeSubscriptionQuotasPayload | null>(
    () => runtimeQuotasSwrCache,
  )
  const [runtimeQuotasLoading, setRuntimeQuotasLoading] = useState(true)
  const [runtimeQuotasError, setRuntimeQuotasError] = useState('')
  const [loading, setLoading] = useState(() => !OBSERVABILITY_SWR_CACHE.has(swrKey))
  const [refreshing, setRefreshing] = useState(false)
  const [compacting, setCompacting] = useState(false)
  const [activeCollabTaskKey, setActiveCollabTaskKey] = useState<string | null>(null)
  const [error, setError] = useState('')
  const reqSeqRef = useRef(0)
  const overview24hSeqRef = useRef(0)
  const activitySeqRef = useRef(0)
  const runtimeQuotaSeqRef = useRef(0)
  const runtimeQuotaInFlightRef = useRef(false)
  const mountedRef = useRef(true)
  const onToastRef = useRef(onToast)
  onToastRef.current = onToast

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const loadData = useCallback(
    async (opts: { readonly refreshStorage?: boolean; readonly silent?: boolean } = {}) => {
      const seq = ++reqSeqRef.current
      const cached = OBSERVABILITY_SWR_CACHE.get(swrKey)
      if (cached && !opts.refreshStorage) {
        setPayload(cached)
        setLoading(false)
      }
      if (!opts.silent) setRefreshing(true)
      try {
        const res = await bridgeApi.observability({
          window: windowKey,
          ...(effectiveBotId ? { botId: effectiveBotId } : {}),
          ...(chatId ? { chatId } : {}),
          ...(senderId ? { senderId } : {}),
          ...(opts.refreshStorage ? { refreshStorage: true } : {}),
        })
        setBoundedCache(OBSERVABILITY_SWR_CACHE, swrKey, res)
        if (swrKey === OVERVIEW_24H_SWR_KEY) {
          setOverview24h(res)
        }
        if (seq !== reqSeqRef.current) return
        setPayload(res)
        setError('')
      } catch (err) {
        if (seq !== reqSeqRef.current) return
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        if (seq === reqSeqRef.current) {
          setLoading(false)
          setRefreshing(false)
        }
      }
    },
    [windowKey, effectiveBotId, chatId, senderId, swrKey],
  )

  const loadOverview24h = useCallback(async (opts: { readonly silent?: boolean } = {}) => {
    const seq = ++overview24hSeqRef.current
    const cached = OBSERVABILITY_SWR_CACHE.get(OVERVIEW_24H_SWR_KEY)
    if (cached) setOverview24h(cached)
    if (!opts.silent) setRefreshing(true)
    try {
      const res = await bridgeApi.observability({ window: '24h' })
      setBoundedCache(OBSERVABILITY_SWR_CACHE, OVERVIEW_24H_SWR_KEY, res)
      if (seq !== overview24hSeqRef.current) return
      setOverview24h(res)
    } catch {
      // Keep last good overview 24h snapshot on transient poll errors.
    } finally {
      if (!opts.silent && seq === overview24hSeqRef.current) {
        setRefreshing(false)
      }
    }
  }, [])

  const loadActivityMatrix = useCallback(async (opts: { readonly silent?: boolean } = {}) => {
    const seq = ++activitySeqRef.current
    const cached = ACTIVITY_MATRIX_SWR_CACHE.get('year')
    if (cached) {
      setActivityMatrix(cached)
      setActivityLoading(false)
    } else if (!opts.silent) {
      setActivityLoading(true)
    }
    try {
      const res = await bridgeApi.observabilityActivityMatrix()
      setBoundedCache(ACTIVITY_MATRIX_SWR_CACHE, 'year', res)
      if (seq !== activitySeqRef.current) return
      setActivityMatrix(res)
    } catch {
      // Keep last good activity matrix snapshot on transient poll errors.
    } finally {
      if (seq === activitySeqRef.current) {
        setActivityLoading(false)
      }
    }
  }, [])

  const loadRuntimeQuotas = useCallback(async (mode: RuntimeQuotaFetchMode) => {
    if (mode === 'background' && runtimeQuotaInFlightRef.current) return
    const plan = resolveRuntimeQuotaFetchPlan(mode)
    const seq = ++runtimeQuotaSeqRef.current
    runtimeQuotaInFlightRef.current = true

    if (runtimeQuotasSwrCache && !plan.refresh) {
      setRuntimeQuotas(runtimeQuotasSwrCache)
    }
    if (plan.showLoading) {
      setRuntimeQuotasError('')
      setRuntimeQuotasLoading(true)
    }

    try {
      const res = await bridgeApi.observabilityRuntimeQuotas({
        ...(plan.refresh ? { refresh: true } : {}),
      })
      if (!runtimeQuotasSwrCache || res.generatedAtMs >= runtimeQuotasSwrCache.generatedAtMs) {
        runtimeQuotasSwrCache = res
      }
      if (!mountedRef.current || seq !== runtimeQuotaSeqRef.current) return
      setRuntimeQuotas(res)
      setRuntimeQuotasError('')
    } catch (err) {
      if (!mountedRef.current || seq !== runtimeQuotaSeqRef.current) return
      const message = (err instanceof Error ? err.message : String(err)).trim() || '请求失败'
      setRuntimeQuotasError(message)
      if (plan.toastErrorWhenCached && (runtimeQuotasSwrCache?.items.length ?? 0) > 0) {
        onToastRef.current(`订阅额度刷新失败：${message}`, false)
      }
    } finally {
      if (seq === runtimeQuotaSeqRef.current) {
        runtimeQuotaInFlightRef.current = false
        if (mountedRef.current) {
          setRuntimeQuotasLoading(false)
        }
      }
    }
  }, [])

  useEffect(() => {
    if (pane !== 'overview') return
    void loadOverview24h({ silent: OBSERVABILITY_SWR_CACHE.has(OVERVIEW_24H_SWR_KEY) })
    void loadActivityMatrix({ silent: ACTIVITY_MATRIX_SWR_CACHE.has('year') })
    void loadRuntimeQuotas('enter')
  }, [pane, loadOverview24h, loadActivityMatrix, loadRuntimeQuotas])

  useEffect(() => {
    if (pane === 'overview') return
    void loadData({ silent: OBSERVABILITY_SWR_CACHE.has(swrKey) })
  }, [pane, loadData, swrKey])

  const backfillRunning = Boolean(
    pane === 'overview' ? overview24h?.backfill.running : payload?.backfill.running,
  )
  useEffect(() => {
    const interval = backfillRunning ? POLL_BACKFILL_MS : POLL_IDLE_MS
    return startVisibilityAwarePolling({
      intervalMs: interval,
      onTick: () => {
        if (pane === 'overview') {
          void loadOverview24h({ silent: true })
          void loadActivityMatrix({ silent: true })
          // Only re-fetch subscription quotas in background after the server TTL expires.
          if (
            runtimeQuotasSwrCache &&
            Date.now() >= runtimeQuotasSwrCache.generatedAtMs + runtimeQuotasSwrCache.ttlMs
          ) {
            void loadRuntimeQuotas('background')
          }
        } else {
          void loadData({ silent: true })
        }
      },
    })
  }, [pane, loadData, loadOverview24h, loadActivityMatrix, loadRuntimeQuotas, backfillRunning])

  const chatOptions = useMemo(() => {
    const chats = payload?.filters.chats ?? []
    return [
      { value: '', label: '全部渠道' },
      { value: P2P_CHAT_FILTER, label: '全部私聊 (P2P)' },
      ...chats.map((c) => ({ value: c.chatId, label: c.chatName })),
    ]
  }, [payload?.filters.chats])

  const effectiveChatId = useMemo(() => {
    if (!chatId) return ''
    if (chatId === P2P_CHAT_FILTER) return P2P_CHAT_FILTER
    const exists = (payload?.filters.chats ?? []).some((c) => c.chatId === chatId)
    return exists ? chatId : ''
  }, [chatId, payload?.filters.chats])

  const senderOptions = useMemo(() => {
    const senders = payload?.filters.senders ?? []
    return [
      { value: '', label: '全部触发人' },
      ...senders.map((s) => ({
        value: s.senderId,
        label: s.senderType === 'bot' ? `${s.senderName}（机器人）` : s.senderName,
      })),
    ]
  }, [payload?.filters.senders])

  const effectiveSenderId = useMemo(() => {
    if (!senderId) return ''
    const senders = payload?.filters.senders
    if (!senders) return senderId
    return senders.some((s) => s.senderId === senderId) ? senderId : ''
  }, [senderId, payload?.filters.senders])

  const handleBotChange = (nextBotId: string) => {
    setBotId(nextBotId)
    setChatId('')
  }

  const handleCheckpointWal = async () => {
    setCompacting(true)
    try {
      const res = await bridgeApi.checkpointWal()
      const saved = Math.max(0, res.checkpoint.beforeWalBytes - res.checkpoint.afterWalBytes)
      onToast(
        saved > 0
          ? `WAL 整理完成，已回收 ${formatBytes(saved)}`
          : 'WAL 整理完成，当前状态健康',
        true,
      )
      await loadData({ refreshStorage: true })
    } catch (err) {
      onToast(`WAL 整理失败：${err instanceof Error ? err.message : String(err)}`, false)
    } finally {
      setCompacting(false)
    }
  }

  const handlePaneChange = (nextPane: CockpitPane) => {
    if (nextPane === 'overview' && pane !== 'overview') {
      setRuntimeQuotasError('')
      setRuntimeQuotasLoading(true)
    }
    setPane(nextPane)
  }

  const handleManualRefresh = () => {
    void Promise.all([
      pane === 'overview'
        ? Promise.all([
            loadOverview24h(),
            loadActivityMatrix(),
            loadRuntimeQuotas('manual'),
          ])
        : loadData({ refreshStorage: true }),
      onRefreshOverview ? onRefreshOverview() : Promise.resolve(),
    ])
  }

  const liveTimestampMs =
    pane === 'overview'
      ? Math.max(cockpitUpdatedAtMs || 0, overview24h?.generatedAtMs || 0) || undefined
      : payload?.generatedAtMs

  return (
    <div className="fb-obs-root">
      <div className="fb-obs-bar">
        <div className="fb-obs-bar-left">
          <CountSegmentedSwitch
            label="观测枢面板切换"
            value={pane}
            options={[
              { value: 'overview' as const, label: '概览' },
              { value: 'insights' as const, label: '洞察' },
              { value: 'monitor' as const, label: '监控' },
            ]}
            onChange={handlePaneChange}
          />
          {payload?.backfill.running && pane !== 'overview' && (
            <span className="fb-obs-status-chip fb-mono">
              <i className="fb-obs-pulse-dot" data-busy="" />
              索引 {payload.backfill.scannedSessions}/{payload.backfill.totalSessions}
            </span>
          )}
          {Boolean(liveTimestampMs) && (!payload?.backfill.running || pane === 'overview') && (
            <span className="fb-obs-status-chip fb-mono" title="实时采集，自动刷新">
              <i className="fb-obs-pulse-dot" />
              LIVE · {formatTime(liveTimestampMs)}
            </span>
          )}
        </div>

        <div className="fb-obs-bar-right">
          {pane !== 'overview' && (
            <>
              <div className="fb-obs-window-group" role="group" aria-label="时间周期">
                {OBSERVABILITY_WINDOWS.map((w) => (
                  <button
                    key={w.value}
                    type="button"
                    className="fb-obs-window-btn fb-mono"
                    aria-pressed={windowKey === w.value}
                    title={w.desc}
                    onClick={() => setWindowKey(w.value)}
                  >
                    {w.label}
                  </button>
                ))}
              </div>

              {bots.length > 1 && (
                <SelectMenu
                  size="sm"
                  value={effectiveBotId}
                  options={[
                    { value: '', label: '全部数字伙伴' },
                    ...bots.map((b) => ({ value: b.id, label: b.name })),
                  ]}
                  onChange={handleBotChange}
                />
              )}

              <SelectMenu
                size="sm"
                value={effectiveChatId}
                options={chatOptions}
                onChange={setChatId}
              />

              <SelectMenu
                size="sm"
                value={effectiveSenderId}
                options={senderOptions}
                onChange={setSenderId}
              />

              {(effectiveBotId || effectiveChatId || effectiveSenderId) && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setBotId('')
                    setChatId('')
                    setSenderId('')
                  }}
                >
                  重置筛选
                </Button>
              )}
            </>
          )}

          <Button
            size="sm"
            variant="ghost"
            icon={<IconRefreshOutlineRegular size={14} />}
            disabled={refreshing}
            onClick={handleManualRefresh}
          >
            刷新
          </Button>
        </div>
      </div>

      {pane === 'overview' && (
        <OverviewView
          cockpit={cockpit}
          overview24h={overview24h}
          activityMatrix={activityMatrix}
          activityLoading={activityLoading}
          runtimeQuotas={runtimeQuotas}
          runtimeQuotasLoading={runtimeQuotasLoading}
          runtimeQuotasError={runtimeQuotasError}
          onRefreshRuntimeQuotas={() => {
            void loadRuntimeQuotas('manual')
          }}
          runtimes={runtimes}
          models={models}
          onOpenSession={onOpenSession}
          onRefreshOverview={onRefreshOverview}
          onToast={onToast}
        />
      )}

      {pane !== 'overview' && error && (
        <div className="fb-card fb-empty">观测枢数据加载失败：{error}</div>
      )}

      {pane !== 'overview' && !error && loading && !payload && (
        <div className="fb-card fb-empty">正在加载观测指标…</div>
      )}

      {pane === 'insights' && payload && (
        <InsightsPane
          payload={payload}
          runtimes={runtimes}
          models={models}
          showBotName={bots.length > 1 && !effectiveBotId}
          windowKey={windowKey}
          {...(effectiveBotId ? { botId: effectiveBotId } : {})}
          {...(effectiveChatId ? { chatId: effectiveChatId } : {})}
          onOpenSession={onOpenSession}
          onOpenCollabTask={setActiveCollabTaskKey}
        />
      )}

      {pane === 'monitor' && payload && (
        <MonitorPane
          payload={payload}
          compacting={compacting}
          onCheckpointWal={() => void handleCheckpointWal()}
        />
      )}

      <CollabTaskDrawer
        taskKey={activeCollabTaskKey}
        runtimes={runtimes}
        models={models}
        onClose={() => setActiveCollabTaskKey(null)}
        onOpenFullSession={onOpenSession}
        onToast={onToast}
      />
    </div>
  )
}
