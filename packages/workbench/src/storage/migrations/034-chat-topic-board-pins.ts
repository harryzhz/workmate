import type { SqlMigration } from './001-initial.js'

// Message Pins are independent of group notices. Keep superseded Pins until
// Feishu confirms their removal, including across a failed roll and a restart.
export const CHAT_TOPIC_BOARD_PINS_MIGRATION: SqlMigration = {
  version: 34,
  name: '034_chat_topic_board_pins',
  sql: `
CREATE TABLE chat_topic_board_pins (
  chat_id    TEXT NOT NULL REFERENCES chat_topic_boards(chat_id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  bot_id     TEXT NOT NULL,
  PRIMARY KEY (chat_id, message_id)
) STRICT;

INSERT INTO chat_topic_board_pins (chat_id, message_id, bot_id)
SELECT chat_id, board_message_id, bot_id FROM chat_topic_boards
WHERE pinned_mode = 'pin' AND board_message_id IS NOT NULL;
`,
}
