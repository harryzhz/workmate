import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import {
  MEMORY_LAYER1_MAX_CHARS,
  composeMemoryReminder,
  type LarkMemoryEntry,
} from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LarkBridgeManager } from '../src/bridge-manager.js'
import { ensureCliAuthEndpoint, ensureOperatorAuth } from '../src/cli-support.js'
import { createLarkHttpHandler, type ConnectionAdmitter } from '../src/http-api.js'
import { MemoryService } from '../src/memory-service.js'
import { LarkBridgeStore } from '../src/store.js'

const execFileAsync = promisify(execFile)

const __dirname = dirname(fileURLToPath(import.meta.url))
const cliEntryPath = resolve(__dirname, '../../cli/bin/workmate.mjs')
const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeTempDir(prefix = 'lark-memory-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function invokeHandler(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
  opts: { method?: string; url: string; body?: unknown; headers?: Record<string, string> },
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolvePromise, reject) => {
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
        resolvePromise({ status, json: body ? JSON.parse(body) : {} })
      },
    } as unknown as ServerResponse

    Promise.resolve(handler(req, res)).catch(reject)
  })
}

describe('MemoryService: SOTA typed memory, scope isolation, FTS5 search, bi-temporal supersede & CLI/HTTP auth', () => {
  it('supports scope isolation, priority ranking, FTS5 + short-token LIKE search, bi-temporal supersede, Layer 1 budget & MEMORY.md projection', () => {
    const dataDir = makeTempDir()
    const repoA = makeTempDir('repo-a-')
    const repoB = makeTempDir('repo-b-')
    const store = new LarkBridgeStore(dataDir)
    const memory = new MemoryService(dataDir, store)

    store.upsertBot({
      id: 'bot-main',
      name: '研发助手',
      enabled: true,
      larkAppId: 'cli_demo_mem',
      larkAppSecret: 'sec_demo_mem',
      defaultWorkingDir: repoA,
    })

    // 1. Seed entries across types & scopes
    const refEntry = memory.upsert({
      botId: 'bot-main',
      scope: 'bot',
      type: 'reference',
      title: '发布监控看板入口',
      content: '灰度发布核心 P95 看板位于内部监控台 dashboard-release。',
      tags: ['ops', 'dashboard'],
    })
    expect(refEntry.action).toBe('created')

    const feedbackEntry = memory.upsert({
      botId: 'bot-main',
      scope: 'chat',
      scopeId: 'oc_group_alpha',
      type: 'feedback',
      title: '禁止在晚间自动合并 PR',
      content: '2026-11-24 团队明确要求 22:00 后仅做检查不自动合入主干。',
      tags: ['PR', '发版'],
      pinned: true,
    })
    expect(feedbackEntry.action).toBe('created')

    const otherGroupEntry = memory.upsert({
      botId: 'bot-main',
      scope: 'chat',
      scopeId: 'oc_group_beta',
      type: 'feedback',
      title: 'Beta 群专属静默规则',
      content: '此条仅在 Beta 群生效，绝不可泄露到 Alpha 群。',
    })
    expect(otherGroupEntry.entry.scopeId).toBe('oc_group_beta')

    const repoAEntry = memory.upsert({
      botId: 'bot-main',
      scope: 'workspace',
      scopeId: `${repoA}/`,
      type: 'project',
      title: '存储层迁移至 SQLite WAL',
      content: '2026-11-23 已完成全量迁移，旧 JSON 仅保留只读快照。',
      tags: ['sqlite', 'architecture'],
    })
    expect(repoAEntry.entry.scopeId).toBe(repoA)

    const repoBEntry = memory.upsert({
      botId: 'bot-main',
      scope: 'workspace',
      scopeId: repoB,
      type: 'project',
      title: 'RepoB 独立策略',
      content: '不应出现在 RepoA 会话中。',
    })
    expect(repoBEntry.entry.scopeId).toBe(repoB)

    // 2. Idempotent upsert by same (botId, scope, scopeId, normalized title)
    const idempotent = memory.upsert({
      botId: 'bot-main',
      scope: 'bot',
      type: 'reference',
      title: '  发布监控看板入口  ',
      content: '灰度发布核心 P95 与错误率看板位于 dashboard-release-v2。',
    })
    expect(idempotent.action).toBe('updated')
    expect(idempotent.entry.id).toBe(refEntry.entry.id)

    // 3. FTS5 trigram search (>= 3 chars Chinese & English) + short-token (< 3 chars) LIKE fallback
    const cjkHits = memory.list({ botId: 'bot-main', query: '自动合并' })
    expect(cjkHits.map((e) => e.id)).toContain(feedbackEntry.entry.id)

    const englishHits = memory.list({ botId: 'bot-main', query: 'SQLite' })
    expect(englishHits.map((e) => e.id)).toContain(repoAEntry.entry.id)

    const shortTokenHits = memory.list({ botId: 'bot-main', query: '发版' })
    expect(shortTokenHits.map((e) => e.id)).toContain(feedbackEntry.entry.id)

    // 4. Bi-temporal supersede: old fact invalidated non-destructively, replacement active
    const sup = memory.supersede(repoAEntry.entry.id, {
      reason: '2026-11-24 已升级至 SQLite WAL v3 并引入 FTS5 索引',
      replacement: {
        type: 'project',
        title: '存储层已升级至 SQLite WAL v3 + FTS5',
        content: '2026-11-24 已新增 memory_entries 与 trigram FTS5 检索表。',
        tags: ['sqlite', 'fts5'],
      },
    })
    expect(sup?.oldEntry.status).toBe('superseded')
    expect(sup?.oldEntry.supersededBy).toBe(sup?.replacementEntry?.id)
    expect(sup?.oldEntry.supersedeReason).toContain('FTS5')
    expect(sup?.replacementEntry?.status).toBe('active')

    // Active-only queries never surface superseded facts
    const activeEntries = memory.list({ botId: 'bot-main', status: 'active' })
    expect(activeEntries.map((e) => e.id)).not.toContain(repoAEntry.entry.id)
    expect(activeEntries.map((e) => e.id)).toContain(sup?.replacementEntry?.id)

    // History audit (`status: 'all'`) preserves superseded entry
    const allEntries = memory.list({ botId: 'bot-main', status: 'all' })
    expect(allEntries.map((e) => e.id)).toContain(repoAEntry.entry.id)

    // 5. Progressive Disclosure Layer 1 injection: compact Title-Only index + MEMORY.md pointer,
    //    strict scope isolation, pinned/type priority, and calibrated recall telemetry
    const mdPath = memory.memoryMarkdownPath('bot-main')
    const indexReminder = memory.composeFirstTurnReminder({
      botId: 'bot-main',
      chatId: 'oc_group_alpha',
      workingDir: repoA,
    })
    expect(indexReminder).toBeDefined()
    expect(indexReminder).toContain('<memory bot_id="bot-main" active="3"')
    expect(indexReminder).toContain(`file="${mdPath}"`)
    expect(indexReminder).toContain('禁止在晚间自动合并 PR')
    expect(indexReminder).toContain('存储层已升级至 SQLite WAL v3 + FTS5')
    expect(indexReminder).toContain('发布监控看板入口')
    // Compact Title-Only index omits truncated body excerpts and redundant CLI flag tutorial
    expect(indexReminder).not.toContain('22:00 后仅做检查')
    expect(indexReminder).not.toContain('memory upsert --type')
    expect(indexReminder!.length).toBeLessThan(450)
    // Must NEVER leak other group or other workspace memories or superseded facts
    expect(indexReminder).not.toContain('Beta 群专属静默规则')
    expect(indexReminder).not.toContain('RepoB 独立策略')
    expect(indexReminder).not.toContain('存储层迁移至 SQLite WAL')
    // Pinned feedback appears before project and reference
    expect(indexReminder!.indexOf('禁止在晚间自动合并 PR')).toBeLessThan(
      indexReminder!.indexOf('存储层已升级至 SQLite WAL v3 + FTS5'),
    )
    expect(indexReminder!.indexOf('存储层已升级至 SQLite WAL v3 + FTS5')).toBeLessThan(
      indexReminder!.indexOf('发布监控看板入口'),
    )
    // Passive Title-Only directory listing must NOT artificially inflate recallCount
    expect(memory.get(feedbackEntry.entry.id, { recordRecall: false })?.recallCount).toBe(0)

    // 5b. Unrelated query keeps Title-Only mode and zero false-positive expansion
    const unrelatedReminder = memory.composeFirstTurnReminder(
      { botId: 'bot-main', chatId: 'oc_group_alpha', workingDir: repoA },
      { queryText: '帮我看下今天 prompt 长度怎么优化' },
    )
    expect(unrelatedReminder).toBeDefined()
    expect(unrelatedReminder).not.toContain('相关记忆（命中当前话题')
    // Word-boundary guard: `prompt` must never false-match short ASCII tag `PR`
    expect(unrelatedReminder).not.toContain('22:00 后仅做检查')
    expect(memory.get(feedbackEntry.entry.id, { recordRecall: false })?.recallCount).toBe(0)

    // 5c. Query-Aware expansion: matching query expands top hits inline and records genuine recall
    //     ONLY for expanded entries (never leaking out-of-scope Beta group entries even on exact match)
    const matchedReminder = memory.composeFirstTurnReminder(
      { botId: 'bot-main', chatId: 'oc_group_alpha', workingDir: repoA },
      { queryText: '请问 SQLite FTS5 索引和 Beta 群专属静默规则 怎么看？' },
    )
    expect(matchedReminder).toBeDefined()
    expect(matchedReminder).toContain('相关记忆（命中当前话题')
    expect(matchedReminder).toContain('已新增 memory_entries 与 trigram FTS5 检索表')
    expect(matchedReminder).toContain('其余记忆目录')
    expect(matchedReminder).toContain('禁止在晚间自动合并 PR')
    expect(matchedReminder).not.toContain('Beta 群专属静默规则')
    // Expanded entry appears once (not duplicated in remaining directory)
    expect(matchedReminder!.split(sup!.replacementEntry!.id).length - 1).toBe(1)
    // Only the query-expanded entry gets its recallCount incremented
    expect(memory.get(sup!.replacementEntry!.id, { recordRecall: false })?.recallCount).toBe(1)
    expect(memory.get(feedbackEntry.entry.id, { recordRecall: false })?.recallCount).toBe(0)
    expect(memory.get(refEntry.entry.id, { recordRecall: false })?.recallCount).toBe(0)

    // 6. Human-auditable Markdown mirror strictly under <dataDir>/memory/<botId>/MEMORY.md (never in workDir/.local)
    expect(existsSync(mdPath)).toBe(true)
    expect(existsSync(join(repoA, '.local'))).toBe(false)
    const mdText = readFileSync(mdPath, 'utf8')
    expect(mdText).toContain('# Memory — 研发助手 (bot-main)')
    expect(mdText).toContain('禁止在晚间自动合并 PR')
    expect(mdText).toContain('存储层已升级至 SQLite WAL v3 + FTS5')
    expect(mdText).not.toContain('存储层迁移至 SQLite WAL')

    store.close()
  })

  it('keeps Layer 1 strictly budgeted with many entries and preserves high-priority title anchors when query hits expand', () => {
    const now = Date.now()
    const entries: LarkMemoryEntry[] = [
      {
        id: 'mem-pin0000001',
        botId: 'bot-scale',
        scope: 'workspace',
        scopeId: '/Users/demo/repo',
        type: 'feedback',
        title: '配置控制面保持单一真相，避免跨面板冲突',
        content: '同一行为控制逻辑收口在单一配置面。',
        tags: ['config', 'ui'],
        confidence: 'high',
        pinned: true,
        status: 'active',
        createdAtMs: now,
        updatedAtMs: now,
        lastVerifiedAtMs: now,
        recallCount: 0,
      },
      ...Array.from({ length: 28 }, (_, i) => ({
        id: `mem-item${String(i).padStart(6, '0')}`,
        botId: 'bot-scale',
        scope: 'bot' as const,
        scopeId: '',
        type: (i % 2 === 0 ? 'project' : 'reference') as 'project' | 'reference',
        title: i === 12 ? '隔离常驻 E2E 验收环境与工作流' : `常规长期记忆条目编号 ${i + 1}`,
        content:
          i === 12
            ? '使用独立的 E2E 测试实例与专用验收群执行 browser-smoke 与 feishu-smoke，全绿后再合入主干并执行优雅排空重启。'
            : `这是第 ${i + 1} 条用于测试预算控制的模拟长期记忆正文内容，包含足够多的字符以验证截断边界。`,
        tags: i === 12 ? ['e2e', 'testing'] : [`tag-${i}`],
        confidence: 'high' as const,
        pinned: false,
        status: 'active' as const,
        createdAtMs: now - i * 1000,
        updatedAtMs: now - i * 1000,
        lastVerifiedAtMs: now - i * 1000,
        recallCount: 0,
      })),
    ]

    const result = composeMemoryReminder({
      botId: 'bot-scale',
      entries,
      totalActiveCount: entries.length,
      queryText: '请问 e2e 验收环境怎么运行 browser-smoke',
      markdownPath: '/Users/demo/.workmate/workmate/memory/bot-scale/MEMORY.md',
    })
    expect(result).toBeDefined()
    expect(result!.reminder.length).toBeLessThanOrEqual(MEMORY_LAYER1_MAX_CHARS)
    expect(result!.expandedEntryIds).toEqual(['mem-item000012'])
    expect(result!.reminder).toContain('browser-smoke 与 feishu-smoke')
    // Pinned feedback anchor is still preserved in remaining directory
    expect(result!.reminder).toContain('配置控制面保持单一真相，避免跨面板冲突')
    // Omitted count note appears when capped by maxEntries/maxChars
    expect(result!.reminder).toMatch(/另有 \d+ 条/)
  })

  it('enforces HTTP auth boundaries (CLI soft-archive only, Owner hard-delete) and works end-to-end via lark-bridge memory CLI', async () => {
    const dataDir = makeTempDir()
    const workDir = makeTempDir('work-')
    const store = new LarkBridgeStore(dataDir)
    const memory = new MemoryService(dataDir, store)

    store.upsertBot({
      id: 'cli-bot',
      name: 'CLI 测试助手',
      enabled: true,
      larkAppId: 'cli_demo_cli',
      larkAppSecret: 'sec_demo_cli',
      defaultWorkingDir: workDir,
    })

    const cliAuth = ensureCliAuthEndpoint(dataDir, 'http://127.0.0.1:3880')
    const fakeCtx = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as Context
    const manager = {
      store,
      memory,
      cliAuth,
      listBotStatuses: () => [],
      resolveAgentContext: (sid?: string) =>
        sid === 'sess-ctx-1'
          ? { botId: 'cli-bot', chatId: 'oc_ctx_chat', workingDir: workDir }
          : {},
    } as unknown as LarkBridgeManager

    const admitter: ConnectionAdmitter = {
      admit: () => ({ peer: { principal: { kind: 'owner' } } }),
    }
    const handler = createLarkHttpHandler(fakeCtx, admitter, manager)

    // 1. CLI Bearer can create & auto-infer botId + chatId scope from sessionId
    const createRes = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/workmate/memory',
      headers: { authorization: `Bearer ${cliAuth.token}` },
      body: {
        sessionId: 'sess-ctx-1',
        scope: 'chat',
        type: 'user',
        title: '群内汇报偏好',
        content: '先给结论与数据，再列细节。',
      },
    })
    expect(createRes.status).toBe(201)
    const createdId = String((createRes.json.entry as { id: string }).id)
    expect((createRes.json.entry as { botId: string; scopeId: string }).botId).toBe('cli-bot')
    expect((createRes.json.entry as { scopeId: string }).scopeId).toBe('oc_ctx_chat')

    // GET /bots reports activeMemoryCount
    const botsRes = await invokeHandler(handler, { url: '/api/workmate/bots' })
    expect(botsRes.status).toBe(200)
    const botList = botsRes.json.bots as Array<{ id: string; activeMemoryCount?: number }>
    expect(botList.find((b) => b.id === 'cli-bot')?.activeMemoryCount).toBe(1)

    // 2. Unbound CLI Bearer is FORBIDDEN from physical hard delete (?hard=1)
    const cliHardDel = await invokeHandler(handler, {
      method: 'DELETE',
      url: `/api/workmate/memory/${encodeURIComponent(createdId)}?hard=1`,
      headers: { authorization: `Bearer ${cliAuth.token}` },
    })
    expect(cliHardDel.status).toBe(403)
    expect(cliHardDel.json.code).toBe('admin_cli_session_required')

    // 3. Spin up real ephemeral loopback HTTP server & exercise real `lark-bridge memory` CLI commands
    const server = createServer((req, res) => {
      void handler(req, res)
    })
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
    const addr = server.address() as { port: number }
    const apiBaseUrl = `http://127.0.0.1:${addr.port}/api/workmate`

    try {
      const runCli = async (args: string[]) => {
        const { stdout } = await execFileAsync(process.execPath, [cliEntryPath, ...args], {
          env: {
            ...process.env,
            WORKMATE_API_URL: apiBaseUrl,
            WORKMATE_CLI_TOKEN: cliAuth.token,
            DSH_SESSION_ID: 'sess-ctx-1',
          },
          encoding: 'utf8',
        })
        return JSON.parse(stdout) as Record<string, unknown>
      }

      const upserted = await runCli([
        'memory',
        'upsert',
        '--type',
        'feedback',
        '--title',
        '接口测试使用模拟桩',
        '--content',
        '禁止在自动化单测中请求线上外部 API。',
        '--tags',
        'testing,mock',
        '--pin',
      ])
      expect(upserted.ok).toBe(true)
      const memId = String((upserted.entry as { id: string }).id)

      // Owner Web UI live search must NOT increment recallCount
      const webSearch = await invokeHandler(handler, {
        url: `/api/workmate/memory?botId=cli-bot&q=${encodeURIComponent('模拟桩')}`,
      })
      expect(webSearch.status).toBe(200)
      expect(memory.get(memId, { recordRecall: false })?.recallCount).toBe(0)

      // CLI `memory search` DOES count as a real Agent recall
      const searched = await runCli(['memory', 'search', '模拟桩'])
      expect(searched.ok).toBe(true)
      expect((searched.entries as Array<{ id: string }>).map((e) => e.id)).toContain(memId)
      expect(memory.get(memId, { recordRecall: false })?.recallCount).toBe(1)

      const got = await runCli(['memory', 'get', memId])
      expect((got.entry as { pinned: boolean }).pinned).toBe(true)
      expect((got.entry as { recallCount: number }).recallCount).toBe(2)

      const superseded = await runCli([
        'memory',
        'supersede',
        memId,
        '--reason',
        '补充离线契约测试要求',
        '--title',
        '接口测试使用模拟桩与契约测试',
        '--content',
        '所有单测使用本地模拟桩，并覆盖契约边界。',
      ])
      expect(superseded.ok).toBe(true)
      const replacementId = String((superseded.replacementEntry as { id: string }).id)
      expect((superseded.oldEntry as { status: string }).status).toBe('superseded')

      const forgotten = await runCli(['memory', 'forget', replacementId, '--reason', '测试清理'])
      expect(forgotten.ok).toBe(true)
      expect((forgotten.entry as { status: string }).status).toBe('archived')
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }

    // 4. Owner Web session CAN physically hard-delete
    const ownerHardDel = await invokeHandler(handler, {
      method: 'DELETE',
      url: `/api/workmate/memory/${encodeURIComponent(createdId)}?hard=1`,
    })
    expect(ownerHardDel.status).toBe(200)
    expect(memory.get(createdId, { recordRecall: false })).toBeUndefined()

    store.close()
  })

  it('derives workingDir from real AgentToolFacade across executingTurn/binding/reminder/schedule and enforces upsert supersede & bot isolation', async () => {
    const dataDir = makeTempDir('lark-mem-ctx-')
    const repoMain = makeTempDir('repo-main-')
    const repoOther = makeTempDir('repo-other-')
    const repoReminder = makeTempDir('repo-rem-')
    const store = new LarkBridgeStore(dataDir)

    store.upsertBot({
      id: 'bot-a',
      name: '助手 A',
      enabled: false,
      larkAppId: 'cli_mem_a',
      larkAppSecret: 'sec_a',
      defaultWorkingDir: repoMain,
    })
    store.upsertBot({
      id: 'bot-b',
      name: '助手 B',
      enabled: false,
      larkAppId: 'cli_mem_b',
      larkAppSecret: 'sec_b',
      defaultWorkingDir: repoOther,
    })
    store.upsertBinding({
      routeKey: 'cli_mem_a:oc_team:om_root_1',
      botId: 'bot-a',
      botName: '助手 A',
      larkAppId: 'cli_mem_a',
      chatId: 'oc_team',
      chatName: '研发群',
      workspaceName: 'repo-main',
      sessionId: 'sess-binding-1',
      agentPreset: 'standard',
      workingDir: repoMain,
      trigger: 'mention',
      createdAtMs: 1000,
      lastActivityMs: 1000,
    })
    store.upsertReminder({
      id: 'rem-ctx-1',
      title: '核查任务',
      prompt: '核查状态',
      scheduledAt: '2026-11-26T01:00:00.000Z',
      status: 'running',
      workingDir: repoReminder,
      lastSessionId: 'sess-rem-1',
      origin: {
        botId: 'bot-a',
        botName: '助手 A',
        larkAppId: 'cli_mem_a',
        chatType: 'group',
        chatId: 'oc_team',
        deliveryMode: 'thread',
      },
      mentions: [{ openId: 'ou_owner', name: 'Alex' }],
      createdAtMs: 1000,
      updatedAtMs: 1000,
    })

    const fakeCtx = {
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
      sessions: {
        get: (sid: string) =>
          sid === 'sess-sched-1' ? { id: sid, header: { cwd: repoOther } } : undefined,
      },
      llm: { listProviders: () => [] },
      on: () => () => {},
      get: () => undefined,
    } as unknown as Context

    const manager = new LarkBridgeManager(
      fakeCtx,
      {
        dataDir,
        publicBaseUrl: 'http://127.0.0.1:3880',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 50,
        autoInstallCliAndSkill: false,
      },
      store,
    )

    // Inject active executing turn (PR #43 highest-priority path) and schedule context
    vi.spyOn(manager.inbound, 'getExecutingTurnContext').mockImplementation((sid: string) =>
      sid === 'sess-exec-1'
        ? {
            botId: 'bot-a',
            larkAppId: 'cli_mem_a',
            chatId: 'oc_team',
            chatType: 'group',
            chatName: '研发群',
            workingDir: repoMain,
            routeKey: 'cli_mem_a:oc_team:om_exec_1',
            messageId: 'om_exec_1',
            replyMode: 'new-topic',
            replyToMessageId: 'om_exec_1',
            replyInThread: true,
          }
        : undefined,
    )
    vi.spyOn(manager.schedules, 'getActiveSessionContext').mockImplementation((sid: string) =>
      sid === 'sess-sched-1'
        ? {
            scheduleId: 'sched-1',
            title: '每日巡检',
            deliveryMode: 'chat',
            notifyOn: 'non_empty',
            targets: [{ botId: 'bot-a', chatId: 'oc_team' }],
          }
        : undefined,
    )

    // 1. Real resolveAgentContext returns workingDir across all 4 bound paths
    expect(manager.resolveAgentContext('sess-exec-1').workingDir).toBe(repoMain)
    expect(manager.resolveAgentContext('sess-binding-1').workingDir).toBe(repoMain)
    expect(manager.resolveAgentContext('sess-rem-1').workingDir).toBe(repoReminder)
    expect(manager.resolveAgentContext('sess-sched-1').workingDir).toBe(repoOther)

    // 2. HTTP /memory with scope=workspace derives scopeId automatically via executingTurn
    const admitter: ConnectionAdmitter = { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }
    const handler = createLarkHttpHandler(fakeCtx, admitter, manager)
    const cliHeaders = { authorization: `Bearer ${manager.cliAuth.token}` }

    const otherWsMem = manager.memory.upsert({
      botId: 'bot-a',
      scope: 'workspace',
      scopeId: repoOther,
      type: 'project',
      title: '其他仓库规范',
      content: '仅属于 repoOther。',
    })
    const createdWs = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/workmate/memory',
      headers: cliHeaders,
      body: {
        sessionId: 'sess-exec-1',
        scope: 'workspace',
        type: 'project',
        title: '主仓库测试规范',
        content: '必须通过全量单元测试。',
      },
    })
    expect(createdWs.status).toBe(201)
    expect((createdWs.json.entry as { scopeId: string }).scopeId).toBe(repoMain)

    const listedWs = await invokeHandler(handler, {
      url: '/api/workmate/memory?sessionId=sess-exec-1&scope=workspace',
      headers: cliHeaders,
    })
    expect(listedWs.status).toBe(200)
    const ids = (listedWs.json.entries as Array<{ id: string }>).map((e) => e.id)
    expect(ids).toContain((createdWs.json.entry as { id: string }).id)
    expect(ids).not.toContain(otherWsMem.entry.id)

    // 3. Upsert updating an existing id WITH supersedesId still transitions old entry to superseded
    const oldFact = manager.memory.upsert({
      botId: 'bot-a',
      scope: 'bot',
      type: 'reference',
      title: '旧版接口地址',
      content: '使用 v1 端点。',
    })
    const targetFact = manager.memory.upsert({
      botId: 'bot-a',
      scope: 'bot',
      type: 'reference',
      title: '新版接口地址',
      content: '使用 v2 端点。',
    })
    const updatedWithSupersede = manager.memory.upsert({
      id: targetFact.entry.id,
      botId: 'bot-a',
      scope: 'bot',
      type: 'reference',
      title: '新版接口地址（最终）',
      content: '全量切换至 v2 端点。',
      supersedesId: oldFact.entry.id,
      supersedeReason: 'v1 已下线',
    })
    expect(updatedWithSupersede.action).toBe('updated')
    expect(updatedWithSupersede.supersededEntry?.id).toBe(oldFact.entry.id)
    expect(updatedWithSupersede.supersededEntry?.status).toBe('superseded')
    expect(manager.memory.get(oldFact.entry.id, { recordRecall: false })?.supersededBy).toBe(
      targetFact.entry.id,
    )

    // 4. Cross-bot overwrite via explicit id is rejected
    expect(() =>
      manager.memory.upsert({
        id: targetFact.entry.id,
        botId: 'bot-b',
        scope: 'bot',
        type: 'reference',
        title: '越权篡改',
        content: '尝试覆写其他智能体的记忆。',
      }),
    ).toThrow(/禁止跨智能体修改/)
    expect(manager.memory.get(targetFact.entry.id, { recordRecall: false })?.botId).toBe('bot-a')

    // 5. Lightweight verify refreshes lastVerifiedAtMs without modifying updatedAtMs/content,
    //    tracks verified count separately from mutations, and enforces cross-bot isolation
    const beforeVerify = manager.memory.get(targetFact.entry.id, { recordRecall: false })!
    const tracker = manager.memory.beginMutationTracker('bot-a')
    const verifyRes = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/workmate/memory/verify',
      headers: cliHeaders,
      body: {
        sessionId: 'sess-exec-1',
        botId: 'bot-a',
        ids: [targetFact.entry.id, 'mem-nonexistent'],
      },
    })
    expect(verifyRes.status).toBe(200)
    expect(verifyRes.json.verifiedIds).toEqual([targetFact.entry.id])
    expect(verifyRes.json.missingIds).toEqual(['mem-nonexistent'])
    const afterVerify = manager.memory.get(targetFact.entry.id, { recordRecall: false })!
    expect(afterVerify.lastVerifiedAtMs).toBeGreaterThanOrEqual(beforeVerify.lastVerifiedAtMs)
    expect(afterVerify.updatedAtMs).toBe(beforeVerify.updatedAtMs)
    expect(afterVerify.content).toBe(beforeVerify.content)
    expect(tracker.snapshot()).toEqual({ created: 0, updated: 0, superseded: 0, archived: 0, verified: 1 })
    expect(tracker.totalMutations()).toBe(0)
    tracker.dispose()

    // Cross-bot verify is rejected with 403
    const crossBotVerify = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/workmate/memory/verify',
      headers: cliHeaders,
      body: {
        sessionId: 'sess-exec-1',
        botId: 'bot-b',
        ids: [targetFact.entry.id],
      },
    })
    expect(crossBotVerify.status).toBe(403)

    // Agent CLI verify with unresolved session fails closed with 403
    const unresolvedVerify = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/workmate/memory/verify',
      headers: cliHeaders,
      body: {
        sessionId: 'sess-unknown',
        ids: [targetFact.entry.id],
      },
    })
    expect(unresolvedVerify.status).toBe(403)

    await manager.stop()
  })

  it('supports `workmate memory verify` CLI end-to-end against local HTTP server', async () => {
    const dataDir = makeTempDir('lark-mem-verify-cli-')
    const store = new LarkBridgeStore(dataDir)
    const memory = new MemoryService(dataDir, store)
    store.upsertBot({
      id: 'cli-bot',
      name: 'CLI 助手',
      enabled: true,
      larkAppId: 'cli_verify_test',
      larkAppSecret: 'sec_verify_test',
      defaultWorkingDir: dataDir,
    })
    const created = memory.upsert(
      {
        botId: 'cli-bot',
        type: 'project',
        title: '远端校验锚点测试',
        content: '核验时间戳刷新后不应改动 updatedAtMs。',
      },
      Date.now() - 10 * 24 * 60 * 60_000,
    )

    let port = 0
    const cliAuth = ensureCliAuthEndpoint(dataDir, 'http://127.0.0.1:1')
    const operatorAuth = ensureOperatorAuth(dataDir)
    const manager = {
      store,
      memory,
      cliAuth,
      operatorAuth,
      resolveAgentContext: () => ({ bound: false }),
    } as unknown as LarkBridgeManager
    const admitter: ConnectionAdmitter = { admit: () => null }
    const handler = createLarkHttpHandler({} as Context, admitter, manager)
    const server = createServer((req, res) => {
      void handler(req, res)
    })
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', res))
    try {
      const addr = server.address()
      port = typeof addr === 'object' && addr ? addr.port : 0
      ensureCliAuthEndpoint(dataDir, `http://127.0.0.1:${port}`)

      const { stdout } = await execFileAsync(
        process.execPath,
        [cliEntryPath, 'memory', 'verify', created.entry.id, '--bot', 'cli-bot'],
        {
          env: {
            ...process.env,
            WORKMATE_API_URL: `http://127.0.0.1:${port}/api/workmate`,
            WORKMATE_CLI_TOKEN: cliAuth.token,
            WORKMATE_OPERATOR_TOKEN: operatorAuth.token,
            WORKMATE_DATA_DIR: dataDir,
            DSH_SESSION_ID: '',
            DSH_IN_AGENT_SESSION: '',
            ANTIGRAVITY_CONVERSATION_ID: '',
            CLAUDE_SESSION_ID: '',
            CODEX_THREAD_ID: '',
          },
          encoding: 'utf8',
        },
      )
      const parsed = JSON.parse(stdout) as { ok: boolean; verifiedIds: string[] }
      expect(parsed.ok).toBe(true)
      expect(parsed.verifiedIds).toEqual([created.entry.id])

      const refreshed = memory.get(created.entry.id, { recordRecall: false })!
      expect(refreshed.lastVerifiedAtMs).toBeGreaterThan(created.entry.lastVerifiedAtMs)
      expect(refreshed.updatedAtMs).toBe(created.entry.updatedAtMs)
    } finally {
      await new Promise<void>((res) => server.close(() => res()))
      store.close()
    }
  })

  it('preserves short CJK/ASCII tokens in mixed FTS5 queries, purges inactive rows from FTS5, and pushes scope filters to SQL past 200 entries', async () => {
    const dataDir = makeTempDir('lark-mem-scale-')
    const store = new LarkBridgeStore(dataDir)
    const memory = new MemoryService(dataDir, store)

    store.upsertBot({
      id: 'scale-bot',
      name: '规模化测试助手',
      enabled: true,
      larkAppId: 'cli_scale_mem',
      larkAppSecret: 'sec_scale_mem',
      defaultWorkingDir: dataDir,
    })

    // 1. Mixed long + short query ("WorkMate 限流") MUST enforce BOTH tokens and never silently drop "限流"
    const onlyWorkmate = memory.upsert({
      botId: 'scale-bot',
      scope: 'bot',
      type: 'project',
      title: 'WorkMate 构建与打包流程',
      content: '使用 pnpm build 生成双端产物。',
      tags: ['workmate', 'build'],
    })
    const workmateRateLimit = memory.upsert({
      botId: 'scale-bot',
      scope: 'bot',
      type: 'feedback',
      title: 'WorkMate 接口限流排查规范',
      content: '遇到飞书开放平台限流时必须退避重试并记录审计事件。',
      tags: ['workmate', '限流'],
    })

    const mixedHits = memory.list({ botId: 'scale-bot', query: 'WorkMate 限流' })
    expect(mixedHits.map((e) => e.id)).toEqual([workmateRateLimit.entry.id])
    expect(mixedHits.map((e) => e.id)).not.toContain(onlyWorkmate.entry.id)

    // Non-existent short token with valid long token returns 0 hits (never ignores short token)
    const zeroHits = memory.list({ botId: 'scale-bot', query: 'WorkMate 暗号' })
    expect(zeroHits).toEqual([])

    // 2. Inactive (superseded / archived) entries are removed from memory_entries_fts while still searchable via status='history'
    const sup = memory.supersede(onlyWorkmate.entry.id, {
      reason: '旧打包命令已淘汰',
      replacement: {
        type: 'project',
        title: 'WorkMate 新版打包规范',
        content: '统一通过根目录 pnpm build 构建。',
        tags: ['workmate'],
      },
    })
    expect(sup?.oldEntry.status).toBe('superseded')
    const activeSearchAfterSupersede = memory.list({ botId: 'scale-bot', query: '构建与打包流程' })
    expect(activeSearchAfterSupersede).toEqual([])
    const historySearch = memory.list({
      botId: 'scale-bot',
      status: 'history',
      query: '已淘汰',
    })
    expect(historySearch.map((e) => e.id)).toEqual([onlyWorkmate.entry.id])

    // 3. Utility ranking: heavily recalled feedback verified 5 days ago beats zero-recall feedback freshly verified
    const now = Date.now()
    const dayMs = 24 * 60 * 60_000
    const hotRule = memory.upsert(
      {
        botId: 'scale-bot',
        scope: 'chat',
        scopeId: 'oc_group_target',
        type: 'feedback',
        title: '高频命中核心红线',
        content: '每次发布前务必先跑隔离 E2E 验收。',
        tags: ['e2e'],
      },
      now - 5 * dayMs,
    )
    for (let i = 0; i < 6; i += 1) {
      store.recordMemoryRecalls([hotRule.entry.id], now - dayMs)
    }
    const coldRule = memory.upsert(
      {
        botId: 'scale-bot',
        scope: 'chat',
        scopeId: 'oc_group_target',
        type: 'feedback',
        title: '刚核验过的零召回冷规则',
        content: '极少触发的边缘提醒。',
      },
      now,
    )

    // 4. Seed 220 newer memories in another chat (`oc_group_noisy`) so total active > 220;
    //    SQL scope pushdown guarantees `oc_group_target` memories are NEVER crowded out of Layer 1!
    for (let i = 0; i < 220; i += 1) {
      memory.upsert(
        {
          botId: 'scale-bot',
          scope: 'chat',
          scopeId: 'oc_group_noisy',
          type: 'project',
          title: `噪音群条目 #${i + 1}`,
          content: `用于验证超过 200 条跨群隔离的测试记忆 ${i + 1}。`,
          tags: i % 2 === 0 ? ['noisy'] : ['bulk'],
        },
        now + 1000 + i,
      )
    }

    const reminder = memory.composeFirstTurnReminder(
      { botId: 'scale-bot', chatId: 'oc_group_target' },
      { nowMs: now + 5000 },
    )
    expect(reminder).toBeDefined()
    expect(reminder).toContain('高频命中核心红线')
    expect(reminder).toContain('刚核验过的零召回冷规则')
    expect(reminder).not.toContain('噪音群条目')
    // Utility score places recalled hotRule ahead of freshly verified zero-recall coldRule
    expect(reminder!.indexOf('高频命中核心红线')).toBeLessThan(
      reminder!.indexOf('刚核验过的零召回冷规则'),
    )

    // 5. listAllActive & MEMORY.md report true totals > 200 without silent 200-row cap
    const allActive = memory.listAllActive('scale-bot')
    expect(allActive.length).toBe(224)
    const mdPath = memory.ensureMarkdownMirror('scale-bot', now + 5000)
    expect(readFileSync(mdPath, 'utf8')).toContain('有效记忆：224 条')

    // 6. Server-side pagination, facets & lineage HTTP endpoints
    const fakeCtx = { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as unknown as Context
    const cliAuth = ensureCliAuthEndpoint(dataDir, 'http://127.0.0.1:3880')
    const manager = {
      store,
      memory,
      cliAuth,
      resolveAgentContext: () => ({ bound: false }),
    } as unknown as LarkBridgeManager
    const admitter: ConnectionAdmitter = { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }
    const handler = createLarkHttpHandler(fakeCtx, admitter, manager)

    const page1 = await invokeHandler(handler, {
      url: '/api/workmate/memory?botId=scale-bot&status=active&sortBy=priority&limit=50&offset=0',
    })
    expect(page1.status).toBe(200)
    expect((page1.json.entries as unknown[]).length).toBe(50)
    expect(page1.json.total).toBe(224)
    expect(page1.json.hasMore).toBe(true)

    const page5 = await invokeHandler(handler, {
      url: '/api/workmate/memory?botId=scale-bot&status=active&sortBy=priority&limit=50&offset=200',
    })
    expect(page5.status).toBe(200)
    expect((page5.json.entries as unknown[]).length).toBe(24)
    expect(page5.json.total).toBe(224)
    expect(page5.json.hasMore).toBe(false)

    const tagFiltered = await invokeHandler(handler, {
      url: '/api/workmate/memory?botId=scale-bot&status=active&tag=noisy&limit=20',
    })
    expect(tagFiltered.status).toBe(200)
    expect(tagFiltered.json.total).toBe(110)

    const facetsRes = await invokeHandler(handler, {
      url: '/api/workmate/memory/facets?botId=scale-bot',
    })
    expect(facetsRes.status).toBe(200)
    const facets = facetsRes.json.facets as {
      totalCount: number
      activeCount: number
      historyCount: number
      historyCounts: { superseded: number; archived: number }
      scopes: { chatTotal: number; chats: Array<{ scopeId: string; count: number }> }
      topTags: Array<{ tag: string; count: number }>
    }
    expect(facets.activeCount).toBe(224)
    expect(facets.historyCount).toBe(1)
    expect(facets.historyCounts.superseded).toBe(1)
    expect(facets.totalCount).toBe(225)
    expect(facets.scopes.chatTotal).toBe(222)
    expect(facets.topTags[0]).toEqual({ tag: 'bulk', count: 110 })

    // Fail-closed session resolution on /memory/facets for Agent CLI
    const badFacets = await invokeHandler(handler, {
      url: '/api/workmate/memory/facets?sessionId=sess-unknown',
      headers: { authorization: `Bearer ${cliAuth.token}` },
    })
    expect(badFacets.status).toBe(403)
    expect(badFacets.json.code).toBe('unresolved_session_context')

    // On-demand lineage endpoint returns superseded predecessors even across pages
    const lineageRes = await invokeHandler(handler, {
      url: `/api/workmate/memory/${encodeURIComponent(sup!.replacementEntry!.id)}?recordRecall=0&includeLineage=1`,
    })
    expect(lineageRes.status).toBe(200)
    expect((lineageRes.json.predecessors as Array<{ id: string }>).map((e) => e.id)).toEqual([
      onlyWorkmate.entry.id,
    ])

    store.close()
  }, 20_000)

  it('exempts Dreaming sessions and non-CLI Owner views from recallCount while preserving interactive CLI recall tracking', async () => {
    const dataDir = makeTempDir('lark-mem-dream-recall-')
    const store = new LarkBridgeStore(dataDir)
    const memory = new MemoryService(dataDir, store)
    store.upsertBot({
      id: 'dream-bot',
      name: '整理测试助手',
      enabled: true,
      larkAppId: 'cli_dream_test',
      larkAppSecret: 'sec_dream_test',
      defaultWorkingDir: dataDir,
    })
    store.upsertManagedSession({
      sessionId: 'sess-dream-managed',
      botId: 'dream-bot',
      chatId: 'dream:internal',
      routeKey: 'dream:dream-bot',
      trigger: 'dreaming',
      createdAtMs: 1000,
      lastActivityMs: 1000,
    })

    const created = memory.upsert({
      botId: 'dream-bot',
      scope: 'bot',
      type: 'feedback',
      title: '夜间自刷召回防护基线',
      content: 'Dreaming 离线验真读库时不得递增 recallCount。',
      tags: ['dreaming', 'recall'],
    })
    const memId = created.entry.id

    const cliAuth = ensureCliAuthEndpoint(dataDir, 'http://127.0.0.1:1')
    const manager = {
      store,
      memory,
      cliAuth,
      dreaming: {
        getDreamingIdentityContext: (sid: string) =>
          sid === 'sess-dream-stage2' ? { kind: 'dreaming' as const, botId: 'dream-bot' } : undefined,
      },
      resolveCliSessionIdentity: (raw?: string, ext?: string) => {
        if (raw === 'ext:ext-dream-conv-1' || ext === 'ext-dream-conv-1') {
          return {
            canonicalSessionId: 'sess-dream-stage2',
            provided: true,
            unresolved: false,
            rawSessionId: raw ?? 'ext:ext-dream-conv-1',
            externalSessionId: 'ext-dream-conv-1',
          }
        }
        const trimmed = raw?.trim()
        if (!trimmed) return { provided: false, unresolved: false }
        return {
          canonicalSessionId: trimmed,
          provided: true,
          unresolved: false,
          rawSessionId: trimmed,
        }
      },
      resolveAgentContext: (sid?: string, ext?: string) => {
        if (sid === 'sess-dream-source') {
          return { bound: true, source: 'dreaming_session', botId: 'dream-bot' }
        }
        if (sid === 'sess-dream-stage2' || sid === 'ext:ext-dream-conv-1' || ext === 'ext-dream-conv-1') {
          return { bound: true, botId: 'dream-bot' }
        }
        if (sid === 'sess-dream-managed') {
          return { bound: true, botId: 'dream-bot' }
        }
        if (sid === 'sess-human-1') {
          return { bound: true, source: 'session_binding', botId: 'dream-bot', chatId: 'oc_team' }
        }
        return { bound: false }
      },
    } as unknown as LarkBridgeManager

    const admitter: ConnectionAdmitter = { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }
    const handler = createLarkHttpHandler({} as Context, admitter, manager)
    const cliHeaders = { authorization: `Bearer ${cliAuth.token}` }

    // 1. Owner Web GET /memory/:id WITHOUT ?recordRecall=0 must NOT increment recallCount
    const ownerGet = await invokeHandler(handler, {
      url: `/api/workmate/memory/${encodeURIComponent(memId)}`,
    })
    expect(ownerGet.status).toBe(200)
    expect((ownerGet.json.entry as { recallCount: number }).recallCount).toBe(0)

    // 2. Dreaming caller via source='dreaming_session' (search + get, even with explicit --bot)
    const dreamSearchSource = await invokeHandler(handler, {
      url: `/api/workmate/memory?botId=dream-bot&sessionId=sess-dream-source&q=${encodeURIComponent('自刷召回')}`,
      headers: cliHeaders,
    })
    expect(dreamSearchSource.status).toBe(200)
    expect((dreamSearchSource.json.entries as Array<{ id: string }>).map((e) => e.id)).toEqual([memId])

    const dreamGetSource = await invokeHandler(handler, {
      url: `/api/workmate/memory/${encodeURIComponent(memId)}?sessionId=sess-dream-source`,
      headers: cliHeaders,
    })
    expect(dreamGetSource.status).toBe(200)

    // 3. Dreaming caller via header-only external session resolved to activeDreamingSessions (Stage 2)
    const dreamSearchExt = await invokeHandler(handler, {
      url: `/api/workmate/memory?q=${encodeURIComponent('自刷召回')}`,
      headers: {
        ...cliHeaders,
        'x-workmate-external-session-id': 'ext-dream-conv-1',
      },
    })
    expect(dreamSearchExt.status).toBe(200)

    const dreamGetExt = await invokeHandler(handler, {
      url: `/api/workmate/memory/${encodeURIComponent(memId)}`,
      headers: {
        ...cliHeaders,
        'x-workmate-session-id': 'ext:ext-dream-conv-1',
        'x-workmate-external-session-id': 'ext-dream-conv-1',
      },
    })
    expect(dreamGetExt.status).toBe(200)

    // 4. Dreaming caller via persisted managed_sessions.trigger === 'dreaming' (header-only)
    const dreamGetManaged = await invokeHandler(handler, {
      url: `/api/workmate/memory/${encodeURIComponent(memId)}`,
      headers: {
        ...cliHeaders,
        'x-workmate-session-id': 'sess-dream-managed',
      },
    })
    expect(dreamGetManaged.status).toBe(200)

    const afterDream = memory.get(memId, { recordRecall: false })!
    expect(afterDream.recallCount).toBe(0)
    expect(afterDream.lastRecalledAtMs).toBeUndefined()

    // 5. Real CLI `workmate memory get` passes sessionId cleanly: dreaming skips recall, human session increments
    const server = createServer((req, res) => {
      void handler(req, res)
    })
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', res))
    try {
      const addr = server.address() as { port: number }
      const apiBaseUrl = `http://127.0.0.1:${addr.port}/api/workmate`
      const runCliWithSession = async (sessionId: string, args: string[]) => {
        const { stdout } = await execFileAsync(process.execPath, [cliEntryPath, ...args], {
          env: {
            ...process.env,
            WORKMATE_API_URL: apiBaseUrl,
            WORKMATE_CLI_TOKEN: cliAuth.token,
            DSH_SESSION_ID: sessionId,
          },
          encoding: 'utf8',
        })
        return JSON.parse(stdout) as Record<string, unknown>
      }

      const cliDreamGet = await runCliWithSession('sess-dream-source', ['memory', 'get', memId])
      expect((cliDreamGet.entry as { recallCount: number }).recallCount).toBe(0)

      const cliHumanSearch = await runCliWithSession('sess-human-1', ['memory', 'search', '自刷召回'])
      expect((cliHumanSearch.entries as Array<{ id: string }>).map((e) => e.id)).toEqual([memId])
      expect(memory.get(memId, { recordRecall: false })?.recallCount).toBe(1)

      const cliHumanGet = await runCliWithSession('sess-human-1', ['memory', 'get', memId])
      expect((cliHumanGet.entry as { recallCount: number }).recallCount).toBe(2)
    } finally {
      await new Promise<void>((res) => server.close(() => res()))
      store.close()
    }
  })

  it('pushes parent/child workspace scope matching to SQL without leaking sibling prefixes and ranks exact > related > bot', () => {
    const dataDir = makeTempDir('lark-mem-ws-tree-')
    const store = new LarkBridgeStore(dataDir)
    const memory = new MemoryService(dataDir, store)
    const now = Date.now()

    store.upsertBot({
      id: 'ws-bot',
      name: '工作区助手',
      enabled: true,
      larkAppId: 'cli_ws_test',
      larkAppSecret: 'sec_ws_test',
      defaultWorkingDir: '/Users/demo/suite',
    })

    const botGlobal = memory.upsert(
      {
        botId: 'ws-bot',
        scope: 'bot',
        type: 'feedback',
        title: '全局通用规范',
        content: '适用于所有仓库的默认约定。',
      },
      now + 30,
    )
    const parentRule = memory.upsert(
      {
        botId: 'ws-bot',
        scope: 'workspace',
        scopeId: '/Users/demo/suite',
        type: 'feedback',
        title: '父目录套件规范',
        content: '适用于 suite 及其下所有子仓的协作规则。',
      },
      now + 20,
    )
    const subRule = memory.upsert(
      {
        botId: 'ws-bot',
        scope: 'workspace',
        scopeId: '/Users/demo/suite/service-a',
        type: 'feedback',
        title: '子仓 service-a 发布规范',
        content: 'service-a 发布前必须验证 consul 缓存。',
        tags: ['consul'],
      },
      now + 10,
    )
    const siblingSubRule = memory.upsert(
      {
        botId: 'ws-bot',
        scope: 'workspace',
        scopeId: '/Users/demo/suite/service-b',
        type: 'feedback',
        title: '兄弟子仓 service-b 规范',
        content: '仅适用于 service-b。',
      },
      now + 40,
    )
    const prefixSiblingDash = memory.upsert(
      {
        botId: 'ws-bot',
        scope: 'workspace',
        scopeId: '/Users/demo/suite-v2',
        type: 'feedback',
        title: '同名连字符兄弟目录',
        content: '绝不能被 /Users/demo/suite 误命中。',
      },
      now + 50,
    )
    const prefixSiblingZero = memory.upsert(
      {
        botId: 'ws-bot',
        scope: 'workspace',
        scopeId: '/Users/demo/suite0',
        type: 'feedback',
        title: 'ASCII 边界 suite0 目录',
        content: '绝不能被范围扫描误命中。',
      },
      now + 60,
    )
    const rootRule = memory.upsert(
      {
        botId: 'ws-bot',
        scope: 'workspace',
        scopeId: '/',
        type: 'feedback',
        title: '根目录孤立条目',
        content: '根目录不得通配展开到业务仓库。',
      },
      now + 70,
    )

    // 1. Umbrella parent session matches exact parent + descendant sub-repos + bot global, NEVER prefix siblings or `/`
    const fromParent = store.listActiveMemoryForContext({
      botId: 'ws-bot',
      workingDir: '/Users/demo/suite',
    })
    const parentIds = new Set(fromParent.map((e) => e.id))
    expect(parentIds).toEqual(
      new Set([botGlobal.entry.id, parentRule.entry.id, subRule.entry.id, siblingSubRule.entry.id]),
    )
    expect(parentIds.has(prefixSiblingDash.entry.id)).toBe(false)
    expect(parentIds.has(prefixSiblingZero.entry.id)).toBe(false)
    expect(parentIds.has(rootRule.entry.id)).toBe(false)

    // First-turn reminder in parent expands matching sub-repo rule and ranks exact parent > sub-repo > bot global
    const parentReminder = memory.composeFirstTurnReminder(
      { botId: 'ws-bot', workingDir: '/Users/demo/suite' },
      { nowMs: now + 100 },
    )!
    expect(parentReminder.indexOf('父目录套件规范')).toBeLessThan(
      parentReminder.indexOf('子仓 service-a 发布规范'),
    )
    expect(parentReminder.indexOf('子仓 service-a 发布规范')).toBeLessThan(
      parentReminder.indexOf('全局通用规范'),
    )

    // 2. Sub-repo session matches exact sub-repo + ancestor parent + bot global, NEVER sibling sub-repo or `/`
    const fromSub = store.listActiveMemoryForContext({
      botId: 'ws-bot',
      workingDir: '/Users/demo/suite/service-a',
    })
    expect(new Set(fromSub.map((e) => e.id))).toEqual(
      new Set([botGlobal.entry.id, parentRule.entry.id, subRule.entry.id]),
    )

    const subReminder = memory.composeFirstTurnReminder(
      { botId: 'ws-bot', workingDir: '/Users/demo/suite/service-a' },
      { nowMs: now + 100 },
    )!
    expect(subReminder.indexOf('子仓 service-a 发布规范')).toBeLessThan(
      subReminder.indexOf('父目录套件规范'),
    )
    expect(subReminder.indexOf('父目录套件规范')).toBeLessThan(
      subReminder.indexOf('全局通用规范'),
    )

    // 3. Explicit UI/CLI workspace scope filter remains exact to match facets counts
    const exactFiltered = memory.list({
      botId: 'ws-bot',
      scope: 'workspace',
      scopeId: '/Users/demo/suite',
    })
    expect(exactFiltered.map((e) => e.id)).toEqual([parentRule.entry.id])

    // 4. Root workingDir only matches `/` and bot global
    const fromRoot = store.listActiveMemoryForContext({ botId: 'ws-bot', workingDir: '/' })
    expect(new Set(fromRoot.map((e) => e.id))).toEqual(
      new Set([botGlobal.entry.id, rootRule.entry.id]),
    )

    store.close()
  })
})
