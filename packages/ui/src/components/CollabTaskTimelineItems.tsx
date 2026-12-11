import { useMemo, useState } from 'react'
import {
  IconChevronDownOutlineRegular,
  IconChevronRightOutlineRegular,
  IconGlobeOutlineRegular,
  IconRightUpOutlineRegular,
  StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { formatDuration } from '../state.js'
import type { CollabTaskEventItem, SessionPreviewPayload } from '../types.js'
import {
  formatArtifactKindLabel,
  isHttpUrl,
  type CollabTimelineEventBlock,
  type CollabTimelineNestedAsk,
  type CollabTimelineTurnBlock,
} from '../views/collab-task-timeline-model.js'
import {
  formatCompactTokens,
  formatLocalClockTime,
  groupPreviewTimeline,
} from '../views/dreaming-history-model.js'
import {
  PEER_COLLAB_KIND_LABELS,
  PEER_COLLAB_MODE_LABELS,
  resolvePeerCollabStatusMeta,
} from '../views/PeerCollabPanel.js'
import { Avatar } from './fields.js'
import {
  AssistantMessageBlock,
  TurnProcessGroupBlock,
  UserInputMessageRow,
} from './SessionPreviewItems.js'

function ArtifactChips({
  artifacts,
  onToast,
}: {
  readonly artifacts?: CollabTaskEventItem['artifacts']
  readonly onToast?: (text: string, ok?: boolean) => void
}) {
  if (!artifacts || artifacts.length === 0) return null

  const copyValue = (val: string) => {
    void navigator.clipboard
      ?.writeText(val)
      .then(() => onToast?.('已复制产物引用', true))
      .catch(() => onToast?.('复制失败，请手动复制', false))
  }

  return (
    <div className="fb-ct-artifacts">
      {artifacts.map((art, idx) => {
        const kindLabel = formatArtifactKindLabel(art.kind)
        const text = art.label?.trim() || art.value.trim()
        const shortText = text.length > 44 ? `${text.slice(0, 42)}…` : text
        const showKindPrefix = !shortText.toLowerCase().startsWith(kindLabel.toLowerCase())
        if (isHttpUrl(art.value)) {
          return (
            <a
              key={`${art.kind}-${idx}-${art.value}`}
              className="fb-ct-artifact-chip"
              href={art.value.trim()}
              target="_blank"
              rel="noopener noreferrer"
              title={`${kindLabel}：${art.value}`}
            >
              {showKindPrefix && <span className="fb-ct-artifact-kind">{kindLabel}</span>}
              <span className="fb-ct-artifact-val">{shortText}</span>
              <IconRightUpOutlineRegular size={11} />
            </a>
          )
        }
        return (
          <button
            key={`${art.kind}-${idx}-${art.value}`}
            type="button"
            className="fb-ct-artifact-chip"
            title={`点击复制 ${kindLabel}：${art.value}`}
            onClick={() => copyValue(art.value)}
          >
            {showKindPrefix && <span className="fb-ct-artifact-kind">{kindLabel}</span>}
            <span className="fb-ct-artifact-val fb-mono">{shortText}</span>
          </button>
        )
      })}
    </div>
  )
}

export function CollabNestedAskBlock({
  ask,
  expandAll,
  standalone = false,
  onOpenFullSession,
}: {
  readonly ask: CollabTimelineNestedAsk
  readonly expandAll: boolean
  readonly standalone?: boolean
  readonly onOpenFullSession?: (sessionId: string) => void
}) {
  const [open, setOpen] = useState(false)
  const blocks = useMemo(
    () => (ask.preview?.found ? groupPreviewTimeline(ask.preview.items) : []),
    [ask.preview],
  )
  const statusMeta =
    ask.status === 'running'
      ? { label: '进行中', tone: 'info' as const }
      : ask.status !== 'ok'
        ? resolvePeerCollabStatusMeta(ask.status)
        : null

  const metaParts = [
    ask.durationMs && ask.durationMs > 0 ? formatDuration(ask.durationMs) : null,
    ask.tokens > 0 ? `${formatCompactTokens(ask.tokens)} tokens` : null,
  ].filter(Boolean)

  return (
    <div className="fb-ct-ask" data-standalone={standalone ? '' : undefined} data-open={open ? '' : undefined}>
      <button
        type="button"
        className="fb-ct-ask-toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="fb-ct-ask-caret" aria-hidden="true">
          {open ? <IconChevronDownOutlineRegular size={13} /> : <IconChevronRightOutlineRegular size={13} />}
        </span>
        {ask.live && <StateDot state="ongoing" />}
        <span className="fb-ct-ask-label">
          静默问询 · {ask.toBotName}
        </span>
        {ask.toRoleName && <span className="fb-ct-role-pill">{ask.toRoleName}</span>}
        {!open && ask.summary && (
          <span className="fb-ct-ask-summary" title={ask.summary}>
            {ask.summary}
          </span>
        )}
        <span className="fb-ct-ask-right fb-num">
          {metaParts.length > 0 && <span>{metaParts.join(' · ')}</span>}
          {statusMeta && (
            <span className="fb-ct-ask-status" data-tone={statusMeta.tone}>
              {statusMeta.label}
            </span>
          )}
        </span>
      </button>

      {open && (
        <div className="fb-ct-ask-body">
          {blocks.length > 0 ? (
            <div className="fb-ct-ask-stream">
              {blocks.map((block) => {
                if (block.kind === 'user') {
                  return <UserInputMessageRow key={block.item.id} item={block.item} />
                }
                if (block.kind === 'trajectory') {
                  return (
                    <TurnProcessGroupBlock
                      key={block.id}
                      block={block}
                      expandAll={expandAll}
                    />
                  )
                }
                if (block.kind === 'assistant') {
                  return (
                    <AssistantMessageBlock
                      key={block.item.id}
                      item={block.item}
                      expandAll={expandAll}
                    />
                  )
                }
                return (
                  <div
                    key={block.item.id}
                    className="fb-sp-status"
                    data-tone={block.item.statusTone ?? 'info'}
                  >
                    {block.item.statusLabel}
                  </div>
                )
              })}
            </div>
          ) : (
            <div className="fb-ct-ask-fallback">
              {ask.live ? '正在等待伙伴回复…' : ask.summary || '该次问询未保留详细轨迹'}
            </div>
          )}

          {ask.sessionId && onOpenFullSession && (
            <div className="fb-ct-ask-foot">
              <button
                type="button"
                className="fb-ct-inline-link"
                onClick={() => onOpenFullSession(ask.sessionId!)}
              >
                <span>打开问询原会话</span>
                <IconRightUpOutlineRegular size={12} />
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export function CollabEventDivider({
  entry,
  onToast,
}: {
  readonly entry: CollabTimelineEventBlock
  readonly onToast?: (text: string, ok?: boolean) => void
}) {
  const { event: ev, fromName, toName, isCrossHostDegraded } = entry
  const kindLabel = PEER_COLLAB_KIND_LABELS[ev.kind] ?? ev.kind
  const modeLabel = PEER_COLLAB_MODE_LABELS[ev.mode] ?? ev.mode
  const routeLabel = toName && toName !== fromName ? `${fromName} → ${toName}` : fromName
  const clock = formatLocalClockTime(ev.createdAtMs)
  const statusMeta = ev.status !== 'ok' ? resolvePeerCollabStatusMeta(ev.status) : null

  if (isCrossHostDegraded) {
    return (
      <div className="fb-ct-cross-host">
        <div className="fb-ct-cross-head">
          <span className="fb-ct-cross-icon" aria-hidden="true">
            <IconGlobeOutlineRegular size={13} />
          </span>
          <span className="fb-ct-cross-title">
            跨机交棒 · {routeLabel}
          </span>
          <span className="fb-ct-cross-badge">跨机伙伴</span>
          {clock && <span className="fb-ct-time fb-num">{clock}</span>}
        </div>
        {ev.summary.trim() && <div className="fb-ct-cross-summary">{ev.summary.trim()}</div>}
        <ArtifactChips artifacts={ev.artifacts} onToast={onToast} />
      </div>
    )
  }

  return (
    <div className="fb-ct-event" data-kind={ev.kind}>
      <div className="fb-ct-event-line">
        <span className="fb-ct-event-rule" aria-hidden="true" />
        <span className="fb-ct-event-pill">
          <span className="fb-ct-event-action">
            {modeLabel}
            {kindLabel}
          </span>
          <span className="fb-ct-event-sep" aria-hidden="true">
            ·
          </span>
          <span className="fb-ct-event-route">{routeLabel}</span>
          {statusMeta && (
            <span className="fb-ct-ask-status" data-tone={statusMeta.tone}>
              {statusMeta.label}
            </span>
          )}
          {clock && <span className="fb-ct-event-time fb-num">{clock}</span>}
        </span>
        <span className="fb-ct-event-rule" aria-hidden="true" />
      </div>
      {ev.summary.trim() && (
        <div className="fb-ct-event-summary" title={ev.summary.trim()}>
          {ev.summary.trim()}
        </div>
      )}
      <ArtifactChips artifacts={ev.artifacts} onToast={onToast} />
    </div>
  )
}

export function CollabTurnBlockView({
  turn,
  showTurnOrdinal,
  expandAll,
  onOpenFullSession,
}: {
  readonly turn: CollabTimelineTurnBlock
  readonly showTurnOrdinal: boolean
  readonly expandAll: boolean
  readonly onOpenFullSession?: (sessionId: string) => void
}) {
  const clock = formatLocalClockTime(turn.startTimeMs)
  const metaParts = [
    showTurnOrdinal ? `第 ${turn.turnIndex} 轮` : null,
    clock || null,
    turn.durationMs > 0 ? formatDuration(turn.durationMs) : null,
    turn.tokens > 0 ? `${formatCompactTokens(turn.tokens)} tokens` : null,
  ].filter(Boolean)

  return (
    <article className="fb-ct-turn" data-live={turn.live ? '' : undefined}>
      <header className="fb-ct-turn-head">
        <div className="fb-ct-turn-who">
          <Avatar src={turn.avatarUrl} name={turn.botName} kind="bot" size="chip" />
          <span className="fb-ct-turn-name">{turn.botName}</span>
          {turn.roleName && <span className="fb-ct-role-pill">{turn.roleName}</span>}
          {turn.live && <StateDot state="ongoing" />}
          {metaParts.length > 0 && (
            <span className="fb-ct-turn-meta fb-num">{metaParts.join(' · ')}</span>
          )}
        </div>
        {onOpenFullSession && (
          <button
            type="button"
            className="fb-ct-open-icon"
            title="打开原会话"
            aria-label={`打开 ${turn.botName} 的原会话`}
            onClick={() => onOpenFullSession(turn.sessionId)}
          >
            <IconRightUpOutlineRegular size={13} />
          </button>
        )}
      </header>

      {turn.chatScopeWindowFallback && (
        <div className="fb-ct-scope-note">全群共享会话 · 未命中时间窗，已展示最近一轮</div>
      )}

      <div className="fb-ct-turn-body">
        {turn.userBlock && <UserInputMessageRow item={turn.userBlock.item} />}

        {turn.trajectoryBlocks.map((block) => (
          <TurnProcessGroupBlock key={block.id} block={block} expandAll={expandAll} />
        ))}

        {turn.nestedAsks.map((ask) => (
          <CollabNestedAskBlock
            key={ask.id}
            ask={ask}
            expandAll={expandAll}
            onOpenFullSession={onOpenFullSession}
          />
        ))}

        {turn.assistantBlocks.map((block) => (
          <AssistantMessageBlock key={block.item.id} item={block.item} expandAll={expandAll} />
        ))}

        {turn.statusBlocks.map((block) => (
          <div
            key={block.item.id}
            className="fb-sp-status"
            data-tone={block.item.statusTone ?? 'info'}
          >
            {block.item.statusLabel}
          </div>
        ))}
      </div>
    </article>
  )
}

export function CollabSingleMemberStream({
  preview,
  loading,
  expandAll,
  onOpenFullSession,
}: {
  readonly preview?: SessionPreviewPayload
  readonly loading: boolean
  readonly expandAll: boolean
  readonly onOpenFullSession?: (sessionId: string) => void
}) {
  const blocks = useMemo(
    () => (preview?.found ? groupPreviewTimeline(preview.items) : []),
    [preview],
  )
  const hasAssistantReply = useMemo(
    () => blocks.some((b) => b.kind === 'assistant' && Boolean(b.item.text)),
    [blocks],
  )

  if (!preview && loading) {
    return <div className="fb-sp-state">正在读取成员会话记录…</div>
  }
  if (!preview || !preview.found) {
    return <div className="fb-sp-state">未找到该成员会话的历史记录（可能尚未落盘或已清理）</div>
  }
  if (blocks.length === 0) {
    return <div className="fb-sp-state">该成员会话暂无可展示的对话消息</div>
  }

  return (
    <div className="fb-sp-stream">
      {blocks.map((block) => {
        if (block.kind === 'user') {
          return <UserInputMessageRow key={block.item.id} item={block.item} />
        }
        if (block.kind === 'trajectory') {
          return (
            <TurnProcessGroupBlock
              key={block.id}
              block={block}
              expandAll={expandAll}
              defaultOpen={!hasAssistantReply}
            />
          )
        }
        if (block.kind === 'assistant') {
          return <AssistantMessageBlock key={block.item.id} item={block.item} expandAll={expandAll} />
        }
        return (
          <div
            key={block.item.id}
            className="fb-sp-status"
            data-tone={block.item.statusTone ?? 'info'}
          >
            {block.item.statusLabel}
          </div>
        )
      })}
      {preview.truncated && (
        <div className="fb-sp-truncated">
          <span>该会话共 {preview.totalEvents.toLocaleString('zh-CN')} 条事件，已压缩早期细节并完整保留各轮骨架</span>
          {onOpenFullSession && (
            <button
              type="button"
              className="fb-ct-inline-link"
              onClick={() => onOpenFullSession(preview.sessionId)}
            >
              <span>打开原会话查看全部</span>
              <IconRightUpOutlineRegular size={12} />
            </button>
          )}
        </div>
      )}
    </div>
  )
}
