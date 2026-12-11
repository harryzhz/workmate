import { extractShellCommandFromTool } from '../components/session-preview-width.js'
import type {
  CollabTaskActiveAsk,
  CollabTaskDetail,
  CollabTaskEventItem,
  CollabTaskParticipantSummary,
  CollabTaskRoleKind,
  CollabTaskSessionScope,
  CollabTaskSummary,
  PeerCollabEventStatus,
  PeerCollabEventView,
  SessionPreviewItem,
  SessionPreviewPayload,
} from '../types.js'
import { groupPreviewTimeline, type PreviewTimelineBlock } from './dreaming-history-model.js'

const CHAT_SCOPE_PRE_WINDOW_MS = 5_000
const CHAT_SCOPE_POST_WINDOW_MS = 60_000
const ASK_MATCH_PRE_TOLERANCE_MS = 5_000
const ASK_MATCH_POST_TOLERANCE_MS = 15_000
const ASK_NEAREST_PARENT_MAX_GAP_MS = 10 * 60_000
const PEER_ASK_SHELL_RE = /\bworkmate\s+peer\s+ask\b/i
const NON_TASK_ANCHORS = new Set(['', 'chat', 'p2p', 'msg:'])
const RAW_ID_RE = /^(?:oc|ou|on|om|cli)_[a-zA-Z0-9_-]+$/

export const MAX_BATCH_PREVIEW_SIZE = 12

export interface CollabTimelineNestedAsk {
  readonly id: string
  readonly event?: CollabTaskEventItem
  readonly activeAsk?: CollabTaskActiveAsk
  readonly participant?: CollabTaskParticipantSummary
  readonly preview?: SessionPreviewPayload
  readonly fromBotId: string
  readonly fromBotName: string
  readonly toBotId?: string
  readonly toBotName: string
  readonly toAvatarUrl?: string
  readonly toRoleName?: string
  readonly parentSessionId?: string
  readonly sessionId?: string
  readonly status: PeerCollabEventStatus | 'running'
  readonly durationMs?: number
  readonly tokens: number
  readonly summary: string
  readonly startedAtMs: number
  readonly endedAtMs: number
  readonly live: boolean
}

export interface CollabTimelineTurnBlock {
  readonly kind: 'turn'
  readonly id: string
  readonly sessionId: string
  readonly botId: string
  readonly botName: string
  readonly avatarUrl?: string
  readonly roleName?: string
  readonly roleKind: CollabTaskRoleKind
  readonly sessionScope: CollabTaskSessionScope
  readonly agentPreset: string
  readonly model?: string
  readonly live: boolean
  readonly turnIndex: number
  readonly startTimeMs: number
  readonly endTimeMs: number
  readonly durationMs: number
  readonly userBlock?: Extract<PreviewTimelineBlock, { kind: 'user' }>
  readonly trajectoryBlocks: readonly Extract<PreviewTimelineBlock, { kind: 'trajectory' }>[]
  readonly assistantBlocks: readonly Extract<PreviewTimelineBlock, { kind: 'assistant' }>[]
  readonly statusBlocks: readonly Extract<PreviewTimelineBlock, { kind: 'status' }>[]
  readonly tokens: number
  readonly toolCalls: number
  readonly nestedAsks: readonly CollabTimelineNestedAsk[]
  readonly chatScopeWindowFallback?: boolean
}

export interface CollabTimelineEventBlock {
  readonly kind: 'event'
  readonly id: string
  readonly timeMs: number
  readonly event: CollabTaskEventItem
  readonly fromName: string
  readonly toName: string
  readonly isCrossHostDegraded: boolean
}

export interface CollabTimelineAskBlock {
  readonly kind: 'ask'
  readonly id: string
  readonly timeMs: number
  readonly ask: CollabTimelineNestedAsk
}

export type CollabTimelineEntry =
  | CollabTimelineTurnBlock
  | CollabTimelineEventBlock
  | CollabTimelineAskBlock

export interface CollabTaskMemberFacet {
  readonly botId: string
  readonly botName: string
  readonly avatarUrl?: string
  readonly roleName?: string
  readonly turnCount: number
  readonly askCount: number
  readonly totalTokens: number
  readonly execDurationMs: number
  readonly live: boolean
}

export interface CollabTaskAvatarItem {
  readonly botId: string
  readonly botName: string
  readonly avatarUrl?: string
  readonly roleName?: string
}

export interface CollabTaskTimelineModel {
  readonly entries: readonly CollabTimelineEntry[]
  readonly memberFacets: readonly CollabTaskMemberFacet[]
  readonly hasTrajectory: boolean
  readonly chatScopeTrimmedCount: number
}

function sanitizeDisplayName(raw: string | undefined, fallback: string): string {
  const clean = raw?.trim() ?? ''
  if (!clean || RAW_ID_RE.test(clean)) return fallback
  return clean
}

function computeItemTokens(item: SessionPreviewItem): number {
  const u = item.usage
  if (!u) return 0
  if (typeof u.totalTokens === 'number' && u.totalTokens > 0) return u.totalTokens
  return (u.inputTokens || 0) + (u.outputTokens || 0) + (u.cacheReadTokens || 0)
}

function blockTimeBounds(block: PreviewTimelineBlock): { minMs: number; maxMs: number } {
  if (block.kind === 'trajectory') {
    let minMs = Number.POSITIVE_INFINITY
    let maxMs = 0
    for (const it of block.items) {
      if (it.timeMs > 0) {
        if (it.timeMs < minMs) minMs = it.timeMs
        if (it.timeMs > maxMs) maxMs = it.timeMs
      }
    }
    return {
      minMs: Number.isFinite(minMs) ? minMs : 0,
      maxMs,
    }
  }
  const t = block.item.timeMs || 0
  return { minMs: t, maxMs: t }
}

interface MutableTurnDraft {
  userBlock?: Extract<PreviewTimelineBlock, { kind: 'user' }>
  trajectoryBlocks: Extract<PreviewTimelineBlock, { kind: 'trajectory' }>[]
  assistantBlocks: Extract<PreviewTimelineBlock, { kind: 'assistant' }>[]
  statusBlocks: Extract<PreviewTimelineBlock, { kind: 'status' }>[]
  minTimeMs: number
  maxTimeMs: number
  tokens: number
  toolCalls: number
  nestedAsks: CollabTimelineNestedAsk[]
  hasPeerAskShellCommand: boolean
  peerAskShellTargets: string[]
}

function createTurnDraft(): MutableTurnDraft {
  return {
    trajectoryBlocks: [],
    assistantBlocks: [],
    statusBlocks: [],
    minTimeMs: Number.POSITIVE_INFINITY,
    maxTimeMs: 0,
    tokens: 0,
    toolCalls: 0,
    nestedAsks: [],
    hasPeerAskShellCommand: false,
    peerAskShellTargets: [],
  }
}

function hasAnyContent(draft: MutableTurnDraft): boolean {
  return Boolean(
    draft.userBlock ||
      draft.trajectoryBlocks.length > 0 ||
      draft.assistantBlocks.length > 0 ||
      draft.statusBlocks.length > 0,
  )
}

function detectPeerAskCommandsInTrajectory(
  block: Extract<PreviewTimelineBlock, { kind: 'trajectory' }>,
): string[] {
  const cmds: string[] = []
  for (const it of block.items) {
    if (it.kind !== 'tool' || !it.tool) continue
    const parsed = extractShellCommandFromTool(it.tool)
    if (parsed && PEER_ASK_SHELL_RE.test(parsed.command)) {
      cmds.push(parsed.command)
    }
  }
  return cmds
}

function sliceParticipantTurns(
  participant: CollabTaskParticipantSummary,
  preview: SessionPreviewPayload,
): { readonly turns: MutableTurnDraft[]; readonly trimmedCount: number; readonly usedFallback: boolean } {
  if (!preview.found || preview.items.length === 0) {
    return { turns: [], trimmedCount: 0, usedFallback: false }
  }
  const blocks = groupPreviewTimeline(preview.items)
  if (blocks.length === 0) {
    return { turns: [], trimmedCount: 0, usedFallback: false }
  }

  const rawDrafts: MutableTurnDraft[] = []
  let current = createTurnDraft()

  const flush = () => {
    if (!hasAnyContent(current)) return
    rawDrafts.push(current)
    current = createTurnDraft()
  }

  const touchTime = (draft: MutableTurnDraft, block: PreviewTimelineBlock) => {
    const { minMs, maxMs } = blockTimeBounds(block)
    if (minMs > 0 && minMs < draft.minTimeMs) draft.minTimeMs = minMs
    if (maxMs > draft.maxTimeMs) draft.maxTimeMs = maxMs
  }

  for (const block of blocks) {
    if (block.kind === 'user') {
      if (hasAnyContent(current)) {
        flush()
      }
      current.userBlock = block
      touchTime(current, block)
      continue
    }

    if (block.kind === 'trajectory') {
      current.trajectoryBlocks.push(block)
      current.toolCalls += block.toolCount
      for (const it of block.items) {
        current.tokens += computeItemTokens(it)
      }
      const peerAskCmds = detectPeerAskCommandsInTrajectory(block)
      if (peerAskCmds.length > 0) {
        current.hasPeerAskShellCommand = true
        current.peerAskShellTargets.push(...peerAskCmds)
      }
      touchTime(current, block)
      continue
    }

    if (block.kind === 'assistant') {
      current.assistantBlocks.push(block)
      current.tokens += computeItemTokens(block.item)
      touchTime(current, block)
      continue
    }

    current.statusBlocks.push(block)
    touchTime(current, block)
  }
  flush()

  // Normalize missing timestamps onto participant bounds so ordering stays deterministic.
  for (let i = 0; i < rawDrafts.length; i += 1) {
    const d = rawDrafts[i]!
    const fallbackMs = participant.firstTurnAtMs + i
    if (!Number.isFinite(d.minTimeMs) || d.minTimeMs <= 0) {
      d.minTimeMs = d.maxTimeMs > 0 ? d.maxTimeMs : fallbackMs
    }
    if (d.maxTimeMs < d.minTimeMs) {
      d.maxTimeMs = d.minTimeMs
    }
  }

  // Scope chat-wide sessions to this task's activity window so unrelated topics never bleed in.
  if (participant.sessionScope === 'chat' && rawDrafts.length > 0) {
    const winStart = Math.max(0, participant.firstTurnAtMs - CHAT_SCOPE_PRE_WINDOW_MS)
    const winEnd = participant.lastActivityMs + CHAT_SCOPE_POST_WINDOW_MS
    const inWindow = rawDrafts.filter((d) => d.maxTimeMs >= winStart && d.minTimeMs <= winEnd)
    if (inWindow.length > 0) {
      return {
        turns: inWindow,
        trimmedCount: rawDrafts.length - inWindow.length,
        usedFallback: false,
      }
    }
    const latest = rawDrafts[rawDrafts.length - 1]!
    return {
      turns: [latest],
      trimmedCount: Math.max(0, rawDrafts.length - 1),
      usedFallback: true,
    }
  }

  return { turns: rawDrafts, trimmedCount: 0, usedFallback: false }
}

interface TurnEntryWithMeta {
  readonly participant: CollabTaskParticipantSummary
  readonly draft: MutableTurnDraft
  readonly turnIndex: number
  readonly usedFallback: boolean
}

function matchAskToParentTurn(
  ask: CollabTimelineNestedAsk,
  allTurns: readonly TurnEntryWithMeta[],
): TurnEntryWithMeta | undefined {
  const byParentSession = ask.parentSessionId
    ? allTurns.filter((t) => t.participant.sessionId === ask.parentSessionId)
    : []
  const candidates =
    byParentSession.length > 0
      ? byParentSession
      : ask.fromBotId
        ? allTurns.filter((t) => t.participant.botId === ask.fromBotId)
        : []
  if (candidates.length === 0) return undefined

  const targetHint = ask.toBotName.trim().toLowerCase()
  const targetBotIdHint = (ask.toBotId ?? '').trim().toLowerCase()

  let best: TurnEntryWithMeta | undefined
  let bestScore = -1
  let bestDistance = Number.POSITIVE_INFINITY

  for (const cand of candidates) {
    const tStart = cand.draft.minTimeMs
    const tEnd = cand.draft.maxTimeMs
    const timeOverlaps =
      ask.startedAtMs <= tEnd + ASK_MATCH_POST_TOLERANCE_MS &&
      ask.endedAtMs >= tStart - ASK_MATCH_PRE_TOLERANCE_MS
    const hasShellSignal = cand.draft.hasPeerAskShellCommand
    const mentionsTarget =
      hasShellSignal &&
      cand.draft.peerAskShellTargets.some((cmd) => {
        const lower = cmd.toLowerCase()
        return (
          (targetHint.length > 0 && lower.includes(targetHint)) ||
          (targetBotIdHint.length > 0 && lower.includes(targetBotIdHint))
        )
      })

    const midpoint = (tStart + tEnd) / 2
    const distance = Math.abs(ask.startedAtMs - midpoint)

    let score = -1
    if (timeOverlaps && mentionsTarget) score = 5
    else if (timeOverlaps && hasShellSignal) score = 4
    else if (timeOverlaps) score = 3
    else if (mentionsTarget) score = 2
    else if (hasShellSignal) score = 1
    else if (byParentSession.length > 0 && distance <= ASK_NEAREST_PARENT_MAX_GAP_MS) score = 0

    if (score < 0) continue
    if (score > bestScore || (score === bestScore && distance < bestDistance)) {
      best = cand
      bestScore = score
      bestDistance = distance
    }
  }

  return best
}

function buildAskRecords(
  detail: CollabTaskDetail,
  previewsBySessionId: Readonly<Record<string, SessionPreviewPayload | undefined>>,
): CollabTimelineNestedAsk[] {
  const participantsBySession = new Map(detail.participants.map((p) => [p.sessionId, p]))
  const botMetaById = new Map<string, { name: string; avatarUrl?: string; roleName?: string }>()
  for (const p of detail.participants) {
    if (!botMetaById.has(p.botId)) {
      botMetaById.set(p.botId, {
        name: p.botName,
        ...(p.avatarUrl ? { avatarUrl: p.avatarUrl } : {}),
        ...(p.roleName ? { roleName: p.roleName } : {}),
      })
    }
  }

  const results: CollabTimelineNestedAsk[] = []
  const coveredSessionIds = new Set<string>()
  const coveredAskIds = new Set<string>()

  // 1. Persisted `ask` events
  for (const ev of detail.collabEvents) {
    if (ev.kind !== 'ask') continue
    const participant = ev.toSessionId ? participantsBySession.get(ev.toSessionId) : undefined
    const preview = ev.toSessionId ? previewsBySessionId[ev.toSessionId] : undefined
    if (ev.toSessionId) coveredSessionIds.add(ev.toSessionId)
    if (ev.triggerMessageId) coveredAskIds.add(ev.triggerMessageId)

    const endedAtMs = ev.createdAtMs || participant?.lastActivityMs || 0
    const startedAtMs =
      ev.durationMs && ev.durationMs > 0
        ? Math.max(0, endedAtMs - ev.durationMs)
        : participant?.firstTurnAtMs || endedAtMs
    const toMeta = ev.toBotId ? botMetaById.get(ev.toBotId) : undefined
    const fromMeta = ev.fromBotId ? botMetaById.get(ev.fromBotId) : undefined
    const toBotName = sanitizeDisplayName(
      ev.toBotName || participant?.botName || toMeta?.name || ev.toBotId,
      '协作成员',
    )
    const fromBotName = sanitizeDisplayName(
      ev.fromBotName || fromMeta?.name || ev.fromBotId,
      '发起方',
    )

    results.push({
      id: `ask:${ev.id}`,
      event: ev,
      ...(participant ? { participant } : {}),
      ...(preview ? { preview } : {}),
      fromBotId: ev.fromBotId,
      fromBotName,
      ...(ev.toBotId ? { toBotId: ev.toBotId } : {}),
      toBotName,
      ...(ev.toAvatarUrl || participant?.avatarUrl || toMeta?.avatarUrl
        ? { toAvatarUrl: ev.toAvatarUrl || participant?.avatarUrl || toMeta?.avatarUrl }
        : {}),
      ...(participant?.roleName || toMeta?.roleName
        ? { toRoleName: participant?.roleName || toMeta?.roleName }
        : {}),
      ...(ev.fromSessionId || participant?.parentSessionId
        ? { parentSessionId: ev.fromSessionId || participant?.parentSessionId }
        : {}),
      ...(ev.toSessionId ? { sessionId: ev.toSessionId } : {}),
      status: ev.status,
      ...(ev.durationMs !== undefined ? { durationMs: ev.durationMs } : {}),
      tokens: participant?.totalTokens ?? preview?.stats.totalTokens ?? 0,
      summary: ev.summary?.trim() || participant?.title?.trim() || '同机静默问询',
      startedAtMs,
      endedAtMs: Math.max(startedAtMs, endedAtMs),
      live: Boolean(participant?.live || preview?.live),
    })
  }

  // 2. Currently in-flight `activeAsks` not yet persisted as completed events
  for (const active of detail.activeAsks) {
    if (coveredAskIds.has(active.askId)) continue
    if (active.ephemeralSessionId && coveredSessionIds.has(active.ephemeralSessionId)) continue
    if (active.ephemeralSessionId) coveredSessionIds.add(active.ephemeralSessionId)

    const participant = active.ephemeralSessionId
      ? participantsBySession.get(active.ephemeralSessionId)
      : undefined
    const preview = active.ephemeralSessionId
      ? previewsBySessionId[active.ephemeralSessionId]
      : undefined
    const toMeta = botMetaById.get(active.toBotId)
    const fromMeta = botMetaById.get(active.fromBotId)

    results.push({
      id: `active-ask:${active.askId}`,
      activeAsk: active,
      ...(participant ? { participant } : {}),
      ...(preview ? { preview } : {}),
      fromBotId: active.fromBotId,
      fromBotName: sanitizeDisplayName(fromMeta?.name || active.fromBotId, '发起方'),
      toBotId: active.toBotId,
      toBotName: sanitizeDisplayName(active.toBotName || toMeta?.name || active.toBotId, '协作成员'),
      ...(participant?.avatarUrl || toMeta?.avatarUrl
        ? { toAvatarUrl: participant?.avatarUrl || toMeta?.avatarUrl }
        : {}),
      ...(participant?.roleName || toMeta?.roleName
        ? { toRoleName: participant?.roleName || toMeta?.roleName }
        : {}),
      ...(active.parentSessionId ? { parentSessionId: active.parentSessionId } : {}),
      ...(active.ephemeralSessionId ? { sessionId: active.ephemeralSessionId } : {}),
      status: 'running',
      durationMs: active.elapsedMs,
      tokens: participant?.totalTokens ?? preview?.stats.totalTokens ?? 0,
      summary: active.questionPreview?.trim() || '正在静默问询…',
      startedAtMs: active.startedAtMs,
      endedAtMs: active.startedAtMs + Math.max(0, active.elapsedMs),
      live: true,
    })
  }

  // 3. Any remaining `roleKind === 'peer_ask'` participant sessions without a matched event
  for (const p of detail.participants) {
    if (p.roleKind !== 'peer_ask' || coveredSessionIds.has(p.sessionId)) continue
    coveredSessionIds.add(p.sessionId)
    const preview = previewsBySessionId[p.sessionId]
    const parent = p.parentSessionId ? participantsBySession.get(p.parentSessionId) : undefined
    results.push({
      id: `ask-session:${p.sessionId}`,
      participant: p,
      ...(preview ? { preview } : {}),
      fromBotId: parent?.botId ?? '',
      fromBotName: sanitizeDisplayName(parent?.botName, '发起方'),
      toBotId: p.botId,
      toBotName: sanitizeDisplayName(p.botName, '协作成员'),
      ...(p.avatarUrl ? { toAvatarUrl: p.avatarUrl } : {}),
      ...(p.roleName ? { toRoleName: p.roleName } : {}),
      ...(p.parentSessionId ? { parentSessionId: p.parentSessionId } : {}),
      sessionId: p.sessionId,
      status: p.live ? 'running' : 'ok',
      ...(p.execDurationMs > 0 ? { durationMs: p.execDurationMs } : {}),
      tokens: p.totalTokens || preview?.stats.totalTokens || 0,
      summary: p.title?.trim() || '同机静默问询',
      startedAtMs: p.firstTurnAtMs,
      endedAtMs: Math.max(p.firstTurnAtMs, p.lastActivityMs),
      live: Boolean(p.live || preview?.live),
    })
  }

  return results.sort((a, b) => a.startedAtMs - b.startedAtMs || a.id.localeCompare(b.id))
}

function entrySortTime(entry: CollabTimelineEntry): number {
  if (entry.kind === 'turn') return entry.startTimeMs
  return entry.timeMs
}

function causalTieOrder(a: CollabTimelineEntry, b: CollabTimelineEntry): number {
  // Keep handoff divider between its source turn and target turn when timestamps collide.
  if (a.kind === 'turn' && b.kind === 'event') {
    if (b.event.fromSessionId && b.event.fromSessionId === a.sessionId) return -1
    if (b.event.toSessionId && b.event.toSessionId === a.sessionId) return 1
  }
  if (a.kind === 'event' && b.kind === 'turn') {
    if (a.event.fromSessionId && a.event.fromSessionId === b.sessionId) return 1
    if (a.event.toSessionId && a.event.toSessionId === b.sessionId) return -1
  }
  const rank = (e: CollabTimelineEntry) => (e.kind === 'turn' ? 0 : e.kind === 'ask' ? 1 : 2)
  return rank(a) - rank(b) || a.id.localeCompare(b.id)
}

/**
 * Pure timeline merger for `CollabTaskDrawer`:
 * - Slices every primary participant session into atomic Turn blocks (with `chat`-scope window clipping);
 * - Mounts `peer ask` child blocks onto their parent Turn via `parentSessionId`, time overlap,
 *   and generic `extractShellCommandFromTool` shell signal (falling back to standalone blocks);
 * - Interleaves `handoff` / `backoff` / `cancel` / `blocked` events with cross-host degradation.
 */
export function buildCollabTaskTimeline(
  detail: CollabTaskDetail,
  previewsBySessionId: Readonly<Record<string, SessionPreviewPayload | undefined>>,
): CollabTaskTimelineModel {
  const turnEntries: TurnEntryWithMeta[] = []
  let chatScopeTrimmedCount = 0
  const localMainBotIds = new Set<string>()
  const botNameById = new Map<string, string>()

  for (const p of detail.participants) {
    if (!botNameById.has(p.botId)) botNameById.set(p.botId, p.botName)
    if (p.roleKind === 'peer_ask') continue
    localMainBotIds.add(p.botId)
    const preview = previewsBySessionId[p.sessionId]
    if (!preview) continue
    const sliced = sliceParticipantTurns(p, preview)
    chatScopeTrimmedCount += sliced.trimmedCount
    for (let i = 0; i < sliced.turns.length; i += 1) {
      turnEntries.push({
        participant: p,
        draft: sliced.turns[i]!,
        turnIndex: i + 1,
        usedFallback: sliced.usedFallback,
      })
    }
  }

  // Mount peer asks into parent turns when matched, or keep as standalone timeline entries.
  const allAsks = buildAskRecords(detail, previewsBySessionId)
  const orphanAsks: CollabTimelineAskBlock[] = []
  for (const ask of allAsks) {
    const matched = matchAskToParentTurn(ask, turnEntries)
    if (matched) {
      matched.draft.nestedAsks.push(ask)
    } else {
      orphanAsks.push({
        kind: 'ask',
        id: ask.id,
        timeMs: ask.startedAtMs,
        ask,
      })
    }
  }

  // Convert drafts into immutable CollabTimelineTurnBlocks
  const turnBlocks: CollabTimelineTurnBlock[] = turnEntries.map(
    ({ participant: p, draft, turnIndex, usedFallback }) => {
      const sortedNested = [...draft.nestedAsks].sort(
        (a, b) => a.startedAtMs - b.startedAtMs || a.id.localeCompare(b.id),
      )
      return {
        kind: 'turn',
        id: `turn:${p.sessionId}:${turnIndex}`,
        sessionId: p.sessionId,
        botId: p.botId,
        botName: p.botName,
        ...(p.avatarUrl ? { avatarUrl: p.avatarUrl } : {}),
        ...(p.roleName ? { roleName: p.roleName } : {}),
        roleKind: p.roleKind,
        sessionScope: p.sessionScope,
        agentPreset: p.agentPreset,
        ...(p.model ? { model: p.model } : {}),
        live: p.live,
        turnIndex,
        startTimeMs: draft.minTimeMs,
        endTimeMs: draft.maxTimeMs,
        durationMs: Math.max(0, draft.maxTimeMs - draft.minTimeMs),
        ...(draft.userBlock ? { userBlock: draft.userBlock } : {}),
        trajectoryBlocks: draft.trajectoryBlocks,
        assistantBlocks: draft.assistantBlocks,
        statusBlocks: draft.statusBlocks,
        tokens: draft.tokens,
        toolCalls: draft.toolCalls,
        nestedAsks: sortedNested,
        ...(usedFallback ? { chatScopeWindowFallback: true } : {}),
      }
    },
  )

  // Non-ask collab events (handoff / backoff / cancel / blocked)
  const eventBlocks: CollabTimelineEventBlock[] = detail.collabEvents
    .filter((ev) => ev.kind !== 'ask')
    .map((ev) => {
      const fromName = sanitizeDisplayName(
        ev.fromBotName || botNameById.get(ev.fromBotId) || ev.fromBotId,
        '伙伴',
      )
      const toName = sanitizeDisplayName(
        ev.toBotName || (ev.toBotId ? botNameById.get(ev.toBotId) : undefined) || ev.toBotId,
        ev.toOpenId ? '跨机伙伴' : '',
      )
      const isCrossHostDegraded =
        ev.kind === 'handoff' &&
        ev.mode === 'feishu' &&
        !ev.toSessionId &&
        (!ev.toBotId || !localMainBotIds.has(ev.toBotId))

      return {
        kind: 'event',
        id: `event:${ev.id}`,
        timeMs: ev.createdAtMs,
        event: ev,
        fromName,
        toName,
        isCrossHostDegraded,
      }
    })

  const entries: CollabTimelineEntry[] = [...turnBlocks, ...eventBlocks, ...orphanAsks].sort(
    (a, b) => entrySortTime(a) - entrySortTime(b) || causalTieOrder(a, b),
  )

  const memberFacets = buildCollabMemberFacets(detail, turnBlocks, allAsks)
  const hasTrajectory = turnBlocks.some(
    (t) =>
      t.trajectoryBlocks.length > 0 ||
      t.assistantBlocks.some((a) => Boolean(a.item.reasoning)),
  )

  return {
    entries,
    memberFacets,
    hasTrajectory,
    chatScopeTrimmedCount,
  }
}

function buildCollabMemberFacets(
  detail: CollabTaskDetail,
  turns: readonly CollabTimelineTurnBlock[],
  asks: readonly CollabTimelineNestedAsk[],
): CollabTaskMemberFacet[] {
  const map = new Map<
    string,
    {
      botId: string
      botName: string
      avatarUrl?: string
      roleName?: string
      turnCount: number
      askCount: number
      totalTokens: number
      execDurationMs: number
      live: boolean
    }
  >()

  for (const p of detail.participants) {
    const existing = map.get(p.botId)
    if (existing) {
      existing.totalTokens += p.totalTokens
      existing.execDurationMs += p.execDurationMs
      existing.live = existing.live || p.live
      if (!existing.avatarUrl && p.avatarUrl) existing.avatarUrl = p.avatarUrl
      if (!existing.roleName && p.roleName) existing.roleName = p.roleName
    } else {
      map.set(p.botId, {
        botId: p.botId,
        botName: p.botName,
        ...(p.avatarUrl ? { avatarUrl: p.avatarUrl } : {}),
        ...(p.roleName ? { roleName: p.roleName } : {}),
        turnCount: 0,
        askCount: 0,
        totalTokens: p.totalTokens,
        execDurationMs: p.execDurationMs,
        live: p.live,
      })
    }
  }

  for (const t of turns) {
    const f = map.get(t.botId)
    if (f) f.turnCount += 1
  }
  for (const a of asks) {
    if (!a.toBotId) continue
    const f = map.get(a.toBotId)
    if (f) {
      f.askCount += 1
      if (a.live) f.live = true
    }
  }

  return [...map.values()]
}

export function filterCollabTimelineEntries(
  entries: readonly CollabTimelineEntry[],
  botId: string,
): CollabTimelineEntry[] {
  const target = botId.trim()
  if (!target) return [...entries]
  return entries.filter((entry) => {
    if (entry.kind === 'turn') {
      return (
        entry.botId === target ||
        entry.nestedAsks.some((a) => a.toBotId === target || a.fromBotId === target)
      )
    }
    if (entry.kind === 'event') {
      return entry.event.fromBotId === target || entry.event.toBotId === target
    }
    return entry.ask.fromBotId === target || entry.ask.toBotId === target
  })
}

export function collectUniqueTaskAvatars(
  participants: readonly CollabTaskParticipantSummary[],
): CollabTaskAvatarItem[] {
  const seen = new Set<string>()
  const out: CollabTaskAvatarItem[] = []
  for (const p of participants) {
    if (seen.has(p.botId)) continue
    seen.add(p.botId)
    out.push({
      botId: p.botId,
      botName: p.botName,
      ...(p.avatarUrl ? { avatarUrl: p.avatarUrl } : {}),
      ...(p.roleName ? { roleName: p.roleName } : {}),
    })
  }
  return out
}

export function filterCollabTaskList(
  tasks: readonly CollabTaskSummary[],
  options: {
    readonly botId?: string
    readonly teamId?: string
    readonly query?: string
  },
): CollabTaskSummary[] {
  const botId = options.botId?.trim() ?? ''
  const teamId = options.teamId?.trim() ?? ''
  const q = options.query?.trim().toLowerCase() ?? ''
  return tasks.filter((task) => {
    if (teamId && task.teamId !== teamId) return false
    if (botId && !task.participants.some((p) => p.botId === botId)) return false
    if (!q) return true
    return (
      task.title.toLowerCase().includes(q) ||
      task.chatName.toLowerCase().includes(q) ||
      (task.teamName ?? '').toLowerCase().includes(q) ||
      task.participants.some(
        (p) =>
          p.botName.toLowerCase().includes(q) ||
          (p.roleName ?? '').toLowerCase().includes(q) ||
          p.botId.toLowerCase().includes(q),
      )
    )
  })
}

export function resolveCollabTaskKeyFromEvent(
  ev: Pick<PeerCollabEventView, 'chatId' | 'threadId' | 'threadAnchor'>,
): string | undefined {
  const chatId = ev.chatId?.trim() ?? ''
  const anchor = (ev.threadId?.trim() || ev.threadAnchor?.trim() || '').trim()
  if (!chatId || NON_TASK_ANCHORS.has(anchor) || anchor.startsWith('schedule:')) {
    return undefined
  }
  return `${chatId}:${anchor}`
}

export function chunkSessionIds(
  sessionIds: readonly string[],
  maxBatchSize = MAX_BATCH_PREVIEW_SIZE,
): string[][] {
  const deduped = [...new Set(sessionIds.map((id) => id.trim()).filter(Boolean))]
  const size = Math.max(1, Math.floor(maxBatchSize))
  const chunks: string[][] = []
  for (let i = 0; i < deduped.length; i += size) {
    chunks.push(deduped.slice(i, i + size))
  }
  return chunks
}

export function formatArtifactKindLabel(kind: string): string {
  switch (kind) {
    case 'pr':
      return 'PR'
    case 'doc':
      return '文档'
    case 'branch':
      return '分支'
    case 'issue':
      return '工单'
    case 'file':
      return '文件'
    case 'context_file':
      return '共享文件'
    default:
      return '链接'
  }
}

export function isHttpUrl(value: string): boolean {
  return /^https?:\/\/\S+$/i.test(value.trim())
}
