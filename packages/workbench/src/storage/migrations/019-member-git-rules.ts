import type { SqlMigration } from './001-initial.js'

/**
 * Migration 019:
 * Adds `git_rules_json` to `member_identities` so each member can maintain
 * per-directory (`gitdir`) or per-remote (`hasconfig:remote.*.url`) Git author
 * and credential overrides inside their isolated sandbox `gitconfig` without
 * cross-member leakage on shared workspaces.
 */
export const MEMBER_GIT_RULES_MIGRATION: SqlMigration = {
  version: 19,
  name: '019_member_git_rules',
  sql: `
ALTER TABLE member_identities ADD COLUMN git_rules_json TEXT;
`,
}
