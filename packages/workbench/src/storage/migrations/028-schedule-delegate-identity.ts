import type { SqlMigration } from './001-initial.js'

/**
 * Migration 028:
 * Adds an explicit opt-in whitelist flag (`delegate_creator_identity`, default 0)
 * on `schedule_bindings` so only Owner-approved schedules can delegate their
 * explicit execution identity (`run_as_union_id || created_by_union_id`) to
 * co-hosted LocalBus peers during handoff or `peer ask`.
 */
export const SCHEDULE_DELEGATE_IDENTITY_MIGRATION: SqlMigration = {
  version: 28,
  name: '028_schedule_delegate_identity',
  sql: `
ALTER TABLE schedule_bindings ADD COLUMN delegate_creator_identity INTEGER NOT NULL DEFAULT 0;
`,
}
