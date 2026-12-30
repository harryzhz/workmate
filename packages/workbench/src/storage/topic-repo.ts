import { captureAdmissions, isLater, rememberDeliveredSources, sourceTime } from './topic-admissions.js'
import type { ExecutionResult } from '../topics/topic-execution.js'
import type { TaskOutcome } from '../topics/topic-lifecycle.js'
import { isTopicStatus, stripCapabilityLinks, type InboundLarkMessage, type TopicStatus, type TopicTitleSource } from '@workmate/channel-lark'
import { boardText } from '../topics/topic-board-privacy.js'
import type { BridgeDatabase } from './database.js'

export const DEFAULT_MAX_CHAT_TOPICS = 5_000
export const DEFAULT_CHAT_TOPIC_RETENTION_MS = 90 * 24 * 60 * 60_000
const PRUNE_EVERY_N_WRITES = 50
const DEFAULT_LIST_LIMIT = 15
const MAX_LIST_LIMIT = 100

export interface ChatTopicRecord {
  readonly chatId: string
  readonly topicAnchor: string
  readonly rootMessageId?: string
  readonly threadId?: string
  readonly ownerBotId: string
  readonly latestSessionId?: string
  readonly title: string
  readonly titleSource: TopicTitleSource
  readonly status: TopicStatus
  readonly statusReason?: string
  readonly statusReactionId?: string
  readonly statusReactionBotId?: string
  readonly statusReactionEmoji?: string
  readonly creatorOpenId?: string
  readonly creatorName?: string
  readonly lastActorBotId?: string
  readonly lastActorName?: string
  readonly turnCount: number
  readonly summaryText?: string
  readonly createdAtMs: number
  readonly updatedAtMs: number
  readonly closedAtMs?: number
  /** Most recent close, including after a reopen. */
  readonly lastClosedAtMs?: number
}

export interface ResolveChatTopicLookup {
  readonly topicAnchor?: string
  readonly rootMessageId?: string
  readonly threadId?: string
  readonly sessionId?: string
}

export interface UpsertChatTopicInput {
  readonly chatId: string
  readonly topicAnchor: string
  readonly rootMessageId?: string
  readonly threadId?: string
  readonly ownerBotId: string
  readonly latestSessionId?: string
  readonly title?: string
  readonly titleSource?: TopicTitleSource
  readonly status?: TopicStatus
  readonly statusReason?: string | null
  readonly creatorOpenId?: string
  readonly creatorName?: string
  readonly lastActorBotId?: string
  readonly lastActorName?: string
  readonly incrementTurnCount?: boolean
  readonly nowMs?: number
}

export interface ListChatTopicsOptions {
  readonly status?: TopicStatus
  readonly query?: string
  readonly limit?: number
  readonly offset?: number
  /** When present, only the rendered public title and matched public owner names are searchable. */
  readonly publicOwnerIds?: readonly string[]
}

export interface ListAllChatTopicsOptions extends ListChatTopicsOptions {
  readonly chatId?: string
  readonly botId?: string
}

export interface ChatTopicStatusCounts {
  readonly active: number
  readonly waiting: number
  readonly done: number
  readonly failed?: number
  readonly unverified?: number
}

export interface ChatTopicRow {
  readonly chat_id: string
  readonly topic_anchor: string
  readonly root_message_id: string | null
  readonly thread_id: string | null
  readonly owner_bot_id: string
  readonly latest_session_id: string | null
  readonly title: string
  readonly title_source: string
  readonly status: string
  readonly status_reason: string | null
  readonly status_reaction_id: string | null
  readonly status_reaction_bot_id: string | null
  readonly status_reaction_emoji: string | null
  readonly creator_open_id: string | null
  readonly creator_name: string | null
  readonly last_actor_bot_id: string | null
  readonly last_actor_name: string | null
  readonly turn_count: number
  readonly summary_text: string | null
  readonly created_at_ms: number
  readonly updated_at_ms: number
  readonly closed_at_ms: number | null
  readonly last_closed_at_ms: number | null
}

function normalizeStatus(raw: string | undefined): TopicStatus {
  return isTopicStatus(raw) ? raw : 'active'
}

function normalizeTitleSource(raw: string | undefined): TopicTitleSource {
  if (raw === 'llm' || raw === 'manual') return raw
  return 'heuristic'
}

export function hydrateRow(row: ChatTopicRow): ChatTopicRecord {
  const lastClosedAtMs = row.closed_at_ms ?? row.last_closed_at_ms
  return {
    chatId: row.chat_id,
    topicAnchor: row.topic_anchor,
    ...(row.root_message_id ? { rootMessageId: row.root_message_id } : {}),
    ...(row.thread_id ? { threadId: row.thread_id } : {}),
    ownerBotId: row.owner_bot_id,
    ...(row.latest_session_id ? { latestSessionId: row.latest_session_id } : {}),
    title: row.title ?? '',
    titleSource: normalizeTitleSource(row.title_source),
    status: normalizeStatus(row.status),
    ...(row.status_reason ? { statusReason: row.status_reason } : {}),
    ...(row.status_reaction_id ? { statusReactionId: row.status_reaction_id } : {}),
    ...(row.status_reaction_bot_id ? { statusReactionBotId: row.status_reaction_bot_id } : {}),
    ...(row.status_reaction_emoji ? { statusReactionEmoji: row.status_reaction_emoji } : {}),
    ...(row.creator_open_id ? { creatorOpenId: row.creator_open_id } : {}),
    ...(row.creator_name ? { creatorName: row.creator_name } : {}),
    ...(row.last_actor_bot_id ? { lastActorBotId: row.last_actor_bot_id } : {}),
    ...(row.last_actor_name ? { lastActorName: row.last_actor_name } : {}),
    turnCount: Number(row.turn_count ?? 0),
    ...(row.summary_text ? { summaryText: stripCapabilityLinks(row.summary_text) } : {}),
    createdAtMs: Number(row.created_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
    ...(lastClosedAtMs != null ? { lastClosedAtMs: Number(lastClosedAtMs) } : {}),
    ...(row.closed_at_ms !== null && row.closed_at_ms !== undefined
      ? { closedAtMs: Number(row.closed_at_ms) }
      : {}),
  }
}

function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`)
}

function titleSourceRank(source: TopicTitleSource): number {
  if (source === 'manual') return 3
  if (source === 'llm') return 2
  return 1
}

/**
 * Bounded SQLite repository for Feishu group topic ledgers (`chat_topics`).
 * All lookups, filtering, and status aggregations push down to SQLite indexes.
 */
export class TopicRepo {
  private writeCounter = 0

  constructor(
    private readonly db: BridgeDatabase,
    private readonly maxRows = DEFAULT_MAX_CHAT_TOPICS,
    private readonly retentionMs = DEFAULT_CHAT_TOPIC_RETENTION_MS,
  ) {
    this.db.registerTextFunction('workmate_board_title', title => boardText(title || '未命名话题'))
  }

  // Source identifiers stay inside the lifecycle code, never in topic DTOs.
  taskEvidence(key: Pick<ChatTopicRecord, 'chatId' | 'topicAnchor'>) {
    const row = this.db.prepare(
      `SELECT task_outcome AS outcome, task_source_at_ms AS sourceTime, task_source_id AS sourceId,
              task_follow_up_error AS followUpError, task_result_started_at_ms AS started, task_result_order AS seq
         FROM chat_topics WHERE chat_id = ? AND topic_anchor = ?`,
    ).get(key.chatId, key.topicAnchor) as {
      outcome: TaskOutcome | null; sourceTime: number | null; sourceId: string | null
      followUpError: string | null; started: number | null; seq: number | null
    } | undefined
    if (!row) return undefined
    const { started, seq, ...evidence } = row
    return { ...evidence, position: started != null && seq != null ? { startedAtMs: started, order: seq } : undefined }
  }

  recordFailedFollowUp(key: Pick<ChatTopicRecord, 'chatId' | 'topicAnchor'>): void {
    this.db.prepare(`UPDATE chat_topics SET task_follow_up_error = hex(randomblob(16)), task_outcome = 'failed'
      WHERE chat_id = ? AND topic_anchor = ? AND closed_at_ms IS NULL`).run(key.chatId, key.topicAnchor)
  }

  /** Called before an abandoned row cascades away, even after the service has stopped. */
  interruptAdmission(id: string): void {
    const [admission] = captureAdmissions(this.db, [{ id }])
    if (!admission) return
    const topic = this.getTopic(admission.chatId, admission.topicAnchor)
    if (!topic || (topic.status === 'done' && topic.statusReason !== 'auto_done')) return
    const last = this.taskEvidence(topic)
    if (isLater(last?.position, admission)) return
    this.recordTaskOutcome(topic, last?.followUpError ? 'failed' : 'interrupted', {
      source: { messageId: admission.messageId, createTimeMs: admission.sourceTime ?? undefined },
      sessionId: admission.sessionId ?? undefined,
      position: admission,
    })
  }

  recordTaskOutcome(
    key: Pick<ChatTopicRecord, 'chatId' | 'topicAnchor'>,
    outcome: TaskOutcome | null,
    result?: Pick<ExecutionResult, 'source' | 'sessionId' | 'position' | 'newerReceipt'>,
  ): void {
    const { source, position, sessionId, newerReceipt = false } = result ?? {}
    const time = source ? sourceTime(source) : null
    this.db.prepare(
      `UPDATE chat_topics SET task_outcome = $outcome,
         task_source_id = COALESCE($source, task_source_id),
         task_result_started_at_ms = CASE WHEN $source IS NULL THEN task_result_started_at_ms ELSE $started END,
         task_result_order = CASE WHEN $source IS NULL THEN task_result_order ELSE $seq END,
         task_source_at_ms = CASE WHEN $source IS NULL THEN task_source_at_ms ELSE $time END,
         task_result_session_id = CASE WHEN $source IS NULL THEN task_result_session_id ELSE $session END,
         latest_session_id = CASE WHEN $newerReceipt THEN latest_session_id ELSE COALESCE($session, latest_session_id) END,
         task_follow_up_error = CASE WHEN $outcome IN ('delivered', 'manual_reopen') THEN NULL ELSE task_follow_up_error END
       WHERE chat_id = $chat AND topic_anchor = $anchor`,
    ).run({
      $started: position?.startedAtMs ?? null, $seq: position?.order ?? null, $newerReceipt: Number(newerReceipt),
      $outcome: outcome, $source: source?.messageId ?? null, $time: time, $session: sessionId ?? null,
      $chat: key.chatId, $anchor: key.topicAnchor,
    })
  }

  getTopic(rawChatId: string, rawTopicAnchor: string): ChatTopicRecord | undefined {
    const chatId = rawChatId.trim()
    const topicAnchor = rawTopicAnchor.trim()
    if (!chatId || !topicAnchor) return undefined
    const row = this.db
      .prepare('SELECT * FROM chat_topics WHERE chat_id = ? AND topic_anchor = ? LIMIT 1')
      .get(chatId, topicAnchor) as ChatTopicRow | undefined
    return row ? hydrateRow(row) : undefined
  }

  findTopicByThread(rawChatId: string, rawThreadId: string): ChatTopicRecord | undefined {
    const chatId = rawChatId.trim()
    const threadId = rawThreadId.trim()
    if (!chatId || !threadId) return undefined
    const row = this.db
      .prepare(
        `SELECT * FROM chat_topics
          WHERE chat_id = ? AND (thread_id = ? OR topic_anchor = ?)
          ORDER BY updated_at_ms DESC
          LIMIT 1`,
      )
      .get(chatId, threadId, threadId) as ChatTopicRow | undefined
    return row ? hydrateRow(row) : undefined
  }

  findTopicByRootMessage(rawChatId: string, rawRootMessageId: string): ChatTopicRecord | undefined {
    const chatId = rawChatId.trim()
    const rootMessageId = rawRootMessageId.trim()
    if (!chatId || !rootMessageId) return undefined
    const direct = this.getTopic(chatId, rootMessageId)
    if (direct) return direct
    const row = this.db
      .prepare(
        `SELECT * FROM chat_topics
          WHERE chat_id = ? AND root_message_id = ?
          ORDER BY updated_at_ms DESC
          LIMIT 1`,
      )
      .get(chatId, rootMessageId) as ChatTopicRow | undefined
    return row ? hydrateRow(row) : undefined
  }

  findTopicBySession(rawSessionId: string, rawChatId?: string): ChatTopicRecord | undefined {
    const sessionId = rawSessionId.trim()
    if (!sessionId) return undefined
    const chatId = rawChatId?.trim()
    const row = (
      chatId
        ? this.db
            .prepare(
              `SELECT * FROM chat_topics
                WHERE latest_session_id = ? AND chat_id = ?
                ORDER BY updated_at_ms DESC
                LIMIT 1`,
            )
            .get(sessionId, chatId)
        : this.db
            .prepare(
              `SELECT * FROM chat_topics
                WHERE latest_session_id = ?
                ORDER BY updated_at_ms DESC
                LIMIT 1`,
            )
            .get(sessionId)
    ) as ChatTopicRow | undefined
    return row ? hydrateRow(row) : undefined
  }

  /** A shared session alone cannot distinguish two roots in the same group. */
  findUniqueSessionTopic(chatId: string, sessionId: string): ChatTopicRecord | undefined {
    if (!chatId.trim() || !sessionId.trim()) return undefined
    const rows = this.db.prepare(
      'SELECT * FROM chat_topics WHERE latest_session_id = ? AND chat_id = ? LIMIT 2',
    ).all(sessionId.trim(), chatId.trim()) as unknown as ChatTopicRow[]
    return rows.length === 1 ? hydrateRow(rows[0]!) : undefined
  }

  resolveTopic(rawChatId: string, lookup: ResolveChatTopicLookup): ChatTopicRecord | undefined {
    const chatId = rawChatId.trim()
    if (!chatId) return undefined
    if (lookup.topicAnchor?.trim()) {
      const hit = this.getTopic(chatId, lookup.topicAnchor)
      if (hit) return hit
    }
    if (lookup.rootMessageId?.trim()) {
      const hit = this.findTopicByRootMessage(chatId, lookup.rootMessageId)
      if (hit) return hit
    }
    if (lookup.threadId?.trim()) {
      const hit = this.findTopicByThread(chatId, lookup.threadId)
      if (hit) return hit
    }
    // A shared session can point at a different thread. Only use it without an anchor.
    if (lookup.topicAnchor?.trim() || lookup.rootMessageId?.trim() || lookup.threadId?.trim()) return undefined
    if (lookup.sessionId?.trim()) {
      const hit = this.findTopicBySession(lookup.sessionId, chatId)
      if (hit) return hit
    }
    return undefined
  }

  listManagedReactions(botId: string) {
    return this.db.prepare(
      `SELECT chat_id AS chatId, topic_anchor AS topicAnchor,
              root_message_id AS rootMessageId, status_reaction_id AS statusReactionId
         FROM chat_topics
        WHERE status_reaction_id IS NOT NULL
          AND COALESCE(status_reaction_bot_id, owner_bot_id) = ?
        LIMIT ?`,
    ).all(botId, MAX_LIST_LIMIT) as Array<{
      chatId: string
      topicAnchor: string
      rootMessageId: string | null
      statusReactionId: string
    }>
  }

  hasManagedStatusReaction(
    rawBotId: string,
    rawRootMessageId: string,
    rawReactionId: string,
  ): boolean {
    const botId = rawBotId.trim()
    const rootMessageId = rawRootMessageId.trim()
    const reactionId = rawReactionId.trim()
    if (!botId || !rootMessageId || !reactionId) return false
    const hit = this.db
      .prepare(
        `SELECT 1 AS found FROM chat_topics
          WHERE root_message_id = ?
            AND status_reaction_bot_id = ?
            AND status_reaction_id = ?
          LIMIT 1`,
      )
      .get(rootMessageId, botId, reactionId) as { found?: number } | undefined
    return Boolean(hit?.found)
  }

  creditReply(input: UpsertChatTopicInput, sources: readonly InboundLarkMessage[]): ChatTopicRecord | undefined {
    return this.db.transaction(() => {
      const saved = this.upsertTopic(input)
      if (saved && sources.length) rememberDeliveredSources(this.db, saved, sources)
      return saved
    })
  }

  upsertTopic(input: UpsertChatTopicInput): ChatTopicRecord | undefined {
    const chatId = input.chatId.trim()
    const requestedAnchor = input.topicAnchor.trim()
    const ownerBotId = input.ownerBotId.trim()
    if (!chatId || !requestedAnchor || !ownerBotId) return undefined

    const nowMs = Math.floor(input.nowMs ?? Date.now())
    const rootMessageId = input.rootMessageId?.trim() || null
    const threadId = input.threadId?.trim() || null
    const latestSessionId = input.latestSessionId?.trim() || null
    const incomingTitle = (input.title ?? '').trim()
    const incomingSource = normalizeTitleSource(input.titleSource)
    const creatorOpenId = input.creatorOpenId?.trim() || null
    const creatorName = input.creatorName?.trim() || null
    const lastActorBotId = input.lastActorBotId?.trim() || null
    const lastActorName = input.lastActorName?.trim() || null

    const existing = this.resolveTopic(chatId, {
      topicAnchor: requestedAnchor,
      ...(rootMessageId ? { rootMessageId } : {}),
      ...(threadId ? { threadId } : {}),
    })

    if (!existing) {
      return this.insertNewTopic(input, {
        chatId,
        topicAnchor: requestedAnchor,
        rootMessageId,
        threadId,
        ownerBotId,
        latestSessionId,
        incomingTitle,
        incomingSource,
        creatorOpenId,
        creatorName,
        lastActorBotId,
        lastActorName,
        nowMs,
      })
    }

    return this.updateExistingTopic(existing, input, {
      rootMessageId,
      threadId,
      latestSessionId,
      incomingTitle,
      incomingSource,
      creatorOpenId,
      creatorName,
      lastActorBotId,
      lastActorName,
      nowMs,
    })
  }

  private insertNewTopic(
    input: UpsertChatTopicInput,
    fields: {
      readonly chatId: string
      readonly topicAnchor: string
      readonly rootMessageId: string | null
      readonly threadId: string | null
      readonly ownerBotId: string
      readonly latestSessionId: string | null
      readonly incomingTitle: string
      readonly incomingSource: TopicTitleSource
      readonly creatorOpenId: string | null
      readonly creatorName: string | null
      readonly lastActorBotId: string | null
      readonly lastActorName: string | null
      readonly nowMs: number
    },
  ): ChatTopicRecord | undefined {
    const status = normalizeStatus(input.status)
    const statusReason = input.statusReason?.trim() || null
    const closedAtMs = status === 'done' ? fields.nowMs : null
    const turnCount = input.incrementTurnCount ? 1 : 0
    this.db
      .prepare(
        `INSERT INTO chat_topics (
           chat_id, topic_anchor, root_message_id, thread_id, owner_bot_id,
           latest_session_id, title, title_source, status, status_reason,
           creator_open_id, creator_name, last_actor_bot_id, last_actor_name,
           turn_count, created_at_ms, updated_at_ms, closed_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        fields.chatId,
        fields.topicAnchor,
        fields.rootMessageId,
        fields.threadId,
        fields.ownerBotId,
        fields.latestSessionId,
        fields.incomingTitle,
        fields.incomingSource,
        status,
        statusReason,
        fields.creatorOpenId,
        fields.creatorName,
        fields.lastActorBotId,
        fields.lastActorName,
        turnCount,
        fields.nowMs,
        fields.nowMs,
        closedAtMs,
      )
    this.maybePrune(fields.nowMs)
    return this.getTopic(fields.chatId, fields.topicAnchor)
  }

  private updateExistingTopic(
    existing: ChatTopicRecord,
    input: UpsertChatTopicInput,
    fields: {
      readonly rootMessageId: string | null
      readonly threadId: string | null
      readonly latestSessionId: string | null
      readonly incomingTitle: string
      readonly incomingSource: TopicTitleSource
      readonly creatorOpenId: string | null
      readonly creatorName: string | null
      readonly lastActorBotId: string | null
      readonly lastActorName: string | null
      readonly nowMs: number
    },
  ): ChatTopicRecord | undefined {
    const shouldReplaceTitle =
      Boolean(fields.incomingTitle) &&
      (!existing.title.trim() ||
        (input.incrementTurnCount && !existing.turnCount && existing.titleSource === 'heuristic') ||
        fields.incomingSource === 'manual' ||
        (fields.incomingSource === 'llm' && existing.titleSource !== 'manual') ||
        titleSourceRank(fields.incomingSource) > titleSourceRank(existing.titleSource))

    const nextTitle = shouldReplaceTitle ? fields.incomingTitle : existing.title
    const nextTitleSource = shouldReplaceTitle ? fields.incomingSource : existing.titleSource
    const nextStatus = input.status ? normalizeStatus(input.status) : existing.status
    const nextStatusReason =
      input.statusReason === undefined
        ? (existing.statusReason ?? null)
        : input.statusReason
          ? input.statusReason.trim()
          : null
    const nextClosedAtMs =
      nextStatus === 'done' && nextStatusReason !== 'auto_done'
        ? (existing.closedAtMs ?? fields.nowMs)
        : input.status
          ? null
          : (existing.closedAtMs ?? null)
    const nextTurnCount = existing.turnCount + (input.incrementTurnCount ? 1 : 0)

    this.db
      .prepare(
        `UPDATE chat_topics
            SET root_message_id = COALESCE(NULLIF(?, ''), root_message_id),
                thread_id = COALESCE(NULLIF(?, ''), thread_id),
                latest_session_id = COALESCE(NULLIF(?, ''), latest_session_id),
                title = ?,
                title_source = ?,
                status = ?,
                status_reason = ?,
                creator_open_id = COALESCE(NULLIF(creator_open_id, ''), NULLIF(?, '')),
                creator_name = COALESCE(NULLIF(creator_name, ''), NULLIF(?, '')),
                last_actor_bot_id = COALESCE(NULLIF(?, ''), last_actor_bot_id),
                last_actor_name = COALESCE(NULLIF(?, ''), last_actor_name),
                turn_count = ?,
                updated_at_ms = MAX(updated_at_ms, ?),
                closed_at_ms = ?
          WHERE chat_id = ? AND topic_anchor = ?`,
      )
      .run(
        fields.rootMessageId ?? '',
        fields.threadId ?? '',
        fields.latestSessionId ?? '',
        nextTitle,
        nextTitleSource,
        nextStatus,
        nextStatusReason,
        fields.creatorOpenId ?? '',
        fields.creatorName ?? '',
        fields.lastActorBotId ?? '',
        fields.lastActorName ?? '',
        nextTurnCount,
        fields.nowMs,
        nextClosedAtMs,
        existing.chatId,
        existing.topicAnchor,
      )
    this.maybePrune(fields.nowMs)
    return this.getTopic(existing.chatId, existing.topicAnchor)
  }

  updateTitle(
    rawChatId: string,
    rawTopicAnchor: string,
    rawTitle: string,
    source: TopicTitleSource,
    options: { readonly forceManual?: boolean; readonly updatedAtMs?: number } = {},
  ): ChatTopicRecord | undefined {
    const chatId = rawChatId.trim()
    const topicAnchor = rawTopicAnchor.trim()
    const title = rawTitle.trim()
    if (!chatId || !topicAnchor || !title) return undefined

    const existing = this.getTopic(chatId, topicAnchor)
    if (!existing) return undefined
    const effectiveSource: TopicTitleSource = options.forceManual ? 'manual' : source
    if (effectiveSource === 'llm' && existing.titleSource === 'manual') {
      return existing
    }
    if (effectiveSource === 'heuristic' && existing.title.trim()) {
      return existing
    }
    const nowMs = Math.floor(options.updatedAtMs ?? Date.now())
    this.db
      .prepare(
        `UPDATE chat_topics
            SET title = ?,
                title_source = ?,
                updated_at_ms = MAX(updated_at_ms, ?)
          WHERE chat_id = ? AND topic_anchor = ?`,
      )
      .run(title, effectiveSource, nowMs, chatId, topicAnchor)
    return this.getTopic(chatId, topicAnchor)
  }

  updateStatus(
    rawChatId: string,
    rawTopicAnchor: string,
    status: TopicStatus,
    options: {
      readonly reason?: string | null
      readonly updatedAtMs?: number
      readonly closedAtMs?: number | null
    } = {},
  ): ChatTopicRecord | undefined {
    const chatId = rawChatId.trim()
    const topicAnchor = rawTopicAnchor.trim()
    if (!chatId || !topicAnchor) return undefined
    const existing = this.getTopic(chatId, topicAnchor)
    if (!existing) return undefined

    const nowMs = Math.floor(options.updatedAtMs ?? Date.now())
    const nextReason =
      options.reason === undefined
        ? (existing.statusReason ?? null)
        : options.reason
          ? options.reason.trim()
          : null
    const nextClosedAt =
      options.closedAtMs !== undefined
        ? options.closedAtMs
        : status === 'done'
          ? (existing.closedAtMs ?? nowMs)
          : null

    const result = this.db
      .prepare(
        `UPDATE chat_topics
            SET status = ?,
                status_reason = ?,
                updated_at_ms = MAX(updated_at_ms, ?),
                closed_at_ms = ?
          WHERE chat_id = ? AND topic_anchor = ?`,
      )
      .run(status, nextReason, nowMs, nextClosedAt, chatId, topicAnchor)
    if (!result.changes) return undefined
    const saved = this.getTopic(chatId, topicAnchor)
    return saved?.status === status ? saved : undefined
  }

  updateOwnerBotId(
    rawChatId: string,
    rawTopicAnchor: string,
    rawOwnerBotId: string,
  ): ChatTopicRecord | undefined {
    const chatId = rawChatId.trim()
    const topicAnchor = rawTopicAnchor.trim()
    const ownerBotId = rawOwnerBotId.trim()
    if (!chatId || !topicAnchor || !ownerBotId) return undefined
    this.db
      .prepare(
        `UPDATE chat_topics
            SET owner_bot_id = ?
          WHERE chat_id = ? AND topic_anchor = ?`,
      )
      .run(ownerBotId, chatId, topicAnchor)
    return this.getTopic(chatId, topicAnchor)
  }

  updateReactionState(
    rawChatId: string,
    rawTopicAnchor: string,
    state: {
      readonly reactionId: string | null
      readonly botId: string | null
      readonly emoji: string | null
    },
  ): ChatTopicRecord | undefined {
    const chatId = rawChatId.trim()
    const topicAnchor = rawTopicAnchor.trim()
    if (!chatId || !topicAnchor) return undefined
    this.db
      .prepare(
        `UPDATE chat_topics
            SET status_reaction_id = ?,
                status_reaction_bot_id = ?,
                status_reaction_emoji = ?
          WHERE chat_id = ? AND topic_anchor = ?`,
      )
      .run(
        state.reactionId?.trim() || null,
        state.botId?.trim() || null,
        state.emoji?.trim() || null,
        chatId,
        topicAnchor,
      )
    return this.getTopic(chatId, topicAnchor)
  }

  updateSummary(
    rawChatId: string,
    rawTopicAnchor: string,
    rawSummaryText: string,
    updatedAtMs = Date.now(),
  ): ChatTopicRecord | undefined {
    const chatId = rawChatId.trim()
    const topicAnchor = rawTopicAnchor.trim()
    const summaryText = stripCapabilityLinks(rawSummaryText.trim())
    if (!chatId || !topicAnchor || !summaryText) return undefined
    this.db
      .prepare(
        `UPDATE chat_topics
            SET summary_text = ?,
                updated_at_ms = MAX(updated_at_ms, ?)
          WHERE chat_id = ? AND topic_anchor = ?`,
      )
      .run(summaryText, Math.floor(updatedAtMs), chatId, topicAnchor)
    return this.getTopic(chatId, topicAnchor)
  }

  private buildFilterClause(options: ListAllChatTopicsOptions): { readonly whereSql: string; readonly params: Array<string | number> } {
    const where: string[] = []
    const params: Array<string | number> = []

    const chatId = options.chatId?.trim()
    if (chatId) {
      where.push('chat_id = ?')
      params.push(chatId)
    }
    const botId = options.botId?.trim()
    if (botId) {
      where.push('(owner_bot_id = ? OR last_actor_bot_id = ?)')
      params.push(botId, botId)
    }
    if (options.status) {
      where.push('status = ?')
      params.push(options.status)
    }
    const query = options.query?.trim()
    if (query) {
      const pattern = `%${escapeLikePattern(query)}%`
      if (options.publicOwnerIds) {
        where.push(
          `(workmate_board_title(title) LIKE ? ESCAPE '\\' OR owner_bot_id IN (SELECT value FROM json_each(?)))`,
        )
        params.push(pattern, JSON.stringify(options.publicOwnerIds))
      } else {
        where.push(
          `(title LIKE ? ESCAPE '\\' OR COALESCE(creator_name, '') LIKE ? ESCAPE '\\' OR COALESCE(last_actor_name, '') LIKE ? ESCAPE '\\')`,
        )
        params.push(pattern, pattern, pattern)
      }
    }
    return {
      whereSql: where.length > 0 ? where.join(' AND ') : '1 = 1',
      params,
    }
  }

  listTopics(options: ListAllChatTopicsOptions = {}): ChatTopicRecord[] {
    const limit = Math.max(1, Math.min(MAX_LIST_LIMIT, Math.floor(options.limit ?? 50)))
    const { whereSql, params } = this.buildFilterClause(options)
    params.push(limit, Math.max(0, Math.floor(options.offset ?? 0)))
    const rows = this.db
      .prepare(
        `SELECT * FROM chat_topics
          WHERE ${whereSql}
          ORDER BY updated_at_ms DESC, chat_id, topic_anchor
          LIMIT ? OFFSET ?`,
      )
      .all(...params) as unknown as ChatTopicRow[]
    return rows.map(hydrateRow)
  }

  countTopics(
    options: Pick<ListAllChatTopicsOptions, 'chatId' | 'botId' | 'query' | 'publicOwnerIds'> = {},
  ): ChatTopicStatusCounts {
    const { whereSql, params } = this.buildFilterClause({
      chatId: options.chatId, botId: options.botId, query: options.query, publicOwnerIds: options.publicOwnerIds,
    })
    const rows = this.db
      .prepare(
        `SELECT status, COUNT(*) AS cnt
           FROM chat_topics
          WHERE ${whereSql}
          GROUP BY status`,
      )
      .all(...params) as unknown as Array<{ status: string; cnt: number }>
    const counts: { -readonly [K in keyof ChatTopicStatusCounts]: number } = { active: 0, waiting: 0, done: 0 }
    for (const row of rows) {
      if (isTopicStatus(row.status)) counts[row.status] = Number(row.cnt)
    }
    return counts
  }

  listTopicsByChat(rawChatId: string, options: ListChatTopicsOptions = {}): ChatTopicRecord[] {
    const chatId = rawChatId.trim()
    if (!chatId) return []
    return this.listTopics({ ...options, chatId, limit: options.limit ?? DEFAULT_LIST_LIMIT })
  }

  countTopicsByChatFiltered(
    rawChatId: string,
    options: { readonly status?: TopicStatus; readonly query?: string } = {},
  ): number {
    const chatId = rawChatId.trim()
    if (!chatId) return 0
    const { whereSql, params } = this.buildFilterClause({ chatId, ...options })
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM chat_topics WHERE ${whereSql}`)
      .get(...params) as { cnt?: number } | undefined
    return Number(row?.cnt ?? 0)
  }

  countTopicsByChat(rawChatId: string): ChatTopicStatusCounts {
    const chatId = rawChatId.trim()
    if (!chatId) return { active: 0, waiting: 0, done: 0 }
    return this.countTopics({ chatId })
  }

  trimExcess(limit = this.maxRows): number {
    const effectiveLimit = Math.floor(limit)
    if (effectiveLimit <= 0) return 0
    const boundary = this.db
      .prepare(
        `SELECT updated_at_ms, rowid
           FROM chat_topics
          ORDER BY updated_at_ms DESC, rowid DESC
          LIMIT 1 OFFSET ?`,
      )
      .get(effectiveLimit - 1) as { updated_at_ms?: number; rowid?: number } | undefined
    if (boundary?.updated_at_ms === undefined || boundary.rowid === undefined) return 0
    return Number(
      this.db
        .prepare(
          `DELETE FROM chat_topics
            WHERE updated_at_ms < ?
               OR (updated_at_ms = ? AND rowid < ?)`,
        )
        .run(boundary.updated_at_ms, boundary.updated_at_ms, boundary.rowid).changes,
    )
  }

  pruneOlderThan(cutoffMs: number): number {
    return Number(
      this.db
        .prepare('DELETE FROM chat_topics WHERE updated_at_ms < ?')
        .run(Math.floor(cutoffMs)).changes,
    )
  }

  private maybePrune(nowMs: number): void {
    this.writeCounter += 1
    if (this.writeCounter < PRUNE_EVERY_N_WRITES) return
    this.writeCounter = 0
    this.pruneOlderThan(nowMs - this.retentionMs)
    this.trimExcess()
  }
}
