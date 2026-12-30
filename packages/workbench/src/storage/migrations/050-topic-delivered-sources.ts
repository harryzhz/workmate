import type { SqlMigration } from './001-initial.js'

/** Keep recent credited inputs independent of the winning result and audit retention. */
export const TOPIC_DELIVERED_SOURCES_MIGRATION: SqlMigration = {
  version: 50,
  name: '050_topic_delivered_sources',
  sql: `
CREATE TABLE topic_delivered_sources (
  chat_id TEXT NOT NULL,
  topic_anchor TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  PRIMARY KEY (chat_id, topic_anchor, bot_id, app_id, message_id),
  FOREIGN KEY (chat_id, topic_anchor) REFERENCES chat_topics(chat_id, topic_anchor) ON DELETE CASCADE
) STRICT;
`,
}
