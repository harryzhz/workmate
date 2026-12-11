import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import {
  Button,
  IconCloseOutlineRegular,
  IconCopyOutlineRegular,
  IconRefreshOutlineRegular,
  IconRightUpOutlineRegular,
  StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { bridgeApi } from '../api.js'
import { formatDuration } from '../state.js'
import type {
  CollabTaskDetail,
  CollabTaskParticipantSummary,
  ModelGroup,
  RuntimeOption,
  SessionPreviewPayload,
} from '../types.js'
import {
  buildCollabTaskTimeline,
  chunkSessionIds,
  collectUniqueTaskAvatars,
  filterCollabTimelineEntries,
  MAX_BATCH_PREVIEW_SIZE,
} from '../views/collab-task-timeline-model.js'
import { formatCompactTokens } from '../views/dreaming-history-model.js'
import { startVisibilityAwarePolling } from '../visibility-poll.js'
import { Avatar, FilterTabs } from './fields.js'
import { resolveModelDisplayName, resolveRuntimeDisplayName } from './options.js'
import {
  getCachedSessionPreview,
  setCachedSessionPreview,
} from './session-preview-cache.js'
import {
  clampDrawerWidth,
  computeDefaultDrawerWidth,
  readPersistedDrawerWidth,
  writePersistedDrawerWidth,
} from './session-preview-width.js'
import {
  CollabEventDivider,
  CollabNestedAskBlock,
  CollabSingleMemberStream,
  CollabTurnBlockView,
} from './CollabTaskTimelineItems.js'

type DrawerViewMode = 'timeline' | 'member'

const KEYBOARD_RESIZE_STEP = 32
const LIVE_POLL_INTERVAL_MS = 3500

function collectParticipantSessionIds(detail: CollabTaskDetail): string[] {
  const ids = new Set<string>()
  for (const p of detail.participants) {
    if (p.sessionId) ids.add(p.sessionId)
  }
  for (const ask of detail.activeAsks) {
    if (ask.ephemeralSessionId) ids.add(ask.ephemeralSessionId)
  }
  return [...ids]
}

function hydrateCachedPreviews(
  sessionIds: readonly string[],
): Record<string, SessionPreviewPayload> {
  const out: Record<string, SessionPreviewPayload> = {}
  for (const sid of sessionIds) {
    const cached = getCachedSessionPreview(sid)
    if (cached) out[sid] = cached
  }
  return out
}

function resolveMemberTabLabel(
  participant: CollabTaskParticipantSummary,
  sameBotCount: number,
  ordinal: number,
): string {
  const prefix = participant.roleKind === 'peer_ask' ? '问询 · ' : ''
  const suffix = sameBotCount > 1 && participant.roleKind !== 'peer_ask' ? ` #${ordinal}` : ''
  return `${prefix}${participant.botName}${suffix}`
}

export function CollabTaskDrawer({
  taskKey,
  runtimes = [],
  models = [],
  onClose,
  onOpenFullSession,
  onToast,
}: {
  readonly taskKey: string | null
  readonly runtimes?: readonly RuntimeOption[]
  readonly models?: readonly ModelGroup[]
  readonly onClose: () => void
  readonly onOpenFullSession?: (sessionId: string) => void
  readonly onToast?: (text: string, ok?: boolean) => void
}) {
  const [detail, setDetail] = useState<CollabTaskDetail | null>(null)
  const [previews, setPreviews] = useState<Record<string, SessionPreviewPayload>>({})
  const [loadingDetail, setLoadingDetail] = useState(false)
  const [loadingPreviews, setLoadingPreviews] = useState(false)
  const [error, setError] = useState('')
  const [viewMode, setViewMode] = useState<DrawerViewMode>('timeline')
  const [selectedBotId, setSelectedBotId] = useState('')
  const [selectedSessionId, setSelectedSessionId] = useState('')
  const [expandAll, setExpandAll] = useState(false)

  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1440,
  )
  const [customWidth, setCustomWidth] = useState<number | null>(() =>
    readPersistedDrawerWidth(typeof window !== 'undefined' ? window.innerWidth : 1440),
  )
  const [resizing, setResizing] = useState(false)

  const drawerRef = useRef<HTMLElement | null>(null)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const pollAbortRef = useRef<AbortController | null>(null)
  const previewsRef = useRef<Record<string, SessionPreviewPayload>>({})
  const dragCleanupRef = useRef<(() => void) | null>(null)

  previewsRef.current = previews

  const effectiveWidth = useMemo(
    () =>
      customWidth !== null
        ? clampDrawerWidth(customWidth, viewportWidth)
        : computeDefaultDrawerWidth(viewportWidth),
    [customWidth, viewportWidth],
  )

  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.()
      dragCleanupRef.current = null
    }
  }, [])

  const fetchBatchForIds = useCallback(
    async (sessionIds: readonly string[], signal: AbortSignal): Promise<void> => {
      const chunks = chunkSessionIds(sessionIds, MAX_BATCH_PREVIEW_SIZE)
      if (chunks.length === 0) return
      const fetched: Record<string, SessionPreviewPayload> = {}
      for (const chunk of chunks) {
        if (signal.aborted) return
        const res = await bridgeApi.batchSessionPreview(chunk, { signal })
        if (signal.aborted) return
        for (const [sid, payload] of Object.entries(res)) {
          setCachedSessionPreview(sid, payload)
          fetched[sid] = payload
        }
      }
      if (signal.aborted || Object.keys(fetched).length === 0) return
      setPreviews((prev) => ({ ...prev, ...fetched }))
    },
    [],
  )

  const loadTask = useCallback(
    async (key: string, force = false) => {
      abortRef.current?.abort()
      pollAbortRef.current?.abort()
      if (!key) {
        setDetail(null)
        setPreviews({})
        setError('')
        setLoadingDetail(false)
        setLoadingPreviews(false)
        return
      }
      const controller = new AbortController()
      abortRef.current = controller
      setLoadingDetail(true)
      setError('')

      try {
        const nextDetail = await bridgeApi.collabTaskDetail(key, { signal: controller.signal })
        if (controller.signal.aborted) return
        setDetail(nextDetail)
        setLoadingDetail(false)

        const allIds = collectParticipantSessionIds(nextDetail)
        const cachedMap = force ? {} : hydrateCachedPreviews(allIds)
        if (Object.keys(cachedMap).length > 0) {
          setPreviews((prev) => ({ ...prev, ...cachedMap }))
        }
        const liveIds = new Set(
          nextDetail.participants.filter((p) => p.live).map((p) => p.sessionId),
        )
        for (const ask of nextDetail.activeAsks) {
          if (ask.ephemeralSessionId) liveIds.add(ask.ephemeralSessionId)
        }
        const toFetch = force
          ? allIds
          : allIds.filter((sid) => !cachedMap[sid] || liveIds.has(sid))

        if (toFetch.length > 0) {
          setLoadingPreviews(true)
          try {
            await fetchBatchForIds(toFetch, controller.signal)
          } finally {
            if (!controller.signal.aborted) setLoadingPreviews(false)
          }
        }
      } catch (err) {
        if (controller.signal.aborted) return
        setError(err instanceof Error ? err.message : String(err))
        setLoadingDetail(false)
        setLoadingPreviews(false)
      }
    },
    [fetchBatchForIds],
  )

  useEffect(() => {
    setViewMode('timeline')
    setSelectedBotId('')
    setSelectedSessionId('')
    setExpandAll(false)
    setDetail(null)
    setPreviews({})
    setError('')
    if (!taskKey) {
      abortRef.current?.abort()
      pollAbortRef.current?.abort()
      return
    }
    void loadTask(taskKey, false)
    if (bodyRef.current) bodyRef.current.scrollTop = 0
    return () => {
      abortRef.current?.abort()
      pollAbortRef.current?.abort()
    }
  }, [taskKey, loadTask])

  // Incremental live polling: when open and running, refresh detail + ONLY live/new sessions.
  const isRunning = Boolean(taskKey && detail?.status === 'running')
  useEffect(() => {
    if (!taskKey || !isRunning) return
    const stop = startVisibilityAwarePolling({
      intervalMs: LIVE_POLL_INTERVAL_MS,
      onTick: () => {
        pollAbortRef.current?.abort()
        const controller = new AbortController()
        pollAbortRef.current = controller
        void (async () => {
          try {
            const nextDetail = await bridgeApi.collabTaskDetail(taskKey, {
              signal: controller.signal,
            })
            if (controller.signal.aborted) return
            setDetail(nextDetail)

            const knownPreviews = previewsRef.current
            const idsToRefresh = new Set<string>()
            for (const p of nextDetail.participants) {
              if (!p.sessionId) continue
              const cached = getCachedSessionPreview(p.sessionId)
              if (p.live) {
                idsToRefresh.add(p.sessionId)
              } else if (!knownPreviews[p.sessionId] && !cached) {
                idsToRefresh.add(p.sessionId)
              } else if (knownPreviews[p.sessionId]?.live) {
                // Transitioned from live -> finished: fetch once more to seal & cache final turn.
                idsToRefresh.add(p.sessionId)
              }
            }
            for (const ask of nextDetail.activeAsks) {
              if (ask.ephemeralSessionId) idsToRefresh.add(ask.ephemeralSessionId)
            }
            if (idsToRefresh.size > 0) {
              await fetchBatchForIds([...idsToRefresh], controller.signal)
            }
          } catch {
            // Keep last good snapshot on transient live poll errors.
          }
        })()
      },
    })
    return () => {
      stop()
      pollAbortRef.current?.abort()
    }
  }, [taskKey, isRunning, fetchBatchForIds])

  useEffect(() => {
    if (!taskKey) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [taskKey, onClose])

  const startResize = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return
      e.preventDefault()
      dragCleanupRef.current?.()

      const startX = e.clientX
      const startWidth = drawerRef.current?.getBoundingClientRect().width ?? effectiveWidth
      let latestWidth = startWidth
      const prevCursor = document.body.style.cursor
      const prevSelect = document.body.style.userSelect
      document.body.style.cursor = 'col-resize'
      document.body.style.userSelect = 'none'
      setResizing(true)

      const onPointerMove = (moveEv: PointerEvent) => {
        const next = clampDrawerWidth(startWidth + (startX - moveEv.clientX), window.innerWidth)
        latestWidth = next
        setCustomWidth(next)
      }

      const finish = (persist: boolean) => {
        window.removeEventListener('pointermove', onPointerMove)
        window.removeEventListener('pointerup', onPointerUp)
        window.removeEventListener('pointercancel', onPointerCancel)
        document.body.style.cursor = prevCursor
        document.body.style.userSelect = prevSelect
        dragCleanupRef.current = null
        setResizing(false)
        if (persist) writePersistedDrawerWidth(latestWidth)
      }

      const onPointerUp = () => finish(true)
      const onPointerCancel = () => finish(false)

      window.addEventListener('pointermove', onPointerMove)
      window.addEventListener('pointerup', onPointerUp)
      window.addEventListener('pointercancel', onPointerCancel)
      dragCleanupRef.current = () => finish(false)
    },
    [effectiveWidth],
  )

  const handleResizeDoubleClick = useCallback(() => {
    setCustomWidth(null)
    writePersistedDrawerWidth(null)
  }, [])

  const handleResizeKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      if (e.key === 'ArrowLeft') {
        e.preventDefault()
        const next = clampDrawerWidth(effectiveWidth + KEYBOARD_RESIZE_STEP, window.innerWidth)
        setCustomWidth(next)
        writePersistedDrawerWidth(next)
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        const next = clampDrawerWidth(effectiveWidth - KEYBOARD_RESIZE_STEP, window.innerWidth)
        setCustomWidth(next)
        writePersistedDrawerWidth(next)
      } else if (e.key === 'Home') {
        e.preventDefault()
        setCustomWidth(null)
        writePersistedDrawerWidth(null)
      }
    },
    [effectiveWidth],
  )

  const timeline = useMemo(
    () => (detail ? buildCollabTaskTimeline(detail, previews) : null),
    [detail, previews],
  )
  const visibleEntries = useMemo(
    () => (timeline ? filterCollabTimelineEntries(timeline.entries, selectedBotId) : []),
    [timeline, selectedBotId],
  )

  const turnsPerSession = useMemo(() => {
    const counts = new Map<string, number>()
    if (!timeline) return counts
    for (const entry of timeline.entries) {
      if (entry.kind === 'turn') {
        counts.set(entry.sessionId, (counts.get(entry.sessionId) ?? 0) + 1)
      }
    }
    return counts
  }, [timeline])

  const effectiveSelectedSessionId = useMemo(() => {
    if (!detail || detail.participants.length === 0) return ''
    if (selectedSessionId && detail.participants.some((p) => p.sessionId === selectedSessionId)) {
      return selectedSessionId
    }
    return detail.participants[0]!.sessionId
  }, [detail, selectedSessionId])

  const selectedParticipant = useMemo(
    () => detail?.participants.find((p) => p.sessionId === effectiveSelectedSessionId),
    [detail, effectiveSelectedSessionId],
  )

  const memberTabsMeta = useMemo(() => {
    if (!detail) return []
    const totalsByBot = new Map<string, number>()
    for (const p of detail.participants) {
      if (p.roleKind === 'peer_ask') continue
      totalsByBot.set(p.botId, (totalsByBot.get(p.botId) ?? 0) + 1)
    }
    const seenByBot = new Map<string, number>()
    return detail.participants.map((p) => {
      const ord = (seenByBot.get(p.botId) ?? 0) + 1
      if (p.roleKind !== 'peer_ask') seenByBot.set(p.botId, ord)
      return {
        participant: p,
        label: resolveMemberTabLabel(p, totalsByBot.get(p.botId) ?? 1, ord),
      }
    })
  }, [detail])

  if (!taskKey) return null

  const uniqueMemberCount = detail ? collectUniqueTaskAvatars(detail.participants).length : 0
  const eyebrowText = detail
    ? [detail.teamName, detail.chatName].filter((v, i, arr) => Boolean(v) && arr.indexOf(v) === i).join(' · ')
    : '协作任务'
  const headingTitle = detail?.title || '协作任务详情'
  const runningLabel =
    detail?.status === 'running'
      ? detail.runningBotNames.length > 0
        ? `${detail.runningBotNames.join('、')}执行中`
        : '执行中'
      : ''

  const hudParts = detail
    ? [
        uniqueMemberCount > 0 ? `${uniqueMemberCount} 位成员` : null,
        detail.handoffCount > 0 ? `${detail.handoffCount} 次交棒` : null,
        detail.askCount > 0 ? `${detail.askCount} 次问询` : null,
        detail.execDurationMs > 0 ? `执行 ${formatDuration(detail.execDurationMs)}` : null,
        detail.totalTokens > 0 ? `${formatCompactTokens(detail.totalTokens)} tokens` : null,
      ].filter(Boolean)
    : []

  const hudTooltip = detail
    ? [
        ...hudParts,
        detail.wallSpanMs > 0 ? `任务跨度 ${formatDuration(detail.wallSpanMs)}` : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : undefined

  const handleOpenSession = (sid: string) => {
    if (!onOpenFullSession) return
    onClose()
    onOpenFullSession(sid)
  }

  const handleCopySessionId = (sid: string) => {
    void navigator.clipboard
      ?.writeText(sid)
      .then(() => onToast?.('已复制会话 ID', true))
      .catch(() => onToast?.('复制失败，请手动复制', false))
  }

  const selectedPreview = effectiveSelectedSessionId
    ? previews[effectiveSelectedSessionId]
    : undefined
  const selectedMemberHasTrajectory = Boolean(
    selectedPreview?.found &&
      selectedPreview.items.some(
        (it) => it.kind === 'tool' || (it.kind === 'assistant' && Boolean(it.reasoning)),
      ),
  )
  const selectedRuntimeLabel = selectedParticipant?.agentPreset
    ? resolveRuntimeDisplayName(selectedParticipant.agentPreset, runtimes)
    : ''
  const selectedModelLabel =
    selectedParticipant?.model || selectedPreview?.model
      ? resolveModelDisplayName(
          selectedParticipant?.agentPreset ?? selectedPreview?.agentPreset ?? '',
          selectedParticipant?.model ?? selectedPreview?.model ?? '',
          runtimes,
          models,
        ) ||
        selectedParticipant?.model ||
        selectedPreview?.model ||
        ''
      : ''
  const selectedMemberMeta = selectedParticipant
    ? [
        selectedRuntimeLabel && selectedModelLabel
          ? `${selectedRuntimeLabel} · ${selectedModelLabel}`
          : selectedModelLabel || selectedRuntimeLabel || null,
        selectedParticipant.execDurationMs > 0
          ? `执行 ${formatDuration(selectedParticipant.execDurationMs)}`
          : null,
        selectedParticipant.totalTokens > 0
          ? `${formatCompactTokens(selectedParticipant.totalTokens)} tokens`
          : null,
      ].filter(Boolean)
    : []

  const drawerStyle = { width: `${effectiveWidth}px` } as CSSProperties

  return (
    <>
      <div className="fb-sp-scrim" aria-hidden="true" onClick={onClose} />
      <aside
        ref={drawerRef}
        className="fb-sp-drawer"
        style={drawerStyle}
        data-resizing={resizing ? '' : undefined}
        role="complementary"
        aria-label={`协作任务详情：${headingTitle}`}
      >
        <div
          className="fb-sp-resize-handle"
          role="separator"
          aria-orientation="vertical"
          aria-label="拖动左边缘调整抽屉宽度，双击恢复默认"
          aria-valuenow={effectiveWidth}
          tabIndex={0}
          title="拖动调整宽度（双击恢复默认）"
          onPointerDown={startResize}
          onDoubleClick={handleResizeDoubleClick}
          onKeyDown={handleResizeKeyDown}
        />

        <div className="fb-sp-header">
          <div className="fb-sp-head-left">
            <div className="fb-sp-eyebrow fb-ct-eyebrow">
              <span>{eyebrowText}</span>
              {runningLabel && (
                <span className="fb-ct-running-ind">
                  <StateDot state="ongoing" />
                  <span>{runningLabel}</span>
                </span>
              )}
            </div>
            <div className="fb-sp-title-row">
              <h3 className="fb-sp-title" title={headingTitle}>
                {headingTitle}
              </h3>
            </div>
          </div>
          <div className="fb-sp-head-actions">
            <button
              type="button"
              className="fb-mem-tool-btn fb-sp-icon-btn"
              title="刷新协作任务"
              aria-label="刷新协作任务"
              disabled={loadingDetail || loadingPreviews}
              onClick={() => void loadTask(taskKey, true)}
            >
              <IconRefreshOutlineRegular size={13} />
            </button>
            <button
              type="button"
              className="fb-mem-tool-btn fb-sp-icon-btn"
              aria-label="关闭协作任务详情"
              onClick={onClose}
            >
              <IconCloseOutlineRegular size={14} />
            </button>
          </div>
        </div>

        {detail && (
          <div className="fb-sp-meta-bar fb-ct-subbar">
            <div className="fb-sp-meta-text fb-num" title={hudTooltip}>
              {hudParts.join(' · ') || '协作任务'}
            </div>
            <FilterTabs<DrawerViewMode>
              label="协作任务阅读视角"
              value={viewMode}
              options={[
                { value: 'timeline', label: '全景时间线' },
                { value: 'member', label: '按成员切换', count: detail.participants.length },
              ]}
              onChange={setViewMode}
            />
          </div>
        )}

        {detail && viewMode === 'timeline' && timeline && (
          <div className="fb-ct-toolbar">
            <div className="fb-ct-member-filters" role="group" aria-label="按成员局部筛选">
              <button
                type="button"
                className="fb-ct-member-chip"
                aria-pressed={selectedBotId === ''}
                onClick={() => setSelectedBotId('')}
              >
                全部
              </button>
              {timeline.memberFacets.map((m) => (
                <button
                  key={m.botId}
                  type="button"
                  className="fb-ct-member-chip"
                  aria-pressed={selectedBotId === m.botId}
                  title={[
                    m.botName,
                    m.roleName,
                    m.turnCount > 0 ? `${m.turnCount} 轮` : null,
                    m.askCount > 0 ? `${m.askCount} 次问询` : null,
                    m.totalTokens > 0 ? `${formatCompactTokens(m.totalTokens)} tokens` : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                  onClick={() => setSelectedBotId((prev) => (prev === m.botId ? '' : m.botId))}
                >
                  <Avatar src={m.avatarUrl} name={m.botName} kind="bot" size="chip" />
                  <span>{m.botName}</span>
                  {m.live && <StateDot state="ongoing" />}
                </button>
              ))}
            </div>
            {timeline.hasTrajectory && (
              <button
                type="button"
                className="fb-sp-toggle-all"
                onClick={() => setExpandAll((v) => !v)}
              >
                {expandAll ? '收起过程' : '展开全部过程'}
              </button>
            )}
          </div>
        )}

        {detail && viewMode === 'member' && memberTabsMeta.length > 0 && (
          <>
            <div className="fb-sp-stages" role="tablist" aria-label="协作任务成员会话切换">
              {memberTabsMeta.map(({ participant: p, label }) => {
                const selected = p.sessionId === effectiveSelectedSessionId
                return (
                  <button
                    key={p.sessionId}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    className="fb-sp-stage-pill"
                    title={`${label}${p.roleName ? ` (${p.roleName})` : ''}${p.execDurationMs > 0 ? ` · ${formatDuration(p.execDurationMs)}` : ''}`}
                    onClick={() => setSelectedSessionId(p.sessionId)}
                  >
                    {p.live && <StateDot state="ongoing" />}
                    <span>{label}</span>
                    {p.execDurationMs > 0 && (
                      <span className="fb-sp-stage-dur fb-num">
                        {formatDuration(p.execDurationMs)}
                      </span>
                    )}
                  </button>
                )
              })}
            </div>
            {selectedParticipant && (
              <div className="fb-sp-meta-bar">
                <div className="fb-sp-meta-text fb-num">
                  {selectedMemberMeta.join(' · ') || selectedParticipant.botName}
                </div>
                <div className="fb-ct-member-ops">
                  {selectedMemberHasTrajectory && (
                    <button
                      type="button"
                      className="fb-sp-toggle-all"
                      onClick={() => setExpandAll((v) => !v)}
                    >
                      {expandAll ? '收起过程' : '展开全部过程'}
                    </button>
                  )}
                  {onOpenFullSession && (
                    <button
                      type="button"
                      className="fb-ct-inline-link"
                      onClick={() => handleOpenSession(selectedParticipant.sessionId)}
                    >
                      <span>打开原会话</span>
                      <IconRightUpOutlineRegular size={12} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="fb-mem-tool-btn fb-sp-icon-btn"
                    title={`复制会话 ID：${selectedParticipant.sessionId}`}
                    aria-label="复制成员会话 ID"
                    onClick={() => handleCopySessionId(selectedParticipant.sessionId)}
                  >
                    <IconCopyOutlineRegular size={12} />
                  </button>
                </div>
              </div>
            )}
          </>
        )}

        <div className="fb-sp-body" ref={bodyRef}>
          {loadingDetail && !detail ? (
            <div className="fb-sp-state">正在读取协作任务详情…</div>
          ) : error ? (
            <div className="fb-sp-state">
              <div>读取协作任务失败：{error}</div>
              <Button size="sm" variant="outline" onClick={() => void loadTask(taskKey, true)}>
                重试
              </Button>
            </div>
          ) : !detail ? (
            <div className="fb-sp-state">未找到该协作任务记录</div>
          ) : viewMode === 'timeline' ? (
            loadingPreviews && visibleEntries.length === 0 ? (
              <div className="fb-sp-state">正在加载成员会话时间线…</div>
            ) : visibleEntries.length === 0 ? (
              <div className="fb-sp-state">
                {selectedBotId ? '该成员在此任务中暂无可展示的轮次记录' : '该协作任务暂无可展示的会话轨迹'}
              </div>
            ) : (
              <div className="fb-sp-stream fb-ct-stream">
                {visibleEntries.map((entry) => {
                  if (entry.kind === 'turn') {
                    return (
                      <CollabTurnBlockView
                        key={entry.id}
                        turn={entry}
                        showTurnOrdinal={(turnsPerSession.get(entry.sessionId) ?? 1) > 1}
                        expandAll={expandAll}
                        onOpenFullSession={onOpenFullSession ? handleOpenSession : undefined}
                      />
                    )
                  }
                  if (entry.kind === 'event') {
                    return <CollabEventDivider key={entry.id} entry={entry} onToast={onToast} />
                  }
                  return (
                    <CollabNestedAskBlock
                      key={entry.id}
                      ask={entry.ask}
                      expandAll={expandAll}
                      standalone
                      onOpenFullSession={onOpenFullSession ? handleOpenSession : undefined}
                    />
                  )
                })}
                {loadingPreviews && (
                  <div className="fb-ct-loading-more">正在补充其余成员会话记录…</div>
                )}
              </div>
            )
          ) : (
            <CollabSingleMemberStream
              preview={selectedPreview}
              loading={loadingPreviews}
              expandAll={expandAll}
              onOpenFullSession={onOpenFullSession ? handleOpenSession : undefined}
            />
          )}
        </div>
      </aside>
    </>
  )
}
