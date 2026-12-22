import type { SqlMigration } from './001-initial.js'

// Earlier v35 builds copied the bot's current app onto pre-existing cards.
// Cards sent after that migration already carry their actual sending app.
export const UNVERIFIED_BOARD_APP_MIGRATION: SqlMigration = {
  version: 36,
  name: '036_unverified_board_app',
  sql: `
UPDATE chat_topic_boards SET board_sender_app_id = NULL
WHERE board_sender_app_id IS NOT NULL
  AND (board_created_at_ms IS NULL OR board_created_at_ms <= (
    SELECT applied_at_ms FROM schema_migrations WHERE version = 35
  ));
`,
}
