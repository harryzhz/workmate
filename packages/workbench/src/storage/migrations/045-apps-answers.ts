import type { SqlMigration } from './001-initial.js'

export const APPS_ANSWERS_MIGRATION: SqlMigration = {
  version: 45,
  name: '045_apps_answers',
  sql: `
CREATE TABLE apps_answers (
  id TEXT PRIMARY KEY,
  bot TEXT NOT NULL,
  source TEXT NOT NULL,
  message TEXT NOT NULL,
  session TEXT NOT NULL,
  seq INTEGER NOT NULL,
  expires INTEGER NOT NULL,
  payload TEXT NOT NULL,
  UNIQUE(session, seq)
) STRICT;
CREATE INDEX apps_expiry ON apps_answers(expires);
CREATE INDEX apps_source ON apps_answers(bot, source);
CREATE INDEX apps_message ON apps_answers(bot, message);
`,
}
