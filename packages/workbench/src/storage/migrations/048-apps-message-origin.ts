import type { SqlMigration } from './001-initial.js'

export const APPS_MESSAGE_ORIGIN_MIGRATION: SqlMigration = {
  version: 48,
  name: '048_apps_message_origin',
  sql: `
ALTER TABLE managed_sessions ADD COLUMN apps_origin TEXT;
CREATE INDEX apps_origin_policy ON managed_sessions(bot_id, chat_id) WHERE apps_origin IS NOT NULL;
`,
}
