import { useMemo, useState } from 'react'
import {
  Button,
  IconChevronRightOutlineRegular,
  IconClockOutlineRegular,
  IconCloseOutlineRegular,
  IconLayersOutlineRegular,
  IconSearchOutlineRegular,
  StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { cleanSummaryDetail } from '../components/ExperimentalSection.js'
import { Avatar, OverflowMenu } from '../components/fields.js'
import { resolveModelDisplayName, resolveRuntimeDisplayName } from '../components/options.js'
import type { SessionPreviewTarget } from '../components/SessionPreviewDrawer.js'
import { formatDuration } from '../state.js'
import type { BotRecord, DreamSession, ModelGroup, RuntimeOption } from '../types.js'
import {
  buildDreamingDateGroups,
  buildDreamOutputBadges,
  buildDreamTimelineRows,
  collectDreamingBotFacets,
  collectDreamingDateFacets,
  filterDreamSessions,
  formatDreamDateHeading,
  formatLocalClockTime,
  isCancelledDreamSession,
  isSyntheticDreamRecordId,
  resolveDreamDateKey,
  resolveDreamSkippedStages,
  resolveDreamStages,
  type DreamStageEntry,
} from './dreaming-history-model.js'

function DreamRunBlock({
  run,
  bot,
  showBotHeader,
  runtimes,
  models,
  activeSessionId,
  onSelectStage,
  onOpenFullSession,
  onDelete,
  onToast,
}: {
  readonly run: DreamSession
  readonly bot?: BotRecord
  readonly showBotHeader: boolean
  readonly runtimes: readonly RuntimeOption[]
  readonly models: readonly ModelGroup[]
  readonly activeSessionId: string | null
  readonly onSelectStage: (run: DreamSession, stage: DreamStageEntry, allStages: readonly DreamStageEntry[]) => void
  readonly onOpenFullSession?: (sessionId: string) => void
  readonly onDelete?: (run: DreamSession) => void
  readonly onToast: (text: string, ok?: boolean) => void
}) {
  const stages = useMemo(() => resolveDreamStages(run), [run])
  const skippedStages = useMemo(() => resolveDreamSkippedStages(run), [run])
  const timelineRows = useMemo(
    () => buildDreamTimelineRows(stages, skippedStages),
    [stages, skippedStages],
  )
  const badges = useMemo(() => buildDreamOutputBadges(run), [run])
  const cancelled = isCancelledDreamSession(run)
  const hasRealPrimarySession = !isSyntheticDreamRecordId(run.sessionId)
  const dotState =
    run.status === 'running'
      ? 'ongoing'
      : cancelled
        ? 'idle'
        : run.status === 'failed'
          ? 'error'
          : skippedStages.length > 0
            ? 'warning'
            : 'done'
  const botDisplayName = bot?.name || run.botName || run.botId
  const startClock = formatLocalClockTime(run.createdAtMs || run.lastActivityMs)
  const runtimeLabel = resolveRuntimeDisplayName(run.agentPreset, runtimes, run.runtimeProfileId)
  const modelLabel = resolveModelDisplayName(
    run.agentPreset,
    run.model,
    runtimes,
    models,
    run.runtimeProfileId,
  )
  const ps = run.proactiveStats

  const processedText =
    run.status === 'running'
      ? run.processedCount > 0
        ? `整理 ${run.processedCount} 个会话`
        : '核查记忆中'
      : run.processedCount > 0
        ? ps && ps.batchesRun > 1
          ? `${run.processedCount} 个会话（${ps.batchesRun} 批）`
          : `${run.processedCount} 个会话`
        : null

  const metaParts = [
    showBotHeader ? startClock || null : null,
    run.durationMs ? formatDuration(run.durationMs) : null,
    processedText,
    ps && ps.backlogRemaining > 0 ? `积压 ${ps.backlogRemaining}` : null,
    modelLabel ? `${runtimeLabel} · ${modelLabel}` : runtimeLabel || null,
  ].filter(Boolean)

  const failSummary =
    run.status === 'failed' && !cancelled && run.summary ? cleanSummaryDetail(run.summary) : ''

  const primaryMenuItems = hasRealPrimarySession
    ? [
        ...(onOpenFullSession
          ? [
              {
                id: 'open-primary',
                label: '在会话页打开主会话',
                onSelect: () => onOpenFullSession(run.sessionId),
              },
            ]
          : []),
        {
          id: 'copy-id',
          label: '复制主会话 ID',
          onSelect: () => {
            void navigator.clipboard
              ?.writeText(run.sessionId)
              .then(() => onToast('已复制会话 ID', true))
              .catch(() => onToast('复制失败，请手动复制', false))
          },
        },
      ]
    : []

  const menuItems = [
    ...primaryMenuItems,
    ...(run.status !== 'running' && onDelete
      ? [
          ...(primaryMenuItems.length > 0 ? [{ type: 'separator' as const, id: 'sep-del' }] : []),
          {
            id: 'delete',
            label: '移除记录',
            danger: true,
            onSelect: () => onDelete(run),
          },
        ]
      : []),
  ]

  return (
    <div className="fb-dream-run">
      <div className="fb-dream-run-head">
        <div className="fb-dream-run-ident">
          {showBotHeader && (
            <Avatar src={bot?.avatarUrl} name={botDisplayName} kind="bot" size="sm" />
          )}
          <div className="fb-dream-run-head-text">
            <div className="fb-dream-run-title-row">
              <span className="fb-dream-run-name">
                {showBotHeader ? botDisplayName : startClock ? `${startClock} 记忆整理` : '记忆整理'}
              </span>
              <StateDot state={dotState} />
              {badges.map((badge, idx) => (
                <span key={idx} className="fb-dream-metric" data-tone={badge.tone}>
                  {badge.text}
                </span>
              ))}
            </div>
            <div className="fb-dream-run-meta fb-num">{metaParts.join(' · ')}</div>
          </div>
        </div>
        {menuItems.length > 0 && (
          <div className="fb-dream-run-ops">
            <OverflowMenu label={`${botDisplayName} 整理记录更多操作`} items={menuItems} />
          </div>
        )}
      </div>

      {failSummary && (
        <div className="fb-dream-run-error" title={failSummary}>
          {failSummary}
        </div>
      )}

      {timelineRows.length > 0 && (
        <div className="fb-dream-stages" role="list" aria-label={`${botDisplayName} 多阶段会话`}>
          {timelineRows.map((row, idx) => {
            if (row.kind === 'skipped') {
              const sk = row.skipped
              return (
                <div
                  key={`skipped-${sk.stage}-${idx}`}
                  role="listitem"
                  className="fb-dream-stage-row fb-dream-stage-row-skipped"
                  title={`${sk.label}：${sk.detail}`}
                >
                  <span className="fb-dream-stage-left">
                    <span
                      className="fb-dream-stage-dot"
                      data-stage={sk.stage}
                      data-skipped=""
                      aria-hidden="true"
                    />
                    <span className="fb-dream-stage-label">{sk.label}</span>
                  </span>
                  <span className="fb-dream-stage-skip-reason fb-num">{sk.detail}</span>
                </div>
              )
            }
            const st = row.stage
            const isActive = activeSessionId === st.sessionId
            return (
              <button
                key={`${st.sessionId}-${idx}`}
                type="button"
                role="listitem"
                className="fb-dream-stage-row"
                data-active={isActive ? '' : undefined}
                onClick={() => onSelectStage(run, st, stages)}
              >
                <span className="fb-dream-stage-left">
                  <span className="fb-dream-stage-dot" data-stage={st.stage} aria-hidden="true" />
                  <span className="fb-dream-stage-label">{st.label}</span>
                </span>
                <span className="fb-dream-stage-right">
                  {st.durationMs > 0 && (
                    <span className="fb-dream-stage-dur fb-num">{formatDuration(st.durationMs)}</span>
                  )}
                  <IconChevronRightOutlineRegular size={13} className="fb-dream-stage-chevron" />
                </span>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

export function MemoryDreamingView({
  bots,
  botsById,
  dreamSessions,
  effectiveBotId,
  onBotIdChange,
  runtimes,
  models,
  activePreviewSessionId,
  onPreviewSession,
  onOpenFullSession,
  onDeleteDreamSession,
  onToast,
}: {
  readonly bots: readonly BotRecord[]
  readonly botsById: ReadonlyMap<string, BotRecord>
  readonly dreamSessions: readonly DreamSession[]
  readonly effectiveBotId: string
  readonly onBotIdChange: (botId: string) => void
  readonly runtimes: readonly RuntimeOption[]
  readonly models: readonly ModelGroup[]
  readonly activePreviewSessionId: string | null
  readonly onPreviewSession: (target: SessionPreviewTarget) => void
  readonly onOpenFullSession?: (sessionId: string) => void
  readonly onDeleteDreamSession?: (session: DreamSession) => void
  readonly onToast: (text: string, ok?: boolean) => void
}) {
  const [selectedDateKey, setSelectedDateKey] = useState('')
  const [query, setQuery] = useState('')

  const botFacets = useMemo(
    () => collectDreamingBotFacets(dreamSessions, bots),
    [dreamSessions, bots],
  )
  const scopedSessions = useMemo(
    () => (effectiveBotId ? dreamSessions.filter((s) => s.botId === effectiveBotId) : dreamSessions),
    [dreamSessions, effectiveBotId],
  )
  const dateFacets = useMemo(() => collectDreamingDateFacets(scopedSessions), [scopedSessions])
  const effectiveDateKey = useMemo(
    () => (selectedDateKey && dateFacets.some((d) => d.dateKey === selectedDateKey) ? selectedDateKey : ''),
    [selectedDateKey, dateFacets],
  )
  const filteredSessions = useMemo(
    () =>
      filterDreamSessions(dreamSessions, {
        botId: effectiveBotId,
        dateKey: effectiveDateKey,
        query,
        botsById,
      }),
    [dreamSessions, effectiveBotId, effectiveDateKey, query, botsById],
  )
  const dateGroups = useMemo(
    () => buildDreamingDateGroups(filteredSessions, botsById),
    [filteredSessions, botsById],
  )

  const totalScopedStages = useMemo(
    () => dateFacets.reduce((acc, df) => acc + df.stageCount, 0),
    [dateFacets],
  )
  const totalFilteredStages = useMemo(
    () => dateGroups.reduce((acc, g) => acc + g.stageCount, 0),
    [dateGroups],
  )
  const singleBot = bots.length === 1 ? bots[0] : undefined
  const activeBotName = effectiveBotId
    ? (botsById.get(effectiveBotId)?.name ?? effectiveBotId)
    : singleBot
      ? singleBot.name
      : '全部数字伙伴'
  const showBotHeader = !effectiveBotId && bots.length > 1

  const handleSelectStage = (
    run: DreamSession,
    stage: DreamStageEntry,
    allStages: readonly DreamStageEntry[],
  ) => {
    const botName = botsById.get(run.botId)?.name || run.botName || run.botId
    const dateKey = resolveDreamDateKey(run)
    onPreviewSession({
      sessionId: stage.sessionId,
      eyebrow: `${botName} · ${dateKey}`,
      title: stage.label,
      stages: allStages,
    })
  }

  return (
    <div className="fb-dream-workspace">
      <aside className="fb-mem-col-nav" aria-label="Dreaming 记录导航">
        <div className="fb-mem-nav-group">
          <div className="fb-mem-nav-title">数字伙伴</div>
          {bots.length > 1 ? (
            <>
              <button
                type="button"
                className="fb-mem-facet-row"
                aria-current={!effectiveBotId ? 'page' : undefined}
                onClick={() => {
                  onBotIdChange('')
                  setSelectedDateKey('')
                }}
              >
                <IconLayersOutlineRegular size={14} className="fb-mem-facet-icon" />
                <span className="fb-mem-facet-label">全部数字伙伴</span>
                <span className="fb-mem-facet-cnt fb-num">{dreamSessions.length}</span>
              </button>
              {botFacets.map((facet) => (
                <button
                  key={facet.botId}
                  type="button"
                  className="fb-mem-facet-row"
                  aria-current={effectiveBotId === facet.botId ? 'page' : undefined}
                  onClick={() => {
                    onBotIdChange(facet.botId)
                    setSelectedDateKey('')
                  }}
                >
                  <Avatar src={facet.avatarUrl} name={facet.name} kind="bot" size="chip" />
                  <span className="fb-mem-facet-label">{facet.name}</span>
                  <span className="fb-mem-facet-cnt fb-num">{facet.runCount}</span>
                </button>
              ))}
            </>
          ) : singleBot ? (
            <div className="fb-mem-bot-pill" title={singleBot.name}>
              <Avatar src={singleBot.avatarUrl} name={singleBot.name} kind="bot" size="chip" />
              <span className="fb-mem-bot-pill-name">{singleBot.name}</span>
            </div>
          ) : null}
        </div>

        <div className="fb-mem-nav-group">
          <div className="fb-mem-nav-title">按日期</div>
          <button
            type="button"
            className="fb-mem-facet-row"
            aria-current={!effectiveDateKey ? 'page' : undefined}
            title={`全部日期：${scopedSessions.length} 次整理 · ${totalScopedStages} 个阶段`}
            onClick={() => setSelectedDateKey('')}
          >
            <IconClockOutlineRegular size={14} className="fb-mem-facet-icon" />
            <span className="fb-mem-facet-label">全部日期</span>
            <span className="fb-mem-facet-cnt fb-num">{totalScopedStages}</span>
          </button>
          {dateFacets.map((df) => {
            const heading = formatDreamDateHeading(df.dateKey)
            return (
              <button
                key={df.dateKey}
                type="button"
                className="fb-mem-facet-row"
                aria-current={effectiveDateKey === df.dateKey ? 'page' : undefined}
                title={`${df.dateKey}：${df.runCount} 次整理 · ${df.stageCount} 个阶段`}
                onClick={() =>
                  setSelectedDateKey((prev) => (prev === df.dateKey ? '' : df.dateKey))
                }
              >
                <span className="fb-mem-facet-label fb-num">
                  {heading.primary}
                  {heading.relative ? ` · ${heading.relative}` : ''}
                </span>
                <span className="fb-mem-facet-cnt fb-num">{df.stageCount}</span>
              </button>
            )
          })}
        </div>
      </aside>

      <section className="fb-dream-main" aria-label="Dreaming 会话记录">
        <div className="fb-mem-reader-bar fb-dream-topbar">
          <div className="fb-dream-heading">
            <span className="fb-dream-heading-title">
              {activeBotName}
              {effectiveDateKey ? ` · ${effectiveDateKey}` : ''}
            </span>
            <span className="fb-dream-heading-sub fb-num">
              {filteredSessions.length} 次整理 · {totalFilteredStages} 个阶段
            </span>
          </div>
          <div className="fb-mem-col-search fb-dream-search">
            <IconSearchOutlineRegular size={14} className="fb-mem-search-icon" />
            <input
              type="text"
              aria-label="筛选 Dreaming 会话记录"
              placeholder="筛选日期、阶段或数字伙伴…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query && (
              <button
                type="button"
                className="fb-mem-search-clear"
                aria-label="清空搜索"
                onClick={() => setQuery('')}
              >
                <IconCloseOutlineRegular size={12} />
              </button>
            )}
          </div>
        </div>

        <div className="fb-dream-scroll">
          {dateGroups.length === 0 ? (
            <div className="fb-mem-list-empty fb-dream-empty">
              {query.trim() || effectiveDateKey || effectiveBotId ? (
                <>
                  <div>没有匹配的 Dreaming 会话记录</div>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setQuery('')
                      setSelectedDateKey('')
                      if (effectiveBotId) onBotIdChange('')
                    }}
                  >
                    清除筛选
                  </Button>
                </>
              ) : (
                <div>暂无 Dreaming 会话记录，定时夜间整理或手动点击「立即整理」后会按日期呈现</div>
              )}
            </div>
          ) : (
            <div className="fb-dream-timeline">
              {dateGroups.map((group) => {
                const dateHeading = formatDreamDateHeading(group.dateKey)
                const groupMeta =
                  showBotHeader
                    ? `${group.botCount} 个数字伙伴 · ${group.stageCount} 个阶段`
                    : `${group.runCount} 次整理 · ${group.stageCount} 个阶段`
                return (
                  <section key={group.dateKey} className="fb-dream-date-group">
                    <div className="fb-dream-date-head">
                      <div className="fb-dream-date-title fb-num">
                        <span>{dateHeading.primary}</span>
                        {dateHeading.relative && (
                          <span className="fb-dream-date-rel">{dateHeading.relative}</span>
                        )}
                      </div>
                      <span className="fb-dream-date-meta fb-num">{groupMeta}</span>
                    </div>

                    <div className="fb-dream-date-runs">
                      {group.botClusters.map((cluster) =>
                        cluster.runs.map((run) => (
                          <DreamRunBlock
                            key={run.sessionId}
                            run={run}
                            bot={botsById.get(run.botId)}
                            showBotHeader={showBotHeader}
                            runtimes={runtimes}
                            models={models}
                            activeSessionId={activePreviewSessionId}
                            onSelectStage={handleSelectStage}
                            {...(onOpenFullSession ? { onOpenFullSession } : {})}
                            {...(onDeleteDreamSession ? { onDelete: onDeleteDreamSession } : {})}
                            onToast={onToast}
                          />
                        )),
                      )}
                    </div>
                  </section>
                )
              })}
            </div>
          )}
        </div>
      </section>
    </div>
  )
}
