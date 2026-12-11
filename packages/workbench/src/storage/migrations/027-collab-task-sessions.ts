import type { SqlMigration } from './001-initial.js'

/**
 * Migration 027:
 * - Creates bounded `collab_task_sessions` table + indexes for task-level (thread/topic)
 *   aggregation of multi-agent collaboration sessions without merging underlying DSH sessions.
 * - Extends `peer_collab_events` with `from_session_id`, `to_session_id`, `thread_id`,
 *   and `trigger_message_id` plus anchor/trigger lookup indexes for zero-race session linking.
 * - Performs a one-time idempotent backfill from active `session_bindings` + `binding_aliases`
 *   and recent `managed_sessions` / `peer_collab_events` in collaboration chats.
 *
 * Strictly uses single quotes (SQLite DQS=0 safe).
 */
export const COLLAB_TASK_SESSIONS_MIGRATION: SqlMigration = {
  version: 27,
  name: '027_collab_task_sessions',
  sql: `
CREATE TABLE IF NOT EXISTS collab_task_sessions (
  chat_id            TEXT NOT NULL,
  task_anchor        TEXT NOT NULL,
  session_id         TEXT NOT NULL,
  bot_id             TEXT NOT NULL,
  role_kind          TEXT NOT NULL DEFAULT 'member',
  session_scope      TEXT NOT NULL DEFAULT 'thread',
  parent_session_id  TEXT,
  trigger_message_id TEXT,
  thread_id          TEXT,
  title              TEXT NOT NULL DEFAULT '',
  agent_preset       TEXT NOT NULL DEFAULT '',
  model              TEXT,
  origin_sender_name TEXT,
  first_turn_at_ms   INTEGER NOT NULL,
  last_activity_ms   INTEGER NOT NULL,
  archived_at_ms     INTEGER,
  PRIMARY KEY (chat_id, task_anchor, session_id)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_collab_task_sessions_chat_anchor
  ON collab_task_sessions(chat_id, task_anchor, last_activity_ms DESC);

CREATE INDEX IF NOT EXISTS idx_collab_task_sessions_activity
  ON collab_task_sessions(last_activity_ms DESC);

CREATE INDEX IF NOT EXISTS idx_collab_task_sessions_bot_activity
  ON collab_task_sessions(bot_id, last_activity_ms DESC);

CREATE INDEX IF NOT EXISTS idx_collab_task_sessions_session
  ON collab_task_sessions(session_id);

ALTER TABLE peer_collab_events ADD COLUMN from_session_id TEXT;
ALTER TABLE peer_collab_events ADD COLUMN to_session_id TEXT;
ALTER TABLE peer_collab_events ADD COLUMN thread_id TEXT;
ALTER TABLE peer_collab_events ADD COLUMN trigger_message_id TEXT;

CREATE INDEX IF NOT EXISTS idx_peer_collab_events_chat_anchor_time
  ON peer_collab_events(chat_id, thread_anchor, created_at_ms DESC);

CREATE INDEX IF NOT EXISTS idx_peer_collab_events_trigger_lookup
  ON peer_collab_events(chat_id, to_bot_id, trigger_message_id)
  WHERE trigger_message_id IS NOT NULL;

INSERT OR IGNORE INTO collab_task_sessions (
  chat_id, task_anchor, session_id, bot_id, role_kind, session_scope,
  parent_session_id, trigger_message_id, thread_id, title, agent_preset,
  model, origin_sender_name, first_turn_at_ms, last_activity_ms, archived_at_ms
)
WITH binding_scopes AS (
  SELECT
    sb.route_key,
    sb.chat_id,
    sb.session_id,
    sb.bot_id,
    sb.trigger,
    sb.agent_preset,
    sb.model,
    sb.created_at_ms,
    sb.last_activity_ms,
    ms.archived_at_ms,
    CASE
      WHEN sb.route_key LIKE sb.lark_app_id || ':' || sb.chat_id || ':%'
      THEN substr(sb.route_key, length(sb.lark_app_id) + length(sb.chat_id) + 3)
      ELSE ''
    END AS primary_scope,
    (
      SELECT MIN(substr(ba.alias_route_key, length(sb.lark_app_id) + length(sb.chat_id) + 3))
      FROM binding_aliases ba
      WHERE ba.primary_route_key = sb.route_key
        AND ba.alias_route_key LIKE sb.lark_app_id || ':' || sb.chat_id || ':omt_%'
    ) AS alias_thread_id
  FROM session_bindings sb
  LEFT JOIN managed_sessions ms ON ms.session_id = sb.session_id
  WHERE COALESCE(sb.chat_type, 'group') != 'p2p'
    AND sb.trigger != 'p2p'
    AND NOT (sb.trigger = 'listener' AND sb.has_replied = 0)
    AND (
      sb.trigger IN ('peer-collab', 'peer-ask')
      OR EXISTS (
        SELECT 1 FROM collab_team_group_bindings ctb
        WHERE ctb.chat_id = sb.chat_id AND ctb.enabled = 1
      )
      OR EXISTS (
        SELECT 1 FROM groups g
        WHERE g.chat_id = sb.chat_id
          AND json_valid(g.config_json)
          AND json_extract(g.config_json, '$.collab.enabled') = 1
      )
      OR EXISTS (
        SELECT 1 FROM peer_collab_events pce
        WHERE pce.chat_id = sb.chat_id
      )
    )
)
SELECT
  bs.chat_id,
  CASE
    WHEN bs.primary_scope LIKE 'omt_%' THEN bs.primary_scope
    WHEN bs.alias_thread_id IS NOT NULL AND bs.alias_thread_id != '' THEN bs.alias_thread_id
    WHEN bs.primary_scope LIKE 'msg:%' THEN substr(bs.primary_scope, 5)
    ELSE bs.primary_scope
  END AS task_anchor,
  bs.session_id,
  bs.bot_id,
  CASE
    WHEN bs.trigger = 'schedule' THEN 'schedule'
    WHEN bs.trigger = 'peer-ask' THEN 'peer_ask'
    ELSE 'member'
  END AS role_kind,
  CASE
    WHEN bs.primary_scope LIKE 'msg:%' THEN 'per_message'
    WHEN bs.primary_scope = 'chat' THEN 'chat'
    ELSE 'thread'
  END AS session_scope,
  NULL AS parent_session_id,
  CASE
    WHEN bs.primary_scope LIKE 'msg:%' THEN substr(bs.primary_scope, 5)
    WHEN bs.primary_scope LIKE 'om_%' THEN bs.primary_scope
    ELSE NULL
  END AS trigger_message_id,
  CASE
    WHEN bs.primary_scope LIKE 'omt_%' THEN bs.primary_scope
    WHEN bs.alias_thread_id IS NOT NULL AND bs.alias_thread_id != '' THEN bs.alias_thread_id
    ELSE NULL
  END AS thread_id,
  '' AS title,
  COALESCE(bs.agent_preset, '') AS agent_preset,
  bs.model,
  NULL AS origin_sender_name,
  bs.created_at_ms AS first_turn_at_ms,
  bs.last_activity_ms AS last_activity_ms,
  bs.archived_at_ms
FROM binding_scopes bs
WHERE (
  bs.primary_scope LIKE 'omt_%'
  OR (bs.alias_thread_id IS NOT NULL AND bs.alias_thread_id != '')
  OR (
    bs.primary_scope != ''
    AND bs.primary_scope != 'p2p'
    AND bs.primary_scope != 'chat'
    AND bs.primary_scope != 'msg:'
    AND bs.primary_scope NOT LIKE 'schedule:%'
  )
);

UPDATE peer_collab_events
SET
  thread_anchor = (
    SELECT MIN(substr(ba.alias_route_key, length(sb.lark_app_id) + length(sb.chat_id) + 3))
    FROM session_bindings sb
    JOIN binding_aliases ba ON ba.primary_route_key = sb.route_key
    WHERE sb.chat_id = peer_collab_events.chat_id
      AND sb.route_key = sb.lark_app_id || ':' || sb.chat_id || ':' || peer_collab_events.thread_anchor
      AND ba.alias_route_key LIKE sb.lark_app_id || ':' || sb.chat_id || ':omt_%'
  ),
  thread_id = (
    SELECT MIN(substr(ba.alias_route_key, length(sb.lark_app_id) + length(sb.chat_id) + 3))
    FROM session_bindings sb
    JOIN binding_aliases ba ON ba.primary_route_key = sb.route_key
    WHERE sb.chat_id = peer_collab_events.chat_id
      AND sb.route_key = sb.lark_app_id || ':' || sb.chat_id || ':' || peer_collab_events.thread_anchor
      AND ba.alias_route_key LIKE sb.lark_app_id || ':' || sb.chat_id || ':omt_%'
  )
WHERE thread_anchor IS NOT NULL
  AND thread_anchor NOT LIKE 'omt_%'
  AND EXISTS (
    SELECT 1
    FROM session_bindings sb
    JOIN binding_aliases ba ON ba.primary_route_key = sb.route_key
    WHERE sb.chat_id = peer_collab_events.chat_id
      AND sb.route_key = sb.lark_app_id || ':' || sb.chat_id || ':' || peer_collab_events.thread_anchor
      AND ba.alias_route_key LIKE sb.lark_app_id || ':' || sb.chat_id || ':omt_%'
  );

UPDATE peer_collab_events
SET thread_id = thread_anchor
WHERE thread_id IS NULL
  AND thread_anchor LIKE 'omt_%';

INSERT OR IGNORE INTO collab_task_sessions (
  chat_id, task_anchor, session_id, bot_id, role_kind, session_scope,
  parent_session_id, trigger_message_id, thread_id, title, agent_preset,
  model, origin_sender_name, first_turn_at_ms, last_activity_ms, archived_at_ms
)
WITH managed_scopes AS (
  SELECT
    ms.chat_id,
    ms.session_id,
    ms.bot_id,
    COALESCE(ms.trigger, 'mention') AS trigger,
    ms.created_at_ms,
    ms.last_activity_ms,
    ms.archived_at_ms,
    CASE
      WHEN ms.route_key IS NOT NULL
       AND ms.route_key LIKE b.lark_app_id || ':' || ms.chat_id || ':%'
      THEN substr(ms.route_key, length(b.lark_app_id) + length(ms.chat_id) + 3)
      ELSE ''
    END AS raw_scope,
    COALESCE(
      CASE WHEN json_valid(b.config_json) THEN CAST(json_extract(b.config_json, '$.agentPreset') AS TEXT) END,
      ''
    ) AS bot_agent_preset
  FROM managed_sessions ms
  JOIN bots b ON b.id = ms.bot_id
  WHERE ms.chat_id != ''
    AND COALESCE(ms.trigger, '') NOT IN ('p2p', 'dreaming', 'triage')
    AND NOT EXISTS (
      SELECT 1 FROM collab_task_sessions cts WHERE cts.session_id = ms.session_id
    )
    AND NOT EXISTS (
      SELECT 1 FROM session_bindings sb_skip
       WHERE sb_skip.session_id = ms.session_id
         AND (
           COALESCE(sb_skip.chat_type, 'group') = 'p2p'
           OR (sb_skip.trigger = 'listener' AND sb_skip.has_replied = 0)
         )
    )
    AND NOT (
      COALESCE(ms.trigger, '') = 'listener'
      AND NOT EXISTS (
        SELECT 1 FROM telemetry_usage_events tue
         WHERE tue.session_id = ms.session_id
           AND tue.record_kind = 'turn'
           AND tue.outcome = 'replied'
      )
    )
    AND (
      COALESCE(ms.trigger, '') IN ('peer-collab', 'peer-ask')
      OR EXISTS (
        SELECT 1 FROM collab_team_group_bindings ctb
        WHERE ctb.chat_id = ms.chat_id AND ctb.enabled = 1
      )
      OR EXISTS (
        SELECT 1 FROM groups g
        WHERE g.chat_id = ms.chat_id
          AND json_valid(g.config_json)
          AND json_extract(g.config_json, '$.collab.enabled') = 1
      )
      OR EXISTS (
        SELECT 1 FROM peer_collab_events pce
        WHERE pce.chat_id = ms.chat_id
      )
    )
),
resolved_managed AS (
  SELECT
    ms.*,
    (
      SELECT MIN(substr(ba.alias_route_key, length(sb.lark_app_id) + length(sb.chat_id) + 3))
      FROM session_bindings sb
      JOIN binding_aliases ba ON ba.primary_route_key = sb.route_key
      WHERE sb.chat_id = ms.chat_id
        AND sb.route_key = sb.lark_app_id || ':' || sb.chat_id || ':' || ms.raw_scope
        AND ba.alias_route_key LIKE sb.lark_app_id || ':' || sb.chat_id || ':omt_%'
    ) AS alias_thread_id
  FROM managed_scopes ms
)
SELECT
  rm.chat_id,
  CASE
    WHEN rm.raw_scope LIKE 'omt_%' THEN rm.raw_scope
    WHEN rm.alias_thread_id IS NOT NULL AND rm.alias_thread_id != '' THEN rm.alias_thread_id
    WHEN rm.raw_scope LIKE 'msg:%' THEN substr(rm.raw_scope, 5)
    ELSE rm.raw_scope
  END AS task_anchor,
  rm.session_id,
  rm.bot_id,
  CASE
    WHEN rm.trigger = 'schedule' THEN 'schedule'
    WHEN rm.trigger = 'peer-ask' THEN 'peer_ask'
    ELSE 'member'
  END AS role_kind,
  CASE
    WHEN rm.raw_scope LIKE 'msg:%' THEN 'per_message'
    ELSE 'thread'
  END AS session_scope,
  NULL AS parent_session_id,
  CASE
    WHEN rm.raw_scope LIKE 'msg:%' THEN substr(rm.raw_scope, 5)
    WHEN rm.raw_scope LIKE 'om_%' THEN rm.raw_scope
    ELSE NULL
  END AS trigger_message_id,
  CASE
    WHEN rm.raw_scope LIKE 'omt_%' THEN rm.raw_scope
    WHEN rm.alias_thread_id IS NOT NULL AND rm.alias_thread_id != '' THEN rm.alias_thread_id
    ELSE NULL
  END AS thread_id,
  '' AS title,
  COALESCE(rm.bot_agent_preset, '') AS agent_preset,
  NULL AS model,
  NULL AS origin_sender_name,
  rm.created_at_ms AS first_turn_at_ms,
  rm.last_activity_ms AS last_activity_ms,
  rm.archived_at_ms
FROM resolved_managed rm
WHERE rm.raw_scope != ''
  AND rm.raw_scope != 'p2p'
  AND rm.raw_scope != 'chat'
  AND rm.raw_scope != 'msg:'
  AND rm.raw_scope NOT LIKE 'schedule:%'
ORDER BY rm.last_activity_ms DESC
LIMIT 5000;
`,
}
