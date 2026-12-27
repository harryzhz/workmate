import type { SqlMigration } from './001-initial.js'

// Existing rows have lost their original field boundaries and need legacy redaction.
export const OUTBOUND_CARD_SANITIZATION_MIGRATION: SqlMigration = {
  version: 43,
  name: '043_outbound_card_sanitization',
  sql: 'ALTER TABLE outbound_card_contents ADD COLUMN sanitized_v INTEGER NOT NULL DEFAULT 0',
}
