import type { SqlMigration } from './001-initial.js'

/** In-flight work must survive independently of the last answer and of audit retention. */
export const TOPIC_OBLIGATIONS_MIGRATION: SqlMigration = {
  version: 47,
  name: '047_topic_obligations',
  sql: `
ALTER TABLE chat_topics ADD COLUMN task_follow_up_error TEXT;

CREATE TABLE topic_handoffs (
  chat_id TEXT NOT NULL,
  topic_anchor TEXT NOT NULL,
  trigger_id TEXT NOT NULL,
  target TEXT NOT NULL,
  received INTEGER NOT NULL CHECK (received IN (0, 1)),
  PRIMARY KEY (chat_id, topic_anchor, trigger_id, target),
  FOREIGN KEY (chat_id, topic_anchor) REFERENCES chat_topics(chat_id, topic_anchor) ON DELETE CASCADE
) STRICT;
CREATE INDEX idx_topic_handoff_state ON topic_handoffs(received, chat_id, topic_anchor);

CREATE TRIGGER close_topic_obligations AFTER UPDATE OF closed_at_ms ON chat_topics
WHEN NEW.closed_at_ms IS NOT NULL
BEGIN
  DELETE FROM topic_handoffs WHERE chat_id = NEW.chat_id AND topic_anchor = NEW.topic_anchor;
  UPDATE chat_topics SET task_follow_up_error = NULL
    WHERE chat_id = NEW.chat_id AND topic_anchor = NEW.topic_anchor;
END;
`,
}
