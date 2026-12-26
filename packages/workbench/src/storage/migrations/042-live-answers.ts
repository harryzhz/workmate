import type { SqlMigration } from './001-initial.js'

export const LIVE_ANSWERS_MIGRATION: SqlMigration = {
  version: 42,
  name: '042_live_answers',
  sql: `
CREATE TABLE live_answers (
  id TEXT PRIMARY KEY,
  bot TEXT NOT NULL,
  source TEXT NOT NULL,
  message TEXT NOT NULL,
  session TEXT NOT NULL,
  seq INTEGER NOT NULL,
  expires INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  pending INTEGER NOT NULL DEFAULT 0,
  payload TEXT NOT NULL,
  UNIQUE(session, seq)
) STRICT;
CREATE INDEX live_expiry ON live_answers(expires);
CREATE INDEX live_source ON live_answers(bot, source);
CREATE INDEX live_message ON live_answers(bot, message);
`,
}
