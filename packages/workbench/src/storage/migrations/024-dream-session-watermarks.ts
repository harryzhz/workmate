import type { SqlMigration } from './001-initial.js'

/**
 * Migration 024:
 * Adds persistent per-session incremental Auto-Dream watermarks (`dream_session_watermarks`)
 * and safely backfills legacy `dream_states.processed_session_ids_json` entries with
 * sentinel `last_event_seq = -1` so existing processed sessions do not re-trigger on upgrade.
 */
export const DREAM_SESSION_WATERMARKS_MIGRATION: SqlMigration = {
  version: 24,
  name: '024_dream_session_watermarks',
  sql: `
CREATE TABLE IF NOT EXISTS dream_session_watermarks (
  bot_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  last_activity_ms INTEGER NOT NULL DEFAULT 0,
  last_event_seq INTEGER NOT NULL DEFAULT -1,
  updated_at_ms INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bot_id, session_id)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_dream_watermarks_bot_updated
  ON dream_session_watermarks(bot_id, updated_at_ms DESC);

INSERT OR IGNORE INTO dream_session_watermarks (
  bot_id, session_id, last_activity_ms, last_event_seq, updated_at_ms
)
SELECT
  ds.bot_id,
  CAST(je.value AS TEXT) AS session_id,
  COALESCE(ms.last_activity_ms, ds.last_dream_at_ms, 0) AS last_activity_ms,
  -1 AS last_event_seq,
  COALESCE(ds.last_dream_at_ms, 0) AS updated_at_ms
FROM dream_states ds
JOIN json_each(
  CASE
    WHEN json_valid(ds.processed_session_ids_json)
     AND json_type(ds.processed_session_ids_json) = 'array'
    THEN ds.processed_session_ids_json
    ELSE '[]'
  END
) je
LEFT JOIN managed_sessions ms
  ON ms.session_id = CAST(je.value AS TEXT) AND ms.bot_id = ds.bot_id
WHERE je.type = 'text' AND CAST(je.value AS TEXT) != '';
`,
}
