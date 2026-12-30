import type { SqlMigration } from './001-initial.js'

/** Retain the last independent result while confirmations or follow-ups take precedence. */
export const TOPIC_LIFECYCLE_MIGRATION: SqlMigration = {
  version: 46,
  name: '046_topic_lifecycle',
  sql: `
ALTER TABLE chat_topics ADD COLUMN task_outcome TEXT;
ALTER TABLE chat_topics ADD COLUMN task_source_at_ms INTEGER;
ALTER TABLE chat_topics ADD COLUMN task_source_id TEXT;

-- A binding can expire or change owner before its outstanding follow-up finishes.
CREATE TABLE topic_reminder_links (
  reminder_id TEXT PRIMARY KEY REFERENCES reminders(id) ON DELETE CASCADE,
  chat_id TEXT NOT NULL,
  topic_anchor TEXT NOT NULL,
  FOREIGN KEY (chat_id, topic_anchor) REFERENCES chat_topics(chat_id, topic_anchor) ON DELETE CASCADE
) STRICT;
CREATE INDEX idx_reminder_link_topic ON topic_reminder_links(chat_id, topic_anchor);

CREATE TRIGGER release_topic_reminder AFTER UPDATE OF status, archived_at_ms, bot_id, payload_json ON reminders
WHEN NEW.status = 'archived' OR NEW.archived_at_ms IS NOT NULL OR NEW.bot_id <> OLD.bot_id
  OR NOT json_valid(NEW.payload_json) OR NOT json_valid(OLD.payload_json)
  OR json_extract(NEW.payload_json, '$.origin.chatType', '$.origin.deliveryMode', '$.origin.chatId',
                  '$.origin.replyToMessageId', '$.origin.sourceSessionId') IS NOT
     json_extract(OLD.payload_json, '$.origin.chatType', '$.origin.deliveryMode', '$.origin.chatId',
                  '$.origin.replyToMessageId', '$.origin.sourceSessionId')
BEGIN
  DELETE FROM topic_reminder_links WHERE reminder_id = OLD.id;
END;

CREATE INDEX idx_pending_turns_chat ON pending_turns(chat_id);
CREATE INDEX idx_open_reminders_chat ON reminders(json_extract(payload_json, '$.origin.chatId'))
  WHERE status IN ('scheduled', 'pending_confirm', 'running') AND json_valid(payload_json);
`,
}
