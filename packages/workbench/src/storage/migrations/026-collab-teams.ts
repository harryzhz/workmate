import type { SqlMigration } from './001-initial.js'

/**
 * Migration 026:
 * Adds persistent multi-agent collaboration teams (`collab_teams`) and
 * 1-to-1 group bindings (`collab_team_group_bindings` keyed by `chat_id`)
 * as the single source of truth for team charters, roles, and per-group overrides.
 *
 * Version 026 intentionally reserves 024/025 for concurrent parallel PRs
 * (`024_dream_session_watermarks`, `025_*`).
 */
export const COLLAB_TEAMS_MIGRATION: SqlMigration = {
  version: 26,
  name: '026_collab_teams',
  sql: `
CREATE TABLE IF NOT EXISTS collab_teams (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  config_json TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS collab_team_group_bindings (
  chat_id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  config_json TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  FOREIGN KEY (team_id) REFERENCES collab_teams(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_collab_team_bindings_team_id
  ON collab_team_group_bindings(team_id);
`,
}
