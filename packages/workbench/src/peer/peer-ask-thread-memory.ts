import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import { buildRouteKey, type LarkBotConfig } from '@workmate/channel-lark'
import type { LarkBridgeStore } from '../store.js'
import { extractValidAssistantText } from './peer-ask-budget.js'

export const MAX_PEER_ASK_THREAD_MEMORY_CHARS = 1_500
export const MAX_PEER_ASK_THREAD_MEMORY_TURNS = 2

const MAX_TAIL_EVENTS = 400
const MAX_PERSISTENCE_SCAN_EVENTS = 4_000
const READ_PAGE_SIZE = 200
const SINGLE_TURN_USER_CLIP = 240
const SINGLE_TURN_ASSISTANT_CLIP = 1_050
const MULTI_TURN_USER_CLIP = 180
const MULTI_TURN_ASSISTANT_CLIP = 430

export interface ThreadMemoryTurnSummary {
  readonly userText?: string
  readonly assistantText: string
}

export interface PeerAskThreadMemoryStore {
  readonly getBinding?: LarkBridgeStore['getBinding']
  readonly findLatestCollabBotSessionInThread?: LarkBridgeStore['findLatestCollabBotSessionInThread']
  readonly listManagedSessionsForBot?: LarkBridgeStore['listManagedSessionsForBot']
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function clipText(raw: string, maxChars: number): string {
  const clean = raw.replace(/\s+/g, ' ').trim()
  if (maxChars <= 0) return ''
  if (clean.length <= maxChars) return clean
  return `${clean.slice(0, Math.max(1, maxChars - 1)).trim()}…`
}

function extractCompactUserPromptText(event: SessionEvent): string | undefined {
  if (event.type !== 'user/message') return undefined
  const data = event.data as
    | {
        readonly content?: readonly ContentBlock[]
        readonly message?: { readonly content?: readonly ContentBlock[] }
      }
    | undefined
  const blocks = data?.content ?? data?.message?.content ?? []
  const raw = blocks
    .filter(
      (b): b is Extract<ContentBlock, { type: 'text' }> =>
        Boolean(b) && b.type === 'text' && typeof b.text === 'string',
    )
    .map((b) => b.text)
    .join('\n')
  if (!raw.trim()) return undefined

  // Strip injected <system_reminder> blocks so only the actual user/handoff request remains.
  const withoutReminders = raw
    .replace(/<system_reminder>[\s\S]*?<\/system_reminder>/gi, ' ')
    .replace(/<\/?user_message>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return withoutReminders || undefined
}

/**
 * Resolves the target bot's own most recent non-ephemeral session within the same
 * `(targetBot.id, chatId, threadAnchors)` scope using strictly local SQLite lookups.
 * Enforces strict bot + chat isolation so cross-bot or cross-chat context can NEVER leak.
 */
export function resolveTargetBotThreadSessionId(input: {
  readonly store: PeerAskThreadMemoryStore
  readonly targetBot: Pick<LarkBotConfig, 'id' | 'larkAppId'>
  readonly chatId: string
  readonly threadAnchors?: ReadonlySet<string>
  readonly excludeSessionId?: string
}): string | undefined {
  const { store, targetBot, chatId, excludeSessionId } = input
  const cleanChatId = chatId.trim()
  const cleanExclude = excludeSessionId?.trim() || ''
  if (!targetBot.id || !cleanChatId) return undefined

  const anchors = [...(input.threadAnchors ?? [])].map((a) => a.trim()).filter(Boolean)

  // 1. Live thread route binding(s) strictly owned by (targetBot.id, chatId).
  if (anchors.length > 0 && typeof store.getBinding === 'function') {
    let bestBinding: { readonly sessionId: string; readonly lastActivityMs: number } | undefined
    for (const anchor of anchors) {
      const routeKey = buildRouteKey(targetBot.larkAppId, cleanChatId, anchor)
      const binding = store.getBinding(routeKey)
      if (!binding) continue
      if (binding.botId !== targetBot.id || binding.chatId !== cleanChatId) continue
      if (!binding.sessionId || binding.sessionId === cleanExclude) continue
      if (!bestBinding || binding.lastActivityMs > bestBinding.lastActivityMs) {
        bestBinding = { sessionId: binding.sessionId, lastActivityMs: binding.lastActivityMs }
      }
    }
    if (bestBinding) return bestBinding.sessionId
  }

  // 2. Indexed `collab_task_sessions` lookup strictly scoped to (targetBot.id, chatId, anchors).
  if (anchors.length > 0 && typeof store.findLatestCollabBotSessionInThread === 'function') {
    const collabRow = store.findLatestCollabBotSessionInThread(targetBot.id, cleanChatId, anchors, {
      ...(cleanExclude ? { excludeSessionId: cleanExclude } : {}),
    })
    if (
      collabRow &&
      collabRow.botId === targetBot.id &&
      collabRow.chatId === cleanChatId &&
      collabRow.roleKind !== 'peer_ask' &&
      collabRow.sessionId &&
      collabRow.sessionId !== cleanExclude
    ) {
      return collabRow.sessionId
    }
  }

  // 3. Fallback to `managed_sessions` strictly matching (targetBot.id, chatId) + thread routeKey.
  if (anchors.length > 0 && typeof store.listManagedSessionsForBot === 'function') {
    const expectedRouteKeys = new Set(
      anchors.map((anchor) => buildRouteKey(targetBot.larkAppId, cleanChatId, anchor)),
    )
    const managed = store.listManagedSessionsForBot(targetBot.id)
    for (const row of managed) {
      if (row.botId !== targetBot.id || row.chatId !== cleanChatId) continue
      if (row.trigger === 'peer-ask') continue
      if (!row.sessionId || row.sessionId === cleanExclude) continue
      if (row.routeKey && expectedRouteKeys.has(row.routeKey)) {
        return row.sessionId
      }
    }
  }

  // 4. Exact per-chat route binding (matches ONLY when the group runs in per_chat mode,
  // never matching per_thread keys which use a thread/message anchor scope).
  if (typeof store.getBinding === 'function') {
    const chatRouteKey = buildRouteKey(targetBot.larkAppId, cleanChatId, 'chat')
    const chatBinding = store.getBinding(chatRouteKey)
    if (
      chatBinding &&
      chatBinding.botId === targetBot.id &&
      chatBinding.chatId === cleanChatId &&
      chatBinding.routeKey === chatRouteKey &&
      chatBinding.sessionId &&
      chatBinding.sessionId !== cleanExclude
    ) {
      return chatBinding.sessionId
    }
  }

  return undefined
}

async function loadLocalSessionEventsTail(
  ctx: Context,
  sessionId: string,
): Promise<readonly SessionEvent[] | undefined> {
  const sid = brandString<SessionId>(sessionId)
  const sessionsSvc = ctx.sessions as { get?: (id: SessionId) => Session | undefined } | undefined
  const live = sessionsSvc?.get?.(sid)
  if (live && typeof live.snapshotEvents === 'function') {
    const snap = live.snapshotEvents()
    if (snap.length > 0) return snap.slice(-MAX_TAIL_EVENTS)
  }

  const persistence =
    typeof ctx.get === 'function'
      ? (ctx.get('sessionPersistence' as never) as SessionPersistence | undefined)
      : undefined
  if (!persistence || typeof persistence.open !== 'function') return undefined

  try {
    const handle = await persistence.open(sid, 'read')
    try {
      const tailEvents: SessionEvent[] = []
      let offset = 0
      let scanned = 0
      while (scanned < MAX_PERSISTENCE_SCAN_EVENTS) {
        const res = await handle.read(offset, READ_PAGE_SIZE)
        if (!res.events || res.events.length === 0) break
        tailEvents.push(...res.events)
        if (tailEvents.length > MAX_TAIL_EVENTS) {
          tailEvents.splice(0, tailEvents.length - MAX_TAIL_EVENTS)
        }
        offset += res.events.length
        scanned += res.events.length
        if (res.events.length < READ_PAGE_SIZE) break
      }
      return tailEvents
    } finally {
      await handle.close().catch(() => {})
    }
  } catch {
    return undefined
  }
}

/**
 * Extracts the latest 1~2 completed valid user/assistant turn summaries from a session
 * event slice, skipping bulky tool call/result payloads, reasoning blocks, and silent sentinels.
 */
export function extractRecentValidTurnsFromEvents(
  events: readonly SessionEvent[],
  maxTurns = MAX_PEER_ASK_THREAD_MEMORY_TURNS,
): readonly ThreadMemoryTurnSummary[] {
  if (!events || events.length === 0 || maxTurns <= 0) return []
  const turns: Array<{ userText?: string; assistantText?: string }> = []
  let current: { userText?: string; assistantText?: string } | undefined

  for (const ev of events) {
    if (ev.type === 'user/message') {
      const userText = extractCompactUserPromptText(ev)
      if (!userText) continue
      current = { userText }
      turns.push(current)
      continue
    }
    if (ev.type === 'assistant/message') {
      const assistantText = extractValidAssistantText(ev)
      if (!assistantText) continue
      if (!current) {
        current = { assistantText }
        turns.push(current)
      } else {
        // Keep the latest valid assistant text within the turn (final conclusion & artifact links).
        current.assistantText = assistantText
      }
    }
  }

  const completed = turns.filter(
    (t): t is ThreadMemoryTurnSummary => typeof t.assistantText === 'string' && t.assistantText.length > 0,
  )
  return completed.slice(-maxTurns)
}

/**
 * Formats `<target_thread_memory session_id="...">` strictly within `maxChars` (default 1,500).
 */
export function composeTargetThreadMemoryReminder(
  sessionId: string,
  turns: readonly ThreadMemoryTurnSummary[],
  maxChars = MAX_PEER_ASK_THREAD_MEMORY_CHARS,
): string | undefined {
  const cleanSid = sessionId.trim()
  if (!cleanSid || turns.length === 0) return undefined

  const sliced = turns.slice(-MAX_PEER_ASK_THREAD_MEMORY_TURNS)
  const userClip = sliced.length === 1 ? SINGLE_TURN_USER_CLIP : MULTI_TURN_USER_CLIP
  const assistantClip = sliced.length === 1 ? SINGLE_TURN_ASSISTANT_CLIP : MULTI_TURN_ASSISTANT_CLIP

  const openTag = `<target_thread_memory session_id="${escapeXmlAttr(cleanSid)}">`
  const closeTag = '</target_thread_memory>'
  const header = `你在当前话题已有会话的最近 ${sliced.length} 轮只读摘要（仅供衔接已有结论与产物路径，无需翻查磁盘日志）：`

  const bodyLines: string[] = [header]
  sliced.forEach((turn, idx) => {
    bodyLines.push(`[第 ${idx + 1} 轮]`)
    if (turn.userText) {
      const clippedUser = clipText(turn.userText, userClip)
      if (clippedUser) bodyLines.push(`- 请求：${clippedUser}`)
    }
    const clippedAssistant = clipText(turn.assistantText, assistantClip)
    if (clippedAssistant) bodyLines.push(`- 你的结论：${clippedAssistant}`)
  })

  const body = bodyLines.join('\n')
  const full = `${openTag}\n${body}\n${closeTag}`
  if (full.length <= maxChars) return full

  const overhead = openTag.length + closeTag.length + 2 // two newlines
  const maxBodyChars = Math.max(0, maxChars - overhead)
  if (maxBodyChars <= 1) return undefined
  const trimmedBody = `${body.slice(0, maxBodyChars - 1).trimEnd()}…`
  return `${openTag}\n${trimmedBody}\n${closeTag}`
}

/**
 * Resolves the target bot's own existing session in `(targetBot.id, chatId, threadAnchors)`,
 * reads only local session events (zero Feishu HTTP calls), and builds a strictly budgeted
 * `<target_thread_memory session_id="...">` reminder (`<= 1,500` chars).
 */
export async function buildPeerAskTargetThreadMemoryReminder(input: {
  readonly ctx: Context
  readonly store: PeerAskThreadMemoryStore
  readonly targetBot: Pick<LarkBotConfig, 'id' | 'larkAppId'>
  readonly chatId: string
  readonly threadAnchors?: ReadonlySet<string>
  readonly excludeSessionId?: string
}): Promise<string | undefined> {
  const sessionId = resolveTargetBotThreadSessionId({
    store: input.store,
    targetBot: input.targetBot,
    chatId: input.chatId,
    ...(input.threadAnchors ? { threadAnchors: input.threadAnchors } : {}),
    ...(input.excludeSessionId ? { excludeSessionId: input.excludeSessionId } : {}),
  })
  if (!sessionId) return undefined

  const events = await loadLocalSessionEventsTail(input.ctx, sessionId)
  if (!events || events.length === 0) return undefined

  const turns = extractRecentValidTurnsFromEvents(events, MAX_PEER_ASK_THREAD_MEMORY_TURNS)
  if (turns.length === 0) return undefined

  return composeTargetThreadMemoryReminder(sessionId, turns, MAX_PEER_ASK_THREAD_MEMORY_CHARS)
}
