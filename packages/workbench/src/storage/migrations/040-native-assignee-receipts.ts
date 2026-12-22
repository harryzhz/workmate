import type { SqlMigration } from './001-initial.js'

// A v39 intent alone proves neither acceptance nor rejection.
export const NATIVE_ASSIGNEE_RECEIPTS_MIGRATION: SqlMigration = {
  version: 40,
  name: '040_native_assignee_receipts',
  sql: `
ALTER TABLE native_topic_assignee_changes ADD COLUMN acknowledged INTEGER NOT NULL DEFAULT 0;
ALTER TABLE native_topic_assignee_changes ADD COLUMN started_at_ms INTEGER;
ALTER TABLE native_topic_assignee_changes ADD COLUMN recovery_code TEXT;
CREATE UNIQUE INDEX native_assignee_recovery_code ON native_topic_assignee_changes(recovery_code)
  WHERE recovery_code IS NOT NULL;
CREATE TRIGGER invalidate_native_assignee_recovery AFTER UPDATE OF enabled, blocked ON native_topic_lists
WHEN NEW.enabled = 0 OR NEW.blocked = 1 BEGIN
  UPDATE native_topic_assignee_changes SET recovery_code = NULL
    WHERE create_token IN (SELECT create_token FROM native_topic_tasks WHERE chat_id = NEW.chat_id);
END;
`,
}
