import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionHandle, SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@deepseek-ai/dsh-session')>()
  return {
    ...actual,
    appendPluginRecord: vi.fn(),
  }
})

import type { LarkBridgeManager } from '../src/bridge-manager.js'
import { ensureCliAuthEndpoint } from '../src/cli-support.js'
import {
  DreamingAlreadyRunningError,
  DreamingService,
  clearRepoDiffCache,
  inspectRepoRemoteDiff,
} from '../src/dreaming-service.js'
import {
  REPO_DIFF_CACHE_TTL_MS,
  getRepoDiffCacheSize,
} from '../src/dreaming/repo-inspector.js'
import {
  collectNewDreamSessions,
  prepareDreamTranscriptBatch,
} from '../src/dreaming/transcript-collector.js'
import { createLarkHttpHandler, type ConnectionAdmitter } from '../src/http-api.js'
import { MemoryService } from '../src/memory-service.js'
import type { RuntimeCatalog } from '../src/runtime-catalog.js'
import { BridgeDatabase, DB_FILENAME } from '../src/storage/database.js'
import { ALL_MIGRATIONS } from '../src/storage/migrations/index.js'
import { LarkBridgeStore } from '../src/store.js'
import { TurnAbortedError } from '../src/turn-runner.js'
import { DREAM_NO_SESSION_PREFIX, isSyntheticDreamRecordId } from '../src/types.js'
import type { WorkspaceGrouping } from '../src/workspace-grouping.js'

function invokeHandler(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
  opts: { method?: string; url: string; body?: unknown; headers?: Record<string, string> },
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const rawBody = opts.body !== undefined ? JSON.stringify(opts.body) : ''
    const req = Readable.from(rawBody ? [Buffer.from(rawBody)] : []) as unknown as IncomingMessage
    req.method = opts.method ?? 'GET'
    req.url = opts.url
    req.headers = opts.headers ?? {}

    let status = 200
    let body = ''
    const res = {
      writeHead(code: number) {
        status = code
        return res
      },
      end(chunk?: string | Buffer) {
        if (chunk) body += chunk.toString()
        resolve({ status, json: body ? JSON.parse(body) : {} })
      },
    } as unknown as ServerResponse

    Promise.resolve(handler(req, res)).catch(reject)
  })
}

const tempDirs: string[] = []

function makeTempDir(prefix = 'workmate-dream-2a-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeTurnEvents(
  baseSeq: number,
  userText: string,
  agentText: string,
  options?: { readonly unclosed?: boolean },
): SessionEvent[] {
  const events: SessionEvent[] = [
    { seq: baseSeq, time: 1_700_000_000_000 + baseSeq * 10, type: 'turn/start', data: { turn: 1 } } as unknown as SessionEvent,
    {
      seq: baseSeq + 1,
      time: 1_700_000_000_000 + (baseSeq + 1) * 10,
      type: 'user/message',
      data: { content: [{ type: 'text', text: `<user_message>${userText}</user_message>` }] },
    } as unknown as SessionEvent,
    {
      seq: baseSeq + 2,
      time: 1_700_000_000_000 + (baseSeq + 2) * 10,
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: agentText }] } },
    } as unknown as SessionEvent,
  ]
  if (!options?.unclosed) {
    events.push({
      seq: baseSeq + 3,
      time: 1_700_000_000_000 + (baseSeq + 3) * 10,
      type: 'turn/end',
      data: { turn: 1, reason: { kind: 'complete' } },
    } as unknown as SessionEvent)
  }
  return events
}

function makeSyntheticLongLog(totalEvents: number, cwd: string): {
  readonly events: SessionEvent[]
  readonly cwd: string
} {
  const events: SessionEvent[] = []
  let seq = 0
  // Head turn at seq 0..3
  events.push(...makeTurnEvents(seq, 'HEAD_REQ_MARKER：首轮核心需求', 'HEAD_ACK_MARKER：已确认首轮方案'))
  seq += 4

  // Middle filler events spanning across [4 .. totalEvents - 5]
  while (seq < totalEvents - 4) {
    const label = seq >= 450 && seq <= 850 ? `MIDDLE_SKIP_MARKER_${seq}` : `FILLER_${seq}`
    events.push({
      seq,
      time: 1_700_000_000_000 + seq,
      type: 'tool/result',
      data: { name: 'noop', output: label },
    } as unknown as SessionEvent)
    seq += 1
  }

  // Tail turn at the last 4 events
  events.push(...makeTurnEvents(seq, 'TAIL_REQ_MARKER：最终收尾诉求', 'TAIL_ACK_MARKER：最终交付结论'))
  return { events: events.slice(0, totalEvents), cwd }
}

afterEach(() => {
  clearRepoDiffCache()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('PR-2A: Auto-Dream incremental watermarks, dual-path head+tail sampling, serial execution & async/cancel API', () => {
  it('migrates v23 with 800 processedSessionIds cleanly to v24 (zero reprocess), upgrades sentinel -1 to exact seq on new activity, excludes peer-ask, and cascades deleteBot', async () => {
    const dataDir = makeTempDir('workmate-mig024-')
    const workDir = makeTempDir('workmate-mig024-work-')
    const dbPath = join(dataDir, DB_FILENAME)
    const v23Migrations = ALL_MIGRATIONS.filter((m) => m.version <= 23)
    expect(v23Migrations[v23Migrations.length - 1]?.version).toBe(23)

    const processed800 = Array.from({ length: 800 }, (_, i) => `sess-legacy-${i + 1}`)
    const baseMs = 1_700_000_000_000

    const legacyDb = new BridgeDatabase(dbPath, { migrations: v23Migrations })
    try {
      expect(legacyDb.getStats().schemaVersion).toBe(23)
      // Insert 500 matching managed_sessions for subset of processed800 plus peer-ask noise sessions
      const insertMs = legacyDb.prepare(
        `INSERT INTO managed_sessions (
           session_id, bot_id, chat_id, route_key, trigger, created_at_ms, last_activity_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      for (let i = 0; i < 500; i += 1) {
        insertMs.run(
          processed800[i]!,
          'bot-legacy',
          'oc_team_demo',
          `cli_demo:oc_team_demo:m_${i}`,
          'mention',
          baseMs + i * 1000,
          baseMs + i * 1000 + 500,
        )
      }
      // Excluded peer-ask sessions (both by trigger and by routeKey prefix)
      insertMs.run(
        'sess-peer-ask-trigger',
        'bot-legacy',
        'oc_team_demo',
        'cli_demo:oc_team_demo:ask_1',
        'peer-ask',
        baseMs + 900_000,
        baseMs + 900_500,
      )
      insertMs.run(
        'sess-peer-ask-route',
        'bot-legacy',
        'oc_team_demo',
        'peer-ask:cli_demo:oc_team_demo:ask_2',
        'peer-collab',
        baseMs + 901_000,
        baseMs + 901_500,
      )

      legacyDb
        .prepare(
          `INSERT INTO dream_states (
             bot_id, status, last_dream_at_ms, last_checked_date_key, processed_session_ids_json
           ) VALUES (?, ?, ?, ?, ?)`,
        )
        .run('bot-legacy', 'succeeded', baseMs + 10_000, '2026-12-01', JSON.stringify(processed800))

      // Malformed JSON row in dream_states must NOT break Migration 024
      legacyDb
        .prepare(
          `INSERT INTO dream_states (
             bot_id, status, last_dream_at_ms, last_checked_date_key, processed_session_ids_json
           ) VALUES (?, ?, ?, ?, ?)`,
        )
        .run('bot-malformed', 'idle', baseMs, '2026-12-01', '{not-valid-json')
    } finally {
      legacyDb.close({ checkpoint: true })
    }

    const store = new LarkBridgeStore(dataDir)
    try {
      expect(store.getStorageStats().schemaVersion).toBe(46)
      expect(
        store.db
          .listAppliedMigrations()
          .some((m) => m.version === 24 && m.name === '024_dream_session_watermarks'),
      ).toBe(true)
      const watermarks = store.listDreamSessionWatermarks('bot-legacy')
      expect(watermarks).toHaveLength(800)
      const wmMap = new Map(watermarks.map((w) => [w.sessionId, w]))

      // Sessions present in managed_sessions inherit exact last_activity_ms; older archived ones fall back to last_dream_at_ms
      expect(wmMap.get('sess-legacy-1')).toMatchObject({
        botId: 'bot-legacy',
        sessionId: 'sess-legacy-1',
        lastActivityMs: baseMs + 500,
        lastEventSeq: -1,
      })
      expect(wmMap.get('sess-legacy-800')).toMatchObject({
        botId: 'bot-legacy',
        sessionId: 'sess-legacy-800',
        lastActivityMs: baseMs + 10_000,
        lastEventSeq: -1,
      })
      expect(store.listDreamSessionWatermarks('bot-malformed')).toHaveLength(0)

      // Zero legacy sessions re-enter, and both peer-ask sessions are excluded
      expect(collectNewDreamSessions(store, 'bot-legacy', wmMap)).toHaveLength(0)

      // Advance activity on exactly 1 legacy session (sess-legacy-10) -> only that 1 session is selected
      const targetSid = 'sess-legacy-10'
      const newActivityMs = baseMs + 2_000_000
      store.upsertManagedSession({
        sessionId: targetSid,
        botId: 'bot-legacy',
        chatId: 'oc_team_demo',
        routeKey: 'cli_demo:oc_team_demo:m_9',
        trigger: 'mention',
        createdAtMs: baseMs + 9_000,
        lastActivityMs: newActivityMs,
      })
      const candidates = collectNewDreamSessions(store, 'bot-legacy', wmMap)
      expect(candidates.map((c) => c.sessionId)).toEqual([targetSid])

      // Build a 1,900-event log for sess-legacy-10: legacy sentinel (-1) reads tail 1,600 events (seq 300..1899)
      const events1900: SessionEvent[] = []
      events1900.push(...makeTurnEvents(0, 'OLD_BEFORE_TAIL_WINDOW', 'OLD_REPLY'))
      for (let seq = 4; seq < 1896; seq += 1) {
        events1900.push({
          seq,
          time: baseMs + seq,
          type: 'tool/result',
          data: { name: 'noop', output: `fill-${seq}` },
        } as unknown as SessionEvent)
      }
      events1900.push(...makeTurnEvents(1896, 'NEW_TAIL_INTENT_42', 'NEW_TAIL_ANSWER_42'))
      expect(events1900).toHaveLength(1900)

      const bot = store.upsertBot({
        id: 'bot-legacy',
        name: 'LegacyBot',
        enabled: true,
        larkAppId: 'cli_legacy_demo',
        larkAppSecret: 'sec_legacy',
        defaultWorkingDir: workDir,
        experimental: {
          dreaming: { enabled: true, minNewSessions: 1, deepConsolidation: false },
          proactive: { remindersEnabled: false, autoCodeEnabled: false },
        },
      })
      const memory = new MemoryService(dataDir, store)
      const dreaming = new DreamingService({
        ctx: {
          logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
          sessions: {
            get: (id: string) =>
              id === targetSid
                ? ({ id, header: { cwd: workDir }, snapshotEvents: () => events1900 } as unknown as Session)
                : undefined,
          },
          get: () => undefined,
          agents: {
            create: vi.fn(async ({ sessionId }: { sessionId: string }) => ({
              agent: { session: { id: sessionId, header: { cwd: workDir, agentPreset: 'standard' } } },
              dispose: vi.fn(async () => {}),
            })),
          },
        } as unknown as Context,
        dataDir,
        store,
        memory,
        runtimes: {
          resolveAgentLaunch: vi.fn().mockResolvedValue({
            provider: 'mock',
            model: 'mock-model',
            mountPreset: vi.fn().mockResolvedValue(undefined),
          }),
        } as unknown as RuntimeCatalog,
        workspaces: {
          attachSession: vi.fn().mockResolvedValue(undefined),
          archiveSession: vi.fn().mockResolvedValue(undefined),
        } as unknown as WorkspaceGrouping,
        runTurn: vi.fn(async () => '已提炼新增增量。'),
      })

      const res = await dreaming.runForBot(bot.id, { force: false, now: new Date(newActivityMs + 1000) })
      expect(res.status).toBe('succeeded')
      expect(res.lastProcessedCount).toBe(1)

      // Exact watermark upgraded from sentinel -1 -> 1899
      const afterWm = new Map(
        store.listDreamSessionWatermarks(bot.id).map((w) => [w.sessionId, w]),
      )
      expect(afterWm.get(targetSid)).toMatchObject({
        botId: bot.id,
        sessionId: targetSid,
        lastActivityMs: newActivityMs,
        lastEventSeq: 1899,
      })
      // Next check yields 0 candidates
      expect(collectNewDreamSessions(store, bot.id, afterWm)).toHaveLength(0)

      // Deleting bot cascades deletion of dream_session_watermarks
      expect(store.deleteBot(bot.id)).toBe(true)
      expect(store.listDreamSessionWatermarks(bot.id)).toHaveLength(0)
    } finally {
      store.close()
    }
  })

  it('samples head 400 + tail 1,600 on both live memory and disk (with and without eventCount) and never consumes or advances across unclosed in-flight turns', async () => {
    const dataDir = makeTempDir('workmate-sample-')
    const workDir = makeTempDir('workmate-sample-work-')
    const store = new LarkBridgeStore(dataDir)
    try {
      const bot = store.upsertBot({
        id: 'bot-sample',
        name: 'SampleBot',
        enabled: true,
        larkAppId: 'cli_sample_demo',
        larkAppSecret: 'sec_sample',
        defaultWorkingDir: workDir,
      })

      // 1. Live memory path: 2,600 events cold session -> head 400 + tail 1,600; then incremental delta of 4 events
      const liveLog = makeSyntheticLongLog(2600, workDir)
      const liveEvents = [...liveLog.events]
      const liveSession = {
        sessionId: 'sess-live-long',
        botId: bot.id,
        chatId: 'oc_sample',
        routeKey: 'cli_sample_demo:oc_sample:live_1',
        trigger: 'mention',
        createdAtMs: 1_700_000_000_000,
        lastActivityMs: 1_700_000_100_000,
      }
      const liveCtx = {
        sessions: {
          get: (id: string) =>
            id === liveSession.sessionId
              ? ({ id, header: { cwd: workDir }, snapshotEvents: () => liveEvents } as unknown as Session)
              : undefined,
        },
        get: () => undefined,
      } as unknown as Context

      const coldBatch = await prepareDreamTranscriptBatch({
        ctx: liveCtx,
        store,
        bot,
        candidates: [liveSession],
        watermarks: new Map(),
        maxSessionsPerRun: 0,
        maxCharsPerSession: 8000,
        nowMs: 1_700_000_105_000,
      })
      expect(coldBatch.selected).toHaveLength(1)
      expect(coldBatch.selected[0]!.digest.markdown).toContain('HEAD_REQ_MARKER')
      expect(coldBatch.selected[0]!.digest.markdown).toContain('TAIL_ACK_MARKER')
      expect(coldBatch.selected[0]!.digest.markdown).not.toContain('MIDDLE_SKIP_MARKER')
      expect(coldBatch.selected[0]!.watermarkUpdates).toEqual([
        {
          botId: bot.id,
          sessionId: liveSession.sessionId,
          lastActivityMs: liveSession.lastActivityMs,
          lastEventSeq: 2599,
          updatedAtMs: 1_700_000_105_000,
        },
      ])

      // Append 4 new closed events (seq 2600..2603) and run incremental read from watermark 2599
      liveEvents.push(...makeTurnEvents(2600, 'DELTA_ONLY_INTENT', 'DELTA_ONLY_ANSWER'))
      const liveUpdated = { ...liveSession, lastActivityMs: 1_700_000_200_000 }
      const deltaBatch = await prepareDreamTranscriptBatch({
        ctx: liveCtx,
        store,
        bot,
        candidates: [liveUpdated],
        watermarks: new Map([[liveSession.sessionId, coldBatch.selected[0]!.watermarkUpdates[0]!]]),
        maxSessionsPerRun: 0,
        maxCharsPerSession: 8000,
        nowMs: 1_700_000_205_000,
      })
      expect(deltaBatch.selected).toHaveLength(1)
      expect(deltaBatch.selected[0]!.digest.markdown).toContain('DELTA_ONLY_INTENT')
      expect(deltaBatch.selected[0]!.digest.markdown).not.toContain('HEAD_REQ_MARKER')
      expect(deltaBatch.selected[0]!.watermarkUpdates[0]?.lastEventSeq).toBe(2603)

      // 2. Disk path WITHOUT eventCount (streaming head 400 + ring tail 1,600) AND WITH eventCount (2 ranged reads skipping middle)
      const diskLog = makeSyntheticLongLog(2600, workDir)
      const makeDiskCtx = (exposeEventCount: boolean) => {
        const readOffsets: Array<{ offset: number; limit: number }> = []
        const persistence = {
          stat: vi.fn(async () => (exposeEventCount ? { eventCount: diskLog.events.length } : {})),
          open: vi.fn(async () => ({
            header: { cwd: workDir },
            read: vi.fn(async (offset: number, limit: number) => {
              readOffsets.push({ offset, limit })
              return { events: diskLog.events.slice(offset, offset + limit) }
            }),
            close: vi.fn(async () => {}),
          }) as unknown as SessionHandle),
        } as unknown as SessionPersistence
        const ctx = {
          sessions: { get: () => undefined },
          get: (key: string) => (key === 'sessionPersistence' ? persistence : undefined),
        } as unknown as Context
        return { ctx, readOffsets }
      }

      const diskSession = {
        sessionId: 'sess-disk-long',
        botId: bot.id,
        chatId: 'oc_sample',
        routeKey: 'cli_sample_demo:oc_sample:disk_1',
        trigger: 'mention',
        createdAtMs: 1_700_000_000_000,
        lastActivityMs: 1_700_000_300_000,
      }

      const streamCase = makeDiskCtx(false)
      const streamBatch = await prepareDreamTranscriptBatch({
        ctx: streamCase.ctx,
        store,
        bot,
        candidates: [diskSession],
        watermarks: new Map(),
        maxSessionsPerRun: 0,
        maxCharsPerSession: 8000,
        nowMs: 1_700_000_305_000,
      })
      expect(streamBatch.selected).toHaveLength(1)
      expect(streamBatch.selected[0]!.digest.markdown).toContain('HEAD_REQ_MARKER')
      expect(streamBatch.selected[0]!.digest.markdown).toContain('TAIL_ACK_MARKER')
      expect(streamBatch.selected[0]!.watermarkUpdates[0]?.lastEventSeq).toBe(2599)

      const statCase = makeDiskCtx(true)
      const statBatch = await prepareDreamTranscriptBatch({
        ctx: statCase.ctx,
        store,
        bot,
        candidates: [diskSession],
        watermarks: new Map(),
        maxSessionsPerRun: 0,
        maxCharsPerSession: 8000,
        nowMs: 1_700_000_305_000,
      })
      expect(statBatch.selected).toHaveLength(1)
      expect(statBatch.selected[0]!.digest.markdown).toContain('HEAD_REQ_MARKER')
      expect(statBatch.selected[0]!.digest.markdown).toContain('TAIL_ACK_MARKER')
      expect(statBatch.selected[0]!.watermarkUpdates[0]?.lastEventSeq).toBe(2599)
      // Random ranged read jumped straight over middle gap [400..999]
      expect(statCase.readOffsets.some((r) => r.offset >= 400 && r.offset < 1000)).toBe(false)

      // 3. Anti-swallow guard for unclosed in-flight tail turn
      const inflightEvents: SessionEvent[] = [
        ...makeTurnEvents(0, 'CLOSED_TURN_1_REQ', 'CLOSED_TURN_1_ACK'),
        ...makeTurnEvents(4, 'INFLIGHT_TURN_2_REQ', 'INFLIGHT_TURN_2_PARTIAL', { unclosed: true }),
      ]
      const inflightSession = {
        sessionId: 'sess-inflight-tail',
        botId: bot.id,
        chatId: 'oc_sample',
        routeKey: 'cli_sample_demo:oc_sample:inflight_1',
        trigger: 'mention',
        createdAtMs: 1_700_000_000_000,
        lastActivityMs: 1_700_000_400_000,
      }
      const inflightCtx = {
        sessions: {
          get: (id: string) =>
            id === inflightSession.sessionId
              ? ({ id, header: { cwd: workDir }, snapshotEvents: () => inflightEvents } as unknown as Session)
              : undefined,
        },
        get: () => undefined,
      } as unknown as Context

      // Pass 1: consumes closed turn 1 only, truncates watermark at turn/end seq=3 and keeps lastActivityMs < ms.lastActivityMs
      const pass1 = await prepareDreamTranscriptBatch({
        ctx: inflightCtx,
        store,
        bot,
        candidates: [inflightSession],
        watermarks: new Map(),
        maxSessionsPerRun: 0,
        maxCharsPerSession: 8000,
        nowMs: 1_700_000_401_000,
      })
      expect(pass1.selected).toHaveLength(1)
      expect(pass1.selected[0]!.digest.markdown).toContain('CLOSED_TURN_1_REQ')
      expect(pass1.selected[0]!.digest.markdown).not.toContain('INFLIGHT_TURN_2_REQ')
      const wmAfterPass1 = pass1.selected[0]!.watermarkUpdates[0]!
      expect(wmAfterPass1.lastEventSeq).toBe(3)
      expect(wmAfterPass1.lastActivityMs).toBeLessThan(inflightSession.lastActivityMs)

      // Pass 2: turn 2 is STILL unclosed -> entire delta is inside unclosed turn -> skipped without advancing watermark
      const pass2 = await prepareDreamTranscriptBatch({
        ctx: inflightCtx,
        store,
        bot,
        candidates: [inflightSession],
        watermarks: new Map([[inflightSession.sessionId, wmAfterPass1]]),
        maxSessionsPerRun: 0,
        maxCharsPerSession: 8000,
        nowMs: 1_700_000_402_000,
      })
      expect(pass2.selected).toHaveLength(0)
      expect(pass2.skippedNoiseSessionIds).toHaveLength(0)
      expect(pass2.skippedWatermarkUpdates).toHaveLength(0)

      // Pass 3: turn 2 closes with turn/end at seq=7 -> picked up cleanly from offset 4 with zero loss
      inflightEvents.push({
        seq: 7,
        time: 1_700_000_405_000,
        type: 'turn/end',
        data: { turn: 2, reason: { kind: 'complete' } },
      } as unknown as SessionEvent)
      const pass3 = await prepareDreamTranscriptBatch({
        ctx: inflightCtx,
        store,
        bot,
        candidates: [inflightSession],
        watermarks: new Map([[inflightSession.sessionId, wmAfterPass1]]),
        maxSessionsPerRun: 0,
        maxCharsPerSession: 8000,
        nowMs: 1_700_000_406_000,
      })
      expect(pass3.selected).toHaveLength(1)
      expect(pass3.selected[0]!.digest.markdown).toContain('INFLIGHT_TURN_2_REQ')
      expect(pass3.selected[0]!.digest.markdown).not.toContain('CLOSED_TURN_1_REQ')
      expect(pass3.selected[0]!.watermarkUpdates[0]).toMatchObject({
        lastEventSeq: 7,
        lastActivityMs: inflightSession.lastActivityMs,
      })
    } finally {
      store.close()
    }
  })

  it('serializes 6 bots scheduled at 03:00 under reentrant ticks (max concurrent <= 1) and locks runForBot synchronously before prepare await', async () => {
    const dataDir = makeTempDir('workmate-serial-')
    const workDir = makeTempDir('workmate-serial-work-')
    const store = new LarkBridgeStore(dataDir)
    const memory = new MemoryService(dataDir, store)
    try {
      const botIds = Array.from({ length: 6 }, (_, i) => `bot-serial-${i + 1}`)
      for (const botId of botIds) {
        store.upsertBot({
          id: botId,
          name: `Bot ${botId}`,
          enabled: true,
          larkAppId: `cli_${botId}`,
          larkAppSecret: `sec_${botId}`,
          defaultWorkingDir: workDir,
          experimental: {
            dreaming: {
              enabled: true,
              scheduleTime: '03:00',
              minNewSessions: 1,
              deepConsolidation: false,
            },
            proactive: { remindersEnabled: false, autoCodeEnabled: false },
          },
        })
        store.upsertManagedSession({
          sessionId: `sess-${botId}`,
          botId,
          chatId: 'oc_serial',
          routeKey: `cli_${botId}:oc_serial:1`,
          trigger: 'mention',
          createdAtMs: 1_700_000_000_000,
          lastActivityMs: 1_700_000_010_000,
        })
      }

      let activeTurns = 0
      let maxConcurrent = 0
      const completedBots: string[] = []
      const eventsBySid = new Map<string, SessionEvent[]>(
        botIds.map((botId) => [`sess-${botId}`, makeTurnEvents(0, `需求 ${botId}`, `结论 ${botId}`)]),
      )

      const dreaming = new DreamingService({
        ctx: {
          logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
          sessions: {
            get: (id: string) =>
              eventsBySid.has(id)
                ? ({ id, header: { cwd: workDir }, snapshotEvents: () => eventsBySid.get(id)! } as unknown as Session)
                : undefined,
          },
          get: () => undefined,
          agents: {
            create: vi.fn(async ({ sessionId }: { sessionId: string }) => ({
              agent: { session: { id: sessionId, header: { cwd: workDir, agentPreset: 'standard' } } },
              dispose: vi.fn(async () => {}),
            })),
          },
        } as unknown as Context,
        dataDir,
        store,
        memory,
        runtimes: {
          resolveAgentLaunch: vi.fn().mockResolvedValue({
            provider: 'mock',
            model: 'mock-model',
            mountPreset: vi.fn().mockResolvedValue(undefined),
          }),
        } as unknown as RuntimeCatalog,
        workspaces: {
          attachSession: vi.fn().mockResolvedValue(undefined),
          archiveSession: vi.fn().mockResolvedValue(undefined),
        } as unknown as WorkspaceGrouping,
        runTurn: vi.fn(async (agent) => {
          activeTurns += 1
          maxConcurrent = Math.max(maxConcurrent, activeTurns)
          expect(dreaming.getActiveCount()).toBeLessThanOrEqual(1)
          await new Promise((r) => setTimeout(r, 15))
          const ctxInfo = dreaming.getDreamingIdentityContext(String(agent.session.id))
          if (ctxInfo) completedBots.push(ctxInfo.botId)
          activeTurns -= 1
          return '串行整理完成'
        }),
      })

      // Launch tick at 03:00 and bombard with overlapping reentrant ticks at 03:01, 03:02, 03:03
      const tick1 = dreaming.tick(new Date(2026, 11, 11, 3, 0, 0))
      await new Promise((r) => setTimeout(r, 5))
      await dreaming.tick(new Date(2026, 11, 11, 3, 1, 0))
      await dreaming.tick(new Date(2026, 11, 11, 3, 2, 0))
      await dreaming.tick(new Date(2026, 11, 11, 3, 3, 0))
      await tick1

      expect(maxConcurrent).toBe(1)
      expect(completedBots).toEqual(botIds)
      expect(dreaming.getActiveCount()).toBe(0)

      // 2. Synchronous lock before `await prepareDreamTranscriptBatch`:
      // Block persistence.open on bot-lock, fire two concurrent runForBot calls, 2nd must reject immediately.
      store.upsertBot({
        id: 'bot-lock',
        name: 'LockBot',
        enabled: true,
        larkAppId: 'cli_lock',
        larkAppSecret: 'sec_lock',
        defaultWorkingDir: workDir,
        experimental: {
          dreaming: { enabled: true, minNewSessions: 1, deepConsolidation: false },
          proactive: { remindersEnabled: false, autoCodeEnabled: false },
        },
      })
      store.upsertManagedSession({
        sessionId: 'sess-lock-disk',
        botId: 'bot-lock',
        chatId: 'oc_lock',
        routeKey: 'cli_lock:oc_lock:1',
        trigger: 'mention',
        createdAtMs: 1_700_000_000_000,
        lastActivityMs: 1_700_000_020_000,
      })

      let releaseOpen!: () => void
      let notifyOpenEntered!: () => void
      const openEntered = new Promise<void>((resolve) => {
        notifyOpenEntered = resolve
      })
      const blockingPersistence = {
        open: vi.fn(async () => {
          notifyOpenEntered()
          await new Promise<void>((r) => {
            releaseOpen = r
          })
          return {
            header: { cwd: workDir },
            read: vi.fn(async (offset: number) => ({
              events: offset === 0 ? makeTurnEvents(0, '同步锁测试', '同步锁确认') : [],
            })),
            close: vi.fn(async () => {}),
          } as unknown as SessionHandle
        }),
      } as unknown as SessionPersistence

      const lockDreaming = new DreamingService({
        ctx: {
          logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
          sessions: { get: () => undefined },
          get: (key: string) => (key === 'sessionPersistence' ? blockingPersistence : undefined),
          agents: {
            create: vi.fn(async ({ sessionId }: { sessionId: string }) => ({
              agent: { session: { id: sessionId, header: { cwd: workDir, agentPreset: 'standard' } } },
              dispose: vi.fn(async () => {}),
            })),
          },
        } as unknown as Context,
        dataDir,
        store,
        memory,
        runtimes: {
          resolveAgentLaunch: vi.fn().mockResolvedValue({
            provider: 'mock',
            model: 'mock-model',
            mountPreset: vi.fn().mockResolvedValue(undefined),
          }),
        } as unknown as RuntimeCatalog,
        workspaces: {
          attachSession: vi.fn().mockResolvedValue(undefined),
          archiveSession: vi.fn().mockResolvedValue(undefined),
        } as unknown as WorkspaceGrouping,
        runTurn: vi.fn(async () => '完成'),
      })

      const firstRun = lockDreaming.runForBot('bot-lock', { force: true })
      await openEntered
      // While 1st call is still suspended inside prepareDreamTranscriptBatch, 2nd call MUST fail immediately!
      await expect(lockDreaming.runForBot('bot-lock', { force: true })).rejects.toBeInstanceOf(
        DreamingAlreadyRunningError,
      )
      releaseOpen()
      const firstResult = await firstRun
      expect(firstResult.status).toBe('succeeded')
      expect(lockDreaming.getActiveCount()).toBe(0)
      await lockDreaming.stop()
    } finally {
      store.close()
    }
  }, 15_000)

  it('caches repoDiff per repository for 30 minutes to eliminate redundant git fetch calls', async () => {
    clearRepoDiffCache()
    const bareDir = makeTempDir('workmate-bare-')
    const cloneDir = makeTempDir('workmate-clone-')
    const pusherDir = makeTempDir('workmate-pusher-')
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Bot',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test Bot',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    }
    execFileSync('git', ['init', '--bare', bareDir], { env: gitEnv })
    execFileSync('git', ['clone', bareDir, pusherDir], { env: gitEnv })
    writeFileSync(join(pusherDir, 'README.md'), 'v1\n', 'utf8')
    execFileSync('git', ['add', 'README.md'], { cwd: pusherDir, env: gitEnv })
    execFileSync('git', ['commit', '-m', 'init v1'], { cwd: pusherDir, env: gitEnv })
    execFileSync('git', ['push', '-u', 'origin', 'HEAD:main'], { cwd: pusherDir, env: gitEnv })
    execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/main'], { cwd: bareDir, env: gitEnv })
    execFileSync('git', ['clone', bareDir, cloneDir], { env: gitEnv })

    const t0 = Date.now()
    const snap1 = await inspectRepoRemoteDiff(cloneDir, t0 - 86_400_000, { nowMs: t0 })
    expect(snap1).toBeDefined()
    expect(snap1?.fetchStatus).toBe('ok')
    expect(getRepoDiffCacheSize()).toBe(1)

    // Push a brand-new commit to bare origin after initial fetch
    writeFileSync(join(pusherDir, 'README.md'), 'v2\n', 'utf8')
    execFileSync('git', ['add', 'README.md'], { cwd: pusherDir, env: gitEnv })
    execFileSync('git', ['commit', '-m', 'update v2'], { cwd: pusherDir, env: gitEnv })
    execFileSync('git', ['push', 'origin', 'HEAD:main'], { cwd: pusherDir, env: gitEnv })

    // Within 30 minutes (t0 + 10m): hits cache without fetching -> still returns snap1.remoteHead & behindCount 0
    const snapCached = await inspectRepoRemoteDiff(cloneDir, t0 - 86_400_000, {
      nowMs: t0 + 10 * 60_000,
    })
    expect(snapCached?.remoteHead).toBe(snap1?.remoteHead)
    expect(snapCached?.behindCount).toBe(0)

    // After 30 minutes (t0 + TTL + 1s): cache expires -> executes git fetch and observes behindCount === 1
    const snapRefreshed = await inspectRepoRemoteDiff(cloneDir, t0 - 86_400_000, {
      nowMs: t0 + REPO_DIFF_CACHE_TTL_MS + 1_000,
    })
    expect(snapRefreshed?.remoteHead).not.toBe(snap1?.remoteHead)
    expect(snapRefreshed?.behindCount).toBe(1)
  }, 15_000)

  it('returns 202 Accepted on POST /bots/:id/dream, 409 on duplicate, cancels in-flight via /dream/cancel, persists Stage 1 failures to dream_sessions, and attributes all 3 stages in managed_sessions', async () => {
    const dataDir = makeTempDir('workmate-api-2a-')
    const workDir = makeTempDir('workmate-api-2a-work-')
    const store = new LarkBridgeStore(dataDir)
    const memory = new MemoryService(dataDir, store)
    try {
      store.upsertBot({
        id: 'bot-async',
        name: 'AsyncBot',
        enabled: true,
        larkAppId: 'cli_async',
        larkAppSecret: 'sec_async',
        defaultWorkingDir: workDir,
        experimental: {
          dreaming: { enabled: true, minNewSessions: 1, deepConsolidation: true },
          proactive: { remindersEnabled: true, autoCodeEnabled: false },
        },
      })
      store.upsertManagedSession({
        sessionId: 'sess-async-src-1',
        botId: 'bot-async',
        chatId: 'oc_async',
        routeKey: 'cli_async:oc_async:1',
        trigger: 'mention',
        createdAtMs: 1_700_000_000_000,
        lastActivityMs: 1_700_000_010_000,
      })

      const agentCancelSpies: Array<ReturnType<typeof vi.fn>> = []
      let runMode: 'hang_until_cancel' | 'fail_stage1' | 'succeed_all' = 'hang_until_cancel'
      let turnEnteredResolve: (() => void) | undefined
      let turnEntered = new Promise<void>((r) => {
        turnEnteredResolve = r
      })

      const fakeCtx = {
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        sessions: {
          get: (id: string) =>
            id === 'sess-async-src-1'
              ? ({
                  id,
                  header: { cwd: workDir },
                  snapshotEvents: () => makeTurnEvents(0, '异步取消测试需求', '异步取消测试回复'),
                } as unknown as Session)
              : undefined,
        },
        get: () => undefined,
        agents: {
          create: vi.fn(async ({ sessionId }: { sessionId: string }) => {
            const cancelSpy = vi.fn()
            agentCancelSpies.push(cancelSpy)
            return {
              agent: {
                session: { id: sessionId, header: { cwd: workDir, agentPreset: 'standard' } },
                cancel: cancelSpy,
              },
              dispose: vi.fn(async () => {}),
            }
          }),
        },
      } as unknown as Context

      const dreaming = new DreamingService({
        ctx: fakeCtx,
        dataDir,
        store,
        memory,
        runtimes: {
          resolveAgentLaunch: vi.fn().mockResolvedValue({
            provider: 'mock',
            model: 'mock-model',
            mountPreset: vi.fn().mockResolvedValue(undefined),
          }),
        } as unknown as RuntimeCatalog,
        workspaces: {
          attachSession: vi.fn().mockResolvedValue(undefined),
          archiveSession: vi.fn().mockResolvedValue(undefined),
        } as unknown as WorkspaceGrouping,
        runTurn: vi.fn(async (_agent, _content, opts) => {
          turnEnteredResolve?.()
          if (runMode === 'hang_until_cancel') {
            return await new Promise<string>((_resolve, reject) => {
              const onAbort = () => reject(new TurnAbortedError('user', 'aborted by cancelSignal'))
              if (opts?.cancelSignal?.aborted) {
                onAbort()
                return
              }
              opts?.cancelSignal?.addEventListener('abort', onAbort, { once: true })
            })
          }
          if (runMode === 'fail_stage1') {
            throw new Error('stage1 upstream 500')
          }
          return '阶段完成总结'
        }),
      })

      const cliAuth = ensureCliAuthEndpoint(dataDir, 'http://127.0.0.1:3999')
      const manager = {
        store,
        dreaming,
        cliAuth,
        listBotStatuses: () => [],
        listArchivedSessionIds: () => [],
        sessionWebUrl: (sid: string) => `http://127.0.0.1:3999/#session=${sid}`,
      } as unknown as LarkBridgeManager
      const admitter: ConnectionAdmitter = { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }
      const handler = createLarkHttpHandler(fakeCtx, admitter, manager)

      dreaming.pauseDispatch()
      for (const wait of [false, true]) {
        const paused = await invokeHandler(handler, {
          method: 'POST',
          url: '/api/workmate/bots/bot-async/dream',
          body: { force: true, wait },
        })
        expect(paused.status).toBe(503)
        expect(paused.json).toMatchObject({ ok: false, error: 'dreaming_service_unavailable' })
      }
      expect(dreaming.getActiveCount()).toBe(0)
      expect(store.getDreamState('bot-async')).toBeUndefined()
      dreaming.resumeDispatch()

      // 1. Default POST /bots/:id/dream -> 202 Accepted + running dreamState
      const startRes = await invokeHandler(handler, {
        method: 'POST',
        url: '/api/workmate/bots/bot-async/dream',
        body: { force: true },
      })
      expect(startRes.status).toBe(202)
      expect(startRes.json).toMatchObject({
        ok: true,
        accepted: true,
        dreamState: { botId: 'bot-async', status: 'running' },
      })

      // 2. Duplicate trigger while running -> 409 Conflict
      const dupRes = await invokeHandler(handler, {
        method: 'POST',
        url: '/api/workmate/bots/bot-async/dream',
        body: { force: true },
      })
      expect(dupRes.status).toBe(409)
      expect(dupRes.json).toMatchObject({
        ok: false,
        error: 'dreaming_already_running',
      })

      await turnEntered

      // 3. Cancel in-flight Dreaming via POST /bots/:id/dream/cancel
      const cancelRes = await invokeHandler(handler, {
        method: 'POST',
        url: '/api/workmate/bots/bot-async/dream/cancel',
      })
      expect(cancelRes.status).toBe(200)
      expect(cancelRes.json).toMatchObject({
        ok: true,
        cancelled: true,
        dreamState: { status: 'failed', lastSummary: '整理已取消' },
      })
      expect(agentCancelSpies[0]).toHaveBeenCalledTimes(1)

      await vi.waitFor(() => {
        expect(dreaming.getActiveCount()).toBe(0)
      })
      const cancelledSessions = store.listDreamSessions('bot-async')
      expect(cancelledSessions.length).toBeGreaterThanOrEqual(1)
      expect(cancelledSessions[0]).toMatchObject({
        status: 'failed',
        outcome: 'failed',
        summary: '已手动取消',
      })

      // Cancel when idle returns cancelled: false cleanly
      const cancelIdleRes = await invokeHandler(handler, {
        method: 'POST',
        url: '/api/workmate/bots/bot-async/dream/cancel',
      })
      expect(cancelIdleRes.status).toBe(200)
      expect(cancelIdleRes.json).toMatchObject({ ok: true, cancelled: false })

      // 4. Stage 1 failure when deepConsolidation=true (createdMainSession === false) MUST still write dream_sessions
      runMode = 'fail_stage1'
      const stage1FailRes = await invokeHandler(handler, {
        method: 'POST',
        url: '/api/workmate/bots/bot-async/dream',
        body: { force: true, wait: true },
      })
      expect(stage1FailRes.status).toBe(200)
      expect(stage1FailRes.json).toMatchObject({
        ok: true,
        accepted: false,
        dreamState: { status: 'failed' },
      })
      const failedDreamRow = store.listDreamSessions('bot-async')[0]
      expect(failedDreamRow).toMatchObject({
        botId: 'bot-async',
        status: 'failed',
        outcome: 'failed',
        summary: 'stage1 upstream 500',
      })

      // 4b. Pre-stage launch error (resolveAgentLaunch rejects) MUST also persist failed dream_sessions entry
      // with synthetic `dream-nosession-*` ID, clear stale `lastSessionId`, and omit `sessionUrl` in HTTP responses.
      store.upsertDreamState({
        botId: 'bot-async',
        status: 'succeeded',
        lastDreamAtMs: 1_700_000_000_000,
        lastCheckedDateKey: '2026-12-09',
        lastSessionId: 'session-stale-before-launch-fail',
        processedSessionIds: [],
      })
      const launchFailCountBefore = store.listDreamSessions('bot-async').length
      const resolveAgentLaunchMock = (
        dreaming as unknown as { host: { runtimes: { resolveAgentLaunch: ReturnType<typeof vi.fn> } } }
      ).host.runtimes.resolveAgentLaunch
      resolveAgentLaunchMock.mockRejectedValueOnce(new Error('missing runtime credentials'))
      const launchFailState = await dreaming.runForBot('bot-async', { force: true })
      expect(launchFailState.status).toBe('failed')
      expect(launchFailState.lastSessionId).toBeUndefined()
      expect(store.getDreamState('bot-async')?.lastSessionId).toBeUndefined()
      const sessionsAfterLaunchFail = store.listDreamSessions('bot-async')
      expect(sessionsAfterLaunchFail).toHaveLength(launchFailCountBefore + 1)
      expect(sessionsAfterLaunchFail[0]).toMatchObject({
        botId: 'bot-async',
        status: 'failed',
        outcome: 'failed',
        summary: 'missing runtime credentials',
      })
      expect(sessionsAfterLaunchFail[0]!.sessionId.startsWith(DREAM_NO_SESSION_PREFIX)).toBe(true)
      expect(isSyntheticDreamRecordId(sessionsAfterLaunchFail[0]!.sessionId)).toBe(true)
      const launchFailAudit = store
        .listEvents(20)
        .find((ev) => ev.botId === 'bot-async' && ev.summary.includes('missing runtime credentials'))
      expect(launchFailAudit?.sessionId).toBeUndefined()

      // Verify /dream-sessions and /bindings omit sessionUrl for synthetic dream-nosession-* entries
      // while keeping sessionUrl for real stage-session entries.
      const dreamSessionsApiRes = await invokeHandler(handler, {
        method: 'GET',
        url: '/api/workmate/dream-sessions?botId=bot-async',
      })
      expect(dreamSessionsApiRes.status).toBe(200)
      const apiDreamRows = dreamSessionsApiRes.json.dreamSessions as Array<{
        sessionId: string
        sessionUrl?: string
      }>
      const syntheticApiRow = apiDreamRows.find((r) => r.sessionId === sessionsAfterLaunchFail[0]!.sessionId)
      const realApiRow = apiDreamRows.find((r) => r.sessionId === failedDreamRow!.sessionId)
      expect(syntheticApiRow).toBeDefined()
      expect('sessionUrl' in syntheticApiRow!).toBe(false)
      expect(realApiRow?.sessionUrl).toContain(failedDreamRow!.sessionId)

      const bindingsApiRes = await invokeHandler(handler, {
        method: 'GET',
        url: '/api/workmate/bindings',
      })
      expect(bindingsApiRes.status).toBe(200)
      const bindingDreamRows = bindingsApiRes.json.dreamSessions as Array<{
        sessionId: string
        sessionUrl?: string
      }>
      const syntheticBindingRow = bindingDreamRows.find(
        (r) => r.sessionId === sessionsAfterLaunchFail[0]!.sessionId,
      )
      expect(syntheticBindingRow).toBeDefined()
      expect('sessionUrl' in syntheticBindingRow!).toBe(false)

      // 5. Full 3-stage run (Stage 1 ingest + Stage 2 deep_consolidate + Stage 3 proactive_audit):
      // ALL 3 stage sessionIds MUST be registered in managed_sessions(trigger='dreaming') and archived.
      memory.upsert({
        botId: 'bot-async',
        scope: 'bot',
        type: 'project',
        title: '测试存量记忆',
        content: '用于触发 Stage 2 深度验真。',
      })
      runMode = 'succeed_all'
      const okRes = await invokeHandler(handler, {
        method: 'POST',
        url: '/api/workmate/bots/bot-async/dream',
        body: { force: true, wait: true },
      })
      expect(okRes.status).toBe(200)
      const okState = okRes.json.dreamState as {
        status: string
        proactiveStats?: { stageSessions?: Array<{ stage: string; sessionId: string }> }
      }
      expect(okState.status).toBe('succeeded')
      const stageSessions = okState.proactiveStats?.stageSessions ?? []
      expect(stageSessions.map((s) => s.stage)).toEqual([
        'ingest',
        'deep_consolidate',
        'proactive_audit',
      ])
      for (const stage of stageSessions) {
        const managed = store.getManagedSession(stage.sessionId)
        expect(managed, `managed_sessions for ${stage.stage} (${stage.sessionId})`).toMatchObject({
          sessionId: stage.sessionId,
          botId: 'bot-async',
          chatId: 'dream:internal',
          routeKey: 'dream:bot-async',
          trigger: 'dreaming',
        })
        expect(managed?.archivedAtMs).toBeGreaterThan(0)
      }

      // 6. CLI `workmate bot dream <botId>` supports default async, `--wait`, and `--cancel`
      const { handleBotCommand } = (await import(
        '../../cli/bin/commands/bot-command.mjs'
      )) as {
        handleBotCommand: (args: {
          endpoint: { url: string; token: string }
          positionals: string[]
          flags: Record<string, unknown>
          apiRequest: ReturnType<typeof vi.fn>
          adminHeaders: () => Record<string, string>
          printJson: (v: unknown) => void
          readPipedStdin: () => Promise<string>
        }) => Promise<void>
      }
      const cliCalls: Array<{ method: string; path: string; body: unknown }> = []
      const apiRequest = vi.fn(async (_ep: unknown, method: string, path: string, body?: unknown) => {
        cliCalls.push({ method, path, body })
        return { ok: true }
      })
      const printed: unknown[] = []
      const baseCliArgs = {
        endpoint: { url: 'http://127.0.0.1:3999', token: 'tok' },
        apiRequest,
        adminHeaders: () => ({}),
        printJson: (v: unknown) => printed.push(v),
        readPipedStdin: async () => '',
      }
      await handleBotCommand({ ...baseCliArgs, positionals: ['bot', 'dream', 'bot-async'], flags: {} })
      await handleBotCommand({
        ...baseCliArgs,
        positionals: ['bot', 'dream', 'bot-async'],
        flags: { wait: true },
      })
      await handleBotCommand({
        ...baseCliArgs,
        positionals: ['bot', 'dream', 'bot-async'],
        flags: { cancel: true },
      })
      expect(cliCalls).toEqual([
        { method: 'POST', path: '/bots/bot-async/dream', body: { force: true } },
        { method: 'POST', path: '/bots/bot-async/dream', body: { force: true, wait: true } },
        { method: 'POST', path: '/bots/bot-async/dream/cancel', body: undefined },
      ])
    } finally {
      store.close()
    }
  })

  it('clears stale lastSessionId on start/pre-execution cancel, populates lastCheckedDateKey, and omits sessionUrl for synthetic records', async () => {
    const dataDir = makeTempDir('workmate-precancel-')
    const workDir = makeTempDir('workmate-precancel-work-')
    const store = new LarkBridgeStore(dataDir)
    const memory = new MemoryService(dataDir, store)
    try {
      store.upsertBot({
        id: 'bot-precancel',
        name: 'PreCancelBot',
        enabled: true,
        larkAppId: 'cli_precancel_demo',
        larkAppSecret: 'sec_precancel',
        defaultWorkingDir: workDir,
        experimental: {
          dreaming: {
            enabled: true,
            minNewSessions: 1,
            deepConsolidation: true,
          },
          proactive: { remindersEnabled: false, autoCodeEnabled: false },
        },
      })
      store.upsertManagedSession({
        sessionId: 'sess-disk-slow',
        botId: 'bot-precancel',
        chatId: 'oc_precancel',
        routeKey: 'cli_precancel_demo:oc_precancel:1',
        trigger: 'mention',
        createdAtMs: 1_700_000_000_000,
        lastActivityMs: 1_700_000_020_000,
      })
      // Seed a prior succeeded run with historical lastSessionId and NO lastCheckedDateKey
      store.upsertDreamState({
        botId: 'bot-precancel',
        status: 'succeeded',
        lastDreamAtMs: Date.parse('2026-12-08T03:00:00+08:00'),
        lastSessionId: 'session-stale-previous-run',
        lastSummary: '已整理 2 个会话',
        processedSessionIds: ['sess-older'],
      })

      let openEnteredResolve: (() => void) | undefined
      const openEntered = new Promise<void>((resolve) => {
        openEnteredResolve = resolve
      })
      let releaseOpen: (() => void) | undefined
      const openGate = new Promise<void>((resolve) => {
        releaseOpen = resolve
      })

      const persistence = {
        stat: vi.fn(async () => ({})),
        open: vi.fn(async () => {
          openEnteredResolve?.()
          await openGate
          return {
            header: { cwd: workDir },
            read: vi.fn(async () => ({ events: [] })),
            close: vi.fn(async () => {}),
          } as unknown as SessionHandle
        }),
      } as unknown as SessionPersistence

      const fakeCtx = {
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        sessions: { get: () => undefined },
        get: (key: string) => (key === 'sessionPersistence' ? persistence : undefined),
        agents: { create: vi.fn() },
      } as unknown as Context

      const dreaming = new DreamingService({
        ctx: fakeCtx,
        dataDir,
        store,
        memory,
        runtimes: {
          resolveAgentLaunch: vi.fn(),
        } as unknown as RuntimeCatalog,
        workspaces: {
          attachSession: vi.fn(),
          archiveSession: vi.fn(),
        } as unknown as WorkspaceGrouping,
        runTurn: vi.fn(),
      })

      const cliAuth = ensureCliAuthEndpoint(dataDir, 'http://127.0.0.1:3999')
      const manager = {
        store,
        dreaming,
        cliAuth,
        listBotStatuses: () => [],
        listArchivedSessionIds: () => [],
        sessionWebUrl: (sid: string) => `http://127.0.0.1:3999/#session=${sid}`,
      } as unknown as LarkBridgeManager
      const admitter: ConnectionAdmitter = { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }
      const handler = createLarkHttpHandler(fakeCtx, admitter, manager)

      // 1. Async start MUST clear stale `lastSessionId` immediately when marking `running`
      const startResult = dreaming.startForBot('bot-precancel', { force: true })
      expect(startResult.accepted).toBe(true)
      expect(startResult.dreamState.status).toBe('running')
      expect(startResult.dreamState.lastSessionId).toBeUndefined()
      expect(startResult.dreamState.lastCheckedDateKey).toMatch(/^\d{4}-\d{2}-\d{2}$/)

      await openEntered

      // Strip lastCheckedDateKey in DB to also verify cancelForBot's fallback dateKey write
      store.upsertDreamState({
        botId: 'bot-precancel',
        status: 'running',
        lastDreamAtMs: Date.parse('2026-12-08T03:00:00+08:00'),
        processedSessionIds: ['sess-older'],
      })

      // 2. Cancel BEFORE prepareDreamTranscriptBatch finishes
      const cancelResult = dreaming.cancelForBot('bot-precancel')
      expect(cancelResult.cancelled).toBe(true)
      expect(cancelResult.dreamState?.status).toBe('failed')
      expect(cancelResult.dreamState?.lastSummary).toBe('整理已取消')
      expect(cancelResult.dreamState?.lastSessionId).toBeUndefined()
      expect(cancelResult.dreamState?.lastCheckedDateKey).toMatch(/^\d{4}-\d{2}-\d{2}$/)

      // Let transcript preparation finish and reach recordPreExecutionCancelled
      releaseOpen?.()
      await vi.waitFor(() => {
        expect(dreaming.getActiveCount()).toBe(0)
      })

      // 3. Stored dreamState must NOT resurrect stale lastSessionId or write synthetic record ID
      const finalState = store.getDreamState('bot-precancel')
      expect(finalState?.status).toBe('failed')
      expect(finalState?.lastSummary).toBe('整理已取消')
      expect(finalState?.lastSessionId).toBeUndefined()
      expect(finalState?.lastCheckedDateKey).toMatch(/^\d{4}-\d{2}-\d{2}$/)

      // 4. Stored dream_sessions entry uses `dream-nosession-*` and HTTP API omits `sessionUrl`
      const storedRows = store.listDreamSessions('bot-precancel')
      expect(storedRows).toHaveLength(1)
      expect(storedRows[0]!.sessionId.startsWith(DREAM_NO_SESSION_PREFIX)).toBe(true)
      expect(storedRows[0]).toMatchObject({ status: 'failed', outcome: 'failed', summary: '已手动取消' })

      const cancelAudit = store
        .listEvents(10)
        .find((ev) => ev.botId === 'bot-precancel' && ev.summary === 'Dreaming 已手动取消')
      expect(cancelAudit?.sessionId).toBeUndefined()

      const sessionsRes = await invokeHandler(handler, {
        method: 'GET',
        url: '/api/workmate/dream-sessions?botId=bot-precancel',
      })
      expect(sessionsRes.status).toBe(200)
      const rows = sessionsRes.json.dreamSessions as Array<{ sessionId: string; sessionUrl?: string }>
      expect(rows).toHaveLength(1)
      expect('sessionUrl' in rows[0]!).toBe(false)

      const bindingsRes = await invokeHandler(handler, {
        method: 'GET',
        url: '/api/workmate/bindings',
      })
      expect(bindingsRes.status).toBe(200)
      const bRows = bindingsRes.json.dreamSessions as Array<{ sessionId: string; sessionUrl?: string }>
      expect(bRows).toHaveLength(1)
      expect('sessionUrl' in bRows[0]!).toBe(false)
    } finally {
      store.close()
    }
  })

  it('enqueues staggered 03:20/03:40/04:00 bots during a long 03:00 run without starvation and drains in targetMins order with max concurrency <= 1', async () => {
    const dataDir = makeTempDir('workmate-stagger-')
    const workDir = makeTempDir('workmate-stagger-work-')
    const store = new LarkBridgeStore(dataDir)
    const memory = new MemoryService(dataDir, store)
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date(2026, 11, 12, 3, 0, 0))

      // Register out of scheduleTime order (04:00 before 03:20/03:40) to verify targetMins ASC ordering.
      const specs = [
        { id: 'bot-a', scheduleTime: '03:00' },
        { id: 'bot-d', scheduleTime: '04:00' },
        { id: 'bot-b', scheduleTime: '03:20' },
        { id: 'bot-c', scheduleTime: '03:40' },
      ] as const
      const eventsBySid = new Map<string, SessionEvent[]>()
      for (const spec of specs) {
        store.upsertBot({
          id: spec.id,
          name: `Bot ${spec.id}`,
          enabled: true,
          larkAppId: `cli_${spec.id}`,
          larkAppSecret: `sec_${spec.id}`,
          defaultWorkingDir: workDir,
          experimental: {
            dreaming: {
              enabled: true,
              scheduleTime: spec.scheduleTime,
              minNewSessions: 1,
              deepConsolidation: false,
            },
            proactive: { remindersEnabled: false, autoCodeEnabled: false },
          },
        })
        store.upsertManagedSession({
          sessionId: `sess-${spec.id}`,
          botId: spec.id,
          chatId: 'oc_stagger',
          routeKey: `cli_${spec.id}:oc_stagger:1`,
          trigger: 'mention',
          createdAtMs: 1_700_000_000_000,
          lastActivityMs: 1_700_000_010_000,
        })
        eventsBySid.set(`sess-${spec.id}`, makeTurnEvents(0, `需求 ${spec.id}`, `结论 ${spec.id}`))
      }

      const entered = new Map<string, () => void>()
      const enteredPromises = new Map<string, Promise<void>>()
      const releaseGates = new Map<string, () => void>()
      const gatePromises = new Map<string, Promise<void>>()
      for (const spec of specs) {
        enteredPromises.set(
          spec.id,
          new Promise<void>((resolve) => {
            entered.set(spec.id, resolve)
          }),
        )
        gatePromises.set(
          spec.id,
          new Promise<void>((resolve) => {
            releaseGates.set(spec.id, resolve)
          }),
        )
      }

      let activeTurns = 0
      let maxConcurrent = 0
      const startedOrder: string[] = []
      const dreaming = new DreamingService({
        ctx: {
          logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
          sessions: {
            get: (id: string) =>
              eventsBySid.has(id)
                ? ({ id, header: { cwd: workDir }, snapshotEvents: () => eventsBySid.get(id)! } as unknown as Session)
                : undefined,
          },
          get: () => undefined,
          agents: {
            create: vi.fn(async ({ sessionId }: { sessionId: string }) => ({
              agent: { session: { id: sessionId, header: { cwd: workDir, agentPreset: 'standard' } } },
              dispose: vi.fn(async () => {}),
            })),
          },
        } as unknown as Context,
        dataDir,
        store,
        memory,
        runtimes: {
          resolveAgentLaunch: vi.fn().mockResolvedValue({
            provider: 'mock',
            model: 'mock-model',
            mountPreset: vi.fn().mockResolvedValue(undefined),
          }),
        } as unknown as RuntimeCatalog,
        workspaces: {
          attachSession: vi.fn().mockResolvedValue(undefined),
          archiveSession: vi.fn().mockResolvedValue(undefined),
        } as unknown as WorkspaceGrouping,
        runTurn: vi.fn(async (agent) => {
          const ctxInfo = dreaming.getDreamingIdentityContext(String(agent.session.id))
          const botId = ctxInfo!.botId
          activeTurns += 1
          maxConcurrent = Math.max(maxConcurrent, activeTurns)
          startedOrder.push(botId)
          entered.get(botId)?.()
          await gatePromises.get(botId)
          activeTurns -= 1
          return `完成 ${botId}`
        }),
      })

      // 03:00 tick starts bot-a and blocks inside runTurn
      const tick0300 = dreaming.tick()
      await enteredPromises.get('bot-a')

      // Staggered ticks at 03:20, 03:40, 04:00 must return immediately after enqueueing (non-blocking)
      vi.setSystemTime(new Date(2026, 11, 12, 3, 20, 0))
      await dreaming.tick()
      vi.setSystemTime(new Date(2026, 11, 12, 3, 40, 0))
      await dreaming.tick()
      vi.setSystemTime(new Date(2026, 11, 12, 4, 0, 0))
      await dreaming.tick()

      expect(startedOrder).toEqual(['bot-a'])

      // Advance well past all 30-minute windows (05:25), then release bot-a -> bot-b -> bot-c -> bot-d
      vi.setSystemTime(new Date(2026, 11, 12, 5, 25, 0))
      releaseGates.get('bot-a')!()
      await enteredPromises.get('bot-b')
      releaseGates.get('bot-b')!()
      await enteredPromises.get('bot-c')
      releaseGates.get('bot-c')!()
      await enteredPromises.get('bot-d')
      releaseGates.get('bot-d')!()
      await tick0300

      expect(maxConcurrent).toBe(1)
      expect(startedOrder).toEqual(['bot-a', 'bot-b', 'bot-c', 'bot-d'])
      for (const spec of specs) {
        expect(store.getDreamState(spec.id)).toMatchObject({
          status: 'succeeded',
          lastCheckedDateKey: '2026-12-12',
        })
      }
      await dreaming.stop()
    } finally {
      vi.useRealTimers()
      store.close()
    }
  })

  it('records fresh per-bot lastDreamAtMs timestamps instead of freezing all queued bots at the initial tick time', async () => {
    const dataDir = makeTempDir('workmate-ts-')
    const workDir = makeTempDir('workmate-ts-work-')
    const store = new LarkBridgeStore(dataDir)
    const memory = new MemoryService(dataDir, store)
    vi.useFakeTimers()
    try {
      const t0300 = new Date(2026, 11, 12, 3, 0, 0)
      const t0356 = new Date(2026, 11, 12, 3, 56, 0)
      vi.setSystemTime(t0300)

      const botIds = ['bot-ts-1', 'bot-ts-2'] as const
      const eventsBySid = new Map<string, SessionEvent[]>()
      for (const botId of botIds) {
        store.upsertBot({
          id: botId,
          name: `Bot ${botId}`,
          enabled: true,
          larkAppId: `cli_${botId}`,
          larkAppSecret: `sec_${botId}`,
          defaultWorkingDir: workDir,
          experimental: {
            dreaming: {
              enabled: true,
              scheduleTime: '03:00',
              minNewSessions: 1,
              deepConsolidation: false,
            },
            proactive: { remindersEnabled: false, autoCodeEnabled: false },
          },
        })
        store.upsertManagedSession({
          sessionId: `sess-${botId}`,
          botId,
          chatId: 'oc_ts',
          routeKey: `cli_${botId}:oc_ts:1`,
          trigger: 'mention',
          createdAtMs: 1_700_000_000_000,
          lastActivityMs: 1_700_000_010_000,
        })
        eventsBySid.set(`sess-${botId}`, makeTurnEvents(0, `需求 ${botId}`, `结论 ${botId}`))
      }

      let notifyBot1Entered!: () => void
      const bot1Entered = new Promise<void>((r) => {
        notifyBot1Entered = r
      })
      let releaseBot1!: () => void
      const bot1Gate = new Promise<void>((r) => {
        releaseBot1 = r
      })

      const dreaming = new DreamingService({
        ctx: {
          logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
          sessions: {
            get: (id: string) =>
              eventsBySid.has(id)
                ? ({ id, header: { cwd: workDir }, snapshotEvents: () => eventsBySid.get(id)! } as unknown as Session)
                : undefined,
          },
          get: () => undefined,
          agents: {
            create: vi.fn(async ({ sessionId }: { sessionId: string }) => ({
              agent: { session: { id: sessionId, header: { cwd: workDir, agentPreset: 'standard' } } },
              dispose: vi.fn(async () => {}),
            })),
          },
        } as unknown as Context,
        dataDir,
        store,
        memory,
        runtimes: {
          resolveAgentLaunch: vi.fn().mockResolvedValue({
            provider: 'mock',
            model: 'mock-model',
            mountPreset: vi.fn().mockResolvedValue(undefined),
          }),
        } as unknown as RuntimeCatalog,
        workspaces: {
          attachSession: vi.fn().mockResolvedValue(undefined),
          archiveSession: vi.fn().mockResolvedValue(undefined),
        } as unknown as WorkspaceGrouping,
        runTurn: vi.fn(async (agent) => {
          const botId = dreaming.getDreamingIdentityContext(String(agent.session.id))?.botId
          if (botId === 'bot-ts-1') {
            notifyBot1Entered()
            await bot1Gate
          }
          return 'ok'
        }),
      })

      const tickPromise = dreaming.tick()
      await bot1Entered
      // Simulate bot-ts-1 taking 56 minutes before bot-ts-2 dequeues
      vi.setSystemTime(t0356)
      releaseBot1()
      await tickPromise

      expect(store.getDreamState('bot-ts-1')?.lastDreamAtMs).toBe(t0300.getTime())
      expect(store.getDreamState('bot-ts-2')?.lastDreamAtMs).toBe(t0356.getTime())
      await dreaming.stop()
    } finally {
      vi.useRealTimers()
      store.close()
    }
  })

  it('drops stale cross-day queued bots, skips bots disabled while queued, and halts queued bots on pauseDispatch() or stop()', async () => {
    const runScenario = async (mode: 'pause' | 'stop' | 'cross-day' | 'disabled') => {
      const dataDir = makeTempDir(`workmate-guard-${mode}-`)
      const workDir = makeTempDir(`workmate-guard-work-${mode}-`)
      const store = new LarkBridgeStore(dataDir)
      const memory = new MemoryService(dataDir, store)
      vi.useFakeTimers()
      try {
        vi.setSystemTime(new Date(2026, 11, 12, 3, 0, 0))
        const botIds = ['bot-g-1', 'bot-g-2'] as const
        const eventsBySid = new Map<string, SessionEvent[]>()
        for (const botId of botIds) {
          store.upsertBot({
            id: botId,
            name: `Bot ${botId}`,
            enabled: true,
            larkAppId: `cli_${botId}`,
            larkAppSecret: `sec_${botId}`,
            defaultWorkingDir: workDir,
            experimental: {
              dreaming: {
                enabled: true,
                scheduleTime: '03:00',
                minNewSessions: 1,
                deepConsolidation: false,
              },
              proactive: { remindersEnabled: false, autoCodeEnabled: false },
            },
          })
          store.upsertManagedSession({
            sessionId: `sess-${botId}`,
            botId,
            chatId: 'oc_guard',
            routeKey: `cli_${botId}:oc_guard:1`,
            trigger: 'mention',
            createdAtMs: 1_700_000_000_000,
            lastActivityMs: 1_700_000_010_000,
          })
          eventsBySid.set(`sess-${botId}`, makeTurnEvents(0, `需求 ${botId}`, `结论 ${botId}`))
        }

        let notifyFirstEntered!: () => void
        const firstEntered = new Promise<void>((r) => {
          notifyFirstEntered = r
        })
        let releaseFirst!: () => void
        const firstGate = new Promise<void>((r) => {
          releaseFirst = r
        })
        const ranBots: string[] = []

        const dreaming = new DreamingService({
          ctx: {
            logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
            sessions: {
              get: (id: string) =>
                eventsBySid.has(id)
                  ? ({ id, header: { cwd: workDir }, snapshotEvents: () => eventsBySid.get(id)! } as unknown as Session)
                  : undefined,
            },
            get: () => undefined,
            agents: {
              create: vi.fn(async ({ sessionId }: { sessionId: string }) => ({
                agent: { session: { id: sessionId, header: { cwd: workDir, agentPreset: 'standard' } } },
                dispose: vi.fn(async () => {}),
              })),
            },
          } as unknown as Context,
          dataDir,
          store,
          memory,
          runtimes: {
            resolveAgentLaunch: vi.fn().mockResolvedValue({
              provider: 'mock',
              model: 'mock-model',
              mountPreset: vi.fn().mockResolvedValue(undefined),
            }),
          } as unknown as RuntimeCatalog,
          workspaces: {
            attachSession: vi.fn().mockResolvedValue(undefined),
            archiveSession: vi.fn().mockResolvedValue(undefined),
          } as unknown as WorkspaceGrouping,
          runTurn: vi.fn(async (agent) => {
            const botId = dreaming.getDreamingIdentityContext(String(agent.session.id))!.botId
            ranBots.push(botId)
            if (botId === 'bot-g-1') {
              notifyFirstEntered()
              await firstGate
            }
            return 'ok'
          }),
        })

        const tickPromise = dreaming.tick()
        await firstEntered

        if (mode === 'pause') {
          dreaming.pauseDispatch()
          releaseFirst()
          await tickPromise
          // Subsequent ticks while paused must not drain bot-g-2
          await dreaming.tick()
        } else if (mode === 'stop') {
          const stopPromise = dreaming.stop()
          releaseFirst()
          await Promise.all([tickPromise, stopPromise])
        } else if (mode === 'disabled') {
          // Disable bot-g-2 while it is queued -> secondary verification skips it cleanly
          const bot2 = store.getBot('bot-g-2')!
          store.upsertBot({ ...bot2, enabled: false })
          releaseFirst()
          await tickPromise
        } else {
          // Cross midnight to next day 2026-12-13 00:05 -> queued bot-g-2 from 2026-12-12 must be dropped
          vi.setSystemTime(new Date(2026, 11, 13, 0, 5, 0))
          releaseFirst()
          await tickPromise
        }

        expect(ranBots).toEqual(['bot-g-1'])
        expect(store.getDreamState('bot-g-2')).toBeUndefined()
        await dreaming.stop()
      } finally {
        vi.useRealTimers()
        store.close()
      }
    }

    await runScenario('pause')
    await runScenario('stop')
    await runScenario('disabled')
    await runScenario('cross-day')
  })

  it('does not falsely trigger an unrun 03:00 bot during daytime ticks (e.g. 15:00)', async () => {
    const dataDir = makeTempDir('workmate-daytime-')
    const workDir = makeTempDir('workmate-daytime-work-')
    const store = new LarkBridgeStore(dataDir)
    const memory = new MemoryService(dataDir, store)
    vi.useFakeTimers()
    try {
      const daytime = new Date(2026, 11, 12, 15, 0, 0)
      vi.setSystemTime(daytime)

      store.upsertBot({
        id: 'bot-daytime',
        name: 'DaytimeBot',
        enabled: true,
        larkAppId: 'cli_daytime',
        larkAppSecret: 'sec_daytime',
        defaultWorkingDir: workDir,
        experimental: {
          dreaming: {
            enabled: true,
            scheduleTime: '03:00',
            minNewSessions: 1,
            deepConsolidation: false,
          },
          proactive: { remindersEnabled: false, autoCodeEnabled: false },
        },
      })
      store.upsertManagedSession({
        sessionId: 'sess-daytime',
        botId: 'bot-daytime',
        chatId: 'oc_daytime',
        routeKey: 'cli_daytime:oc_daytime:1',
        trigger: 'mention',
        createdAtMs: 1_700_000_000_000,
        lastActivityMs: 1_700_000_010_000,
      })

      const runTurn = vi.fn(async () => 'should not run')
      const dreaming = new DreamingService({
        ctx: {
          logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
          sessions: {
            get: () =>
              ({
                id: 'sess-daytime',
                header: { cwd: workDir },
                snapshotEvents: () => makeTurnEvents(0, '白天需求', '白天结论'),
              }) as unknown as Session,
          },
          get: () => undefined,
          agents: { create: vi.fn() },
        } as unknown as Context,
        dataDir,
        store,
        memory,
        runtimes: { resolveAgentLaunch: vi.fn() } as unknown as RuntimeCatalog,
        workspaces: {
          attachSession: vi.fn(),
          archiveSession: vi.fn(),
        } as unknown as WorkspaceGrouping,
        runTurn,
      })

      await dreaming.tick()
      await dreaming.tick(daytime)

      expect(runTurn).not.toHaveBeenCalled()
      expect(store.getDreamState('bot-daytime')).toBeUndefined()
      await dreaming.stop()
    } finally {
      vi.useRealTimers()
      store.close()
    }
  })
})
