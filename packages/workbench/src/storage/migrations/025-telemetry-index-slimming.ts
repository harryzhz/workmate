import type { SqlMigration } from './001-initial.js'

/**
 * Migration 025:
 * - Adds `step_count` to `telemetry_usage_events` so 15–90d in-place `llm_step` compaction
 *   preserves exact `llmSteps` / `models[].steps` / `agents[].steps` counts with zero drift.
 * - Drops redundant `idx_tel_events_bot_ts` (prefix-covered by `idx_tel_events_bot_chat_ts`
 *   and `idx_tel_events_ts`) and replaces full-table `idx_tel_events_sender_ts` /
 *   `idx_tel_events_listener_ts` with lean partial indexes.
 *
 * Strictly uses single quotes (SQLite DQS=0 safe).
 */
export const TELEMETRY_INDEX_SLIMMING_MIGRATION: SqlMigration = {
  version: 25,
  name: '025_telemetry_index_slimming',
  sql: `
ALTER TABLE telemetry_usage_events ADD COLUMN step_count INTEGER NOT NULL DEFAULT 1;

DROP INDEX IF EXISTS idx_tel_events_bot_ts;

DROP INDEX IF EXISTS idx_tel_events_sender_ts;
CREATE INDEX IF NOT EXISTS idx_tel_events_sender_ts
  ON telemetry_usage_events(sender_id, timestamp_ms DESC)
  WHERE sender_id != '';

DROP INDEX IF EXISTS idx_tel_events_listener_ts;
CREATE INDEX IF NOT EXISTS idx_tel_events_listener_ts
  ON telemetry_usage_events(bot_id, trigger, timestamp_ms DESC)
  WHERE record_kind != 'llm_step';
`,
}
