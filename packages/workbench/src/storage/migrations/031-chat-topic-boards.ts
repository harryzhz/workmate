import type { SqlMigration } from './001-initial.js'

/**
 * Migration 031:
 * - Creates `chat_topic_boards` table tracking each group's single living
 *   task board card message (with 13-day rolling metadata and pin/top-notice mode)
 *   and optional Feishu Chat Tab binding.
 *
 * Strictly uses single quotes (SQLite DQS=0 safe).
 */
export const CHAT_TOPIC_BOARDS_MIGRATION: SqlMigration = {
  version: 31,
  name: '031_chat_topic_boards',
  sql: `
CREATE TABLE IF NOT EXISTS chat_topic_boards (
  chat_id             TEXT PRIMARY KEY,
  bot_id              TEXT NOT NULL,
  board_message_id    TEXT,
  board_created_at_ms INTEGER,
  pinned_mode         TEXT NOT NULL DEFAULT 'none',
  chat_tab_id         TEXT,
  chat_tab_url        TEXT,
  last_synced_at_ms   INTEGER,
  last_error          TEXT,
  updated_at_ms       INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_chat_topic_boards_bot
  ON chat_topic_boards(bot_id);
`,
}
