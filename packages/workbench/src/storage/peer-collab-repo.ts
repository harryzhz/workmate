import { randomUUID } from 'node:crypto'
import { stripCapabilityLinks, type PeerArtifactRef, type PeerCollabEventRecord } from '@workmate/channel-lark'
import type { BridgeDatabase } from './database.js'

export const DEFAULT_MAX_PEER_COLLAB_EVENTS = 5_000
export const DEFAULT_PEER_COLLAB_RETENTION_MS = 90 * 24 * 60 * 60_000
const PRUNE_EVERY_N_INSERTS = 50

export interface RecordPeerCollabEventInput
  extends Omit<PeerCollabEventRecord, 'id' | 'createdAtMs'> {
  readonly id?: string
  readonly createdAtMs?: number
}

export interface ListPeerCollabEventsOptions {
  readonly chatId?: string
  readonly botId?: string
  readonly kind?: PeerCollabEventRecord['kind']
  readonly sinceMs?: number
  readonly limit?: number
}

export interface SummarizePeerCollabOptions {
  readonly chatId?: string
  readonly botId?: string
  readonly sinceMs?: number
  readonly limit?: number
}

export interface PeerCollabSummaryTotals {
  readonly total: number
  readonly handoff: number
  readonly ask: number
  readonly backoff: number
  readonly cancel: number
  readonly blocked: number
  readonly local: number
  readonly feishu: number
  readonly ok: number
  readonly silenced: number
  readonly timeout: number
  readonly error: number
  readonly cancelled: number
  readonly avgAskDurationMs: number | null
}

export interface PeerCollabRouteAgg {
  readonly fromBotId: string
  readonly fromOpenId?: string
  readonly toBotId?: string
  readonly toOpenId?: string
  readonly total: number
  readonly handoff: number
  readonly ask: number
  readonly timeout: number
  readonly error: number
  readonly avgAskDurationMs: number | null
}

export interface PeerCollabSummaryResult {
  readonly totals: PeerCollabSummaryTotals
  readonly routes: readonly PeerCollabRouteAgg[]
  readonly recent: readonly PeerCollabEventRecord[]
}

interface PeerCollabRouteRow {
  readonly from_bot_id: string
  readonly from_open_id: string | null
  readonly to_bot_id: string | null
  readonly to_open_id: string | null
  readonly cnt: number
  readonly handoff_cnt: number
  readonly ask_cnt: number
  readonly timeout_cnt: number
  readonly error_cnt: number
  readonly sum_dur_ms: number | null
  readonly dur_cnt: number
}

interface PeerCollabAggRow {
  readonly kind: PeerCollabEventRecord['kind']
  readonly mode: PeerCollabEventRecord['mode']
  readonly status: PeerCollabEventRecord['status']
  readonly cnt: number
  readonly sum_dur_ms: number | null
  readonly dur_cnt: number
}

interface PeerCollabEventRow {
  readonly id: string
  readonly trace_id: string | null
  readonly kind: PeerCollabEventRecord['kind']
  readonly mode: PeerCollabEventRecord['mode']
  readonly chat_id: string
  readonly thread_anchor: string | null
  readonly thread_id: string | null
  readonly from_bot_id: string
  readonly from_open_id: string | null
  readonly from_session_id: string | null
  readonly to_bot_id: string | null
  readonly to_open_id: string | null
  readonly to_session_id: string | null
  readonly trigger_message_id: string | null
  readonly hop_count: number | null
  readonly max_hops: number | null
  readonly status: PeerCollabEventRecord['status']
  readonly summary: string
  readonly artifacts_json: string | null
  readonly duration_ms: number | null
  readonly created_at_ms: number
}

function hydrateRow(row: PeerCollabEventRow): PeerCollabEventRecord {
  let artifacts: PeerArtifactRef[] | undefined
  if (row.artifacts_json) {
    try {
      const parsed = JSON.parse(row.artifacts_json)
      if (Array.isArray(parsed) && parsed.length > 0) {
        artifacts = parsed as PeerArtifactRef[]
      }
    } catch {
      artifacts = undefined
    }
  }
  return {
    id: row.id,
    ...(row.trace_id ? { traceId: row.trace_id } : {}),
    kind: row.kind,
    mode: row.mode,
    chatId: row.chat_id,
    ...(row.thread_anchor ? { threadAnchor: row.thread_anchor } : {}),
    ...(row.thread_id ? { threadId: row.thread_id } : {}),
    fromBotId: row.from_bot_id,
    ...(row.from_open_id ? { fromOpenId: row.from_open_id } : {}),
    ...(row.from_session_id ? { fromSessionId: row.from_session_id } : {}),
    ...(row.to_bot_id ? { toBotId: row.to_bot_id } : {}),
    ...(row.to_open_id ? { toOpenId: row.to_open_id } : {}),
    ...(row.to_session_id ? { toSessionId: row.to_session_id } : {}),
    ...(row.trigger_message_id ? { triggerMessageId: row.trigger_message_id } : {}),
    ...(row.hop_count !== null && row.hop_count !== undefined
      ? { hopCount: Number(row.hop_count) }
      : {}),
    ...(row.max_hops !== null && row.max_hops !== undefined
      ? { maxHops: Number(row.max_hops) }
      : {}),
    status: row.status,
    summary: stripCapabilityLinks(row.summary ?? ''),
    ...(artifacts ? { artifacts } : {}),
    ...(row.duration_ms !== null && row.duration_ms !== undefined
      ? { durationMs: Number(row.duration_ms) }
      : {}),
    createdAtMs: Number(row.created_at_ms),
  }
}

export class PeerCollabRepo {
  private insertCounter = 0

  constructor(
    private readonly db: BridgeDatabase,
    private readonly maxEvents = DEFAULT_MAX_PEER_COLLAB_EVENTS,
  ) {}

  recordEvent(input: RecordPeerCollabEventInput): PeerCollabEventRecord {
    const cleanAnchor = input.threadAnchor?.trim() || undefined
    const cleanThreadId =
      input.threadId?.trim() ||
      (cleanAnchor && cleanAnchor.startsWith('omt_') ? cleanAnchor : undefined)
    const cleanFromSessionId = input.fromSessionId?.trim() || undefined
    const cleanToSessionId = input.toSessionId?.trim() || undefined
    const cleanTriggerMessageId = input.triggerMessageId?.trim() || undefined
    const record: PeerCollabEventRecord = {
      id: input.id?.trim() || `pc_${randomUUID().slice(0, 12)}`,
      ...(input.traceId ? { traceId: input.traceId } : {}),
      kind: input.kind,
      mode: input.mode,
      chatId: input.chatId,
      ...(cleanAnchor ? { threadAnchor: cleanAnchor } : {}),
      ...(cleanThreadId ? { threadId: cleanThreadId } : {}),
      fromBotId: input.fromBotId,
      ...(input.fromOpenId ? { fromOpenId: input.fromOpenId } : {}),
      ...(cleanFromSessionId ? { fromSessionId: cleanFromSessionId } : {}),
      ...(input.toBotId ? { toBotId: input.toBotId } : {}),
      ...(input.toOpenId ? { toOpenId: input.toOpenId } : {}),
      ...(cleanToSessionId ? { toSessionId: cleanToSessionId } : {}),
      ...(cleanTriggerMessageId ? { triggerMessageId: cleanTriggerMessageId } : {}),
      ...(input.hopCount !== undefined ? { hopCount: Math.max(0, Math.floor(input.hopCount)) } : {}),
      ...(input.maxHops !== undefined ? { maxHops: Math.max(1, Math.floor(input.maxHops)) } : {}),
      status: input.status,
      summary: stripCapabilityLinks(input.summary),
      ...(input.artifacts && input.artifacts.length > 0 ? { artifacts: [...input.artifacts] } : {}),
      ...(input.durationMs !== undefined ? { durationMs: Math.max(0, Math.round(input.durationMs)) } : {}),
      createdAtMs: input.createdAtMs ?? Date.now(),
    }

    this.db
      .prepare(
        `INSERT INTO peer_collab_events (
           id, trace_id, kind, mode, chat_id, thread_anchor, thread_id,
           from_bot_id, from_open_id, from_session_id,
           to_bot_id, to_open_id, to_session_id, trigger_message_id,
           hop_count, max_hops, status, summary, artifacts_json,
           duration_ms, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.traceId ?? null,
        record.kind,
        record.mode,
        record.chatId,
        record.threadAnchor ?? null,
        record.threadId ?? null,
        record.fromBotId,
        record.fromOpenId ?? null,
        record.fromSessionId ?? null,
        record.toBotId ?? null,
        record.toOpenId ?? null,
        record.toSessionId ?? null,
        record.triggerMessageId ?? null,
        record.hopCount ?? null,
        record.maxHops ?? null,
        record.status,
        record.summary,
        record.artifacts && record.artifacts.length > 0 ? JSON.stringify(record.artifacts) : null,
        record.durationMs ?? null,
        record.createdAtMs,
      )

    this.insertCounter += 1
    if (this.insertCounter >= PRUNE_EVERY_N_INSERTS) {
      this.insertCounter = 0
      this.trimExcess()
    }
    return record
  }

  /**
   * Idempotently backfills `to_session_id` on an existing collaboration event matched
   * uniquely by `(chat_id, to_bot_id, trigger_message_id)` via partial index
   * `idx_peer_collab_events_trigger_lookup`.
   */
  backfillTargetSessionId(input: {
    readonly chatId: string
    readonly toBotId: string
    readonly triggerMessageId: string
    readonly toSessionId: string
    readonly threadId?: string
  }): number {
    const chatId = input.chatId.trim()
    const toBotId = input.toBotId.trim()
    const triggerMessageId = input.triggerMessageId.trim()
    const toSessionId = input.toSessionId.trim()
    if (!chatId || !toBotId || !triggerMessageId || !toSessionId) return 0
    const threadId = input.threadId?.trim() || null
    const res = this.db
      .prepare(
        `UPDATE peer_collab_events
            SET to_session_id = ?,
                thread_id = COALESCE(NULLIF(thread_id, ''), ?)
          WHERE chat_id = ?
            AND to_bot_id = ?
            AND trigger_message_id = ?
            AND COALESCE(to_session_id, '') = ''`,
      )
      .run(toSessionId, threadId, chatId, toBotId, triggerMessageId)
    return Number(res.changes)
  }

  hasEventsForTask(chatId: string, taskAnchor: string): boolean {
    const cleanChatId = chatId.trim()
    const cleanAnchor = taskAnchor.trim()
    if (!cleanChatId || !cleanAnchor) return false
    const row = this.db
      .prepare(
        `SELECT 1 AS hit
           FROM peer_collab_events
          WHERE chat_id = ? AND thread_anchor = ?
          LIMIT 1`,
      )
      .get(cleanChatId, cleanAnchor) as { hit?: number } | undefined
    return Boolean(row?.hit)
  }

  listEventsByTask(chatId: string, taskAnchor: string, limit = 200): PeerCollabEventRecord[] {
    const cleanChatId = chatId.trim()
    const cleanAnchor = taskAnchor.trim()
    if (!cleanChatId || !cleanAnchor) return []
    const bounded = Math.max(1, Math.min(Math.floor(limit) || 200, 500))
    const rows = this.db
      .prepare(
        `SELECT *
           FROM peer_collab_events
          WHERE chat_id = ? AND thread_anchor = ?
          ORDER BY created_at_ms ASC, seq ASC
          LIMIT ?`,
      )
      .all(cleanChatId, cleanAnchor, bounded) as unknown as PeerCollabEventRow[]
    return rows.map(hydrateRow)
  }

  listEvents(options: ListPeerCollabEventsOptions = {}): PeerCollabEventRecord[] {
    const clauses: string[] = []
    const params: Array<string | number> = []
    if (options.chatId?.trim()) {
      clauses.push('chat_id = ?')
      params.push(options.chatId.trim())
    }
    if (options.botId?.trim()) {
      clauses.push('(from_bot_id = ? OR to_bot_id = ?)')
      params.push(options.botId.trim(), options.botId.trim())
    }
    if (options.kind) {
      clauses.push('kind = ?')
      params.push(options.kind)
    }
    if (options.sinceMs !== undefined && Number.isFinite(options.sinceMs)) {
      clauses.push('created_at_ms >= ?')
      params.push(Math.floor(options.sinceMs))
    }
    const limit = Math.max(1, Math.min(Math.floor(options.limit ?? 100) || 100, 500))
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db
      .prepare(
        `SELECT * FROM peer_collab_events ${whereSql} ORDER BY created_at_ms DESC, seq DESC LIMIT ?`,
      )
      .all(...params, limit) as unknown as PeerCollabEventRow[]
    return rows.map(hydrateRow)
  }

  summarizeEvents(options: SummarizePeerCollabOptions = {}): PeerCollabSummaryResult {
    const clauses: string[] = []
    const params: Array<string | number> = []
    if (options.chatId?.trim()) {
      clauses.push('chat_id = ?')
      params.push(options.chatId.trim())
    }
    if (options.botId?.trim()) {
      clauses.push('(from_bot_id = ? OR to_bot_id = ?)')
      params.push(options.botId.trim(), options.botId.trim())
    }
    if (options.sinceMs !== undefined && Number.isFinite(options.sinceMs)) {
      clauses.push('created_at_ms >= ?')
      params.push(Math.floor(options.sinceMs))
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const aggRows = this.db
      .prepare(
        `SELECT kind, mode, status,
                COUNT(*) AS cnt,
                SUM(CASE WHEN kind = 'ask' AND duration_ms IS NOT NULL THEN duration_ms ELSE 0 END) AS sum_dur_ms,
                SUM(CASE WHEN kind = 'ask' AND duration_ms IS NOT NULL THEN 1 ELSE 0 END) AS dur_cnt
           FROM peer_collab_events
           ${whereSql}
           GROUP BY kind, mode, status`,
      )
      .all(...params) as unknown as PeerCollabAggRow[]

    let total = 0
    let handoff = 0
    let ask = 0
    let backoff = 0
    let cancel = 0
    let blocked = 0
    let local = 0
    let feishu = 0
    let ok = 0
    let silenced = 0
    let timeout = 0
    let error = 0
    let cancelled = 0
    let askDurSum = 0
    let askDurCnt = 0

    for (const row of aggRows) {
      const cnt = Number(row.cnt) || 0
      total += cnt
      if (row.kind === 'handoff') handoff += cnt
      else if (row.kind === 'ask') ask += cnt
      else if (row.kind === 'backoff') backoff += cnt
      else if (row.kind === 'cancel') cancel += cnt
      else if (row.kind === 'blocked') blocked += cnt

      if (row.mode === 'local') local += cnt
      else if (row.mode === 'feishu') feishu += cnt

      if (row.status === 'ok') ok += cnt
      else if (row.status === 'silenced') silenced += cnt
      else if (row.status === 'timeout') timeout += cnt
      else if (row.status === 'error') error += cnt
      else if (row.status === 'cancelled') cancelled += cnt

      const dCnt = Number(row.dur_cnt) || 0
      if (dCnt > 0) {
        askDurSum += Number(row.sum_dur_ms) || 0
        askDurCnt += dCnt
      }
    }

    const routeRows = this.db
      .prepare(
        `SELECT from_bot_id,
                NULLIF(CASE WHEN from_bot_id = '' THEN COALESCE(from_open_id, '') ELSE '' END, '') AS from_open_id,
                NULLIF(COALESCE(to_bot_id, ''), '') AS to_bot_id,
                NULLIF(COALESCE(to_open_id, ''), '') AS to_open_id,
                COUNT(*) AS cnt,
                SUM(CASE WHEN kind = 'handoff' THEN 1 ELSE 0 END) AS handoff_cnt,
                SUM(CASE WHEN kind = 'ask' THEN 1 ELSE 0 END) AS ask_cnt,
                SUM(CASE WHEN status = 'timeout' THEN 1 ELSE 0 END) AS timeout_cnt,
                SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS error_cnt,
                SUM(CASE WHEN kind = 'ask' AND duration_ms IS NOT NULL THEN duration_ms ELSE 0 END) AS sum_dur_ms,
                SUM(CASE WHEN kind = 'ask' AND duration_ms IS NOT NULL THEN 1 ELSE 0 END) AS dur_cnt
           FROM peer_collab_events
           ${whereSql}
           GROUP BY from_bot_id,
                    CASE WHEN from_bot_id = '' THEN COALESCE(from_open_id, '') ELSE '' END,
                    COALESCE(to_bot_id, ''),
                    COALESCE(to_open_id, '')
           ORDER BY cnt DESC, from_bot_id ASC
           LIMIT 8`,
      )
      .all(...params) as unknown as PeerCollabRouteRow[]

    const routes: PeerCollabRouteAgg[] = routeRows.map((r) => {
      const dCnt = Number(r.dur_cnt) || 0
      return {
        fromBotId: r.from_bot_id,
        ...(r.from_open_id ? { fromOpenId: r.from_open_id } : {}),
        ...(r.to_bot_id ? { toBotId: r.to_bot_id } : {}),
        ...(r.to_open_id ? { toOpenId: r.to_open_id } : {}),
        total: Number(r.cnt) || 0,
        handoff: Number(r.handoff_cnt) || 0,
        ask: Number(r.ask_cnt) || 0,
        timeout: Number(r.timeout_cnt) || 0,
        error: Number(r.error_cnt) || 0,
        avgAskDurationMs: dCnt > 0 ? Math.round((Number(r.sum_dur_ms) || 0) / dCnt) : null,
      }
    })

    const limit = Math.max(1, Math.min(Math.floor(options.limit ?? 30) || 30, 100))
    const recent = this.listEvents({
      ...(options.chatId ? { chatId: options.chatId } : {}),
      ...(options.botId ? { botId: options.botId } : {}),
      ...(options.sinceMs !== undefined ? { sinceMs: options.sinceMs } : {}),
      limit,
    })

    return {
      totals: {
        total,
        handoff,
        ask,
        backoff,
        cancel,
        blocked,
        local,
        feishu,
        ok,
        silenced,
        timeout,
        error,
        cancelled,
        avgAskDurationMs: askDurCnt > 0 ? Math.round(askDurSum / askDurCnt) : null,
      },
      routes,
      recent,
    }
  }

  trimExcess(): number {
    if (this.maxEvents <= 0) return 0
    // Seek the primary-key B-tree directly instead of running a full-table COUNT(*).
    const boundary = this.db
      .prepare('SELECT seq FROM peer_collab_events ORDER BY seq DESC LIMIT 1 OFFSET ?')
      .get(this.maxEvents - 1) as { seq?: number } | undefined
    if (boundary?.seq === undefined) return 0
    return Number(
      this.db.prepare('DELETE FROM peer_collab_events WHERE seq < ?').run(boundary.seq).changes,
    )
  }

  pruneOlderThan(cutoffMs: number): number {
    return Number(
      this.db
        .prepare('DELETE FROM peer_collab_events WHERE created_at_ms < ?')
        .run(Math.floor(cutoffMs)).changes,
    )
  }
}
