import {
  ENTITY_TABLE_NAMES as INITIAL_ENTITY_TABLE_NAMES,
  INITIAL_MIGRATION,
  type SqlMigration,
} from './001-initial.js'
import { TRIAGE_SESSIONS_MIGRATION } from './002-triage-sessions.js'
import { MEMORY_MIGRATION } from './003-memory.js'
import { RESILIENCE_MIGRATION } from './004-resilience.js'
import { TURN_RECOVERY_HARDENING_MIGRATION } from './005-turn-recovery-hardening.js'
import { TRIAGE_CONTEXT_UPDATED_IDX_MIGRATION } from './006-triage-context-updated-idx.js'
import { OBSERVABILITY_MIGRATION } from './007-observability.js'
import { EXTERNAL_SESSION_LINKS_MIGRATION } from './008-external-session-links.js'
import { TELEMETRY_SENDER_MIGRATION } from './009-telemetry-sender.js'
import { TELEMETRY_LATENCY_SPLIT_MIGRATION } from './010-telemetry-latency-split.js'
import { HOT_RELOAD_REATTACH_MIGRATION } from './011-hot-reload-reattach.js'
import { COT_ORPHAN_TRACKING_MIGRATION } from './012-cot-orphan-tracking.js'
import { SESSION_TIER_ROUTING_MIGRATION } from './013-session-tier-routing.js'
import { TELEMETRY_LISTENER_RULES_MIGRATION } from './014-telemetry-listener-rules.js'
import { SCHEDULE_SKIP_NON_WORKDAYS_MIGRATION } from './015-schedule-skip-non-workdays.js'
import { MEMORY_SCALABILITY_MIGRATION } from './016-memory-scalability.js'
import { PEER_COLLAB_MIGRATION } from './017-peer-collab.js'
import { MEMBER_IDENTITY_SANDBOX_MIGRATION } from './018-member-identity-sandbox.js'
import { MEMBER_GIT_RULES_MIGRATION } from './019-member-git-rules.js'
import { SCHEDULE_IDENTITY_MIGRATION } from './020-schedule-identity.js'
import { TELEMETRY_HOURLY_ROLLUPS_MIGRATION } from './021-telemetry-hourly-rollups.js'
import { PENDING_TURN_ORIGIN_HUMAN_MIGRATION } from './022-pending-turn-origin-human.js'
import { PENDING_TURN_COLLAB_STATE_MIGRATION } from './023-pending-turn-collab-state.js'
import { DREAM_SESSION_WATERMARKS_MIGRATION } from './024-dream-session-watermarks.js'
import { COLLAB_TEAMS_MIGRATION } from './026-collab-teams.js'

export type { SqlMigration }
export {
  INITIAL_MIGRATION,
  TRIAGE_SESSIONS_MIGRATION,
  MEMORY_MIGRATION,
  RESILIENCE_MIGRATION,
  TURN_RECOVERY_HARDENING_MIGRATION,
  TRIAGE_CONTEXT_UPDATED_IDX_MIGRATION,
  OBSERVABILITY_MIGRATION,
  EXTERNAL_SESSION_LINKS_MIGRATION,
  TELEMETRY_SENDER_MIGRATION,
  TELEMETRY_LATENCY_SPLIT_MIGRATION,
  HOT_RELOAD_REATTACH_MIGRATION,
  COT_ORPHAN_TRACKING_MIGRATION,
  SESSION_TIER_ROUTING_MIGRATION,
  TELEMETRY_LISTENER_RULES_MIGRATION,
  SCHEDULE_SKIP_NON_WORKDAYS_MIGRATION,
  MEMORY_SCALABILITY_MIGRATION,
  PEER_COLLAB_MIGRATION,
  MEMBER_IDENTITY_SANDBOX_MIGRATION,
  MEMBER_GIT_RULES_MIGRATION,
  SCHEDULE_IDENTITY_MIGRATION,
  TELEMETRY_HOURLY_ROLLUPS_MIGRATION,
  PENDING_TURN_ORIGIN_HUMAN_MIGRATION,
  PENDING_TURN_COLLAB_STATE_MIGRATION,
  DREAM_SESSION_WATERMARKS_MIGRATION,
  COLLAB_TEAMS_MIGRATION,
}

export const ALL_MIGRATIONS: readonly SqlMigration[] = [
  INITIAL_MIGRATION,
  TRIAGE_SESSIONS_MIGRATION,
  MEMORY_MIGRATION,
  RESILIENCE_MIGRATION,
  TURN_RECOVERY_HARDENING_MIGRATION,
  TRIAGE_CONTEXT_UPDATED_IDX_MIGRATION,
  OBSERVABILITY_MIGRATION,
  EXTERNAL_SESSION_LINKS_MIGRATION,
  TELEMETRY_SENDER_MIGRATION,
  TELEMETRY_LATENCY_SPLIT_MIGRATION,
  HOT_RELOAD_REATTACH_MIGRATION,
  COT_ORPHAN_TRACKING_MIGRATION,
  SESSION_TIER_ROUTING_MIGRATION,
  TELEMETRY_LISTENER_RULES_MIGRATION,
  SCHEDULE_SKIP_NON_WORKDAYS_MIGRATION,
  MEMORY_SCALABILITY_MIGRATION,
  PEER_COLLAB_MIGRATION,
  MEMBER_IDENTITY_SANDBOX_MIGRATION,
  MEMBER_GIT_RULES_MIGRATION,
  SCHEDULE_IDENTITY_MIGRATION,
  TELEMETRY_HOURLY_ROLLUPS_MIGRATION,
  PENDING_TURN_ORIGIN_HUMAN_MIGRATION,
  PENDING_TURN_COLLAB_STATE_MIGRATION,
  DREAM_SESSION_WATERMARKS_MIGRATION,
  COLLAB_TEAMS_MIGRATION,
]

export const ENTITY_TABLE_NAMES = [
  ...INITIAL_ENTITY_TABLE_NAMES,
  'triage_sessions',
  'memory_entries',
  'triage_context_scopes',
  'telemetry_usage_events',
  'telemetry_daily_rollups',
  'telemetry_hourly_rollups',
  'telemetry_session_watermarks',
  'external_session_links',
  'telemetry_sender_profiles',
  'peer_collab_events',
  'member_identities',
  'member_tool_grants',
  'identity_audit_events',
  'dream_session_watermarks',
  'collab_teams',
  'collab_team_group_bindings',
] as const

export type EntityTableName = (typeof ENTITY_TABLE_NAMES)[number]
