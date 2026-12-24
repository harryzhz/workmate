import type { SqlMigration } from './001-initial.js'

// Versions 37–40 have already been used by some installations.
export const TOPIC_CLOSURE_MIGRATION: SqlMigration = {
  version: 41,
  name: '041_topic_closure',
  // Preserve the boundary even if an older build reopens the topic after an upgrade.
  sql: `
ALTER TABLE chat_topics ADD COLUMN last_closed_at_ms INTEGER;

CREATE TRIGGER chat_topics_keep_closure
AFTER UPDATE OF closed_at_ms ON chat_topics
WHEN OLD.closed_at_ms IS NOT NULL AND NEW.closed_at_ms IS NULL
BEGIN
  UPDATE chat_topics SET last_closed_at_ms = OLD.closed_at_ms
  WHERE chat_id = NEW.chat_id AND topic_anchor = NEW.topic_anchor;
END;
`,
}
