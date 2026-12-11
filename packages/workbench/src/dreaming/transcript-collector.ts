import { brandString } from '@deepseek-ai/dsh-brand'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionHandle, SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import {
  expandWorkingDir,
  extractLarkContextMeta,
  extractPureUserIntent,
  normalizeReplyText,
  resolveEffectiveWorkingDir,
  truncateSessionTranscriptHeadTail,
  type LarkBotConfig,
} from '@workmate/channel-lark'
import type { Context } from '@deepseek-ai/cordis'
import type { LarkBridgeStore } from '../store.js'
import { TurnSilenceTracker } from '../turn-silence.js'
import type { DreamSessionWatermark, LarkManagedSession } from '../types.js'

const MAX_SESSIONS_PER_BATCH = 15
const MAX_BATCH_DIGEST_CHARS = 75_000
const READ_EVENTS_PAGE_SIZE = 200
export const MAX_EVENTS_PER_SESSION = 2000
export const HEAD_SAMPLE_EVENTS = 400
export const TAIL_SAMPLE_EVENTS = 1600
export const MAX_PERSISTENCE_SCAN_EVENTS = 50_000
const MAX_USER_LINE_CHARS = 900
const MAX_AGENT_LINE_CHARS = 1200

export interface SessionParticipant {
  readonly openId: string
  readonly name: string
}

export interface SessionDigestEntry {
  readonly markdown: string
  readonly hasSubstantiveAgentReply: boolean
  readonly fingerprint: string
  readonly rootMessageId?: string
  readonly participants: readonly SessionParticipant[]
  readonly wasInterrupted: boolean
}

export interface PreparedDigestItem {
  readonly session: LarkManagedSession
  readonly digest: SessionDigestEntry
  readonly workingDir?: string
  readonly duplicateCount: number
  readonly foldedSessionIds: readonly string[]
  readonly watermarkUpdates: readonly DreamSessionWatermark[]
}

export interface PreparedDreamBatch {
  readonly selected: readonly PreparedDigestItem[]
  readonly consumedSessionIds: readonly string[]
  readonly skippedNoiseSessionIds: readonly string[]
  readonly skippedWatermarkUpdates: readonly DreamSessionWatermark[]
  readonly backlogRemaining: number
  readonly activeWorkingDirs: readonly string[]
}

interface IndexedSessionEvent {
  readonly seq: number
  readonly event: SessionEvent
}

interface ReadStrategy {
  readonly startOffset: number
  readonly headLimit: number
  readonly tailLimit: number
}

function normalizeFingerprint(raw: string): string {
  return raw
    .replace(/\b\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?\b/g, '<ts>')
    .replace(/\b\d+(\.\d+)?\b/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120)
}

function triggerPriorityTier(trigger?: string): number {
  if (
    trigger === 'p2p' ||
    trigger === 'mention' ||
    trigger === 'active-thread' ||
    trigger === 'substitute'
  ) {
    return 0
  }
  return 1
}

function isExcludedDreamSourceSession(ms: LarkManagedSession): boolean {
  return (
    ms.trigger === 'dreaming' ||
    ms.trigger === 'reminder' ||
    ms.trigger === 'peer-ask' ||
    ms.chatId === 'dream:internal' ||
    Boolean(ms.routeKey?.startsWith('peer-ask:'))
  )
}

export function collectNewDreamSessions(
  store: Pick<LarkBridgeStore, 'listManagedSessionsForBot'>,
  botId: string,
  watermarksOrProcessed: ReadonlyMap<string, DreamSessionWatermark> | ReadonlySet<string>,
): LarkManagedSession[] {
  const isWatermarkMap = watermarksOrProcessed instanceof Map
  return store
    .listManagedSessionsForBot(botId)
    .filter((ms) => {
      if (isExcludedDreamSourceSession(ms)) return false
      if (isWatermarkMap) {
        const wm = watermarksOrProcessed.get(ms.sessionId)
        if (!wm) return true
        return ms.lastActivityMs > wm.lastActivityMs
      }
      return !watermarksOrProcessed.has(ms.sessionId)
    })
    .sort((a, b) => {
      const tierDiff = triggerPriorityTier(a.trigger) - triggerPriorityTier(b.trigger)
      if (tierDiff !== 0) return tierDiff
      return a.lastActivityMs - b.lastActivityMs
    })
}

export function summarizeSessionEvents(
  events: readonly SessionEvent[],
  maxCharsPerSession: number,
): SessionDigestEntry {
  const lines: string[] = []
  let firstUserText = ''
  let substantiveAgentCount = 0
  let silenceTracker = new TurnSilenceTracker()
  let currentTurnAgentLines: string[] = []
  let rootMessageId: string | undefined
  let wasInterrupted = false
  const participants = new Map<string, string>()

  const rememberParticipant = (openId?: string, name?: string) => {
    const id = openId?.trim()
    if (!id) return
    const cleanName = name?.trim() || participants.get(id) || ''
    participants.set(id, cleanName)
  }

  const flushTurn = () => {
    if (!silenceTracker.silencedByTool && currentTurnAgentLines.length > 0) {
      substantiveAgentCount += currentTurnAgentLines.length
      lines.push(...currentTurnAgentLines)
    }
    silenceTracker = new TurnSilenceTracker()
    currentTurnAgentLines = []
  }

  for (const ev of events) {
    if (ev.type === 'turn/start') {
      flushTurn()
      continue
    }
    if (ev.type === 'tool/call') {
      silenceTracker.observeToolCall(ev)
      continue
    }
    if (ev.type === 'tool/result') {
      silenceTracker.observeToolResult(ev)
      continue
    }
    if (ev.type === 'user/message') {
      flushTurn()
      const blocks =
        (ev.data as { content?: ReadonlyArray<{ type?: string; text?: string }> }).content ?? []
      const raw = blocks
        .filter((b) => b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text!)
        .join('\n')
      const ctxMeta = extractLarkContextMeta(raw)
      if (!rootMessageId) {
        rootMessageId = ctxMeta.threadId || ctxMeta.messageId
      }
      if (ctxMeta.senderOpenId) {
        rememberParticipant(ctxMeta.senderOpenId, ctxMeta.senderName)
      }
      for (const peer of ctxMeta.peerMentions) {
        rememberParticipant(peer.openId, peer.name)
      }
      const clean = extractPureUserIntent(raw)
      if (clean && clean !== '[空消息]') {
        if (!firstUserText) firstUserText = clean
        const speakerLabel = ctxMeta.senderName
          ? ctxMeta.senderOpenId
            ? `User [${ctxMeta.senderName} | open_id=${ctxMeta.senderOpenId}]`
            : `User [${ctxMeta.senderName}]`
          : ctxMeta.senderOpenId
            ? `User [open_id=${ctxMeta.senderOpenId}]`
            : 'User'
        lines.push(`- **${speakerLabel}**: ${clean.slice(0, MAX_USER_LINE_CHARS)}`)
      }
      continue
    }
    if (ev.type === 'assistant/message') {
      const msgData = ev.data as {
        interrupted?: boolean
        message?: { content?: ReadonlyArray<{ type?: string; text?: string }> }
      }
      if (msgData.interrupted) {
        wasInterrupted = true
        continue
      }
      const content = msgData.message?.content ?? []
      if (content.some((b) => b.type === 'tool-call')) continue
      const rawText = content
        .filter((b) => b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text!.trim())
        .filter(Boolean)
        .join('\n')
      const cleanAgentText = normalizeReplyText(rawText, { allowSilentSentinel: true })
      if (cleanAgentText) {
        currentTurnAgentLines.push(`- **Agent**: ${cleanAgentText.slice(0, MAX_AGENT_LINE_CHARS)}`)
      }
    }
  }
  flushTurn()

  const markdown = truncateSessionTranscriptHeadTail(lines, maxCharsPerSession)
  const participantList: SessionParticipant[] = [...participants.entries()].map(([openId, name]) => ({
    openId,
    name: name || openId,
  }))

  return {
    markdown,
    hasSubstantiveAgentReply: substantiveAgentCount > 0,
    fingerprint: firstUserText ? normalizeFingerprint(firstUserText) : '',
    ...(rootMessageId ? { rootMessageId } : {}),
    participants: participantList,
    wasInterrupted,
  }
}

export function splitPreparedIntoBatches(items: readonly PreparedDigestItem[]): PreparedDigestItem[][] {
  if (items.length === 0) return []
  const batches: PreparedDigestItem[][] = []
  let current: PreparedDigestItem[] = []
  let currentChars = 0

  for (const item of items) {
    const itemChars = item.digest.markdown.length + 220
    const wouldOverflow =
      current.length > 0 &&
      (current.length >= MAX_SESSIONS_PER_BATCH || currentChars + itemChars > MAX_BATCH_DIGEST_CHARS)
    if (wouldOverflow) {
      batches.push(current)
      current = []
      currentChars = 0
    }
    current.push(item)
    currentChars += itemChars
  }
  if (current.length > 0) batches.push(current)
  return batches
}

function resolveReadStrategy(watermark?: DreamSessionWatermark): ReadStrategy {
  if (!watermark) {
    return { startOffset: 0, headLimit: HEAD_SAMPLE_EVENTS, tailLimit: TAIL_SAMPLE_EVENTS }
  }
  if (watermark.lastEventSeq < 0) {
    // Legacy sentinel (-1): read recent tail window and upgrade to exact lastEventSeq.
    return { startOffset: 0, headLimit: 0, tailLimit: TAIL_SAMPLE_EVENTS }
  }
  return {
    startOffset: watermark.lastEventSeq + 1,
    headLimit: HEAD_SAMPLE_EVENTS,
    tailLimit: TAIL_SAMPLE_EVENTS,
  }
}

function sampleIndexedSlice(
  events: readonly SessionEvent[],
  baseOffset: number,
  headLimit: number,
  tailLimit: number,
): IndexedSessionEvent[] {
  const total = events.length
  if (total === 0) return []
  if (total <= headLimit + tailLimit) {
    return events.map((event, idx) => ({ seq: baseOffset + idx, event }))
  }
  const out: IndexedSessionEvent[] = []
  for (let i = 0; i < headLimit; i += 1) {
    out.push({ seq: baseOffset + i, event: events[i]! })
  }
  const tailStart = Math.max(headLimit, total - tailLimit)
  for (let i = tailStart; i < total; i += 1) {
    out.push({ seq: baseOffset + i, event: events[i]! })
  }
  return out
}

async function readRangeFromHandle(
  handle: SessionHandle,
  startOffset: number,
  maxCount: number,
  shouldAbort?: () => boolean,
): Promise<IndexedSessionEvent[]> {
  if (maxCount <= 0) return []
  const out: IndexedSessionEvent[] = []
  let offset = startOffset
  while (out.length < maxCount) {
    if (shouldAbort?.()) break
    const pageSize = Math.min(READ_EVENTS_PAGE_SIZE, maxCount - out.length)
    const res = await handle.read(offset, pageSize)
    if (!res.events || res.events.length === 0) break
    for (let i = 0; i < res.events.length; i += 1) {
      out.push({ seq: offset + i, event: res.events[i]! })
    }
    offset += res.events.length
    if (res.events.length < pageSize) break
  }
  return out
}

async function streamHeadTailFromHandle(
  handle: SessionHandle,
  strategy: ReadStrategy,
  shouldAbort?: () => boolean,
): Promise<IndexedSessionEvent[]> {
  const head: IndexedSessionEvent[] = []
  const tailRing: Array<IndexedSessionEvent | undefined> =
    strategy.tailLimit > 0 ? new Array(strategy.tailLimit) : []
  let tailCursor = 0
  let tailFilled = 0
  let offset = strategy.startOffset
  let scanned = 0

  while (scanned < MAX_PERSISTENCE_SCAN_EVENTS) {
    if (shouldAbort?.()) break
    const pageSize = Math.min(READ_EVENTS_PAGE_SIZE, MAX_PERSISTENCE_SCAN_EVENTS - scanned)
    const res = await handle.read(offset, pageSize)
    if (!res.events || res.events.length === 0) break
    for (let i = 0; i < res.events.length; i += 1) {
      const item: IndexedSessionEvent = { seq: offset + i, event: res.events[i]! }
      if (head.length < strategy.headLimit) {
        head.push(item)
      } else if (strategy.tailLimit > 0) {
        tailRing[tailCursor] = item
        tailCursor = (tailCursor + 1) % strategy.tailLimit
        if (tailFilled < strategy.tailLimit) tailFilled += 1
      }
    }
    offset += res.events.length
    scanned += res.events.length
    if (res.events.length < pageSize) break
  }

  if (tailFilled === 0) return head
  const tail: IndexedSessionEvent[] = new Array(tailFilled)
  const oldestIdx = tailFilled < strategy.tailLimit ? 0 : tailCursor
  for (let i = 0; i < tailFilled; i += 1) {
    tail[i] = tailRing[(oldestIdx + i) % strategy.tailLimit]!
  }
  return head.length === 0 ? tail : [...head, ...tail]
}

async function probePersistedEventCount(
  sid: SessionId,
  handle: SessionHandle,
  persistence: SessionPersistence,
): Promise<number | undefined> {
  try {
    const handleStat = (
      handle as unknown as { stat?: () => Promise<{ readonly eventCount?: number } | undefined> }
    ).stat
    if (typeof handleStat === 'function') {
      const snap = await handleStat.call(handle)
      if (typeof snap?.eventCount === 'number' && Number.isFinite(snap.eventCount) && snap.eventCount >= 0) {
        return Math.trunc(snap.eventCount)
      }
    }
  } catch {
    // Fall back to persistence.stat or streaming scan.
  }
  try {
    if (typeof persistence.stat === 'function') {
      const snap = await persistence.stat(sid)
      if (typeof snap?.eventCount === 'number' && Number.isFinite(snap.eventCount) && snap.eventCount >= 0) {
        return Math.trunc(snap.eventCount)
      }
    }
  } catch {
    // Fall back to streaming scan.
  }
  return undefined
}

async function readSessionEvents(
  sessionId: string,
  liveSessionsSvc: { get?: (id: SessionId) => Session | undefined } | undefined,
  persistence: SessionPersistence | undefined,
  watermark: DreamSessionWatermark | undefined,
  shouldAbort?: () => boolean,
): Promise<{ readonly indexedEvents: readonly IndexedSessionEvent[]; readonly cwd?: string }> {
  const sid = brandString<SessionId>(sessionId)
  const strategy = resolveReadStrategy(watermark)

  const live = liveSessionsSvc?.get?.(sid)
  if (live && typeof live.snapshotEvents === 'function') {
    const snap = live.snapshotEvents()
    const liveCwd = (live as { header?: { cwd?: string } }).header?.cwd
    if (snap.length > 0) {
      const slice = strategy.startOffset > 0 ? snap.slice(strategy.startOffset) : snap
      return {
        indexedEvents: sampleIndexedSlice(
          slice,
          strategy.startOffset,
          strategy.headLimit,
          strategy.tailLimit,
        ),
        ...(liveCwd ? { cwd: liveCwd } : {}),
      }
    }
  }

  if (!persistence) return { indexedEvents: [] }
  try {
    const handle = await persistence.open(sid, 'read')
    try {
      const persistedCwd = handle.header?.cwd
      const eventCount = await probePersistedEventCount(sid, handle, persistence)
      let indexedEvents: IndexedSessionEvent[]
      if (eventCount !== undefined) {
        if (eventCount <= strategy.startOffset) {
          indexedEvents = []
        } else {
          const deltaCount = eventCount - strategy.startOffset
          if (deltaCount <= strategy.headLimit + strategy.tailLimit) {
            indexedEvents = await readRangeFromHandle(
              handle,
              strategy.startOffset,
              deltaCount,
              shouldAbort,
            )
          } else {
            const head =
              strategy.headLimit > 0
                ? await readRangeFromHandle(handle, strategy.startOffset, strategy.headLimit, shouldAbort)
                : []
            const tailStart = Math.max(
              strategy.startOffset + head.length,
              eventCount - strategy.tailLimit,
            )
            const tail = await readRangeFromHandle(handle, tailStart, strategy.tailLimit, shouldAbort)
            indexedEvents = head.length === 0 ? tail : [...head, ...tail]
          }
        }
      } else {
        indexedEvents = await streamHeadTailFromHandle(handle, strategy, shouldAbort)
      }
      return {
        indexedEvents,
        ...(persistedCwd ? { cwd: persistedCwd } : {}),
      }
    } finally {
      await handle.close().catch(() => {})
    }
  } catch {
    return { indexedEvents: [] }
  }
}

/**
 * Prevents consuming or advancing watermarks across an in-flight turn at the tail of a session:
 * - If the log contains `turn/start` / `turn/end` boundaries and ends inside an unclosed turn,
 *   truncates both events and `safeLastEventSeq` to the last completed `turn/end`.
 * - If the entire new slice is inside a single unclosed turn with no `turn/end`, returns no
 *   events and `safeLastEventSeq = undefined` so the turn is retried after completion.
 * - If the log carries no `turn/start` / `turn/end` markers at all, safely advances to the
 *   last sampled event's `seq`.
 */
export function trimUnclosedTailTurn(
  indexedEvents: readonly IndexedSessionEvent[],
): {
  readonly events: readonly SessionEvent[]
  readonly safeLastEventSeq?: number
  readonly hasUnclosedTail: boolean
} {
  if (indexedEvents.length === 0) {
    return { events: [], hasUnclosedTail: false }
  }
  let turnStartCount = 0
  let sawTurnEnd = false
  let inOpenTurn = false
  let lastClosedTurnEndIdx = -1

  for (let i = 0; i < indexedEvents.length; i += 1) {
    const type = indexedEvents[i]!.event.type
    if (type === 'turn/start') {
      turnStartCount += 1
      inOpenTurn = true
    } else if (type === 'turn/end') {
      sawTurnEnd = true
      inOpenTurn = false
      lastClosedTurnEndIdx = i
    }
  }

  // Legacy/minimal logs without `turn/start` or multi-turn logs that emit `turn/start`
  // without ever emitting `turn/end` cannot indicate an unclosed tail via `turn/end`.
  const lacksTurnEndProtocol = turnStartCount === 0 || (turnStartCount >= 2 && !sawTurnEnd)
  if (lacksTurnEndProtocol || !inOpenTurn) {
    return {
      events: indexedEvents.map((item) => item.event),
      safeLastEventSeq: indexedEvents[indexedEvents.length - 1]!.seq,
      hasUnclosedTail: false,
    }
  }

  if (lastClosedTurnEndIdx < 0) {
    return {
      events: [],
      hasUnclosedTail: true,
    }
  }

  const closedSlice = indexedEvents.slice(0, lastClosedTurnEndIdx + 1)
  return {
    events: closedSlice.map((item) => item.event),
    safeLastEventSeq: closedSlice[closedSlice.length - 1]!.seq,
    hasUnclosedTail: true,
  }
}

function buildWatermarkUpdate(params: {
  readonly botId: string
  readonly session: LarkManagedSession
  readonly prevWatermark?: DreamSessionWatermark
  readonly safeLastEventSeq?: number
  readonly hasUnclosedTail: boolean
  readonly nowMs: number
}): DreamSessionWatermark | undefined {
  const { botId, session, prevWatermark, safeLastEventSeq, hasUnclosedTail, nowMs } = params
  if (hasUnclosedTail && safeLastEventSeq === undefined) {
    return undefined
  }
  const effectiveActivityMs = hasUnclosedTail
    ? Math.max(prevWatermark?.lastActivityMs ?? 0, Math.max(0, session.lastActivityMs - 1))
    : session.lastActivityMs
  const effectiveSeq =
    safeLastEventSeq !== undefined ? safeLastEventSeq : (prevWatermark?.lastEventSeq ?? -1)
  return {
    botId,
    sessionId: session.sessionId,
    lastActivityMs: effectiveActivityMs,
    lastEventSeq: effectiveSeq,
    updatedAtMs: nowMs,
  }
}

export async function prepareDreamTranscriptBatch(input: {
  readonly ctx: Context
  readonly store: Pick<LarkBridgeStore, 'getGroup'> & Partial<Pick<LarkBridgeStore, 'getEffectiveGroup'>>
  readonly bot: LarkBotConfig
  readonly candidates: readonly LarkManagedSession[]
  readonly watermarks?: ReadonlyMap<string, DreamSessionWatermark>
  readonly maxSessionsPerRun: number
  readonly maxCharsPerSession: number
  readonly nowMs?: number
  readonly shouldAbort?: () => boolean
}): Promise<PreparedDreamBatch> {
  const {
    ctx,
    store,
    bot,
    candidates,
    watermarks,
    maxSessionsPerRun,
    maxCharsPerSession,
    shouldAbort,
  } = input
  const nowMs = input.nowMs ?? Date.now()
  const persistence = ctx.get('sessionPersistence') as SessionPersistence | undefined
  const liveSessionsSvc = ctx.sessions as unknown as
    | { get?: (id: SessionId) => Session | undefined }
    | undefined

  const selected: PreparedDigestItem[] = []
  const consumedSessionIds: string[] = []
  const skippedNoiseSessionIds: string[] = []
  const skippedWatermarkUpdates: DreamSessionWatermark[] = []
  const activeWorkingDirSet = new Set<string>()
  const listenerFingerprintIndex = new Map<string, number>()

  const limit = maxSessionsPerRun > 0 ? maxSessionsPerRun : Number.POSITIVE_INFINITY
  let scannedIndex = 0

  for (; scannedIndex < candidates.length && selected.length < limit; scannedIndex += 1) {
    if (shouldAbort?.()) break
    const ms = candidates[scannedIndex]!
    const prevWatermark = watermarks?.get(ms.sessionId)
    const { indexedEvents, cwd } = await readSessionEvents(
      ms.sessionId,
      liveSessionsSvc,
      persistence,
      prevWatermark,
      shouldAbort,
    )
    if (shouldAbort?.()) break

    const trimmed = trimUnclosedTailTurn(indexedEvents)
    const watermarkUpdate = buildWatermarkUpdate({
      botId: bot.id,
      session: ms,
      ...(prevWatermark ? { prevWatermark } : {}),
      ...(trimmed.safeLastEventSeq !== undefined
        ? { safeLastEventSeq: trimmed.safeLastEventSeq }
        : {}),
      hasUnclosedTail: trimmed.hasUnclosedTail,
      nowMs,
    })

    // Entire new slice belongs to an in-flight turn: leave untouched for the next run.
    if (trimmed.hasUnclosedTail && trimmed.safeLastEventSeq === undefined) {
      continue
    }

    const digest = summarizeSessionEvents(trimmed.events, maxCharsPerSession)

    if (!digest.markdown || (ms.trigger === 'listener' && !digest.hasSubstantiveAgentReply)) {
      if (!trimmed.hasUnclosedTail) {
        skippedNoiseSessionIds.push(ms.sessionId)
      }
      if (watermarkUpdate) {
        skippedWatermarkUpdates.push(watermarkUpdate)
      }
      continue
    }

    const group = ms.chatId
      ? (typeof store.getEffectiveGroup === 'function'
          ? store.getEffectiveGroup(bot.id, ms.chatId)
          : store.getGroup(bot.id, ms.chatId))
      : undefined
    const effectiveDir =
      (cwd ? expandWorkingDir(cwd) || cwd : '') || resolveEffectiveWorkingDir(bot, group)
    if (effectiveDir) activeWorkingDirSet.add(effectiveDir)

    consumedSessionIds.push(ms.sessionId)
    const itemWatermarks = watermarkUpdate ? [watermarkUpdate] : []

    if (ms.trigger === 'listener' && digest.fingerprint) {
      const dedupKey = `${ms.chatId}::${digest.fingerprint}`
      const existingIdx = listenerFingerprintIndex.get(dedupKey)
      if (existingIdx !== undefined) {
        const prevItem = selected[existingIdx]!
        selected[existingIdx] = {
          session: ms,
          digest,
          ...(effectiveDir ? { workingDir: effectiveDir } : {}),
          duplicateCount: prevItem.duplicateCount + 1,
          foldedSessionIds: [...prevItem.foldedSessionIds, ms.sessionId],
          watermarkUpdates: [...prevItem.watermarkUpdates, ...itemWatermarks],
        }
        continue
      }
      listenerFingerprintIndex.set(dedupKey, selected.length)
    }

    selected.push({
      session: ms,
      digest,
      ...(effectiveDir ? { workingDir: effectiveDir } : {}),
      duplicateCount: 1,
      foldedSessionIds: [ms.sessionId],
      watermarkUpdates: itemWatermarks,
    })
  }

  const backlogRemaining = Math.max(0, candidates.length - scannedIndex)

  return {
    selected,
    consumedSessionIds,
    skippedNoiseSessionIds,
    skippedWatermarkUpdates,
    backlogRemaining,
    activeWorkingDirs: [...activeWorkingDirSet],
  }
}
