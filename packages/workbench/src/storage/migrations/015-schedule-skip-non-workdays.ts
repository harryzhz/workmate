import type { SqlMigration } from './001-initial.js'

export const SCHEDULE_SKIP_NON_WORKDAYS_MIGRATION: SqlMigration = {
  version: 15,
  name: '015_schedule_skip_non_workdays',
  sql: `
ALTER TABLE schedule_bindings ADD COLUMN skip_non_workdays INTEGER NOT NULL DEFAULT 0;
`,
}
