import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@deepseek-ai/dsh-session')>()
  return {
    ...actual,
    appendPluginRecord: vi.fn(),
  }
})

import type { LarkBridgeManager } from '../src/bridge-manager.js'
import { ensureCliAuthEndpoint } from '../src/cli-support.js'
import { DreamingService, computeNextWorkdayMorning } from '../src/dreaming-service.js'
import { createLarkHttpHandler, type ConnectionAdmitter } from '../src/http-api.js'
import { MemoryService } from '../src/memory-service.js'
import { ProactiveReminderService } from '../src/reminder-service.js'
import { RuntimeCatalog } from '../src/runtime-catalog.js'
import { RuntimeConcurrencyLimiter } from '../src/runtime-concurrency.js'
import { LarkBridgeStore } from '../src/store.js'
import { TurnAbortedError } from '../src/turn-runner.js'
import type { WorkspaceGrouping } from '../src/workspace-grouping.js'
import { git } from './git-fixture.js'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lark-dreaming-test-'))
  tempDirs.push(dir)
  return dir
}

function prepareLaggingRepo() {
  const origin = makeTempDir()
  const workspaceRoot = makeTempDir()
  const localRepo = join(workspaceRoot, 'demo-service')
  const limiter = join(origin, 'src', 'cache', 'limiter.ts')
  git(origin, ['init', '-b', 'main'])
  mkdirSync(join(origin, 'src', 'cache'), { recursive: true })
  writeFileSync(limiter, 'export const MAX_BURST = 10\n')
  git(origin, ['add', 'src/cache/limiter.ts'])
  git(origin, ['commit', '-m', 'init limiter'])
  git(workspaceRoot, ['clone', origin, localRepo])

  // Advance only the source repo. The clone cannot see this commit until it fetches.
  writeFileSync(limiter, 'export const MAX_BURST = 25\n')
  git(origin, ['commit', '-am', 'feat(cache): raise burst limit to 25'])
  const [head, tracking] = git(localRepo, ['rev-parse', 'HEAD', 'origin/main']).split('\n')
  expect(tracking).toBe(head)
  return { workspaceRoot, localRepo, head }
}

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

describe('DreamingService dual-gate scheduling, product dataDir isolation & native memory prompt', () => {
  it('skips below session threshold, writes transcript digests strictly under <dataDir>/dreaming/<botId>, never touches workDir/.local, and exposes POST /bots/:id/dream', async () => {
    const dataDir = makeTempDir()
    const workDir = makeTempDir()
    const store = new LarkBridgeStore(dataDir)

    store.upsertBot({
      id: 'dsh-agent',
      name: '研发智能体',
      enabled: true,
      larkAppId: 'cli_agent',
      larkAppSecret: 'sec_agent',
      defaultWorkingDir: workDir,
      experimental: {
        dreaming: {
          enabled: true,
          scheduleTime: '02:00',
          minNewSessions: 2,
          scopes: ['个人偏好', '踩坑与排障经验', '核心发布约定'],
          cleanupAndCorrect: true,
        },
        proactive: {
          remindersEnabled: true,
          reminderCreationMode: 'silent',
          autoCodeEnabled: true,
          branchPrefix: 'agent/',
        },
      },
    })

    const sessionEventsMap = new Map<string, SessionEvent[]>()
    const archivedSessions: string[] = []
    const runTurnPrompts: string[] = []
    let nextDreamReply = ''

    const fakeCtx = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      sessions: {
        get: (id: string) => {
          const evs = sessionEventsMap.get(id)
          return evs ? ({ id, snapshotEvents: () => evs } as unknown as Session) : undefined
        },
      },
      agents: {
        create: vi.fn(async ({ sessionId, setup }: { sessionId: string; setup?: (c: unknown, a: unknown) => void }) => {
          const agent = {
            session: { id: sessionId, header: { cwd: workDir, agentPreset: 'codex' } },
          }
          setup?.({}, agent)
          return { agent, dispose: vi.fn().mockResolvedValue(undefined) }
        }),
      },
      get: () => undefined,
    } as unknown as Context

    const runtimes = new RuntimeCatalog(fakeCtx)
    const workspaces = {
      attachSession: vi.fn().mockResolvedValue(undefined),
      archiveSession: vi.fn(async (sid: string) => {
        archivedSessions.push(sid)
        return true
      }),
    } as unknown as WorkspaceGrouping

    const dreaming = new DreamingService({
      ctx: fakeCtx,
      dataDir,
      store,
      runtimes,
      workspaces,
      runTurn: vi.fn(async (_agent, content) => {
        runTurnPrompts.push(content.map((b) => ('text' in b ? b.text : '')).join('\n'))
        return nextDreamReply
      }),
    })

    // 1. Only 1 session recorded (< minNewSessions=2) -> at 02:05 it skips without spawning an agent!
    store.upsertManagedSession({
      sessionId: 'sess-1',
      botId: 'dsh-agent',
      chatId: 'oc_dev',
      trigger: 'mention',
      createdAtMs: 1000,
      lastActivityMs: 2000,
    })
    sessionEventsMap.set('sess-1', [
      {
        type: 'user/message',
        data: {
          content: [
            {
              type: 'text',
              text: '<system_reminder>\n<lark_context bot_id="dsh-agent">noisy</lark_context>\n</system_reminder>\n<user_message>\n以后架构评审请优先画表格对比\n</user_message>',
            },
          ],
        },
      } as unknown as SessionEvent,
      {
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: '好的，后续统一用表格对比。' }] } },
      } as unknown as SessionEvent,
    ])

    await dreaming.tick(new Date(2026, 10, 21, 2, 5, 0))
    expect(store.getDreamState('dsh-agent')?.status).toBe('skipped')
    expect(runTurnPrompts).toHaveLength(0)

    // 2. Next night (2026-11-22 02:10) after a 2nd session arrives -> runs Dreaming, writes clean digest to dataDir/dreaming/<botId>/
    store.upsertManagedSession({
      sessionId: 'sess-2',
      botId: 'dsh-agent',
      chatId: 'oc_dev',
      trigger: 'mention',
      createdAtMs: 3000,
      lastActivityMs: 4000,
    })
    sessionEventsMap.set('sess-2', [
      {
        type: 'user/message',
        data: { content: [{ type: 'text', text: '<user_message>\n记得下周排查订单重试幂等漏洞\n</user_message>' }] },
      } as unknown as SessionEvent,
    ])

    nextDreamReply = '已更新 2 条记忆并清理 1 条过期配置说明'
    await dreaming.tick(new Date(2026, 10, 22, 2, 10, 0))

    // Stage 1 (ingest) + Stage 3 (proactive open-loop audit) run as separate turns
    expect(runTurnPrompts).toHaveLength(2)
    expect(runTurnPrompts[0]).toContain('核心发布约定')
    expect(runTurnPrompts[0]).not.toMatch(/Claude/i)
    expect(runTurnPrompts[1]).toContain('open-loops-snapshot.md')
    expect(existsSync(join(workDir, '.local'))).toBe(false)

    const digestPath = join(dataDir, 'dreaming', 'dsh-agent', 'recent-transcripts.md')
    expect(existsSync(digestPath)).toBe(true)
    const digestContent = readFileSync(digestPath, 'utf8')
    expect(digestContent).toContain('以后架构评审请优先画表格对比')
    expect(digestContent).not.toContain('<lark_context')
    // Stage 1 (ingest) and Stage 3 (proactive) each run in an isolated clean session
    expect(archivedSessions).toHaveLength(2)

    // 3. Owner Web endpoint POST /api/workmate/bots/dsh-agent/dream runs on demand; CLI token is rejected with 403.
    const cliAuth = ensureCliAuthEndpoint(dataDir, 'http://127.0.0.1:3880')
    const manager = {
      store,
      dreaming,
      cliAuth,
      listBotStatuses: () => [],
      listArchivedSessionIds: () => archivedSessions,
      sessionWebUrl: (sid: string) => `http://127.0.0.1:3880/#session=${sid}`,
    } as unknown as LarkBridgeManager
    const admitter: ConnectionAdmitter = { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }
    const handler = createLarkHttpHandler(fakeCtx, admitter, manager)

    const cliRes = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/workmate/bots/dsh-agent/dream',
      headers: { authorization: `Bearer ${cliAuth.token}` },
    })
    expect(cliRes.status).toBe(403)

    nextDreamReply = '已核查当前代码库，无需新增记忆'
    const webRes = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/workmate/bots/dsh-agent/dream',
      body: { force: true, wait: true },
    })
    expect(webRes.status).toBe(200)
    expect(webRes.json.accepted).toBe(false)
    expect((webRes.json.dreamState as { status: string; lastSummary: string }).status).toBe('succeeded')
    expect((webRes.json.dreamState as { lastSummary: string }).lastSummary).toContain('已核查当前代码库')
    expect(archivedSessions.length).toBeGreaterThanOrEqual(2)

    // 4. GET /api/workmate/bindings exposes unified dreamSessions (both runs preserved), and DELETE removes finished entries.
    const bindingsRes = await invokeHandler(handler, { url: '/api/workmate/bindings' })
    expect(bindingsRes.status).toBe(200)
    const dreamSessions = bindingsRes.json.dreamSessions as Array<Record<string, unknown>>
    expect(dreamSessions).toHaveLength(2)
    expect(dreamSessions[0]).toMatchObject({
      botId: 'dsh-agent',
      botName: '研发智能体',
      status: 'succeeded',
      summary: '已核查当前代码库，无需新增记忆',
    })
    expect(String(dreamSessions[0]?.sessionUrl)).toContain('#session=')
    expect(dreamSessions[1]).toMatchObject({
      botId: 'dsh-agent',
      status: 'succeeded',
      processedCount: 2,
      summary: '已更新 2 条记忆并清理 1 条过期配置说明',
    })

    const olderSessionId = String(dreamSessions[1]?.sessionId)
    const delRes = await invokeHandler(handler, {
      method: 'DELETE',
      url: `/api/workmate/dream-sessions/${encodeURIComponent(olderSessionId)}`,
    })
    expect(delRes.status).toBe(200)
    expect(store.listDreamSessions()).toHaveLength(1)

    // Running Dreaming session cannot be deleted while active
    store.upsertDreamSession({
      sessionId: 'sess-dream-running',
      botId: 'dsh-agent',
      workspaceName: 'work',
      workingDir: workDir,
      agentPreset: 'standard',
      status: 'running',
      dateKey: '2026-11-23',
      processedCount: 1,
      createdAtMs: Date.now(),
      lastActivityMs: Date.now(),
    })
    const delRunningRes = await invokeHandler(handler, {
      method: 'DELETE',
      url: '/api/workmate/dream-sessions/sess-dream-running',
    })
    expect(delRunningRes.status).toBe(400)
  })

  it('backfills legacy dreamStates and auditEvents once, recovers interrupted running records, and never resurrects deleted entries', () => {
    const dataDir = makeTempDir()
    const legacyState = {
      version: 3,
      bots: [
        {
          id: 'bot-legacy',
          name: '老版本智能体',
          enabled: true,
          larkAppId: 'cli_legacy',
          larkAppSecret: 'sec_legacy',
          defaultWorkingDir: '~',
          agentPreset: 'standard',
        },
      ],
      groups: [],
      bindings: [],
      managedSessions: [],
      dreamStates: [
        {
          botId: 'bot-legacy',
          status: 'succeeded',
          lastDreamAtMs: 1_760_000_000_000,
          lastCheckedDateKey: '2026-11-23',
          lastSessionId: 'session-legacy-latest',
          lastProcessedCount: 9,
          lastSummary: '已整理 9 个会话 · 已完成只读核查',
          processedSessionIds: ['s1'],
        },
      ],
      listenerTemplates: [],
      scheduleBindings: [],
      hourlyBuckets: [],
      botMetrics: [],
      groupTraffic: [],
      auditEvents: [
        {
          id: 'ev-latest',
          timestampMs: 1_760_000_000_000,
          botId: 'bot-legacy',
          botName: '老版本智能体',
          sessionId: 'session-legacy-latest',
          durationMs: 4200,
          kind: 'lifecycle',
          summary: 'Dreaming 完成：已整理 9 个会话',
        },
        {
          id: 'ev-older',
          timestampMs: 1_759_900_000_000,
          botId: 'bot-legacy',
          botName: '老版本智能体',
          sessionId: 'session-legacy-older',
          durationMs: 3100,
          kind: 'lifecycle',
          summary: 'Dreaming 完成：已整理 3 个会话',
        },
      ],
    }
    writeFileSync(join(dataDir, 'state.json'), JSON.stringify(legacyState, null, 2), 'utf8')

    // First load migrates both latest dreamState and older auditEvent without duplicating latest
    const store1 = new LarkBridgeStore(dataDir)
    const sessions1 = store1.listDreamSessions()
    expect(sessions1).toHaveLength(2)
    expect(sessions1[0]).toMatchObject({
      sessionId: 'session-legacy-latest',
      processedCount: 9,
      summary: '已完成只读核查',
      status: 'succeeded',
    })
    expect(sessions1[1]).toMatchObject({
      sessionId: 'session-legacy-older',
      processedCount: 3,
      durationMs: 3100,
      status: 'succeeded',
    })

    // Deleting a backfilled entry persists and must NOT resurrect on reload
    expect(store1.deleteDreamSession('session-legacy-older')).toBe(true)
    store1.upsertDreamState({
      botId: 'bot-legacy',
      status: 'running',
      lastSummary: '正在整理…',
      processedSessionIds: [],
    })
    store1.upsertDreamSession({
      sessionId: 'session-interrupted',
      botId: 'bot-legacy',
      workspaceName: 'demo',
      workingDir: '~',
      agentPreset: 'standard',
      status: 'running',
      dateKey: '2026-11-23',
      processedCount: 1,
      createdAtMs: 1_760_100_000_000,
      lastActivityMs: 1_760_100_000_000,
    })

    const store2 = new LarkBridgeStore(dataDir)
    const sessions2 = store2.listDreamSessions()
    expect(sessions2.map((s) => s.sessionId)).toEqual(['session-interrupted', 'session-legacy-latest'])
    expect(sessions2[0]).toMatchObject({
      sessionId: 'session-interrupted',
      status: 'failed',
      summary: '执行因服务重启中断',
    })
    expect(store2.getDreamState('bot-legacy')).toMatchObject({
      status: 'failed',
      lastSummary: '执行因服务重启中断',
    })
  })

  it('paginates persisted sessions past 120 events, filters silent listener noise, folds duplicate alerts, prioritizes mentions FIFO, and scopes activeWorkingDirs', async () => {
    const dataDir = makeTempDir()
    const parentDir = makeTempDir()
    const subRepoDir = join(parentDir, 'service-a')
    const store = new LarkBridgeStore(dataDir)

    store.upsertBot({
      id: 'ops-bot',
      name: 'OpsBot',
      enabled: true,
      larkAppId: 'cli_ops',
      larkAppSecret: 'sec_ops',
      defaultWorkingDir: parentDir,
      experimental: {
        dreaming: {
          enabled: true,
          scheduleTime: '02:00',
          minNewSessions: 2,
          scopes: ['踩坑与排障经验'],
          cleanupAndCorrect: true,
        },
      },
    })
    store.upsertGroup({
      botId: 'ops-bot',
      chatId: 'oc_alert',
      chatName: '服务告警群',
      enabled: true,
      workingDir: subRepoDir,
    })

    // Build a persisted 260-event session where the first 250 events are tool calls and the final reply is at event #259!
    const longEvents: SessionEvent[] = [
      {
        type: 'user/message',
        data: { content: [{ type: 'text', text: '<user_message>\n检查超时根因\n</user_message>' }] },
      } as unknown as SessionEvent,
      ...Array.from({ length: 250 }, (_, idx) => ({
        type: 'assistant/message',
        data: {
          message: {
            content: [{ type: 'tool-call', id: `tc_${idx}`, name: 'bash', arguments: '{}' }],
          },
        },
      })) as unknown as SessionEvent[],
      {
        type: 'assistant/message',
        data: {
          message: {
            content: [{ type: 'text', text: '根因已定位：连接池耗尽导致尾部 P99 抖动。' }],
          },
        },
      } as unknown as SessionEvent,
    ]

    const persistedLogs = new Map<string, { cwd: string; events: SessionEvent[] }>([
      ['sess-long-mention', { cwd: subRepoDir, events: longEvents }],
      [
        'sess-silent-listener',
        {
          cwd: subRepoDir,
          events: [
            {
              type: 'user/message',
              data: { content: [{ type: 'text', text: '<user_message>\n收到辛苦了\n</user_message>' }] },
            } as unknown as SessionEvent,
            {
              type: 'tool/call',
              data: { name: 'bash', arguments: '{"command":"lark-bridge silence --reason \\"闲聊\\""}' },
            } as unknown as SessionEvent,
            {
              type: 'assistant/message',
              data: { message: { content: [{ type: 'text', text: '<no_reply/>' }] } },
            } as unknown as SessionEvent,
          ],
        },
      ],
      [
        'sess-alert-1',
        {
          cwd: subRepoDir,
          events: [
            {
              type: 'user/message',
              data: { content: [{ type: 'text', text: '<user_message>\n[warning] CronJob failed 2026-11-23 17:40 val: 2\n</user_message>' }] },
            } as unknown as SessionEvent,
            {
              type: 'assistant/message',
              data: { message: { content: [{ type: 'text', text: '已核查定时任务重试状态。' }] } },
            } as unknown as SessionEvent,
          ],
        },
      ],
      [
        'sess-alert-2',
        {
          cwd: subRepoDir,
          events: [
            {
              type: 'user/message',
              data: { content: [{ type: 'text', text: '<user_message>\n[warning] CronJob failed 2026-11-23 17:50 val: 3\n</user_message>' }] },
            } as unknown as SessionEvent,
            {
              type: 'assistant/message',
              data: { message: { content: [{ type: 'text', text: '任务持续失败，建议值班介入。' }] } },
            } as unknown as SessionEvent,
          ],
        },
      ],
    ])

    // Insert sessions with newer listener noise and older high-value mention
    store.upsertManagedSession({
      sessionId: 'sess-long-mention',
      botId: 'ops-bot',
      chatId: 'oc_alert',
      trigger: 'mention',
      createdAtMs: 1000,
      lastActivityMs: 1000,
    })
    store.upsertManagedSession({
      sessionId: 'sess-alert-1',
      botId: 'ops-bot',
      chatId: 'oc_alert',
      trigger: 'listener',
      createdAtMs: 2000,
      lastActivityMs: 2000,
    })
    store.upsertManagedSession({
      sessionId: 'sess-alert-2',
      botId: 'ops-bot',
      chatId: 'oc_alert',
      trigger: 'listener',
      createdAtMs: 3000,
      lastActivityMs: 3000,
    })
    store.upsertManagedSession({
      sessionId: 'sess-silent-listener',
      botId: 'ops-bot',
      chatId: 'oc_alert',
      trigger: 'listener',
      createdAtMs: 4000,
      lastActivityMs: 4000,
    })

    const runPrompts: string[] = []
    const fakeCtx = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      sessions: { get: () => undefined },
      agents: {
        create: vi.fn(async ({ sessionId, setup }: { sessionId: string; setup?: (c: unknown, a: unknown) => void }) => {
          const agent = { session: { id: sessionId, header: { cwd: parentDir, agentPreset: 'codex' } } }
          setup?.({}, agent)
          return { agent, dispose: vi.fn().mockResolvedValue(undefined) }
        }),
      },
      get: (key: string) => {
        if (key === 'sessionPersistence') {
          return {
            open: async (sid: string) => {
              const rec = persistedLogs.get(String(sid))
              if (!rec) throw new Error('not found')
              return {
                header: { cwd: rec.cwd },
                read: async (offset = 0, limit = 200) => ({
                  events: rec.events.slice(offset, offset + limit),
                }),
                close: async () => {},
              }
            },
          }
        }
        return undefined
      },
    } as unknown as Context

    const dreaming = new DreamingService({
      ctx: fakeCtx,
      dataDir,
      store,
      runtimes: new RuntimeCatalog(fakeCtx),
      workspaces: {
        attachSession: vi.fn().mockResolvedValue(undefined),
        archiveSession: vi.fn().mockResolvedValue(true),
      } as unknown as WorkspaceGrouping,
      runTurn: vi.fn(async (_agent, content) => {
        runPrompts.push(content.map((b) => ('text' in b ? b.text : '')).join('\n'))
        return '已完成记忆整理'
      }),
    })

    const res = await dreaming.runForBot('ops-bot', { force: false, now: new Date(2026, 10, 24, 2, 5, 0) })
    expect(res.status).toBe('succeeded')
    // 1 mention + 1 folded alert group = 2 substantive digest entries (silent listener filtered out!)
    expect(res.lastProcessedCount).toBe(2)
    // All 4 sessions (including silent listener and folded duplicate) are retired in watermark
    expect(res.processedSessionIds).toEqual(
      expect.arrayContaining(['sess-long-mention', 'sess-alert-1', 'sess-alert-2', 'sess-silent-listener']),
    )

    const digest = readFileSync(join(dataDir, 'dreaming', 'ops-bot', 'recent-transcripts.md'), 'utf8')
    // Tail reply past event #120 MUST be preserved!
    expect(digest).toContain('根因已定位：连接池耗尽导致尾部 P99 抖动')
    // Silent listener chatter MUST be excluded from digest
    expect(digest).not.toContain('收到辛苦了')
    // Duplicate alert MUST be folded with count annotation, and mention comes first
    expect(digest).toContain('同主题重复 2 次已折叠')
    expect(digest.indexOf('sess-long-mention')).toBeLessThan(digest.indexOf('sess-alert-2'))

    // Prompt directs git inspection specifically to active subRepoDir instead of blindly scanning parentDir
    expect(runPrompts[0]).toContain(subRepoDir)
    expect(runPrompts[0]).toContain('勿盲目遍历无关仓库')
  })

  it('tracks real Memory mutations during Auto-Dream and rejects false-positive succeeded status when runtime reports memory write failure', async () => {
    const dataDir = makeTempDir()
    const workDir = makeTempDir()
    const store = new LarkBridgeStore(dataDir)
    const memory = new MemoryService(dataDir, store)

    store.upsertBot({
      id: 'dream-mem-bot',
      name: '记忆整理助手',
      enabled: true,
      larkAppId: 'cli_dream_mem',
      larkAppSecret: 'sec_dream_mem',
      defaultWorkingDir: workDir,
      experimental: {
        dreaming: {
          enabled: true,
          scheduleTime: '02:00',
          minNewSessions: 1,
          scopes: ['踩坑与排障经验'],
          cleanupAndCorrect: true,
        },
      },
    })

    const oldEntry = memory.upsert({
      botId: 'dream-mem-bot',
      type: 'project',
      title: '旧限流阈值',
      content: '默认限流 100 QPS',
    }).entry

    store.upsertManagedSession({
      sessionId: 'sess-dream-src-1',
      botId: 'dream-mem-bot',
      chatId: 'oc_team',
      trigger: 'mention',
      createdAtMs: 1000,
      lastActivityMs: 2000,
    })

    const sessionEvents: SessionEvent[] = [
      {
        type: 'user/message',
        data: { content: [{ type: 'text', text: '<user_message>\n接口限流已调整为 500 QPS\n</user_message>' }] },
      } as unknown as SessionEvent,
      {
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: '收到，已记录限流改为 500 QPS。' }] } },
      } as unknown as SessionEvent,
    ]

    const fakeCtx = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      sessions: {
        get: (id: string) =>
          id === 'sess-dream-src-1'
            ? ({ id, snapshotEvents: () => sessionEvents } as unknown as Session)
            : undefined,
      },
      agents: {
        create: vi.fn(async ({ sessionId, setup }: { sessionId: string; setup?: (c: unknown, a: unknown) => void }) => {
          const agent = { session: { id: sessionId, header: { cwd: workDir, agentPreset: 'codex' } } }
          setup?.({}, agent)
          return { agent, dispose: vi.fn().mockResolvedValue(undefined) }
        }),
      },
      get: () => undefined,
    } as unknown as Context

    let runMode: 'fail_write' | 'real_write' = 'fail_write'
    const capturedPrompts: string[] = []
    const dreaming = new DreamingService({
      ctx: fakeCtx,
      dataDir,
      store,
      memory,
      runtimes: new RuntimeCatalog(fakeCtx),
      workspaces: {
        attachSession: vi.fn().mockResolvedValue(undefined),
        archiveSession: vi.fn().mockResolvedValue(true),
      } as unknown as WorkspaceGrouping,
      runTurn: vi.fn(async (_agent, content) => {
        const promptText = content.map((b) => ('text' in b ? b.text : '')).join('\n')
        capturedPrompts.push(promptText)
        if (runMode === 'fail_write') {
          return '当前运行时未暴露可写内置 Memory 接口，记忆写入与历史清理未完成。'
        }
        if (promptText.includes('stage="deep_consolidate"')) {
          return '全库核验健康，无需额外变更。'
        }
        memory.supersede(oldEntry.id, {
          reason: '2026-11-24 已调高至 500 QPS',
          replacement: {
            type: 'project',
            title: '新限流阈值 500 QPS',
            content: '2026-11-24 起核心接口默认限流提升至 500 QPS。',
          },
        })
        return '已完成 1 条记忆纠偏，将限流阈值更新为 500 QPS。'
      }),
    })

    // 1. When runtime reports inability to write memory with 0 real mutations -> MUST mark failed & NOT advance watermark!
    const failedState = await dreaming.runForBot('dream-mem-bot', {
      force: false,
      now: new Date(2026, 10, 24, 2, 5, 0),
    })
    expect(failedState.status).toBe('failed')
    expect(failedState.processedSessionIds).not.toContain('sess-dream-src-1')
    expect(capturedPrompts[0]).toContain('workmate memory upsert')
    expect(capturedPrompts[0]).toContain(memory.memoryMarkdownPath('dream-mem-bot'))

    // 2. Retry with real Memory writes -> succeeds, records exact memoryStats & advances watermark!
    runMode = 'real_write'
    const okState = await dreaming.runForBot('dream-mem-bot', {
      force: true,
      now: new Date(2026, 10, 24, 2, 10, 0),
    })
    expect(okState.status).toBe('succeeded')
    expect(okState.processedSessionIds).toContain('sess-dream-src-1')
    expect(okState.lastSummary).toContain('新增 1')
    expect(okState.lastSummary).toContain('纠偏 1')

    const latestDream = store.listDreamSessions('dream-mem-bot')[0]
    expect(latestDream?.outcome).toBe('memory_updated')
    expect(latestDream?.memoryStats).toMatchObject({ created: 1, superseded: 1 })
  })

  it('preserves multi-turn listener sessions whose earlier turn gave a substantive reply even if a later turn used lark-bridge silence', async () => {
    const dataDir = makeTempDir()
    const workDir = makeTempDir()
    const store = new LarkBridgeStore(dataDir)
    store.upsertBot({
      id: 'dream-multi-bot',
      name: 'MultiBot',
      enabled: true,
      larkAppId: 'cli_multi',
      larkAppSecret: 'sec_multi',
      defaultWorkingDir: workDir,
      experimental: {
        dreaming: {
          enabled: true,
          scheduleTime: '02:00',
          minNewSessions: 1,
          scopes: ['踩坑与排障经验'],
          cleanupAndCorrect: true,
        },
      },
    })
    store.upsertManagedSession({
      sessionId: 'sess-multi-silence',
      botId: 'dream-multi-bot',
      chatId: 'oc_multi',
      routeKey: 'cli_multi:oc_multi:om_1',
      trigger: 'listener',
      createdAtMs: Date.now() - 10_000,
      lastActivityMs: Date.now() - 5_000,
    })

    const eventsBySession = new Map<string, SessionEvent[]>([
      [
        'sess-multi-silence',
        [
          { type: 'turn/start', data: { turn: 1 } } as unknown as SessionEvent,
          {
            type: 'user/message',
            data: { content: [{ type: 'text', text: '线上接口 P95 飙升了，帮忙查下' }] },
          } as unknown as SessionEvent,
          {
            type: 'assistant/message',
            data: { message: { content: [{ type: 'text', text: '已定位到数据库连接池耗尽，建议调大上限。' }] } },
          } as unknown as SessionEvent,
          { type: 'turn/start', data: { turn: 2 } } as unknown as SessionEvent,
          {
            type: 'user/message',
            data: { content: [{ type: 'text', text: '收到谢谢，我去改配置' }] },
          } as unknown as SessionEvent,
          {
            type: 'tool/call',
            data: { name: 'bash', arguments: '{"command":"lark-bridge silence --reason ack"}' },
          } as unknown as SessionEvent,
          {
            type: 'assistant/message',
            data: { message: { content: [{ type: 'text', text: '已静默，无需打扰。' }] } },
          } as unknown as SessionEvent,
        ],
      ],
    ])

    const fakeCtx = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      sessions: {
        get: (sid: string) =>
          eventsBySession.has(sid)
            ? { id: sid, header: { cwd: workDir }, snapshotEvents: () => eventsBySession.get(sid)! }
            : undefined,
      },
      agents: {
        listPresets: () => [{ id: 'standard', name: 'Standard', defaultModel: 'mock-model' }],
        create: vi.fn(async ({ sessionId, setup }: { sessionId: string; setup?: (c: unknown, a: unknown) => Promise<void> | void }) => {
          const agent = {
            session: {
              id: sessionId,
              header: { cwd: workDir },
              append: vi.fn(),
              snapshotEvents: () => [],
            },
          }
          await setup?.(fakeCtx, agent)
          return {
            agent,
            dispose: vi.fn().mockResolvedValue(undefined),
          }
        }),
      },
      llm: {
        listProviders: () => [{ id: 'mock', name: 'Mock' }],
        listModels: async () => [{ id: 'mock-model', name: 'Mock Model' }],
      },
      get: () => undefined,
    } as unknown as Context

    const dreaming = new DreamingService({
      ctx: fakeCtx,
      dataDir,
      store,
      runtimes: new RuntimeCatalog(fakeCtx),
      workspaces: {
        attachSession: vi.fn().mockResolvedValue(undefined),
        archiveSession: vi.fn().mockResolvedValue(true),
      } as unknown as WorkspaceGrouping,
      runTurn: vi.fn(async () => '已整理 1 条排障经验。'),
    })

    const state = await dreaming.runForBot('dream-multi-bot', {
      force: false,
      now: new Date(2026, 10, 25, 2, 5, 0),
    })
    expect(state.status).toBe('succeeded')
    expect(state.lastProcessedCount).toBe(1)
    expect(state.processedSessionIds).toContain('sess-multi-silence')
  })

  it('preserves speaker open_id/thread metadata with head+tail budgeting, enforces maxRemindersPerRun hard cap, defers overnight reminders to daytime, and writes DREAMS.md', async () => {
    const dataDir = makeTempDir()
    const workDir = makeTempDir()
    const store = new LarkBridgeStore(dataDir)
    const memory = new MemoryService(dataDir, store)

    store.upsertBot({
      id: 'night-bot',
      name: '夜间深度助手',
      enabled: true,
      larkAppId: 'cli_night',
      larkAppSecret: 'sec_night',
      defaultWorkingDir: workDir,
      experimental: {
        dreaming: {
          enabled: true,
          scheduleTime: '03:00',
          minNewSessions: 1,
          maxSessionsPerRun: 0,
          maxCharsPerSession: 1200,
          maxRemindersPerRun: 2,
          deepConsolidation: true,
          scopes: ['踩坑与排障经验', '未完成待办'],
          cleanupAndCorrect: true,
        },
        proactive: {
          remindersEnabled: true,
          reminderCreationMode: 'silent',
          quietHoursEnabled: false,
          quietHoursStart: '00:00',
          quietHoursEnd: '08:00',
          autoCodeEnabled: false,
          branchPrefix: 'agent/',
        },
      },
    })

    // Seed an existing memory so Stage 2 deep audit runs too.
    memory.upsert({
      botId: 'night-bot',
      type: 'project',
      title: '缓存过期策略',
      content: '默认 10 分钟过期。',
      tags: ['cache'],
    })

    store.upsertManagedSession({
      sessionId: 'sess-unfinished',
      botId: 'night-bot',
      chatId: 'oc_dev_team',
      trigger: 'mention',
      createdAtMs: Date.UTC(2026, 10, 26, 10, 0, 0),
      lastActivityMs: Date.UTC(2026, 10, 26, 12, 0, 0),
    })

    const longSessionEvents: SessionEvent[] = [
      {
        type: 'user/message',
        data: {
          content: [
            {
              type: 'text',
              text: [
                '<system_reminder>',
                '<lark_context bot_id="night-bot" chat_type="group" chat_id="oc_dev_team" chat_name="核心研发群" trigger="mention" message_id="om_tail_1" thread_id="om_root_99" sender_open_id="ou_alex" sender_name="林晓" sender_type="user">',
                '提及成员：陈明(open_id="ou_chen")',
                '</lark_context>',
                '</system_reminder>',
                '<user_message>',
                '开头诉求：排查支付网关偶发 502',
                '</user_message>',
              ].join('\n'),
            },
          ],
        },
      } as unknown as SessionEvent,
      ...Array.from({ length: 8 }, (_, idx) => ({
        type: 'assistant/message',
        data: {
          message: {
            content: [{ type: 'text', text: `中间排查日志 ${idx + 1}：${'a'.repeat(300)}` }],
          },
        },
      })) as unknown as SessionEvent[],
      {
        type: 'assistant/message',
        data: { interrupted: true, message: { content: [] } },
      } as unknown as SessionEvent,
      {
        type: 'user/message',
        data: {
          content: [
            {
              type: 'text',
              text: '<user_message>\n收尾承诺：明天上午记得复测灰度超时配置\n</user_message>',
            },
          ],
        },
      } as unknown as SessionEvent,
    ]

    const fakeCtx = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      sessions: {
        get: (id: string) =>
          id === 'sess-unfinished'
            ? ({ id, header: { cwd: workDir }, snapshotEvents: () => longSessionEvents } as unknown as Session)
            : undefined,
      },
      agents: {
        create: vi.fn(async ({ sessionId, setup }: { sessionId: string; setup?: (c: unknown, a: unknown) => Promise<void> | void }) => {
          const agent = {
            session: { id: sessionId, header: { cwd: workDir, agentPreset: 'standard' } },
          }
          await setup?.(fakeCtx, agent)
          return { agent, dispose: vi.fn().mockResolvedValue(undefined) }
        }),
      },
      get: () => undefined,
    } as unknown as Context

    const runtimes = new RuntimeCatalog(fakeCtx)
    const workspaces = {
      attachSession: vi.fn().mockResolvedValue(undefined),
      archiveSession: vi.fn().mockResolvedValue(true),
    } as unknown as WorkspaceGrouping
    const runtimeLimiter = new RuntimeConcurrencyLimiter(2)

    const reminders = new ProactiveReminderService({
      ctx: fakeCtx,
      store,
      runtimes,
      workspaces,
      memory,
      runtimeLimiter,
      runTurn: vi.fn(async () => 'done'),
      sendOriginCard: vi.fn(async () => ({ messageId: 'om_card' })),
      patchOriginCard: vi.fn(async () => {}),
      deliverReminderOutput: vi.fn(async () => {}),
    })

    const futureBase = new Date(Date.now() + 2 * 24 * 3_600_000)
    const runNow = new Date(
      futureBase.getFullYear(),
      futureBase.getMonth(),
      futureBase.getDate(),
      3,
      5,
      0,
    )
    const runDateIso = `${runNow.getFullYear()}-${String(runNow.getMonth() + 1).padStart(2, '0')}-${String(runNow.getDate()).padStart(2, '0')}`
    const stagesSeen: string[] = []
    let capRejectionMessage = ''

    const dreaming = new DreamingService({
      ctx: fakeCtx,
      dataDir,
      store,
      memory,
      getReminders: () => reminders,
      runtimes,
      workspaces,
      runtimeLimiter,
      runTurn: vi.fn(async (agent, content) => {
        const text = content.map((b) => ('text' in b ? b.text : '')).join('\n')
        const sid = (agent as unknown as { session: { id: string } }).session.id
        if (text.includes('stage="ingest"')) {
          stagesSeen.push('ingest')
          return '增量记忆整理完成。未闭环线索：复测灰度超时配置。'
        }
        if (text.includes('stage="deep_consolidate"')) {
          stagesSeen.push('deep_consolidate')
          return '全库核验健康，无需额外变更。'
        }
        if (text.includes('stage="proactive_audit"')) {
          stagesSeen.push('proactive_audit')
          // Attempt 1: scheduled at 03:30 -> must be silently created AND auto-deferred to 08:00 despite bot quietHoursEnabled=false
          await reminders.create(
            {
              sessionId: sid,
              botId: 'night-bot',
              chatId: 'oc_dev_team',
              replyToMessageId: 'om_root_99',
              title: '复测灰度超时配置',
              prompt: '核查灰度超时配置是否已验证完成',
              at: `${runDateIso} 03:30`,
              mentions: [{ openId: 'ou_alex', name: '林晓' }],
            },
            runNow.getTime(),
          )
          // Attempt 2: second reminder (different thread) succeeds within cap=2
          await reminders.create(
            {
              sessionId: sid,
              botId: 'night-bot',
              chatId: 'oc_dev_team',
              title: '复核连接池指标',
              prompt: '确认连接池上限调整生效',
              at: `${runDateIso} 10:00`,
              mentions: [{ openId: 'ou_chen', name: '陈明' }],
            },
            runNow.getTime(),
          )
          // Attempt 3: exceeds maxRemindersPerRun=2 -> MUST throw hard cap error!
          try {
            await reminders.create(
              {
                sessionId: sid,
                botId: 'night-bot',
                chatId: 'oc_dev_team',
                title: '超限的第三条提醒',
                prompt: '不应被创建',
                at: `${runDateIso} 10:30`,
                mentions: [{ openId: 'ou_alex', name: '林晓' }],
              },
              runNow.getTime(),
            )
          } catch (err) {
            capRejectionMessage = err instanceof Error ? err.message : String(err)
          }
          return '已核查未闭环事项并创建 2 条白天跟进提醒。'
        }
        return 'ok'
      }),
    })

    const state = await dreaming.runForBot('night-bot', { force: false, now: runNow })
    expect(state.status).toBe('succeeded')
    expect(stagesSeen).toEqual(['ingest', 'deep_consolidate', 'proactive_audit'])
    expect(capRejectionMessage).toContain('单次提醒创建上限（2 条）')
    expect(state.proactiveStats).toMatchObject({
      batchesRun: 1,
      backlogRemaining: 0,
      remindersCreated: 2,
      deepConsolidated: true,
      openLoopsAudited: true,
    })

    // Check digest preserved speaker open_id, thread_reply_to, interrupted flag, and head+tail lines
    const digest = readFileSync(join(dataDir, 'dreaming', 'night-bot', 'recent-transcripts.md'), 'utf8')
    expect(digest).toContain('thread_reply_to=om_root_99')
    expect(digest).toContain('状态:曾中断')
    expect(digest).toContain('林晓(open_id="ou_alex")')
    expect(digest).toContain('开头诉求：排查支付网关偶发 502')
    expect(digest).toContain('收尾承诺：明天上午记得复测灰度超时配置')

    // Check open-loops snapshot, memory audit, and DREAMS.md journal were generated
    const snapshot = readFileSync(join(dataDir, 'dreaming', 'night-bot', 'open-loops-snapshot.md'), 'utf8')
    expect(snapshot).toContain('[曾中断会话]')
    expect(existsSync(join(dataDir, 'dreaming', 'night-bot', 'memory-audit.md'))).toBe(true)
    const journal = readFileSync(join(dataDir, 'dreaming', 'night-bot', 'DREAMS.md'), 'utf8')
    expect(journal).toContain('新建提醒 2 条')
    expect(journal).toContain('复测灰度超时配置')

    // Verify first reminder was silently scheduled and deferred from 03:30 to daytime 08:00
    const createdReminders = store.listReminders('active')
    expect(createdReminders).toHaveLength(2)
    const deferredOne = createdReminders.find((r) => r.title === '复测灰度超时配置')
    expect(deferredOne?.status).toBe('scheduled')
    expect(deferredOne?.deferredFromScheduledAt).toBeDefined()
    expect(new Date(deferredOne!.scheduledAt).getHours()).toBe(8)
    expect(deferredOne?.origin.replyToMessageId).toBe('om_root_99')
  })

  it('drains all unprocessed sessions across multiple batches by default (maxSessionsPerRun=0), respects explicit caps, and applies dedicated overnight Dreaming model', async () => {
    const dataDir = makeTempDir()
    const workDir = makeTempDir()
    const store = new LarkBridgeStore(dataDir)

    store.upsertBot({
      id: 'backlog-bot',
      name: '积压排空助手',
      enabled: true,
      larkAppId: 'cli_backlog',
      larkAppSecret: 'sec_backlog',
      defaultWorkingDir: workDir,
      model: 'fast-day-model',
      reasoningEffort: 'low',
      experimental: {
        dreaming: {
          enabled: true,
          scheduleTime: '03:00',
          minNewSessions: 1,
          maxSessionsPerRun: 5,
          maxCharsPerSession: 5000,
          maxRemindersPerRun: 0,
          deepConsolidation: false,
          model: 'deep-night-model',
          reasoningEffort: 'xhigh',
          scopes: ['项目领域知识'],
          cleanupAndCorrect: true,
        },
        proactive: {
          remindersEnabled: false,
          reminderCreationMode: 'silent',
          autoCodeEnabled: false,
          branchPrefix: 'agent/',
        },
      },
    })

    const eventsBySession = new Map<string, SessionEvent[]>()
    for (let i = 1; i <= 22; i += 1) {
      const sid = `sess-b-${String(i).padStart(2, '0')}`
      store.upsertManagedSession({
        sessionId: sid,
        botId: 'backlog-bot',
        chatId: 'oc_team',
        trigger: 'mention',
        createdAtMs: i * 1000,
        lastActivityMs: i * 1000 + 500,
      })
      eventsBySession.set(sid, [
        {
          type: 'user/message',
          data: { content: [{ type: 'text', text: `<user_message>\n待整理事项 #${i}\n</user_message>` }] },
        } as unknown as SessionEvent,
      ])
    }

    const createdModels: Array<{ model?: string; reasoningEffort?: string }> = []
    const fakeCtx = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      sessions: {
        get: (id: string) =>
          eventsBySession.has(id)
            ? ({ id, header: { cwd: workDir }, snapshotEvents: () => eventsBySession.get(id)! } as unknown as Session)
            : undefined,
      },
      agents: {
        listPresets: () => [{ id: 'standard', name: 'Standard', defaultModel: 'fast-day-model' }],
        create: vi.fn(async ({ sessionId, agentOptions, setup }: {
          sessionId: string
          agentOptions?: { model?: string; reasoningEffort?: string }
          setup?: (c: unknown, a: unknown) => Promise<void> | void
        }) => {
          createdModels.push({
            ...(agentOptions?.model ? { model: agentOptions.model } : {}),
            ...(agentOptions?.reasoningEffort ? { reasoningEffort: agentOptions.reasoningEffort } : {}),
          })
          const agent = { session: { id: sessionId, header: { cwd: workDir } } }
          await setup?.(fakeCtx, agent)
          return { agent, dispose: vi.fn().mockResolvedValue(undefined) }
        }),
      },
      llm: {
        listProviders: () => [{ id: 'mock', name: 'Mock' }],
        listModels: async () => [
          { id: 'fast-day-model', name: 'Fast Day' },
          { id: 'deep-night-model', name: 'Deep Night' },
        ],
      },
      get: () => undefined,
    } as unknown as Context

    const dreaming = new DreamingService({
      ctx: fakeCtx,
      dataDir,
      store,
      runtimes: new RuntimeCatalog(fakeCtx),
      workspaces: {
        attachSession: vi.fn().mockResolvedValue(undefined),
        archiveSession: vi.fn().mockResolvedValue(true),
      } as unknown as WorkspaceGrouping,
      runTurn: vi.fn(async () => '批次整理完成'),
    })

    // 1. With maxSessionsPerRun=5 -> processes 5 sessions, reports 17 remaining, and uses dedicated night model
    const capped = await dreaming.runForBot('backlog-bot', {
      force: true,
      now: new Date(2026, 10, 27, 3, 5, 0),
    })
    expect(capped.status).toBe('succeeded')
    expect(capped.lastProcessedCount).toBe(5)
    expect(capped.proactiveStats).toMatchObject({ batchesRun: 1, backlogRemaining: 17 })
    expect(createdModels[0]).toEqual({ model: 'deep-night-model', reasoningEffort: 'xhigh' })

    // 2. Switch maxSessionsPerRun=0 (all unprocessed) -> drains remaining 17 sessions across 2 batches (15 + 2)
    const botCfg = store.getBot('backlog-bot')!
    store.upsertBot({
      ...botCfg,
      experimental: {
        ...botCfg.experimental,
        dreaming: { ...botCfg.experimental.dreaming, maxSessionsPerRun: 0 },
      },
    })
    const drained = await dreaming.runForBot('backlog-bot', {
      force: true,
      now: new Date(2026, 10, 28, 3, 5, 0),
    })
    expect(drained.status).toBe('succeeded')
    expect(drained.lastProcessedCount).toBe(17)
    expect(drained.proactiveStats).toMatchObject({ batchesRun: 2, backlogRemaining: 0 })
    expect(drained.processedSessionIds).toHaveLength(22)
  })

  it('skips weekends, statutory holidays, and honors makeup workdays in computeNextWorkdayMorning when skipNonWorkdays is enabled', () => {
    // Saturday 03:00 -> Monday 09:30 when skipNonWorkdays=true; Saturday 09:30 when false
    const satNight = new Date(2026, 10, 28, 3, 0, 0)
    expect(computeNextWorkdayMorning(satNight, '08:00', true)).toBe('2026-11-30 09:30')
    expect(computeNextWorkdayMorning(satNight, '08:00', false)).toBe('2026-11-28 09:30')

    // Friday 21:00 -> next day is Saturday -> Monday 09:30 when skipNonWorkdays=true
    const friEvening = new Date(2026, 10, 27, 21, 0, 0)
    expect(computeNextWorkdayMorning(friEvening, '08:00', true)).toBe('2026-11-30 09:30')

    // Saturday daytime 10:00 (+2h = Saturday 12:00) -> Monday 09:30 when skipNonWorkdays=true
    const satDay = new Date(2026, 10, 28, 10, 0, 0)
    expect(computeNextWorkdayMorning(satDay, '08:00', true)).toBe('2026-11-30 09:30')

    // Sunday 03:00 with quietHoursEnd 09:30 -> Monday 10:00
    const sunNight = new Date(2026, 10, 29, 3, 0, 0)
    expect(computeNextWorkdayMorning(sunNight, '09:30', true)).toBe('2026-11-30 10:00')

    // National Day 2026-10-01 (Thu) 03:00 -> skips entire holiday to 2026-10-08 (Thu) 09:30
    const oct1Night = new Date(2026, 9, 1, 3, 0, 0)
    expect(computeNextWorkdayMorning(oct1Night, '08:00', true)).toBe('2026-10-08 09:30')

    // Official makeup Saturday 2026-10-10 03:00 -> treated as workday, stays on 2026-10-10 09:30
    const oct10MakeupNight = new Date(2026, 9, 10, 3, 0, 0)
    expect(computeNextWorkdayMorning(oct10MakeupNight, '08:00', true)).toBe('2026-10-10 09:30')
  })

  function seedDreamingWorkspace(
    store: LarkBridgeStore,
    dataDir: string,
    { workspaceRoot, localRepo }: ReturnType<typeof prepareLaggingRepo>,
  ) {
    const memory = new MemoryService(dataDir, store)
    store.upsertBot({
      id: 'sota-bot',
      name: '深度睡眠助手',
      enabled: true,
      larkAppId: 'cli_sota_dream',
      larkAppSecret: 'sec_sota_dream',
      defaultWorkingDir: workspaceRoot,
      experimental: {
        dreaming: {
          enabled: true,
          scheduleTime: '03:00',
          minNewSessions: 1,
          deepConsolidation: true,
          memorySoftLimit: 100,
          maxRemindersPerRun: 5,
          cleanupAndCorrect: true,
        },
        proactive: {
          remindersEnabled: true,
          reminderCreationMode: 'silent',
          quietHoursEnabled: true,
          quietHoursStart: '00:00',
          quietHoursEnd: '08:00',
          skipNonWorkdays: false,
          autoCodeEnabled: false,
          branchPrefix: 'agent/',
        },
      },
    })

    const seededMem = memory.upsert({
      botId: 'sota-bot',
      scope: 'workspace',
      scopeId: localRepo,
      type: 'project',
      title: '缓存限流器默认突发阈值',
      content: '当前 demo-service/src/cache/limiter.ts 中 MAX_BURST 固定为 10。',
      tags: ['cache', 'limiter'],
    })

    const sessionEventsMap = new Map<string, SessionEvent[]>()
    store.upsertManagedSession({
      sessionId: 'sess-day-1',
      botId: 'sota-bot',
      chatId: 'oc_team',
      trigger: 'mention',
      createdAtMs: 1000,
      lastActivityMs: 2000,
    })
    sessionEventsMap.set('sess-day-1', [
      {
        type: 'user/message',
        data: { content: [{ type: 'text', text: '<user_message>帮我看下缓存限流器阈值</user_message>' }] },
      } as unknown as SessionEvent,
      {
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: '已核查限流配置。' }] } },
      } as unknown as SessionEvent,
    ])

    const createdSessionIds: string[] = []
    const archivedSessionIds: string[] = []
    const fakeCtx = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      sessions: {
        get: (id: string) => {
          const evs = sessionEventsMap.get(id)
          return evs ? ({ id, snapshotEvents: () => evs } as unknown as Session) : undefined
        },
      },
      agents: {
        create: vi.fn(async ({ sessionId, setup }: { sessionId: string; setup?: (c: unknown, a: unknown) => Promise<void> | void }) => {
          createdSessionIds.push(sessionId)
          const agent = { session: { id: sessionId, header: { cwd: workspaceRoot } } }
          await setup?.(fakeCtx, agent)
          return { agent, dispose: vi.fn().mockResolvedValue(undefined) }
        }),
      },
      get: () => undefined,
    } as unknown as Context

    const runtimes = new RuntimeCatalog(fakeCtx)
    const workspaces = {
      attachSession: vi.fn().mockResolvedValue(undefined),
      archiveSession: vi.fn(async (sid: string) => {
        archivedSessionIds.push(sid)
        return true
      }),
    } as unknown as WorkspaceGrouping

    return { memory, seededMem, fakeCtx, runtimes, workspaces, createdSessionIds, archivedSessionIds }
  }

  describe('read-only Git fetch', () => {
    let repo: ReturnType<typeof prepareLaggingRepo>
    let store: LarkBridgeStore
    let reminders: ProactiveReminderService
    let dreaming: DreamingService

    beforeEach(() => {
      repo = prepareLaggingRepo()
    }, 10_000)

    afterEach(async () => {
      try {
        await Promise.all([dreaming?.stop(), reminders?.stop()])
      } finally {
        store?.close()
      }
    })

    // The fetch alone has an 8s deadline, followed by Git inspection and the remaining stages.
    it('runs Stage 1/2/3 separately and audits remote changes, memories and reminders', { timeout: 15_000 }, async () => {
      const { localRepo, head } = repo
      const dataDir = makeTempDir()
      store = new LarkBridgeStore(dataDir)
      const { memory, seededMem, fakeCtx, runtimes, workspaces, createdSessionIds, archivedSessionIds } =
        seedDreamingWorkspace(store, dataDir, repo)

      reminders = new ProactiveReminderService({
        ctx: fakeCtx,
        store,
        runtimes,
        workspaces,
        sendOriginCard: vi.fn().mockResolvedValue({}),
        deliverReminderOutput: vi.fn().mockResolvedValue({}),
        patchOriginCard: vi.fn().mockResolvedValue(undefined),
        runTurn: vi.fn().mockResolvedValue('ok'),
      })
      const existingReminder = await reminders.create({
        botId: 'sota-bot',
        chatId: 'oc_team',
        mentions: [{ openId: 'ou_alex', name: 'Alex Chen' }],
        title: '跟进缓存限流器合入',
        at: new Date(Date.now() + 6 * 60 * 60_000).toISOString(),
        prompt: '检查 limiter.ts 改动是否合入主干。',
      })

      const turnSessions: Array<{ stage: string; sessionId: string }> = []
      dreaming = new DreamingService({
        ctx: fakeCtx,
        dataDir,
        store,
        memory,
        getReminders: () => reminders,
        runtimes,
        workspaces,
        async runTurn(agent, content) {
          const sid = agent.session.id
          const prompt = content.map((b) => ('text' in b ? b.text : '')).join('\n')
          const stageMatch = /stage="([^"]+)"/.exec(prompt)
          const stage = stageMatch?.[1] ?? 'unknown'
          turnSessions.push({ stage, sessionId: sid })

          if (stage === 'deep_consolidate') {
            // Verify audit report surfaced the remote lag and changed file intersection
            const auditMd = readFileSync(join(dataDir, 'dreaming', 'sota-bot', 'memory-audit.md'), 'utf8')
            expect(auditMd).toContain('落后远端 **1** 个提交')
            expect(auditMd).toContain('git show origin/main:<路径>')
            expect(auditMd).toContain('feat(cache): raise burst limit to 25')
            expect(auditMd).toContain(`命中存量记忆：\`${seededMem.entry.id}\``)
            expect(auditMd).toContain('变动文件：`src/cache/limiter.ts`')
            expect(auditMd).not.toContain('远端 fetch 失败')
            const verified = memory.verify([seededMem.entry.id], { botId: 'sota-bot' })
            expect(verified.verifiedIds).toEqual([seededMem.entry.id])
            return '已对照 origin/main 核验并刷新 1 条记忆时间戳。'
          }
          if (stage === 'proactive_audit') {
            reminders.update(existingReminder.id, {
              sessionId: sid,
              reason: '远端 origin/main 已合入 MAX_BURST=25 改动',
              prompt: '核对线上灰度是否生效。',
            })
            return '已更新既有提醒证据，无新增提醒。'
          }
          return '阶段一增量提炼完成，无新增记忆。'
        },
      })

      const state = await dreaming.runForBot('sota-bot', {
        force: true,
        now: new Date(2026, 10, 30, 3, 5, 0),
      })

      expect(state.status, state.lastSummary).toBe('succeeded')
      expect(turnSessions.map((t) => t.stage)).toEqual([
        'ingest',
        'deep_consolidate',
        'proactive_audit',
      ])
      // All 3 stages ran in 3 completely isolated sessions (zero context reuse!)
      const stageIds = turnSessions.map((t) => t.sessionId)
      expect(new Set(stageIds).size).toBe(3)
      expect(createdSessionIds).toEqual(stageIds)
      expect(archivedSessionIds).toHaveLength(3)
      expect(new Set(archivedSessionIds)).toEqual(new Set(stageIds))
      // Primary session registered in dream_sessions points to Stage 2 (deep_consolidate)
      const stage2Sid = turnSessions[1]!.sessionId
      expect(state.lastSessionId).toBe(stage2Sid)
      expect(state.proactiveStats?.remindersCreated).toBe(0)
      expect(state.proactiveStats?.remindersUpdated).toBe(1)
      expect(store.getReminder(existingReminder.id)?.prompt).toBe('核对线上灰度是否生效。')
      expect(state.proactiveStats?.stageSessions).toHaveLength(3)

      const dreamSession = store.listDreamSessions('sota-bot').find((d) => d.sessionId === stage2Sid)
      expect(dreamSession?.memoryStats).toMatchObject({
        created: 0,
        updated: 0,
        superseded: 0,
        archived: 0,
        verified: 1,
      })
      expect(dreamSession?.proactiveStats?.remindersUpdated).toBe(1)
      expect(dreamSession?.outcome).toBe('memory_updated')

      const journal = readFileSync(join(dataDir, 'dreaming', 'sota-bot', 'DREAMS.md'), 'utf8')
      expect(journal).toContain('核验 1')
      expect(journal).toContain('更新提醒 1 条')
      expect(journal).toContain('独立阶段会话：')
      expect(journal).toContain(existingReminder.id)

      // Only origin/main advanced. HEAD, index and the working tree must stay intact.
      expect(git(localRepo, ['rev-parse', 'HEAD', 'origin/main^']).split('\n')).toEqual([head, head])
      expect(git(localRepo, ['status', '--porcelain'])).toBe('')
      expect(readFileSync(join(localRepo, 'src', 'cache', 'limiter.ts'), 'utf8')).toBe(
        'export const MAX_BURST = 10\n',
      )
    })
  })

  it('records explicit skippedStages and DREAMS.md notes on duration cutoff, and reserves an entry window for Stage 3', async () => {
    const setupBudgetHarness = (sessionCount: number, maxDurationMinutes: number) => {
      const dataDir = makeTempDir()
      const workDir = makeTempDir()
      const store = new LarkBridgeStore(dataDir)
      const memory = new MemoryService(dataDir, store)
      const reminders = new ProactiveReminderService({
        store,
        sendToChat: vi.fn().mockResolvedValue(undefined),
        sendToUser: vi.fn().mockResolvedValue(undefined),
        runReminderTurn: vi.fn().mockResolvedValue('ok'),
      })
      store.upsertBot({
        id: 'budget-bot',
        name: '预算伙伴',
        enabled: true,
        larkAppId: 'cli_budget',
        larkAppSecret: 'sec_budget',
        defaultWorkingDir: workDir,
        experimental: {
          dreaming: {
            enabled: true,
            scheduleTime: '03:00',
            minNewSessions: 1,
            maxDurationMinutes,
            deepConsolidation: true,
            scopes: ['踩坑与排障经验'],
            cleanupAndCorrect: true,
          },
          proactive: {
            remindersEnabled: true,
            reminderCreationMode: 'silent',
            autoCodeEnabled: false,
            branchPrefix: 'agent/',
          },
        },
      })
      memory.upsert({
        botId: 'budget-bot',
        type: 'feedback',
        title: '已有核心规范',
        content: '用于触发阶段二存量验真。',
        scope: 'bot',
      })
      const sessionEventsMap = new Map<string, SessionEvent[]>()
      for (let i = 0; i < sessionCount; i += 1) {
        const sid = `sess-budget-${i}`
        store.upsertManagedSession({
          sessionId: sid,
          botId: 'budget-bot',
          chatId: 'oc_team',
          routeKey: `budget-bot:oc_team:${sid}`,
          trigger: 'mention',
          createdAtMs: 1_700_000_000_000 + i * 1000,
          lastActivityMs: 1_700_000_000_500 + i * 1000,
        })
        sessionEventsMap.set(sid, [
          {
            type: 'user/message',
            time: 1_700_000_000_100 + i * 1000,
            data: { content: [{ type: 'text', text: `<user_message>请排查第 ${i + 1} 个线上配置问题</user_message>` }] },
          } as unknown as SessionEvent,
          {
            type: 'assistant/message',
            time: 1_700_000_000_400 + i * 1000,
            data: { message: { content: [{ type: 'text', text: `已完成第 ${i + 1} 项排查并给出结论。` }] } },
          } as unknown as SessionEvent,
        ])
      }
      const fakeCtx = {
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        sessions: {
          get: (id: string) => {
            const evs = sessionEventsMap.get(id)
            return evs ? ({ id, snapshotEvents: () => evs } as unknown as Session) : undefined
          },
        },
        agents: {
          create: vi.fn(async ({ sessionId }: { sessionId: string }) => ({
            agent: { session: { id: sessionId, header: { cwd: workDir, agentPreset: 'standard' } } },
            dispose: vi.fn().mockResolvedValue(undefined),
          })),
        },
        get: vi.fn().mockReturnValue(undefined),
      } as unknown as Context
      const runtimes = {
        resolveAgentLaunch: vi.fn().mockResolvedValue({
          provider: 'mock',
          model: 'mock-model',
          mountPreset: vi.fn().mockResolvedValue(undefined),
        }),
      } as unknown as RuntimeCatalog
      const workspaces = {
        attachSession: vi.fn().mockResolvedValue(undefined),
        archiveSession: vi.fn().mockResolvedValue(undefined),
      } as unknown as WorkspaceGrouping
      return { dataDir, store, memory, reminders, fakeCtx, runtimes, workspaces }
    }

    // Case 1: Stage 2 overruns 45m total budget -> Stage 3 skipped with explicit reason
    let fakeNowMs = Date.parse('2026-12-05T03:00:00+08:00')
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNowMs)
    const h1 = setupBudgetHarness(2, 45)
    try {
      const seenStagePrompts: Array<{ stage: string; prompt: string }> = []
      const dreaming1 = new DreamingService({
        ctx: h1.fakeCtx,
        dataDir: h1.dataDir,
        store: h1.store,
        memory: h1.memory,
        getReminders: () => h1.reminders,
        runtimes: h1.runtimes,
        workspaces: h1.workspaces,
        runTurn: vi.fn(async (_agent, content) => {
          const prompt = content.map((b) => ('text' in b ? b.text : '')).join('\n')
          const stage = /stage="([^"]+)"/.exec(prompt)?.[1] ?? 'unknown'
          seenStagePrompts.push({ stage, prompt })
          if (stage === 'ingest') fakeNowMs += 19 * 60_000
          if (stage === 'deep_consolidate') fakeNowMs += 32 * 60_000
          return `${stage} 完成`
        }),
      })
      const st1 = await dreaming1.runForBot('budget-bot', {
        force: true,
        now: new Date(fakeNowMs),
      })
      expect(seenStagePrompts.map((s) => s.stage)).toEqual(['ingest', 'deep_consolidate'])
      expect(seenStagePrompts[1]!.prompt).toContain('budget_minutes="15"')
      expect(seenStagePrompts[1]!.prompt).toContain('预留约 11 分钟')
      expect(st1.status).toBe('succeeded')
      expect(st1.proactiveStats?.deepConsolidated).toBe(true)
      expect(st1.proactiveStats?.openLoopsAudited).toBe(false)
      expect(st1.proactiveStats?.maxDurationMinutes).toBe(45)
      expect(st1.proactiveStats?.skippedStages).toEqual([
        expect.objectContaining({
          stage: 'proactive_audit',
          label: '阶段三 · 前瞻盘点',
          reason: 'duration_budget',
        }),
      ])
      expect(st1.lastSummary).toContain('跳过阶段三')
      const journal1 = readFileSync(join(h1.dataDir, 'dreaming', 'budget-bot', 'DREAMS.md'), 'utf8')
      expect(journal1).toContain('- 跳过阶段：阶段三 · 前瞻盘点（已达总时长上限 45m')
    } finally {
      h1.reminders.stop()
      h1.store.close()
    }

    // Case 2: Stage 1 finishes inside Stage 3's reserved 11m window (35m / 45m) -> skips Stage 2 to preserve Stage 3
    fakeNowMs = Date.parse('2026-12-05T03:00:00+08:00')
    const h2 = setupBudgetHarness(2, 45)
    try {
      const stages2: string[] = []
      const dreaming2 = new DreamingService({
        ctx: h2.fakeCtx,
        dataDir: h2.dataDir,
        store: h2.store,
        memory: h2.memory,
        getReminders: () => h2.reminders,
        runtimes: h2.runtimes,
        workspaces: h2.workspaces,
        runTurn: vi.fn(async (_agent, content) => {
          const prompt = content.map((b) => ('text' in b ? b.text : '')).join('\n')
          const stage = /stage="([^"]+)"/.exec(prompt)?.[1] ?? 'unknown'
          stages2.push(stage)
          if (stage === 'ingest') fakeNowMs += 35 * 60_000
          if (stage === 'proactive_audit') fakeNowMs += 5 * 60_000
          return `${stage} 完成`
        }),
      })
      const st2 = await dreaming2.runForBot('budget-bot', {
        force: true,
        now: new Date(fakeNowMs),
      })
      expect(stages2).toEqual(['ingest', 'proactive_audit'])
      expect(st2.proactiveStats?.deepConsolidated).toBe(false)
      expect(st2.proactiveStats?.openLoopsAudited).toBe(true)
      expect(st2.proactiveStats?.skippedStages).toEqual([
        expect.objectContaining({
          stage: 'deep_consolidate',
          reason: 'reserved_for_next_stage',
        }),
      ])
      expect(st2.lastSummary).toContain('跳过阶段二')
    } finally {
      h2.reminders.stop()
      h2.store.close()
    }

    // Case 3: Multi-batch Stage 1 hits stage1CutoffMs (21m / 45m) -> defers batch 2 and runs Stage 2 + 3
    fakeNowMs = Date.parse('2026-12-05T03:00:00+08:00')
    const h3 = setupBudgetHarness(18, 45)
    try {
      const stages3: string[] = []
      const dreaming3 = new DreamingService({
        ctx: h3.fakeCtx,
        dataDir: h3.dataDir,
        store: h3.store,
        memory: h3.memory,
        getReminders: () => h3.reminders,
        runtimes: h3.runtimes,
        workspaces: h3.workspaces,
        runTurn: vi.fn(async (_agent, content) => {
          const prompt = content.map((b) => ('text' in b ? b.text : '')).join('\n')
          const stage = /stage="([^"]+)"/.exec(prompt)?.[1] ?? 'unknown'
          stages3.push(stage)
          if (stage === 'ingest') fakeNowMs += 22 * 60_000
          if (stage === 'deep_consolidate') fakeNowMs += 8 * 60_000
          if (stage === 'proactive_audit') fakeNowMs += 4 * 60_000
          return `${stage} 完成`
        }),
      })
      const st3 = await dreaming3.runForBot('budget-bot', {
        force: true,
        now: new Date(fakeNowMs),
      })
      expect(stages3).toEqual(['ingest', 'deep_consolidate', 'proactive_audit'])
      expect(st3.proactiveStats?.batchesRun).toBe(1)
      expect(st3.proactiveStats?.backlogRemaining).toBe(3)
      expect(st3.proactiveStats?.skippedStages).toEqual([
        expect.objectContaining({
          stage: 'ingest',
          reason: 'reserved_for_next_stage',
        }),
      ])
      expect(st3.lastSummary).toContain('阶段一未排空')
    } finally {
      h3.reminders.stop()
      h3.store.close()
      nowSpy.mockRestore()
    }
  })

  it('exits cleanly without touching closed SQLite or leaking unhandledRejection when interrupted by reload/shutdown', async () => {
    const dataDir = makeTempDir()
    const workDir = makeTempDir()
    const store = new LarkBridgeStore(dataDir)
    const memory = new MemoryService(dataDir, store)
    const shutdownController = new AbortController()
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const handleDispose = vi.fn(async () => {})

    store.upsertBot({
      id: 'dream-race-bot',
      name: 'RaceBot',
      enabled: true,
      larkAppId: 'cli_race',
      larkAppSecret: 'sec_test',
      defaultWorkingDir: workDir,
      experimental: {
        dreaming: {
          enabled: true,
          scheduleTime: '03:00',
          minNewSessions: 1,
          deepConsolidation: false,
        },
        proactive: {
          remindersEnabled: false,
          autoCodeEnabled: false,
        },
      },
    })
    store.upsertBot({
      id: 'dream-second-bot',
      name: 'SecondBot',
      enabled: true,
      larkAppId: 'cli_second',
      larkAppSecret: 'sec_test',
      defaultWorkingDir: workDir,
      experimental: {
        dreaming: {
          enabled: true,
          scheduleTime: '03:00',
          minNewSessions: 1,
        },
      },
    })
    store.upsertManagedSession({
      sessionId: 'sess-race-1',
      botId: 'dream-race-bot',
      chatId: 'oc_race',
      routeKey: 'dream-race-bot:oc_race',
      trigger: 'mention',
      createdAtMs: Date.now() - 60_000,
      lastActivityMs: Date.now() - 30_000,
    })

    const fakeEvents: SessionEvent[] = [
      {
        seq: 1,
        time: Date.now() - 50_000,
        type: 'user/message',
        data: { content: [{ type: 'text', text: '<user_message>请记录一条关键发布约定，确保重启期间不丢状态。</user_message>' }] },
      } as unknown as SessionEvent,
      {
        seq: 2,
        time: Date.now() - 40_000,
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: '已确认并记录该约定。' }] } },
      } as unknown as SessionEvent,
    ]
    const fakeCtx = {
      logger,
      sessions: {
        get: (id: string) =>
          id === 'sess-race-1'
            ? ({ id, snapshotEvents: () => fakeEvents } as unknown as Session)
            : undefined,
      },
      get: () => undefined,
      agents: {
        create: vi.fn(async ({ sessionId }: { sessionId: string }) => ({
          agent: { session: { id: sessionId, header: { cwd: workDir, agentPreset: 'standard' } } },
          dispose: handleDispose,
        })),
      },
    } as unknown as Context

    let rejectTurn!: (err: Error) => void
    let markTurnStarted!: () => void
    const turnStarted = new Promise<void>((r) => {
      markTurnStarted = r
    })
    const runTurn = vi.fn(
      () =>
        new Promise<string>((_resolve, reject) => {
          rejectTurn = reject
          markTurnStarted()
        }),
    )

    const dreaming = new DreamingService({
      ctx: fakeCtx,
      dataDir,
      store,
      memory,
      shutdownSignal: shutdownController.signal,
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
      runTurn,
    })

    const rejections: unknown[] = []
    const onUnhandled = (err: unknown) => rejections.push(err)
    process.on('unhandledRejection', onUnhandled)
    try {
      const tickPromise = dreaming.tick(new Date(2026, 11, 8, 3, 5, 0))
      await turnStarted
      expect(dreaming.getActiveCount()).toBe(1)

      // Exact plugin HMR unload order: prepareShutdown -> abort -> stop() -> store.close()
      dreaming.prepareShutdown()
      shutdownController.abort()
      await dreaming.stop()
      expect(handleDispose).toHaveBeenCalledTimes(1)
      store.close()
      expect(store.isOpen).toBe(false)

      // Simulate delayed rejection from the aborted host turn after SQLite is already closed
      rejectTurn(new TurnAbortedError('disposed', '本轮执行因服务重载或停机已中断'))
      await expect(tickPromise).resolves.toBeUndefined()
      await new Promise((r) => setTimeout(r, 20))

      expect(dreaming.getActiveCount()).toBe(0)
      expect(runTurn).toHaveBeenCalledTimes(1)
      expect(rejections).toEqual([])
      expect(logger.error).not.toHaveBeenCalled()

      // Restarted store reconciles the interrupted `running` row cleanly
      const reopened = new LarkBridgeStore(dataDir)
      try {
        const state = reopened.getDreamState('dream-race-bot')
        expect(state?.status).toBe('failed')
        expect(state?.lastSummary).toBe('执行因服务重启中断')
      } finally {
        reopened.close()
      }
    } finally {
      process.off('unhandledRejection', onUnhandled)
      if (store.isOpen) store.close()
    }
  })

  it('exits catch cleanup cleanly when store closes mid-archiveSession after a non-shutdown turn error', async () => {
    const dataDir = makeTempDir()
    const workDir = makeTempDir()
    const store = new LarkBridgeStore(dataDir)
    const memory = new MemoryService(dataDir, store)
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    store.upsertBot({
      id: 'dream-archive-race',
      name: 'ArchiveRaceBot',
      enabled: true,
      larkAppId: 'cli_archive_race',
      larkAppSecret: 'sec_test',
      defaultWorkingDir: workDir,
      experimental: {
        dreaming: { enabled: true, minNewSessions: 1, deepConsolidation: false },
        proactive: { remindersEnabled: false, autoCodeEnabled: false },
      },
    })
    store.upsertManagedSession({
      sessionId: 'sess-archive-race-1',
      botId: 'dream-archive-race',
      chatId: 'oc_race',
      routeKey: 'dream-archive-race:oc_race',
      trigger: 'mention',
      createdAtMs: Date.now() - 60_000,
      lastActivityMs: Date.now() - 30_000,
    })
    const fakeEvents: SessionEvent[] = [
      {
        seq: 1,
        time: Date.now() - 50_000,
        type: 'user/message',
        data: { content: [{ type: 'text', text: '<user_message>记录排查结论</user_message>' }] },
      } as unknown as SessionEvent,
      {
        seq: 2,
        time: Date.now() - 40_000,
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: '已记录。' }] } },
      } as unknown as SessionEvent,
    ]
    const dreaming = new DreamingService({
      ctx: {
        logger,
        sessions: {
          get: (id: string) =>
            id === 'sess-archive-race-1'
              ? ({ id, snapshotEvents: () => fakeEvents } as unknown as Session)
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
        archiveSession: vi.fn(async () => {
          // Simulate host closing SQLite while catch block awaits `archiveSession`.
          store.close()
        }),
      } as unknown as WorkspaceGrouping,
      runTurn: vi.fn(async () => {
        throw new Error('upstream timeout')
      }),
    })

    try {
      const state = await dreaming.runForBot('dream-archive-race', { force: true })
      expect(state.status).toBe('running')
      expect(dreaming.getActiveCount()).toBe(0)
    } finally {
      if (store.isOpen) store.close()
    }
  })

  it('catches non-shutdown errors thrown from interval tick and logs without unhandledRejection', async () => {
    const dataDir = makeTempDir()
    const store = new LarkBridgeStore(dataDir)
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const dreaming = new DreamingService({
      ctx: { logger, sessions: { get: () => undefined }, get: () => undefined } as unknown as Context,
      dataDir,
      store,
      runtimes: {} as RuntimeCatalog,
      workspaces: {} as WorkspaceGrouping,
      runTurn: vi.fn(),
    })
    vi.spyOn(store, 'listBots').mockImplementation(() => {
      throw new Error('simulated listBots failure')
    })

    const rejections: unknown[] = []
    const onUnhandled = (err: unknown) => rejections.push(err)
    process.on('unhandledRejection', onUnhandled)
    try {
      dreaming.start(15)
      await new Promise((r) => setTimeout(r, 60))
      await dreaming.stop()
      expect(rejections).toEqual([])
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('simulated listBots failure'),
      )
    } finally {
      process.off('unhandledRejection', onUnhandled)
      await dreaming.stop()
      store.close()
    }
  })
})
