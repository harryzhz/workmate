import type { SqlMigration } from './001-initial.js'

// Ownership can move without a new message. Prefer the outbound receipt, then
// the original Pin target, over the mutable owner of a legacy board.
export const CHAT_TOPIC_BOARD_SENDER_MIGRATION: SqlMigration = {
  version: 35,
  name: '035_chat_topic_board_sender',
  sql: `
ALTER TABLE chat_topic_boards ADD COLUMN board_sender_bot_id TEXT;
ALTER TABLE chat_topic_boards ADD COLUMN board_sender_app_id TEXT;

UPDATE chat_topic_boards AS board
SET board_sender_bot_id = COALESCE(
  (SELECT bot_id FROM outbound_card_contents
   WHERE message_id = board.board_message_id AND (chat_id IS NULL OR chat_id = board.chat_id)),
  (SELECT bot_id FROM chat_topic_board_pins
   WHERE chat_id = board.chat_id AND message_id = board.board_message_id),
  board.bot_id
)
WHERE board_message_id IS NOT NULL;

-- Legacy rows have no record of the sending app. Only a successful message
-- update can establish it, even when the original bot still exists.
`,
}
