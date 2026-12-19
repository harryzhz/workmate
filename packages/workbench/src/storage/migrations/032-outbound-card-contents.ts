import type { SqlMigration } from './001-initial.js'

/**
 * Migration 032:
 * - Creates `outbound_card_contents` table to persist extracted Markdown text
 *   for outbound Feishu Schema 2.0 interactive cards across all local bots so
 *   `history` / `message` reads can backfill the real content instead of
 *   Feishu's client-upgrade placeholder string.
 *
 * Strictly uses single quotes (SQLite DQS=0 safe).
 */
export const OUTBOUND_CARD_CONTENTS_MIGRATION: SqlMigration = {
  version: 32,
  name: '032_outbound_card_contents',
  sql: `
CREATE TABLE IF NOT EXISTS outbound_card_contents (
  message_id    TEXT PRIMARY KEY,
  bot_id        TEXT NOT NULL,
  chat_id       TEXT,
  text          TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_outbound_card_updated
  ON outbound_card_contents(updated_at_ms ASC);
`,
}
