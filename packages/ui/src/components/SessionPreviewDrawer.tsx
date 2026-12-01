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
  IconChevronRightOutlineRegular,
  IconCloseOutlineRegular,
  IconCopyOutlineRegular,
  IconRefreshOutlineRegular,
  IconRightUpOutlineRegular,
  StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { bridgeApi } from '../api.js'
import { formatDuration } from '../state.js'
import type {
  ModelGroup,
  RuntimeOption,
  SessionPreviewPayload,
} from '../types.js'
import {
  formatCompactTokens,
  groupPreviewTimeline,
  type DreamStageEntry,
} from '../views/dreaming-history-model.js'
import { resolveModelDisplayName, resolveRuntimeDisplayName } from './options.js'
import {
  clampDrawerWidth,
  computeDefaultDrawerWidth,
  readPersistedDrawerWidth,
  writePersistedDrawerWidth,
} from './session-preview-width.js'
import {
  AssistantMessageBlock,
  TurnProcessGroupBlock,
  UserInputMessageRow,
} from './SessionPreviewItems.js'

const MAX_PREVIEW_CACHE = 24
const KEYBOARD_RESIZE_STEP = 32

const previewCache = new Map<string, SessionPreviewPayload>()

function getCachedPreview(sessionId: string): SessionPreviewPayload | undefined {
  const hit = previewCache.get(sessionId)
  if (!hit) return undefined
  previewCache.delete(sessionId)
  previewCache.set(sessionId, hit)
  return hit
}

function setCachedPreview(sessionId: string, payload: SessionPreviewPayload): void {
  if (payload.live) return
  if (previewCache.has(sessionId)) previewCache.delete(sessionId)
  previewCache.set(sessionId, payload)
  if (previewCache.size > MAX_PREVIEW_CACHE) {
    const oldest = previewCache.keys().next().value
    if (oldest !== undefined) previewCache.delete(oldest)
  }
}

export interface SessionPreviewTarget {
  readonly sessionId: string
  readonly eyebrow?: string
  readonly title?: string
  readonly stages?: readonly DreamStageEntry[]
  readonly defaultExpandProcess?: boolean
}

export function SessionPreviewDrawer({
  target,
  runtimes = [],
  models = [],
  onClose,
  onSelectSessionId,
  onOpenFullSession,
  onToast,
}: {
  readonly target: SessionPreviewTarget | null
  readonly runtimes?: readonly RuntimeOption[]
  readonly models?: readonly ModelGroup[]
  readonly onClose: () => void
  readonly onSelectSessionId?: (sessionId: string) => void
  readonly onOpenFullSession?: (sessionId: string) => void
  readonly onToast?: (text: string, ok?: boolean) => void
}) {
  const sessionId = target?.sessionId ?? ''
  const [preview, setPreview] = useState<SessionPreviewPayload | null>(() =>
    sessionId ? (getCachedPreview(sessionId) ?? null) : null,
  )
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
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
  const dragCleanupRef = useRef<(() => void) | null>(null)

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

  const fetchPreview = useCallback(async (sid: string, force = false) => {
    abortRef.current?.abort()
    if (!sid) {
      setPreview(null)
      setLoading(false)
      setError('')
      return
    }
    if (!force) {
      const cached = getCachedPreview(sid)
      if (cached) {
        setPreview(cached)
        setLoading(false)
        setError('')
        return
      }
    }
    const controller = new AbortController()
    abortRef.current = controller
    setLoading(true)
    setError('')
    try {
      const data = await bridgeApi.sessionPreview(sid, { signal: controller.signal })
      if (controller.signal.aborted) return
      setCachedPreview(sid, data)
      setPreview(data)
    } catch (err) {
      if (controller.signal.aborted) return
      setError(err instanceof Error ? err.message : String(err))
      setPreview(null)
    } finally {
      if (!controller.signal.aborted) setLoading(false)
    }
  }, [])

  useEffect(() => {
    setExpandAll(Boolean(target?.defaultExpandProcess))
    if (!sessionId) {
      abortRef.current?.abort()
      setPreview(null)
      setError('')
      setLoading(false)
      return
    }
    void fetchPreview(sessionId, false)
    if (bodyRef.current) bodyRef.current.scrollTop = 0
    return () => {
      abortRef.current?.abort()
    }
  }, [sessionId, target?.defaultExpandProcess, fetchPreview])

  useEffect(() => {
    if (!target) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [target, onClose])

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
        if (persist) {
          writePersistedDrawerWidth(latestWidth)
        }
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

  const blocks = useMemo(() => (preview?.found ? groupPreviewTimeline(preview.items) : []), [preview])
  const hasAssistantReply = useMemo(
    () => blocks.some((b) => b.kind === 'assistant' && Boolean(b.item.text)),
    [blocks],
  )
  const hasTrajectory = useMemo(
    () =>
      blocks.some(
        (b) => b.kind === 'trajectory' || (b.kind === 'assistant' && Boolean(b.item.reasoning)),
      ),
    [blocks],
  )

  if (!target) return null

  const activeStage = target.stages?.find((st) => st.sessionId === sessionId)
  const headingTitle = activeStage?.label || target.title || preview?.title || '会话预览'
  const runtimeLabel = preview?.agentPreset
    ? resolveRuntimeDisplayName(preview.agentPreset, runtimes)
    : ''
  const modelLabel = preview?.model
    ? resolveModelDisplayName(preview.agentPreset ?? '', preview.model, runtimes, models) || preview.model
    : ''
  const durationMs = activeStage?.durationMs || preview?.stats.durationMs || 0
  const tokenText = preview?.stats.totalTokens ? `${formatCompactTokens(preview.stats.totalTokens)} tokens` : ''

  const metaParts = [
    runtimeLabel && modelLabel ? `${runtimeLabel} · ${modelLabel}` : modelLabel || runtimeLabel || null,
    durationMs > 0 ? formatDuration(durationMs) : null,
    preview?.found && preview.stats.toolCalls > 0
      ? preview.stats.toolErrors > 0
        ? `${preview.stats.toolCalls} 次工具（${preview.stats.toolErrors} 失败）`
        : `${preview.stats.toolCalls} 次工具`
      : null,
    tokenText || null,
  ].filter(Boolean)

  const handleCopyId = () => {
    void navigator.clipboard
      ?.writeText(sessionId)
      .then(() => onToast?.('已复制会话 ID', true))
      .catch(() => onToast?.('复制失败，请手动复制', false))
  }

  const handleOpenFullSession = () => {
    if (!onOpenFullSession) return
    onClose()
    onOpenFullSession(sessionId)
  }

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
        aria-label={`会话记录预览：${headingTitle}`}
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
            {target.eyebrow && <div className="fb-sp-eyebrow">{target.eyebrow}</div>}
            <div className="fb-sp-title-row">
              {preview?.live && <StateDot state="ongoing" />}
              <h3 className="fb-sp-title" title={headingTitle}>
                {headingTitle}
              </h3>
            </div>
          </div>
          <div className="fb-sp-head-actions">
            {onOpenFullSession && (
              <Button
                size="sm"
                variant="outline"
                icon={<IconRightUpOutlineRegular size={13} />}
                onClick={handleOpenFullSession}
              >
                打开原会话
              </Button>
            )}
            <button
              type="button"
              className="fb-mem-tool-btn fb-sp-icon-btn"
              title="刷新会话记录"
              aria-label="刷新会话记录"
              disabled={loading}
              onClick={() => void fetchPreview(sessionId, true)}
            >
              <IconRefreshOutlineRegular size={13} />
            </button>
            <button
              type="button"
              className="fb-mem-tool-btn fb-sp-icon-btn"
              title={`复制会话 ID：${sessionId}`}
              aria-label="复制会话 ID"
              onClick={handleCopyId}
            >
              <IconCopyOutlineRegular size={13} />
            </button>
            <button
              type="button"
              className="fb-mem-tool-btn fb-sp-icon-btn"
              aria-label="关闭会话预览"
              onClick={onClose}
            >
              <IconCloseOutlineRegular size={14} />
            </button>
          </div>
        </div>

        {target.stages && target.stages.length > 1 && onSelectSessionId && (
          <div className="fb-sp-stages" role="tablist" aria-label="Dreaming 阶段切换">
            {target.stages.map((st, idx) => {
              const selected = st.sessionId === sessionId
              return (
                <button
                  key={`${st.sessionId}-${idx}`}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className="fb-sp-stage-pill"
                  data-stage={st.stage}
                  title={`${st.label}${st.durationMs > 0 ? ` · ${formatDuration(st.durationMs)}` : ''}`}
                  onClick={() => onSelectSessionId(st.sessionId)}
                >
                  <span className="fb-dream-stage-dot" data-stage={st.stage} aria-hidden="true" />
                  <span>{st.shortLabel}</span>
                  {st.durationMs > 0 && (
                    <span className="fb-sp-stage-dur fb-num">{formatDuration(st.durationMs)}</span>
                  )}
                </button>
              )
            })}
          </div>
        )}

        {(metaParts.length > 0 || hasTrajectory) && (
          <div className="fb-sp-meta-bar">
            <div className="fb-sp-meta-text fb-num">{metaParts.join(' · ')}</div>
            {hasTrajectory && (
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

        <div className="fb-sp-body" ref={bodyRef}>
          {loading && !preview ? (
            <div className="fb-sp-state">正在读取会话记录…</div>
          ) : error ? (
            <div className="fb-sp-state">
              <div>读取会话记录失败：{error}</div>
              <Button size="sm" variant="outline" onClick={() => void fetchPreview(sessionId, true)}>
                重试
              </Button>
            </div>
          ) : preview && !preview.found ? (
            <div className="fb-sp-state">
              <div>未找到该会话的历史记录（可能已被清理或尚未落盘）</div>
            </div>
          ) : preview && blocks.length === 0 ? (
            <div className="fb-sp-state">
              <div>该会话暂无可预览的对话内容</div>
              {onOpenFullSession && (
                <Button
                  size="sm"
                  variant="outline"
                  icon={<IconRightUpOutlineRegular size={13} />}
                  onClick={handleOpenFullSession}
                >
                  打开原会话
                </Button>
              )}
            </div>
          ) : (
            <div className="fb-sp-stream">
              {blocks.map((block) => {
                if (block.kind === 'user') {
                  return <UserInputMessageRow key={`${sessionId}:${block.item.id}`} item={block.item} />
                }
                if (block.kind === 'trajectory') {
                  return (
                    <TurnProcessGroupBlock
                      key={`${sessionId}:${block.id}`}
                      block={block}
                      expandAll={expandAll}
                      defaultOpen={!hasAssistantReply}
                    />
                  )
                }
                if (block.kind === 'status') {
                  return (
                    <div
                      key={`${sessionId}:${block.item.id}`}
                      className="fb-sp-status"
                      data-tone={block.item.statusTone ?? 'info'}
                    >
                      {block.item.statusLabel}
                    </div>
                  )
                }
                return (
                  <AssistantMessageBlock
                    key={`${sessionId}:${block.item.id}`}
                    item={block.item}
                    expandAll={expandAll}
                  />
                )
              })}
              {preview?.truncated && (
                <div className="fb-sp-truncated">
                  <span>记录较长，当前仅预览前 {preview.totalEvents} 条事件。</span>
                  {onOpenFullSession && (
                    <button
                      type="button"
                      className="fb-mem-foot-action"
                      onClick={handleOpenFullSession}
                    >
                      <span>打开原会话查看全部</span>
                      <IconChevronRightOutlineRegular size={12} />
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </aside>
    </>
  )
}
