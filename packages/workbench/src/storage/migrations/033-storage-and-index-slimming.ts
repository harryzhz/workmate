import type { SqlMigration } from './001-initial.js'

/**
 * Migration 033:
 * - Rebuilds `idx_tel_events_bot_chat_ts` as `(bot_id, timestamp_ms DESC, chat_id)` so
 *   per-bot time-window observability queries scan one contiguous index range.
 * - Converts `idx_tel_events_kind_ts` into a partial index (`WHERE record_kind != 'llm_step'`)
 *   trimming ~90% of index pages while keeping turn/proactive/triage/inbound queries indexed.
 * - Converts `idx_tel_events_session` into a partial index (`WHERE session_id != ''`) so
 *   session-less inbound records no longer bloat the session lookup index.
 *
 * Strictly uses single quotes (SQLite DQS=0 safe).
 */
export const STORAGE_AND_INDEX_SLIMMING_MIGRATION: SqlMigration = {
  version: 33,
  name: '033_storage_and_index_slimming',
  sql: `
DROP INDEX IF EXISTS idx_tel_events_bot_chat_ts;
CREATE INDEX IF NOT EXISTS idx_tel_events_bot_chat_ts
  ON telemetry_usage_events(bot_id, timestamp_ms DESC, chat_id);

DROP INDEX IF EXISTS idx_tel_events_kind_ts;
CREATE INDEX IF NOT EXISTS idx_tel_events_kind_ts
  ON telemetry_usage_events(record_kind, timestamp_ms DESC)
  WHERE record_kind != 'llm_step';

DROP INDEX IF EXISTS idx_tel_events_session;
CREATE INDEX IF NOT EXISTS idx_tel_events_session
  ON telemetry_usage_events(session_id)
  WHERE session_id != '';
`,
}
