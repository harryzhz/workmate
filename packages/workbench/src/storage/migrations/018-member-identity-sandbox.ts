import type { SqlMigration } from './001-initial.js'

/**
 * Migration 018:
 * Adds tables for per-member identity sandboxes (`member_identities`,
 * `member_tool_grants`, `identity_audit_events`) so shared team runtimes can
 * route external CLI invocations to the triggering member's isolated profile
 * keyed by canonical Feishu `union_id`.
 */
export const MEMBER_IDENTITY_SANDBOX_MIGRATION: SqlMigration = {
  version: 18,
  name: '018_member_identity_sandbox',
  sql: `
CREATE TABLE IF NOT EXISTS member_identities (
  union_id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL DEFAULT '',
  git_name TEXT,
  git_email TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_member_identities_status
  ON member_identities(status, updated_at_ms DESC);

CREATE TABLE IF NOT EXISTS member_tool_grants (
  union_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  auth_meta_json TEXT,
  verified_at_ms INTEGER,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (union_id, tool_name),
  FOREIGN KEY (union_id) REFERENCES member_identities(union_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_member_tool_grants_tool
  ON member_tool_grants(tool_name, status);

CREATE TABLE IF NOT EXISTS identity_audit_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  union_id TEXT,
  member_slug TEXT,
  tool_name TEXT NOT NULL,
  action TEXT NOT NULL,
  outcome TEXT NOT NULL,
  reason TEXT,
  session_id TEXT,
  bot_id TEXT,
  chat_id TEXT,
  created_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_identity_audit_events_time
  ON identity_audit_events(created_at_ms DESC);

CREATE INDEX IF NOT EXISTS idx_identity_audit_events_member_time
  ON identity_audit_events(union_id, created_at_ms DESC);

CREATE INDEX IF NOT EXISTS idx_identity_audit_events_tool_time
  ON identity_audit_events(tool_name, created_at_ms DESC);
`,
}
