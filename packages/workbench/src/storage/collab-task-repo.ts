import { extractPureUserIntent, extractRouteScope } from '@workmate/channel-lark'
import type { LarkSessionBinding } from '../types.js'
import type { BridgeDatabase } from './database.js'

export const DEFAULT_MAX_COLLAB_TASK_SESSIONS = 5_000
export const DEFAULT_COLLAB_TASK_RETENTION_MS = 90 * 24 * 60 * 60_000
const PRUNE_EVERY_N_WRITES = 50
const MAX_TASK_TITLE_CHARS = 60

export type CollabTaskRoleKind = 'member' | 'peer_ask' | 'schedule'
export type CollabTaskSessionScope = 'thread' | 'per_message' | 'chat'

export interface CollabTaskSessionRecord {
  readonly chatId: string
  readonly taskAnchor: string
  readonly sessionId: string
  readonly botId: string
  readonly roleKind: CollabTaskRoleKind
  readonly sessionScope: CollabTaskSessionScope
  readonly parentSessionId?: string
  readonly triggerMessageId?: string
  readonly threadId?: string
  readonly title: string
  readonly agentPreset: string
  readonly model?: string
  readonly originSenderName?: string
  readonly firstTurnAtMs: number
  readonly lastActivityMs: number
  readonly archivedAtMs?: number
}

export interface UpsertCollabTaskSessionInput {
  readonly chatId: string
  readonly taskAnchor: string
  readonly sessionId: string
  readonly botId: string
  readonly roleKind?: CollabTaskRoleKind
  readonly sessionScope?: CollabTaskSessionScope
  readonly parentSessionId?: string
  readonly triggerMessageId?: string
  readonly threadId?: string
  readonly title?: string
  readonly agentPreset?: string
  readonly model?: string
  readonly originSenderName?: string
  readonly firstTurnAtMs?: number
  readonly lastActivityMs?: number
  readonly archivedAtMs?: number | null
}

export interface PromoteCollabTaskAnchorResult {
  readonly promotedSessions: number
  readonly mergedConflicts: number
  readonly promotedEvents: number
}

interface CollabTaskSessionRow {
  readonly chat_id: string
  readonly task_anchor: string
  readonly session_id: string
  readonly bot_id: string
  readonly role_kind: string
  readonly session_scope: string
  readonly parent_session_id: string | null
  readonly trigger_message_id: string | null
  readonly thread_id: string | null
  readonly title: string
  readonly agent_preset: string
  readonly model: string | null
  readonly origin_sender_name: string | null
  readonly first_turn_at_ms: number
  readonly last_activity_ms: number
  readonly archived_at_ms: number | null
}

function normalizeRoleKind(raw: string | undefined): CollabTaskRoleKind {
  if (raw === 'peer_ask' || raw === 'schedule') return raw
  return 'member'
}

function normalizeSessionScope(raw: string | undefined): CollabTaskSessionScope {
  if (raw === 'per_message' || raw === 'chat') return raw
  return 'thread'
}

function hydrateRow(row: CollabTaskSessionRow): CollabTaskSessionRecord {
  return {
    chatId: row.chat_id,
    taskAnchor: row.task_anchor,
    sessionId: row.session_id,
    botId: row.bot_id,
    roleKind: normalizeRoleKind(row.role_kind),
    sessionScope: normalizeSessionScope(row.session_scope),
    ...(row.parent_session_id ? { parentSessionId: row.parent_session_id } : {}),
    ...(row.trigger_message_id ? { triggerMessageId: row.trigger_message_id } : {}),
    ...(row.thread_id ? { threadId: row.thread_id } : {}),
    title: row.title ?? '',
    agentPreset: row.agent_preset ?? '',
    ...(row.model ? { model: row.model } : {}),
    ...(row.origin_sender_name ? { originSenderName: row.origin_sender_name } : {}),
    firstTurnAtMs: Number(row.first_turn_at_ms),
    lastActivityMs: Number(row.last_activity_ms),
    ...(row.archived_at_ms !== null && row.archived_at_ms !== undefined
      ? { archivedAtMs: Number(row.archived_at_ms) }
      : {}),
  }
}

export function buildCollabTaskKey(chatId: string, taskAnchor: string): string {
  return `${chatId.trim()}:${taskAnchor.trim()}`
}

export function parseCollabTaskKey(
  rawTaskKey: string,
): { readonly chatId: string; readonly taskAnchor: string } | undefined {
  const clean = rawTaskKey.trim()
  const idx = clean.indexOf(':')
  if (idx <= 0) return undefined
  const chatId = clean.slice(0, idx).trim()
  const taskAnchor = clean.slice(idx + 1).trim()
  if (!chatId || !taskAnchor) return undefined
  return { chatId, taskAnchor }
}

export function extractNativeThreadFromBinding(
  binding?: Pick<LarkSessionBinding, 'routeKey' | 'aliasRouteKeys'>,
): string | undefined {
  if (!binding) return undefined
  const primaryScope = extractRouteScope(binding.routeKey).trim()
  if (primaryScope.startsWith('omt_')) return primaryScope
  for (const alias of binding.aliasRouteKeys ?? []) {
    const scope = extractRouteScope(alias).trim()
    if (scope.startsWith('omt_')) return scope
  }
  return undefined
}

/**
 * Resolves the canonical write-time `task_anchor` for a collaboration task:
 * 1. Native Feishu thread ID (`omt_*`) always wins whenever available.
 * 2. Otherwise falls back to the thread root / top-level message ID (`om_*`),
 *    avoiding synthetic `local_handoff_*` IDs whenever a real message anchor exists.
 */
export function resolveCanonicalTaskAnchor(input: {
  readonly sentThreadId?: string
  readonly threadId?: string
  readonly existingAnchor?: string
  readonly sentRootId?: string
  readonly rootId?: string
  readonly replyAnchorMessageId?: string
  readonly replyToMessageId?: string
  readonly sentMessageId?: string
  readonly messageId?: string
}): { readonly taskAnchor: string; readonly threadId?: string } | undefined {
  const nativeCandidates = [input.sentThreadId, input.threadId, input.existingAnchor]
  for (const raw of nativeCandidates) {
    const clean = raw?.trim()
    if (clean && clean.startsWith('omt_')) {
      return { taskAnchor: clean, threadId: clean }
    }
  }
  const messageCandidates = [
    input.sentRootId,
    input.rootId,
    input.replyAnchorMessageId,
    input.replyToMessageId,
    input.sentMessageId,
    input.existingAnchor,
    input.messageId,
  ]
  for (const raw of messageCandidates) {
    const clean = raw?.trim()
    if (clean) {
      return { taskAnchor: clean }
    }
  }
  return undefined
}

/**
 * Derives a clean initial task title (<= 60 chars) from inbound user text,
 * stripping prompt markup and `@` mentions.
 */
export function deriveInitialCollabTaskTitle(
  rawText: string | undefined,
  options: { readonly hasImages?: boolean } = {},
): string {
  const withoutAtTags = (rawText ?? '').replace(/<at\b[^>]*>[\s\S]*?<\/at>/gi, ' ')
  const pure = extractPureUserIntent(withoutAtTags)
  const clean = pure || (options.hasImages ? '图片消息' : '')
  return clean.slice(0, MAX_TASK_TITLE_CHARS).trim()
}

export class CollabTaskRepo {
  private writeCounter = 0

  constructor(
    private readonly db: BridgeDatabase,
    private readonly maxRows = DEFAULT_MAX_COLLAB_TASK_SESSIONS,
    private readonly retentionMs = DEFAULT_COLLAB_TASK_RETENTION_MS,
  ) {}

  upsertSession(input: UpsertCollabTaskSessionInput): boolean {
    const chatId = input.chatId.trim()
    const taskAnchor = input.taskAnchor.trim()
    const sessionId = input.sessionId.trim()
    const botId = input.botId.trim()
    if (!chatId || !taskAnchor || !sessionId || !botId) return false

    const now = Date.now()
    const firstTurnAtMs = Math.floor(input.firstTurnAtMs ?? now)
    const lastActivityMs = Math.floor(Math.max(firstTurnAtMs, input.lastActivityMs ?? now))
    const roleKind = normalizeRoleKind(input.roleKind)
    const sessionScope = normalizeSessionScope(input.sessionScope)
    const parentSessionId = input.parentSessionId?.trim() || null
    const triggerMessageId = input.triggerMessageId?.trim() || null
    const rawThreadId = input.threadId?.trim() || (taskAnchor.startsWith('omt_') ? taskAnchor : '')
    const threadId = rawThreadId || null
    const title = (input.title ?? '').trim().slice(0, MAX_TASK_TITLE_CHARS)
    const agentPreset = (input.agentPreset ?? '').trim()
    const model = input.model?.trim() || null
    const originSenderName = input.originSenderName?.trim() || null
    const archivedAtMs =
      typeof input.archivedAtMs === 'number' && Number.isFinite(input.archivedAtMs)
        ? Math.floor(input.archivedAtMs)
        : null

    this.db
      .prepare(
        `INSERT INTO collab_task_sessions (
           chat_id, task_anchor, session_id, bot_id, role_kind, session_scope,
           parent_session_id, trigger_message_id, thread_id, title, agent_preset,
           model, origin_sender_name, first_turn_at_ms, last_activity_ms, archived_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(chat_id, task_anchor, session_id) DO UPDATE SET
           bot_id = excluded.bot_id,
           role_kind = CASE
             WHEN collab_task_sessions.role_kind = 'member' THEN excluded.role_kind
             ELSE collab_task_sessions.role_kind
           END,
           session_scope = excluded.session_scope,
           parent_session_id = COALESCE(NULLIF(excluded.parent_session_id, ''), collab_task_sessions.parent_session_id),
           trigger_message_id = COALESCE(NULLIF(excluded.trigger_message_id, ''), collab_task_sessions.trigger_message_id),
           thread_id = COALESCE(NULLIF(excluded.thread_id, ''), collab_task_sessions.thread_id),
           title = CASE
             WHEN TRIM(collab_task_sessions.title) != '' THEN collab_task_sessions.title
             ELSE excluded.title
           END,
           agent_preset = CASE
             WHEN TRIM(excluded.agent_preset) != '' THEN excluded.agent_preset
             ELSE collab_task_sessions.agent_preset
           END,
           model = COALESCE(NULLIF(excluded.model, ''), collab_task_sessions.model),
           origin_sender_name = COALESCE(NULLIF(collab_task_sessions.origin_sender_name, ''), NULLIF(excluded.origin_sender_name, '')),
           first_turn_at_ms = MIN(collab_task_sessions.first_turn_at_ms, excluded.first_turn_at_ms),
           last_activity_ms = MAX(collab_task_sessions.last_activity_ms, excluded.last_activity_ms),
           archived_at_ms = excluded.archived_at_ms`,
      )
      .run(
        chatId,
        taskAnchor,
        sessionId,
        botId,
        roleKind,
        sessionScope,
        parentSessionId,
        triggerMessageId,
        threadId,
        title,
        agentPreset,
        model,
        originSenderName,
        firstTurnAtMs,
        lastActivityMs,
        archivedAtMs,
      )

    this.writeCounter += 1
    if (this.writeCounter >= PRUNE_EVERY_N_WRITES) {
      this.writeCounter = 0
      this.pruneOlderThan(now - this.retentionMs)
      this.trimExcess()
    }
    return true
  }

  /**
   * Conflict-safe atomic promotion of a temporary message-based anchor (`om_*`)
   * to a native Feishu thread ID (`omt_*`) across both `collab_task_sessions`
   * and `peer_collab_events` inside a single SQLite write transaction.
   */
  promoteAnchor(
    rawChatId: string,
    rawOldAnchor: string,
    rawNewThreadId: string,
  ): PromoteCollabTaskAnchorResult {
    const chatId = rawChatId.trim()
    const oldAnchor = rawOldAnchor.trim()
    const newThreadId = rawNewThreadId.trim()
    if (!chatId || !oldAnchor || !newThreadId || oldAnchor === newThreadId) {
      return { promotedSessions: 0, mergedConflicts: 0, promotedEvents: 0 }
    }

    return this.db.transaction(() => {
      const oldRows = this.db
        .prepare(
          `SELECT * FROM collab_task_sessions
            WHERE chat_id = ? AND task_anchor = ?`,
        )
        .all(chatId, oldAnchor) as unknown as CollabTaskSessionRow[]

      let mergedConflicts = 0
      const findExistingStmt = this.db.prepare(
        `SELECT * FROM collab_task_sessions
          WHERE chat_id = ? AND task_anchor = ? AND session_id = ?`,
      )
      const updateConflictStmt = this.db.prepare(
        `UPDATE collab_task_sessions
            SET role_kind = ?,
                parent_session_id = ?,
                trigger_message_id = ?,
                thread_id = ?,
                title = ?,
                agent_preset = ?,
                model = ?,
                origin_sender_name = ?,
                first_turn_at_ms = ?,
                last_activity_ms = ?,
                archived_at_ms = ?
          WHERE chat_id = ? AND task_anchor = ? AND session_id = ?`,
      )
      const deleteOldStmt = this.db.prepare(
        `DELETE FROM collab_task_sessions
          WHERE chat_id = ? AND task_anchor = ? AND session_id = ?`,
      )

      for (const oldRow of oldRows) {
        const existing = findExistingStmt.get(chatId, newThreadId, oldRow.session_id) as
          | CollabTaskSessionRow
          | undefined
        if (!existing) continue

        const mergedRoleKind =
          existing.role_kind === 'member' ? oldRow.role_kind : existing.role_kind
        const mergedTitle = existing.title.trim() ? existing.title : oldRow.title
        const mergedPreset = existing.agent_preset.trim()
          ? existing.agent_preset
          : oldRow.agent_preset
        const mergedModel = existing.model?.trim() || oldRow.model?.trim() || null
        const mergedParent =
          existing.parent_session_id?.trim() || oldRow.parent_session_id?.trim() || null
        const mergedTrigger =
          existing.trigger_message_id?.trim() || oldRow.trigger_message_id?.trim() || null
        const mergedOrigin =
          existing.origin_sender_name?.trim() || oldRow.origin_sender_name?.trim() || null
        const mergedFirst = Math.min(Number(existing.first_turn_at_ms), Number(oldRow.first_turn_at_ms))
        const mergedLast = Math.max(Number(existing.last_activity_ms), Number(oldRow.last_activity_ms))
        const mergedArchived =
          existing.archived_at_ms === null || oldRow.archived_at_ms === null
            ? null
            : Math.max(Number(existing.archived_at_ms), Number(oldRow.archived_at_ms))

        updateConflictStmt.run(
          mergedRoleKind,
          mergedParent,
          mergedTrigger,
          newThreadId,
          mergedTitle,
          mergedPreset,
          mergedModel,
          mergedOrigin,
          mergedFirst,
          mergedLast,
          mergedArchived,
          chatId,
          newThreadId,
          oldRow.session_id,
        )
        deleteOldStmt.run(chatId, oldAnchor, oldRow.session_id)
        mergedConflicts += 1
      }

      const promotedSessions = Number(
        this.db
          .prepare(
            `UPDATE collab_task_sessions
                SET task_anchor = ?,
                    thread_id = ?
              WHERE chat_id = ? AND task_anchor = ?`,
          )
          .run(newThreadId, newThreadId, chatId, oldAnchor).changes,
      )

      const promotedEvents = Number(
        this.db
          .prepare(
            `UPDATE peer_collab_events
                SET thread_anchor = ?,
                    thread_id = ?
              WHERE chat_id = ? AND thread_anchor = ?`,
          )
          .run(newThreadId, newThreadId, chatId, oldAnchor).changes,
      )

      return { promotedSessions, mergedConflicts, promotedEvents }
    })
  }

  updateTitleBySessionId(rawSessionId: string, rawTitle: string): number {
    const sessionId = rawSessionId.trim()
    const title = rawTitle.trim().slice(0, MAX_TASK_TITLE_CHARS)
    if (!sessionId || !title) return 0
    return Number(
      this.db
        .prepare(
          `UPDATE collab_task_sessions
              SET title = ?
            WHERE session_id = ?
              AND (session_scope != 'chat' OR TRIM(title) = '')
              AND title != ?`,
        )
        .run(title, sessionId, title).changes,
    )
  }

  touchSessionActivity(rawSessionId: string, nowMs = Date.now(), rawTaskAnchor?: string): number {
    const sessionId = rawSessionId.trim()
    if (!sessionId) return 0
    const ts = Math.floor(nowMs)
    const taskAnchor = rawTaskAnchor?.trim()
    if (taskAnchor) {
      return Number(
        this.db
          .prepare(
            `UPDATE collab_task_sessions
                SET last_activity_ms = MAX(last_activity_ms, ?)
              WHERE session_id = ? AND task_anchor = ?`,
          )
          .run(ts, sessionId, taskAnchor).changes,
      )
    }
    return Number(
      this.db
        .prepare(
          `UPDATE collab_task_sessions
              SET last_activity_ms = MAX(last_activity_ms, ?)
            WHERE session_id = ? AND session_scope != 'chat'`,
        )
        .run(ts, sessionId).changes,
    )
  }

  markSessionArchived(rawSessionId: string, nowMs = Date.now()): number {
    const sessionId = rawSessionId.trim()
    if (!sessionId) return 0
    return Number(
      this.db
        .prepare(
          `UPDATE collab_task_sessions
              SET archived_at_ms = ?
            WHERE session_id = ? AND archived_at_ms IS NULL`,
        )
        .run(Math.floor(nowMs), sessionId).changes,
    )
  }

  findLatestAnchorBySessionId(
    rawSessionId: string,
    rawChatId?: string,
  ): { readonly chatId: string; readonly taskAnchor: string; readonly threadId?: string } | undefined {
    const sessionId = rawSessionId.trim()
    if (!sessionId) return undefined
    const chatId = rawChatId?.trim()
    const row = (
      chatId
        ? this.db
            .prepare(
              `SELECT chat_id, task_anchor, thread_id
                 FROM collab_task_sessions
                WHERE session_id = ? AND chat_id = ?
                ORDER BY last_activity_ms DESC
                LIMIT 1`,
            )
            .get(sessionId, chatId)
        : this.db
            .prepare(
              `SELECT chat_id, task_anchor, thread_id
                 FROM collab_task_sessions
                WHERE session_id = ?
                ORDER BY last_activity_ms DESC
                LIMIT 1`,
            )
            .get(sessionId)
    ) as { chat_id: string; task_anchor: string; thread_id: string | null } | undefined
    if (!row) return undefined
    return {
      chatId: row.chat_id,
      taskAnchor: row.task_anchor,
      ...(row.thread_id ? { threadId: row.thread_id } : {}),
    }
  }

  findLatestSessionOwnership(
    rawSessionId: string,
  ): { readonly botId: string; readonly chatId: string } | undefined {
    const sessionId = rawSessionId.trim()
    if (!sessionId) return undefined
    const row = this.db
      .prepare(
        `SELECT bot_id, chat_id
           FROM collab_task_sessions
          WHERE session_id = ?
          ORDER BY last_activity_ms DESC
          LIMIT 1`,
      )
      .get(sessionId) as { bot_id?: string; chat_id?: string } | undefined
    if (!row?.bot_id || !row?.chat_id) return undefined
    return { botId: row.bot_id, chatId: row.chat_id }
  }

  listSessionsByTask(rawChatId: string, rawTaskAnchor: string): CollabTaskSessionRecord[] {
    const chatId = rawChatId.trim()
    const taskAnchor = rawTaskAnchor.trim()
    if (!chatId || !taskAnchor) return []
    const rows = this.db
      .prepare(
        `SELECT *
           FROM collab_task_sessions
          WHERE chat_id = ? AND task_anchor = ?
          ORDER BY first_turn_at_ms ASC,
                   CASE WHEN role_kind = 'peer_ask' THEN 1 ELSE 0 END ASC,
                   session_id ASC`,
      )
      .all(chatId, taskAnchor) as unknown as CollabTaskSessionRow[]
    return rows.map(hydrateRow)
  }

  /**
   * Finds the most recently active non-ephemeral (`role_kind != 'peer_ask'`) session
   * belonging strictly to `(botId, chatId)` within the given thread anchor set.
   */
  findLatestBotSessionInThread(
    rawBotId: string,
    rawChatId: string,
    rawAnchors: readonly string[],
    options: { readonly excludeSessionId?: string } = {},
  ): CollabTaskSessionRecord | undefined {
    const botId = rawBotId.trim()
    const chatId = rawChatId.trim()
    const anchors = [...new Set(rawAnchors.map((a) => a.trim()).filter(Boolean))].slice(0, 16)
    if (!botId || !chatId || anchors.length === 0) return undefined
    const placeholders = anchors.map(() => '?').join(', ')
    const excludeSessionId = options.excludeSessionId?.trim() || ''
    const row = (
      excludeSessionId
        ? this.db
            .prepare(
              `SELECT *
                 FROM collab_task_sessions
                WHERE bot_id = ?
                  AND chat_id = ?
                  AND role_kind != 'peer_ask'
                  AND session_id != ?
                  AND (task_anchor IN (${placeholders}) OR thread_id IN (${placeholders}))
                ORDER BY last_activity_ms DESC
                LIMIT 1`,
            )
            .get(botId, chatId, excludeSessionId, ...anchors, ...anchors)
        : this.db
            .prepare(
              `SELECT *
                 FROM collab_task_sessions
                WHERE bot_id = ?
                  AND chat_id = ?
                  AND role_kind != 'peer_ask'
                  AND (task_anchor IN (${placeholders}) OR thread_id IN (${placeholders}))
                ORDER BY last_activity_ms DESC
                LIMIT 1`,
            )
            .get(botId, chatId, ...anchors, ...anchors)
    ) as unknown as CollabTaskSessionRow | undefined
    return row ? hydrateRow(row) : undefined
  }

  trimExcess(limit = this.maxRows): number {
    const effectiveLimit = Math.floor(limit)
    if (effectiveLimit <= 0) return 0
    // Seek the activity index directly instead of running a full-table COUNT(*).
    const boundary = this.db
      .prepare(
        `SELECT last_activity_ms, rowid
           FROM collab_task_sessions
          ORDER BY last_activity_ms DESC, rowid DESC
          LIMIT 1 OFFSET ?`,
      )
      .get(effectiveLimit - 1) as { last_activity_ms?: number; rowid?: number } | undefined
    if (boundary?.last_activity_ms === undefined || boundary.rowid === undefined) return 0
    return Number(
      this.db
        .prepare(
          `DELETE FROM collab_task_sessions
            WHERE last_activity_ms < ?
               OR (last_activity_ms = ? AND rowid < ?)`,
        )
        .run(boundary.last_activity_ms, boundary.last_activity_ms, boundary.rowid).changes,
    )
  }

  pruneOlderThan(cutoffMs: number): number {
    return Number(
      this.db
        .prepare('DELETE FROM collab_task_sessions WHERE last_activity_ms < ?')
        .run(Math.floor(cutoffMs)).changes,
    )
  }
}
