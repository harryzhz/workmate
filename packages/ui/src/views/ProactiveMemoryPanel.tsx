import { useMemo, useState } from 'react'
import { IconChevronRightOutlineRegular, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import { FilterTabs } from '../components/fields.js'
import { formatTime } from '../state.js'
import type { ObservabilityPayload } from '../types.js'
import { SegmentedBar, type SegmentedBarItem } from './ObservabilityCharts.js'
import { formatCompactNumber, formatLatencyMs, formatTokens } from './observability-model.js'

type ProactiveTab = 'structure' | 'recalls' | 'dreams'

const MEMORY_TYPE_META: Readonly<
  Record<'feedback' | 'project' | 'user' | 'reference', { readonly label: string; readonly kind: SegmentedBarItem['kind'] }>
> = {
  feedback: { label: '纠偏规则', kind: 'cache' },
  project: { label: '项目决策', kind: 'primary' },
  user: { label: '用户偏好', kind: 'output' },
  reference: { label: '外部指针', kind: 'muted' },
}

const MEMORY_SCOPE_LABELS: Readonly<Record<'bot' | 'workspace' | 'chat', string>> = {
  bot: '全局记忆',
  workspace: '工作区',
  chat: '群聊',
}

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/^#+\s+/gm, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function dreamStatusTag(status: 'running' | 'succeeded' | 'failed', outcome?: string) {
  if (status === 'failed' || outcome === 'failed') return <Tag tone="danger">失败</Tag>
  if (status === 'running') return <Tag tone="info">运行中</Tag>
  if (outcome === 'memory_updated') return <Tag tone="success">已更新记忆</Tag>
  return <Tag tone="neutral">无变更</Tag>
}

export function ProactiveMemoryPanel({
  proactive,
  showBotName,
  onOpenSession,
}: {
  readonly proactive: ObservabilityPayload['product']['proactive']
  readonly showBotName: boolean
  readonly onOpenSession?: ((sessionId: string) => void) | undefined
}) {
  const [tab, setTab] = useState<ProactiveTab>('structure')

  const mem = proactive.memoryDetail
  const auto = proactive.automationDetail
  const topRecalled = mem?.topRecalled ?? []
  const recentDreams = auto?.recentDreams ?? []
  const proactiveRunsTotal = proactive.scheduleRuns + proactive.reminderRuns + proactive.dreamRuns

  const typeSegments = useMemo<SegmentedBarItem[]>(() => {
    const byType = mem?.byType ?? { feedback: 0, project: 0, user: 0, reference: 0 }
    const denom = Math.max(
      1,
      byType.feedback + byType.project + byType.user + byType.reference,
    )
    const pct = (n: number) => Math.round((n / denom) * 1000) / 10
    return (['feedback', 'project', 'user', 'reference'] as const).map((k) => ({
      id: k,
      label: MEMORY_TYPE_META[k].label,
      valueText: `${byType[k]}`,
      sharePct: pct(byType[k]),
      kind: MEMORY_TYPE_META[k].kind,
    }))
  }, [mem?.byType])

  const scopeRows = useMemo(() => {
    const byScope = mem?.byScope ?? { bot: 0, workspace: 0, chat: 0 }
    const denom = Math.max(1, byScope.bot + byScope.workspace + byScope.chat)
    return (['bot', 'workspace', 'chat'] as const).map((k) => ({
      key: k,
      label: MEMORY_SCOPE_LABELS[k],
      count: byScope[k],
      pct: Math.round((byScope[k] / denom) * 1000) / 10,
    }))
  }, [mem?.byScope])

  const dreamWindow = auto?.dreamInWindow
  const dreamMutationsTotal =
    (dreamWindow?.createdMemories ?? 0) +
    (dreamWindow?.updatedMemories ?? 0) +
    (dreamWindow?.supersededMemories ?? 0) +
    (dreamWindow?.verifiedMemories ?? 0)
  const latestDream = recentDreams[0]

  const scheduleStatusText = auto
    ? auto.pausedSchedules > 0
      ? `启用 ${auto.activeSchedules} · 暂停 ${auto.pausedSchedules}`
      : `启用 ${auto.activeSchedules} 项`
    : `已配置 ${proactive.configuredSchedules} 项`

  const reminderStatusParts = [
    `待触发 ${proactive.activeReminders}`,
    (auto?.delegationReminders ?? 0) > 0 ? `委派 ${auto!.delegationReminders}` : '',
    proactive.pendingConfirmReminders > 0 ? `待确认 ${proactive.pendingConfirmReminders}` : '',
  ].filter(Boolean)

  const dreamStatusParts = dreamWindow && dreamWindow.runs > 0
    ? [
        `处理 ${dreamWindow.processedSessions} 会话`,
        dreamWindow.memoryUpdated > 0 ? `更新 ${dreamWindow.memoryUpdated} 次` : '',
        dreamWindow.failed > 0 ? `失败 ${dreamWindow.failed}` : '',
      ].filter(Boolean)
    : recentDreams.length > 0
      ? [`最近 ${recentDreams[0]!.dateKey}`]
      : ['本周期未触发']

  return (
    <section className="fb-card fb-obs-panel" data-panel="proactive-memory">
      <div className="fb-obs-panel-head">
        <div className="fb-obs-panel-title-wrap">
          <h2 className="fb-obs-panel-title">记忆与主动能力</h2>
        </div>

        <FilterTabs
          label="记忆与主动能力视角切换"
          value={tab}
          options={[
            { value: 'structure' as const, label: '结构与执行' },
            { value: 'recalls' as const, label: '高频召回', count: topRecalled.length },
            { value: 'dreams' as const, label: '整理记录', count: recentDreams.length },
          ]}
          onChange={setTab}
        />
      </div>

      {tab === 'structure' && (
        <>
          <div className="fb-obs-hud fb-num">
            <span>
              有效记忆 <strong className="fb-mono">{formatCompactNumber(proactive.activeMemories)}</strong>
              {proactive.pinnedMemories > 0 ? `（置顶 ${proactive.pinnedMemories}）` : ''}
            </span>
            <span>
              累计召回 <strong className="fb-mono">{formatCompactNumber(proactive.totalMemoryRecalls)}</strong> 次
              {mem ? `（覆盖 ${mem.recallCoveragePct}%）` : ''}
            </span>
            {mem && (mem.createdInWindow > 0 || mem.updatedInWindow > 0) && (
              <span>
                本周期新增 <strong className="fb-mono">+{mem.createdInWindow}</strong> · 更新{' '}
                <strong className="fb-mono">{mem.updatedInWindow}</strong>
              </span>
            )}
            <span>
              定时任务 <strong className="fb-mono">{proactive.configuredSchedules}</strong>（周期{' '}
              <strong className="fb-mono">{proactive.scheduleRuns}</strong> 次）
            </span>
            <span>
              提醒 <strong className="fb-mono">{proactive.activeReminders}</strong>（周期{' '}
              <strong className="fb-mono">{proactive.reminderRuns}</strong> 次）
            </span>
          </div>

          <div className="fb-obs-db-split">
            <div className="fb-obs-db-col">
              <div className="fb-obs-proactive-col-head">
                <span className="fb-obs-subhead">长期记忆分类结构</span>
                <span className="fb-obs-db-scale fb-mono">
                  {formatCompactNumber(proactive.activeMemories)} 条有效
                </span>
              </div>

              <SegmentedBar items={typeSegments} layout="grid" />

              <div className="fb-obs-divider" />

              <div className="fb-obs-subhead">作用域层级分布</div>
              <div className="fb-obs-bars-list fb-num">
                {scopeRows.map((row) => (
                  <div key={row.key} className="fb-obs-hrow">
                    <div className="fb-obs-hrow-top">
                      <span>{row.label}</span>
                      <span className="fb-mono fb-obs-muted">
                        {row.count} 条 · {row.pct.toFixed(1)}%
                      </span>
                    </div>
                    <div className="fb-obs-mini-track">
                      <div
                        className="fb-obs-mini-fill"
                        style={{ width: `${row.count > 0 ? Math.max(3, row.pct) : 0}%` }}
                      />
                    </div>
                  </div>
                ))}
              </div>

              {mem && (
                <>
                  <div className="fb-obs-divider" />
                  <div className="fb-obs-kv-row fb-num">
                    <span className="fb-obs-muted">本周期记忆活跃</span>
                    <span className="fb-mono">
                      新建 +{mem.createdInWindow} · 更新 {mem.updatedInWindow} · 召回 {mem.recalledInWindowCount} 条
                    </span>
                  </div>
                  <div className="fb-obs-kv-row fb-num">
                    <span className="fb-obs-muted">历史演进留存</span>
                    <span className="fb-mono">
                      演进替代 {mem.supersededCount} · 已归档 {mem.archivedCount}
                    </span>
                  </div>
                </>
              )}
            </div>

            <div className="fb-obs-db-col" data-bordered="">
              <div className="fb-obs-proactive-col-head">
                <span className="fb-obs-subhead">主动能力执行明细</span>
                <span className="fb-obs-db-scale fb-mono">
                  周期 {formatCompactNumber(proactiveRunsTotal)} 次
                </span>
              </div>

              <div className="fb-obs-table-wrap">
                <table className="fb-obs-table fb-num">
                  <thead>
                    <tr>
                      <th>能力引擎</th>
                      <th>当前规模 / 状态</th>
                      <th className="fb-obs-tr">周期执行</th>
                      <th className="fb-obs-tr">Token</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>
                        <span className="fb-obs-cell-main">定时任务</span>
                      </td>
                      <td className="fb-obs-muted">{scheduleStatusText}</td>
                      <td className="fb-obs-tr fb-mono">{proactive.scheduleRuns} 次</td>
                      <td className="fb-obs-tr fb-mono">
                        {auto && auto.scheduleTokens > 0 ? formatTokens(auto.scheduleTokens) : '—'}
                      </td>
                    </tr>
                    <tr>
                      <td>
                        <span className="fb-obs-cell-main">主动提醒</span>
                      </td>
                      <td className="fb-obs-muted">{reminderStatusParts.join(' · ')}</td>
                      <td className="fb-obs-tr fb-mono">
                        {proactive.reminderRuns} 次
                        {auto && auto.archivedRemindersInWindow > 0 ? (
                          <span className="fb-obs-muted"> · 归档 {auto.archivedRemindersInWindow}</span>
                        ) : null}
                      </td>
                      <td className="fb-obs-tr fb-mono">
                        {auto && auto.reminderTokens > 0 ? formatTokens(auto.reminderTokens) : '—'}
                      </td>
                    </tr>
                    <tr>
                      <td>
                        <span className="fb-obs-cell-main">Auto-Dream 整理</span>
                      </td>
                      <td className="fb-obs-muted">{dreamStatusParts.join(' · ')}</td>
                      <td className="fb-obs-tr fb-mono">
                        {Math.max(proactive.dreamRuns, dreamWindow?.runs ?? 0)} 次
                      </td>
                      <td className="fb-obs-tr fb-mono">
                        {auto && auto.dreamTokens > 0 ? formatTokens(auto.dreamTokens) : '—'}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>

              <div className="fb-obs-divider" />

              <div className="fb-obs-kv-row fb-num">
                <span className="fb-obs-muted">本周期 Dream 记忆产出</span>
                <span className="fb-mono">
                  {dreamMutationsTotal > 0 && dreamWindow
                    ? `新增 +${dreamWindow.createdMemories} · 更新 ${dreamWindow.updatedMemories} · 演进 ${dreamWindow.supersededMemories} · 核验 ${dreamWindow.verifiedMemories}`
                    : '本周期无记忆变更'}
                </span>
              </div>

              {latestDream && (
                <div className="fb-obs-proactive-latest">
                  <div className="fb-obs-proactive-latest-main">
                    <div className="fb-obs-reflection-head">
                      <span className="fb-obs-reflection-title">最近一次 Dream 整理</span>
                      <span className="fb-obs-muted fb-mono">
                        {latestDream.dateKey}
                        {showBotName ? ` · ${latestDream.botName}` : ''}
                        {latestDream.durationMs ? ` · ${formatLatencyMs(latestDream.durationMs)}` : ''}
                      </span>
                      {dreamStatusTag(latestDream.status, latestDream.outcome)}
                    </div>
                    {latestDream.summary && (
                      <div
                        className="fb-obs-cell-sub"
                        title={stripInlineMarkdown(latestDream.summary)}
                      >
                        {stripInlineMarkdown(latestDream.summary)}
                      </div>
                    )}
                  </div>
                  {onOpenSession && (
                    <button
                      type="button"
                      className="fb-inline-jump"
                      onClick={() => onOpenSession(latestDream.sessionId)}
                    >
                      <span>查看会话</span>
                      <IconChevronRightOutlineRegular size={12} />
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </>
      )}

      {tab === 'recalls' && (
        topRecalled.length === 0 ? (
          <div className="fb-obs-empty-inline">暂无已被召回的有效记忆记录</div>
        ) : (
          <div className="fb-obs-table-wrap">
            <table className="fb-obs-table fb-num">
              <thead>
                <tr>
                  <th>记忆标题</th>
                  <th>分类 / 层级</th>
                  {showBotName && <th>数字伙伴</th>}
                  <th className="fb-obs-tr">累计召回</th>
                  <th className="fb-obs-tr">最近召回</th>
                </tr>
              </thead>
              <tbody>
                {topRecalled.map((item) => (
                  <tr key={item.id}>
                    <td>
                      <div className="fb-obs-proactive-title-cell">
                        <span className="fb-obs-cell-main" title={item.title}>
                          {item.title}
                        </span>
                        {item.pinned && <Tag tone="info">置顶</Tag>}
                      </div>
                    </td>
                    <td className="fb-obs-muted">
                      {MEMORY_TYPE_META[item.type].label} · {MEMORY_SCOPE_LABELS[item.scope]}
                    </td>
                    {showBotName && <td className="fb-obs-muted">{item.botName}</td>}
                    <td className="fb-obs-tr fb-mono">
                      <strong>{formatCompactNumber(item.recallCount)}</strong>
                    </td>
                    <td className="fb-obs-tr fb-mono fb-obs-muted">
                      {item.lastRecalledMs ? formatTime(item.lastRecalledMs) : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      )}

      {tab === 'dreams' && (
        recentDreams.length === 0 ? (
          <div className="fb-obs-empty-inline">暂无 Auto-Dream 整理会话记录</div>
        ) : (
          <div className="fb-obs-table-wrap">
            <table className="fb-obs-table fb-num">
              <thead>
                <tr>
                  <th>日期</th>
                  {showBotName && <th>数字伙伴</th>}
                  <th>摘要</th>
                  <th className="fb-obs-tr">会话 / 记忆变更</th>
                  <th className="fb-obs-tr">耗时</th>
                  <th className="fb-obs-tr">状态</th>
                  {onOpenSession && <th className="fb-obs-tr">会话</th>}
                </tr>
              </thead>
              <tbody>
                {recentDreams.map((ds) => {
                  const changeParts = [
                    ds.createdMemories > 0 ? `+${ds.createdMemories}` : '',
                    ds.updatedMemories > 0 ? `改${ds.updatedMemories}` : '',
                    ds.supersededMemories > 0 ? `替${ds.supersededMemories}` : '',
                    ds.verifiedMemories > 0 ? `验${ds.verifiedMemories}` : '',
                  ].filter(Boolean)
                  return (
                    <tr key={ds.sessionId}>
                      <td className="fb-mono fb-obs-muted">{ds.dateKey}</td>
                      {showBotName && <td className="fb-obs-muted">{ds.botName}</td>}
                      <td>
                        <div className="fb-obs-cell-stack" data-wide="">
                          <span
                            className="fb-obs-cell-main"
                            title={stripInlineMarkdown(ds.summary || ds.dateKey)}
                          >
                            {stripInlineMarkdown(ds.summary || '') || '例行记忆整理'}
                          </span>
                        </div>
                      </td>
                      <td className="fb-obs-tr fb-mono">
                        {ds.processedCount} 会话
                        {changeParts.length > 0 ? ` · ${changeParts.join(' ')}` : ''}
                      </td>
                      <td className="fb-obs-tr fb-mono fb-obs-muted">
                        {ds.durationMs ? formatLatencyMs(ds.durationMs) : '—'}
                      </td>
                      <td className="fb-obs-tr">{dreamStatusTag(ds.status, ds.outcome)}</td>
                      {onOpenSession && (
                        <td className="fb-obs-tr">
                          <button
                            type="button"
                            className="fb-inline-jump"
                            onClick={() => onOpenSession(ds.sessionId)}
                          >
                            <span>查看</span>
                            <IconChevronRightOutlineRegular size={12} />
                          </button>
                        </td>
                      )}
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )
      )}
    </section>
  )
}
