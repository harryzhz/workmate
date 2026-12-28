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
        -- Keep the audit scan outside the binding loop, even for a single busy bot.
        OR b.rowid IN (
          SELECT hit.rowid FROM audit_events e
          CROSS JOIN session_bindings hit INDEXED BY idx_bindings_session
          WHERE e.kind = 'reply' AND e.session_id <> ''
            AND trim(e.trace_id, char(9, 10, 11, 12, 13, 32)) <> ''
            AND hit.session_id = e.session_id AND hit.bot_id = e.bot_id AND hit.chat_id = e.chat_id
            AND e.timestamp_ms >= hit.created_at_ms
            AND instr(e.route_key, hit.lark_app_id || ':' || hit.chat_id || ':') = 1
            -- Resolve direct routes before aliases, as RuntimeRepo.resolvePrimaryRouteKey does.
            AND hit.route_key = coalesce(
              (SELECT d.route_key FROM session_bindings d WHERE d.route_key = e.route_key),
              (SELECT a.primary_route_key FROM binding_aliases a WHERE a.alias_route_key = e.route_key)
            )
        ));
  `,
}
