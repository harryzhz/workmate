import { randomUUID } from 'node:crypto'
import type { PeerArtifactRef, PeerCollabEventRecord } from '@workmate/channel-lark'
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

interface PeerCollabEventRow {
  readonly id: string
  readonly trace_id: string | null
  readonly kind: PeerCollabEventRecord['kind']
  readonly mode: PeerCollabEventRecord['mode']
  readonly chat_id: string
  readonly thread_anchor: string | null
  readonly from_bot_id: string
  readonly from_open_id: string | null
  readonly to_bot_id: string | null
  readonly to_open_id: string | null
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
    fromBotId: row.from_bot_id,
    ...(row.from_open_id ? { fromOpenId: row.from_open_id } : {}),
    ...(row.to_bot_id ? { toBotId: row.to_bot_id } : {}),
    ...(row.to_open_id ? { toOpenId: row.to_open_id } : {}),
    ...(row.hop_count !== null && row.hop_count !== undefined
      ? { hopCount: Number(row.hop_count) }
      : {}),
    ...(row.max_hops !== null && row.max_hops !== undefined
      ? { maxHops: Number(row.max_hops) }
      : {}),
    status: row.status,
    summary: row.summary ?? '',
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
    const record: PeerCollabEventRecord = {
      id: input.id?.trim() || `pc_${randomUUID().slice(0, 12)}`,
      ...(input.traceId ? { traceId: input.traceId } : {}),
      kind: input.kind,
      mode: input.mode,
      chatId: input.chatId,
      ...(input.threadAnchor ? { threadAnchor: input.threadAnchor } : {}),
      fromBotId: input.fromBotId,
      ...(input.fromOpenId ? { fromOpenId: input.fromOpenId } : {}),
      ...(input.toBotId ? { toBotId: input.toBotId } : {}),
      ...(input.toOpenId ? { toOpenId: input.toOpenId } : {}),
      ...(input.hopCount !== undefined ? { hopCount: Math.max(0, Math.floor(input.hopCount)) } : {}),
      ...(input.maxHops !== undefined ? { maxHops: Math.max(1, Math.floor(input.maxHops)) } : {}),
      status: input.status,
      summary: input.summary,
      ...(input.artifacts && input.artifacts.length > 0 ? { artifacts: [...input.artifacts] } : {}),
      ...(input.durationMs !== undefined ? { durationMs: Math.max(0, Math.round(input.durationMs)) } : {}),
      createdAtMs: input.createdAtMs ?? Date.now(),
    }

    this.db
      .prepare(
        `INSERT INTO peer_collab_events (
           id, trace_id, kind, mode, chat_id, thread_anchor,
           from_bot_id, from_open_id, to_bot_id, to_open_id,
           hop_count, max_hops, status, summary, artifacts_json,
           duration_ms, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.traceId ?? null,
        record.kind,
        record.mode,
        record.chatId,
        record.threadAnchor ?? null,
        record.fromBotId,
        record.fromOpenId ?? null,
        record.toBotId ?? null,
        record.toOpenId ?? null,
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
