import type { SqlMigration } from './001-initial.js'

/**
 * Migration 030:
 * - Creates bounded `chat_topics` table + indexes as the SSOT ledger for Feishu
 *   group topics (title, lifecycle status, root status reaction state, summary),
 *   decoupled from transient `session_bindings`.
 *
 * Strictly uses single quotes (SQLite DQS=0 safe).
 */
export const CHAT_TOPICS_MIGRATION: SqlMigration = {
  version: 30,
  name: '030_chat_topics',
  sql: `
CREATE TABLE IF NOT EXISTS chat_topics (
  chat_id                TEXT NOT NULL,
  topic_anchor           TEXT NOT NULL,
  root_message_id        TEXT,
  thread_id              TEXT,
  owner_bot_id           TEXT NOT NULL,
  latest_session_id      TEXT,
  title                  TEXT NOT NULL DEFAULT '',
  title_source           TEXT NOT NULL DEFAULT 'heuristic',
  status                 TEXT NOT NULL DEFAULT 'active',
  status_reason          TEXT,
  status_reaction_id     TEXT,
  status_reaction_bot_id TEXT,
  status_reaction_emoji  TEXT,
  creator_open_id        TEXT,
  creator_name           TEXT,
  last_actor_bot_id      TEXT,
  last_actor_name        TEXT,
  turn_count             INTEGER NOT NULL DEFAULT 0,
  summary_text           TEXT,
  created_at_ms          INTEGER NOT NULL,
  updated_at_ms          INTEGER NOT NULL,
  closed_at_ms           INTEGER,
  PRIMARY KEY (chat_id, topic_anchor)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_chat_topics_chat_status_updated
  ON chat_topics(chat_id, status, updated_at_ms DESC);

CREATE INDEX IF NOT EXISTS idx_chat_topics_thread
  ON chat_topics(chat_id, thread_id)
  WHERE thread_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_chat_topics_root_msg
  ON chat_topics(chat_id, root_message_id)
  WHERE root_message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_chat_topics_session
  ON chat_topics(latest_session_id)
  WHERE latest_session_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_chat_topics_updated
  ON chat_topics(updated_at_ms DESC);
`,
}
