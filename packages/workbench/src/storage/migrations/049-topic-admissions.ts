import type { SqlMigration } from './001-initial.js'

/** Keep one decided position per topic and only the admissions that are still in flight. */
export const TOPIC_ADMISSIONS_MIGRATION: SqlMigration = {
  version: 49,
  name: '049_topic_admissions',
  sql: `
ALTER TABLE chat_topics ADD COLUMN task_result_started_at_ms INTEGER;
ALTER TABLE chat_topics ADD COLUMN task_result_order INTEGER;
ALTER TABLE chat_topics ADD COLUMN task_result_session_id TEXT;

CREATE TABLE topic_admissions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL,
  topic_anchor TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  started_at_ms INTEGER NOT NULL,
  source_at_ms INTEGER,
  retry_of TEXT,
  pending_id TEXT UNIQUE REFERENCES pending_turns(id) ON DELETE CASCADE,
  FOREIGN KEY (chat_id, topic_anchor) REFERENCES chat_topics(chat_id, topic_anchor) ON DELETE CASCADE
) STRICT;
CREATE INDEX idx_topic_admission_source ON topic_admissions(chat_id, bot_id, message_id, started_at_ms)
  WHERE pending_id IS NULL;

-- Admission precedes registration. Bind once, in the same transaction as the first pending write.
CREATE TRIGGER bind_topic_admission AFTER INSERT ON pending_turns
WHEN NEW.trigger <> 'p2p' AND json_valid(NEW.inbound_msg_json)
BEGIN
  UPDATE topic_admissions SET pending_id = NEW.id WHERE seq = (
    SELECT seq FROM topic_admissions WHERE pending_id IS NULL AND chat_id = NEW.chat_id
      AND bot_id = NEW.bot_id AND message_id = NEW.message_id AND started_at_ms = NEW.started_at_ms
      AND app_id = NEW.inbound_msg_json ->> 'larkAppId'
    ORDER BY seq DESC LIMIT 1
  );
END;

CREATE TRIGGER close_topic_admissions AFTER UPDATE OF closed_at_ms ON chat_topics
WHEN NEW.closed_at_ms IS NOT NULL
BEGIN
  DELETE FROM topic_admissions WHERE chat_id = NEW.chat_id AND topic_anchor = NEW.topic_anchor;
END;
`,
}
