import type { BridgeDatabase } from '../database.js'
import type { SqlMigration } from './001-initial.js'

const addBodyHash = 'ALTER TABLE outbound_card_contents ADD COLUMN sanitized_hash TEXT'

// Existing rows have lost their original field boundaries and need legacy redaction.
export const OUTBOUND_CARD_SANITIZATION_MIGRATION: SqlMigration = {
  version: 43,
  name: '043_outbound_card_sanitization',
  sql: `ALTER TABLE outbound_card_contents ADD COLUMN sanitized_v INTEGER NOT NULL DEFAULT 0;
        ${addBodyHash}`,
}

// Early v43 builds only stored the version. Never bless existing bodies on upgrade.
export function ensureOutboundCardHash(db: BridgeDatabase): void {
  const hasHash = db.prepare("SELECT 1 FROM pragma_table_info('outbound_card_contents') WHERE name = 'sanitized_hash'")
  if (hasHash.get()) return
  db.transaction(() => {
    if (!hasHash.get()) db.exec(addBodyHash)
  })
}
