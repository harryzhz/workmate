import { createHash } from 'node:crypto'
import type { BridgeDatabase } from './database.js'

export type TopicBoardPinnedMode = 'top_notice' | 'pin' | 'none'

// Private operation state is separate from the confirmed Tab and Pin metadata.
export interface TabActor {
  readonly chatId: string
  readonly botId: string
  readonly appId: string
}

interface TabWriteEvidence {
  readonly accepted?: boolean
  // Set only when the original name or opening mode was known to require an in-place upgrade.
  readonly inlineUpgradeName?: string
}

export interface TabCheck extends TabActor, TabWriteEvidence {
  readonly code: string
  readonly outstanding?: readonly string[]
  readonly operation: 'create' | 'delete' | 'external-delete' | 'legacy-external-delete' | 'update-external-delete'
  readonly confirmedUrl?: string
  readonly updateUrl?: string
  readonly url: string
  readonly receiptId?: string
  readonly expiresAtMs: number
}

export type PendingTabOperation = (TabWriteEvidence & {
  readonly url: string
  // Older create/update entries predate the operation and actor fields.
  readonly operation?: 'create' | 'update'
  readonly actor?: TabActor
  readonly receiptId?: string
  readonly confirmedUrl?: string
  readonly updateUrl?: string
}) | {
  readonly operation: 'delete'
  readonly url: string
  readonly actor: TabActor
  readonly receiptId: string
}

export type TabUpdate = TabWriteEvidence & {
  readonly operation: 'update'
  readonly actor: TabActor
  readonly receiptId: string
  readonly url: string
  readonly updateUrl: string
  readonly confirmedUrl?: string
}

export type TabTarget = { readonly outstanding?: readonly string[] } & (PendingTabOperation
  | { operation: 'confirmed'; actor: TabActor; receiptId: string; url: string }
  | (Omit<TabUpdate, 'operation'> & { operation: 'confirmed-update'; confirmedUrl: string })
  | { operation: 'legacy'; actor?: undefined; receiptId?: string; url: string })

export const MAX_OUTSTANDING_TAB_UPDATES = 16

export function tabUpdateDigest(actor: TabActor, tabId: string, url: string): string {
  return createHash('sha256').update(JSON.stringify([actor.chatId, actor.botId, actor.appId, tabId, url])).digest('hex')
}

function tabUpdatesKey(chatId: string): string {
  return 'topic_tab_updates:' + chatId
}

function patchErrorKey(chatId: string): string {
  return 'topic_patch_error:' + chatId
}

function tabCheckKey(chatId: string): string {
  return 'topic_tab_check:' + chatId
}

function tabErrorKey(chatId: string): string {
  return 'topic_tab_error:' + chatId
}

// Keep the card's error independent. Older readers still see the Tab error if it is the only one.
const boardColumns = `*,
  (SELECT value FROM kv_meta WHERE key = '${tabErrorKey('')}' || chat_topic_boards.chat_id) AS tab_error,
  (SELECT value FROM kv_meta WHERE key = '${patchErrorKey('')}' || chat_topic_boards.chat_id) AS patch_error`

function tabActorKey(chatId: string): string {
  return 'topic_tab_actor:' + chatId
}

function pendingTabKey(chatId: string): string {
  return 'pending_topic_tab:' + chatId
}

// Tab ownership is independent of the Pin publisher and can outlive group discovery.
const maintainedTab = `EXISTS (
  SELECT 1 FROM kv_meta
  WHERE key IN ('${tabActorKey('')}' || chat_topic_boards.chat_id, '${pendingTabKey('')}' || chat_topic_boards.chat_id)
    AND COALESCE(json_extract(value, '$.actor.botId'), json_extract(value, '$.botId')) = ?
)`

export function hasMaintainedTab(db: BridgeDatabase, botId: string, chatId?: string): boolean {
  const filter = chatId ? 'chat_id = ? AND ' : ''
  return Boolean(db.prepare(`SELECT 1 FROM chat_topic_boards WHERE ${filter}${maintainedTab} LIMIT 1`)
    .get(...(chatId ? [chatId, botId] : [botId])))
}

export const TAB_MAINTAINER_REQUIRED =
  '原伙伴仍在维护群标签页。请先关闭其他伙伴的标签页，用原伙伴清理后重试，再由新伙伴开启。'

export interface ChatTopicBoardRecord {
  readonly chatId: string
  readonly botId: string
  readonly boardMessageId?: string
  readonly boardSenderBotId?: string
  readonly boardCreatedAtMs?: number
  readonly pinnedMode: TopicBoardPinnedMode
  readonly chatTabId?: string
  readonly chatTabUrl?: string
  readonly lastSyncedAtMs?: number
  readonly lastError?: string
  readonly chatTabLastError?: string
  readonly updatedAtMs: number
}

export interface UpsertChatTopicBoardInput {
  readonly chatId: string
  readonly botId: string
  readonly boardMessageId?: string | null
  readonly senderAppId?: string
  readonly boardCreatedAtMs?: number | null
  readonly pinnedMode?: TopicBoardPinnedMode
  readonly chatTabId?: string | null
  readonly chatTabUrl?: string | null
  readonly lastSyncedAtMs?: number | null
  readonly lastError?: string | null
  readonly updatedAtMs?: number
}

interface ChatTopicBoardRow {
  readonly chat_id: string
  readonly bot_id: string
  readonly board_message_id: string | null
  readonly board_sender_bot_id: string | null
  readonly board_created_at_ms: number | null
  readonly pinned_mode: string
  readonly chat_tab_id: string | null
  readonly chat_tab_url: string | null
  readonly last_synced_at_ms: number | null
  readonly last_error: string | null
  readonly tab_error: string | null
  readonly patch_error: string | null
  readonly updated_at_ms: number
}

function normalizePinnedMode(raw: string | undefined): TopicBoardPinnedMode {
  if (raw === 'top_notice' || raw === 'pin') return raw
  return 'none'
}

function hydrateBoardRow(row: ChatTopicBoardRow): ChatTopicBoardRecord {
  const lastError = row.patch_error ?? row.last_error ?? row.tab_error
  return {
    chatId: row.chat_id,
    botId: row.bot_id,
    ...(row.board_sender_bot_id ? { boardSenderBotId: row.board_sender_bot_id } : {}),
    ...(row.board_message_id ? { boardMessageId: row.board_message_id } : {}),
    ...(row.board_created_at_ms !== null && row.board_created_at_ms !== undefined
      ? { boardCreatedAtMs: Number(row.board_created_at_ms) }
      : {}),
    pinnedMode: normalizePinnedMode(row.pinned_mode),
    ...(row.chat_tab_id ? { chatTabId: row.chat_tab_id } : {}),
    ...(row.chat_tab_url ? { chatTabUrl: row.chat_tab_url } : {}),
    ...(row.last_synced_at_ms !== null && row.last_synced_at_ms !== undefined
      ? { lastSyncedAtMs: Number(row.last_synced_at_ms) }
      : {}),
    ...(row.tab_error ? { chatTabLastError: row.tab_error } : {}),
    ...(lastError ? { lastError } : {}),
    updatedAtMs: Number(row.updated_at_ms),
  }
}

function normalizeNullableString(
  incoming: string | null | undefined,
  existing: string | undefined,
): string | null {
  if (incoming === undefined) return existing ?? null
  if (incoming === null) return null
  const clean = incoming.trim()
  return clean || null
}

function normalizeNullableNumber(
  incoming: number | null | undefined,
  existing: number | undefined,
): number | null {
  if (incoming === undefined) return existing ?? null
  if (incoming === null) return null
  return Number.isFinite(incoming) ? Math.floor(incoming) : null
}

// A Pin or Tab may appear after remote cleanup. Reject the local deletion atomically.
export function deleteClearedBoard(db: BridgeDatabase, chatId: string): boolean {
  const deleted = db.prepare(
    `DELETE FROM chat_topic_boards WHERE chat_id = ?
       AND COALESCE(chat_tab_id, '') = '' AND COALESCE(chat_tab_url, '') = ''
       AND NOT EXISTS (SELECT 1 FROM chat_topic_board_pins WHERE chat_id = ?)
       AND NOT EXISTS (SELECT 1 FROM kv_meta WHERE key = ?)`,
  ).run(chatId, chatId, pendingTabKey(chatId))
  if (Number(deleted.changes)) {
    db.deleteMeta(tabErrorKey(chatId))
    db.deleteMeta(tabUpdatesKey(chatId))
    db.deleteMeta(patchErrorKey(chatId))
    return true
  }
  if (db.prepare('SELECT 1 FROM chat_topic_board_pins WHERE chat_id = ? LIMIT 1').get(chatId)) {
    throw new Error('仍有看板消息 Pin 待清理，已保留配置，请重试')
  }
  if (db.prepare('SELECT 1 FROM chat_topic_boards WHERE chat_id = ?').get(chatId)) {
    throw new Error('仍有群标签页待清理，已保留配置，请重试')
  }
  return false
}

/**
 * SQLite repository for `chat_topic_boards` — persists each Feishu group's
 * single living task board card message and optional Chat Tab binding.
 */
export class TopicBoardRepo {
  constructor(private readonly db: BridgeDatabase) {}

  getBoard(rawChatId: string): ChatTopicBoardRecord | undefined {
    const chatId = rawChatId.trim()
    if (!chatId) return undefined
    const row = this.db
      .prepare(`SELECT ${boardColumns} FROM chat_topic_boards WHERE chat_id = ? LIMIT 1`)
      .get(chatId) as ChatTopicBoardRow | undefined
    return row ? hydrateBoardRow(row) : undefined
  }

  // The app identifier is private storage metadata, never part of the public board view.
  boardSenderStatus(
    chatId: string,
    messageId: string,
    botId: string,
    appId: string,
  ): 'verified' | 'unknown' | 'different' {
    const row = this.db.prepare(
      `SELECT board_sender_app_id FROM chat_topic_boards
       WHERE chat_id = ? AND board_message_id = ? AND board_sender_bot_id = ?`,
    ).get(chatId, messageId, botId) as { board_sender_app_id: string | null } | undefined
    if (!row) return 'different'
    if (!row.board_sender_app_id) return 'unknown'
    return row.board_sender_app_id === appId ? 'verified' : 'different'
  }

  recordPatchError(chatId: string, messageId: string, botId: string, appId: string, error: string): void {
    if (this.boardSenderStatus(chatId, messageId, botId, appId) !== 'different') {
      this.db.setMeta(patchErrorKey(chatId), error)
    }
  }

  // A late acknowledgement must never confirm the identity of a replacement card.
  recordSuccessfulPatch(
    chatId: string,
    messageId: string,
    botId: string,
    appId: string,
    nowMs: number,
  ): ChatTopicBoardRecord | undefined {
    return this.db.transaction(() => {
      const updated = this.db.prepare(
        `UPDATE chat_topic_boards SET board_sender_app_id = ?, last_synced_at_ms = ?, updated_at_ms = ?
         WHERE chat_id = ? AND board_message_id = ? AND board_sender_bot_id = ?
           AND (board_sender_app_id IS NULL OR board_sender_app_id = ?)`,
      ).run(appId, nowMs, nowMs, chatId, messageId, botId, appId)
      if (!Number(updated.changes)) return undefined
      this.db.deleteMeta(patchErrorKey(chatId))
      return this.getBoard(chatId)
    })
  }

  listBoards(rawBotId?: string, options?: { includeBoundGroups: boolean }): ChatTopicBoardRecord[] {
    const botId = rawBotId?.trim() ?? ''
    const where = options?.includeBoundGroups
      ? `WHERE bot_id = ? OR chat_id IN (SELECT chat_id FROM groups WHERE bot_id = ?) OR ${maintainedTab}`
      : 'WHERE bot_id = ?'
    const params = options?.includeBoundGroups ? [botId, botId, botId] : [botId]
    const rows = this.db.prepare(
      `SELECT ${boardColumns} FROM chat_topic_boards ${botId ? where : ''} ORDER BY updated_at_ms DESC`,
    ).all(...(botId ? params : [])) as unknown as ChatTopicBoardRow[]
    return rows.map(hydrateBoardRow)
  }

  upsertBoard(input: UpsertChatTopicBoardInput): ChatTopicBoardRecord | undefined {
    const chatId = input.chatId.trim()
    const botId = input.botId.trim()
    if (!chatId || !botId) return undefined

    const existing = this.getBoard(chatId)
    // Tab writes, error records and card callbacks are metadata, never a handoff.
    const ownerId = existing && input.boardMessageId === undefined ? existing.botId : botId
    const nowMs = Math.floor(input.updatedAtMs ?? Date.now())
    const boardMessageId = normalizeNullableString(input.boardMessageId, existing?.boardMessageId)
    const boardCreatedAtMs = normalizeNullableNumber(
      input.boardCreatedAtMs,
      existing?.boardCreatedAtMs,
    )
    const pinnedMode = normalizePinnedMode(input.pinnedMode ?? existing?.pinnedMode)
    const chatTabId = normalizeNullableString(input.chatTabId, existing?.chatTabId)
    const chatTabUrl = normalizeNullableString(input.chatTabUrl, existing?.chatTabUrl)
    const lastSyncedAtMs = normalizeNullableNumber(input.lastSyncedAtMs, existing?.lastSyncedAtMs)
    const lastError = normalizeNullableString(input.lastError, undefined)

    this.db
      .prepare(
        `INSERT INTO chat_topic_boards (
           chat_id, bot_id, board_message_id, board_created_at_ms,
           pinned_mode, chat_tab_id, chat_tab_url,
           last_synced_at_ms, last_error, updated_at_ms, board_sender_bot_id, board_sender_app_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(chat_id) DO UPDATE SET
           bot_id = excluded.bot_id,
           board_sender_bot_id = CASE WHEN board_message_id IS excluded.board_message_id
             THEN board_sender_bot_id ELSE excluded.board_sender_bot_id END,
           board_sender_app_id = CASE WHEN board_message_id IS excluded.board_message_id
             THEN board_sender_app_id ELSE excluded.board_sender_app_id END,
           board_message_id = excluded.board_message_id,
           board_created_at_ms = excluded.board_created_at_ms,
           pinned_mode = excluded.pinned_mode,
           chat_tab_id = excluded.chat_tab_id,
           chat_tab_url = excluded.chat_tab_url,
           last_synced_at_ms = excluded.last_synced_at_ms,
           last_error = CASE WHEN ? THEN excluded.last_error ELSE chat_topic_boards.last_error END,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        chatId,
        ownerId,
        boardMessageId,
        boardCreatedAtMs,
        pinnedMode,
        chatTabId,
        chatTabUrl,
        lastSyncedAtMs,
        lastError,
        nowMs,
        boardMessageId ? botId : null,
        boardMessageId ? input.senderAppId ?? null : null,
        input.lastError !== undefined ? 1 : 0,
      )
    if (existing?.boardMessageId !== (boardMessageId ?? undefined)) this.db.deleteMeta(patchErrorKey(chatId))
    return this.getBoard(chatId)
  }

  updateBoardMessage(
    rawChatId: string,
    input: {
      readonly botId: string
      readonly boardMessageId: string
      readonly senderAppId?: string
      readonly boardCreatedAtMs: number
      readonly pinnedMode: TopicBoardPinnedMode
      readonly lastSyncedAtMs?: number
      readonly lastError?: string | null
      readonly updatedAtMs?: number
    },
  ): ChatTopicBoardRecord | undefined {
    const nowMs = Math.floor(input.updatedAtMs ?? Date.now())
    return this.upsertBoard({
      chatId: rawChatId,
      botId: input.botId,
      boardMessageId: input.boardMessageId,
      senderAppId: input.senderAppId,
      boardCreatedAtMs: input.boardCreatedAtMs,
      pinnedMode: input.pinnedMode,
      lastSyncedAtMs: input.lastSyncedAtMs ?? nowMs,
      lastError: input.lastError === undefined ? null : input.lastError,
      updatedAtMs: nowMs,
    })
  }

  trackPin(chatId: string, messageId: string, botId: string): boolean {
    const result = this.db.prepare(
      `INSERT INTO chat_topic_board_pins (chat_id, message_id, bot_id) VALUES (?, ?, ?)
       ON CONFLICT (chat_id, message_id) DO NOTHING`,
    ).run(chatId, messageId, botId)
    return Number(result.changes) > 0
  }

  needsPinCleanup(board: ChatTopicBoardRecord): boolean {
    if (board.boardMessageId || board.pinnedMode !== 'none') return true
    return Boolean(this.db.prepare(
      'SELECT 1 FROM chat_topic_board_pins WHERE chat_id = ? LIMIT 1',
    ).get(board.chatId))
  }

  // Bound each cleanup pass even if the bot lacked permission for many card rotations.
  listPins(chatId: string, exceptMessageId = ''): { messageId: string; botId: string }[] {
    return this.db.prepare(
      `SELECT message_id AS messageId, bot_id AS botId FROM chat_topic_board_pins
       WHERE chat_id = ? AND message_id <> ? ORDER BY rowid DESC LIMIT 20`,
    ).all(chatId, exceptMessageId) as { messageId: string; botId: string }[]
  }

  forgetPin(chatId: string, messageId: string): void {
    this.db.prepare(
      'DELETE FROM chat_topic_board_pins WHERE chat_id = ? AND message_id = ?',
    ).run(chatId, messageId)
  }

  // The Pin publisher can change independently of the app that verified the Tab.
  tabActor(chatId: string): TabActor | undefined {
    const raw = this.db.getMeta(tabActorKey(chatId))
    return raw === undefined ? undefined : JSON.parse(raw) as TabActor
  }

  pendingTabOperation(chatId: string): PendingTabOperation | undefined {
    const raw = this.db.getMeta(pendingTabKey(chatId))
    if (raw === undefined) return undefined
    const entry = JSON.parse(raw) as PendingTabOperation
    if (!entry?.url || typeof entry.url !== 'string' ||
        (entry.operation === 'delete' && (!entry.receiptId || !entry.actor))) {
      throw new Error('群标签页操作记录不完整')
    }
    return entry
  }

  // A check is single-use and never turns a confirmed Tab into a pending write.
  takeTabCheck(chatId: string): TabCheck | undefined {
    // Retire pre-upgrade checks that were not bound to a specific URL and ID.
    const pending = this.pendingTabOperation(chatId)
    if (pending && 'verification' in pending) {
      const { verification: _legacy, ...entry } = pending
      this.savePendingTab(chatId, entry)
    }
    const row = this.db.prepare('DELETE FROM kv_meta WHERE key = ? RETURNING value').get(tabCheckKey(chatId)) as { value: string } | undefined
    return row ? JSON.parse(row.value) as TabCheck : undefined
  }

  saveTabCheck(check: TabCheck): void {
    this.db.setMeta(tabCheckKey(check.chatId), JSON.stringify(check))
  }

  savePendingTab(chatId: string, entry: PendingTabOperation): void {
    this.db.setMeta(pendingTabKey(chatId), JSON.stringify(entry))
  }

  outstandingTabUpdates(chatId: string): string[] {
    const raw = this.db.getMeta(tabUpdatesKey(chatId))
    if (raw === undefined) return []
    const values: unknown = JSON.parse(raw)
    if (!Array.isArray(values) || values.length > MAX_OUTSTANDING_TAB_UPDATES ||
        values.some(value => typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value))) {
      throw new Error('群标签页未决更新记录不完整，请核对后重试')
    }
    return values
  }

  private saveOutstanding(chatId: string, values: readonly string[]): void {
    if (values.length > MAX_OUTSTANDING_TAB_UPDATES) throw new Error('群标签页未决更新记录超出上限')
    if (values.length) this.db.setMeta(tabUpdatesKey(chatId), JSON.stringify(values))
    else this.db.deleteMeta(tabUpdatesKey(chatId))
  }

  // Reserve before dispatch. Unknown outcomes survive a restart, even if another write succeeds.
  beginTabUpdate(entry: TabUpdate, outstanding: readonly string[]): (outcome: 'accepted' | 'rejected') => void {
    const { actor, receiptId, updateUrl } = entry
    const { chatId, botId } = actor
    const next = [...outstanding, tabUpdateDigest(actor, receiptId, updateUrl)]
    if (next.length > MAX_OUTSTANDING_TAB_UPDATES) {
      throw new Error('群标签页未决更新已达上限，请等待原请求生效后重试同步，或核实原标签后关闭')
    }
    const previous = this.db.transaction(() => {
      const pending = this.pendingTabOperation(chatId)
      const before = this.outstandingTabUpdates(chatId)
      this.beginTabWrite(chatId, botId, entry, next)
      // A rejection rolls back this dispatch, never the prior write proven by its preflight read.
      if (pending?.operation === 'update' && outstanding.length < before.length) {
        if (pending.updateUrl === entry.url) return { pending: { ...pending, accepted: true }, before: outstanding }
        if (pending.url === entry.url) return { pending: { ...pending, inlineUpgradeName: undefined }, before: outstanding }
      }
      return { pending, before }
    })
    return outcome => this.db.transaction(() => {
      if (this.db.getMeta(pendingTabKey(chatId)) !== JSON.stringify(entry) ||
          this.db.getMeta(tabUpdatesKey(chatId)) !== JSON.stringify(next)) {
        throw new Error('群标签页更新目标已变更，请重新核对')
      }
      if (outcome === 'accepted') {
        // The exact receipt settles this request, but the live configuration still needs a list read.
        this.savePendingTab(chatId, { ...entry, accepted: true })
        this.saveOutstanding(chatId, outstanding)
        return
      }
      if (previous.pending) this.savePendingTab(chatId, previous.pending)
      else this.db.deleteMeta(pendingTabKey(chatId))
      this.saveOutstanding(chatId, previous.before)
    })
  }

  beginTabWrite(
    chatId: string, botId: string, entry: PendingTabOperation, outstanding?: readonly string[],
  ): void {
    this.db.transaction(() => {
      const pending = this.pendingTabOperation(chatId)
      if ((entry.operation === 'create' && (pending || this.tabActor(chatId))) ||
          (pending?.operation === 'delete' && entry.operation !== 'delete')) {
        throw new Error('上次群标签页操作仍待核对')
      }
      const previous = this.getBoard(chatId)
      if (!previous?.chatTabId && !previous?.chatTabUrl) {
        this.upsertBoard({ chatId, botId, chatTabUrl: entry.url })
      }
      this.db.deleteMeta(tabCheckKey(chatId))
      if (outstanding) this.saveOutstanding(chatId, outstanding)
      this.savePendingTab(chatId, entry)
    })
  }

  observePendingTab(chatId: string, pending: PendingTabOperation, tabId: string): void {
    if (pending.receiptId) return
    this.savePendingTab(chatId, { ...pending, receiptId: tabId })
  }

  rejectTabCreation(chatId: string, previous?: ChatTopicBoardRecord): void {
    if (previous?.chatTabId || previous?.chatTabUrl) this.db.deleteMeta(pendingTabKey(chatId))
    else this.clearBoardTab(chatId)
  }

  private finishTabOperation(
    input: UpsertChatTopicBoardInput, actor?: TabActor, outstanding: readonly string[] = [],
  ): ChatTopicBoardRecord | undefined {
    return this.db.transaction(() => {
      const key = tabErrorKey(input.chatId.trim())
      if (input.lastError) this.db.setMeta(key, input.lastError)
      else this.db.deleteMeta(key)
      const board = this.upsertBoard({ ...input, lastError: undefined })
      if (board) {
        this.saveOutstanding(board.chatId, outstanding)
        this.db.deleteMeta(pendingTabKey(board.chatId))
        this.db.deleteMeta(tabCheckKey(board.chatId))
        if (actor) this.db.setMeta(tabActorKey(board.chatId), JSON.stringify(actor))
        else this.db.deleteMeta(tabActorKey(board.chatId))
      }
      return board
    })
  }

  updateBoardTab(
    rawChatId: string,
    input: {
      readonly botId: string
      readonly appId?: string
      readonly chatTabId: string
      readonly chatTabUrl: string
      readonly outstanding?: readonly string[]
      readonly lastSyncedAtMs?: number
      readonly lastError?: string | null
      readonly updatedAtMs?: number
    },
  ): ChatTopicBoardRecord | undefined {
    const nowMs = Math.floor(input.updatedAtMs ?? Date.now())
    return this.finishTabOperation({
      chatId: rawChatId,
      botId: input.botId,
      chatTabId: input.chatTabId,
      chatTabUrl: input.chatTabUrl,
      lastSyncedAtMs: input.lastSyncedAtMs ?? nowMs,
      lastError: input.lastError === undefined ? null : input.lastError,
      updatedAtMs: nowMs,
    }, input.appId ? { chatId: rawChatId.trim(), botId: input.botId, appId: input.appId } : undefined, input.outstanding)
  }

  clearBoardMessage(
    rawChatId: string,
    options: { readonly botId?: string; readonly lastError?: string | null; readonly updatedAtMs?: number } = {},
  ): ChatTopicBoardRecord | undefined {
    const existing = this.getBoard(rawChatId)
    if (!existing && !options.botId) return undefined
    const nowMs = Math.floor(options.updatedAtMs ?? Date.now())
    return this.upsertBoard({
      chatId: rawChatId,
      botId: options.botId?.trim() || existing!.botId,
      boardMessageId: null,
      boardCreatedAtMs: null,
      pinnedMode: 'none',
      ...(options.lastError !== undefined ? { lastError: options.lastError } : {}),
      updatedAtMs: nowMs,
    })
  }

  clearBoardTab(
    rawChatId: string,
    options: { readonly botId?: string; readonly lastError?: string | null; readonly updatedAtMs?: number } = {},
  ): ChatTopicBoardRecord | undefined {
    const existing = this.getBoard(rawChatId)
    if (!existing && !options.botId) return undefined
    const nowMs = Math.floor(options.updatedAtMs ?? Date.now())
    return this.finishTabOperation({
      chatId: rawChatId,
      botId: options.botId?.trim() || existing!.botId,
      chatTabId: null,
      chatTabUrl: null,
      ...(options.lastError !== undefined ? { lastError: options.lastError } : {}),
      updatedAtMs: nowMs,
    })
  }

  recordTabError(chatId: string, botId: string, error: string, updatedAtMs: number): void {
    this.db.transaction(() => {
      this.db.setMeta(tabErrorKey(chatId), error)
      this.upsertBoard({ chatId, botId, updatedAtMs })
    })
  }

  recordError(
    rawChatId: string,
    rawBotId: string,
    rawError: string,
    updatedAtMs = Date.now(),
  ): ChatTopicBoardRecord | undefined {
    return this.upsertBoard({
      chatId: rawChatId,
      botId: rawBotId,
      lastError: rawError,
      updatedAtMs,
    })
  }

  deleteBoard(rawChatId: string): boolean {
    const chatId = rawChatId.trim()
    if (!chatId) return false
    return deleteClearedBoard(this.db, chatId)
  }
}
