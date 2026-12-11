import { brandString } from '@deepseek-ai/dsh-brand'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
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
import type { LarkManagedSession } from '../types.js'

const MAX_SESSIONS_PER_BATCH = 15
const MAX_BATCH_DIGEST_CHARS = 75_000
const READ_EVENTS_PAGE_SIZE = 200
const MAX_EVENTS_PER_SESSION = 2000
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
}

export interface PreparedDreamBatch {
  readonly selected: readonly PreparedDigestItem[]
  readonly consumedSessionIds: readonly string[]
  readonly skippedNoiseSessionIds: readonly string[]
  readonly backlogRemaining: number
  readonly activeWorkingDirs: readonly string[]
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

export function collectNewDreamSessions(
  store: Pick<LarkBridgeStore, 'listManagedSessionsForBot'>,
  botId: string,
  processedSet: ReadonlySet<string>,
): LarkManagedSession[] {
  return store
    .listManagedSessionsForBot(botId)
    .filter(
      (ms) =>
        !processedSet.has(ms.sessionId) &&
        ms.trigger !== 'dreaming' &&
        ms.trigger !== 'reminder' &&
        ms.chatId !== 'dream:internal',
    )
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
      const blocks = (ev.data as { content?: ReadonlyArray<{ type?: string; text?: string }> }).content ?? []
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

async function readSessionEvents(
  sessionId: string,
  liveSessionsSvc: { get?: (id: SessionId) => Session | undefined } | undefined,
  persistence: SessionPersistence | undefined,
): Promise<{ readonly events: readonly SessionEvent[]; readonly cwd?: string }> {
  const sid = brandString<SessionId>(sessionId)
  const live = liveSessionsSvc?.get?.(sid)
  if (live && typeof live.snapshotEvents === 'function') {
    const snap = live.snapshotEvents()
    const liveCwd = (live as { header?: { cwd?: string } }).header?.cwd
    if (snap.length > 0) {
      return {
        events: snap.slice(-MAX_EVENTS_PER_SESSION),
        ...(liveCwd ? { cwd: liveCwd } : {}),
      }
    }
  }
  if (!persistence) return { events: [] }
  try {
    const handle = await persistence.open(sid, 'read')
    try {
      const allEvents: SessionEvent[] = []
      let offset = 0
      while (allEvents.length < MAX_EVENTS_PER_SESSION) {
        const remaining = MAX_EVENTS_PER_SESSION - allEvents.length
        const pageSize = Math.min(READ_EVENTS_PAGE_SIZE, remaining)
        const res = await handle.read(offset, pageSize)
        if (!res.events || res.events.length === 0) break
        allEvents.push(...res.events)
        offset += res.events.length
        if (res.events.length < pageSize) break
      }
      const persistedCwd = handle.header?.cwd
      return {
        events: allEvents,
        ...(persistedCwd ? { cwd: persistedCwd } : {}),
      }
    } finally {
      await handle.close().catch(() => {})
    }
  } catch {
    return { events: [] }
  }
}

export async function prepareDreamTranscriptBatch(input: {
  readonly ctx: Context
  readonly store: Pick<LarkBridgeStore, 'getGroup'> & Partial<Pick<LarkBridgeStore, 'getEffectiveGroup'>>
  readonly bot: LarkBotConfig
  readonly candidates: readonly LarkManagedSession[]
  readonly maxSessionsPerRun: number
  readonly maxCharsPerSession: number
  readonly shouldAbort?: () => boolean
}): Promise<PreparedDreamBatch> {
  const { ctx, store, bot, candidates, maxSessionsPerRun, maxCharsPerSession, shouldAbort } = input
  const persistence = ctx.get('sessionPersistence') as SessionPersistence | undefined
  const liveSessionsSvc = ctx.sessions as unknown as
    | { get?: (id: SessionId) => Session | undefined }
    | undefined

  const selected: PreparedDigestItem[] = []
  const consumedSessionIds: string[] = []
  const skippedNoiseSessionIds: string[] = []
  const activeWorkingDirSet = new Set<string>()
  const listenerFingerprintIndex = new Map<string, number>()

  const limit = maxSessionsPerRun > 0 ? maxSessionsPerRun : Number.POSITIVE_INFINITY
  let scannedIndex = 0

  for (; scannedIndex < candidates.length && selected.length < limit; scannedIndex += 1) {
    if (shouldAbort?.()) break
    const ms = candidates[scannedIndex]!
    const { events, cwd } = await readSessionEvents(ms.sessionId, liveSessionsSvc, persistence)
    if (shouldAbort?.()) break
    const digest = summarizeSessionEvents(events, maxCharsPerSession)

    if (!digest.markdown || (ms.trigger === 'listener' && !digest.hasSubstantiveAgentReply)) {
      skippedNoiseSessionIds.push(ms.sessionId)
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
    })
  }

  const backlogRemaining = Math.max(0, candidates.length - scannedIndex)

  return {
    selected,
    consumedSessionIds,
    skippedNoiseSessionIds,
    backlogRemaining,
    activeWorkingDirs: [...activeWorkingDirSet],
  }
}
