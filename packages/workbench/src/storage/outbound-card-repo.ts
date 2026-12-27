import type { StatementSync } from 'node:sqlite'
import {
  OUTBOUND_CARD_TEXT_MAX_CHARS,
  matchesCardRecall,
  stripCapabilityLinks,
  type CardRecallScope,
  type OutboundMessageContentRecord,
  type OutboundMessageContentStore,
  type PreviewCardReceipt,
} from '@workmate/channel-lark'
import { trimReplyEdges } from '@workmate/live'
import { sha256, type BridgeDatabase } from './database.js'
import { flushRecallEntries, RecallWriteRetry, writeWithoutWaiting } from './recall-write-retry.js'
import { ensureOutboundCardHash } from './migrations/043-outbound-card-sanitization.js'

export const OUTBOUND_CARD_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
export const OUTBOUND_CARD_MAX_ROWS = 5_000
export const OUTBOUND_CARD_PRUNE_EVERY_WRITES = 50

const GET_MANY_BATCH_SIZE = 400

export interface OutboundCardRepoOptions {
  readonly retentionMs?: number
  readonly maxRows?: number
  readonly pruneEveryWrites?: number
}

interface OutboundCardRow {
  readonly message_id: string
  readonly text: string
  readonly sanitized_v: number
  readonly sanitized_hash: string | null
}

// An inbound event may arrive on another transport before the DELETE returns.
// Never spend the receipt deadline waiting for the same card's cache write.
const inFlight = new WeakMap<BridgeDatabase, Set<PreviewCardReceipt>>()

export function watchCardDeletion(db: BridgeDatabase, card: PreviewCardReceipt) {
  const cards = inFlight.get(db) ?? new Set()
  inFlight.set(db, cards)
  cards.add(card)
  return () => cards.delete(card)
}

// Other readers on this connection must see a verified deletion even while SQLite is busy.
type DeletedCard = Required<CardRecallScope> & { at: number }
const deletedCards = new WeakMap<BridgeDatabase, Map<string, DeletedCard>>()

function pendingDelete(db: BridgeDatabase, messageId: string, scope?: CardRecallScope) {
  const card = deletedCards.get(db)?.get(messageId)
  return !!card && matchesCardRecall(scope, card.botId, card.chatId)
}

export function recalledMessageIds(db: BridgeDatabase, ids: readonly string[], scope?: CardRecallScope): ReadonlySet<string> {
  if (!db.isOpen || !ids.length) return new Set()
  const rows = db.prepare(`SELECT message_id FROM outbound_card_contents
    WHERE message_id IN (SELECT value FROM json_each(?)) AND text = ''
      AND (? IS NULL OR chat_id = ?) AND (? IS NULL OR bot_id = ?)`)
    .all(JSON.stringify(ids), scope?.chatId ?? null, scope?.chatId ?? null, scope?.botId ?? null, scope?.botId ?? null)
  const result = new Set(rows.map(row => String(row.message_id)))
  if (deletedCards.get(db)?.size) {
    for (const id of ids) if (pendingDelete(db, id, scope)) result.add(id)
  }
  return result
}

/**
 * Cross-bot persistent SQLite repository for outbound Feishu interactive card
 * Markdown bodies (`outbound_card_contents`). Bounded by 30-day TTL and a hard
 * 5,000-row rolling cap pruned via the `idx_outbound_card_updated` index.
 */
export class OutboundCardRepo implements OutboundMessageContentStore {
  private readonly retentionMs: number
  private readonly maxRows: number
  private readonly pruneEveryWrites: number
  private writesSincePrune = 0
  private readonly deleted: Map<string, DeletedCard>
  private readonly retry: RecallWriteRetry

  private readonly upsertStmt: StatementSync
  private readonly recallStmt: StatementSync
  private readonly isRecalledStmt: StatementSync
  private readonly pruneExpiredStmt: StatementSync
  private readonly countStmt: StatementSync
  private readonly pruneOverflowStmt: StatementSync

  constructor(
    private readonly db: BridgeDatabase,
    options: OutboundCardRepoOptions = {},
  ) {
    this.retentionMs =
      typeof options.retentionMs === 'number' && options.retentionMs > 0
        ? Math.floor(options.retentionMs)
        : OUTBOUND_CARD_RETENTION_MS
    this.maxRows =
      typeof options.maxRows === 'number' && options.maxRows > 0
        ? Math.floor(options.maxRows)
        : OUTBOUND_CARD_MAX_ROWS
    this.pruneEveryWrites =
      typeof options.pruneEveryWrites === 'number' && options.pruneEveryWrites > 0
        ? Math.floor(options.pruneEveryWrites)
        : OUTBOUND_CARD_PRUNE_EVERY_WRITES

    this.deleted = deletedCards.get(db) ?? new Map()
    deletedCards.set(db, this.deleted)
    this.retry = new RecallWriteRetry(() => {
      flushRecallEntries(this.deleted, (id, card) => this.writeRecall(id, card, true))
    }, '预览卡已删除，缓存撤回标记写入失败，已安排重试', db)

    ensureOutboundCardHash(this.db)
    this.upsertStmt = this.db.prepare(
      `INSERT INTO outbound_card_contents (
         message_id, bot_id, chat_id, text, updated_at_ms, sanitized_v, sanitized_hash
       ) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(message_id) DO UPDATE SET
         bot_id = excluded.bot_id,
         chat_id = COALESCE(excluded.chat_id, outbound_card_contents.chat_id),
         text = excluded.text,
         sanitized_v = excluded.sanitized_v,
         sanitized_hash = excluded.sanitized_hash,
         updated_at_ms = excluded.updated_at_ms
       WHERE outbound_card_contents.text <> ''
         AND outbound_card_contents.bot_id = excluded.bot_id
         AND (excluded.chat_id IS NULL OR outbound_card_contents.chat_id IS NULL
              OR outbound_card_contents.chat_id = excluded.chat_id)`,
    )
    // An empty body is a bounded recall marker, including for events that beat the send ACK.
    // A marker identifies the partner receiving the recall, not the author of a cached card.
    this.recallStmt = this.db.prepare(
      `INSERT INTO outbound_card_contents (message_id, bot_id, chat_id, text, updated_at_ms)
       VALUES (?, ?, ?, '', ?)
       ON CONFLICT(message_id) DO UPDATE SET
         text = '', sanitized_v = 0, sanitized_hash = NULL, bot_id = excluded.bot_id, chat_id = excluded.chat_id,
         updated_at_ms = excluded.updated_at_ms
       WHERE (outbound_card_contents.chat_id IS NULL OR outbound_card_contents.chat_id = excluded.chat_id)
         AND (? = 0 OR (outbound_card_contents.text <> '' AND outbound_card_contents.bot_id = excluded.bot_id
              AND outbound_card_contents.updated_at_ms <= excluded.updated_at_ms))`,
    )
    this.isRecalledStmt = this.db.prepare(
      "SELECT 1 FROM outbound_card_contents WHERE message_id = ? AND text = ''",
    )
    this.pruneExpiredStmt = this.db.prepare(
      'DELETE FROM outbound_card_contents WHERE updated_at_ms < ?',
    )
    this.countStmt = this.db.prepare(
      'SELECT COUNT(1) AS cnt FROM outbound_card_contents',
    )
    this.pruneOverflowStmt = this.db.prepare(
      `DELETE FROM outbound_card_contents
        WHERE message_id IN (
          SELECT message_id
            FROM outbound_card_contents
           ORDER BY updated_at_ms ASC
           LIMIT ?
        )`,
    )
  }

  record(entry: OutboundMessageContentRecord): void {
    if (!this.db.isOpen) return
    const messageId = entry.messageId?.trim()
    const rawText = stripCapabilityLinks(trimReplyEdges(entry.text))
    if (!messageId || !rawText) return

    const botId = entry.botId?.trim() || 'unknown'
    const chatId = entry.chatId?.trim() || null
    if (pendingDelete(this.db, messageId, chatId ? { chatId } : undefined)) return
    const text =
      rawText.length <= OUTBOUND_CARD_TEXT_MAX_CHARS
        ? rawText
        : `${rawText.slice(0, OUTBOUND_CARD_TEXT_MAX_CHARS - 1)}…`
    const updatedAtMs = Number.isFinite(entry.updatedAtMs)
      ? Math.floor(entry.updatedAtMs)
      : Date.now()

    const version = entry.sanitizedV ?? 0
    this.upsertStmt.run(messageId, botId, chatId, text, updatedAtMs, version, version >= 1 ? sha256(text) : null)
    this.afterWrite(updatedAtMs)
  }

  private writeRecall(id: string, card: DeletedCard, confirmed: boolean) {
    this.recallStmt.run(id, card.botId, card.chatId, card.at, Number(confirmed))
    this.afterWrite(card.at)
  }

  recall(messageId: string, botId: string, chatId: string, source?: 'confirmed-delete'): void {
    const id = messageId.trim()
    if (!this.db.isOpen || !id || !chatId.trim()) return
    const card = { botId, chatId: chatId.trim(), at: Date.now() }
    if (source !== 'confirmed-delete') {
      for (const receipt of inFlight.get(this.db) ?? []) {
        if (receipt.messageId === id && receipt.chatId === card.chatId &&
            (!receipt.privateBotId || receipt.privateBotId === botId)) {
          return writeWithoutWaiting(this.db, () => this.writeRecall(id, card, false))
        }
      }
      return this.writeRecall(id, card, false)
    }
    // Retry only the cache mutation. Never resubmit a DELETE or replace an independent recall.
    if (!this.deleted.has(id)) this.deleted.set(id, card)
    if (this.deleted.size > this.maxRows) this.deleted.delete(this.deleted.keys().next().value!)
    this.flushRecalls()
  }

  flushRecalls() {
    if (this.deleted.size) this.retry.flush()
  }

  close() { this.retry.close() }

  isRecalled(messageId: string, scope?: CardRecallScope): boolean {
    if (scope) return recalledMessageIds(this.db, [messageId.trim()], scope).size > 0
    if (this.deleted.has(messageId.trim())) return true
    return this.db.isOpen && !!this.isRecalledStmt.get(messageId.trim())
  }

  recalledIds(messageIds: readonly string[]) {
    return recalledMessageIds(this.db, messageIds)
  }

  private afterWrite(updatedAtMs: number) {
    this.writesSincePrune += 1
    if (this.writesSincePrune >= this.pruneEveryWrites) {
      this.writesSincePrune = 0
      this.prune(updatedAtMs)
    }
  }

  getMany(
    messageIds: readonly string[],
    chatId?: string,
    onSanitized?: (messageId: string) => void,
  ): ReadonlyMap<string, string> {
    const result = new Map<string, string>()
    if (!this.db.isOpen || messageIds.length === 0) return result

    const uniqueIds: string[] = []
    const seen = new Set<string>()
    for (const rawId of messageIds) {
      const id = rawId?.trim()
      if (!id || seen.has(id) || pendingDelete(this.db, id, chatId ? { chatId } : undefined)) continue
      seen.add(id)
      uniqueIds.push(id)
    }
    if (uniqueIds.length === 0) return result

    for (let offset = 0; offset < uniqueIds.length; offset += GET_MANY_BATCH_SIZE) {
      const batch = uniqueIds.slice(offset, offset + GET_MANY_BATCH_SIZE)
      const placeholders = batch.map(() => '?').join(', ')
      const rows = this.db
        .prepare(
          `SELECT message_id, text, sanitized_v, sanitized_hash
             FROM outbound_card_contents
            WHERE message_id IN (${placeholders}) AND (? IS NULL OR chat_id = ?)`,
        )
        .all(...batch, chatId ?? null, chatId ?? null) as unknown as OutboundCardRow[]
      for (const row of rows) {
        if (row.message_id && row.text) {
          result.set(row.message_id, stripCapabilityLinks(row.text))
          // A legacy PATCH can replace text without touching the newer columns.
          if (onSanitized && row.sanitized_v >= 1 && row.sanitized_hash === sha256(row.text)) {
            onSanitized(row.message_id)
          }
        }
      }
    }

    return result
  }

  prune(nowMs = Date.now()): { readonly expiredDeleted: number; readonly overflowDeleted: number } {
    if (!this.db.isOpen) return { expiredDeleted: 0, overflowDeleted: 0 }
    const cutoff = Math.floor(nowMs) - this.retentionMs
    const expiredDeleted = Number(this.pruneExpiredStmt.run(cutoff).changes ?? 0)
    const countRow = this.countStmt.get() as { readonly cnt?: number } | undefined
    const total = Number(countRow?.cnt ?? 0)
    let overflowDeleted = 0
    if (total > this.maxRows) {
      const excess = total - this.maxRows
      overflowDeleted = Number(this.pruneOverflowStmt.run(excess).changes ?? 0)
    }
    return { expiredDeleted, overflowDeleted }
  }

  count(): number {
    if (!this.db.isOpen) return 0
    const row = this.countStmt.get() as { readonly cnt?: number } | undefined
    return Number(row?.cnt ?? 0)
  }
}
