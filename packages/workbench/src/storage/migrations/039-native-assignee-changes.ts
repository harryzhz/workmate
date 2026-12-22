import type { SqlMigration } from './001-initial.js'

// One in-flight change per stable task marker. A v38 assignee is not evidence
// that a change was dispatched, so no pending operations are inferred on upgrade.
export const NATIVE_ASSIGNEE_CHANGES_MIGRATION: SqlMigration = {
  version: 39,
  name: '039_native_assignee_changes',
  sql: `
CREATE TABLE native_topic_assignee_changes (
  create_token TEXT PRIMARY KEY REFERENCES native_topic_tasks(create_token) ON DELETE CASCADE,
  change_id TEXT NOT NULL UNIQUE,
  task_guid TEXT NOT NULL,
  list_guid TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('add', 'remove')),
  target_app TEXT NOT NULL
) STRICT;
`,
}
