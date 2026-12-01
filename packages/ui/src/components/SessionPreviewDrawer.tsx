import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Button,
  IconChevronDownOutlineRegular,
  IconChevronRightOutlineRegular,
  IconCloseOutlineRegular,
  IconCodeOutlineRegular,
  IconCopyOutlineRegular,
  IconRefreshOutlineRegular,
  IconRightUpOutlineRegular,
  IconThinkOutlineRegular,
  MarkdownText,
  StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { bridgeApi } from '../api.js'
import { formatDuration } from '../state.js'
import type {
  ModelGroup,
  RuntimeOption,
  SessionPreviewItem,
  SessionPreviewPayload,
} from '../types.js'
import {
  formatCompactTokens,
  groupPreviewTimeline,
  summarizeToolCallPreview,
  type DreamStageEntry,
  type PreviewTimelineBlock,
} from '../views/dreaming-history-model.js'
import { resolveModelDisplayName, resolveRuntimeDisplayName } from './options.js'

const MAX_PREVIEW_CACHE = 24
const LONG_PROMPT_COLLAPSE_THRESHOLD = 360

const PREVIEW_MARKDOWN_LABELS = {
  code: { copyLabel: '复制', copiedLabel: '已复制' },
  footnotes: '脚注',
} as const

const previewCache = new Map<string, SessionPreviewPayload>()

function getCachedPreview(sessionId: string): SessionPreviewPayload | undefined {
  const hit = previewCache.get(sessionId)
  if (!hit) return undefined
  // Refresh LRU order.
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

function formatPrettyJsonOrText(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2)
    } catch {
      return trimmed
    }
  }
  return trimmed
}

function ToolCallRow({
  item,
  forceOpen,
}: {
  readonly item: SessionPreviewItem
  readonly forceOpen?: boolean
}) {
  const [open, setOpen] = useState(false)
  const tool = item.tool
  if (!tool) return null
  const isOpen = forceOpen ? true : open
  const preview = summarizeToolCallPreview(tool)
  const hasDetail = Boolean(tool.arguments.trim() || tool.result?.trim() || tool.errorMessage)

  return (
    <div className="fb-sp-tool" data-error={tool.isError ? '' : undefined}>
      <button
        type="button"
        className="fb-sp-tool-head"
        disabled={!hasDetail}
        aria-expanded={hasDetail ? isOpen : undefined}
        onClick={() => hasDetail && setOpen((v) => !v)}
      >
        <span className="fb-sp-tool-chevron" aria-hidden="true">
          {hasDetail ? (
            isOpen ? (
              <IconChevronDownOutlineRegular size={12} />
            ) : (
              <IconChevronRightOutlineRegular size={12} />
            )
          ) : (
            <IconCodeOutlineRegular size={12} />
          )}
        </span>
        <span className="fb-sp-tool-name fb-mono">{tool.name}</span>
        {preview && (
          <span className="fb-sp-tool-preview fb-mono" title={preview}>
            {preview}
          </span>
        )}
        {tool.isError && <span className="fb-sp-tool-err-badge">失败</span>}
      </button>
      {isOpen && hasDetail && (
        <div className="fb-sp-tool-detail">
          {tool.arguments.trim() && (
            <div className="fb-sp-tool-sec">
              <div className="fb-sp-tool-sec-label">参数</div>
              <pre className="fb-sp-pre fb-mono">{formatPrettyJsonOrText(tool.arguments)}</pre>
            </div>
          )}
          {(tool.result?.trim() || tool.errorMessage) && (
            <div className="fb-sp-tool-sec">
              <div className="fb-sp-tool-sec-label">{tool.isError ? '错误输出' : '返回结果'}</div>
              <pre className="fb-sp-pre fb-mono" data-error={tool.isError ? '' : undefined}>
                {tool.result?.trim() || tool.errorMessage}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function ReasoningBlock({
  text,
  defaultOpen = false,
}: {
  readonly text: string
  readonly defaultOpen?: boolean
}) {
  const [open, setOpen] = useState(defaultOpen)
  useEffect(() => {
    setOpen(defaultOpen)
  }, [defaultOpen])
  return (
    <div className="fb-sp-reasoning">
      <button
        type="button"
        className="fb-sp-disclosure-btn"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <IconThinkOutlineRegular size={13} />
        <span>思考过程</span>
        <span className="fb-sp-muted fb-num">{text.length} 字</span>
        <span className="fb-sp-disclosure-caret" aria-hidden="true">
          {open ? <IconChevronDownOutlineRegular size={12} /> : <IconChevronRightOutlineRegular size={12} />}
        </span>
      </button>
      {open && <div className="fb-sp-reasoning-body">{text}</div>}
    </div>
  )
}

function TrajectoryGroupBlock({
  block,
  expandAll,
}: {
  readonly block: Extract<PreviewTimelineBlock, { kind: 'trajectory' }>
  readonly expandAll: boolean
}) {
  const autoOpen = block.items.length <= 2
  const [open, setOpen] = useState(autoOpen || expandAll)

  useEffect(() => {
    setOpen(expandAll || autoOpen)
  }, [expandAll, autoOpen])

  const summaryParts = [
    block.toolCount > 0 ? `${block.toolCount} 次工具调用` : null,
    block.reasoningCount > 0 ? `${block.reasoningCount} 段思考` : null,
    block.errorCount > 0 ? `${block.errorCount} 次失败` : null,
  ].filter(Boolean)

  return (
    <div className="fb-sp-traj" data-open={open ? '' : undefined}>
      <button
        type="button"
        className="fb-sp-traj-head"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="fb-sp-traj-caret" aria-hidden="true">
          {open ? <IconChevronDownOutlineRegular size={12} /> : <IconChevronRightOutlineRegular size={12} />}
        </span>
        <span className="fb-sp-traj-label">执行过程</span>
        <span className="fb-sp-traj-meta fb-num">{summaryParts.join(' · ')}</span>
      </button>
      {open && (
        <div className="fb-sp-traj-list">
          {block.items.map((it) =>
            it.kind === 'tool' ? (
              <ToolCallRow key={it.id} item={it} />
            ) : it.reasoning ? (
              <ReasoningBlock key={it.id} text={it.reasoning} defaultOpen={expandAll} />
            ) : null,
          )}
        </div>
      )}
    </div>
  )
}

function UserMessageBlock({ item }: { readonly item: SessionPreviewItem }) {
  const text = item.text ?? ''
  const isLong = text.length > LONG_PROMPT_COLLAPSE_THRESHOLD
  const [expanded, setExpanded] = useState(!isLong)
  const firstLine = useMemo(() => {
    const clean = text
      .split('\n')
      .map((l) =>
        l
          .replace(/<\/?[a-zA-Z][\w:-]*(?:\s[^>]*)?>/g, '')
          .replace(/^#+\s*/, '')
          .replace(/^[-*•]\s*/, '')
          .replace(/\*\*([^*]+)\*\*/g, '$1')
          .replace(/`([^`]+)`/g, '$1')
          .trim(),
      )
      .find((l) => l.length > 0)
    return clean ? clean.slice(0, 96) : '点击展开查看完整指令'
  }, [text])

  if (!isLong) {
    return (
      <div className="fb-sp-user-bubble" data-synthetic={item.synthetic ? '' : undefined}>
        <div className="fb-sp-user-label">{item.synthetic ? '上下文注入' : '用户输入'}</div>
        <div className="fb-sp-user-text">{text}</div>
      </div>
    )
  }

  return (
    <div className="fb-sp-prompt" data-open={expanded ? '' : undefined}>
      <button
        type="button"
        className="fb-sp-prompt-head"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
      >
        <span className="fb-sp-traj-caret" aria-hidden="true">
          {expanded ? <IconChevronDownOutlineRegular size={12} /> : <IconChevronRightOutlineRegular size={12} />}
        </span>
        <span className="fb-sp-prompt-tag">{item.synthetic ? '上下文注入' : '任务指令'}</span>
        <span className="fb-sp-prompt-excerpt" title={firstLine}>
          {firstLine}
        </span>
        <span className="fb-sp-muted fb-num">{text.length} 字</span>
      </button>
      {expanded && <pre className="fb-sp-prompt-body">{text}</pre>}
    </div>
  )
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
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const abortRef = useRef<AbortController | null>(null)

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

  const blocks = useMemo(() => (preview?.found ? groupPreviewTimeline(preview.items) : []), [preview])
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

  return (
    <>
      <div className="fb-sp-scrim" aria-hidden="true" onClick={onClose} />
      <aside
        className="fb-sp-drawer"
        role="complementary"
        aria-label={`会话记录预览：${headingTitle}`}
      >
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
              <button
                type="button"
                className="fb-mem-tool-btn"
                title="在完整会话页中打开此会话"
                onClick={() => onOpenFullSession(sessionId)}
              >
                <span>会话页打开</span>
                <IconRightUpOutlineRegular size={12} />
              </button>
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
            <div className="fb-sp-state">该会话暂无可预览的对话内容</div>
          ) : (
            <div className="fb-sp-stream">
              {blocks.map((block) => {
                if (block.kind === 'user') {
                  return <UserMessageBlock key={block.item.id} item={block.item} />
                }
                if (block.kind === 'trajectory') {
                  return (
                    <TrajectoryGroupBlock key={block.id} block={block} expandAll={expandAll} />
                  )
                }
                if (block.kind === 'status') {
                  return (
                    <div
                      key={block.item.id}
                      className="fb-sp-status"
                      data-tone={block.item.statusTone ?? 'info'}
                    >
                      {block.item.statusLabel}
                    </div>
                  )
                }
                const it = block.item
                return (
                  <div key={it.id} className="fb-sp-assistant">
                    {it.reasoning && <ReasoningBlock text={it.reasoning} defaultOpen={expandAll} />}
                    {it.text && (
                      <div className="fb-sp-markdown">
                        <MarkdownText
                          text={it.text}
                          labels={PREVIEW_MARKDOWN_LABELS}
                          variant="compact"
                        />
                      </div>
                    )}
                    {it.interrupted && <div className="fb-sp-interrupted">此回复在生成过程中被中断</div>}
                  </div>
                )
              })}
              {preview?.truncated && (
                <div className="fb-sp-truncated">
                  <span>记录较长，当前仅预览前 {preview.totalEvents} 条事件。</span>
                  {onOpenFullSession && (
                    <button
                      type="button"
                      className="fb-mem-foot-action"
                      onClick={() => onOpenFullSession(sessionId)}
                    >
                      <span>在完整会话页查看全部</span>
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
