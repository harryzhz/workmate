import type { SqlMigration } from './001-initial.js'

// v37 may already contain ambiguous creates. Never infer a fresh replay window
// for those rows. Their original create_token remains the stable remote marker.
export const NATIVE_CREATE_RECOVERY_MIGRATION: SqlMigration = {
  version: 38,
  name: '038_native_create_recovery',
  sql: `
ALTER TABLE native_topic_lists ADD COLUMN retry_code TEXT;
ALTER TABLE native_topic_lists ADD COLUMN blocked INTEGER NOT NULL DEFAULT 0;
ALTER TABLE native_topic_tasks ADD COLUMN retry_code TEXT;
ALTER TABLE native_topic_tasks ADD COLUMN attempt_token TEXT;
ALTER TABLE native_topic_tasks ADD COLUMN attempt_hash TEXT;
ALTER TABLE native_topic_tasks ADD COLUMN attempted_at_ms INTEGER;
ALTER TABLE native_topic_tasks ADD COLUMN attempt_summary TEXT;
ALTER TABLE native_topic_tasks ADD COLUMN assignee_app TEXT;
CREATE UNIQUE INDEX native_topic_retry_code ON native_topic_tasks(retry_code) WHERE retry_code IS NOT NULL;
`,
}
