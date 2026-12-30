import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BridgeDatabase,
  CONFIG_SNAPSHOT_FILENAME,
  DB_FILENAME,
  LEGACY_STATE_FILENAME,
  MAX_PREPARED_STATEMENTS,
} from '../src/storage/database.js'
import { ALL_MIGRATIONS } from '../src/storage/migrations/index.js'
import { runDbCliCommand } from '../src/storage/db-cli.js'
import {
  exportDbToV3Json,
  migrateLegacyJsonToSqlite,
  rollbackDbFromJson,
  verifyDbAgainstJson,
} from '../src/storage/legacy-migrator.js'
import { LarkBridgeStore } from '../src/store.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(__dirname, '../../..')
const tempDirs: string[] = []

function makeTempDir(prefix = 'dsh-lark-sqlite-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeRichLegacyState(now = Date.now()) {
  return {
    version: 3,
    viewerTicketSecret: 'a'.repeat(64),
    bots: [
      {
        id: 'bot-alpha',
        name: 'Alpha Bot',
        enabled: true,
        larkAppId: 'cli_alpha123',
        larkAppSecret: 'mock-secret-value',
        defaultWorkingDir: '~',
        agentPreset: 'agy',
        runtimeProfileId: 'demo-proxy',
        model: 'demo-model',
        groupReplyMode: 'reply',
      },
      {
        id: 'bot-beta',
        name: 'Beta Bot',
        enabled: false,
        larkAppId: 'cli_beta456',
        larkAppSecret: 'dummy-secret-value',
        defaultWorkingDir: '~',
        agentPreset: 'standard',
      },
    ],
    groups: [
      {
        key: 'bot-alpha:oc_team_1',
        botId: 'bot-alpha',
        chatId: 'oc_team_1',
        chatName: '研发联调群',
        enabled: true,
        runtimeMode: 'override',
        agentPreset: 'agy',
        runtimeProfileId: 'demo-proxy',
        replyMode: 'reply',
        listener: {
          enabled: true,
          templateKey: 'project',
          name: '项目讨论',
          prompt: '自定义监听规则',
          memberOverrides: { [`${'ou'}_${'0123456789abcdef'.repeat(2)}`]: true },
        },
      },
    ],
    bindings: [
      {
        routeKey: 'cli_alpha123:oc_team_1:om_root_1',
        aliasRouteKeys: [
          'cli_alpha123:oc_team_1:omt_topic_1',
          'cli_alpha123:oc_team_1:om_reply_2',
        ],
        botId: 'bot-alpha',
        larkAppId: 'cli_alpha123',
        chatType: 'group',
        chatId: 'oc_team_1',
        workspaceName: 'demo',
        sessionId: 'sess-alpha-1',
        agentPreset: 'agy',
        runtimeProfileId: 'demo-proxy',
        workingDir: '/tmp/demo',
        trigger: 'mention',
        hasReplied: true,
        createdAtMs: now - 60_000,
        lastActivityMs: now - 10_000,
        idleCloseMs: 600_000,
      },
    ],
    managedSessions: [
      {
        sessionId: 'sess-alpha-1',
        botId: 'bot-alpha',
        chatId: 'oc_team_1',
        routeKey: 'cli_alpha123:oc_team_1:om_root_1',
        trigger: 'mention',
        createdAtMs: now - 60_000,
        lastActivityMs: now - 10_000,
        idleCloseMs: 600_000,
      },
      {
        sessionId: 'sess-expired-1',
        botId: 'bot-alpha',
        chatId: 'oc_team_1',
        routeKey: 'cli_alpha123:oc_team_1:om_old',
        trigger: 'mention',
        createdAtMs: now - 1_200_000,
        lastActivityMs: now - 900_000,
        idleCloseMs: 600_000,
      },
    ],
    dreamStates: [
      {
        botId: 'bot-alpha',
        status: 'succeeded',
        lastDreamAtMs: now - 3_600_000,
        lastCheckedDateKey: '2026-11-23',
        lastSessionId: 'sess-dream-1',
        lastProcessedCount: 4,
        lastSummary: '整理完成',
        processedSessionIds: ['sess-1', 'sess-2'],
      },
    ],
    dreamSessions: [
      {
        sessionId: 'sess-dream-1',
        botId: 'bot-alpha',
        workspaceName: 'demo',
        workingDir: '~',
        agentPreset: 'agy',
        runtimeProfileId: 'demo-proxy',
        status: 'succeeded',
        dateKey: '2026-11-23',
        processedCount: 4,
        summary: '整理完成',
        createdAtMs: now - 3_600_000,
        lastActivityMs: now - 3_500_000,
      },
    ],
    reminders: [
      {
        id: 'rem-1',
        title: '巡检提醒',
        prompt: '核查发布结果，无需提醒则输出 <no_reminder_needed/>',
        scheduledAt: new Date(now + 3_600_000).toISOString(),
        status: 'scheduled',
        origin: {
          botId: 'bot-alpha',
          larkAppId: 'cli_alpha123',
          chatType: 'group',
          chatId: 'oc_team_1',
          deliveryMode: 'chat',
        },
        mentions: [],
        createdAtMs: now - 30_000,
        updatedAtMs: now - 30_000,
      },
    ],
    pendingTurns: [
      {
        id: 'turn-pending-1',
        botId: 'bot-alpha',
        chatId: 'oc_team_1',
        messageId: 'om_pending_1',
        routeKey: 'cli_alpha123:oc_team_1:om_pending_1',
        replyMode: 'reply',
        trigger: 'mention',
        allowSilentEmptyReply: false,
        startedAtMs: now - 5_000,
      },
    ],
    seenMessages: [{ key: 'cli_alpha123:om_seen_1', seenAtMs: now - 2_000 }],
    listenerTemplates: [
      {
        key: 'project',
        label: '项目讨论',
        name: '项目讨论',
        scope: 'top_level',
        replyMode: 'new-topic',
        sessionMode: 'thread',
        autoCloseAfterCompletion: false,
        msgTypes: ['text', 'post', 'interactive'],
        senderTypes: ['user'],
        prompt: '自定义监听规则',
      },
    ],
    scheduleBindings: [
      {
        scheduleId: 'sched-1',
        enabled: true,
        targets: [{ botId: 'bot-alpha', chatId: 'oc_team_1' }],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
        sendIntermediateMessages: false,
      },
    ],
    hourlyBuckets: [
      {
        hourKey: '2026-11-23T22',
        inbound: 5,
        replied: 4,
        listenerTriggered: 1,
        silentSkipped: 1,
        ignored: 0,
        errors: 0,
        totalLatencyMs: 8000,
        latencySamples: 4,
      },
    ],
    botMetrics: [
      {
        botId: 'bot-alpha',
        inboundTotal: 5,
        repliedTotal: 4,
        listenerTriggeredTotal: 1,
        silentSkippedTotal: 1,
        ignoredTotal: 0,
        errorTotal: 0,
        latenciesMs: [1800, 2200, 1900, 2100],
      },
    ],
    groupTraffic: [
      {
        key: 'bot-alpha:oc_team_1',
        botId: 'bot-alpha',
        chatId: 'oc_team_1',
        chatName: '研发联调群',
        inboundTotal: 5,
        repliedTotal: 4,
        lastActiveMs: now - 10_000,
      },
    ],
    auditEvents: [
      {
        id: 'ev-newest',
        timestampMs: now - 1_000,
        botId: 'bot-alpha',
        chatId: 'oc_team_1',
        kind: 'reply',
        summary: '已回复 42 字',
      },
      {
        id: 'ev-older',
        timestampMs: now - 2_000,
        botId: 'bot-alpha',
        chatId: 'oc_team_1',
        kind: 'inbound',
        summary: 'mention → agy',
      },
    ],
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('SQLite WAL storage, atomic auto-migration & db CLI', () => {
  it('auto-migrates legacy lark-bridge-state.json atomically with backup, 16-table verification, and preserves all fields', () => {
    const dir = makeTempDir()
    const legacyPath = join(dir, LEGACY_STATE_FILENAME)
    const legacy = makeRichLegacyState()
    writeFileSync(legacyPath, JSON.stringify(legacy, null, 2), 'utf8')

    const store = new LarkBridgeStore(dir)
    try {
      expect(existsSync(join(dir, DB_FILENAME))).toBe(true)
      expect(existsSync(legacyPath)).toBe(false)
      expect(existsSync(join(dir, CONFIG_SNAPSHOT_FILENAME))).toBe(true)

      const files = readdirSync(dir)
      expect(files.some((f) => f.startsWith(`${LEGACY_STATE_FILENAME}.migrated.`))).toBe(true)
      const backups = readdirSync(join(dir, 'backups'))
      expect(backups.some((f) => f.startsWith('state.pre-sqlite-'))).toBe(true)

      const report = store.getMigrationReport()
      expect(report?.ok).toBe(true)
      expect(report?.integrityOk).toBe(true)
      expect(report?.foreignKeyErrors).toBe(0)
      expect(report?.mismatches).toEqual([])

      expect(store.getViewerTicketSecret()).toBe('a'.repeat(64))
      expect(store.listBots().map((b) => b.id)).toEqual(['bot-alpha', 'bot-beta'])
      expect(store.getBot('bot-alpha')?.runtimeProfileId).toBe('demo-proxy')
      expect(store.getGroup('bot-alpha', 'oc_team_1')?.runtimeProfileId).toBe('demo-proxy')

      // Alias resolution works via binding_aliases table.
      const byAlias = store.getBinding('cli_alpha123:oc_team_1:omt_topic_1')
      expect(byAlias?.routeKey).toBe('cli_alpha123:oc_team_1:om_root_1')
      expect(byAlias?.runtimeProfileId).toBe('demo-proxy')
      expect(byAlias?.aliasRouteKeys).toEqual([
        'cli_alpha123:oc_team_1:omt_topic_1',
        'cli_alpha123:oc_team_1:om_reply_2',
      ])

      expect(store.listDreamSessions('bot-alpha')[0]?.runtimeProfileId).toBe('demo-proxy')
      expect(store.listReminders('active')).toHaveLength(1)
      expect(store.listPendingTurns()).toHaveLength(1)
      expect(store.listSeenMessages().map((s) => s.key)).toEqual(['cli_alpha123:om_seen_1'])
      expect(store.listEvents(10).map((e) => e.id)).toEqual(['ev-newest', 'ev-older'])
      expect(store.listExpiredManagedSessions().map((s) => s.sessionId)).toEqual(['sess-expired-1'])

      if (process.platform !== 'win32') {
        expect(statSync(join(dir, DB_FILENAME)).mode & 0o777).toBe(0o600)
      }
    } finally {
      store.close()
    }

    // Reopening is idempotent and does not re-migrate.
    const reopened = new LarkBridgeStore(dir)
    try {
      expect(reopened.listBots()).toHaveLength(2)
      expect(reopened.runIntegrityCheck().ok).toBe(true)
    } finally {
      reopened.close()
    }
  })

  it('recovers cleanly from corrupt legacy JSON and Step 5->6 leftover legacy JSON crash window', () => {
    const corruptDir = makeTempDir()
    writeFileSync(join(corruptDir, LEGACY_STATE_FILENAME), '{not-valid-json', 'utf8')
    const warnings: string[] = []
    const res = migrateLegacyJsonToSqlite(corruptDir, { onWarn: (m) => warnings.push(m) })
    expect(res).toBeUndefined()
    expect(warnings.length).toBe(1)
    expect(readdirSync(corruptDir).some((f) => f.includes('.corrupt-'))).toBe(true)

    // Simulate Step 5->6 crash where DB was migrated & renamed, but original JSON wasn't renamed yet.
    const crashDir = makeTempDir()
    const legacyJson = JSON.stringify(makeRichLegacyState(), null, 2)
    writeFileSync(join(crashDir, LEGACY_STATE_FILENAME), legacyJson, 'utf8')
    const store1 = new LarkBridgeStore(crashDir)
    store1.close()
    // Copy archived file back to original filename to simulate crash right before rename.
    const archived = readdirSync(crashDir).find((f) => f.startsWith(`${LEGACY_STATE_FILENAME}.migrated.`))!
    renameSync(join(crashDir, archived), join(crashDir, LEGACY_STATE_FILENAME))

    const store2 = new LarkBridgeStore(crashDir)
    try {
      expect(existsSync(join(crashDir, LEGACY_STATE_FILENAME))).toBe(false)
      expect(store2.listBots()).toHaveLength(2)
    } finally {
      store2.close()
    }
  })

  it('atomically cascades deleteBot across groups, bindings, aliases, sessions, memory, sender profiles, schedule targets, reminders, metrics and pending turns', () => {
    const dir = makeTempDir()
    writeFileSync(join(dir, LEGACY_STATE_FILENAME), JSON.stringify(makeRichLegacyState()), 'utf8')
    const store = new LarkBridgeStore(dir)
    try {
      store.upsertManagedSession({
        sessionId: 'sess-managed-alpha',
        botId: 'bot-alpha',
        chatId: 'oc_team_1',
        routeKey: 'cli_alpha123:oc_team_1:main',
        workspaceName: 'alpha-ws',
        trigger: 'mention',
        createdAtMs: Date.now(),
        lastActivityMs: Date.now(),
      })
      store.upsertTriageSession({
        sessionId: 'sess-triage-alpha',
        botId: 'bot-alpha',
        chatId: 'oc_team_1',
        chatName: 'Team 1',
        routeKey: 'cli_alpha123:oc_team_1:main',
        trigger: 'listener',
        action: 'quick_reply',
        reason: 'ok',
        userTextPreview: 'hi',
        createdAtMs: Date.now(),
        lastActivityMs: Date.now(),
      })
      store.upsertTriageContextScope('chat:bot-alpha:oc_team_1', 'history', '{"entries":[]}', Date.now())
      store.upsertMemoryEntry({
        botId: 'bot-alpha',
        scope: 'bot',
        type: 'feedback',
        title: 'Alpha Rule',
        content: 'Keep clean',
      })
      store.upsertSenderProfile({
        botId: 'bot-alpha',
        openId: 'ou_alpha_sender',
        unionId: 'on_alpha_sender',
        name: 'Alpha User',
        updatedAtMs: Date.now(),
      })
      store.upsertScheduleBinding({
        scheduleId: 'sched-alpha-only',
        enabled: true,
        targets: [{ botId: 'bot-alpha', chatId: 'oc_team_1' }],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
      })
      store.upsertScheduleBinding({
        scheduleId: 'sched-shared',
        enabled: true,
        targets: [
          { botId: 'bot-alpha', chatId: 'oc_team_1' },
          { botId: 'bot-beta', chatId: 'oc_team_2' },
        ],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
      })

      expect(store.deleteBot('bot-alpha')).toBe(true)
      expect(store.getBot('bot-alpha')).toBeUndefined()
      expect(store.listGroups('bot-alpha')).toEqual([])
      expect(store.listBindings()).toEqual([])
      expect(store.getBinding('cli_alpha123:oc_team_1:omt_topic_1')).toBeUndefined()
      expect(store.listManagedSessionsForBot('bot-alpha')).toEqual([])
      expect(store.listTriageSessions().filter((s) => s.botId === 'bot-alpha')).toEqual([])
      expect(
        store.loadTriageContextScopes(0).some((s) => s.scopeKey === 'chat:bot-alpha:oc_team_1'),
      ).toBe(false)
      expect(store.listMemoryEntries({ botId: 'bot-alpha', status: 'all' })).toEqual([])
      expect(
        store.observabilityRepo.listSenderProfiles().filter((p) => p.botId === 'bot-alpha'),
      ).toEqual([])
      expect(store.getScheduleBinding('sched-alpha-only')?.targets).toEqual([])
      expect(store.getScheduleBinding('sched-alpha-only')?.enabled).toBe(false)
      expect(store.getScheduleBinding('sched-shared')?.targets).toEqual([
        { botId: 'bot-beta', chatId: 'oc_team_2' },
      ])
      expect(store.getScheduleBinding('sched-shared')?.enabled).toBe(true)
      expect(store.listReminders('all')).toEqual([])
      expect(store.listPendingTurns()).toEqual([])
      expect(store.getDreamState('bot-alpha')).toBeUndefined()
      expect(store.listDreamSessions('bot-alpha')).toEqual([])
      expect(store.runIntegrityCheck()).toEqual({
        ok: true,
        messages: ['ok'],
        foreignKeyErrors: 0,
      })
      const counts = store.getStorageStats().tableCounts
      expect(counts.binding_aliases).toBe(0)
      expect(counts.group_traffic).toBe(0)
    } finally {
      store.close()
    }
  })

  it('supports traceId indexed audit queries and db CLI lifecycle (status/migrate/verify/backup/export/compact/rollback)', () => {
    const dir = makeTempDir()
    const legacyPath = join(dir, LEGACY_STATE_FILENAME)
    const legacy = makeRichLegacyState()
    writeFileSync(legacyPath, JSON.stringify(legacy, null, 2), 'utf8')

    // 1. status before migration
    const preStatus = runDbCliCommand('status', { 'data-dir': dir })
    expect(preStatus.backend).toBe('legacy_json')

    // 2. migrate --dry-run touches nothing
    const dryRun = runDbCliCommand('migrate', { 'data-dir': dir, 'dry-run': true })
    expect(dryRun.ok).toBe(true)
    expect(existsSync(join(dir, DB_FILENAME))).toBe(false)

    // 3. real migrate
    const migrated = runDbCliCommand('migrate', { 'data-dir': dir })
    expect(migrated.ok).toBe(true)
    expect(existsSync(join(dir, DB_FILENAME))).toBe(true)

    const backupJson = join(
      dir,
      'backups',
      readdirSync(join(dir, 'backups')).find((f) => f.startsWith('state.pre-sqlite-'))!,
    )

    // 4. verify --against backup
    const verified = runDbCliCommand('verify', { 'data-dir': dir, against: backupJson })
    expect(verified.ok).toBe(true)

    // 5. traceId indexing & query
    const store = new LarkBridgeStore(dir)
    store.recordEvent({
      botId: 'bot-alpha',
      chatId: 'oc_team_1',
      traceId: 'tr_abc12345',
      kind: 'inbound',
      summary: 'step 1',
    })
    store.recordEvent({
      botId: 'bot-alpha',
      chatId: 'oc_team_1',
      traceId: 'tr_abc12345',
      kind: 'reply',
      summary: 'step 2',
    })
    expect(store.listEventsByTrace('tr_abc12345').map((e) => e.summary)).toEqual([
      'step 1',
      'step 2',
    ])
    store.close()

    // 6. backup (hot consistent copy)
    const dbBackupPath = join(dir, 'manual-backup.db')
    const backed = runDbCliCommand('backup', { 'data-dir': dir, out: dbBackupPath })
    expect(backed.ok).toBe(true)
    expect(existsSync(dbBackupPath)).toBe(true)

    // 7. export --redact masks secrets and production-length Feishu IDs
    const redactedPath = join(dir, 'redacted.json')
    const exported = runDbCliCommand('export', { 'data-dir': dir, out: redactedPath, redact: true })
    expect(exported.ok).toBe(true)
    const redactedText = readFileSync(redactedPath, 'utf8')
    expect(redactedText).not.toContain('mock-secret-value')
    expect(redactedText).not.toContain('a'.repeat(64))
    expect(redactedText).not.toContain('0123456789abcdef')
    expect(redactedText).toContain('"REDACTED"')
    expect(redactedText).toContain('"ou_REDACTED"')

    // 8. compact
    const compacted = runDbCliCommand('compact', { 'data-dir': dir })
    expect(compacted.ok).toBe(true)

    // 9. rollback (rebuild SQLite & to-json mode)
    const rebuilt = rollbackDbFromJson(dir, backupJson)
    expect(rebuilt.mode).toBe('rebuild_sqlite')
    expect(rebuilt.verification?.ok).toBe(true)

    const db = new BridgeDatabase(join(dir, DB_FILENAME), { readOnly: true })
    try {
      expect(verifyDbAgainstJson(db, backupJson).ok).toBe(true)
      const fullExport = exportDbToV3Json(db, dir)
      expect(fullExport.bots).toHaveLength(2)
    } finally {
      db.close({ checkpoint: false })
    }

    const rolledToJson = runDbCliCommand('rollback', {
      'data-dir': dir,
      from: backupJson,
      'to-json': true,
    })
    expect(rolledToJson.ok).toBe(true)
    expect(existsSync(join(dir, LEGACY_STATE_FILENAME))).toBe(true)
    expect(existsSync(join(dir, DB_FILENAME))).toBe(false)
  })

  it('refuses destructive db migrate/rollback when a live bridge.lock exists unless --force is passed', () => {
    const dir = makeTempDir()
    writeFileSync(join(dir, LEGACY_STATE_FILENAME), JSON.stringify(makeRichLegacyState()), 'utf8')
    writeFileSync(
      join(dir, 'bridge.lock'),
      JSON.stringify({ pid: process.pid, host: 'localhost', startedAtMs: Date.now() }),
      'utf8',
    )
    expect(() => runDbCliCommand('migrate', { 'data-dir': dir })).toThrow(/正在运行/)
    const forced = runDbCliCommand('migrate', { 'data-dir': dir, force: true })
    expect(forced.ok).toBe(true)
  })

  it('executes standalone bundled dist/workmate.mjs db status cleanly', () => {
    const bundledCli = join(repoRoot, 'dist', 'workmate.mjs')
    if (!existsSync(bundledCli)) return
    const dir = makeTempDir()
    const stdout = execFileSync(process.execPath, [bundledCli, 'db', 'status', '--data-dir', dir], {
      encoding: 'utf8',
    })
    const parsed = JSON.parse(stdout) as { ok: boolean; backend: string }
    expect(parsed.ok).toBe(true)
    expect(parsed.backend).toBe('uninitialized')
  })

  const benchmarkTurns = 20
  const turnsPerPair = 4
  type WritePair = { jsonMs: number; sqliteMs: number }

  function expectWalPerformance(samples: readonly WritePair[]) {
    expect(samples).toHaveLength(benchmarkTurns / turnsPerPair)
    // Pair before sorting. Independent medians can hide repeated losses behind a few large wins.
    const deltas = samples.map(({ sqliteMs, jsonMs }) => sqliteMs - jsonMs).sort((a, b) => a - b)
    const details = JSON.stringify(samples)
    expect(deltas[Math.floor(deltas.length / 2)], `median paired WAL − JSON (ms) ${details}`).toBeLessThan(0)
    // Include every measured turn in the absolute budget, even the slowest pair.
    const sqliteMs = samples.reduce((sum, sample) => sum + sample.sqliteMs, 0)
    expect(sqliteMs / benchmarkTurns, `WAL ms/turn ${details}`).toBeLessThan(30)
  }

  it('tolerates one isolated reversal within the WAL turn budget', () => {
    const fast = { jsonMs: 40, sqliteMs: 30 }
    expectWalPerformance([fast, fast, { jsonMs: 100, sqliteMs: 155 }, fast, fast])
  })

  it('rejects sustained WAL slowdowns and ties even with two large wins', () => {
    const fast = { jsonMs: 100, sqliteMs: 5 }
    const slow = { jsonMs: 20, sqliteMs: 22 }
    for (const sqliteMs of [60, 62]) {
      const samples = [fast, slow, fast, slow, { jsonMs: 60, sqliteMs }]
      expect(() => expectWalPerformance(samples)).toThrow(/paired WAL/)
    }
  })

  it('counts every WAL sample toward the strict 30 ms average even when SQLite wins', () => {
    const fast = { jsonMs: 200, sqliteMs: 100 }
    const samples = (sqliteMs: number) => [fast, fast, { jsonMs: 220, sqliteMs }, fast, fast]
    expectWalPerformance(samples(199))
    expect(() => expectWalPerformance(samples(200))).toThrow(/WAL ms\/turn/)
    expect(() => expectWalPerformance(samples(201))).toThrow(/WAL ms\/turn/)
  })

  function makeBenchmarkState(now: number) {
    const largeState = makeRichLegacyState(now)
    // Add 40 large reminders and 150 sessions, and bring the audit history to 200 events.
    for (let i = 0; i < 40; i += 1) {
      largeState.reminders.push({
        id: `rem-bench-${i}`,
        title: `跟进事项 ${i}`,
        prompt: `详细跟进任务说明 ${i}：`.repeat(120),
        scheduledAt: new Date(now + (i + 1) * 60_000).toISOString(),
        status: i < 10 ? 'scheduled' : 'archived',
        origin: {
          botId: 'bot-alpha',
          larkAppId: 'cli_alpha123',
          chatType: 'group',
          chatId: 'oc_team_1',
          deliveryMode: 'chat',
        },
        mentions: [],
        createdAtMs: now - 100_000,
        updatedAtMs: now - 10_000,
      })
    }
    const sessions = Array.from({ length: 150 }, (_, i) => ({
      sessionId: `sess-bench-${i}`,
      botId: 'bot-alpha',
      chatId: 'oc_team_1',
      routeKey: `cli_alpha123:oc_team_1:om_${i}`,
      trigger: 'mention',
      createdAtMs: now - 200_000,
      lastActivityMs: now - 50_000,
    }))
    for (let i = 0; i < 198; i += 1) {
      largeState.auditEvents.push({
        id: `ev-bench-${i}`,
        timestampMs: now - (i + 10) * 1000,
        botId: 'bot-alpha',
        chatId: 'oc_team_1',
        kind: 'reply',
        summary: `历史事件 ${i} `.repeat(15),
      })
    }
    return { ...largeState, managedSessions: [...largeState.managedSessions, ...sessions] }
  }

  function measureJsonWrites(path: string, state: ReturnType<typeof makeBenchmarkState>) {
    const start = performance.now()
    for (let t = 0; t < turnsPerPair; t += 1) {
      for (let w = 0; w < 10; w += 1) {
        const tmp = `${path}.tmp`
        writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
        renameSync(tmp, path)
      }
    }
    return performance.now() - start
  }

  function measureWalWrites(store: LarkBridgeStore, now: number, offset: number) {
    const start = performance.now()
    for (let t = offset; t < offset + turnsPerPair; t += 1) {
      const turnId = `turn-bench-${t}`
      const msgKey = `cli_alpha123:om_bench_${t}`
      store.rememberSeenMessage(msgKey, now + t)
      store.recordMetric({ botId: 'bot-alpha', chatId: 'oc_team_1', kind: 'inbound', now: now + t })
      const pending = {
        id: turnId,
        botId: 'bot-alpha',
        chatId: 'oc_team_1',
        messageId: `om_bench_${t}`,
        routeKey: 'cli_alpha123:oc_team_1:om_root_1',
        replyMode: 'reply',
        trigger: 'mention',
        allowSilentEmptyReply: false,
        startedAtMs: now + t,
      } as const
      store.upsertPendingTurn(pending)
      store.recordEvent({
        botId: 'bot-alpha',
        chatId: 'oc_team_1',
        sessionId: 'sess-alpha-1',
        kind: 'inbound',
        summary: `bench turn ${t}`,
      })
      store.upsertPendingTurn({ ...pending, sessionId: 'sess-alpha-1' })
      store.deletePendingTurn(turnId)
      store.touchBinding('cli_alpha123:oc_team_1:om_root_1', now + t)
      store.markBindingReplied('cli_alpha123:oc_team_1:om_root_1', now + t)
      store.recordMetric({
        botId: 'bot-alpha',
        chatId: 'oc_team_1',
        kind: 'replied',
        latencyMs: 1200,
        now: now + t,
      })
      store.recordEvent({
        botId: 'bot-alpha',
        chatId: 'oc_team_1',
        sessionId: 'sess-alpha-1',
        durationMs: 1200,
        kind: 'reply',
        summary: `bench reply ${t}`,
      })
    }
    return performance.now() - start
  }

  function verifyWalWrites(dir: string, now: number, turns: number) {
    const reopened = new LarkBridgeStore(dir)
    try {
      expect(reopened.listPendingTurns().map((turn) => turn.id)).toEqual(['turn-pending-1'])
      expect(reopened.listSeenMessages().map((entry) => entry.key)).toEqual([
        'cli_alpha123:om_seen_1',
        ...Array.from({ length: turns }, (_, t) => `cli_alpha123:om_bench_${t}`),
      ])
      expect(reopened.getBinding('cli_alpha123:oc_team_1:om_root_1')?.lastActivityMs).toBe(now + turns - 1)
      expect(reopened.telemetryRepo.listBotMetricsMap().get('bot-alpha')).toMatchObject({
        inboundTotal: 5 + turns,
        repliedTotal: 4 + turns,
      })
      expect(reopened.listEvents(2 * turns).map((event) => event.summary)).toEqual(
        Array.from({ length: turns }, (_, t) => [`bench turn ${t}`, `bench reply ${t}`]).flat().reverse(),
      )
    } finally {
      reopened.close()
    }
  }

  it('benchmark: SQLite WAL writes outperform legacy full-file JSON rewrites under realistic payload', () => {
    const now = Date.now()
    const state = makeBenchmarkState(now)
    const initialJson = JSON.stringify(state, null, 2)
    expect(Buffer.byteLength(initialJson, 'utf8')).toBeGreaterThan(250_000)

    function measurePairs(turns: number) {
      const dir = makeTempDir()
      const baselinePath = join(dir, 'baseline-legacy.json')
      writeFileSync(join(dir, LEGACY_STATE_FILENAME), initialJson, 'utf8')
      const store = new LarkBridgeStore(dir)
      const pairs: WritePair[] = []
      try {
        expect(store.getMigrationReport()?.ok).toBe(true)
        const json = () => measureJsonWrites(baselinePath, state)
        for (let offset = 0; offset < turns; offset += turnsPerPair) {
          const sqlite = () => measureWalWrites(store, now, offset)
          pairs.push(
            pairs.length % 2 === 0
              ? { jsonMs: json(), sqliteMs: sqlite() }
              : { sqliteMs: sqlite(), jsonMs: json() },
          )
        }
        expect(store.getStorageStats().journalMode).toBe('wal')
      } finally {
        store.close()
      }
      expect(readFileSync(baselinePath, 'utf8')).toBe(initialJson)
      verifyWalWrites(dir, now, turns)
      return pairs
    }

    // Warm up on a separate copy, then keep all 20 measured turns on one fresh WAL store.
    measurePairs(turnsPerPair)
    const samples = measurePairs(benchmarkTurns)
    console.info(`WAL benchmark (ms per ${turnsPerPair} turns, first writer listed first)`, JSON.stringify(samples))
    expectWalPerformance(samples)
  })

  it('applies migration v6 index on triage_context_scopes(updated_at_ms) and counts pending turns without full JSON scan', () => {
    const dir = makeTempDir('dsh-lark-v6-')
    const store = new LarkBridgeStore(dir)
    try {
      expect(store.getStorageStats().schemaVersion).toBe(48)
      const dreamWatermarkCols = (
        store.db
          .prepare('PRAGMA table_info(dream_session_watermarks)')
          .all() as Array<{ name: string }>
      ).map((c) => c.name)
      expect(dreamWatermarkCols).toEqual(
        expect.arrayContaining([
          'bot_id',
          'session_id',
          'last_activity_ms',
          'last_event_seq',
          'updated_at_ms',
        ]),
      )
      const teamCols = (
        store.db.prepare('PRAGMA table_info(collab_teams)').all() as Array<{ name: string }>
      ).map((c) => c.name)
      expect(teamCols).toEqual(expect.arrayContaining(['id', 'name', 'config_json']))
      const teamBindingCols = (
        store.db
          .prepare('PRAGMA table_info(collab_team_group_bindings)')
          .all() as Array<{ name: string }>
      ).map((c) => c.name)
      expect(teamBindingCols).toEqual(
        expect.arrayContaining(['chat_id', 'team_id', 'enabled', 'config_json']),
      )
      const hourlyRollupCols = (
        store.db.prepare('PRAGMA table_info(telemetry_hourly_rollups)').all() as Array<{ name: string }>
      ).map((c) => c.name)
      expect(hourlyRollupCols).toEqual(
        expect.arrayContaining(['hour_key', 'month_key', 'day_key', 'day_of_week', 'hour', 'activity_count', 'total_tokens']),
      )
      const pendingTurnCols = (
        store.db.prepare('PRAGMA table_info(pending_turns)').all() as Array<{ name: string }>
      ).map((c) => c.name)
      expect(pendingTurnCols).toEqual(
        expect.arrayContaining([
          'origin_human_json',
          'pending_handoff_json',
          'peer_collab_hop_index',
          'peer_collab_final_round',
        ]),
      )
      const scheduleBindingCols = (
        store.db.prepare('PRAGMA table_info(schedule_bindings)').all() as Array<{ name: string }>
      ).map((c) => c.name)
      expect(scheduleBindingCols).toContain('created_by_union_id')
      expect(scheduleBindingCols).toContain('created_by_name')
      expect(scheduleBindingCols).toContain('run_as_union_id')
      expect(scheduleBindingCols).toContain('delegate_creator_identity')
      const identityCols = (
        store.db.prepare('PRAGMA table_info(member_identities)').all() as Array<{ name: string }>
      ).map((c) => c.name)
      expect(identityCols).toContain('union_id')
      expect(identityCols).toContain('slug')
      expect(identityCols).toContain('git_rules_json')
      const grantCols = (
        store.db.prepare('PRAGMA table_info(member_tool_grants)').all() as Array<{ name: string }>
      ).map((c) => c.name)
      expect(grantCols).toContain('tool_name')
      expect(grantCols).toContain('status')
      const identityAuditCols = (
        store.db.prepare('PRAGMA table_info(identity_audit_events)').all() as Array<{ name: string }>
      ).map((c) => c.name)
      expect(identityAuditCols).toContain('outcome')
      const collabCols = (
        store.db.prepare('PRAGMA table_info(peer_collab_events)').all() as Array<{ name: string }>
      ).map((c) => c.name)
      expect(collabCols).toContain('kind')
      expect(collabCols).toContain('mode')
      expect(collabCols).toContain('thread_anchor')
      const memoryIndexes = (
        store.db.prepare('PRAGMA index_list(memory_entries)').all() as Array<{ name: string }>
      ).map((idx) => idx.name)
      expect(memoryIndexes).toContain('idx_memory_bot_status_scope')
      expect(memoryIndexes).toContain('idx_memory_superseded_by')
      const bindingCols = (
        store.db.prepare('PRAGMA table_info(session_bindings)').all() as Array<{ name: string }>
      ).map((c) => c.name)
      expect(bindingCols).toContain('runtime_pinned')
      expect(bindingCols).toContain('routed_tier')
      const pendingCols = (
        store.db.prepare('PRAGMA table_info(pending_turns)').all() as Array<{ name: string }>
      ).map((c) => c.name)
      expect(pendingCols).toContain('target_turn')
      expect(pendingCols).toContain('user_message_id')
      expect(pendingCols).toContain('last_event_seq')
      expect(pendingCols).toContain('cot_id')
      expect(pendingCols).toContain('cot_message_id')
      const cols = (
        store.db.prepare('PRAGMA table_info(telemetry_usage_events)').all() as Array<{ name: string }>
      ).map((c) => c.name)
      expect(cols).toContain('queue_wait_ms')
      expect(cols).toContain('exec_ms')
      expect(cols).toContain('listener_name')
      expect(cols).toContain('silence_source')
      const dreamStateCols = (
        store.db.prepare('PRAGMA table_info(dream_states)').all() as Array<{ name: string }>
      ).map((c) => c.name)
      expect(dreamStateCols).toContain('last_rule_reflection_date_key')
      expect(dreamStateCols).toContain('last_rule_reflection_at_ms')
      const plan = store.db
        .prepare(
          'EXPLAIN QUERY PLAN SELECT scope_key, kind, payload_json, updated_at_ms FROM triage_context_scopes WHERE updated_at_ms >= ? ORDER BY updated_at_ms ASC',
        )
        .all(0) as Array<{ detail?: string }>
      expect(plan.some((r) => String(r.detail ?? '').includes('idx_triage_context_scopes_updated'))).toBe(
        true,
      )

      expect(store.countPendingTurns()).toBe(0)
      store.upsertPendingTurn({
        id: 'pt-count-1',
        botId: 'bot-a',
        chatId: 'oc_1',
        messageId: 'om_1',
        routeKey: 'cli_a:oc_1:om_1',
        replyMode: 'reply',
        trigger: 'mention',
        allowSilentEmptyReply: false,
        startedAtMs: Date.now(),
      })
      store.upsertPendingTurn({
        id: 'pt-count-2',
        botId: 'bot-a',
        chatId: 'oc_1',
        messageId: 'om_2',
        routeKey: 'cli_a:oc_1:om_2',
        replyMode: 'reply',
        trigger: 'mention',
        allowSilentEmptyReply: false,
        startedAtMs: Date.now(),
      })
      expect(store.countPendingTurns()).toBe(2)
      store.deletePendingTurn('pt-count-1')
      expect(store.countPendingTurns()).toBe(1)
      expect(store.db.getPerfSnapshot().slowThresholdMs).toBe(100)
    } finally {
      store.close()
    }
  })

  it('seamlessly renames legacy lark-bridge.db to workmate.db on first store open', () => {
    const dir = makeTempDir('workmate-db-rename-')
    // Seed a database under the legacy filename and close it cleanly
    const legacyPath = join(dir, 'lark-bridge.db')
    const legacyDb = new BridgeDatabase(legacyPath)
    legacyDb.close({ checkpoint: true })
    expect(existsSync(legacyPath)).toBe(true)
    expect(existsSync(join(dir, DB_FILENAME))).toBe(false)

    // Opening LarkBridgeStore automatically renames to workmate.db without losing schema/data
    const store = new LarkBridgeStore(dir)
    try {
      expect(existsSync(join(dir, DB_FILENAME))).toBe(true)
      expect(existsSync(legacyPath)).toBe(false)
      expect(store.getStorageStats().dbPath).toBe(join(dir, DB_FILENAME))
    } finally {
      store.close()
    }
  })

  it('scans audits once and uses the session index to backfill v44 participation', () => {
    const db = new BridgeDatabase(':memory:')
    try {
      const migration = ALL_MIGRATIONS.find(m => m.version === 44)!
      const update = migration.sql.split(';').find(sql => sql.includes('UPDATE session_bindings'))!
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${update}`).all() as Array<{
        id: number
        parent: number
        detail: string
      }>
      const scans = plan.filter(step => /^SCAN e\b/.test(step.detail))
      expect(scans).toHaveLength(1)
      expect(plan.find(step => step.id === scans[0]?.parent)?.detail).toMatch(/^LIST SUBQUERY/)
      expect(plan.some(step => step.detail.includes('idx_bindings_session (session_id=?)'))).toBe(true)
    } finally {
      db.close()
    }
  })

  it('upgrades only proven thread replies and rejects late delivery after a binding is replaced', () => {
    const dir = makeTempDir()
    const legacy = new BridgeDatabase(join(dir, DB_FILENAME), {
      migrations: ALL_MIGRATIONS.filter(m => m.version <= 43),
    })
    const key = (name: string) => `cli_a:oc_team:om_${name}`
    const alias = 'cli_a:oc_team:omt_native'
    try {
      const insert = legacy.prepare(`INSERT INTO session_bindings
        (route_key, session_id, bot_id, lark_app_id, chat_id, workspace_name, agent_preset,
         working_dir, trigger, has_replied, created_at_ms, last_activity_ms)
        VALUES (?, ?, 'alpha', 'cli_a', 'oc_team', 'demo', 'standard', '~', ?, ?, 100, 200)`)
      for (const name of ['silent', 'sent', 'other', 'outbound', 'blank', 'foreign']) {
        insert.run(key(name), name, 'peer-collab', 1)
      }
      insert.run(key('direct'), 'shared', 'peer-collab', 1)
      insert.run(key('shadow'), 'shared', 'peer-collab', 1)
      insert.run(key('mentioned'), 'mentioned', 'mention', 1)
      insert.run(key('heard'), 'heard', 'listener', 0)
      insert.run(key('answered'), 'answered', 'listener', 1)
      insert.run(key('created'), 'created', 'schedule', null)
      const addAlias = legacy.prepare('INSERT INTO binding_aliases VALUES (?, ?)')
      addAlias.run(alias, key('sent'))
      addAlias.run(key('direct'), key('shadow'))
      const foreignAlias = 'cli_b:oc_team:omt_native'
      addAlias.run(foreignAlias, key('foreign'))
      const audit = legacy.prepare(`INSERT INTO audit_events
        (id, timestamp_ms, bot_id, chat_id, route_key, session_id, trace_id, kind, summary)
        VALUES (?, 150, ?, 'oc_team', ?, ?, ?, 'reply', 'ok')`)
      audit.run('one', 'alpha', alias, 'sent', 'tr_sent')
      audit.run('two', 'beta', key('other'), 'other', 'tr_other')
      audit.run('three', 'alpha', key('outbound'), 'outbound', null)
      audit.run('four', 'alpha', key('silent'), 'other', 'tr_wrong_session')
      audit.run('five', 'alpha', key('direct'), 'shared', 'tr_direct')
      audit.run('six', 'alpha', foreignAlias, 'foreign', 'tr_foreign')
      audit.run('seven', 'alpha', key('blank'), 'blank', ' \t\n')
    } finally {
      legacy.close()
    }
    const store = new LarkBridgeStore(dir)
    try {
      for (const name of ['silent', 'other', 'outbound', 'mentioned', 'heard', 'shadow', 'foreign', 'blank']) {
        expect(store.getBinding(key(name))?.threadReplyConfirmed).toBeFalsy()
      }
      for (const name of ['sent', 'answered', 'created', 'direct']) {
        expect(store.getBinding(key(name))?.threadReplyConfirmed).toBe(true)
      }
      const prior = store.getBinding(alias)!
      store.upsertBinding({ ...prior, sessionId: 'replacement' })
      const proof = { sessionId: prior.sessionId, botId: prior.botId, chatId: prior.chatId, confirmed: true }
      store.markBindingReplied(alias, 210, proof)
      expect(store.getBinding(alias)?.threadReplyConfirmed).toBeFalsy()
      store.markBindingReplied(alias, 220, { ...proof, sessionId: 'replacement', threadId: 'omt_other' })
      expect(store.getBinding(alias)?.threadReplyConfirmed).toBeFalsy()
      store.markBindingReplied(alias, 230, { ...proof, sessionId: 'replacement', threadId: 'omt_native' })
      expect(store.getBinding(prior.routeKey)?.threadReplyConfirmed).toBe(true)
    } finally {
      store.close()
    }
  })

  it('migrates v22 database cleanly to v23 while preserving legacy pending_turns and persisting collab handoff state', () => {
    const dir = makeTempDir('workmate-mig-023-')
    const dbPath = join(dir, DB_FILENAME)
    const v22Migrations = ALL_MIGRATIONS.filter((m) => m.version <= 22)
    expect(v22Migrations[v22Migrations.length - 1]?.version).toBe(22)

    const legacyDb = new BridgeDatabase(dbPath, { migrations: v22Migrations })
    try {
      expect(legacyDb.getStats().schemaVersion).toBe(22)
      legacyDb
        .prepare(
          `INSERT INTO pending_turns (
             id, bot_id, chat_id, message_id, route_key, reply_mode, trigger,
             allow_silent_empty_reply, session_id, started_at_ms, status, origin_human_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'pt-legacy-v22',
          'bot-a',
          'oc_team',
          'om_legacy_1',
          'cli_a:oc_team:om_legacy_1',
          'new-topic',
          'peer-collab',
          0,
          'sess-legacy-22',
          1_700_000_000_000,
          'interrupted',
          JSON.stringify({ openId: 'ou_alex', unionId: 'on_alex', name: 'Alex Chen' }),
        )
    } finally {
      legacyDb.close({ checkpoint: true })
    }

    const store = new LarkBridgeStore(dir)
    try {
      expect(store.getStorageStats().schemaVersion).toBe(48)
      const afterUpgrade = store.listPendingTurns()
      expect(afterUpgrade).toHaveLength(1)
      expect(afterUpgrade[0]).toMatchObject({
        id: 'pt-legacy-v22',
        botId: 'bot-a',
        sessionId: 'sess-legacy-22',
        originHuman: { openId: 'ou_alex', unionId: 'on_alex', name: 'Alex Chen' },
      })
      expect(afterUpgrade[0]?.pendingHandoff).toBeUndefined()
      expect(afterUpgrade[0]?.peerCollabHopIndex).toBeUndefined()
      expect(afterUpgrade[0]?.peerCollabFinalRound).toBeUndefined()

      // Upsert collab state with one small file and one oversized file (>256KB base64)
      const smallFile = { fileName: 'notes.txt', dataBase64: Buffer.from('hello').toString('base64') }
      const hugeFile = { fileName: 'huge.bin', dataBase64: 'A'.repeat(300 * 1024) }
      store.upsertPendingTurn({
        id: 'pt-collab-v23',
        botId: 'bot-a',
        chatId: 'oc_team',
        messageId: 'om_v23_1',
        routeKey: 'cli_a:oc_team:om_v23_1',
        replyMode: 'new-topic',
        trigger: 'peer-collab',
        allowSilentEmptyReply: false,
        sessionId: 'sess-v23',
        startedAtMs: 1_700_000_001_000,
        status: 'interrupted',
        peerCollabHopIndex: 3,
        peerCollabFinalRound: true,
        pendingHandoff: {
          targetOpenId: 'ou_peer_b',
          targetName: 'PeerBeta',
          targetLocalBotId: 'bot-b',
          targetAppId: 'cli_b',
          mode: 'local',
          summary: '请复核边界条件与测试报告',
          artifacts: [{ kind: 'branch', value: 'fix/demo' }],
          files: [smallFile, hugeFile],
          stagedAtMs: 1_700_000_002_000,
        },
      })

      const persisted = store.listPendingTurns().find((t) => t.id === 'pt-collab-v23')
      expect(persisted).toBeDefined()
      expect(persisted?.peerCollabHopIndex).toBe(3)
      expect(persisted?.peerCollabFinalRound).toBe(true)
      expect(persisted?.pendingHandoff).toMatchObject({
        targetOpenId: 'ou_peer_b',
        targetName: 'PeerBeta',
        targetLocalBotId: 'bot-b',
        targetAppId: 'cli_b',
        mode: 'local',
        summary: '请复核边界条件与测试报告',
        artifacts: [{ kind: 'branch', value: 'fix/demo' }],
        files: [smallFile],
        stagedAtMs: 1_700_000_002_000,
      })

      // Clearing pendingHandoff updates persisted column to NULL
      store.upsertPendingTurn({
        ...persisted!,
        pendingHandoff: undefined,
      })
      const cleared = store.listPendingTurns().find((t) => t.id === 'pt-collab-v23')
      expect(cleared?.pendingHandoff).toBeUndefined()
      expect(cleared?.peerCollabFinalRound).toBe(true)
      expect(cleared?.peerCollabHopIndex).toBe(3)
    } finally {
      store.close()
    }
  })

  it('bounds prepared statement cache via LRU at <= 128 entries under 300 dynamic SQL shapes', () => {
    const dir = makeTempDir('workmate-db-lru-')
    const db = new BridgeDatabase(join(dir, DB_FILENAME))
    try {
      expect(MAX_PREPARED_STATEMENTS).toBe(128)
      const hotSql = 'SELECT 1 AS hot_probe'
      const hotStmtFirst = db.prepare(hotSql)
      expect(hotStmtFirst.get()).toEqual({ hot_probe: 1 })

      // Execute 300 distinct dynamic IN (?, ...) SQL shapes; keep touching hotSql mid-way
      for (let i = 1; i <= 300; i += 1) {
        const placeholders = Array.from({ length: (i % 15) + 1 }, () => '?').join(', ')
        const dynamicSql = `SELECT ${i} AS seq WHERE ${i} IN (${placeholders})`
        const args = Array.from({ length: (i % 15) + 1 }, (_, idx) => (idx === 0 ? i : -idx))
        const row = db.prepare(dynamicSql).get(...args) as { seq: number }
        expect(row.seq).toBe(i)
        if (i % 64 === 0) {
          // Refresh LRU recency of hotSql so it survives eviction
          expect(db.prepare(hotSql)).toBe(hotStmtFirst)
        }
        expect(db.preparedStatementCacheSize).toBeLessThanOrEqual(128)
      }

      expect(db.preparedStatementCacheSize).toBe(128)
      // hotSql was refreshed within the last 128 operations so its cached StatementSync stays resident
      expect(db.prepare(hotSql)).toBe(hotStmtFirst)
    } finally {
      db.close()
    }
  })

  it('fails fast when a migration version conflicts with a differently named applied migration, and allows non-contiguous version gaps (026 before 024/025)', () => {
    const dir = makeTempDir('workmate-mig-conflict-')
    const dbPath = join(dir, DB_FILENAME)
    const baseMigrations = ALL_MIGRATIONS.filter((m) => m.version <= 23)

    // 1. Apply 001..023 + a conflicting v24 migration.
    const conflictingV24 = {
      version: 24,
      name: '024_dream_session_watermarks',
      sql: 'CREATE TABLE IF NOT EXISTS test_watermark_probe (id TEXT PRIMARY KEY);',
    }
    const db1 = new BridgeDatabase(dbPath, { migrations: [...baseMigrations, conflictingV24] })
    db1.close({ checkpoint: true })

    // 2. Opening with a different migration sharing version 24 MUST throw immediately (never silently skip DDL).
    const collidingV24 = {
      version: 24,
      name: '024_wrong_duplicate_name',
      sql: 'CREATE TABLE IF NOT EXISTS should_never_be_skipped (id TEXT PRIMARY KEY);',
    }
    expect(
      () => new BridgeDatabase(dbPath, { migrations: [...baseMigrations, collidingV24] }),
    ).toThrow(/migration version conflict at v24.*024_dream_session_watermarks.*024_wrong_duplicate_name/)

    // 3. A DB that already applied 024 + 026 (without 025) cleanly backfills real 025_telemetry_index_slimming with zero conflict.
    const gapDir = makeTempDir('workmate-mig-gap-')
    const gapDbPath = join(gapDir, DB_FILENAME)
    const migrationsWithout025 = ALL_MIGRATIONS.filter((m) => m.version !== 25)
    const with024And026Only = new BridgeDatabase(gapDbPath, {
      migrations: migrationsWithout025,
    })
    try {
      expect(with024And026Only.getStats().schemaVersion).toBe(48)
      const tables = (
        with024And026Only
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as Array<{ name: string }>
      ).map((r) => r.name)
      expect(tables).toEqual(
        expect.arrayContaining([
          'collab_teams',
          'collab_team_group_bindings',
          'dream_session_watermarks',
        ]),
      )
      const colsBefore = (
        with024And026Only.prepare('PRAGMA table_info(telemetry_usage_events)').all() as Array<{
          name: string
        }>
      ).map((c) => c.name)
      expect(colsBefore).not.toContain('step_count')
      const idxBefore = (
        with024And026Only
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'telemetry_usage_events'",
          )
          .all() as Array<{ name: string }>
      ).map((r) => r.name)
      expect(idxBefore).toContain('idx_tel_events_bot_ts')
    } finally {
      with024And026Only.close({ checkpoint: true })
    }

    // Re-open the 024+026 DB with full ALL_MIGRATIONS (includes real 025_telemetry_index_slimming)
    const withReal025Backfill = new BridgeDatabase(gapDbPath, {
      migrations: ALL_MIGRATIONS,
    })
    try {
      expect(withReal025Backfill.getStats().schemaVersion).toBe(48)
      const applied = withReal025Backfill.listAppliedMigrations()
      expect(applied.some((m) => m.version === 24 && m.name === '024_dream_session_watermarks')).toBe(
        true,
      )
      expect(
        applied.some((m) => m.version === 25 && m.name === '025_telemetry_index_slimming'),
      ).toBe(true)
      expect(applied.some((m) => m.version === 26 && m.name === '026_collab_teams')).toBe(true)

      const tables = (
        withReal025Backfill
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as Array<{ name: string }>
      ).map((r) => r.name)
      expect(tables).toEqual(
        expect.arrayContaining([
          'collab_teams',
          'collab_team_group_bindings',
          'dream_session_watermarks',
        ]),
      )

      const colsAfter = withReal025Backfill
        .prepare('PRAGMA table_info(telemetry_usage_events)')
        .all() as Array<{ name: string; dflt_value: string | null }>
      const stepCountCol = colsAfter.find((c) => c.name === 'step_count')
      expect(stepCountCol).toBeDefined()
      expect(String(stepCountCol?.dflt_value ?? '')).toBe('1')

      const indexDefs = new Map(
        (
          withReal025Backfill
            .prepare(
              "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'telemetry_usage_events'",
            )
            .all() as Array<{ name: string; sql: string | null }>
        ).map((r) => [r.name, r.sql ?? '']),
      )
      expect(indexDefs.has('idx_tel_events_bot_ts')).toBe(false)
      expect(indexDefs.get('idx_tel_events_sender_ts')).toContain("WHERE sender_id != ''")
      expect(indexDefs.get('idx_tel_events_listener_ts')).toContain(
        "WHERE record_kind != 'llm_step'",
      )

      // Fresh DB created with current code uses INCREMENTAL auto_vacuum (2)
      const autoVacuumRow = withReal025Backfill.prepare('PRAGMA auto_vacuum').get() as Record<
        string,
        unknown
      >
      expect(Number(Object.values(autoVacuumRow)[0])).toBe(2)
    } finally {
      withReal025Backfill.close({ checkpoint: true })
    }
  })

  it('allows declared legacy migration alias 003_bridge_memory when upgrading a v22 DB to v26 without data loss, while still rejecting undeclared version conflicts', () => {
    const dir = makeTempDir('workmate-legacy-v3-alias-')
    const dbPath = join(dir, DB_FILENAME)
    const now = Date.now()

    // 1. Simulate a legacy v22 database whose v3 migration was historically named `003_bridge_memory`.
    const v22Migrations = ALL_MIGRATIONS.filter((m) => m.version <= 22)
    const legacyDb = new BridgeDatabase(dbPath, { migrations: v22Migrations })
    try {
      legacyDb
        .prepare("UPDATE schema_migrations SET name = '003_bridge_memory' WHERE version = 3")
        .run()
      legacyDb
        .prepare(
          `INSERT INTO memory_entries (
             id, bot_id, scope, scope_id, type, title, title_key, content,
             tags_json, confidence, pinned, status, created_at_ms, updated_at_ms, last_verified_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'mem-legacy-v3',
          'bot-alpha',
          'bot',
          '',
          'project',
          '历史记忆条目',
          '历史记忆条目',
          '从 v22 升级至 v26 后该条记忆必须完整保留',
          '["upgrade"]',
          'high',
          1,
          'active',
          now - 10_000,
          now - 5_000,
          now - 5_000,
        )
    } finally {
      legacyDb.close({ checkpoint: true })
    }

    // 2. Opening with full LarkBridgeStore (ALL_MIGRATIONS v1..v26) MUST succeed losslessly.
    const upgradedStore = new LarkBridgeStore(dir)
    try {
      expect(upgradedStore.getStorageStats().schemaVersion).toBe(48)
      const applied = upgradedStore.db.listAppliedMigrations()
      expect(applied.some((m) => m.version === 3 && m.name === '003_bridge_memory')).toBe(true)
      expect(applied.some((m) => m.version === 23 && m.name === '023_pending_turn_collab_state')).toBe(
        true,
      )
      expect(applied.some((m) => m.version === 24 && m.name === '024_dream_session_watermarks')).toBe(
        true,
      )
      expect(applied.some((m) => m.version === 25 && m.name === '025_telemetry_index_slimming')).toBe(
        true,
      )
      expect(applied.some((m) => m.version === 26 && m.name === '026_collab_teams')).toBe(true)

      const preserved = upgradedStore.getMemoryEntry('mem-legacy-v3')
      expect(preserved).toBeDefined()
      expect(preserved?.title).toBe('历史记忆条目')
      expect(preserved?.content).toBe('从 v22 升级至 v26 后该条记忆必须完整保留')
      expect(preserved?.pinned).toBe(true)
    } finally {
      upgradedStore.close()
    }

    // 3. Re-check undeclared conflict at v3 STILL fails fast (never silently bypassed).
    const conflictDir = makeTempDir('workmate-v3-illegal-conflict-')
    const conflictDbPath = join(conflictDir, DB_FILENAME)
    const badDb = new BridgeDatabase(conflictDbPath, { migrations: v22Migrations })
    try {
      badDb
        .prepare("UPDATE schema_migrations SET name = '003_unexpected_conflict' WHERE version = 3")
        .run()
    } finally {
      badDb.close({ checkpoint: true })
    }
    expect(() => new BridgeDatabase(conflictDbPath, { migrations: ALL_MIGRATIONS })).toThrow(
      /SQLite migration version conflict at v3.*003_unexpected_conflict.*003_memory/,
    )
  })

  it('migrates v27 schedule_bindings cleanly to v28 with default delegate_creator_identity=0 and preserves existing flag on partial updates', () => {
    const dir = makeTempDir('workmate-mig-028-')
    const dbPath = join(dir, DB_FILENAME)
    const v27Migrations = ALL_MIGRATIONS.filter((m) => m.version <= 27)
    expect(v27Migrations[v27Migrations.length - 1]?.version).toBe(27)

    const legacyDb = new BridgeDatabase(dbPath, { migrations: v27Migrations })
    try {
      expect(legacyDb.getStats().schemaVersion).toBe(27)
      legacyDb
        .prepare(
          `INSERT INTO schedule_bindings (
             schedule_id, enabled, delivery_mode, notify_on, send_intermediate,
             skip_non_workdays, targets_json, created_by_union_id, created_by_name,
             run_as_union_id, updated_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'sched-legacy-v27',
          1,
          'chat',
          'non_empty',
          0,
          0,
          JSON.stringify([{ botId: 'bot-a', chatId: 'oc_team' }]),
          'on_alice',
          'Alice',
          null,
          1_700_000_000_000,
        )
    } finally {
      legacyDb.close({ checkpoint: true })
    }

    // First open applies migration 028 and defaults existing rows to delegate_creator_identity = 0
    const store1 = new LarkBridgeStore(dir)
    try {
      expect(store1.getStorageStats().schemaVersion).toBe(48)
      expect(
        store1.db
          .listAppliedMigrations()
          .some((m) => m.version === 28 && m.name === '028_schedule_delegate_identity'),
      ).toBe(true)

      const rawDefault = store1.db
        .prepare('SELECT delegate_creator_identity FROM schedule_bindings WHERE schedule_id = ?')
        .get('sched-legacy-v27') as { delegate_creator_identity: number }
      expect(rawDefault.delegate_creator_identity).toBe(0)

      const legacyBinding = store1.getScheduleBinding('sched-legacy-v27')
      expect(legacyBinding).toBeDefined()
      expect(legacyBinding?.delegateCreatorIdentity).toBeUndefined()
      expect(legacyBinding?.createdByUnionId).toBe('on_alice')

      // Explicitly enable delegateCreatorIdentity
      const enabled = store1.upsertScheduleBinding({
        scheduleId: 'sched-legacy-v27',
        enabled: true,
        targets: [{ botId: 'bot-a', chatId: 'oc_team' }],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
        delegateCreatorIdentity: true,
      })
      expect(enabled.delegateCreatorIdentity).toBe(true)
      expect(enabled.createdByUnionId).toBe('on_alice')

      // Partial update omitting delegateCreatorIdentity MUST preserve true
      const partialUpdate = store1.upsertScheduleBinding({
        scheduleId: 'sched-legacy-v27',
        enabled: true,
        targets: [{ botId: 'bot-a', chatId: 'oc_team' }],
        deliveryMode: 'thread',
        notifyOn: 'always',
      })
      expect(partialUpdate.delegateCreatorIdentity).toBe(true)
      expect(partialUpdate.deliveryMode).toBe('thread')
      expect(partialUpdate.createdByUnionId).toBe('on_alice')

      // Explicitly passing false clears the flag back to 0
      const disabled = store1.upsertScheduleBinding({
        scheduleId: 'sched-legacy-v27',
        enabled: true,
        targets: [{ botId: 'bot-a', chatId: 'oc_team' }],
        deliveryMode: 'thread',
        notifyOn: 'always',
        delegateCreatorIdentity: false,
      })
      expect(disabled.delegateCreatorIdentity).toBeUndefined()
      const rawCleared = store1.db
        .prepare('SELECT delegate_creator_identity FROM schedule_bindings WHERE schedule_id = ?')
        .get('sched-legacy-v27') as { delegate_creator_identity: number }
      expect(rawCleared.delegate_creator_identity).toBe(0)
    } finally {
      store1.close()
    }

    // Re-opening store is idempotent at schema v28
    const store2 = new LarkBridgeStore(dir)
    try {
      expect(store2.getStorageStats().schemaVersion).toBe(48)
      expect(store2.getScheduleBinding('sched-legacy-v27')?.delegateCreatorIdentity).toBeUndefined()
    } finally {
      store2.close()
    }
  })

  it('preserves schedule_bindings identity and delegateCreatorIdentity columns across exportDbToV3Json and rollbackDbFromJson round-trip', () => {
    const dir = makeTempDir('workmate-sched-roundtrip-')
    const backupJsonPath = join(dir, 'backup-v3.json')

    const store1 = new LarkBridgeStore(dir)
    try {
      store1.upsertScheduleBinding({
        scheduleId: 'sched-delegated',
        enabled: true,
        targets: [{ botId: 'bot-a', chatId: 'oc_team' }],
        deliveryMode: 'thread',
        notifyOn: 'always',
        sendIntermediateMessages: true,
        skipNonWorkdays: true,
        createdByUnionId: 'on_alice',
        createdByName: 'Alice',
        runAsUnionId: 'on_bob',
        delegateCreatorIdentity: true,
      })
      store1.upsertScheduleBinding({
        scheduleId: 'sched-default-off',
        enabled: true,
        targets: [{ botId: 'bot-a', chatId: 'oc_team' }],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
        createdByUnionId: 'on_charlie',
        createdByName: 'Charlie',
      })

      const exported = exportDbToV3Json(store1.db, dir)
      expect(exported.scheduleBindings).toHaveLength(2)
      writeFileSync(backupJsonPath, JSON.stringify(exported, null, 2), 'utf8')
    } finally {
      store1.close()
    }

    // Rebuild SQLite from exported JSON via rollbackDbFromJson (exercises importParsedStateIntoDb)
    const rollback = rollbackDbFromJson(dir, backupJsonPath)
    expect(rollback.mode).toBe('rebuild_sqlite')
    expect(rollback.verification?.ok).toBe(true)

    const storeAfter = new LarkBridgeStore(dir)
    try {
      const delegated = storeAfter.getScheduleBinding('sched-delegated')
      expect(delegated).toEqual({
        scheduleId: 'sched-delegated',
        enabled: true,
        targets: [{ botId: 'bot-a', chatId: 'oc_team' }],
        deliveryMode: 'thread',
        notifyOn: 'always',
        sendIntermediateMessages: true,
        skipNonWorkdays: true,
        createdByUnionId: 'on_alice',
        createdByName: 'Alice',
        runAsUnionId: 'on_bob',
        delegateCreatorIdentity: true,
      })

      const defaultOff = storeAfter.getScheduleBinding('sched-default-off')
      expect(defaultOff).toEqual({
        scheduleId: 'sched-default-off',
        enabled: true,
        targets: [{ botId: 'bot-a', chatId: 'oc_team' }],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
        sendIntermediateMessages: false,
        createdByUnionId: 'on_charlie',
        createdByName: 'Charlie',
      })
      expect(defaultOff?.delegateCreatorIdentity).toBeUndefined()
    } finally {
      storeAfter.close()
    }
  })

  it('migrates v28 groups.config_json cleanly to v29 Plan B1 defaults while preserving explicit disables and legacy manual whitelists', () => {
    const dir = makeTempDir('workmate-mig-029-')
    const dbPath = join(dir, DB_FILENAME)
    const v28Migrations = ALL_MIGRATIONS.filter((m) => m.version <= 28)
    expect(v28Migrations[v28Migrations.length - 1]?.version).toBe(28)

    const legacyDb = new BridgeDatabase(dbPath, { migrations: v28Migrations })
    try {
      expect(legacyDb.getStats().schemaVersion).toBe(28)
      const insertGroup = legacyDb.prepare(
        `INSERT INTO groups (key, bot_id, chat_id, chat_name, enabled, listener_enabled, config_json, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )

      // 1. Missing `collab` field -> upgrades to enabled: true, autoLocalPeers: true
      insertGroup.run(
        'bot-a:oc_missing',
        'bot-a',
        'oc_missing',
        '无 collab 群',
        1,
        0,
        JSON.stringify({ key: 'bot-a:oc_missing', botId: 'bot-a', chatId: 'oc_missing', chatName: '无 collab 群', enabled: true }),
        1_700_000_000_000,
      )
      // 2. Old unmodified default (`enabled: false`, empty peers/coordinator, maxHops=4, waitSec=8) -> upgrades to auto
      insertGroup.run(
        'bot-a:oc_old_default',
        'bot-a',
        'oc_old_default',
        '旧默认群',
        1,
        0,
        JSON.stringify({
          key: 'bot-a:oc_old_default',
          botId: 'bot-a',
          chatId: 'oc_old_default',
          chatName: '旧默认群',
          enabled: true,
          collab: { enabled: false, peers: [], coordinatorOpenId: '', maxHops: 4, multiMentionWaitSec: 8 },
        }),
        1_700_000_000_000,
      )
      // 3a. Explicitly disabled with custom peers -> stays enabled: false
      insertGroup.run(
        'bot-a:oc_disabled_peers',
        'bot-a',
        'oc_disabled_peers',
        '显式关含名单群',
        1,
        0,
        JSON.stringify({
          key: 'bot-a:oc_disabled_peers',
          botId: 'bot-a',
          chatId: 'oc_disabled_peers',
          chatName: '显式关含名单群',
          enabled: true,
          collab: {
            enabled: false,
            peers: [{ openId: 'ou_beta', localBotId: 'bot-b', name: 'Beta', roleSummary: '研发' }],
            coordinatorOpenId: '',
            maxHops: 4,
            multiMentionWaitSec: 8,
          },
        }),
        1_700_000_000_000,
      )
      // 3b. Explicitly disabled with custom maxHops -> stays enabled: false
      insertGroup.run(
        'bot-a:oc_disabled_custom_hops',
        'bot-a',
        'oc_disabled_custom_hops',
        '显式关改轮次群',
        1,
        0,
        JSON.stringify({
          key: 'bot-a:oc_disabled_custom_hops',
          botId: 'bot-a',
          chatId: 'oc_disabled_custom_hops',
          chatName: '显式关改轮次群',
          enabled: true,
          collab: { enabled: false, peers: [], coordinatorOpenId: '', maxHops: 6, multiMentionWaitSec: 8 },
        }),
        1_700_000_000_000,
      )
      // 4. Legacy manually enabled group -> sets autoLocalPeers: false to preserve exact whitelist
      insertGroup.run(
        'bot-a:oc_legacy_manual',
        'bot-a',
        'oc_legacy_manual',
        '历史手动协作群',
        1,
        0,
        JSON.stringify({
          key: 'bot-a:oc_legacy_manual',
          botId: 'bot-a',
          chatId: 'oc_legacy_manual',
          chatName: '历史手动协作群',
          enabled: true,
          collab: {
            enabled: true,
            peers: [{ openId: 'ou_beta', localBotId: 'bot-b', name: 'Beta', roleSummary: '研发' }],
            coordinatorOpenId: 'ou_beta',
            maxHops: 6,
            multiMentionWaitSec: 8,
          },
        }),
        1_700_000_000_000,
      )
    } finally {
      legacyDb.close({ checkpoint: true })
    }

    const store = new LarkBridgeStore(dir)
    try {
      expect(store.getStorageStats().schemaVersion).toBe(48)
      expect(
        store.db
          .listAppliedMigrations()
          .some((m) => m.version === 29 && m.name === '029_default_group_collab'),
      ).toBe(true)

      const missing = store.getGroup('bot-a', 'oc_missing')
      expect(missing?.collab).toMatchObject({
        enabled: true,
        autoLocalPeers: true,
        excludedLocalBotIds: [],
        peers: [],
      })

      const oldDefault = store.getGroup('bot-a', 'oc_old_default')
      expect(oldDefault?.collab).toMatchObject({
        enabled: true,
        autoLocalPeers: true,
        excludedLocalBotIds: [],
        peers: [],
      })

      const disabledPeers = store.getGroup('bot-a', 'oc_disabled_peers')
      expect(disabledPeers?.collab.enabled).toBe(false)
      expect(disabledPeers?.collab.peers).toHaveLength(1)

      const disabledHops = store.getGroup('bot-a', 'oc_disabled_custom_hops')
      expect(disabledHops?.collab.enabled).toBe(false)
      expect(disabledHops?.collab.maxHops).toBe(6)

      const legacyManual = store.getGroup('bot-a', 'oc_legacy_manual')
      expect(legacyManual?.collab).toMatchObject({
        enabled: true,
        autoLocalPeers: false,
        excludedLocalBotIds: [],
        coordinatorOpenId: 'ou_beta',
        maxHops: 6,
      })
      expect(legacyManual?.collab.peers).toHaveLength(1)

      // Verify stored JSON contains native JSON booleans (not integer 0/1)
      const rawJson = (
        store.db
          .prepare('SELECT config_json FROM groups WHERE key = ?')
          .get('bot-a:oc_old_default') as { config_json: string }
      ).config_json
      const parsedRaw = JSON.parse(rawJson) as { collab: { enabled: unknown; autoLocalPeers: unknown } }
      expect(parsedRaw.collab.enabled).toBe(true)
      expect(parsedRaw.collab.autoLocalPeers).toBe(true)
    } finally {
      store.close()
    }
  })
})
