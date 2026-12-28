import type { SqlMigration } from './001-initial.js'

// has_replied was pre-set on every non-listener binding, including silent handoffs.
// CLI sends can target another chat or thread and have no inbound trace.
export const THREAD_PARTICIPATION_MIGRATION: SqlMigration = {
  version: 44,
  name: '044_thread_participation',
  sql: `
    ALTER TABLE session_bindings ADD COLUMN thread_reply_confirmed INTEGER NOT NULL DEFAULT 0;
    UPDATE session_bindings AS b SET thread_reply_confirmed = 1
    WHERE coalesce(b.chat_type, 'group') = 'group' AND b.trigger <> 'p2p'
      AND (b.trigger IN ('schedule', 'reminder')
        OR (b.trigger = 'listener' AND b.has_replied = 1)
        OR EXISTS (
          SELECT 1 FROM audit_events e
          WHERE e.bot_id = b.bot_id AND e.chat_id = b.chat_id AND e.session_id = b.session_id
            AND e.kind = 'reply' AND e.trace_id <> '' AND e.timestamp_ms >= b.created_at_ms
            AND (e.route_key = b.route_key OR EXISTS (
              SELECT 1 FROM binding_aliases a
              WHERE a.alias_route_key = e.route_key AND a.primary_route_key = b.route_key
            ))
        ));
  `,
}
