import type { SqlMigration } from './001-initial.js'

// Keep remote identities even when syncing is disabled or the original bot goes
// away. A new application must never silently create a replacement list.
export const NATIVE_TOPIC_LISTS_MIGRATION: SqlMigration = {
  version: 37,
  name: '037_native_topic_lists',
  sql: `
CREATE TABLE native_topic_lists (
  chat_id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  list_name TEXT NOT NULL UNIQUE,
  creating INTEGER NOT NULL DEFAULT 0,
  list_guid TEXT UNIQUE,
  active_guid TEXT,
  waiting_guid TEXT,
  done_guid TEXT,
  enabled INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
) STRICT;
CREATE INDEX native_topic_lists_bot ON native_topic_lists(bot_id, enabled);

CREATE TABLE native_topic_tasks (
  chat_id TEXT NOT NULL REFERENCES native_topic_lists(chat_id),
  topic_anchor TEXT NOT NULL,
  task_guid TEXT UNIQUE,
  create_token TEXT NOT NULL UNIQUE,
  creating INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1,
  pending INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (chat_id, topic_anchor)
) STRICT;
CREATE INDEX native_topic_tasks_pending ON native_topic_tasks(chat_id, pending, topic_anchor);

CREATE TRIGGER stop_native_on_unbind AFTER DELETE ON groups BEGIN
  UPDATE native_topic_lists SET enabled = 0 WHERE chat_id = OLD.chat_id AND bot_id = OLD.bot_id;
END;
CREATE TRIGGER stop_native_on_delete AFTER DELETE ON bots BEGIN
  UPDATE native_topic_lists SET enabled = 0 WHERE bot_id = OLD.id;
END;
CREATE TRIGGER stop_native_on_switch AFTER UPDATE OF lark_app_id ON bots
WHEN NEW.lark_app_id <> OLD.lark_app_id BEGIN
  UPDATE native_topic_lists SET enabled = 0 WHERE bot_id = OLD.id;
END;
`,
}
