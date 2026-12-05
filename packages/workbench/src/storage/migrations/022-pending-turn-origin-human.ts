import type { SqlMigration } from './001-initial.js'

/**
 * Migration 022:
 * Persists `origin_human_json` on `pending_turns` so peer-collaboration turns
 * (`peer-collab`) retain their originating human actor across lossless hot-reload
 * reattachment and restart replay recovery instead of degrading into fail-closed
 * `non_human_turn_denied` tool denials.
 */
export const PENDING_TURN_ORIGIN_HUMAN_MIGRATION: SqlMigration = {
  version: 22,
  name: '022_pending_turn_origin_human',
  sql: `
ALTER TABLE pending_turns ADD COLUMN origin_human_json TEXT;
`,
}
