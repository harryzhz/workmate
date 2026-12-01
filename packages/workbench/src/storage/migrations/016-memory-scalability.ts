import type { SqlMigration } from './001-initial.js'

/**
 * Migration 016:
 * 1) Purges inactive (`superseded` / `archived`) rows from `memory_entries_fts` so
 *    BM25 IDF weights and FTS5 posting lists only reflect active long-term memories.
 * 2) Adds a composite covering index on `(bot_id, status, scope, scope_id, pinned, last_verified_ms)`
 *    to support SQL-pushed context recall without cross-chat/cross-workspace crowding.
 */
export const MEMORY_SCALABILITY_MIGRATION: SqlMigration = {
  version: 16,
  name: '016_memory_scalability',
  sql: `
DELETE FROM memory_entries_fts
WHERE entry_id IN (SELECT id FROM memory_entries WHERE status != 'active');

CREATE INDEX IF NOT EXISTS idx_memory_bot_status_scope
  ON memory_entries(bot_id, status, scope, scope_id, pinned DESC, last_verified_ms DESC);

CREATE INDEX IF NOT EXISTS idx_memory_superseded_by
  ON memory_entries(superseded_by);
`,
}
