import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Context } from '@deepseek-ai/cordis'
import type { InboundLarkMessage, LarkBotTransport } from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LarkBridgeManager } from '../src/bridge-manager.js'
import {
  cleanupDreamingArtifactsDir,
  MAX_DREAM_JOURNAL_ENTRIES,
} from '../src/dreaming/artifact-writer.js'
import { dispatchLarkApiRequest } from '../src/http-api.js'
import {
  IDENTITY_RESOLVE_ALLOWED_DEDUP_WINDOW_MS,
  IdentityRepo,
  purgeExpiredPendingAuthMeta,
} from '../src/identity/identity-repo.js'
import { MemberIdentityService } from '../src/identity/identity-service.js'
import {
  shouldAuditIgnoredDecision,
  shouldRecordIgnoredAuditDetail,
} from '../src/inbound/ignore-policy.js'
import { InboundPayloadHydrator } from '../src/inbound/payload-hydrator.js'
import { MemoryService } from '../src/memory-service.js'
import { BridgeDatabase } from '../src/storage/database.js'
import { runDbCliCommand } from '../src/storage/db-cli.js'
import { MemoryRepo } from '../src/storage/memory-repo.js'
import { COMPACT_RAW_RETENTION_DAYS } from '../src/storage/observability/compaction.js'
import {
  computeMaxManagedSessions,
  MANAGED_SESSION_DREAM_PROTECT_MS,
} from '../src/storage/runtime-repo.js'
import { pruneExpiredSessionDirs } from '../src/storage/session-disk-pruner.js'
import { LarkBridgeStore } from '../src/store.js'
import { MAX_TRIAGE_STORED_TEXT_CHARS, TriageContextStore } from '../src/triage-service.js'

const execFileAsync = promisify(execFile)
const CLI_BIN = join(import.meta.dirname, '../../cli/bin/workmate.mjs')
const tempDirs: string[] = []

function makeTempDir(prefix = 'wm-pr4a-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeSilentCtx(): Context {
  return {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    get: () => undefined,
    inject: vi.fn(),
    effect: vi.fn(),
  } as unknown as Context
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('PR-4A Module 1.2: First-turn <system_reminder> static-first ordering', () => {
  it('orders static blocks (<role>, <proactive>, <collab_peers>, <listener>) strictly ahead of dynamic <memory> and <lark_context>', async () => {
    const dataDir = makeTempDir('wm-pr4a-hydrator-')
    const store = new LarkBridgeStore(dataDir)
    try {
      const bot = store.upsertBot({
        id: 'bot-a',
        name: 'Alpha',
        larkAppId: 'cli_demo_alpha',
        larkAppSecret: 'sec_demo_alpha',
        enabled: true,
        defaultWorkingDir: tmpdir(),
        role: { enabled: true, name: '架构师', systemPrompt: '负责架构设计。' },
        experimental: {
          proactive: {
            remindersEnabled: true,
            autoCodeEnabled: false,
            reminderCreationMode: 'silent',
          },
        },
      })
      const peer = store.upsertBot({
        id: 'bot-b',
        name: 'Beta',
        larkAppId: 'cli_demo_beta',
        larkAppSecret: 'sec_demo_beta',
        enabled: true,
        defaultWorkingDir: tmpdir(),
      })
      store.upsertGroup({
        botId: bot.id,
        chatId: 'oc_demo_team',
        chatName: '协作群',
        enabled: true,
        collab: {
          enabled: true,
          mode: 'local',
          maxHops: 4,
          peers: [{ botId: peer.id, name: peer.name, openId: 'ou_peer_beta', enabled: true }],
        },
      })
      const memory = new MemoryService(dataDir, store)
      memory.upsert({
        botId: bot.id,
        type: 'feedback',
        title: '核心规范',
        content: '保持简洁准确。',
      })

      const hydrator = new InboundPayloadHydrator({
        ctx: makeSilentCtx(),
        store,
        memory,
        peerCollab: {
          resolvePromptCollabRoster: () => ({
            role: 'member' as const,
            maxHops: 4,
            coordinatorName: 'Leader',
            peers: [{ botId: peer.id, name: 'Beta', mode: 'local' as const, responsibility: '独立审查' }],
          }),
        },
      } as unknown as ConstructorParameters<typeof InboundPayloadHydrator>[0])

      const msg: InboundLarkMessage = {
        botId: bot.id,
        larkAppId: bot.larkAppId,
        botOpenId: 'ou_bot_alpha',
        messageId: 'om_turn_1',
        chatId: 'oc_demo_team',
        chatType: 'group',
        msgType: 'text',
        senderOpenId: 'ou_user_1',
        senderType: 'user',
        text: '请检查告警',
        rawContent: '{"text":"请检查告警"}',
        mentions: [],
        imageKeys: [],
        createTimeMs: Date.now(),
      }

      const effectiveDecision = {
        action: 'agent' as const,
        trigger: 'listener' as const,
        routeKey: 'bot-a:oc_demo_team:om_turn_1',
        aliasRouteKeys: [],
        replyMode: 'reply' as const,
        useCard: true,
        allowSilentEmptyReply: true,
        workingDir: tmpdir(),
        workspaceName: 'tmp',
        userText: '请检查告警',
        roleReminder: '<role name="架构师">\n负责架构设计。\n</role>',
        turnReminders: ['<listener name="告警">\n监听规则说明\n</listener>'],
      }
      const blocks = await hydrator.buildBatchPrompt(
        bot,
        {
          state: { botOpenId: 'ou_bot_alpha', connected: true },
          getCachedUserName: () => 'Alex',
        } as unknown as LarkBotTransport,
        [
          {
            msg,
            senderName: 'Alex',
            decision: effectiveDecision as never,
            mediaCache: { admitImages: vi.fn() } as never,
          } as never,
        ],
        effectiveDecision as never,
        true,
        '协作群',
        'session-pr4a-first-turn',
        {} as never,
      )

      const textBlock = blocks.find((b) => b.type === 'text')
      const promptText = textBlock && 'text' in textBlock ? textBlock.text : ''
      const idxRole = promptText.indexOf('<role ')
      const idxProactive = promptText.indexOf('<proactive ')
      const idxCollab = promptText.indexOf('<collab_peers ')
      const idxListener = promptText.indexOf('<listener ')
      const idxMemory = promptText.indexOf('<memory ')
      const idxContext = promptText.indexOf('<lark_context ')

      expect(idxRole).toBeGreaterThan(-1)
      expect(idxProactive).toBeGreaterThan(idxRole)
      expect(idxCollab).toBeGreaterThan(idxProactive)
      expect(idxListener).toBeGreaterThan(idxCollab)
      expect(idxMemory).toBeGreaterThan(idxListener)
      expect(idxContext).toBeGreaterThan(idxMemory)
    } finally {
      store.close()
    }
  })
})

describe('PR-4A Module 2: Memory >1200 explicit error, batch get, multi-supersede, FTS5 skip/optimize, 90d TTL & Dreaming cleanup', () => {
  it('throws explicit error on >1200 char memory content, supports FTS5 skip-on-pin, 50-write auto-optimize, and 90d historical prune', () => {
    const dataDir = makeTempDir('wm-pr4a-memrepo-')
    const store = new LarkBridgeStore(dataDir)
    try {
      store.upsertBot({
        id: 'bot-m',
        name: 'MemBot',
        larkAppId: 'cli_demo_m',
        larkAppSecret: 'sec_demo_m',
        enabled: true,
        defaultWorkingDir: tmpdir(),
      })

      const oversized = '超长记忆正文'.repeat(210) // 1260 chars > 1200
      expect(() =>
        store.memoryRepo.upsert({
          botId: 'bot-m',
          type: 'project',
          title: '超长条目',
          content: oversized,
        }),
      ).toThrow(/记忆内容过长（当前 1260 字，上限 1200 字）/)

      const baseMs = Date.parse('2026-12-19T00:00:00Z')
      const created = store.memoryRepo.upsert(
        {
          botId: 'bot-m',
          type: 'feedback',
          title: 'FTS 跳过测试',
          content: '初始记忆正文内容。',
          tags: ['fts'],
        },
        baseMs,
      ).entry

      expect(() =>
        store.memoryRepo.update(created.id, { content: oversized }, baseMs + 1000),
      ).toThrow(/记忆内容过长/)

      // Spy on syncFts: pin/confidence/verified-only update MUST NOT invoke syncFts
      const syncFtsSpy = vi.spyOn(
        store.memoryRepo as unknown as { syncFts: (e: unknown) => void },
        'syncFts',
      )
      const pinned = store.memoryRepo.update(
        created.id,
        { pinned: true, confidence: 'medium', verified: true },
        baseMs + 2000,
      )
      expect(pinned?.pinned).toBe(true)
      expect(syncFtsSpy).not.toHaveBeenCalled()

      // Updating title/content/tags/status DOES invoke syncFts
      store.memoryRepo.update(created.id, { title: 'FTS 更新后标题' }, baseMs + 3000)
      expect(syncFtsSpy).toHaveBeenCalledTimes(1)
      syncFtsSpy.mockRestore()

      // 50 FTS writes trigger optimizeFts automatically
      const optimizeSpy = vi.spyOn(store.memoryRepo, 'optimizeFts')
      for (let i = 0; i < 55; i += 1) {
        store.memoryRepo.upsert(
          {
            botId: 'bot-m',
            type: 'reference',
            title: `批量索引条目 ${i}`,
            content: `用于触发 FTS5 自动 optimize 的内容 ${i}`,
          },
          baseMs + 10_000 + i,
        )
      }
      expect(optimizeSpy).toHaveBeenCalledTimes(1)
      store.memoryRepo.optimizeFts()
      optimizeSpy.mockRestore()

      // 90-day historical prune deletes >90d superseded/archived, keeps <90d history & ALL active (even >120d)
      const dayMs = 24 * 60 * 60_000
      const oldActive = store.memoryRepo.upsert(
        {
          botId: 'bot-m',
          type: 'feedback',
          title: '120天老但有效',
          content: '长期有效的核心规则',
        },
        baseMs - 120 * dayMs,
      ).entry
      const oldArchived = store.memoryRepo.upsert(
        {
          botId: 'bot-m',
          type: 'project',
          title: '100天已归档',
          content: '旧项目记录',
        },
        baseMs - 105 * dayMs,
      ).entry
      store.memoryRepo.archive(oldArchived.id, '过时', baseMs - 100 * dayMs)

      const oldSuperseded = store.memoryRepo.upsert(
        {
          botId: 'bot-m',
          type: 'project',
          title: '95天已替代',
          content: '旧结论',
        },
        baseMs - 100 * dayMs,
      ).entry
      store.memoryRepo.supersede(oldSuperseded.id, { reason: '已失效' }, baseMs - 95 * dayMs)

      const recentArchived = store.memoryRepo.upsert(
        {
          botId: 'bot-m',
          type: 'project',
          title: '30天已归档',
          content: '近期归档保留审计',
        },
        baseMs - 35 * dayMs,
      ).entry
      store.memoryRepo.archive(recentArchived.id, '近期归档', baseMs - 30 * dayMs)

      const pruned = store.memoryRepo.pruneHistoricalMemories(90, baseMs)
      expect(pruned).toBe(2)
      expect(store.memoryRepo.get(oldArchived.id)).toBeUndefined()
      expect(store.memoryRepo.get(oldSuperseded.id)).toBeUndefined()
      expect(store.memoryRepo.get(recentArchived.id)).toBeDefined()
      expect(store.memoryRepo.get(oldActive.id)?.status).toBe('active')
    } finally {
      store.close()
    }
  })

  it('supports batch memory get and multi-ID memory supersede (--into and new replacement) end-to-end via HTTP & CLI with strict cross-bot isolation', async () => {
    const dataDir = makeTempDir('wm-pr4a-cli-mem-')
    const store = new LarkBridgeStore(dataDir)
    const manager = new LarkBridgeManager(
      makeSilentCtx(),
      {
        dataDir,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 200,
        autoInstallCliAndSkill: false,
        syncGlobalCliAndSkill: false,
        enableInstanceLock: false,
      },
      store,
    )

    store.upsertBot({
      id: 'bot-one',
      name: 'BotOne',
      larkAppId: 'cli_demo_one',
      larkAppSecret: 'sec_demo_one',
      enabled: true,
      defaultWorkingDir: tmpdir(),
    })
    store.upsertBot({
      id: 'bot-two',
      name: 'BotTwo',
      larkAppId: 'cli_demo_two',
      larkAppSecret: 'sec_demo_two',
      enabled: true,
      defaultWorkingDir: tmpdir(),
    })

    const m1 = manager.memory.upsert({
      botId: 'bot-one',
      type: 'project',
      title: '碎片记忆 A',
      content: '规则片段 A',
    }).entry
    const m2 = manager.memory.upsert({
      botId: 'bot-one',
      type: 'project',
      title: '碎片记忆 B',
      content: '规则片段 B',
    }).entry
    const mTarget = manager.memory.upsert({
      botId: 'bot-one',
      type: 'project',
      title: '汇总权威记忆',
      content: '完整权威规则正文',
    }).entry
    const m3 = manager.memory.upsert({
      botId: 'bot-one',
      type: 'feedback',
      title: '旧规范 1',
      content: '旧细节 1',
    }).entry
    const m4 = manager.memory.upsert({
      botId: 'bot-one',
      type: 'feedback',
      title: '旧规范 2',
      content: '旧细节 2',
    }).entry
    const otherBotEntry = manager.memory.upsert({
      botId: 'bot-two',
      type: 'project',
      title: '其他伙伴私密记忆',
      content: '不可跨 Bot 批量读取',
    }).entry

    // Bind a session for bot-one so CLI scoped auth works
    store.upsertBinding({
      routeKey: 'bot-one:oc_test:om_1',
      sessionId: 'sess-bot-one',
      botId: 'bot-one',
      chatId: 'oc_test',
      chatType: 'group',
      workingDir: tmpdir(),
      trigger: 'mention',
      createdAtMs: Date.now(),
      lastActivityMs: Date.now(),
    })

    const cliToken = 'test-cli-token-pr4a'
    const apiCtx = makeSilentCtx()
    const server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', async () => {
        const rawBody = Buffer.concat(chunks).toString('utf8')
        const body = rawBody ? JSON.parse(rawBody) : undefined
        const reqPath = (req.url ?? '/').replace(/^\/api\/workmate/, '')
        const headers = req.headers as Record<string, string | undefined>
        const result = await dispatchLarkApiRequest(apiCtx, manager, {
          method: req.method ?? 'GET',
          path: reqPath,
          body,
          sessionId: headers['x-workmate-session-id'],
          isCliAuthenticated: headers.authorization === `Bearer ${cliToken}`,
          isOperatorAuthenticated: headers['x-workmate-operator-token'] === 'op-secret',
          principalKind: 'cli',
        })
        res.statusCode = result.status
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify(result.payload))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port

    const endpointFile = join(dataDir, 'endpoint.json')
    writeFileSync(
      endpointFile,
      JSON.stringify({
        apiBaseUrl: `http://127.0.0.1:${port}/api/workmate`,
        token: cliToken,
        operatorToken: 'op-secret',
      }),
    )

    try {
      const runCli = async (args: string[], extraEnv: Record<string, string> = {}) => {
        const cleanEnv: Record<string, string | undefined> = { ...process.env }
        for (const k of Object.keys(cleanEnv)) {
          if (
            k.startsWith('WORKMATE_') ||
            k.startsWith('DSH_') ||
            k.startsWith('AGY_') ||
            k.startsWith('ANTIGRAVITY_') ||
            k.startsWith('CODEX_') ||
            k.startsWith('CLAUDE_') ||
            k.startsWith('TRAE_')
          ) {
            delete cleanEnv[k]
          }
        }
        const { stdout } = await execFileAsync('node', [CLI_BIN, ...args], {
          env: {
            ...cleanEnv,
            WORKMATE_ENDPOINT_FILE: endpointFile,
            WORKMATE_DATA_DIR: dataDir,
            DSH_SESSION_ID: 'sess-bot-one',
            ...extraEnv,
          },
          encoding: 'utf8',
        })
        return JSON.parse(stdout)
      }

      // 1. CLI single memory get keeps `{ ok: true, entry }` shape
      const single = await runCli(['memory', 'get', m1.id, '--bot', 'bot-one'])
      expect(single.ok).toBe(true)
      expect(single.entry.id).toBe(m1.id)

      // 2. CLI batch memory get returns `{ ok: true, entries, missingIds }`
      const batch = await runCli(['memory', 'get', m1.id, m2.id, 'mem-nonexistent', '--bot', 'bot-one'])
      expect(batch.ok).toBe(true)
      expect(batch.entries.map((e: { id: string }) => e.id)).toEqual([m1.id, m2.id])
      expect(batch.missingIds).toEqual(['mem-nonexistent'])

      // 3. Cross-bot batch get fails closed with 403 for session-scoped caller
      const crossBotRes = await dispatchLarkApiRequest(apiCtx, manager, {
        method: 'GET',
        path: `/memory/batch?ids=${m1.id},${otherBotEntry.id}`,
        sessionId: 'sess-bot-one',
        isCliAuthenticated: true,
        isOperatorAuthenticated: false,
        principalKind: 'cli',
      })
      expect(crossBotRes.status).toBe(403)

      // 4. Oversized content returns HTTP 400 with explicit message
      const oversizedRes = await dispatchLarkApiRequest(apiCtx, manager, {
        method: 'POST',
        path: '/memory',
        sessionId: 'sess-bot-one',
        body: {
          botId: 'bot-one',
          type: 'project',
          title: '超限接口校验',
          content: '字'.repeat(1205),
        },
        isCliAuthenticated: false,
        principalKind: 'owner',
      })
      expect(oversizedRes.status).toBe(400)
      expect(String((oversizedRes.payload as { error?: string }).error)).toContain('记忆内容过长')

      // 5. CLI multi-ID supersede --into existing active target
      const mergedInto = await runCli([
        'memory',
        'supersede',
        m1.id,
        m2.id,
        '--reason',
        '合并碎片到权威记忆',
        '--into',
        mTarget.id,
        '--bot',
        'bot-one',
      ])
      expect(mergedInto.ok).toBe(true)
      expect(mergedInto.targetMode).toBe('existing')
      expect(mergedInto.replacementEntry.id).toBe(mTarget.id)
      expect(mergedInto.oldEntries).toHaveLength(2)
      expect(store.memoryRepo.get(m1.id)?.status).toBe('superseded')
      expect(store.memoryRepo.get(m1.id)?.supersededBy).toBe(mTarget.id)
      expect(store.memoryRepo.get(m2.id)?.supersededBy).toBe(mTarget.id)

      // 6. CLI multi-ID supersede creating one consolidated replacement (even reusing old title!)
      const mergedNew = await runCli([
        'memory',
        'supersede',
        m3.id,
        m4.id,
        '--reason',
        '合并两条旧规范为统一新规范',
        '--type',
        'feedback',
        '--title',
        '旧规范 1',
        '--content',
        '合并后的统一规范正文',
        '--bot',
        'bot-one',
      ])
      expect(mergedNew.ok).toBe(true)
      expect(mergedNew.targetMode).toBe('created')
      expect(mergedNew.replacementEntry.title).toBe('旧规范 1')
      expect(store.memoryRepo.get(m3.id)?.supersededBy).toBe(mergedNew.replacementEntry.id)
      expect(store.memoryRepo.get(m4.id)?.supersededBy).toBe(mergedNew.replacementEntry.id)
    } finally {
      server.close()
      await manager.stop()
      store.close()
    }
  })

  it('cleans extraneous scratch files under dreaming/<botId>/ and trims DREAMS.md to rolling 30 entries', () => {
    const dataDir = makeTempDir('wm-pr4a-dream-clean-')
    const dreamDir = join(dataDir, 'dreaming', 'bot-clean')
    mkdirSync(join(dreamDir, 'tmp-subdir'), { recursive: true })
    writeFileSync(join(dreamDir, 'state.json'), '{}')
    writeFileSync(join(dreamDir, 'listener-rules-weekly.md'), '# weekly')
    writeFileSync(join(dreamDir, 'scratch-notes.tmp'), 'temp')
    writeFileSync(join(dreamDir, 'ad-hoc-script.py'), 'print(1)')
    writeFileSync(join(dreamDir, 'tmp-subdir', 'junk.txt'), 'junk')

    const sections = Array.from(
      { length: 35 },
      (_, idx) => `## 2026-12-${String(idx + 1).padStart(2, '0')} · 03:30\n\n- 覆盖：测试条目 ${idx + 1}`,
    )
    writeFileSync(
      join(dreamDir, 'DREAMS.md'),
      `# Dreaming Journal — Demo\n\n${sections.join('\n\n')}\n`,
    )

    const res = cleanupDreamingArtifactsDir(dataDir, 'bot-clean')
    expect(res.removedEntries).toEqual(
      expect.arrayContaining(['scratch-notes.tmp', 'ad-hoc-script.py', 'tmp-subdir']),
    )
    expect(res.journalTrimmed).toBe(true)
    expect(existsSync(join(dreamDir, 'state.json'))).toBe(true)
    expect(existsSync(join(dreamDir, 'listener-rules-weekly.md'))).toBe(true)
    expect(existsSync(join(dreamDir, 'scratch-notes.tmp'))).toBe(false)
    expect(existsSync(join(dreamDir, 'tmp-subdir'))).toBe(false)

    const trimmedContent = readFileSync(join(dreamDir, 'DREAMS.md'), 'utf8')
    const keptHeaders = trimmedContent.match(/^## /gm) ?? []
    expect(keptHeaders).toHaveLength(MAX_DREAM_JOURNAL_ENTRIES)
  })
})

describe('PR-4A Module 3: SQLite slimming (3d retention, Migration 033 EXPLAIN QUERY PLAN, triage 600-char cap, auto_vacuum self-heal)', () => {
  it('enforces COMPACT_RAW_RETENTION_DAYS === 3 and Migration 033 indexes used by EXPLAIN QUERY PLAN under DQS=0', () => {
    expect(COMPACT_RAW_RETENTION_DAYS).toBe(3)

    const dataDir = makeTempDir('wm-pr4a-mig033-')
    const store = new LarkBridgeStore(dataDir)
    try {
      expect(store.getStorageStats().schemaVersion).toBe(34)

      const explainDetail = (sql: string, ...params: unknown[]): string => {
        const rows = store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as never[])) as Array<{
          detail?: string
        }>
        return rows.map((r) => String(r.detail ?? '')).join(' | ')
      }

      // 1. Per-bot time window scan uses rebuilt idx_tel_events_bot_chat_ts(bot_id, timestamp_ms DESC, chat_id)
      const botWindowPlan = explainDetail(
        `SELECT COUNT(*) FROM telemetry_usage_events WHERE bot_id = ? AND timestamp_ms >= ? AND timestamp_ms < ?`,
        'bot-1',
        1000,
        2000,
      )
      expect(botWindowPlan).toContain('idx_tel_events_bot_chat_ts')

      // 2. Non-llm_step kind/time query with `AND record_kind != 'llm_step'` uses partial idx_tel_events_kind_ts
      const kindPlan = explainDetail(
        `SELECT timestamp_ms, latency_ms FROM telemetry_usage_events
         WHERE record_kind IN ('turn', 'proactive') AND record_kind != 'llm_step'
           AND timestamp_ms >= ? AND timestamp_ms <= ?`,
        1000,
        2000,
      )
      expect(kindPlan).toContain('idx_tel_events_kind_ts')

      // 3. Session lookup query with `AND session_id != ''` uses partial idx_tel_events_session
      const sessionPlan = explainDetail(
        `SELECT timestamp_ms, total_tokens FROM telemetry_usage_events
         WHERE session_id = ? AND session_id != ''`,
        'session-demo-1',
      )
      expect(sessionPlan).toContain('idx_tel_events_session')

      // 4. Compaction scan uses idx_tel_events_ts
      const compactPlan = explainDetail(
        `SELECT MIN(timestamp_ms) FROM telemetry_usage_events
         WHERE timestamp_ms < ? AND record_kind = 'llm_step'`,
        2000,
      )
      expect(compactPlan).toContain('idx_tel_events_ts')
    } finally {
      store.close()
    }
  })

  it('truncates triage_context_scopes stored text to 600 chars', () => {
    const dataDir = makeTempDir('wm-pr4a-triage-cap-')
    const store = new LarkBridgeStore(dataDir)
    try {
      const ctxStore = new TriageContextStore({
        persistence: store,
        historyPersistDebounceMs: 0,
      })
      const hugeText = '长回复文本'.repeat(400) // 2000 chars
      const now = Date.now()
      ctxStore.recordWorkerReply('bot-1:oc_1:om_1', hugeText, now, {
        chatScopeKey: 'bot-1:oc_1',
        messageId: 'om_reply_1',
      })
      ctxStore.recordInboundMessage(
        'bot-1:oc_1',
        'bot-1:oc_1:om_1',
        { role: 'user', text: '入站超长日志'.repeat(300), timestampMs: now + 10, messageId: 'om_in_1' },
        now + 10,
      )

      const lastReply = ctxStore.getLastWorkerReply('bot-1:oc_1:om_1', { now: now + 20 })
      expect(lastReply).toBeDefined()
      expect(lastReply!.length).toBeLessThanOrEqual(MAX_TRIAGE_STORED_TEXT_CHARS)

      const persistedRows = store.loadTriageContextScopes(now - 60_000)
      expect(persistedRows.length).toBeGreaterThan(0)
      for (const row of persistedRows) {
        expect(row.payloadJson.length).toBeLessThan(2000)
      }
    } finally {
      store.close()
    }
  })

  it('migrates legacy auto_vacuum=NONE (0) SQLite DB to INCREMENTAL (2) when freelistBytes reaches threshold', () => {
    const dir = makeTempDir('wm-pr4a-autovac-')
    const dbPath = join(dir, 'legacy-av.db')

    // Create a legacy file explicitly in auto_vacuum = 0 (non-empty so BridgeDatabase keeps mode=0)
    const raw = new DatabaseSync(dbPath)
    raw.exec('PRAGMA auto_vacuum = NONE')
    raw.exec('CREATE TABLE bloat (id INTEGER PRIMARY KEY, pad TEXT)')
    raw.prepare('INSERT INTO bloat (pad) VALUES (?)').run('seed')
    raw.close()

    const db = new BridgeDatabase(dbPath)
    try {
      // Generate substantial freelist pages AFTER migrations finish so free pages stay on freelist
      const ins = db.prepare('INSERT INTO bloat (pad) VALUES (?)')
      const pad = 'X'.repeat(4000)
      db.transaction(() => {
        for (let i = 0; i < 120; i += 1) ins.run(pad)
      })
      db.exec('DELETE FROM bloat')

      const before = db.getAutoVacuumInfo()
      expect(before.mode).toBe(0)
      expect(before.freelistBytes).toBeGreaterThan(64 * 1024)

      // Below high threshold -> no-op
      const skipped = db.ensureIncrementalAutoVacuumIfNeeded(64 * 1024 * 1024)
      expect(skipped.migrated).toBe(false)
      expect(db.getAutoVacuumInfo().mode).toBe(0)

      // Above threshold -> migrates to INCREMENTAL (2) and shrinks DB
      const migrated = db.ensureIncrementalAutoVacuumIfNeeded(32 * 1024)
      expect(migrated.migrated).toBe(true)
      expect(migrated.afterBytes).toBeLessThan(migrated.beforeBytes)
      expect(db.getAutoVacuumInfo().mode).toBe(2)

      // Second call is an idempotent no-op
      const second = db.ensureIncrementalAutoVacuumIfNeeded(0)
      expect(second.migrated).toBe(false)
    } finally {
      db.close()
    }
  })
})

describe('PR-4A Module 4: managed_sessions lifecycle, disk session pruner & audit governance', () => {
  it('scales managed_sessions cap dynamically, protects active & <72h undreamed sessions, evicts internal first, and cascades cleanly', () => {
    expect(computeMaxManagedSessions(1)).toBe(1500)
    expect(computeMaxManagedSessions(5)).toBe(1500)
    expect(computeMaxManagedSessions(10)).toBe(2000)

    const dataDir = makeTempDir('wm-pr4a-managed-')
    const store = new LarkBridgeStore(dataDir)
    try {
      store.upsertBot({
        id: 'bot-life',
        name: 'LifeBot',
        larkAppId: 'cli_demo_life',
        larkAppSecret: 'sec_demo_life',
        enabled: true,
        defaultWorkingDir: tmpdir(),
      })

      const nowMs = Date.parse('2026-12-19T12:00:00Z')
      const dayMs = 24 * 60 * 60_000
      const insertStmt = store.db.prepare(
        `INSERT INTO managed_sessions (session_id, bot_id, chat_id, route_key, trigger, created_at_ms, last_activity_ms, archived_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      const insertExt = store.db.prepare(
        `INSERT INTO external_session_links (external_id, session_id, driver, updated_at_ms)
         VALUES (?, ?, 'codex', ?)`,
      )
      const insertWm = store.db.prepare(
        `INSERT INTO dream_session_watermarks (bot_id, session_id, last_activity_ms, last_event_seq, updated_at_ms)
         VALUES (?, ?, ?, 5, ?)`,
      )

      store.db.transaction(() => {
        // 1. 1 active human session (very old, still unarchived -> MUST survive)
        insertStmt.run('sess-active-old', 'bot-life', 'oc_1', 'r1', 'mention', nowMs - 200 * dayMs, nowMs - 200 * dayMs, null)
        // 2. 1 archived human session <72h without watermark -> MUST survive
        insertStmt.run('sess-undreamed-recent', 'bot-life', 'oc_1', 'r2', 'mention', nowMs - 10 * 3600_000, nowMs - 10 * 3600_000, nowMs - 9 * 3600_000)
        // 3. 1 archived human session <72h WITH watermark -> eligible tier 1, watermark MUST survive if evicted
        insertStmt.run('sess-dreamed-recent', 'bot-life', 'oc_1', 'r3', 'mention', nowMs - 20 * 3600_000, nowMs - 20 * 3600_000, nowMs - 19 * 3600_000)
        insertWm.run('bot-life', 'sess-dreamed-recent', nowMs - 20 * 3600_000, nowMs - 18 * 3600_000)
        // 4. 10 archived internal sessions (>72h) with external links & watermarks -> MUST be evicted FIRST
        for (let i = 0; i < 10; i += 1) {
          const sid = `sess-internal-${i}`
          insertStmt.run(sid, 'bot-life', 'oc_1', `ri-${i}`, 'listener', nowMs - 10 * dayMs, nowMs - (10 + i) * dayMs, nowMs - 9 * dayMs)
          insertExt.run(`ext-int-${i}`, sid, nowMs - 10 * dayMs)
          insertWm.run('bot-life', sid, nowMs - (10 + i) * dayMs, nowMs - 9 * dayMs)
        }
        // 5. 1,495 archived human sessions (4–20 days old) -> total = 1508 > cap 1500 (excess = 8)
        for (let i = 0; i < 1495; i += 1) {
          const sid = `sess-human-${i}`
          insertStmt.run(
            sid,
            'bot-life',
            'oc_1',
            `rh-${i}`,
            'mention',
            nowMs - 5 * dayMs,
            nowMs - (4 * dayMs + i * 1000),
            nowMs - 4 * dayMs,
          )
        }
      })

      const removed = store.pruneManagedSessions(nowMs)
      expect(removed).toBe(8)
      // Active and <72h undreamed human sessions survived
      expect(store.getManagedSession('sess-active-old')).toBeDefined()
      expect(store.getManagedSession('sess-undreamed-recent')).toBeDefined()
      // Oldest 8 internal sessions evicted FIRST (sess-internal-9 down to sess-internal-2), newer 2 survive
      expect(store.getManagedSession('sess-internal-9')).toBeUndefined()
      expect(store.getManagedSession('sess-internal-2')).toBeUndefined()
      expect(store.getManagedSession('sess-internal-0')).toBeDefined()
      expect(store.getManagedSession('sess-internal-1')).toBeDefined()
      // Cascade cleaned orphan external_session_links & >72h dream_session_watermarks for evicted internal sessions
      expect(store.hasExternalSessionLinkForSession('sess-internal-9')).toBe(false)
      expect(store.hasExternalSessionLinkForSession('sess-internal-0')).toBe(true)
      const wmGone = store.db
        .prepare('SELECT 1 FROM dream_session_watermarks WHERE session_id = ?')
        .get('sess-internal-9')
      expect(wmGone).toBeUndefined()
      // Human sessions untouched because internal sessions covered the entire excess!
      expect(store.getManagedSession('sess-human-1494')).toBeDefined()
      expect(MANAGED_SESSION_DREAM_PROTECT_MS).toBe(72 * 60 * 60_000)
    } finally {
      store.close()
    }
  })

  it('prunes expired 30d internal & 90d human session dirs while strictly preserving active, recent-inner-file & unknown native sessions', () => {
    const homeDir = makeTempDir('wm-pr4a-diskprune-')
    const dataDir = join(homeDir, 'workmate')
    const sessionsRoot = join(homeDir, 'sessions')
    const wsDir = join(sessionsRoot, '--demo-repo--')
    mkdirSync(wsDir, { recursive: true })

    const store = new LarkBridgeStore(dataDir)
    try {
      const nowMs = Date.parse('2026-12-19T12:00:00Z')
      const dayMs = 24 * 60 * 60_000

      const makeSessionDir = (name: string, ageDays: number, innerFileAgeDays = ageDays) => {
        const dir = join(wsDir, name)
        mkdirSync(dir, { recursive: true })
        const file = join(dir, 'events.jsonl')
        writeFileSync(file, '{"type":"test"}\n')
        const fileDate = new Date(nowMs - innerFileAgeDays * dayMs)
        const dirDate = new Date(nowMs - ageDays * dayMs)
        utimesSync(file, fileDate, fileDate)
        utimesSync(dir, dirDate, dirDate)
        return dir
      }

      // 1. Expired internal dreaming session (35d > 30d) -> DELETE
      const dirOldDream = makeSessionDir('session-dream-old', 35)
      store.db
        .prepare(
          `INSERT INTO dream_sessions (session_id, bot_id, status, date_key, last_activity_ms, payload_json)
           VALUES ('session-dream-old', 'bot-1', 'succeeded', '2026-11-10', ?, '{}')`,
        )
        .run(nowMs - 35 * dayMs)

      // 2. Fresh internal triage session (20d < 30d) -> KEEP
      const dirFreshTriage = makeSessionDir('session-triage-fresh', 20)
      store.db
        .prepare(
          `INSERT INTO triage_sessions (session_id, bot_id, chat_id, action, created_at_ms, last_activity_ms, payload_json)
           VALUES ('session-triage-fresh', 'bot-1', 'oc_1', 'silent', ?, ?, '{}')`,
        )
        .run(nowMs - 20 * dayMs, nowMs - 20 * dayMs)

      // 3. Silent listener session (35d > 30d, no replied telemetry) -> DELETE
      const dirSilentListener = makeSessionDir('session-listener-silent', 35)
      store.db
        .prepare(
          `INSERT INTO managed_sessions (session_id, bot_id, chat_id, trigger, created_at_ms, last_activity_ms, archived_at_ms)
           VALUES ('session-listener-silent', 'bot-1', 'oc_1', 'listener', ?, ?, ?)`,
        )
        .run(nowMs - 36 * dayMs, nowMs - 35 * dayMs, nowMs - 35 * dayMs)

      // 4. Replied listener session (45d < 90d) -> KEEP (treated as human 90d!)
      const dirRepliedListener = makeSessionDir('session-listener-replied', 45)
      store.db
        .prepare(
          `INSERT INTO managed_sessions (session_id, bot_id, chat_id, trigger, created_at_ms, last_activity_ms, archived_at_ms)
           VALUES ('session-listener-replied', 'bot-1', 'oc_1', 'listener', ?, ?, ?)`,
        )
        .run(nowMs - 46 * dayMs, nowMs - 45 * dayMs, nowMs - 45 * dayMs)
      store.db
        .prepare(
          `INSERT INTO telemetry_usage_events (id, timestamp_ms, record_kind, bot_id, chat_id, session_id, trigger, outcome)
           VALUES ('ev-rep-1', ?, 'turn', 'bot-1', 'oc_1', 'session-listener-replied', 'listener', 'replied')`,
        )
        .run(nowMs - 45 * dayMs)

      // 5. Archived human session 60d (<90d) -> KEEP; 95d (>90d) -> DELETE
      const dirHuman60 = makeSessionDir('session-human-60d', 60)
      const dirHuman95 = makeSessionDir('session-human-95d', 95)
      store.db
        .prepare(
          `INSERT INTO managed_sessions (session_id, bot_id, chat_id, trigger, created_at_ms, last_activity_ms, archived_at_ms)
           VALUES ('session-human-60d', 'bot-1', 'oc_1', 'mention', ?, ?, ?)`,
        )
        .run(nowMs - 61 * dayMs, nowMs - 60 * dayMs, nowMs - 60 * dayMs)
      store.db
        .prepare(
          `INSERT INTO managed_sessions (session_id, bot_id, chat_id, trigger, created_at_ms, last_activity_ms, archived_at_ms)
           VALUES ('session-human-95d', 'bot-1', 'oc_1', 'mention', ?, ?, ?)`,
        )
        .run(nowMs - 96 * dayMs, nowMs - 95 * dayMs, nowMs - 95 * dayMs)

      // 6. Unarchived human session 120d -> KEEP (invariant 2 & 4)
      const dirActive120 = makeSessionDir('session-human-unarchived', 120)
      store.db
        .prepare(
          `INSERT INTO managed_sessions (session_id, bot_id, chat_id, trigger, created_at_ms, last_activity_ms, archived_at_ms)
           VALUES ('session-human-unarchived', 'bot-1', 'oc_1', 'mention', ?, ?, NULL)`,
        )
        .run(nowMs - 120 * dayMs, nowMs - 120 * dayMs)

      // 7. In-flight activeSessionIds override (40d dreaming) -> KEEP
      const dirInFlight = makeSessionDir('session-dream-inflight', 40)
      store.db
        .prepare(
          `INSERT INTO dream_sessions (session_id, bot_id, status, date_key, last_activity_ms, payload_json)
           VALUES ('session-dream-inflight', 'bot-1', 'running', '2026-11-01', ?, '{}')`,
        )
        .run(nowMs - 40 * dayMs)

      // 8. Old dir (120d) with fresh inner file (5d) -> KEEP (invariant 5)
      const dirFreshInner = makeSessionDir('session-dream-fresh-inner', 120, 5)
      store.db
        .prepare(
          `INSERT INTO dream_sessions (session_id, bot_id, status, date_key, last_activity_ms, payload_json)
           VALUES ('session-dream-fresh-inner', 'bot-1', 'succeeded', '2026-08-01', ?, '{}')`,
        )
        .run(nowMs - 120 * dayMs)

      // 9. Unknown non-WorkMate native desktop session (200d old, NOT in any WorkMate table) -> NEVER DELETE!
      const dirNativeDesktop = makeSessionDir('session-native-desktop-001', 200)

      const res = pruneExpiredSessionDirs({
        sessionsRoot,
        db: store.db,
        activeSessionIds: new Set(['session-dream-inflight']),
        nowMs,
      })

      expect(res.deletedInternalDirs).toBe(2)
      expect(res.deletedHumanDirs).toBe(1)
      expect(res.skippedUnknown).toBe(1)
      expect(res.skippedActive).toBe(2)
      expect(existsSync(dirOldDream)).toBe(false)
      expect(existsSync(dirSilentListener)).toBe(false)
      expect(existsSync(dirHuman95)).toBe(false)

      expect(existsSync(dirFreshTriage)).toBe(true)
      expect(existsSync(dirRepliedListener)).toBe(true)
      expect(existsSync(dirHuman60)).toBe(true)
      expect(existsSync(dirActive120)).toBe(true)
      expect(existsSync(dirInFlight)).toBe(true)
      expect(existsSync(dirFreshInner)).toBe(true)
      expect(existsSync(dirNativeDesktop)).toBe(true)

      // Verify `db compact` CLI returns the new compaction summary fields cleanly
      store.close()
      const compactRes = runDbCliCommand('compact', { 'data-dir': dataDir })
      expect(compactRes.ok).toBe(true)
      expect(compactRes.prunedSessionDirs).toBeDefined()
      expect(typeof compactRes.prunedHistoricalMemories).toBe('number')
      expect(typeof compactRes.purgedExpiredPendingGrants).toBe('number')
    } finally {
      if (store.isOpen) store.close()
    }
  })

  it('suppresses deterministic listener noise from audit_events while keeping metrics, throttles identity resolve/allowed, audits markGrantAuthorized, and scrubs expired pending deviceCode', () => {
    const unmentioned = { botOpenId: 'ou_bot_self', mentions: [] }
    const mentionedBot = {
      botOpenId: 'ou_bot_self',
      mentions: [{ key: '@_user_1', openId: 'ou_bot_self', name: 'DemoBot' }],
    }
    expect(shouldAuditIgnoredDecision(unmentioned, 'listener_sender_type_excluded:bot')).toBe(true)
    expect(shouldRecordIgnoredAuditDetail(unmentioned, 'listener_sender_type_excluded:bot')).toBe(false)
    expect(shouldRecordIgnoredAuditDetail(unmentioned, 'listener_keyword_miss')).toBe(false)
    expect(shouldRecordIgnoredAuditDetail(mentionedBot, 'listener_sender_type_excluded:bot')).toBe(true)
    expect(shouldRecordIgnoredAuditDetail(unmentioned, 'listener_mention_excluded')).toBe(true)
    expect(shouldRecordIgnoredAuditDetail(unmentioned, 'p2p_not_allowed')).toBe(true)

    const dataDir = makeTempDir('wm-pr4a-identity-')
    const db = new BridgeDatabase(join(dataDir, 'workmate.db'))
    const repo = new IdentityRepo(db)
    const service = new MemberIdentityService({
      dataDir,
      db,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      resolveSessionOrigin: () => undefined,
    } as unknown as ConstructorParameters<typeof MemberIdentityService>[0])

    try {
      service.ensureMember({ unionId: 'on_alice', slug: 'alice', displayName: 'Alice' })

      // 1. markGrantAuthorized records action='grant', outcome='allowed' audit row
      service.markGrantAuthorized({
        unionIdOrSlug: 'on_alice',
        toolName: 'lark-cli',
        accountLabel: 'AliceWork',
      })
      const grantAudits = service.listAuditEvents({ unionId: 'on_alice', limit: 10 })
      expect(
        grantAudits.some(
          (e) => e.action === 'grant' && e.outcome === 'allowed' && e.toolName === 'lark-cli',
        ),
      ).toBe(true)

      // 2. High-frequency resolve/allowed is throttled within 10-min dedup window, while denied/auth_required are never throttled
      const t0 = Date.parse('2026-12-19T12:00:00Z')
      for (let i = 0; i < 20; i += 1) {
        repo.recordAudit(
          {
            unionId: 'on_alice',
            memberSlug: 'alice',
            toolName: 'git',
            action: 'resolve',
            outcome: 'allowed',
            sessionId: 'sess-burst-1',
          },
          t0 + i * 1000,
        )
      }
      expect(repo.getThrottledResolveAllowedCount()).toBe(19)
      const persistedAllowed = repo
        .listAuditEvents({ unionId: 'on_alice', toolName: 'git', limit: 50 })
        .filter((e) => e.action === 'resolve' && e.outcome === 'allowed')
      expect(persistedAllowed).toHaveLength(1)

      // After 10-min window passes, next resolve/allowed persists again
      repo.recordAudit(
        {
          unionId: 'on_alice',
          memberSlug: 'alice',
          toolName: 'git',
          action: 'resolve',
          outcome: 'allowed',
          sessionId: 'sess-burst-1',
        },
        t0 + IDENTITY_RESOLVE_ALLOWED_DEDUP_WINDOW_MS + 1000,
      )
      const persistedAfterWindow = repo
        .listAuditEvents({ unionId: 'on_alice', toolName: 'git', limit: 50 })
        .filter((e) => e.action === 'resolve' && e.outcome === 'allowed')
      expect(persistedAfterWindow).toHaveLength(2)

      // Denied / auth_required events are NEVER throttled
      for (let i = 0; i < 3; i += 1) {
        repo.recordAudit(
          {
            unionId: 'on_alice',
            toolName: 'gh',
            action: 'resolve',
            outcome: 'denied',
            sessionId: 'sess-burst-1',
          },
          t0 + i * 1000,
        )
      }
      const deniedAudits = repo.listAuditEvents({ unionId: 'on_alice', outcome: 'denied', limit: 10 })
      expect(deniedAudits).toHaveLength(3)

      // 3. purgeExpiredPendingAuthMeta scrubs sensitive fields from expired pending grants, leaves fresh pending intact
      repo.upsertGrant({
        unionId: 'on_alice',
        toolName: 'gh',
        status: 'pending',
        authMeta: {
          deviceCode: 'secret-device-code-expired',
          userCode: 'ABCD-1234',
          verificationUrl: 'https://example.invalid/device',
          completeToken: 'tok-secret-1',
          stateToken: 'state-secret-1',
          expiresAtMs: t0 - 60_000,
        },
      })
      repo.upsertGrant({
        unionId: 'on_alice',
        toolName: 'corp-cli',
        status: 'pending',
        authMeta: {
          deviceCode: 'fresh-device-code-valid',
          expiresAtMs: t0 + 600_000,
        },
      })

      const purgedCount = purgeExpiredPendingAuthMeta(db, t0)
      expect(purgedCount).toBe(1)

      const expiredGrant = repo.getGrant('on_alice', 'gh')
      expect(expiredGrant?.status).toBe('expired')
      expect(expiredGrant?.authMeta?.deviceCode).toBeUndefined()
      expect(expiredGrant?.authMeta?.userCode).toBeUndefined()
      expect(expiredGrant?.authMeta?.verificationUrl).toBeUndefined()
      expect(expiredGrant?.authMeta?.completeToken).toBeUndefined()
      expect(expiredGrant?.authMeta?.stateToken).toBeUndefined()

      const freshGrant = repo.getGrant('on_alice', 'corp-cli')
      expect(freshGrant?.status).toBe('pending')
      expect(freshGrant?.authMeta?.deviceCode).toBe('fresh-device-code-valid')
    } finally {
      service.dispose()
      db.close()
    }
  })
})
