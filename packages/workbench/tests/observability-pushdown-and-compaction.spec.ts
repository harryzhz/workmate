import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ObservabilityWindow, TelemetryUsageEventInput } from '../src/observability-types.js'
import { ConfigRepo } from '../src/storage/config-repo.js'
import { BridgeDatabase, DB_FILENAME } from '../src/storage/database.js'
import { runDbCliCommand } from '../src/storage/db-cli.js'
import { ALL_MIGRATIONS } from '../src/storage/migrations/index.js'
import { ObservabilityRepo } from '../src/storage/observability-repo.js'
import {
  buildAgentBreakdown,
  buildBotStatsMap,
  buildChatRanking,
  buildErrorBreakdown,
  buildHeatmap,
  buildListenerSummary,
  buildModelBreakdown,
  buildSenderFilterOptions,
  buildSenderRanking,
  buildTriggerBreakdown,
} from '../src/storage/observability/breakdowns.js'
import {
  COMPACT_LLM_STEP_ID_PREFIX,
  startOfLocalDayMs,
} from '../src/storage/observability/compaction.js'
import { createSenderIdentityResolver } from '../src/storage/observability/sender-identity.js'
import {
  accumulateRow,
  alignWindowEnd,
  buildTimeSeries,
  emptyWindowTotals,
  P2P_CHAT_FILTER_VALUE,
  resolveWindowSpec,
  type RawUsageEventRow,
} from '../src/storage/observability/window-totals.js'

const DAY_MS = 24 * 3_600_000
const tempDirs: string[] = []

function makeTempDir(prefix = 'workmate-pr2d-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function fetchRawRowsReference(
  db: BridgeDatabase,
  fromMs: number,
  toMs: number,
  botId: string,
  chatId: string,
): RawUsageEventRow[] {
  const clauses = ['timestamp_ms >= ?', 'timestamp_ms < ?']
  const params: Array<string | number> = [fromMs, toMs]
  if (botId) {
    clauses.push('bot_id = ?')
    params.push(botId)
  }
  if (chatId === P2P_CHAT_FILTER_VALUE) {
    clauses.push("chat_type = 'p2p'")
  } else if (chatId) {
    clauses.push('chat_id = ?')
    params.push(chatId)
  }
  return db
    .prepare(
      `SELECT timestamp_ms, record_kind, bot_id, chat_id, chat_type, session_id,
              sender_id, sender_name, sender_type,
              trigger, listener_name, silence_source,
              agent_preset, provider, model, outcome, error_code, latency_ms,
              queue_wait_ms, exec_ms,
              input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
              reasoning_tokens, total_tokens, tool_calls, tool_errors,
              COALESCE(step_count, 1) AS step_count
       FROM telemetry_usage_events
       WHERE ${clauses.join(' AND ')}
       ORDER BY timestamp_ms ASC`,
    )
    .all(...params) as unknown as RawUsageEventRow[]
}

function seedRealistic45DayFixture(
  db: BridgeDatabase,
  config: ConfigRepo,
  repo: ObservabilityRepo,
  dir: string,
  nowMs: number,
): { readonly totalSeeded: number } {
  config.upsertBot({
    id: 'bot-alpha',
    name: 'Alpha Bot',
    larkAppId: 'app_test_alpha',
    larkAppSecret: 'sec_alpha',
    defaultWorkingDir: dir,
    enabled: true,
  })
  config.upsertBot({
    id: 'bot-beta',
    name: 'Beta Bot',
    larkAppId: 'app_test_beta',
    larkAppSecret: 'sec_beta',
    defaultWorkingDir: dir,
    enabled: true,
  })
  config.upsertGroup({
    key: 'bot-alpha:chat_ops',
    botId: 'bot-alpha',
    chatId: 'chat_ops',
    chatName: 'Ops Group',
    enabled: true,
    listener: {
      enabled: true,
      name: 'AlertWatcher',
      prompt: 'watch incidents',
    },
  })
  config.upsertGroup({
    key: 'bot-beta:chat_dev',
    botId: 'bot-beta',
    chatId: 'chat_dev',
    chatName: 'Dev Group',
    enabled: true,
    listener: { enabled: false },
  })

  // Cross-bot unionId merge for Alice across bot-alpha & bot-beta
  repo.upsertSenderProfilesBatch([
    {
      botId: 'bot-alpha',
      openId: 'user_alice_a',
      unionId: 'union_alice',
      name: 'Alice',
      senderType: 'user',
      updatedAtMs: nowMs,
    },
    {
      botId: 'bot-beta',
      openId: 'user_alice_b',
      unionId: 'union_alice',
      name: 'Alice',
      senderType: 'user',
      updatedAtMs: nowMs,
    },
    {
      botId: 'bot-alpha',
      openId: 'user_bob_a',
      unionId: 'union_bob',
      name: 'Bob',
      senderType: 'user',
      updatedAtMs: nowMs,
    },
  ])

  const events: TelemetryUsageEventInput[] = []
  let seq = 0

  const addSession = (opts: {
    readonly daysAgo: number
    readonly hourOffset: number
    readonly botId: string
    readonly chatId: string
    readonly chatType: 'group' | 'p2p'
    readonly trigger: string
    readonly listenerName?: string
    readonly senderId: string
    readonly senderName: string
    readonly senderType?: 'user' | 'bot'
    readonly provider: string
    readonly model: string
    readonly agentPreset: string
    readonly cleanSteps: number
    readonly includeErrorStep?: boolean
    readonly includeToolErrorMarker?: boolean
    readonly turnOutcome?: 'replied' | 'error' | 'silent_skip' | 'aborted'
    readonly silenceSource?: string
  }) => {
    const dayStart = startOfLocalDayMs(nowMs - opts.daysAgo * DAY_MS)
    const ts0 = dayStart + opts.hourOffset * 3_600_000 + (seq % 120) * 1_000
    const sessionId = `sess_d${opts.daysAgo}_${++seq}`
    const senderType = opts.senderType ?? 'user'
    const listenerName = opts.listenerName ?? ''

    events.push({
      id: `ev_in_${seq}`,
      timestampMs: ts0,
      recordKind: 'inbound',
      botId: opts.botId,
      chatId: opts.chatId,
      chatType: opts.chatType,
      sessionId,
      senderId: opts.senderId,
      senderName: opts.senderName,
      senderType,
      trigger: opts.trigger,
      listenerName,
      agentPreset: opts.agentPreset,
      outcome: 'accepted',
    })

    events.push({
      id: `ev_tri_${seq}`,
      timestampMs: ts0 + 200,
      recordKind: 'triage',
      botId: opts.botId,
      chatId: opts.chatId,
      chatType: opts.chatType,
      sessionId,
      senderId: opts.senderId,
      senderName: opts.senderName,
      senderType,
      trigger: opts.trigger,
      listenerName,
      provider: 'openai',
      model: 'gpt-5-mini',
      outcome: opts.turnOutcome === 'silent_skip' ? 'silent' : 'handoff',
      latencyMs: 240,
      inputTokens: 300,
      outputTokens: 50,
      cacheReadTokens: 100,
      totalTokens: 450,
    })

    for (let k = 0; k < opts.cleanSteps; k += 1) {
      events.push({
        id: `ev_step_${seq}_${k}`,
        timestampMs: ts0 + 1_000 + k * 2_000,
        recordKind: 'llm_step',
        botId: opts.botId,
        chatId: opts.chatId,
        chatType: opts.chatType,
        sessionId,
        senderId: opts.senderId,
        senderName: opts.senderName,
        senderType,
        trigger: opts.trigger,
        listenerName,
        agentPreset: opts.agentPreset,
        provider: opts.provider,
        model: opts.model,
        outcome: 'completed',
        inputTokens: 1_000 + k * 100,
        outputTokens: 200 + k * 20,
        cacheReadTokens: 2_000,
        cacheWriteTokens: 150,
        reasoningTokens: 40,
        totalTokens: 3_350 + k * 120,
        toolCalls: k % 2 === 0 ? 1 : 0,
        toolErrors: 0,
      })
    }

    if (opts.includeToolErrorMarker) {
      // Tool-error marker row (total_tokens=0, tool_calls=0, tool_errors>0): MUST NOT be compacted
      events.push({
        id: `ev_toolerr_${seq}`,
        timestampMs: ts0 + 25_000,
        recordKind: 'llm_step',
        botId: opts.botId,
        chatId: opts.chatId,
        chatType: opts.chatType,
        sessionId,
        senderId: opts.senderId,
        senderName: opts.senderName,
        senderType,
        trigger: opts.trigger,
        listenerName,
        agentPreset: opts.agentPreset,
        provider: opts.provider,
        model: opts.model,
        outcome: 'completed',
        errorCode: '',
        totalTokens: 0,
        toolCalls: 0,
        toolErrors: 2,
      })
    }

    if (opts.includeErrorStep) {
      // Error llm_step row: MUST NOT be compacted
      events.push({
        id: `ev_errstep_${seq}`,
        timestampMs: ts0 + 27_000,
        recordKind: 'llm_step',
        botId: opts.botId,
        chatId: opts.chatId,
        chatType: opts.chatType,
        sessionId,
        senderId: opts.senderId,
        senderName: opts.senderName,
        senderType,
        trigger: opts.trigger,
        listenerName,
        agentPreset: opts.agentPreset,
        provider: opts.provider,
        model: opts.model,
        outcome: 'error',
        errorCode: 'rate_limit',
        inputTokens: 500,
        outputTokens: 0,
        totalTokens: 500,
        toolCalls: 0,
        toolErrors: 0,
      })
    }

    const turnOutcome = opts.turnOutcome ?? 'replied'
    events.push({
      id: `ev_turn_${seq}`,
      timestampMs: ts0 + 30_000,
      recordKind: 'turn',
      botId: opts.botId,
      chatId: opts.chatId,
      chatType: opts.chatType,
      sessionId,
      senderId: opts.senderId,
      senderName: opts.senderName,
      senderType,
      trigger: opts.trigger,
      listenerName,
      silenceSource: opts.silenceSource ?? '',
      agentPreset: opts.agentPreset,
      provider: opts.provider,
      model: opts.model,
      outcome: turnOutcome,
      errorCode: turnOutcome === 'error' ? 'upstream_timeout' : '',
      latencyMs: 3_500 + (seq % 5) * 500,
      queueWaitMs: seq % 2 === 0 ? 1_200 : 200,
      execMs: 2_300,
    })
  }

  // Recent 14 days (days 0, 2, 5, 10, 13): must stay 100% raw after prune()
  for (const daysAgo of [0, 2, 5, 10, 13]) {
    addSession({
      daysAgo,
      hourOffset: 9,
      botId: 'bot-alpha',
      chatId: 'chat_ops',
      chatType: 'group',
      trigger: 'listener',
      listenerName: 'AlertWatcher',
      senderId: 'user_alice_a',
      senderName: 'Alice',
      provider: 'anthropic',
      model: 'claude-sonnet-4',
      agentPreset: 'claude',
      cleanSteps: 4,
      includeToolErrorMarker: daysAgo === 5,
    })
    addSession({
      daysAgo,
      hourOffset: 11,
      botId: 'bot-beta',
      chatId: 'chat_p2p_alice',
      chatType: 'p2p',
      trigger: 'p2p',
      senderId: 'user_alice_b',
      senderName: 'Alice',
      provider: 'openai',
      model: 'gpt-5.4',
      agentPreset: 'codex',
      cleanSteps: 3,
      includeErrorStep: daysAgo === 2,
    })
  }

  // Historical 15–45 days: high-frequency multi-step sessions + error/tool-error + single-step + name-only + unnamed sender
  for (const daysAgo of [16, 20, 25, 32, 40]) {
    // Multi-step listener session on bot-alpha (6 clean steps + tool-error marker + error step)
    addSession({
      daysAgo,
      hourOffset: 10,
      botId: 'bot-alpha',
      chatId: 'chat_ops',
      chatType: 'group',
      trigger: 'listener',
      listenerName: 'AlertWatcher',
      senderId: 'user_alice_a',
      senderName: 'Alice',
      provider: 'anthropic',
      model: 'claude-sonnet-4',
      agentPreset: 'claude',
      cleanSteps: 6,
      includeToolErrorMarker: true,
      includeErrorStep: true,
    })
    // Multi-step P2P session on bot-beta (5 clean steps, same canonical Alice via unionId)
    addSession({
      daysAgo,
      hourOffset: 14,
      botId: 'bot-beta',
      chatId: 'chat_p2p_alice',
      chatType: 'p2p',
      trigger: 'p2p',
      senderId: 'user_alice_b',
      senderName: 'Alice',
      provider: 'openai',
      model: 'gpt-5.4',
      agentPreset: 'codex',
      cleanSteps: 5,
    })
    // Multi-step group session on bot-beta with Bob + silent_skip triage
    addSession({
      daysAgo,
      hourOffset: 15,
      botId: 'bot-alpha',
      chatId: 'chat_ops',
      chatType: 'group',
      trigger: 'listener',
      listenerName: 'AlertWatcher',
      senderId: 'user_bob_a',
      senderName: 'Bob',
      provider: 'deepseek',
      model: 'deepseek-reasoner',
      agentPreset: 'codex',
      cleanSteps: 4,
      turnOutcome: 'silent_skip',
      silenceSource: 'triage',
    })
    // Single-step session (HAVING COUNT(*) >= 2 must skip without touching it)
    addSession({
      daysAgo,
      hourOffset: 16,
      botId: 'bot-beta',
      chatId: 'chat_dev',
      chatType: 'group',
      trigger: 'mention',
      senderId: '',
      senderName: 'NameOnlyGuest',
      provider: 'google',
      model: 'gemini-2.5-pro',
      agentPreset: 'antigravity',
      cleanSteps: 1,
      turnOutcome: daysAgo === 40 ? 'error' : 'replied',
    })
  }

  // Unnamed raw openId in bot-beta group (tests unresolvedSenderChats)
  addSession({
    daysAgo: 3,
    hourOffset: 12,
    botId: 'bot-beta',
    chatId: 'chat_dev',
    chatType: 'group',
    trigger: 'mention',
    senderId: 'sender_unnamed_raw_1',
    senderName: '',
    provider: 'openai',
    model: 'gpt-5.4',
    agentPreset: 'codex',
    cleanSteps: 2,
  })

  // Expired > 90 days row (190d ago, outside 90d previous window too; tests deletedOldEvents during prune)
  events.push({
    id: 'ev_expired_190d',
    timestampMs: nowMs - 190 * DAY_MS,
    recordKind: 'llm_step',
    botId: 'bot-alpha',
    chatId: 'chat_ops',
    chatType: 'group',
    sessionId: 'sess_expired_190d',
    senderId: 'user_alice_a',
    senderName: 'Alice',
    senderType: 'user',
    trigger: 'mention',
    agentPreset: 'claude',
    provider: 'anthropic',
    model: 'claude-sonnet-4',
    outcome: 'completed',
    inputTokens: 100,
    outputTokens: 50,
    totalTokens: 150,
  })

  // Insert in a single batch without triggering auto-prune during fixture setup
  // (keep batch size under PRUNE_EVERY_INSERTS or temporarily insert directly via repo.recordUsageEvent chunks)
  db.transaction(() => {
    for (const ev of events) {
      // Reset counter before each insert so fixture stays strictly pre-compaction before explicit repo.prune()
      ;(repo as unknown as { insertCounter: number }).insertCounter = 0
      repo.recordUsageEvent(ev)
    }
  })

  return { totalSeeded: events.length }
}

describe('PR-2D: Migration 025, 15–90d in-place Compaction, SQL Pushdown parity & auto_vacuum', () => {
  it('applies Migration 025 partial indexes cleanly, uses them in query plans, and switches legacy DB to INCREMENTAL via db compact', () => {
    const dir = makeTempDir('workmate-pr2d-mig-')
    const dbPath = join(dir, DB_FILENAME)
    const nowMs = Date.now()

    // 1. Seed a legacy pre-025 DB with auto_vacuum = NONE (0)
    const preDb = new BridgeDatabase(dbPath, {
      migrations: ALL_MIGRATIONS.filter((m) => m.version !== 25),
    })
    preDb.exec('PRAGMA auto_vacuum = NONE; VACUUM;')
    const preAutoVac = Number(
      Object.values(preDb.prepare('PRAGMA auto_vacuum').get() as Record<string, unknown>)[0],
    )
    expect(preAutoVac).toBe(0)

    const preIns = preDb.prepare(
      `INSERT INTO telemetry_usage_events (
        id, timestamp_ms, record_kind, bot_id, chat_id, chat_type, session_id,
        sender_id, sender_name, sender_type, trigger, listener_name, silence_source,
        agent_preset, provider, model, outcome, error_code, latency_ms,
        queue_wait_ms, exec_ms, input_tokens, output_tokens, cache_read_tokens,
        cache_write_tokens, reasoning_tokens, total_tokens, tool_calls, tool_errors
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    // Insert 400 clean historical llm_step rows (25 days ago, 20 steps x 20 sessions) so compaction visibly shrinks DB
    preDb.transaction(() => {
      const baseTs = startOfLocalDayMs(nowMs - 25 * DAY_MS) + 10 * 3_600_000
      for (let s = 0; s < 20; s += 1) {
        for (let k = 0; k < 20; k += 1) {
          preIns.run(
            `hist_${s}_${k}`,
            baseTs + s * 60_000 + k * 1_000,
            'llm_step',
            'bot-a',
            'chat_1',
            'group',
            `sess_hist_${s}`,
            'sender_1',
            'User 1',
            'user',
            'mention',
            '',
            '',
            'codex',
            'openai',
            'gpt-5.4',
            'completed',
            '',
            null,
            null,
            null,
            500,
            100,
            1_000,
            0,
            0,
            1_600,
            1,
            0,
          )
        }
      }
    })
    preDb.close({ checkpoint: true })

    // 2. Reopen with full ALL_MIGRATIONS -> applies 025_telemetry_index_slimming
    const db = new BridgeDatabase(dbPath)
    try {
      const senderPlan = db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT SUM(total_tokens) FROM telemetry_usage_events
           WHERE timestamp_ms >= ? AND timestamp_ms < ? AND sender_id != '' AND sender_id = ?`,
        )
        .all(nowMs - 30 * DAY_MS, nowMs, 'sender_1') as Array<{ detail: string }>
      expect(senderPlan.some((p) => p.detail.includes('idx_tel_events_sender_ts'))).toBe(true)

      const listenerPlan = db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT id FROM telemetry_usage_events
           WHERE timestamp_ms >= ? AND timestamp_ms < ? AND bot_id = ? AND trigger = 'listener' AND record_kind != 'llm_step'`,
        )
        .all(nowMs - 30 * DAY_MS, nowMs, 'bot-a') as Array<{ detail: string }>
      expect(listenerPlan.some((p) => p.detail.includes('idx_tel_events_listener_ts'))).toBe(true)

      // incrementalVacuum safely no-ops on legacy auto_vacuum=0 DB and inside active transaction
      expect(() => db.incrementalVacuum(200)).not.toThrow()
      expect(() => db.transaction(() => db.incrementalVacuum(200))).not.toThrow()
    } finally {
      db.close({ checkpoint: true })
    }

    // 3. Run `workmate db compact` -> runs observability.prune + PRAGMA auto_vacuum=INCREMENTAL + VACUUM
    const compactRes = runDbCliCommand('compact', { 'data-dir': dir })
    expect(compactRes.ok).toBe(true)
    const obsPrune = compactRes.observabilityPrune as {
      compactedGroups: number
      compactedRowsRemoved: number
      deletedOldEvents: number
    }
    expect(obsPrune.compactedGroups).toBe(20)
    expect(obsPrune.compactedRowsRemoved).toBe(380)
    expect(Number(compactRes.afterBytes)).toBeLessThan(Number(compactRes.beforeBytes))

    const dbAfter = new BridgeDatabase(dbPath)
    try {
      const afterAutoVac = Number(
        Object.values(dbAfter.prepare('PRAGMA auto_vacuum').get() as Record<string, unknown>)[0],
      )
      expect(afterAutoVac).toBe(2)
      expect(statSync(dbPath).size).toBeGreaterThan(0)
      expect(() => dbAfter.incrementalVacuum(200)).not.toThrow()
    } finally {
      dbAfter.close({ checkpoint: true })
    }
  })

  it('guarantees 0-drift conservation across all 20 window×filter combinations before/after 15–90d Compaction and 100% idempotency', () => {
    const dir = makeTempDir('workmate-pr2d-conserve-')
    const db = new BridgeDatabase(join(dir, DB_FILENAME))
    const config = new ConfigRepo(db, dir)
    const repo = new ObservabilityRepo(db, config)
    const nowMs = new Date(2026, 5, 20, 14, 30, 0).getTime()

    try {
      seedRealistic45DayFixture(db, config, repo, dir, nowMs)

      const windows: readonly ObservabilityWindow[] = ['24h', '7d', '30d', '90d']
      const filters: ReadonlyArray<{
        readonly label: string
        readonly botId?: string
        readonly chatId?: string
        readonly senderId?: string
      }> = [
        { label: 'all' },
        { label: 'bot-alpha', botId: 'bot-alpha' },
        { label: 'chat_ops', chatId: 'chat_ops' },
        { label: '__p2p__', chatId: P2P_CHAT_FILTER_VALUE },
        { label: 'sender:union_alice', senderId: 'union_alice' },
      ]

      const beforeSnapshots = new Map<string, ReturnType<ObservabilityRepo['queryAggregate']>>()
      for (const window of windows) {
        for (const f of filters) {
          const key = `${window}|${f.label}`
          beforeSnapshots.set(
            key,
            repo.queryAggregate({
              window,
              ...(f.botId ? { botId: f.botId } : {}),
              ...(f.chatId ? { chatId: f.chatId } : {}),
              ...(f.senderId ? { senderId: f.senderId } : {}),
              nowMs,
            }),
          )
        }
      }

      const cutoff3dMs = startOfLocalDayMs(nowMs - 3 * DAY_MS)
      const recentCountBefore = (
        db
          .prepare('SELECT COUNT(*) AS cnt FROM telemetry_usage_events WHERE timestamp_ms >= ?')
          .get(cutoff3dMs) as { cnt: number }
      ).cnt
      const errorRowsBefore = (
        db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM telemetry_usage_events
             WHERE record_kind = 'llm_step' AND (outcome IN ('error', 'fallback', 'aborted') OR tool_errors > 0 OR error_code != '')`,
          )
          .get() as { cnt: number }
      ).cnt

      // Execute first prune (deletes >90d expired row + compacts 4-90d clean multi-step llm_steps)
      const firstPrune = repo.prune(nowMs)
      expect(firstPrune.deletedOldEvents).toBe(1)
      expect(firstPrune.compactedGroups).toBe(21) // 3 days (5,10,13) x 2 + 5 historical days x 3 = 21
      expect(firstPrune.compactedRowsRemoved).toBe(75) // 3*((4-1)+(3-1))=15 + 5*((6-1)+(5-1)+(4-1))=60

      // Recent 3 days (days 0, 2) are 100% untouched (no compact IDs, exact row count preserved)
      const recentCountAfter = (
        db
          .prepare('SELECT COUNT(*) AS cnt FROM telemetry_usage_events WHERE timestamp_ms >= ?')
          .get(cutoff3dMs) as { cnt: number }
      ).cnt
      expect(recentCountAfter).toBe(recentCountBefore)
      const recentCompacted = (
        db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM telemetry_usage_events
             WHERE timestamp_ms >= ? AND id LIKE '${COMPACT_LLM_STEP_ID_PREFIX}%'`,
          )
          .get(cutoff3dMs) as { cnt: number }
      ).cnt
      expect(recentCompacted).toBe(0)

      // Error & tool-error marker llm_step rows are 100% preserved verbatim
      const errorRowsAfter = (
        db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM telemetry_usage_events
             WHERE record_kind = 'llm_step' AND (outcome IN ('error', 'fallback', 'aborted') OR tool_errors > 0 OR error_code != '')`,
          )
          .get() as { cnt: number }
      ).cnt
      expect(errorRowsAfter).toBe(errorRowsBefore)

      // Compacted rows carry aggregated step_count > 1
      const compactedRows = db
        .prepare(
          `SELECT id, step_count FROM telemetry_usage_events WHERE id LIKE '${COMPACT_LLM_STEP_ID_PREFIX}%'`,
        )
        .all() as Array<{ id: string; step_count: number }>
      expect(compactedRows.length).toBe(21)
      expect(compactedRows.every((r) => Number(r.step_count) >= 3)).toBe(true)

      // Verify 0 drift across ALL 20 window x filter combinations!
      for (const window of windows) {
        for (const f of filters) {
          const key = `${window}|${f.label}`
          const before = beforeSnapshots.get(key)!
          const after = repo.queryAggregate({
            window,
            ...(f.botId ? { botId: f.botId } : {}),
            ...(f.chatId ? { chatId: f.chatId } : {}),
            ...(f.senderId ? { senderId: f.senderId } : {}),
            nowMs,
          })

          // Normalize Set -> sorted array for strict deep equality
          const normTotals = (t: typeof before.current) => ({
            ...t,
            sessions: [...t.sessions].sort(),
            latencies: [...t.latencies].sort((a, b) => a - b),
            queueWaitLatencies: [...t.queueWaitLatencies].sort((a, b) => a - b),
            execLatencies: [...t.execLatencies].sort((a, b) => a - b),
            proactiveLatencies: [...t.proactiveLatencies].sort((a, b) => a - b),
            triageLatencies: [...t.triageLatencies].sort((a, b) => a - b),
          })
          expect(normTotals(after.current), `${key} current`).toEqual(normTotals(before.current))
          expect(normTotals(after.previous), `${key} previous`).toEqual(normTotals(before.previous))
          expect(after.series, `${key} series`).toEqual(before.series)
          expect(after.models, `${key} models`).toEqual(before.models)
          expect(after.agents, `${key} agents`).toEqual(before.agents)
          expect(after.triggers, `${key} triggers`).toEqual(before.triggers)
          expect(after.listeners, `${key} listeners`).toEqual(before.listeners)
          expect(after.errors, `${key} errors`).toEqual(before.errors)
          expect(after.chatRanking, `${key} chatRanking`).toEqual(before.chatRanking)
          expect(after.senderRanking, `${key} senderRanking`).toEqual(before.senderRanking)
          expect(after.senderFilterOptions, `${key} senderFilterOptions`).toEqual(
            before.senderFilterOptions,
          )
          expect(after.unresolvedSenderChats, `${key} unresolvedSenderChats`).toEqual(
            before.unresolvedSenderChats,
          )
          expect([...after.matchedSessionIds].sort(), `${key} matchedSessionIds`).toEqual(
            [...before.matchedSessionIds].sort(),
          )

          // botStats exact parity (sort latencies array for order-insensitive equality)
          expect([...after.botStats.keys()].sort(), `${key} botStats keys`).toEqual(
            [...before.botStats.keys()].sort(),
          )
          for (const [bId, bBefore] of before.botStats.entries()) {
            const bAfter = after.botStats.get(bId)!
            expect(
              { ...bAfter, latencies: [...bAfter.latencies].sort((a, b) => a - b) },
              `${key} botStats[${bId}]`,
            ).toEqual({
              ...bBefore,
              latencies: [...bBefore.latencies].sort((a, b) => a - b),
            })
          }

          // Heatmap: unfiltered uses telemetry_hourly_rollups (exact cell parity); filtered preserves counts & total tokens
          if (!f.chatId && !f.senderId) {
            expect(after.heatmap, `${key} heatmap`).toEqual(before.heatmap)
          } else {
            expect(after.heatmap.maxCount, `${key} heatmap.maxCount`).toBe(before.heatmap.maxCount)
            expect(
              after.heatmap.cells.map((c) => c.count),
              `${key} heatmap cell counts`,
            ).toEqual(before.heatmap.cells.map((c) => c.count))
            const sumTokens = (h: typeof before.heatmap) =>
              h.cells.reduce((acc, c) => acc + c.tokens, 0)
            expect(sumTokens(after.heatmap), `${key} heatmap token sum`).toBe(
              sumTokens(before.heatmap),
            )
          }
        }
      }

      // 2nd prune must be 100% idempotent (0 groups compacted, 0 rows removed)
      const secondPrune = repo.prune(nowMs)
      expect(secondPrune).toEqual({
        compactedGroups: 0,
        compactedRowsRemoved: 0,
        deletedOldEvents: 0,
      })

      // Late-arriving clean llm_step in an already-compacted group folds incrementally into the same deterministic ID
      const sampleCompacted = db
        .prepare(
          `SELECT id, session_id, bot_id, chat_id, chat_type, trigger, agent_preset, provider, model,
                  listener_name, silence_source, sender_id, sender_name, sender_type, outcome,
                  timestamp_ms, step_count, total_tokens
           FROM telemetry_usage_events WHERE id LIKE '${COMPACT_LLM_STEP_ID_PREFIX}%' LIMIT 1`,
        )
        .get() as Record<string, string | number>
      ;(repo as unknown as { insertCounter: number }).insertCounter = 0
      repo.recordUsageEvent({
        id: 'ev_late_historical_step',
        timestampMs: Number(sampleCompacted.timestamp_ms) + 500,
        recordKind: 'llm_step',
        botId: String(sampleCompacted.bot_id),
        chatId: String(sampleCompacted.chat_id),
        chatType: String(sampleCompacted.chat_type) as 'group' | 'p2p',
        sessionId: String(sampleCompacted.session_id),
        senderId: String(sampleCompacted.sender_id),
        senderName: String(sampleCompacted.sender_name),
        senderType: String(sampleCompacted.sender_type) as 'user' | 'bot',
        trigger: String(sampleCompacted.trigger),
        listenerName: String(sampleCompacted.listener_name),
        silenceSource: String(sampleCompacted.silence_source),
        agentPreset: String(sampleCompacted.agent_preset),
        provider: String(sampleCompacted.provider),
        model: String(sampleCompacted.model),
        outcome: String(sampleCompacted.outcome),
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
        toolCalls: 1,
      })
      const thirdPrune = repo.prune(nowMs)
      expect(thirdPrune).toEqual({
        compactedGroups: 1,
        compactedRowsRemoved: 1,
        deletedOldEvents: 0,
      })
      const updatedCompacted = db
        .prepare('SELECT step_count, total_tokens FROM telemetry_usage_events WHERE id = ?')
        .get(String(sampleCompacted.id)) as { step_count: number; total_tokens: number }
      expect(updatedCompacted.step_count).toBe(Number(sampleCompacted.step_count) + 1)
      expect(updatedCompacted.total_tokens).toBe(Number(sampleCompacted.total_tokens) + 150)
    } finally {
      db.close({ checkpoint: true })
    }
  })

  it('matches pure row-level reference helpers bit-for-bit across windows, P2P, senderId, and name-only senders (both pre- and post-compaction)', () => {
    const dir = makeTempDir('workmate-pr2d-parity-')
    const db = new BridgeDatabase(join(dir, DB_FILENAME))
    const config = new ConfigRepo(db, dir)
    const repo = new ObservabilityRepo(db, config)
    const nowMs = new Date(2026, 5, 20, 14, 30, 0).getTime()

    try {
      seedRealistic45DayFixture(db, config, repo, dir, nowMs)

      const verifyParity = (phase: string) => {
        const cases: ReadonlyArray<{
          readonly window: ObservabilityWindow
          readonly botId: string
          readonly chatId: string
          readonly senderId: string
        }> = [
          { window: '7d', botId: '', chatId: '', senderId: '' },
          { window: '30d', botId: '', chatId: '', senderId: '' },
          { window: '90d', botId: '', chatId: '', senderId: '' },
          { window: '30d', botId: 'bot-alpha', chatId: '', senderId: '' },
          { window: '90d', botId: '', chatId: P2P_CHAT_FILTER_VALUE, senderId: '' },
          { window: '90d', botId: '', chatId: '', senderId: 'union_alice' },
          { window: '90d', botId: '', chatId: '', senderId: 'name:nameonlyguest' },
        ]

        for (const c of cases) {
          const label = `${phase}:${c.window}|bot=${c.botId}|chat=${c.chatId}|sender=${c.senderId}`
          const actual = repo.queryAggregate({
            window: c.window,
            ...(c.botId ? { botId: c.botId } : {}),
            ...(c.chatId ? { chatId: c.chatId } : {}),
            ...(c.senderId ? { senderId: c.senderId } : {}),
            nowMs,
          })

          // Build exact row-level reference from raw DB rows
          const spec = resolveWindowSpec(c.window)
          const toMs = alignWindowEnd(nowMs, spec)
          const fromMs = toMs - spec.spanMs
          const prevFromMs = fromMs - spec.spanMs
          const profiles = repo.listSenderProfiles()
          const bots = config.listBots()
          const combined = fetchRawRowsReference(db, prevFromMs, toMs, c.botId, c.chatId)
          const resolver = createSenderIdentityResolver(profiles, bots, combined)
          const unfilteredCur = combined.filter((r) => r.timestamp_ms >= fromMs)
          const unfilteredPrev = combined.filter((r) => r.timestamp_ms < fromMs)
          const curRows = c.senderId
            ? unfilteredCur.filter((r) => resolver.resolve(r)?.senderId === c.senderId)
            : unfilteredCur

          const refCurrent = emptyWindowTotals()
          for (const r of curRows) accumulateRow(refCurrent, r)
          const refSeries = buildTimeSeries(curRows, fromMs, toMs, spec)
          const refModels = buildModelBreakdown(curRows, refCurrent.totalTokens)
          const refAgents = buildAgentBreakdown(curRows, refCurrent.totalTokens)
          const refTriggers = buildTriggerBreakdown(curRows)
          const refListeners = buildListenerSummary(config, curRows, {
            botId: c.botId,
            chatId: c.chatId,
            senderId: c.senderId,
          })
          const refErrors = buildErrorBreakdown(curRows)
          const refBotStats = buildBotStatsMap(curRows)
          const refChatRanking = buildChatRanking(config, curRows, resolver, undefined, {
            mergeByChatId: !c.botId,
          })
          const refSenderRanking = buildSenderRanking(config, curRows, resolver)
          const refSenderFilterOptions = buildSenderFilterOptions(
            unfilteredCur,
            unfilteredPrev,
            resolver,
            c.senderId,
          )

          const normTotals = (t: typeof refCurrent) => ({
            ...t,
            sessions: [...t.sessions].sort(),
            latencies: [...t.latencies].sort((a, b) => a - b),
            queueWaitLatencies: [...t.queueWaitLatencies].sort((a, b) => a - b),
            execLatencies: [...t.execLatencies].sort((a, b) => a - b),
            proactiveLatencies: [...t.proactiveLatencies].sort((a, b) => a - b),
            triageLatencies: [...t.triageLatencies].sort((a, b) => a - b),
          })
          expect(normTotals(actual.current), `${label} current`).toEqual(normTotals(refCurrent))
          expect(actual.series, `${label} series`).toEqual(refSeries)
          expect(actual.models, `${label} models`).toEqual(refModels)
          expect(actual.agents, `${label} agents`).toEqual(refAgents)
          expect(actual.triggers, `${label} triggers`).toEqual(refTriggers)
          expect(actual.listeners, `${label} listeners`).toEqual(refListeners)
          expect(actual.errors, `${label} errors`).toEqual(refErrors)
          expect(actual.chatRanking, `${label} chatRanking`).toEqual(refChatRanking)
          expect(actual.senderRanking, `${label} senderRanking`).toEqual(refSenderRanking)
          expect(actual.senderFilterOptions, `${label} senderFilterOptions`).toEqual(
            refSenderFilterOptions,
          )

          expect([...actual.botStats.keys()].sort(), `${label} botStats keys`).toEqual(
            [...refBotStats.keys()].sort(),
          )
          for (const [bId, bRef] of refBotStats.entries()) {
            const bAct = actual.botStats.get(bId)!
            expect(
              { ...bAct, latencies: [...bAct.latencies].sort((a, b) => a - b) },
              `${label} botStats[${bId}]`,
            ).toEqual({
              ...bRef,
              latencies: [...bRef.latencies].sort((a, b) => a - b),
            })
          }

          if (phase === 'pre-compact' && c.window !== '24h') {
            const refHeatmap = buildHeatmap(curRows, c.window)
            expect(actual.heatmap, `${label} heatmap`).toEqual(refHeatmap)
          }
        }
      }

      verifyParity('pre-compact')
      repo.prune(nowMs)
      verifyParity('post-compact')
    } finally {
      db.close({ checkpoint: true })
    }
  })

  it('prefers readable display names over raw Feishu ID placeholders in SQL GROUP BY and preserves all rows in tuples senderId fallback', () => {
    const dir = makeTempDir('workmate-pr2d-sender-edge-')
    const db = new BridgeDatabase(join(dir, DB_FILENAME))
    const config = new ConfigRepo(db, dir)
    const repo = new ObservabilityRepo(db, config)
    const nowMs = new Date(2026, 5, 20, 14, 30, 0).getTime()

    try {
      config.upsertBot({
        id: 'bot-a',
        name: 'Bot A',
        larkAppId: 'cli_edge_a',
        larkAppSecret: 'sec_a',
        defaultWorkingDir: dir,
        enabled: true,
      })
      config.upsertBot({
        id: 'bot-b',
        name: 'Bot B',
        larkAppId: 'cli_edge_b',
        larkAppSecret: 'sec_b',
        defaultWorkingDir: dir,
        enabled: true,
      })

      // Profile only for MixUser so unionId + legacy name-only row exercises tuples fallback
      repo.upsertSenderProfile({
        botId: 'bot-a',
        openId: 'ou_mix_a',
        unionId: 'on_mix_union',
        name: 'MixUser',
        senderType: 'user',
        updatedAtMs: nowMs,
      })

      const tsBase = nowMs - 2 * DAY_MS
      // Case 1A: same unprofiled open_id sees raw ID placeholder ('ou_alice_raw', 'o'=0x6F) and readable English name ('Alice', 'A'=0x41 < 'o')
      repo.recordUsageEvent({
        id: 'ev_1a_raw',
        timestampMs: tsBase,
        recordKind: 'llm_step',
        botId: 'bot-a',
        chatId: 'chat_team',
        chatType: 'group',
        sessionId: 'sess_1a_1',
        senderId: 'ou_alice_raw',
        senderName: 'ou_alice_raw',
        senderType: 'user',
        trigger: 'mention',
        agentPreset: 'codex',
        provider: 'openai',
        model: 'gpt-5.4',
        outcome: 'completed',
        totalTokens: 300,
      })
      repo.recordUsageEvent({
        id: 'ev_1a_named',
        timestampMs: tsBase + 1_000,
        recordKind: 'llm_step',
        botId: 'bot-a',
        chatId: 'chat_team',
        chatType: 'group',
        sessionId: 'sess_1a_2',
        senderId: 'ou_alice_raw',
        senderName: 'Alice',
        senderType: 'user',
        trigger: 'mention',
        agentPreset: 'codex',
        provider: 'openai',
        model: 'gpt-5.4',
        outcome: 'completed',
        totalTokens: 450,
      })
      // Cross-bot same readable name ('Alice') should merge cleanly with bot-a's 'name:alice'
      repo.recordUsageEvent({
        id: 'ev_1a_crossbot',
        timestampMs: tsBase + 2_000,
        recordKind: 'llm_step',
        botId: 'bot-b',
        chatId: 'chat_team',
        chatType: 'group',
        sessionId: 'sess_1a_3',
        senderId: 'ou_alice_b',
        senderName: 'Alice',
        senderType: 'user',
        trigger: 'mention',
        agentPreset: 'claude',
        provider: 'anthropic',
        model: 'claude-sonnet-4',
        outcome: 'completed',
        totalTokens: 250,
      })

      // Case 1B-1: name-only sender with mixed sender_type ('user' vs '') -> forces tuples fallback
      repo.recordUsageEvent({
        id: 'ev_1b_guest_user',
        timestampMs: tsBase + 3_000,
        recordKind: 'llm_step',
        botId: 'bot-a',
        chatId: 'chat_team',
        chatType: 'group',
        sessionId: 'sess_1b_1',
        senderId: '',
        senderName: 'GuestUser',
        senderType: 'user',
        trigger: 'mention',
        agentPreset: 'codex',
        provider: 'openai',
        model: 'gpt-5.4',
        outcome: 'completed',
        totalTokens: 500,
      })
      repo.recordUsageEvent({
        id: 'ev_1b_guest_empty_type',
        timestampMs: tsBase + 4_000,
        recordKind: 'llm_step',
        botId: 'bot-a',
        chatId: 'chat_team',
        chatType: 'group',
        sessionId: 'sess_1b_2',
        senderId: '',
        senderName: 'GuestUser',
        senderType: '',
        trigger: 'mention',
        agentPreset: 'codex',
        provider: 'openai',
        model: 'gpt-5.4',
        outcome: 'completed',
        totalTokens: 700,
      })

      // Case 1B-2: unionId sender with both raw open_id row (empty sender_name) and legacy name-only row -> tuples fallback
      repo.recordUsageEvent({
        id: 'ev_1b_mix_openid',
        timestampMs: tsBase + 5_000,
        recordKind: 'llm_step',
        botId: 'bot-a',
        chatId: 'chat_team',
        chatType: 'group',
        sessionId: 'sess_1b_mix_1',
        senderId: 'ou_mix_a',
        senderName: '',
        senderType: 'user',
        trigger: 'mention',
        agentPreset: 'codex',
        provider: 'openai',
        model: 'gpt-5.4',
        outcome: 'completed',
        totalTokens: 400,
      })
      repo.recordUsageEvent({
        id: 'ev_1b_mix_nameonly',
        timestampMs: tsBase + 6_000,
        recordKind: 'llm_step',
        botId: 'bot-a',
        chatId: 'chat_team',
        chatType: 'group',
        sessionId: 'sess_1b_mix_2',
        senderId: '',
        senderName: 'MixUser',
        senderType: '',
        trigger: 'mention',
        agentPreset: 'codex',
        provider: 'openai',
        model: 'gpt-5.4',
        outcome: 'completed',
        totalTokens: 600,
      })

      const spec = resolveWindowSpec('7d')
      const toMs = alignWindowEnd(nowMs, spec)
      const fromMs = toMs - spec.spanMs
      const rawRows = fetchRawRowsReference(db, fromMs, toMs, '', '')
      const refResolver = createSenderIdentityResolver(
        repo.listSenderProfiles(),
        config.listBots(),
        rawRows,
      )

      // 1. Unfiltered view: Alice resolves to readable 'Alice' ('name:alice'), zero unresolved chats, bit-for-bit parity
      const aggAll = repo.queryAggregate({ window: '7d', nowMs })
      const refRanking = buildSenderRanking(config, rawRows, refResolver)
      const refOptions = buildSenderFilterOptions(rawRows, [], refResolver, '')
      expect(aggAll.senderRanking).toEqual(refRanking)
      expect(aggAll.senderFilterOptions).toEqual(refOptions)
      expect(aggAll.unresolvedSenderChats).toEqual([])
      const aliceRank = aggAll.senderRanking.find((s) => s.senderId === 'name:alice')
      expect(aliceRank?.senderName).toBe('Alice')
      expect(aliceRank?.totalTokens).toBe(1_000)
      expect(aliceRank?.sessions).toBe(3)

      // 2. Filtered by 'name:alice': includes placeholder row (300) + named row (450) + cross-bot row (250) = 1000
      const aggAlice = repo.queryAggregate({ window: '7d', senderId: 'name:alice', nowMs })
      expect(aggAlice.current.totalTokens).toBe(1_000)
      expect(aggAlice.current.sessions.size).toBe(3)

      // 3. Filtered by 'name:guestuser' (tuples fallback with mixed sender_type): 500 + 700 = 1200 (zero dropped rows)
      const aggGuest = repo.queryAggregate({ window: '7d', senderId: 'name:guestuser', nowMs })
      const guestRefRows = rawRows.filter((r) => refResolver.resolve(r)?.senderId === 'name:guestuser')
      const guestRefTotals = emptyWindowTotals()
      for (const r of guestRefRows) accumulateRow(guestRefTotals, r)
      expect(aggGuest.current.totalTokens).toBe(1_200)
      expect(aggGuest.current.sessions.size).toBe(2)
      expect(aggGuest.current.totalTokens).toBe(guestRefTotals.totalTokens)
      expect(aggGuest.senderRanking).toEqual(buildSenderRanking(config, guestRefRows, refResolver))

      // 4. Filtered by 'on_mix_union' (tuples fallback combining open_id + name-only): 400 + 600 = 1000
      const aggMix = repo.queryAggregate({ window: '7d', senderId: 'on_mix_union', nowMs })
      expect(aggMix.current.totalTokens).toBe(1_000)
      expect(aggMix.current.sessions.size).toBe(2)
    } finally {
      db.close({ checkpoint: true })
    }
  })

  it('keeps 30d/90d __p2p__ previous-window scalars consistent with chat_type=p2p for P2P reminder and schedule events', () => {
    const dir = makeTempDir('workmate-pr2d-p2p-prev-')
    const db = new BridgeDatabase(join(dir, DB_FILENAME))
    const config = new ConfigRepo(db, dir)
    const repo = new ObservabilityRepo(db, config)
    const nowMs = new Date(2026, 5, 20, 14, 30, 0).getTime()

    try {
      config.upsertBot({
        id: 'bot-p2p',
        name: 'P2P Bot',
        larkAppId: 'cli_p2p_prev',
        larkAppSecret: 'sec_p2p',
        defaultWorkingDir: dir,
        enabled: true,
      })

      // 40 days ago: strictly inside 30d previous window [60d, 30d) AND earliest event in this young DB (tests minTs > prevFromMs boundary too)
      const prevTs = startOfLocalDayMs(nowMs - 40 * DAY_MS) + 10 * 3_600_000
      repo.recordUsageEvent({
        id: 'ev_prev_p2p_reminder',
        timestampMs: prevTs,
        recordKind: 'proactive',
        botId: 'bot-p2p',
        chatId: 'chat_p2p_u1',
        chatType: 'p2p',
        sessionId: 'sess_prev_rem',
        trigger: 'reminder',
        outcome: 'replied',
        latencyMs: 1_500,
        totalTokens: 900,
      })
      repo.recordUsageEvent({
        id: 'ev_prev_p2p_schedule',
        timestampMs: prevTs + 60_000,
        recordKind: 'proactive',
        botId: 'bot-p2p',
        chatId: 'chat_p2p_u1',
        chatType: 'p2p',
        sessionId: 'sess_prev_sch',
        trigger: 'schedule',
        outcome: 'completed',
        latencyMs: 1_200,
        totalTokens: 600,
      })
      repo.recordUsageEvent({
        id: 'ev_prev_p2p_turn',
        timestampMs: prevTs + 120_000,
        recordKind: 'turn',
        botId: 'bot-p2p',
        chatId: 'chat_p2p_u1',
        chatType: 'p2p',
        sessionId: 'sess_prev_turn',
        trigger: 'p2p',
        outcome: 'replied',
        latencyMs: 800,
        totalTokens: 300,
      })
      // Group reminder on same day must be excluded by __p2p__
      repo.recordUsageEvent({
        id: 'ev_prev_grp_reminder',
        timestampMs: prevTs + 180_000,
        recordKind: 'proactive',
        botId: 'bot-p2p',
        chatId: 'chat_grp_1',
        chatType: 'group',
        sessionId: 'sess_prev_grp',
        trigger: 'reminder',
        outcome: 'replied',
        latencyMs: 2_000,
        totalTokens: 5_000,
      })
      // Current 30d window P2P reminder
      repo.recordUsageEvent({
        id: 'ev_cur_p2p_reminder',
        timestampMs: nowMs - 5 * DAY_MS,
        recordKind: 'proactive',
        botId: 'bot-p2p',
        chatId: 'chat_p2p_u1',
        chatType: 'p2p',
        sessionId: 'sess_cur_rem',
        trigger: 'reminder',
        outcome: 'replied',
        latencyMs: 1_100,
        totalTokens: 400,
      })

      const agg30 = repo.queryAggregate({
        window: '30d',
        chatId: P2P_CHAT_FILTER_VALUE,
        nowMs,
      })

      // Reference computation from raw rows in [prevFromMs, fromMs) with chat_type = 'p2p'
      const spec30 = resolveWindowSpec('30d')
      const toMs30 = alignWindowEnd(nowMs, spec30)
      const fromMs30 = toMs30 - spec30.spanMs
      const prevFromMs30 = fromMs30 - spec30.spanMs
      const refPrevRows = fetchRawRowsReference(db, prevFromMs30, fromMs30, '', P2P_CHAT_FILTER_VALUE)
      const refPrev = emptyWindowTotals()
      for (const r of refPrevRows) accumulateRow(refPrev, r)

      expect(agg30.previous.replied).toBe(3)
      expect(agg30.previous.reminderRuns).toBe(1)
      expect(agg30.previous.scheduleRuns).toBe(1)
      expect(agg30.previous.totalTokens).toBe(1_800)
      expect(agg30.previous.sessions.size).toBe(3)
      expect(agg30.previous.proactiveLatencies.length).toBe(2)
      expect(agg30.previous.latencies.length).toBe(1)

      expect({
        ...agg30.previous,
        sessions: [...agg30.previous.sessions].sort(),
        latencies: [...agg30.previous.latencies].sort((a, b) => a - b),
        proactiveLatencies: [...agg30.previous.proactiveLatencies].sort((a, b) => a - b),
      }).toEqual({
        ...refPrev,
        sessions: [...refPrev.sessions].sort(),
        latencies: [...refPrev.latencies].sort((a, b) => a - b),
        proactiveLatencies: [...refPrev.proactiveLatencies].sort((a, b) => a - b),
      })

      expect(agg30.current.reminderRuns).toBe(1)
      expect(agg30.current.totalTokens).toBe(400)
      expect(agg30.current.sessions.size).toBe(1)
    } finally {
      db.close({ checkpoint: true })
    }
  })

  it('backfills cross-window sender names, preserves previous-window selected sender options, and caps unresolvedSenderChats at 16', () => {
    const dir = makeTempDir('workmate-pr2d-crosswin-sender-')
    const db = new BridgeDatabase(join(dir, DB_FILENAME))
    const config = new ConfigRepo(db, dir)
    const repo = new ObservabilityRepo(db, config)
    const nowMs = new Date(2026, 5, 20, 14, 30, 0).getTime()

    try {
      config.upsertBot({
        id: 'bot-scope',
        name: 'Scope Bot',
        larkAppId: 'cli_scope_test',
        larkAppSecret: 'sec_scope',
        defaultWorkingDir: dir,
        enabled: true,
      })

      const spec7 = resolveWindowSpec('7d')
      const toMs = alignWindowEnd(nowMs, spec7)
      const fromMs = toMs - spec7.spanMs
      const prevTs = fromMs - 2 * DAY_MS
      const curTs = fromMs + 2 * DAY_MS

      // Sender 1: readable name only in previous window, raw placeholder in current window
      repo.recordUsageEvent({
        id: 'ev_prev_alex',
        timestampMs: prevTs,
        recordKind: 'llm_step',
        botId: 'bot-scope',
        chatId: 'chat_team_main',
        chatType: 'group',
        sessionId: 'sess_prev_alex',
        senderId: 'ou_alex_raw',
        senderName: 'Alex',
        senderType: 'user',
        trigger: 'mention',
        agentPreset: 'codex',
        provider: 'openai',
        model: 'gpt-5.4',
        outcome: 'completed',
        totalTokens: 200,
      })
      repo.recordUsageEvent({
        id: 'ev_cur_alex_raw',
        timestampMs: curTs,
        recordKind: 'llm_step',
        botId: 'bot-scope',
        chatId: 'chat_team_main',
        chatType: 'group',
        sessionId: 'sess_cur_alex',
        senderId: 'ou_alex_raw',
        senderName: 'ou_alex_raw',
        senderType: 'user',
        trigger: 'mention',
        agentPreset: 'codex',
        provider: 'openai',
        model: 'gpt-5.4',
        outcome: 'completed',
        totalTokens: 500,
      })

      // Sender 2: exists ONLY in previous window (selected senderId fallback check)
      repo.recordUsageEvent({
        id: 'ev_prev_only_sam',
        timestampMs: prevTs + 1_000,
        recordKind: 'llm_step',
        botId: 'bot-scope',
        chatId: 'chat_team_main',
        chatType: 'group',
        sessionId: 'sess_prev_sam',
        senderId: 'ou_sam_prev',
        senderName: 'Sam',
        senderType: 'user',
        trigger: 'mention',
        agentPreset: 'codex',
        provider: 'openai',
        model: 'gpt-5.4',
        outcome: 'completed',
        totalTokens: 350,
      })

      // Excluded chats for unresolvedSenderChats: p2p, internal, dream:*, system bot
      const excludedRows: ReadonlyArray<{
        readonly id: string
        readonly botId: string
        readonly chatId: string
        readonly chatType: 'group' | 'p2p' | 'internal'
      }> = [
        { id: 'ev_excl_p2p', botId: 'bot-scope', chatId: 'chat_p2p_raw', chatType: 'p2p' },
        { id: 'ev_excl_int', botId: 'bot-scope', chatId: 'chat_int_raw', chatType: 'internal' },
        { id: 'ev_excl_dream', botId: 'bot-scope', chatId: 'dream:bot-scope', chatType: 'group' },
        { id: 'ev_excl_sys', botId: 'system', chatId: 'chat_sys_raw', chatType: 'group' },
      ]
      for (const [idx, row] of excludedRows.entries()) {
        repo.recordUsageEvent({
          id: row.id,
          timestampMs: curTs + 10_000 + idx * 1_000,
          recordKind: 'inbound',
          botId: row.botId,
          chatId: row.chatId,
          chatType: row.chatType,
          sessionId: `sess_excl_${idx}`,
          senderId: `ou_unres_excl_${idx}`,
          senderName: '',
          senderType: 'user',
          trigger: 'mention',
          outcome: 'accepted',
        })
      }

      // 18 distinct group chats with unnamed raw senders (+ 1 duplicate chat) to verify dedupe & cap at 16
      for (let i = 0; i < 18; i += 1) {
        repo.recordUsageEvent({
          id: `ev_unres_grp_${i}`,
          timestampMs: curTs + 30_000 + i * 1_000,
          recordKind: 'inbound',
          botId: 'bot-scope',
          chatId: `chat_unres_${String(i).padStart(2, '0')}`,
          chatType: 'group',
          sessionId: `sess_unres_${i}`,
          senderId: `ou_unres_user_${i}`,
          senderName: '',
          senderType: 'user',
          trigger: 'mention',
          outcome: 'accepted',
        })
      }
      repo.recordUsageEvent({
        id: 'ev_unres_grp_dup',
        timestampMs: curTs + 90_000,
        recordKind: 'inbound',
        botId: 'bot-scope',
        chatId: 'chat_unres_00',
        chatType: 'group',
        sessionId: 'sess_unres_dup',
        senderId: 'ou_unres_user_dup',
        senderName: '',
        senderType: 'user',
        trigger: 'mention',
        outcome: 'accepted',
      })

      // 1. Unfiltered 7d query backfills Alex from prevSenderSeeds and caps unresolvedSenderChats at 16
      const aggAll = repo.queryAggregate({ window: '7d', nowMs })
      const alexRank = aggAll.senderRanking.find((s) => s.senderName === 'Alex')
      expect(alexRank?.senderId).toBe('name:alex')
      expect(alexRank?.totalTokens).toBe(500)
      expect(aggAll.unresolvedSenderChats.length).toBe(16)
      expect(
        aggAll.unresolvedSenderChats.some(
          (c) =>
            c.chatId === 'chat_team_main' ||
            c.chatId === 'chat_p2p_raw' ||
            c.chatId === 'chat_int_raw' ||
            c.chatId.startsWith('dream:') ||
            c.botId === 'system',
        ),
      ).toBe(false)
      expect(new Set(aggAll.unresolvedSenderChats.map((c) => `${c.botId}:${c.chatId}`)).size).toBe(
        16,
      )

      // 2. Filtered by previous-window-only sender ('name:sam'): zero current rows, yet retained in senderFilterOptions
      const aggSam = repo.queryAggregate({ window: '7d', senderId: 'name:sam', nowMs })
      expect(aggSam.current.totalTokens).toBe(0)
      expect(aggSam.current.sessions.size).toBe(0)
      expect(aggSam.previous.totalTokens).toBe(350)
      const samOpt = aggSam.senderFilterOptions.find((o) => o.senderId === 'name:sam')
      expect(samOpt).toEqual({
        senderId: 'name:sam',
        senderName: 'Sam',
        senderType: 'user',
        botIds: ['bot-scope'],
      })

      // Cross-check senderFilterOptions bit-for-bit against row-level reference
      const prevFromMs = fromMs - spec7.spanMs
      const combined = fetchRawRowsReference(db, prevFromMs, toMs, '', '')
      const refResolver = createSenderIdentityResolver(
        repo.listSenderProfiles(),
        config.listBots(),
        combined,
      )
      const refOptions = buildSenderFilterOptions(
        combined.filter((r) => r.timestamp_ms >= fromMs),
        combined.filter((r) => r.timestamp_ms < fromMs),
        refResolver,
        'name:sam',
      )
      expect(aggSam.senderFilterOptions).toEqual(refOptions)
    } finally {
      db.close({ checkpoint: true })
    }
  })
})
