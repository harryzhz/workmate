import type { SqlMigration } from './001-initial.js'

/**
 * Migration 020:
 * Persists creator and explicit execution identity (`created_by_union_id`,
 * `created_by_name`, `run_as_union_id`) on `schedule_bindings` so scheduled
 * automation turns execute under their creator's member identity sandbox
 * (or an explicit admin-assigned identity) instead of failing closed.
 */
export const SCHEDULE_IDENTITY_MIGRATION: SqlMigration = {
  version: 20,
  name: '020_schedule_identity',
  sql: `
ALTER TABLE schedule_bindings ADD COLUMN created_by_union_id TEXT;
ALTER TABLE schedule_bindings ADD COLUMN created_by_name TEXT;
ALTER TABLE schedule_bindings ADD COLUMN run_as_union_id TEXT;
`,
}
