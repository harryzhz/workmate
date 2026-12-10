import type { SqlMigration } from './001-initial.js'

/**
 * Migration 023:
 * Persists staged peer-collaboration handoff and hop-guard state
 * (`pending_handoff_json`, `peer_collab_hop_index`, `peer_collab_final_round`)
 * on `pending_turns` so lossless hot-reload reattachment and swap-gap
 * completion recovery retain Turn-End handoffs and `final_round` guards.
 */
export const PENDING_TURN_COLLAB_STATE_MIGRATION: SqlMigration = {
  version: 23,
  name: '023_pending_turn_collab_state',
  sql: `
ALTER TABLE pending_turns ADD COLUMN pending_handoff_json TEXT;
ALTER TABLE pending_turns ADD COLUMN peer_collab_hop_index INTEGER;
ALTER TABLE pending_turns ADD COLUMN peer_collab_final_round INTEGER NOT NULL DEFAULT 0;
`,
}
