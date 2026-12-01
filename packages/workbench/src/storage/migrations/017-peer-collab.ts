import type { SqlMigration } from './001-initial.js'

/**
 * Migration 017:
 * Adds `peer_collab_events` table for auditing & observability of multi-agent
 * collaboration handoffs, silent peer asks, hop-limit stops, polite-closing skips,
 * backoff yields, and emergency `/cancel` broadcasts.
 */
export const PEER_COLLAB_MIGRATION: SqlMigration = {
  version: 17,
  name: '017_peer_collab',
  sql: `
CREATE TABLE IF NOT EXISTS peer_collab_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  trace_id TEXT,
  kind TEXT NOT NULL,
  mode TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  thread_anchor TEXT,
  from_bot_id TEXT NOT NULL,
  from_open_id TEXT,
  to_bot_id TEXT,
  to_open_id TEXT,
  hop_count INTEGER,
  max_hops INTEGER,
  status TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  artifacts_json TEXT,
  duration_ms INTEGER,
  created_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_peer_collab_events_chat_time
  ON peer_collab_events(chat_id, created_at_ms DESC);

CREATE INDEX IF NOT EXISTS idx_peer_collab_events_trace
  ON peer_collab_events(trace_id);

CREATE INDEX IF NOT EXISTS idx_peer_collab_events_time
  ON peer_collab_events(created_at_ms DESC);
`,
}
