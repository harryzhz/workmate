import type { BridgeDatabase } from './database.js'

export type TopicBoardPinnedMode = 'top_notice' | 'pin' | 'none'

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
  readonly patch_error: string | null
  readonly tab_error: string | null
  readonly updated_at_ms: number
}

function normalizePinnedMode(raw: string | undefined): TopicBoardPinnedMode {
  if (raw === 'top_notice' || raw === 'pin') return raw
  return 'none'
}

// The original column holds Pin/cleanup results. A card patch or an external
// tab refresh can only clear its own error, including across restarts.
const PATCH_ERROR = 'topic_patch_error:'
const TAB_ERROR = 'topic_tab_error:'
const boardColumns = `*,
  (SELECT value FROM kv_meta WHERE key = '${PATCH_ERROR}' || chat_topic_boards.chat_id) AS patch_error,
  (SELECT value FROM kv_meta WHERE key = '${TAB_ERROR}' || chat_topic_boards.chat_id) AS tab_error`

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

// Keep the test and deletion in one SQL statement. A Pin can appear between
// remote cleanup and the local deletion transaction (including on another bot).
export function deleteUnpinnedBoard(db: BridgeDatabase, chatId: string): boolean {
  const deleted = db.prepare(
    `DELETE FROM chat_topic_boards WHERE chat_id = ?
       AND NOT EXISTS (SELECT 1 FROM chat_topic_board_pins WHERE chat_id = ?)`,
  ).run(chatId, chatId)
  if (Number(deleted.changes)) {
    db.deleteMeta(PATCH_ERROR + chatId)
    db.deleteMeta(TAB_ERROR + chatId)
    return true
  }
  if (db.prepare('SELECT 1 FROM chat_topic_board_pins WHERE chat_id = ? LIMIT 1').get(chatId)) {
    throw new Error('仍有看板消息 Pin 待清理，已保留配置，请重试')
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
    this.db.transaction(() => {
      if (this.boardSenderStatus(chatId, messageId, botId, appId) !== 'different') {
        this.db.setMeta(PATCH_ERROR + chatId, error)
      }
    })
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
        `UPDATE chat_topic_boards SET board_sender_app_id = ?, last_synced_at_ms = ?, updated_at_ms = ?,
           last_error = CASE WHEN last_error LIKE '更新原卡片失败（%' THEN NULL ELSE last_error END
         WHERE chat_id = ? AND board_message_id = ? AND board_sender_bot_id = ?
           AND (board_sender_app_id IS NULL OR board_sender_app_id = ?)`,
      ).run(appId, nowMs, nowMs, chatId, messageId, botId, appId)
      if (!Number(updated.changes)) return undefined
      this.db.deleteMeta(PATCH_ERROR + chatId)
      return this.getBoard(chatId)
    })
  }

  listBoards(rawBotId?: string, options?: { includeBoundGroups: boolean }): ChatTopicBoardRecord[] {
    const botId = rawBotId?.trim() ?? ''
    const where = options?.includeBoundGroups
      ? 'WHERE bot_id = ? OR chat_id IN (SELECT chat_id FROM groups WHERE bot_id = ?)'
      : 'WHERE bot_id = ?'
    const params = options?.includeBoundGroups ? [botId, botId] : [botId]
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
    if (existing?.boardMessageId && existing.boardMessageId !== boardMessageId) this.db.deleteMeta(PATCH_ERROR + chatId)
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

  saveTabResult(input: UpsertChatTopicBoardInput): ChatTopicBoardRecord | undefined {
    return this.db.transaction(() => {
      const key = TAB_ERROR + input.chatId.trim()
      if (input.lastError) this.db.setMeta(key, input.lastError)
      else this.db.deleteMeta(key)
      return this.upsertBoard({ ...input, lastError: undefined })
    })
  }

  updateBoardTab(
    rawChatId: string,
    input: {
      readonly botId: string
      readonly chatTabId: string
      readonly chatTabUrl: string
      readonly lastSyncedAtMs?: number
      readonly lastError?: string | null
      readonly updatedAtMs?: number
    },
  ): ChatTopicBoardRecord | undefined {
    const nowMs = Math.floor(input.updatedAtMs ?? Date.now())
    return this.saveTabResult({
      chatId: rawChatId,
      botId: input.botId,
      chatTabId: input.chatTabId,
      chatTabUrl: input.chatTabUrl,
      lastSyncedAtMs: input.lastSyncedAtMs ?? nowMs,
      lastError: input.lastError === undefined ? null : input.lastError,
      updatedAtMs: nowMs,
    })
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
    return this.saveTabResult({
      chatId: rawChatId,
      botId: options.botId?.trim() || existing!.botId,
      chatTabId: null,
      chatTabUrl: null,
      ...(options.lastError !== undefined ? { lastError: options.lastError } : {}),
      updatedAtMs: nowMs,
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
    return deleteUnpinnedBoard(this.db, chatId)
  }
}
