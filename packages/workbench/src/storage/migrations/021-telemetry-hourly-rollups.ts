import type { SqlMigration } from './001-initial.js'

export const TELEMETRY_HOURLY_ROLLUPS_MIGRATION: SqlMigration = {
  version: 21,
  name: '021_telemetry_hourly_rollups',
  sql: `
CREATE TABLE IF NOT EXISTS telemetry_hourly_rollups (
  hour_key       TEXT NOT NULL,
  month_key      TEXT NOT NULL,
  day_key        TEXT NOT NULL,
  day_of_week    INTEGER NOT NULL,
  hour           INTEGER NOT NULL,
  bot_id         TEXT NOT NULL,
  activity_count INTEGER NOT NULL DEFAULT 0,
  total_tokens   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (hour_key, bot_id)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_tel_hourly_month
  ON telemetry_hourly_rollups(month_key);
CREATE INDEX IF NOT EXISTS idx_tel_hourly_day
  ON telemetry_hourly_rollups(day_key);
`,
}
