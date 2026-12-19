import type { CollabTeamConfig, CollabTeamGroupBinding, LarkBotConfig, PeerCollabEventRecord } from '@workmate/channel-lark'
import type { ObservabilityWindow } from '../observability-types.js'
import type { ActivePeerAskSummary } from '../peer/types.js'
import {
  formatChatDisplayName,
  isInternalChatId,
  isReadableChatName,
  resolveCrossBotGroupName,
  type ChatTargetResolver,
} from './chat-target-resolver.js'
import {
  buildCollabTaskKey,
  parseCollabTaskKey,
  type CollabTaskRepo,
  type CollabTaskRoleKind,
  type CollabTaskSessionRecord,
  type CollabTaskSessionScope,
} from './collab-task-repo.js'
import type { CollabTeamRepo } from './collab-team-repo.js'
import type { ConfigRepo } from './config-repo.js'
import type { BridgeDatabase } from './database.js'
import type { PeerCollabRepo } from './peer-collab-repo.js'

const DEFAULT_LIST_LIMIT = 30
const MAX_LIST_LIMIT = 100
const SESSION_QUERY_CHUNK_SIZE = 400
const PAIR_QUERY_CHUNK_SIZE = 40
const CHAT_SCOPE_PRE_WINDOW_MS = 5_000
const CHAT_SCOPE_POST_WINDOW_MS = 60_000

export type CollabTaskStatus = 'running' | 'active' | 'archived'

export interface CollabTaskParticipantSummary {
  readonly botId: string
  readonly botName: string
  readonly avatarUrl?: string
  readonly roleName?: string
  readonly roleKind: CollabTaskRoleKind
  readonly sessionScope: CollabTaskSessionScope
  readonly sessionId: string
  readonly parentSessionId?: string
  readonly triggerMessageId?: string
  readonly title?: string
  readonly agentPreset: string
  readonly model?: string
  readonly originSenderName?: string
  readonly firstTurnAtMs: number
  readonly lastActivityMs: number
  readonly archivedAtMs?: number
  readonly live: boolean
  readonly totalTokens: number
  readonly toolCalls: number
  readonly execDurationMs: number
  readonly sessionUrl?: string
}

export interface CollabTaskSummary {
  readonly taskKey: string
  readonly chatId: string
  readonly taskAnchor: string
  readonly threadId?: string
  readonly chatName: string
  readonly teamId?: string
  readonly teamName?: string
  readonly title: string
  readonly status: CollabTaskStatus
  readonly runningBotNames: readonly string[]
  readonly firstTurnAtMs: number
  readonly lastActivityMs: number
  readonly execDurationMs: number
  readonly wallSpanMs: number
  readonly handoffCount: number
  readonly askCount: number
  readonly totalTokens: number
  readonly toolCalls: number
  readonly hasError: boolean
  readonly participants: readonly CollabTaskParticipantSummary[]
}

export interface CollabTaskEventItem extends PeerCollabEventRecord {
  readonly fromBotName?: string
  readonly toBotName?: string
  readonly fromAvatarUrl?: string
  readonly toAvatarUrl?: string
}

export interface CollabTaskDetail extends CollabTaskSummary {
  readonly collabEvents: readonly CollabTaskEventItem[]
  readonly activeAsks: readonly ActivePeerAskSummary[]
}

export interface ListCollabTasksOptions {
  readonly botId?: string
  readonly teamId?: string
  readonly chatId?: string
  readonly status?: 'active' | 'all'
  readonly window?: ObservabilityWindow
  readonly q?: string
  readonly limit?: number
  readonly nowMs?: number
}

export interface ListCollabTasksResult {
  readonly tasks: readonly CollabTaskSummary[]
  readonly total: number
}

export interface CollabTaskRuntimeSnapshot {
  readonly runningSessionIds: ReadonlySet<string>
  readonly activeAsks: readonly ActivePeerAskSummary[]
  readonly botAvatarById?: ReadonlyMap<string, string>
  readonly sessionUrl?: (sessionId: string) => string
}

export interface CollabTaskQueryDeps {
  readonly db: BridgeDatabase
  readonly configRepo: ConfigRepo
  readonly collabTeamRepo: CollabTeamRepo
  readonly collabTaskRepo: CollabTaskRepo
  readonly peerCollabRepo: PeerCollabRepo
  readonly targetResolver: ChatTargetResolver
}

interface TaskGroupRow {
  readonly chat_id: string
  readonly task_anchor: string
  readonly first_turn_at_ms: number
  readonly last_activity_ms: number
  readonly bot_count: number
  readonly has_unarchived: number
  readonly has_collab_event: number
}

interface SessionTelemetryMetrics {
  readonly totalTokens: number
  readonly toolCalls: number
  readonly turnExecMs: number
  readonly hasError: boolean
}

interface TaskEventSummary {
  readonly handoffCount: number
  readonly askCount: number
  readonly askDurationMs: number
  readonly askDurationBySession: Map<string, number>
  readonly hasError: boolean
  readonly latestSummary?: string
  readonly maxEventAtMs: number
}

interface DisplayLookupContext {
  readonly botsById: ReadonlyMap<string, LarkBotConfig>
  readonly peerNameByOpenId: ReadonlyMap<string, string>
  readonly teamByChatId: ReadonlyMap<
    string,
    { readonly team: CollabTeamConfig; readonly binding: CollabTeamGroupBinding }
  >
  readonly runtime: CollabTaskRuntimeSnapshot
}

const EMPTY_METRICS: SessionTelemetryMetrics = {
  totalTokens: 0,
  toolCalls: 0,
  turnExecMs: 0,
  hasError: false,
}

export function windowToDurationMs(window: ObservabilityWindow): number {
  if (window === '24h') return 24 * 60 * 60_000
  if (window === '7d') return 7 * 24 * 60 * 60_000
  if (window === '30d') return 30 * 24 * 60 * 60_000
  return 90 * 24 * 60 * 60_000
}

function buildDisplayContext(
  deps: CollabTaskQueryDeps,
  runtime: CollabTaskRuntimeSnapshot,
): DisplayLookupContext {
  const botsById = new Map(deps.configRepo.listBots().map((b) => [b.id, b]))
  const peerNameByOpenId = new Map<string, string>()
  for (const grp of deps.configRepo.listGroups()) {
    for (const peer of grp.collab?.peers ?? []) {
      const oid = peer.openId.trim()
      const name = peer.name.trim()
      if (oid && name && !peerNameByOpenId.has(oid)) {
        peerNameByOpenId.set(oid, name)
      }
    }
  }
  const teamsById = new Map(deps.collabTeamRepo.listTeams().map((t) => [t.id, t]))
  const teamByChatId = new Map<
    string,
    { readonly team: CollabTeamConfig; readonly binding: CollabTeamGroupBinding }
  >()
  for (const binding of deps.collabTeamRepo.listBindings()) {
    const team = teamsById.get(binding.teamId)
    if (team) {
      teamByChatId.set(binding.chatId, { team, binding })
    }
  }
  return { botsById, peerNameByOpenId, teamByChatId, runtime }
}

function resolveChatDisplayName(
  deps: CollabTaskQueryDeps,
  chatId: string,
  sampleBotId: string,
): string {
  if (!chatId || isInternalChatId(chatId)) return '未命名群聊'
  const direct = sampleBotId ? deps.configRepo.resolveChatName(sampleBotId, chatId) : undefined
  if (isReadableChatName(direct, chatId)) return direct!.trim()
  const crossBot = resolveCrossBotGroupName(deps.configRepo, chatId)
  if (isReadableChatName(crossBot, chatId)) return crossBot!.trim()
  if (sampleBotId) {
    const resolved = deps.targetResolver.resolveChatTarget(sampleBotId, chatId)
    return formatChatDisplayName(resolved)
  }
  return '未命名群聊'
}

function resolveBotAvatar(ctx: DisplayLookupContext, botId: string): string | undefined {
  const live = ctx.runtime.botAvatarById?.get(botId)?.trim()
  if (live) return live
  const saved = ctx.botsById.get(botId)?.avatarUrl?.trim()
  return saved || undefined
}

function resolveParticipantRoleName(
  ctx: DisplayLookupContext,
  chatId: string,
  botId: string,
): string | undefined {
  const teamEntry = ctx.teamByChatId.get(chatId)
  if (teamEntry) {
    const member = teamEntry.team.members.find((m) => m.botId === botId)
    if (member) {
      const overrideRole = teamEntry.binding.memberOverrides[member.memberId]?.roleName?.trim()
      if (overrideRole) return overrideRole
      if (member.roleName.trim()) return member.roleName.trim()
    }
  }
  const bot = ctx.botsById.get(botId)
  if (bot?.role?.enabled && bot.role.name.trim()) {
    return bot.role.name.trim()
  }
  return undefined
}

function resolveEventBotName(
  ctx: DisplayLookupContext,
  botId?: string,
  openId?: string,
): string | undefined {
  if (botId) {
    const bot = ctx.botsById.get(botId)
    if (bot?.name) return bot.name
  }
  if (openId) {
    const known = ctx.peerNameByOpenId.get(openId)
    if (known) return known
  }
  return undefined
}

function querySessionTelemetryBatch(
  db: BridgeDatabase,
  sessions: readonly CollabTaskSessionRecord[],
): Map<string, SessionTelemetryMetrics> {
  const result = new Map<string, SessionTelemetryMetrics>()
  const normalIds = new Set<string>()
  const chatScopedRows: CollabTaskSessionRecord[] = []

  for (const s of sessions) {
    if (s.sessionScope === 'chat') {
      chatScopedRows.push(s)
    } else if (s.sessionId) {
      normalIds.add(s.sessionId)
    }
  }

  const idList = [...normalIds]
  for (let i = 0; i < idList.length; i += SESSION_QUERY_CHUNK_SIZE) {
    const chunk = idList.slice(i, i + SESSION_QUERY_CHUNK_SIZE)
    const placeholders = chunk.map(() => '?').join(', ')
    const rows = db
      .prepare(
        `SELECT
           session_id,
           COALESCE(SUM(CASE
             WHEN record_kind = 'llm_step' THEN
               CASE WHEN COALESCE(total_tokens, 0) != 0
                    THEN total_tokens
                    ELSE COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) + COALESCE(cache_read_tokens, 0) + COALESCE(cache_write_tokens, 0)
               END
             ELSE 0
           END), 0) AS total_tokens,
           COALESCE(SUM(CASE
             WHEN record_kind = 'llm_step' THEN COALESCE(tool_calls, 0)
             ELSE 0
           END), 0) AS tool_calls,
           COALESCE(SUM(CASE
             WHEN record_kind IN ('turn', 'proactive')
              AND COALESCE(exec_ms, latency_ms) IS NOT NULL
              AND COALESCE(exec_ms, latency_ms) > 0
             THEN COALESCE(exec_ms, latency_ms)
             ELSE 0
           END), 0) AS turn_exec_ms,
           MAX(CASE
             WHEN record_kind IN ('turn', 'proactive') AND outcome = 'error' THEN 1
             ELSE 0
           END) AS has_error
         FROM telemetry_usage_events
         WHERE session_id IN (${placeholders})
           AND session_id != ''
         GROUP BY session_id`,
      )
      .all(...chunk) as Array<{
      session_id: string
      total_tokens: number
      tool_calls: number
      turn_exec_ms: number
      has_error: number
    }>
    for (const row of rows) {
      result.set(row.session_id, {
        totalTokens: Number(row.total_tokens) || 0,
        toolCalls: Number(row.tool_calls) || 0,
        turnExecMs: Number(row.turn_exec_ms) || 0,
        hasError: Number(row.has_error) === 1,
      })
    }
  }

  // Scope chat-wide sessions to each task's activity window so tokens never bleed across topics.
  if (chatScopedRows.length > 0) {
    const scopedStmt = db.prepare(
      `SELECT
         COALESCE(SUM(CASE
           WHEN record_kind = 'llm_step' THEN
             CASE WHEN COALESCE(total_tokens, 0) != 0
                  THEN total_tokens
                  ELSE COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) + COALESCE(cache_read_tokens, 0) + COALESCE(cache_write_tokens, 0)
             END
           ELSE 0
         END), 0) AS total_tokens,
         COALESCE(SUM(CASE
           WHEN record_kind = 'llm_step' THEN COALESCE(tool_calls, 0)
           ELSE 0
         END), 0) AS tool_calls,
         COALESCE(SUM(CASE
           WHEN record_kind IN ('turn', 'proactive')
            AND COALESCE(exec_ms, latency_ms) IS NOT NULL
            AND COALESCE(exec_ms, latency_ms) > 0
           THEN COALESCE(exec_ms, latency_ms)
           ELSE 0
         END), 0) AS turn_exec_ms,
         MAX(CASE
           WHEN record_kind IN ('turn', 'proactive') AND outcome = 'error' THEN 1
           ELSE 0
         END) AS has_error
       FROM telemetry_usage_events
       WHERE session_id = ?
         AND session_id != ''
         AND timestamp_ms >= ?
         AND timestamp_ms <= ?`,
    )
    for (const row of chatScopedRows) {
      const fromMs = Math.max(0, row.firstTurnAtMs - CHAT_SCOPE_PRE_WINDOW_MS)
      const toMs = row.lastActivityMs + CHAT_SCOPE_POST_WINDOW_MS
      const agg = scopedStmt.get(row.sessionId, fromMs, toMs) as
        | {
            total_tokens?: number
            tool_calls?: number
            turn_exec_ms?: number
            has_error?: number
          }
        | undefined
      const key = `${row.chatId}:${row.taskAnchor}:${row.sessionId}`
      result.set(key, {
        totalTokens: Number(agg?.total_tokens) || 0,
        toolCalls: Number(agg?.tool_calls) || 0,
        turnExecMs: Number(agg?.turn_exec_ms) || 0,
        hasError: Number(agg?.has_error) === 1,
      })
    }
  }

  return result
}

function querySessionsForPairs(
  db: BridgeDatabase,
  pairs: readonly { readonly chatId: string; readonly taskAnchor: string }[],
): Map<string, CollabTaskSessionRecord[]> {
  const byTaskKey = new Map<string, CollabTaskSessionRecord[]>()
  for (let i = 0; i < pairs.length; i += PAIR_QUERY_CHUNK_SIZE) {
    const chunk = pairs.slice(i, i + PAIR_QUERY_CHUNK_SIZE)
    const condSql = chunk.map(() => '(chat_id = ? AND task_anchor = ?)').join(' OR ')
    const params: string[] = []
    for (const p of chunk) {
      params.push(p.chatId, p.taskAnchor)
    }
    const rows = db
      .prepare(
        `SELECT chat_id, task_anchor, session_id, bot_id, role_kind, session_scope,
                parent_session_id, trigger_message_id, thread_id, title, agent_preset,
                model, origin_sender_name, first_turn_at_ms, last_activity_ms, archived_at_ms
           FROM collab_task_sessions
          WHERE ${condSql}
          ORDER BY first_turn_at_ms ASC,
                   CASE WHEN role_kind = 'peer_ask' THEN 1 ELSE 0 END ASC,
                   session_id ASC`,
      )
      .all(...params) as Array<{
      chat_id: string
      task_anchor: string
      session_id: string
      bot_id: string
      role_kind: string
      session_scope: string
      parent_session_id: string | null
      trigger_message_id: string | null
      thread_id: string | null
      title: string
      agent_preset: string
      model: string | null
      origin_sender_name: string | null
      first_turn_at_ms: number
      last_activity_ms: number
      archived_at_ms: number | null
    }>

    for (const row of rows) {
      const taskKey = buildCollabTaskKey(row.chat_id, row.task_anchor)
      const list = byTaskKey.get(taskKey) ?? []
      list.push({
        chatId: row.chat_id,
        taskAnchor: row.task_anchor,
        sessionId: row.session_id,
        botId: row.bot_id,
        roleKind:
          row.role_kind === 'peer_ask' || row.role_kind === 'schedule' ? row.role_kind : 'member',
        sessionScope:
          row.session_scope === 'per_message' || row.session_scope === 'chat'
            ? row.session_scope
            : 'thread',
        ...(row.parent_session_id ? { parentSessionId: row.parent_session_id } : {}),
        ...(row.trigger_message_id ? { triggerMessageId: row.trigger_message_id } : {}),
        ...(row.thread_id ? { threadId: row.thread_id } : {}),
        title: row.title ?? '',
        agentPreset: row.agent_preset ?? '',
        ...(row.model ? { model: row.model } : {}),
        ...(row.origin_sender_name ? { originSenderName: row.origin_sender_name } : {}),
        firstTurnAtMs: Number(row.first_turn_at_ms),
        lastActivityMs: Number(row.last_activity_ms),
        ...(row.archived_at_ms !== null && row.archived_at_ms !== undefined
          ? { archivedAtMs: Number(row.archived_at_ms) }
          : {}),
      })
      byTaskKey.set(taskKey, list)
    }
  }
  return byTaskKey
}

function queryEventSummariesForPairs(
  db: BridgeDatabase,
  pairs: readonly { readonly chatId: string; readonly taskAnchor: string }[],
): Map<string, TaskEventSummary> {
  const byTaskKey = new Map<string, TaskEventSummary>()
  for (let i = 0; i < pairs.length; i += PAIR_QUERY_CHUNK_SIZE) {
    const chunk = pairs.slice(i, i + PAIR_QUERY_CHUNK_SIZE)
    const condSql = chunk.map(() => '(chat_id = ? AND thread_anchor = ?)').join(' OR ')
    const params: string[] = []
    for (const p of chunk) {
      params.push(p.chatId, p.taskAnchor)
    }
    const rows = db
      .prepare(
        `SELECT chat_id, thread_anchor, kind, status, duration_ms, to_session_id, summary, created_at_ms
           FROM peer_collab_events
          WHERE ${condSql}
          ORDER BY created_at_ms ASC, seq ASC`,
      )
      .all(...params) as Array<{
      chat_id: string
      thread_anchor: string
      kind: string
      status: string
      duration_ms: number | null
      to_session_id: string | null
      summary: string
      created_at_ms: number
    }>

    for (const row of rows) {
      const taskKey = buildCollabTaskKey(row.chat_id, row.thread_anchor)
      let acc = byTaskKey.get(taskKey)
      if (!acc) {
        acc = {
          handoffCount: 0,
          askCount: 0,
          askDurationMs: 0,
          askDurationBySession: new Map(),
          hasError: false,
          maxEventAtMs: 0,
        }
        byTaskKey.set(taskKey, acc)
      }
      const nextHandoff = acc.handoffCount + (row.kind === 'handoff' ? 1 : 0)
      const nextAsk = acc.askCount + (row.kind === 'ask' ? 1 : 0)
      const askDur =
        row.kind === 'ask' && row.duration_ms !== null && Number(row.duration_ms) > 0
          ? Number(row.duration_ms)
          : 0
      if (askDur > 0 && row.to_session_id) {
        acc.askDurationBySession.set(
          row.to_session_id,
          (acc.askDurationBySession.get(row.to_session_id) ?? 0) + askDur,
        )
      }
      const nextError = acc.hasError || row.status === 'error' || row.status === 'timeout'
      const createdAt = Number(row.created_at_ms) || 0
      const cleanSummary = row.summary?.trim() || undefined
      byTaskKey.set(taskKey, {
        handoffCount: nextHandoff,
        askCount: nextAsk,
        askDurationMs: acc.askDurationMs + askDur,
        askDurationBySession: acc.askDurationBySession,
        hasError: nextError,
        ...(acc.latestSummary || cleanSummary
          ? { latestSummary: acc.latestSummary ?? cleanSummary }
          : {}),
        maxEventAtMs: Math.max(acc.maxEventAtMs, createdAt),
      })
    }
  }
  return byTaskKey
}

function summarizeEventList(events: readonly PeerCollabEventRecord[]): TaskEventSummary {
  let handoffCount = 0
  let askCount = 0
  let askDurationMs = 0
  let hasError = false
  let latestSummary: string | undefined
  let maxEventAtMs = 0
  const askDurationBySession = new Map<string, number>()

  for (const ev of events) {
    if (ev.kind === 'handoff') handoffCount += 1
    if (ev.kind === 'ask') {
      askCount += 1
      if (typeof ev.durationMs === 'number' && ev.durationMs > 0) {
        askDurationMs += ev.durationMs
        if (ev.toSessionId) {
          askDurationBySession.set(
            ev.toSessionId,
            (askDurationBySession.get(ev.toSessionId) ?? 0) + ev.durationMs,
          )
        }
      }
    }
    if (ev.status === 'error' || ev.status === 'timeout') {
      hasError = true
    }
    if (!latestSummary && ev.summary.trim()) {
      latestSummary = ev.summary.trim()
    }
    if (ev.createdAtMs > maxEventAtMs) {
      maxEventAtMs = ev.createdAtMs
    }
  }

  return {
    handoffCount,
    askCount,
    askDurationMs,
    askDurationBySession,
    hasError,
    ...(latestSummary ? { latestSummary } : {}),
    maxEventAtMs,
  }
}

function matchActiveAsksForTask(
  activeAsks: readonly ActivePeerAskSummary[],
  chatId: string,
  taskAnchor: string,
  sessionIds: ReadonlySet<string>,
): ActivePeerAskSummary[] {
  return activeAsks.filter(
    (ask) =>
      ask.chatId === chatId &&
      (ask.threadAnchor === taskAnchor ||
        (ask.parentSessionId !== undefined && sessionIds.has(ask.parentSessionId)) ||
        (ask.ephemeralSessionId !== undefined && sessionIds.has(ask.ephemeralSessionId))),
  )
}

function assembleTaskSummary(input: {
  readonly deps: CollabTaskQueryDeps
  readonly display: DisplayLookupContext
  readonly chatId: string
  readonly taskAnchor: string
  readonly sessions: readonly CollabTaskSessionRecord[]
  readonly telemetryByKey: ReadonlyMap<string, SessionTelemetryMetrics>
  readonly eventSummary: TaskEventSummary | undefined
}): { readonly summary: CollabTaskSummary; readonly matchingAsks: readonly ActivePeerAskSummary[] } {
  const { deps, display, chatId, taskAnchor, sessions, telemetryByKey, eventSummary } = input
  const taskKey = buildCollabTaskKey(chatId, taskAnchor)
  const sessionIds = new Set(sessions.map((s) => s.sessionId))
  const matchingAsks = matchActiveAsksForTask(
    display.runtime.activeAsks,
    chatId,
    taskAnchor,
    sessionIds,
  )
  const activeAskSessionIds = new Set(
    matchingAsks.map((a) => a.ephemeralSessionId).filter((id): id is string => Boolean(id)),
  )

  const runningBotNamesSet = new Set<string>()
  let totalTokens = 0
  let toolCalls = 0
  let totalTurnExecMs = 0
  let hasError = Boolean(eventSummary?.hasError)
  let hasUnarchived = false
  let firstTurnAtMs = Number.POSITIVE_INFINITY
  let lastActivityMs = eventSummary?.maxEventAtMs ?? 0
  let threadId: string | undefined = taskAnchor.startsWith('omt_') ? taskAnchor : undefined
  let primaryTitle = ''
  let fallbackTitle = ''

  const participants: CollabTaskParticipantSummary[] = sessions.map((s) => {
    const bot = display.botsById.get(s.botId)
    const botName = bot?.name ?? s.botId
    const avatarUrl = resolveBotAvatar(display, s.botId)
    const roleName = resolveParticipantRoleName(display, chatId, s.botId)
    const metricsKey =
      s.sessionScope === 'chat' ? `${s.chatId}:${s.taskAnchor}:${s.sessionId}` : s.sessionId
    const metrics = telemetryByKey.get(metricsKey) ?? EMPTY_METRICS
    const askDurForSession = eventSummary?.askDurationBySession.get(s.sessionId) ?? 0
    const execDurationMs = metrics.turnExecMs + askDurForSession
    const live =
      display.runtime.runningSessionIds.has(s.sessionId) || activeAskSessionIds.has(s.sessionId)

    if (live) runningBotNamesSet.add(botName)
    if (s.archivedAtMs === undefined) hasUnarchived = true
    if (metrics.hasError) hasError = true
    if (s.firstTurnAtMs < firstTurnAtMs) firstTurnAtMs = s.firstTurnAtMs
    if (s.lastActivityMs > lastActivityMs) lastActivityMs = s.lastActivityMs
    if (!threadId && s.threadId?.startsWith('omt_')) threadId = s.threadId
    if (!primaryTitle && s.roleKind !== 'peer_ask' && s.title.trim()) {
      primaryTitle = s.title.trim()
    } else if (!fallbackTitle && s.title.trim()) {
      fallbackTitle = s.title.trim()
    }

    totalTokens += metrics.totalTokens
    toolCalls += metrics.toolCalls
    totalTurnExecMs += metrics.turnExecMs

    const sessionUrl = display.runtime.sessionUrl?.(s.sessionId)
    return {
      botId: s.botId,
      botName,
      ...(avatarUrl ? { avatarUrl } : {}),
      ...(roleName ? { roleName } : {}),
      roleKind: s.roleKind,
      sessionScope: s.sessionScope,
      sessionId: s.sessionId,
      ...(s.parentSessionId ? { parentSessionId: s.parentSessionId } : {}),
      ...(s.triggerMessageId ? { triggerMessageId: s.triggerMessageId } : {}),
      ...(s.title.trim() ? { title: s.title.trim() } : {}),
      agentPreset: s.agentPreset || bot?.agentPreset || '',
      ...(s.model ? { model: s.model } : {}),
      ...(s.originSenderName ? { originSenderName: s.originSenderName } : {}),
      firstTurnAtMs: s.firstTurnAtMs,
      lastActivityMs: s.lastActivityMs,
      ...(s.archivedAtMs !== undefined ? { archivedAtMs: s.archivedAtMs } : {}),
      live,
      totalTokens: metrics.totalTokens,
      toolCalls: metrics.toolCalls,
      execDurationMs,
      ...(sessionUrl ? { sessionUrl } : {}),
    }
  })

  for (const ask of matchingAsks) {
    const targetName = display.botsById.get(ask.toBotId)?.name ?? ask.toBotName
    if (targetName) runningBotNamesSet.add(targetName)
    if (ask.startedAtMs < firstTurnAtMs) firstTurnAtMs = ask.startedAtMs
    if (ask.startedAtMs > lastActivityMs) lastActivityMs = ask.startedAtMs
  }

  if (!Number.isFinite(firstTurnAtMs)) {
    firstTurnAtMs = lastActivityMs
  }

  const runningBotNames = [...runningBotNamesSet]
  const status: CollabTaskStatus =
    runningBotNames.length > 0 ? 'running' : hasUnarchived ? 'active' : 'archived'

  const sampleBotId = sessions[0]?.botId ?? ''
  const chatName = resolveChatDisplayName(deps, chatId, sampleBotId)
  const teamEntry = display.teamByChatId.get(chatId)
  const title = primaryTitle || fallbackTitle || eventSummary?.latestSummary?.slice(0, 60) || chatName
  const execDurationMs = totalTurnExecMs + (eventSummary?.askDurationMs ?? 0)
  const wallSpanMs = Math.max(0, lastActivityMs - firstTurnAtMs)

  return {
    summary: {
      taskKey,
      chatId,
      taskAnchor,
      ...(threadId ? { threadId } : {}),
      chatName,
      ...(teamEntry ? { teamId: teamEntry.team.id, teamName: teamEntry.team.name } : {}),
      title,
      status,
      runningBotNames,
      firstTurnAtMs,
      lastActivityMs,
      execDurationMs,
      wallSpanMs,
      handoffCount: eventSummary?.handoffCount ?? 0,
      askCount: eventSummary?.askCount ?? 0,
      totalTokens,
      toolCalls,
      hasError,
      participants,
    },
    matchingAsks,
  }
}

function matchesSearchQuery(task: CollabTaskSummary, queryLower: string): boolean {
  if (task.title.toLowerCase().includes(queryLower)) return true
  if (task.chatName.toLowerCase().includes(queryLower)) return true
  if (task.teamName?.toLowerCase().includes(queryLower)) return true
  if (task.taskAnchor.toLowerCase().includes(queryLower)) return true
  for (const p of task.participants) {
    if (p.botName.toLowerCase().includes(queryLower)) return true
    if (p.title?.toLowerCase().includes(queryLower)) return true
    if (p.originSenderName?.toLowerCase().includes(queryLower)) return true
  }
  return false
}

export function queryCollabTasks(
  deps: CollabTaskQueryDeps,
  options: ListCollabTasksOptions = {},
  runtime: CollabTaskRuntimeSnapshot = { runningSessionIds: new Set(), activeAsks: [] },
): ListCollabTasksResult {
  const nowMs = options.nowMs ?? Date.now()
  const limit = Math.max(
    1,
    Math.min(Math.floor(options.limit ?? DEFAULT_LIST_LIMIT) || DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT),
  )
  const sinceMs = options.window ? nowMs - windowToDurationMs(options.window) : 0
  const botId = options.botId?.trim() || undefined
  const teamId = options.teamId?.trim() || undefined
  const explicitChatId = options.chatId?.trim() || undefined
  const statusFilter = options.status === 'active' ? 'active' : 'all'
  const queryLower = options.q?.trim().toLowerCase() || ''

  const whereClauses: string[] = []
  const whereParams: Array<string | number> = []

  if (teamId) {
    const teamChatIds = deps.collabTeamRepo.listBindingsByTeamId(teamId).map((b) => b.chatId)
    const effectiveChatIds = explicitChatId
      ? teamChatIds.filter((id) => id === explicitChatId)
      : teamChatIds
    if (effectiveChatIds.length === 0) {
      return { tasks: [], total: 0 }
    }
    const placeholders = effectiveChatIds.map(() => '?').join(', ')
    whereClauses.push(`cts.chat_id IN (${placeholders})`)
    whereParams.push(...effectiveChatIds)
  } else if (explicitChatId) {
    whereClauses.push('cts.chat_id = ?')
    whereParams.push(explicitChatId)
  }

  if (botId) {
    whereClauses.push(
      `EXISTS (
         SELECT 1 FROM collab_task_sessions sub
          WHERE sub.chat_id = cts.chat_id
            AND sub.task_anchor = cts.task_anchor
            AND sub.bot_id = ?
       )`,
    )
    whereParams.push(botId)
  }

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : ''
  const groupRows = deps.db
    .prepare(
      `WITH task_groups AS (
         SELECT
           cts.chat_id,
           cts.task_anchor,
           MIN(cts.first_turn_at_ms) AS first_turn_at_ms,
           MAX(cts.last_activity_ms) AS last_activity_ms,
           COUNT(DISTINCT cts.bot_id) AS bot_count,
           MAX(CASE WHEN cts.archived_at_ms IS NULL THEN 1 ELSE 0 END) AS has_unarchived,
           EXISTS (
             SELECT 1 FROM peer_collab_events pce
              WHERE pce.chat_id = cts.chat_id
                AND pce.thread_anchor = cts.task_anchor
           ) AS has_collab_event
         FROM collab_task_sessions cts
         ${whereSql}
         GROUP BY cts.chat_id, cts.task_anchor
       )
       SELECT chat_id, task_anchor, first_turn_at_ms, last_activity_ms,
              bot_count, has_unarchived, has_collab_event
         FROM task_groups
        WHERE (bot_count >= 2 OR has_collab_event = 1)
          AND last_activity_ms >= ?
        ORDER BY last_activity_ms DESC`,
    )
    .all(...whereParams, sinceMs) as unknown as TaskGroupRow[]

  if (groupRows.length === 0) {
    return { tasks: [], total: 0 }
  }

  const runningTaskKeys = new Set<string>()
  for (const ask of runtime.activeAsks) {
    if (ask.threadAnchor) {
      runningTaskKeys.add(buildCollabTaskKey(ask.chatId, ask.threadAnchor))
    }
  }

  const statusFiltered =
    statusFilter === 'active'
      ? groupRows.filter(
          (row) =>
            Number(row.has_unarchived) === 1 ||
            runningTaskKeys.has(buildCollabTaskKey(row.chat_id, row.task_anchor)),
        )
      : groupRows

  if (statusFiltered.length === 0) {
    return { tasks: [], total: 0 }
  }

  const display = buildDisplayContext(deps, runtime)

  // Fast path: when no text search query `q`, slice to `limit` BEFORE loading session/telemetry details.
  const targetGroupRows = queryLower ? statusFiltered : statusFiltered.slice(0, limit)
  const targetPairs = targetGroupRows.map((r) => ({
    chatId: r.chat_id,
    taskAnchor: r.task_anchor,
  }))
  const sessionsByTask = querySessionsForPairs(deps.db, targetPairs)
  const eventsByTask = queryEventSummariesForPairs(deps.db, targetPairs)

  const allSessionsForTelemetry: CollabTaskSessionRecord[] = []
  for (const list of sessionsByTask.values()) {
    allSessionsForTelemetry.push(...list)
  }
  const telemetryByKey = querySessionTelemetryBatch(deps.db, allSessionsForTelemetry)

  const assembled: CollabTaskSummary[] = []
  for (const row of targetGroupRows) {
    const taskKey = buildCollabTaskKey(row.chat_id, row.task_anchor)
    const sessions = sessionsByTask.get(taskKey) ?? []
    const { summary } = assembleTaskSummary({
      deps,
      display,
      chatId: row.chat_id,
      taskAnchor: row.task_anchor,
      sessions,
      telemetryByKey,
      eventSummary: eventsByTask.get(taskKey),
    })
    if (statusFilter === 'active' && summary.status === 'archived') continue
    if (queryLower && !matchesSearchQuery(summary, queryLower)) continue
    assembled.push(summary)
  }

  const total = queryLower ? assembled.length : statusFiltered.length
  return {
    tasks: queryLower ? assembled.slice(0, limit) : assembled,
    total,
  }
}

export function queryCollabTaskDetail(
  deps: CollabTaskQueryDeps,
  rawTaskKey: string,
  runtime: CollabTaskRuntimeSnapshot = { runningSessionIds: new Set(), activeAsks: [] },
): CollabTaskDetail | undefined {
  const parsed = parseCollabTaskKey(rawTaskKey)
  if (!parsed) return undefined

  const sessions = deps.collabTaskRepo.listSessionsByTask(parsed.chatId, parsed.taskAnchor)
  const events = deps.peerCollabRepo.listEventsByTask(parsed.chatId, parsed.taskAnchor)
  if (sessions.length === 0 && events.length === 0) {
    return undefined
  }

  const display = buildDisplayContext(deps, runtime)
  const telemetryByKey = querySessionTelemetryBatch(deps.db, sessions)
  const eventSummary = summarizeEventList(events)
  const { summary, matchingAsks } = assembleTaskSummary({
    deps,
    display,
    chatId: parsed.chatId,
    taskAnchor: parsed.taskAnchor,
    sessions,
    telemetryByKey,
    eventSummary,
  })

  const collabEvents: CollabTaskEventItem[] = events.map((ev) => {
    const fromBotName = resolveEventBotName(display, ev.fromBotId || undefined, ev.fromOpenId)
    const toBotName = resolveEventBotName(display, ev.toBotId, ev.toOpenId)
    const fromAvatarUrl = ev.fromBotId ? resolveBotAvatar(display, ev.fromBotId) : undefined
    const toAvatarUrl = ev.toBotId ? resolveBotAvatar(display, ev.toBotId) : undefined
    return {
      ...ev,
      ...(fromBotName ? { fromBotName } : {}),
      ...(toBotName ? { toBotName } : {}),
      ...(fromAvatarUrl ? { fromAvatarUrl } : {}),
      ...(toAvatarUrl ? { toAvatarUrl } : {}),
    }
  })

  return {
    ...summary,
    collabEvents,
    activeAsks: matchingAsks,
  }
}
