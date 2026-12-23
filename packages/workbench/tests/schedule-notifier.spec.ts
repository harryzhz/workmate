import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { promisify } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentToolFacade } from '../src/agent-tool-facade.js'
import { LarkBridgeManager } from '../src/bridge-manager.js'
import { CLI_SESSION_ID_HEADER, OPERATOR_TOKEN_HEADER, ensureCliAuthEndpoint } from '../src/cli-support.js'
import { createLarkHttpHandler, type ConnectionAdmitter } from '../src/http-api.js'
import { MemoryService } from '../src/memory-service.js'
import { ProactiveReminderService } from '../src/reminder-service.js'
import {
  formatScheduleRuleSummary,
  ScheduleNotifier,
  type HostScheduleService,
  type ScheduleCreateInputLike,
  type ScheduleEditRequestLike,
  type ScheduleEntryLike,
} from '../src/schedule-notifier.js'
import { LarkBridgeStore } from '../src/store.js'
import type { WorkspaceGrouping } from '../src/workspace-grouping.js'
import { loopbackCliEnv } from './loopback-cli-env.js'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lark-schedule-test-'))
  tempDirs.push(dir)
  return dir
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

describe('ScheduleNotifier, <system_reminder><schedule> injection & /api/workmate/schedules', () => {
  it('injects bound group delivery context (without dumping member rosters) into scheduled prompts and delivers notifications', async () => {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)

    store.upsertBot({
      id: 'dsh-bot',
      name: 'DSH-Bot',
      larkAppId: 'cli_123',
      larkAppSecret: 'sec',
      defaultWorkingDir: '~',
    })
    store.mergeDiscoveredChats('dsh-bot', [
      {
        botId: 'dsh-bot',
        botName: 'DSH-Bot',
        larkAppId: 'cli_123',
        chatId: 'oc_team',
        name: '研发协作群',
      },
      {
        botId: 'dsh-bot',
        botName: 'DSH-Bot',
        larkAppId: 'cli_123',
        chatId: 'oc_ops',
        name: '研发值班群',
      },
    ])
    store.upsertBinding({
      routeKey: 'cli_123:oc_team:om_root_topic',
      botId: 'dsh-bot',
      botName: 'DSH-Bot',
      larkAppId: 'cli_123',
      chatId: 'oc_team',
      chatName: '研发协作群',
      workspaceName: 'DSH-Bot',
      sessionId: 'session-origin',
      agentPreset: 'codex',
      workingDir: '/repo',
      trigger: 'mention',
      createdAtMs: 1000,
      lastActivityMs: 1000,
    })

    const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const emit = (event: string, ...args: unknown[]) => {
      for (const fn of listeners.get(event) ?? []) fn(...args)
    }

    const catalogEntries: ScheduleEntryLike[] = [
      {
        id: 'sched-implicit',
        kind: 'daily',
        title: '每日构建巡检',
        prompt: '检查每日构建状态',
        status: 'active',
        scheduledAt: '2026-11-21T09:00:00.000Z',
        time: '09:00:00',
        target: { kind: 'new', create: { cwd: '/repo' } },
        involvedSessionIds: ['session-origin'],
      },
      {
        id: 'sched-explicit',
        kind: 'weekly',
        title: '代码仓库 PR 巡检',
        prompt: '巡检开启中的 PR 状态',
        status: 'active',
        scheduledAt: '2026-11-21T02:00:00.000Z',
        time: '09:30:00',
        weekdays: [1, 2, 3, 4, 5],
        target: { kind: 'new', create: { cwd: '/repo' } },
        involvedSessionIds: [],
      },
    ]

    const scheduleService: HostScheduleService = {
      catalog: async () => catalogEntries,
      view: async ({ id }) => catalogEntries.find((e) => e.id === id) ?? { code: 'schedule_not_found' },
      run: vi.fn(async ({ id }) => catalogEntries.find((e) => e.id === id) ?? { code: 'schedule_not_found' }),
    }

    const fakeCtx = {
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
      sessions: { get: () => undefined },
      on(event: string, fn: (...args: unknown[]) => void) {
        const list = listeners.get(event) ?? []
        list.push(fn)
        listeners.set(event, list)
        return () => {
          listeners.set(
            event,
            (listeners.get(event) ?? []).filter((item) => item !== fn),
          )
        }
      },
      get(name: string) {
        if (name === 'schedule') return scheduleService
        return undefined
      },
    } as unknown as Context

    const attachSession = vi.fn().mockResolvedValue(undefined)
    const sendScheduleMessage = vi.fn().mockResolvedValue(undefined)

    const notifier = new ScheduleNotifier({
      ctx: fakeCtx,
      store,
      workspaces: { attachSession, archiveSession: vi.fn().mockResolvedValue(true) } as unknown as WorkspaceGrouping,
      getBotOpenId: () => 'ou_bot_self',
      sendScheduleMessage,
    })
    notifier.start()

    const manager = { store, schedules: notifier } as unknown as LarkBridgeManager
    const admitter: ConnectionAdmitter = { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }
    const handler = createLarkHttpHandler(fakeCtx, admitter, manager)

    // 1. Implicit inheritance + weekday rule formatting in GET /schedules
    const list1 = await invokeHandler(handler, { url: '/api/workmate/schedules' })
    expect(list1.status).toBe(200)
    const views1 = list1.json.schedules as Array<Record<string, unknown>>
    expect(views1).toHaveLength(2)
    expect(views1[0]).toMatchObject({
      id: 'sched-implicit',
      ruleSummary: '每天 09:00',
      configured: false,
      inferredOrigin: {
        botId: 'dsh-bot',
        chatId: 'oc_team',
        chatName: '研发协作群',
        replyToMessageId: 'om_root_topic',
      },
    })
    expect(views1[1]).toMatchObject({
      id: 'sched-explicit',
      ruleSummary: '每周一至周五 09:30',
    })

    // 2. Bind sched-explicit to oc_team and verify <system_reminder source="lark_schedule"> injection!
    await invokeHandler(handler, {
      method: 'PUT',
      url: '/api/workmate/schedules/sched-explicit',
      body: {
        enabled: true,
        targets: [{ botId: 'dsh-bot', chatId: 'oc_team' }],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
      },
    })

    const receivedMessages: UserMessage[] = []
    const fakeAgent = {
      session: { id: 'session-sched-run' },
      followup: (msg: UserMessage) => {
        receivedMessages.push(msg)
      },
    } as unknown as Agent

    // Simulate Cordis `schedule/resolve-agent` waterfall firing via registered `ctx.on` listener
    const resolveHook = listeners.get('schedule/resolve-agent')?.[0] as
      | ((sid: string, next: () => Promise<Agent>) => Promise<Agent>)
      | undefined
    expect(resolveHook).toBeTypeOf('function')
    await resolveHook!('session-sched-run', async () => fakeAgent)
    fakeAgent.followup({
      id: 'msg-sched-1',
      role: 'user',
      source: { kind: 'schedule' },
      content: [
        {
          type: 'text',
          text: [
            '[SCHEDULE REMINDER]',
            'schedule_id_json: "sched-explicit"',
            'occurrence_at: 2026-11-21T01:30:00.000Z',
            'reminder_prompt_json: "巡检开启中的 PR 状态"',
          ].join('\n'),
        },
      ],
    } as unknown as UserMessage)

    const injectedText = (receivedMessages[0]!.content[0] as { text: string }).text
    expect(injectedText).toContain('<system_reminder>\n<schedule schedule_id="sched-explicit"')
    expect(injectedText).toContain('智能体「DSH-Bot」(bot_id="dsh-bot", app_id="cli_123", bot_open_id="ou_bot_self") -> 群聊「研发协作群」(chat_id="oc_team")')
    expect(injectedText).not.toContain('群成员：')
    expect(injectedText).toContain('workmate members --bot <botId> --chat <chatId> --query <姓名>')
    expect(injectedText).not.toContain('.dsh')
    expect(injectedText).not.toContain('本自动化任务已绑定飞书通知投递')
    expect(notifier.getActiveSessionContext('session-sched-run')?.targets[0]?.chatId).toBe('oc_team')

    // 3. Implicit schedule fires across multiple steps (commentary + tool call -> final answer)
    // and pushes ONLY the final response to the inherited group
    const spawnedSession = { id: 'session-spawned-1', header: { cwd: '/repo' } } as unknown as Session
    ;(catalogEntries[0] as { lastDelivery?: unknown }).lastDelivery = {
      scheduledAt: '2026-11-21T09:00:00.000Z',
      deliveredAt: '2026-11-21T09:00:01.000Z',
      messageId: 'msg-1',
      targetSessionId: 'session-spawned-1',
    }
    emit('session/event', spawnedSession, { type: 'turn/start', data: { turn: 1 } } as unknown as SessionEvent)
    emit('session/event', spawnedSession, {
      type: 'user/message',
      data: { id: 'msg-1', source: { kind: 'schedule' } },
    } as unknown as SessionEvent)
    emit('session/event', spawnedSession, {
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: {
          content: [
            { type: 'text', text: '我会先查询流水线记录，再汇总巡检结果。' },
            { type: 'tool-call', id: 'tc_1', name: 'bash', arguments: '{}' },
          ],
        },
      },
    } as unknown as SessionEvent)
    emit('session/event', spawnedSession, {
      type: 'tool/call',
      data: { turn: 1, step: 1, callId: 'tc_1', name: 'bash', arguments: '{}' },
    } as unknown as SessionEvent)
    emit('session/event', spawnedSession, {
      type: 'assistant/message',
      data: { turn: 1, step: 2, message: { content: [{ type: 'text', text: '巡检正常：全部流水线绿灯' }] } },
    } as unknown as SessionEvent)
    emit('session/event', spawnedSession, {
      type: 'turn/end',
      data: { turn: 1, reason: { kind: 'complete' } },
    } as unknown as SessionEvent)

    await vi.waitFor(() => {
      expect(sendScheduleMessage).toHaveBeenCalledTimes(1)
    })
    expect(sendScheduleMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        markdown: '巡检正常：全部流水线绿灯',
      }),
    )
    expect(attachSession).toHaveBeenCalledWith('/repo', 'repo', 'session-spawned-1')

    // 4. When sendIntermediateMessages is enabled on the schedule binding, intermediate progress
    // steps are pushed immediately (`isIntermediate: true`) and NOT concatenated into the final card
    sendScheduleMessage.mockClear()
    await invokeHandler(handler, {
      method: 'PUT',
      url: '/api/workmate/schedules/sched-explicit',
      body: {
        enabled: true,
        targets: [{ botId: 'dsh-bot', chatId: 'oc_ops' }],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
        sendIntermediateMessages: true,
      },
    })
    const spawnedSession2 = { id: 'session-spawned-2', header: { cwd: '/repo' } } as unknown as Session
    ;(catalogEntries[1] as { lastDelivery?: unknown }).lastDelivery = {
      scheduledAt: '2026-11-21T09:30:00.000Z',
      deliveredAt: '2026-11-21T09:30:01.000Z',
      messageId: 'msg-2',
      targetSessionId: 'session-spawned-2',
    }
    emit('session/event', spawnedSession2, { type: 'turn/start', data: { turn: 1 } } as unknown as SessionEvent)
    emit('session/event', spawnedSession2, {
      type: 'user/message',
      data: { id: 'msg-2', source: { kind: 'schedule' } },
    } as unknown as SessionEvent)
    emit('session/event', spawnedSession2, {
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: {
          content: [
            { type: 'text', text: '正在拉取开启中的 PR 列表…' },
            { type: 'tool-call', id: 'tc_pr_1', name: 'bash', arguments: '{}' },
          ],
        },
      },
    } as unknown as SessionEvent)

    // Intermediate progress card is pushed BEFORE turn/end!
    await vi.waitFor(() => {
      expect(sendScheduleMessage).toHaveBeenCalledTimes(1)
    })
    expect(sendScheduleMessage).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        chatId: 'oc_ops',
        markdown: '正在拉取开启中的 PR 列表…',
        isIntermediate: true,
      }),
    )

    emit('session/event', spawnedSession2, {
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 2,
        message: { content: [{ type: 'text', text: 'PR 巡检完成：共 3 个待审。' }] },
      },
    } as unknown as SessionEvent)
    emit('session/event', spawnedSession2, {
      type: 'turn/end',
      data: { turn: 1, reason: { kind: 'complete' } },
    } as unknown as SessionEvent)

    await vi.waitFor(() => {
      expect(sendScheduleMessage).toHaveBeenCalledTimes(2)
    })
    expect(sendScheduleMessage).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        chatId: 'oc_ops',
        markdown: 'PR 巡检完成：共 3 个待审。',
        isError: false,
      }),
    )
    expect(sendScheduleMessage.mock.calls[1]?.[0]?.isIntermediate).toBeUndefined()

    notifier.stop()
  })

  it('auto-backfills Group/Bot workingDir and agentPreset in agentCreateSchedule / createAndBind and rejects nonexistent cwd', async () => {
    const dataDir = makeTempDir()
    const botDir = makeTempDir()
    const groupDir = makeTempDir()
    const customDir = makeTempDir()
    const store = new LarkBridgeStore(dataDir)

    store.upsertBot({
      id: 'dsh-bot',
      name: 'DSH-Bot',
      enabled: false,
      larkAppId: 'cli_sched_bot',
      larkAppSecret: 'sec',
      defaultWorkingDir: botDir,
      agentPreset: 'claude-code',
    })
    store.upsertGroup({
      botId: 'dsh-bot',
      chatId: 'oc_custom_group',
      chatName: '独立目录研发群',
      enabled: true,
      workingDir: groupDir,
      runtimeMode: 'override',
      agentPreset: 'agy',
    })
    store.upsertGroup({
      botId: 'dsh-bot',
      chatId: 'oc_inherit_group',
      chatName: '继承目录群',
      enabled: true,
      workingDir: '',
    })
    store.upsertBinding({
      routeKey: 'cli_sched_bot:oc_custom_group:om_topic_1',
      botId: 'dsh-bot',
      botName: 'DSH-Bot',
      larkAppId: 'cli_sched_bot',
      chatId: 'oc_custom_group',
      chatName: '独立目录研发群',
      workspaceName: 'DSH-Bot',
      sessionId: 'sess-custom-group',
      agentPreset: 'agy',
      workingDir: groupDir,
      trigger: 'mention',
      createdAtMs: 1000,
      lastActivityMs: 1000,
    })

    const createdRequests: ScheduleCreateInputLike[] = []
    const scheduleService: HostScheduleService = {
      catalog: async () => [],
      create: vi.fn(async (req: ScheduleCreateInputLike) => {
        createdRequests.push(req)
        const idx = createdRequests.length
        return {
          id: `sched-created-${idx}`,
          kind: req.timing.kind,
          title: req.title,
          prompt: req.prompt,
          status: 'active',
          scheduledAt: '2026-11-23T01:30:00.000Z',
          target: { kind: 'new', ...(req.target?.create ? { create: req.target.create } : {}) },
          involvedSessionIds: [],
        }
      }),
      view: async () => ({ code: 'schedule_not_found' }),
      run: async () => ({ code: 'schedule_not_found' }),
    }

    const fakeCtx = {
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
      sessions: { get: () => undefined },
      llm: { listProviders: () => [] },
      on: () => () => {},
      get(name: string) {
        if (name === 'schedule') return scheduleService
        return undefined
      },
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
    const admitter: ConnectionAdmitter = { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }
    const handler = createLarkHttpHandler(fakeCtx, admitter, manager)

    const dailyTiming: ScheduleCreateInputLike['timing'] = {
      kind: 'daily',
      daily: { time: '09:30:00', time_zone: 'Asia/Shanghai' },
    }

    // 1. Bound group session with custom group workingDir & override runtime -> auto-backfills groupDir + agy
    const res1 = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/workmate/agent/schedules',
      body: {
        sessionId: 'sess-custom-group',
        title: '群独立目录巡检',
        prompt: '检查服务状态',
        timing: dailyTiming,
      },
    })
    expect(res1.status).toBe(201)
    expect(createdRequests[0]?.target).toEqual({
      kind: 'new',
      create: { cwd: groupDir, agentPreset: 'agy' },
    })
    expect(res1.json.binding).toMatchObject({
      scheduleId: 'sched-created-1',
      targets: [{ botId: 'dsh-bot', chatId: 'oc_custom_group' }],
    })

    // 2. Group without custom workingDir -> inherits Bot defaultWorkingDir + Bot agentPreset
    const res2 = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/workmate/agent/schedules',
      body: {
        botId: 'dsh-bot',
        chatId: 'oc_inherit_group',
        title: '群继承目录巡检',
        prompt: '检查流水线',
        timing: dailyTiming,
      },
    })
    expect(res2.status).toBe(201)
    expect(createdRequests[1]?.target).toEqual({
      kind: 'new',
      create: { cwd: botDir, agentPreset: 'claude-code' },
    })

    // 3. Unbound standalone call (no chatId, falls back to default bot) -> still backfills Bot defaultWorkingDir
    const res3 = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/workmate/agent/schedules',
      body: {
        title: '全局默认目录任务',
        prompt: '生成周报草稿',
        timing: dailyTiming,
      },
    })
    expect(res3.status).toBe(201)
    expect(createdRequests[2]?.target).toEqual({
      kind: 'new',
      create: { cwd: botDir, agentPreset: 'claude-code' },
    })

    // 4. Explicit cwd overrides Group/Bot workingDir
    const res4 = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/workmate/agent/schedules',
      body: {
        sessionId: 'sess-custom-group',
        cwd: customDir,
        agentPreset: 'codex',
        title: '显式指定目录任务',
        prompt: '巡检指定仓库',
        timing: dailyTiming,
      },
    })
    expect(res4.status).toBe(201)
    expect(createdRequests[3]?.target).toEqual({
      kind: 'new',
      create: { cwd: customDir, agentPreset: 'codex' },
    })

    // 5. Nonexistent explicit cwd fails fast with HTTP 400
    const missingDir = join(dataDir, 'does-not-exist-dir')
    const resBad = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/workmate/agent/schedules',
      body: {
        sessionId: 'sess-custom-group',
        cwd: missingDir,
        title: '错误目录任务',
        prompt: '巡检',
        timing: dailyTiming,
      },
    })
    expect(resBad.status).toBe(400)
    expect(String(resBad.json.error)).toContain('工作目录不存在')
    expect(createdRequests).toHaveLength(4)

    await manager.stop()
  })

  it('silences zero-width/sentinel scheduled outputs, skips interrupted/blocked turns, and resolves promoted aliasRouteKeys', async () => {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    store.upsertBot({
      id: 'dsh-bot',
      name: 'DSH-Bot',
      larkAppId: 'cli_123',
      larkAppSecret: 'sec',
      defaultWorkingDir: '~',
    })
    store.upsertBinding({
      routeKey: 'cli_123:oc_team:om_initial_1',
      aliasRouteKeys: ['cli_123:oc_team:om_promoted_root', 'cli_123:oc_team:omt_topic_1'],
      botId: 'dsh-bot',
      botName: 'DSH-Bot',
      larkAppId: 'cli_123',
      chatId: 'oc_team',
      chatName: '研发协作群',
      workspaceName: 'DSH-Bot',
      sessionId: 'session-promoted',
      agentPreset: 'codex',
      workingDir: '/repo',
      trigger: 'mention',
      createdAtMs: 1000,
      lastActivityMs: 1000,
    })

    const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const emit = (event: string, ...args: unknown[]) => {
      for (const fn of listeners.get(event) ?? []) fn(...args)
    }

    const entry: ScheduleEntryLike = {
      id: 'sched-silent-check',
      kind: 'daily',
      title: '巡检静默测试',
      prompt: '无异常输出 <no_reply/>',
      status: 'active',
      scheduledAt: '2026-11-23T09:00:00.000Z',
      time: '09:00:00',
      target: { kind: 'new', create: { cwd: '/repo' } },
      involvedSessionIds: ['session-promoted'],
    }
    const scheduleService: HostScheduleService = {
      catalog: async () => [entry],
      view: async () => entry,
      run: async () => entry,
    }
    const fakeCtx = {
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
      sessions: { get: () => undefined },
      on(event: string, fn: (...args: unknown[]) => void) {
        const list = listeners.get(event) ?? []
        list.push(fn)
        listeners.set(event, list)
        return () => {}
      },
      get(name: string) {
        return name === 'schedule' ? scheduleService : undefined
      },
    } as unknown as Context

    const sendScheduleMessage = vi.fn().mockResolvedValue(undefined)
    const archiveSession = vi.fn().mockResolvedValue(true)
    const notifier = new ScheduleNotifier({
      ctx: fakeCtx,
      store,
      workspaces: { attachSession: vi.fn().mockResolvedValue(undefined), archiveSession } as unknown as WorkspaceGrouping,
      sendScheduleMessage,
    })
    notifier.start()

    // 1. Inferred origin resolves promoted alias message id `om_promoted_root`
    const views = await notifier.listViews()
    expect(views.schedules[0]?.inferredOrigin?.replyToMessageId).toBe('om_promoted_root')

    // 2. Zero-width & `<no_reply/>` replies are silently skipped and archived
    const runWith = async (sid: string, msgId: string, text: string, endKind = 'completed') => {
      const s = { id: sid, header: { cwd: '/repo' } } as unknown as Session
      ;(entry as { lastDelivery?: unknown }).lastDelivery = {
        scheduledAt: '2026-11-23T09:00:00.000Z',
        deliveredAt: '2026-11-23T09:00:01.000Z',
        messageId: msgId,
        targetSessionId: sid,
      }
      emit('session/event', s, { type: 'turn/start', data: { turn: 1 } })
      emit('session/event', s, { type: 'user/message', data: { id: msgId, source: { kind: 'schedule' } } })
      emit('session/event', s, {
        type: 'assistant/message',
        data: { turn: 1, step: 1, message: { content: [{ type: 'text', text }] } },
      })
      emit('session/event', s, { type: 'turn/end', data: { turn: 1, reason: { kind: endKind } } })
      await new Promise((r) => setTimeout(r, 20))
    }

    await runWith('sess-zwsp', 'm-zwsp', '\u200b')
    await runWith('sess-sentinel', 'm-sentinel', '<no_reply/>')
    // 3. Interrupted turn does not falsely notify even under notifyOn='always'
    store.upsertScheduleBinding({
      scheduleId: entry.id,
      enabled: true,
      targets: [{ botId: 'dsh-bot', chatId: 'oc_team' }],
      deliveryMode: 'thread',
      notifyOn: 'always',
      sendIntermediateMessages: false,
    })
    await runWith('sess-interrupted', 'm-interrupted', '', 'interrupted')

    expect(sendScheduleMessage).not.toHaveBeenCalled()
    expect(archiveSession).toHaveBeenCalledWith('sess-zwsp')
    expect(archiveSession).toHaveBeenCalledWith('sess-sentinel')

    // 4. When sendIntermediateMessages is false, mid-turn standalone waiting text during an open
    // background tool must NOT spam Feishu, while still falling back if trailing cleanup has no text
    // and staying silent if the turn terminates with <no_reply/>.
    store.upsertScheduleBinding({
      scheduleId: entry.id,
      enabled: true,
      targets: [{ botId: 'dsh-bot', chatId: 'oc_team' }],
      deliveryMode: 'thread',
      notifyOn: 'non_empty',
      sendIntermediateMessages: false,
    })

    // 4a. Background wait note followed by final report -> ONLY 1 clean final report
    const sWaitFinal = { id: 'sess-wait-final', header: { cwd: '/repo' } } as unknown as Session
    ;(entry as { lastDelivery?: unknown }).lastDelivery = {
      scheduledAt: '2026-11-23T09:10:00.000Z',
      deliveredAt: '2026-11-23T09:10:01.000Z',
      messageId: 'm-wait-final',
      targetSessionId: 'sess-wait-final',
    }
    emit('session/event', sWaitFinal, { type: 'turn/start', data: { turn: 1 } })
    emit('session/event', sWaitFinal, {
      type: 'user/message',
      data: { id: 'm-wait-final', source: { kind: 'schedule' } },
    })
    emit('session/event', sWaitFinal, {
      type: 'tool/call',
      data: { turn: 1, step: 1, callId: 'bg_1', name: 'bash', arguments: '{}' },
    })
    emit('session/event', sWaitFinal, {
      type: 'assistant/message',
      data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'Waiting for checks...' }] } },
    })
    await new Promise((r) => setTimeout(r, 25))
    expect(sendScheduleMessage).not.toHaveBeenCalled()
    emit('session/event', sWaitFinal, {
      type: 'tool/result',
      data: { turn: 1, step: 1, message: { toolCallId: 'bg_1', content: [{ type: 'text', text: 'ok' }] } },
    })
    emit('session/event', sWaitFinal, {
      type: 'assistant/message',
      data: { turn: 1, step: 2, message: { content: [{ type: 'text', text: '巡检最终结论：正常' }] } },
    })
    emit('session/event', sWaitFinal, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await vi.waitFor(() => {
      expect(sendScheduleMessage).toHaveBeenCalledTimes(1)
    })
    expect(sendScheduleMessage).toHaveBeenCalledWith(
      expect.objectContaining({ markdown: '巡检最终结论：正常' }),
    )

    // 4b. Substantive report followed by silent trailing cleanup tool -> report still delivered
    sendScheduleMessage.mockClear()
    const sCleanup = { id: 'sess-wait-cleanup', header: { cwd: '/repo' } } as unknown as Session
    ;(entry as { lastDelivery?: unknown }).lastDelivery = {
      scheduledAt: '2026-11-23T09:20:00.000Z',
      deliveredAt: '2026-11-23T09:20:01.000Z',
      messageId: 'm-wait-cleanup',
      targetSessionId: 'sess-wait-cleanup',
    }
    emit('session/event', sCleanup, { type: 'turn/start', data: { turn: 1 } })
    emit('session/event', sCleanup, {
      type: 'user/message',
      data: { id: 'm-wait-cleanup', source: { kind: 'schedule' } },
    })
    emit('session/event', sCleanup, {
      type: 'assistant/message',
      data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '巡检主报告：发现 1 项待处理' }] } },
    })
    emit('session/event', sCleanup, {
      type: 'tool/call',
      data: { turn: 1, step: 2, callId: 'clean_1', name: 'bash', arguments: '{}' },
    })
    emit('session/event', sCleanup, {
      type: 'tool/result',
      data: { turn: 1, step: 2, message: { toolCallId: 'clean_1', content: [{ type: 'text', text: 'ok' }] } },
    })
    emit('session/event', sCleanup, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await vi.waitFor(() => {
      expect(sendScheduleMessage).toHaveBeenCalledTimes(1)
    })
    expect(sendScheduleMessage).toHaveBeenCalledWith(
      expect.objectContaining({ markdown: '巡检主报告：发现 1 项待处理' }),
    )

    // 4c. Background wait note followed by <no_reply/> -> silently skipped without leaking wait text
    sendScheduleMessage.mockClear()
    const sWaitSilent = { id: 'sess-wait-silent', header: { cwd: '/repo' } } as unknown as Session
    ;(entry as { lastDelivery?: unknown }).lastDelivery = {
      scheduledAt: '2026-11-23T09:30:00.000Z',
      deliveredAt: '2026-11-23T09:30:01.000Z',
      messageId: 'm-wait-silent',
      targetSessionId: 'sess-wait-silent',
    }
    emit('session/event', sWaitSilent, { type: 'turn/start', data: { turn: 1 } })
    emit('session/event', sWaitSilent, {
      type: 'user/message',
      data: { id: 'm-wait-silent', source: { kind: 'schedule' } },
    })
    emit('session/event', sWaitSilent, {
      type: 'tool/call',
      data: { turn: 1, step: 1, callId: 'bg_s', name: 'bash', arguments: '{}' },
    })
    emit('session/event', sWaitSilent, {
      type: 'assistant/message',
      data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'Waiting for patrol check...' }] } },
    })
    emit('session/event', sWaitSilent, {
      type: 'tool/result',
      data: { turn: 1, step: 1, message: { toolCallId: 'bg_s', content: [{ type: 'text', text: 'ok' }] } },
    })
    emit('session/event', sWaitSilent, {
      type: 'assistant/message',
      data: { turn: 1, step: 2, message: { content: [{ type: 'text', text: '<no_reply/>' }] } },
    })
    emit('session/event', sWaitSilent, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await new Promise((r) => setTimeout(r, 30))
    expect(sendScheduleMessage).not.toHaveBeenCalled()

    notifier.stop()
  })

  it('supports updating and deleting schedules via /api/workmate/agent/schedules/:id with auth and validation', async () => {
    const dataDir = makeTempDir()
    const repoDir = makeTempDir()
    const nextDir = makeTempDir()
    const store = new LarkBridgeStore(dataDir)
    store.upsertBot({
      id: 'dsh-bot',
      name: 'DSH-Bot',
      enabled: false,
      larkAppId: 'cli_sched_edit',
      larkAppSecret: 'sec',
      defaultWorkingDir: repoDir,
    })
    store.upsertScheduleBinding({
      scheduleId: 'sched-daily-1',
      enabled: true,
      targets: [{ botId: 'dsh-bot', chatId: 'oc_team' }],
      deliveryMode: 'chat',
      notifyOn: 'non_empty',
    })

    const entries = new Map<string, ScheduleEntryLike>([
      [
        'sched-daily-1',
        {
          id: 'sched-daily-1',
          kind: 'daily',
          title: '每日服务巡检',
          prompt: '检查服务状态',
          status: 'active',
          time: '09:00:00.000',
          scheduledAt: '2026-11-26T01:00:00.000Z',
          target: { kind: 'new', create: { cwd: repoDir, agentPreset: 'agy' } },
          involvedSessionIds: [],
        },
      ],
      [
        'sched-session-1',
        {
          id: 'sched-session-1',
          kind: 'daily',
          title: '复用会话任务',
          prompt: '检查状态',
          status: 'active',
          time: '10:00:00.000',
          scheduledAt: '2026-11-26T02:00:00.000Z',
          target: { kind: 'session', sessionId: 'sess-existing' },
          involvedSessionIds: ['sess-existing'],
        },
      ],
    ])
    const editCalls: ScheduleEditRequestLike[] = []
    let forceConflict = false

    const scheduleService: HostScheduleService = {
      catalog: async () => [...entries.values()],
      view: async ({ id }) => entries.get(id) ?? { code: 'schedule_not_found' },
      run: async ({ id }) => entries.get(id) ?? { code: 'schedule_not_found' },
      edit: vi.fn(async (req: ScheduleEditRequestLike) => {
        editCalls.push(req)
        if (forceConflict) return { id: req.id, code: 'schedule_conflict' }
        const cur = entries.get(req.id)
        if (!cur) return { id: req.id, code: 'schedule_not_found' }
        if (req.action === 'delete') {
          entries.delete(req.id)
          return { id: req.id, deleted: true as const }
        }
        const next: ScheduleEntryLike = {
          ...cur,
          ...(req.patch.title !== undefined ? { title: req.patch.title } : {}),
          ...(req.patch.prompt !== undefined ? { prompt: req.patch.prompt } : {}),
          ...(req.patch.active !== undefined ? { status: req.patch.active ? 'active' : 'paused' } : {}),
          ...(req.patch.timing?.kind === 'daily'
            ? {
                kind: 'daily',
                time: `${req.patch.timing.daily.time}.000`,
                scheduledAt: '2026-11-25T23:00:00.000Z',
              }
            : {}),
          ...(req.patch.target ? { target: req.patch.target as ScheduleEntryLike['target'] } : {}),
        }
        entries.set(req.id, next)
        return next
      }),
    }

    const fakeCtx = {
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
      sessions: { get: () => undefined },
      llm: { listProviders: () => [] },
      on: () => () => {},
      get(name: string) {
        return name === 'schedule' ? scheduleService : undefined
      },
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
    const admitter: ConnectionAdmitter = { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }
    const handler = createLarkHttpHandler(fakeCtx, admitter, manager)

    // 1. Update timing to daily 07:00
    const resTiming = await invokeHandler(handler, {
      method: 'PATCH',
      url: '/api/workmate/agent/schedules/sched-daily-1',
      body: {
        timing: { kind: 'daily', daily: { time: '07:00:00', time_zone: 'Asia/Shanghai' } },
      },
    })
    expect(resTiming.status).toBe(200)
    expect(resTiming.json.ok).toBe(true)
    expect(resTiming.json.ruleSummary).toBe('每天 07:00')
    expect(resTiming.json.binding).toMatchObject({ scheduleId: 'sched-daily-1' })
    expect(editCalls[0]).toEqual({
      id: 'sched-daily-1',
      action: 'update',
      patch: { timing: { kind: 'daily', daily: { time: '07:00:00', time_zone: 'Asia/Shanghai' } } },
    })

    // 2. Update cwd alone preserves existing agentPreset; pause & resume work
    const resCwd = await invokeHandler(handler, {
      method: 'PATCH',
      url: '/api/workmate/agent/schedules/sched-daily-1',
      body: { cwd: nextDir, active: false },
    })
    expect(resCwd.status).toBe(200)
    expect(editCalls[1]).toEqual({
      id: 'sched-daily-1',
      action: 'update',
      patch: {
        target: { kind: 'new', create: { cwd: nextDir, agentPreset: 'agy' } },
        active: false,
      },
    })
    expect((resCwd.json.entry as ScheduleEntryLike).status).toBe('paused')

    // 3. Validation failures: empty patch, bad active type, nonexistent cwd, session-target cwd edit
    const resEmpty = await invokeHandler(handler, {
      method: 'PATCH',
      url: '/api/workmate/agent/schedules/sched-daily-1',
      body: {},
    })
    expect(resEmpty.status).toBe(400)

    const resBadActive = await invokeHandler(handler, {
      method: 'PATCH',
      url: '/api/workmate/agent/schedules/sched-daily-1',
      body: { active: 'false' },
    })
    expect(resBadActive.status).toBe(400)

    const resBadCwd = await invokeHandler(handler, {
      method: 'PATCH',
      url: '/api/workmate/agent/schedules/sched-daily-1',
      body: { cwd: join(dataDir, 'missing-dir') },
    })
    expect(resBadCwd.status).toBe(400)

    const resSessionTarget = await invokeHandler(handler, {
      method: 'PATCH',
      url: '/api/workmate/agent/schedules/sched-session-1',
      body: { cwd: nextDir },
    })
    expect(resSessionTarget.status).toBe(400)

    // 4. Not found (404) & conflict (409)
    const resMissing = await invokeHandler(handler, {
      method: 'PATCH',
      url: '/api/workmate/agent/schedules/sched-missing',
      body: { title: '新标题' },
    })
    expect(resMissing.status).toBe(404)
    expect(resMissing.json.code).toBe('schedule_not_found')

    forceConflict = true
    const resConflict = await invokeHandler(handler, {
      method: 'PATCH',
      url: '/api/workmate/agent/schedules/sched-daily-1',
      body: { title: '冲突标题' },
    })
    expect(resConflict.status).toBe(409)
    expect(resConflict.json.code).toBe('schedule_conflict')
    forceConflict = false

    // 5. Operator token is rejected fail-closed (403)
    const opHeaders = { [OPERATOR_TOKEN_HEADER]: manager.operatorAuth.token }
    const resOpPatch = await invokeHandler(handler, {
      method: 'PATCH',
      url: '/api/workmate/agent/schedules/sched-daily-1',
      headers: opHeaders,
      body: { title: '禁止修改' },
    })
    expect(resOpPatch.status).toBe(403)

    const resOpDel = await invokeHandler(handler, {
      method: 'DELETE',
      url: '/api/workmate/agent/schedules/sched-daily-1',
      headers: opHeaders,
    })
    expect(resOpDel.status).toBe(403)

    // 6. Delete removes host task and cascades to bridge schedule binding
    const resDel = await invokeHandler(handler, {
      method: 'DELETE',
      url: '/api/workmate/agent/schedules/sched-daily-1',
    })
    expect(resDel.status).toBe(200)
    expect(resDel.json).toEqual({
      ok: true,
      id: 'sched-daily-1',
      deleted: true,
      bindingDeleted: true,
    })
    expect(store.getScheduleBinding('sched-daily-1')).toBeUndefined()

    const resDelAgain = await invokeHandler(handler, {
      method: 'DELETE',
      url: '/api/workmate/agent/schedules/sched-daily-1',
    })
    expect(resDelAgain.status).toBe(404)

    await manager.stop()
  })

  it('lark-bridge CLI supports schedule update and delete commands against the agent API', async () => {
    const execFileAsync = promisify(execFile)
    const token = 'test-cli-bearer-token-1234567890'
    const received: Array<{ method: string; url: string; auth?: string; body: unknown }> = []

    const server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8').trim()
        received.push({
          method: req.method ?? '',
          url: req.url ?? '',
          auth: req.headers.authorization,
          body: raw ? JSON.parse(raw) : undefined,
        })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, id: 'sched-cli-1', ruleSummary: '每天 07:00' }))
      })
    })
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
    const addr = server.address() as { port: number }
    const apiBaseUrl = `http://127.0.0.1:${addr.port}/api/workmate`

    const cliScript = resolve(import.meta.dirname, '../../cli/bin/workmate.mjs')
    const env = loopbackCliEnv({
      WORKMATE_DATA_DIR: makeTempDir(),
      WORKMATE_API_URL: apiBaseUrl,
      WORKMATE_CLI_TOKEN: token,
    })

    try {
      const { stdout: updateOut } = await execFileAsync(
        process.execPath,
        [cliScript, 'schedule', 'update', 'sched-cli-1', '--daily', '07:00', '--tz', 'Asia/Shanghai'],
        { env, encoding: 'utf8' },
      )
      expect(JSON.parse(updateOut).ok).toBe(true)
      expect(received[0]).toEqual({
        method: 'PATCH',
        url: '/api/workmate/agent/schedules/sched-cli-1',
        auth: `Bearer ${token}`,
        body: {
          timing: { kind: 'daily', daily: { time: '07:00:00', time_zone: 'Asia/Shanghai' } },
        },
      })

      await execFileAsync(process.execPath, [cliScript, 'schedule', 'update', 'sched-cli-1', '--pause'], {
        env,
        encoding: 'utf8',
      })
      expect(received[1]).toEqual({
        method: 'PATCH',
        url: '/api/workmate/agent/schedules/sched-cli-1',
        auth: `Bearer ${token}`,
        body: { active: false },
      })

      await execFileAsync(process.execPath, [cliScript, 'schedule', 'delete', 'sched-cli-1'], {
        env,
        encoding: 'utf8',
      })
      expect(received[2]).toEqual({
        method: 'DELETE',
        url: '/api/workmate/agent/schedules/sched-cli-1',
        auth: `Bearer ${token}`,
        body: undefined,
      })

      // Conflicting --pause & --resume fails fast before hitting server
      await expect(
        execFileAsync(
          process.execPath,
          [cliScript, 'schedule', 'update', 'sched-cli-1', '--pause', '--resume'],
          { env, encoding: 'utf8' },
        ),
      ).rejects.toThrow()

      // Specifying --tz without any timing selector fails fast
      await expect(
        execFileAsync(
          process.execPath,
          [cliScript, 'schedule', 'update', 'sched-cli-1', '--tz', 'Asia/Shanghai'],
          { env, encoding: 'utf8' },
        ),
      ).rejects.toThrow()
      expect(received).toHaveLength(3)
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
  })

  it('injects <role> and scoped <memory> on first turn of fresh single-bot schedule sessions without duplicating reused sessions or leaking cross-group rules', async () => {
    const dir = makeTempDir()
    const repoDir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    const memory = new MemoryService(dir, store)

    store.upsertBot({
      id: 'dsh-bot',
      name: 'DSH-Bot',
      larkAppId: 'cli_123',
      larkAppSecret: 'sec',
      defaultWorkingDir: repoDir,
      role: {
        enabled: true,
        name: '运维巡检助手',
        systemPrompt: '巡检报告结论先行，禁止编造指标。',
      },
      experimental: {
        dreaming: { enabled: true },
        proactive: { remindersEnabled: true },
      },
    })
    store.upsertGroup({
      botId: 'dsh-bot',
      chatId: 'oc_ops',
      chatName: '研发值班群',
      enabled: true,
      role: {
        mode: 'append',
        name: '',
        systemPrompt: '值班群告警必须附带排查建议。',
      },
    })
    store.upsertGroup({
      botId: 'dsh-bot',
      chatId: 'oc_team',
      chatName: '研发协作群',
      enabled: true,
      role: {
        mode: 'append',
        name: '',
        systemPrompt: '协作群仅汇报阻塞项。',
      },
    })

    memory.upsert({
      botId: 'dsh-bot',
      scope: 'bot',
      type: 'feedback',
      title: '巡检报告禁止贴内部字段名',
      content: '输出巡检结论时用自然语言表述异常原因，不要罗列底层表字段名。',
      tags: ['巡检', 'report'],
    })
    memory.upsert({
      botId: 'dsh-bot',
      scope: 'chat',
      scopeId: 'oc_ops',
      type: 'project',
      title: '值班群专属升级联系人',
      content: 'P0 故障升级通知主值班。',
    })
    memory.upsert({
      botId: 'dsh-bot',
      scope: 'chat',
      scopeId: 'oc_team',
      type: 'project',
      title: '协作群专属周报口径',
      content: '仅统计核心交付。',
    })
    memory.upsert({
      botId: 'dsh-bot',
      scope: 'workspace',
      scopeId: repoDir,
      type: 'reference',
      title: '健康检查命令为 lark-bridge doctor',
      content: '巡检先跑 lark-bridge doctor。',
    })

    store.upsertScheduleBinding({
      scheduleId: 'sched-single',
      enabled: true,
      targets: [{ botId: 'dsh-bot', chatId: 'oc_ops' }],
      deliveryMode: 'chat',
      notifyOn: 'non_empty',
    })
    store.upsertScheduleBinding({
      scheduleId: 'sched-multi',
      enabled: true,
      targets: [
        { botId: 'dsh-bot', chatId: 'oc_ops' },
        { botId: 'dsh-bot', chatId: 'oc_team' },
      ],
      deliveryMode: 'chat',
      notifyOn: 'non_empty',
    })
    store.upsertScheduleBinding({
      scheduleId: 'sched-reused',
      enabled: true,
      targets: [{ botId: 'dsh-bot', chatId: 'oc_ops' }],
      deliveryMode: 'chat',
      notifyOn: 'non_empty',
    })

    const catalogEntries: ScheduleEntryLike[] = [
      {
        id: 'sched-single',
        kind: 'daily',
        title: '每日巡检',
        prompt: '执行每日服务健康巡检并汇报异常',
        status: 'active',
        scheduledAt: '2026-11-26T07:00:00.000Z',
        time: '07:00:00',
        target: { kind: 'new', create: { cwd: repoDir } },
        involvedSessionIds: [],
      },
      {
        id: 'sched-multi',
        kind: 'daily',
        title: '跨群公告巡检',
        prompt: '汇总巡检结果广播给各群',
        status: 'active',
        scheduledAt: '2026-11-26T08:00:00.000Z',
        time: '08:00:00',
        target: { kind: 'new', create: { cwd: repoDir } },
        involvedSessionIds: [],
      },
      {
        id: 'sched-reused',
        kind: 'every',
        title: '复用旧会话巡检',
        prompt: '检查状态',
        status: 'active',
        scheduledAt: '2026-11-26T09:00:00.000Z',
        everySeconds: 3600,
        target: { kind: 'session', sessionId: 'sess-existing-1' },
        involvedSessionIds: ['sess-existing-1'],
      },
    ]

    const fakeCtx = {
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
      sessions: { get: () => undefined },
      on: () => () => {},
      get: (name: string) =>
        name === 'schedule'
          ? ({
              catalog: async () => catalogEntries,
              view: async ({ id }: { id: string }) =>
                catalogEntries.find((e) => e.id === id) ?? { code: 'schedule_not_found' },
              run: async ({ id }: { id: string }) =>
                catalogEntries.find((e) => e.id === id) ?? { code: 'schedule_not_found' },
            } satisfies HostScheduleService)
          : undefined,
    } as unknown as Context

    const notifier = new ScheduleNotifier({
      ctx: fakeCtx,
      store,
      workspaces: { attachSession: vi.fn(), archiveSession: vi.fn() } as unknown as WorkspaceGrouping,
      memory,
      sendScheduleMessage: vi.fn().mockResolvedValue(undefined),
    })
    await notifier.refreshScheduleContextCache()

    const makeSchedMsg = (id: string, prompt: string): UserMessage =>
      ({
        id: `msg-${id}`,
        role: 'user',
        source: { kind: 'schedule' },
        content: [
          {
            type: 'text',
            text: `[SCHEDULE REMINDER]\nschedule_id_json: "${id}"\nreminder_prompt_json: "${prompt}"`,
          },
        ],
      }) as unknown as UserMessage

    // 1. Fresh single-group session gets <role> (bot + group) + <memory> (bot + ops + workspace, no team) + <schedule>
    const freshSession = {
      id: 'sess-sched-fresh',
      header: { cwd: repoDir },
      snapshotEvents: () => [],
    } as unknown as Session
    const enriched1 = notifier.enrichScheduleUserMessage(
      freshSession.id,
      makeSchedMsg('sched-single', '执行每日服务健康巡检'),
      freshSession,
    )
    const text1 = (enriched1.content[0] as { text: string }).text
    expect(text1.match(/<system_reminder>/g)).toHaveLength(1)
    expect(text1.indexOf('<role ')).toBeLessThan(text1.indexOf('<memory '))
    expect(text1.indexOf('<memory ')).toBeLessThan(text1.indexOf('<schedule '))
    expect(text1).toContain('值班群告警必须附带排查建议。')
    expect(text1).toContain('巡检报告禁止贴内部字段名')
    expect(text1).toContain('不要罗列底层表字段名')
    expect(text1).toContain('值班群专属升级联系人')
    expect(text1).toContain('健康检查命令为 lark-bridge doctor')
    expect(text1).not.toContain('协作群专属周报口径')

    // 2. Subsequent turn on the same session must NOT re-inject <role> or <memory>
    const enrichedSecondTurn = notifier.enrichScheduleUserMessage(
      freshSession.id,
      makeSchedMsg('sched-single', '二次巡检'),
      freshSession,
    )
    const text2 = (enrichedSecondTurn.content[0] as { text: string }).text
    expect(text2).toContain('<system_reminder>\n<schedule schedule_id="sched-single"')
    expect(text2).not.toContain('<role ')
    expect(text2).not.toContain('<memory ')

    // 3. Reused existing session (`target.kind === 'session'` or existing user/message) skips <role> and <memory>
    const reusedSession = {
      id: 'sess-existing-1',
      header: { cwd: repoDir },
      snapshotEvents: () => [{ type: 'user/message' }],
    } as unknown as Session
    const enrichedReused = notifier.enrichScheduleUserMessage(
      reusedSession.id,
      makeSchedMsg('sched-reused', '检查状态'),
      reusedSession,
    )
    const textReused = (enrichedReused.content[0] as { text: string }).text
    expect(textReused).toContain('<system_reminder>\n<schedule schedule_id="sched-reused"')
    expect(textReused).not.toContain('<role ')
    expect(textReused).not.toContain('<memory ')

    // 4. Multi-group broadcast injects bot-level <role> + bot/workspace <memory>, blocking chat-scoped leakage
    const multiSession = {
      id: 'sess-sched-multi',
      header: { cwd: repoDir },
      snapshotEvents: () => [],
    } as unknown as Session
    const enrichedMulti = notifier.enrichScheduleUserMessage(
      multiSession.id,
      makeSchedMsg('sched-multi', '汇总巡检结果'),
      multiSession,
    )
    const textMulti = (enrichedMulti.content[0] as { text: string }).text
    expect(textMulti.match(/<system_reminder>/g)).toHaveLength(1)
    expect(textMulti).toContain('巡检报告结论先行，禁止编造指标。')
    expect(textMulti).not.toContain('值班群告警必须附带排查建议。')
    expect(textMulti).not.toContain('协作群仅汇报阻塞项。')
    expect(textMulti).toContain('巡检报告禁止贴内部字段名')
    expect(textMulti).toContain('健康检查命令为 lark-bridge doctor')
    expect(textMulti).not.toContain('值班群专属升级联系人')
    expect(textMulti).not.toContain('协作群专属周报口径')
    expect(text1).toContain('is_workday=')
    expect(text1).toContain('workmate workday')
  })

  it('silently skips Feishu delivery on non-workdays (statutory holiday & weekend) and delivers normally on makeup workdays when skipNonWorkdays is enabled', async () => {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    store.upsertBot({
      id: 'sched-wd-bot',
      name: 'WorkdaySchedBot',
      enabled: true,
      larkAppId: 'cli_sched_wd',
      larkAppSecret: 'sec_sched_wd',
      defaultWorkingDir: dir,
    })
    store.upsertGroup({
      botId: 'sched-wd-bot',
      chatId: 'oc_sched_wd',
      chatName: '工作日晨报群',
      enabled: true,
    })
    store.upsertScheduleBinding({
      scheduleId: 'sched-wd-1',
      enabled: true,
      targets: [{ botId: 'sched-wd-bot', chatId: 'oc_sched_wd' }],
      deliveryMode: 'chat',
      notifyOn: 'non_empty',
      skipNonWorkdays: true,
    })

    const sendScheduleMessage = vi.fn().mockResolvedValue(undefined)
    const archiveSession = vi.fn().mockResolvedValue(true)
    const listeners: Array<(session: Session, event: unknown) => void> = []
    const entry: ScheduleEntryLike = {
      id: 'sched-wd-1',
      kind: 'daily',
      title: '每日工作日晨报',
      prompt: '生成今日研发晨报',
      status: 'active',
      scheduledAt: '2026-10-01T01:30:00.000Z',
      time: '09:30:00',
      target: { kind: 'new', create: { cwd: dir } },
      involvedSessionIds: [],
      lastDelivery: {
        scheduledAt: '2026-10-01T01:30:00.000Z',
        deliveredAt: '2026-10-01T01:30:01.000Z',
        messageId: 'msg-sched-wd',
        targetSessionId: 'sess-sched-wd',
      },
    }
    const hostService: HostScheduleService = {
      catalog: async () => [entry],
      view: async () => entry,
      run: async () => entry,
    }
    const fakeCtx = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      sessions: { get: () => undefined },
      on: (ev: string, cb: (session: Session, event: unknown) => void) => {
        if (ev === 'session/event') listeners.push(cb)
        return () => {}
      },
      get: (name: string) => (name === 'schedule' ? hostService : undefined),
    } as unknown as Context

    const notifier = new ScheduleNotifier({
      ctx: fakeCtx,
      store,
      workspaces: {
        attachSession: vi.fn().mockResolvedValue(undefined),
        archiveSession,
      } as unknown as WorkspaceGrouping,
      sendScheduleMessage,
    })
    notifier.start()

    const emitScheduleTurn = async (sessionId: string, msgId: string) => {
      ;(entry as { lastDelivery: unknown }).lastDelivery = {
        scheduledAt: new Date().toISOString(),
        deliveredAt: new Date().toISOString(),
        messageId: msgId,
        targetSessionId: sessionId,
      }
      const fakeSession = {
        id: sessionId,
        header: { cwd: dir },
        snapshotEvents: () => [],
      } as unknown as Session
      for (const cb of listeners) {
        cb(fakeSession, { type: 'turn/start', data: { turn: 1 } })
        cb(fakeSession, {
          type: 'user/message',
          data: { id: msgId, source: { kind: 'schedule' } },
        })
        cb(fakeSession, {
          type: 'assistant/message',
          data: {
            turn: 1,
            message: { content: [{ type: 'text', text: '今日晨报：系统稳定运行。' }] },
          },
        })
        cb(fakeSession, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
      }
      await new Promise((r) => setTimeout(r, 30))
    }

    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      // 1. Statutory holiday (2026-10-01 National Day): silently skipped, no Feishu message sent
      vi.setSystemTime(new Date(2026, 9, 1, 9, 30, 0))
      await emitScheduleTurn('sess-wd-holiday', 'msg-wd-holiday')
      expect(sendScheduleMessage).not.toHaveBeenCalled()
      expect(archiveSession).toHaveBeenCalledWith('sess-wd-holiday')
      expect(store.listEvents(5)[0]?.summary).toContain('法定节假日（国庆节）')

      // 2. Official makeup workday Saturday (2026-10-10): delivered normally!
      vi.setSystemTime(new Date(2026, 9, 10, 9, 30, 0))
      await emitScheduleTurn('sess-wd-makeup', 'msg-wd-makeup')
      expect(sendScheduleMessage).toHaveBeenCalledTimes(1)
      expect(sendScheduleMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          scheduleTitle: '每日工作日晨报',
          markdown: '今日晨报：系统稳定运行。',
        }),
      )
    } finally {
      vi.useRealTimers()
      notifier.stop()
      store.close()
    }
  })

  it('supports unified owner schedule CRUD, history pagination, clear-ended, and RRULE summaries', async () => {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    store.upsertBot({
      id: 'dsh-bot',
      name: 'WorkMate Bot',
      larkAppId: 'cli_test_auto',
      larkAppSecret: 'sec_test',
      defaultWorkingDir: dir,
    })

    const entries = new Map<string, ScheduleEntryLike>()
    const scheduleService: HostScheduleService = {
      async catalog() {
        return [...entries.values()]
      },
      async create(request: ScheduleCreateInputLike) {
        const id = `sched-${entries.size + 1}`
        const created: ScheduleEntryLike = {
          id,
          kind: request.timing.kind,
          title: request.title,
          prompt: request.prompt,
          status: 'active',
          scheduledAt: '2026-12-15T01:00:00.000Z',
          updatedAt: '2026-11-29T10:00:00.000Z',
          ...(request.timing.kind === 'rrule' ? { rrule: request.timing.rrule } : {}),
          ...(request.timing.kind === 'daily'
            ? { time: request.timing.daily.time, timeZone: request.timing.daily.time_zone }
            : {}),
          target:
            request.target?.kind === 'new_once'
              ? { kind: 'new_once', sessionId: 'sess-reserved', create: request.target.create }
              : { kind: 'new', create: request.target?.kind === 'new' ? request.target.create : undefined },
          involvedSessionIds: [],
        }
        entries.set(id, created)
        return created
      },
      async edit(request: ScheduleEditRequestLike) {
        const current = entries.get(request.id)
        if (!current) return { id: request.id, code: 'schedule_not_found' }
        if (request.action === 'delete') {
          entries.delete(request.id)
          return { id: request.id, deleted: true }
        }
        const next: ScheduleEntryLike = {
          ...current,
          ...(request.patch.title !== undefined ? { title: request.patch.title } : {}),
          ...(request.patch.prompt !== undefined ? { prompt: request.patch.prompt } : {}),
          ...(request.patch.active !== undefined ? { status: request.patch.active ? 'active' : 'paused' } : {}),
          updatedAt: '2026-11-29T11:00:00.000Z',
        }
        entries.set(request.id, next)
        return next
      },
      async view({ id }) {
        return entries.get(id) ?? { code: 'schedule_not_found' }
      },
      async history({ id, limit, before }) {
        if (!entries.has(id)) return { code: 'schedule_not_found' }
        const all = [
          {
            scheduledAt: '2026-11-29T01:00:00.000Z',
            deliveredAt: '2026-11-29T01:00:02.000Z',
            messageId: 'msg-2',
            targetSessionId: 'sess-run-2',
            prompt: '第二轮执行',
          },
          {
            scheduledAt: '2026-11-28T01:00:00.000Z',
            deliveredAt: '2026-11-28T01:00:03.000Z',
            messageId: 'msg-1',
            targetSessionId: 'sess-run-1',
            prompt: '第一轮执行',
          },
        ]
        const startIdx = before ? all.findIndex((r) => r.messageId === before) + 1 : 0
        const slice = all.slice(startIdx, startIdx + limit)
        return {
          id,
          records: slice,
          earlierRecordsUnavailable: false,
          earlierRecordsPruned: false,
          retention: { days: 30, records: 100 },
          ...(startIdx + limit < all.length ? { nextBefore: slice[slice.length - 1]?.messageId } : {}),
        }
      },
      async deleteInactive() {
        let deleted = 0
        for (const [id, item] of entries.entries()) {
          if (item.status === 'ended') {
            entries.delete(id)
            deleted += 1
          }
        }
        return { deleted }
      },
      async run({ id }) {
        return entries.get(id) ?? { code: 'schedule_not_found' }
      },
    }

    const fakeCtx = {
      on: () => () => {},
      get: (name: string) => (name === 'schedule' ? scheduleService : undefined),
      sessions: { get: () => undefined },
    } as unknown as Context

    const manager = {
      store,
      schedules: new ScheduleNotifier({
        ctx: fakeCtx,
        store,
        workspaces: { attachSession: async () => {} } as unknown as WorkspaceGrouping,
        sendScheduleMessage: async () => {},
      }),
    } as unknown as LarkBridgeManager

    const admitter: ConnectionAdmitter = { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }
    const handler = createLarkHttpHandler(fakeCtx, admitter, manager)

    // 1. Create monthly RRULE schedule + bind Lark notification in one request
    const createRes = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/workmate/schedules',
      body: {
        title: '月度费用汇总',
        prompt: '汇总本月资源消耗',
        timing: {
          kind: 'rrule',
          rrule: 'DTSTART;TZID=Asia/Shanghai:20261215T093000\nRRULE:FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=15,-1;BYSETPOS=1',
        },
        targetKind: 'new_once',
        cwd: dir,
        binding: {
          enabled: true,
          targets: [{ botId: 'dsh-bot', chatId: 'oc_team' }],
          deliveryMode: 'chat',
          notifyOn: 'always',
          skipNonWorkdays: true,
        },
      },
    })
    expect(createRes.status).toBe(201)
    expect((createRes.json.entry as { id: string }).id).toBe('sched-1')

    // 2. List views exposes rich metadata & readable Chinese RRULE summary
    const listRes = await invokeHandler(handler, { method: 'GET', url: '/api/workmate/schedules' })
    expect(listRes.status).toBe(200)
    const views = listRes.json.schedules as Array<Record<string, unknown>>
    expect(views).toHaveLength(1)
    expect(views[0]?.ruleSummary).toBe('每月 15 日 09:30')
    expect(views[0]?.rrule).toContain('FREQ=MONTHLY')
    expect((views[0]?.target as { kind: string }).kind).toBe('new_once')
    expect((views[0]?.binding as { enabled: boolean; skipNonWorkdays: boolean }).skipNonWorkdays).toBe(true)

    // 3. Pause + rename via PATCH /schedules/:id/rule
    const patchRes = await invokeHandler(handler, {
      method: 'PATCH',
      url: '/api/workmate/schedules/sched-1/rule',
      body: { title: '月度账单汇总', active: false },
    })
    expect(patchRes.status).toBe(200)
    expect((patchRes.json.entry as { title: string; status: string }).title).toBe('月度账单汇总')
    expect((patchRes.json.entry as { status: string }).status).toBe('paused')

    // 4. Paginated history endpoint
    const hist1 = await invokeHandler(handler, { method: 'GET', url: '/api/workmate/schedules/sched-1/history?limit=1' })
    expect(hist1.status).toBe(200)
    expect((hist1.json.records as unknown[]).length).toBe(1)
    expect(hist1.json.nextBefore).toBe('msg-2')
    const hist2 = await invokeHandler(handler, {
      method: 'GET',
      url: '/api/workmate/schedules/sched-1/history?limit=1&before=msg-2',
    })
    expect(hist2.status).toBe(200)
    expect((hist2.json.records as Array<{ messageId: string }>)[0]?.messageId).toBe('msg-1')

    // 5. Clear ended tasks
    entries.set('sched-ended', {
      id: 'sched-ended',
      kind: 'at',
      title: '一次性已结束',
      prompt: 'test',
      status: 'ended',
      scheduledAt: '2026-11-01T00:00:00.000Z',
      target: { kind: 'new' },
      involvedSessionIds: [],
    })
    const clearRes = await invokeHandler(handler, { method: 'POST', url: '/api/workmate/schedules/clear-ended' })
    expect(clearRes.status).toBe(200)
    expect(clearRes.json.deleted).toBe(1)
    expect(entries.has('sched-ended')).toBe(false)

    // 6. Delete schedule task also cleans up binding
    const delRes = await invokeHandler(handler, { method: 'DELETE', url: '/api/workmate/schedules/sched-1/task' })
    expect(delRes.status).toBe(200)
    expect(delRes.json.deleted).toBe(true)
    expect(store.getScheduleBinding('sched-1')).toBeUndefined()

    // 7. formatScheduleRuleSummary covers weekly weekdays RRULE
    expect(
      formatScheduleRuleSummary({
        id: 'r1',
        kind: 'rrule',
        title: 't',
        prompt: 'p',
        status: 'active',
        scheduledAt: '2026-12-01T01:30:00.000Z',
        rrule: 'DTSTART;TZID=Asia/Shanghai:20261201T093000\nRRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,TU,WE,TH,FR',
        target: { kind: 'new' },
        involvedSessionIds: [],
      }),
    ).toBe('每周一至周五 09:30')

    store.close()
  })

  it('switches schedule context cache atomically without mid-refresh empty window or stale deleted origins', async () => {
    const dataDir = makeTempDir()
    const store = new LarkBridgeStore(dataDir)
    store.upsertBot({
      id: 'bot-a',
      name: 'BotA',
      larkAppId: 'cli_a',
      larkAppSecret: 'sec_a',
      defaultWorkingDir: dataDir,
    })
    store.upsertBinding({
      routeKey: 'cli_a:oc_origin:main',
      botId: 'bot-a',
      larkAppId: 'cli_a',
      chatId: 'oc_origin',
      chatName: 'OriginChat',
      chatType: 'group',
      workspaceName: 'OriginChat',
      sessionId: 'session-origin-old',
      agentPreset: 'agy',
      trigger: 'mention',
      createdAtMs: Date.now(),
      lastActivityMs: Date.now(),
    })

    const currentEntries = new Map<string, ScheduleEntryLike>([
      [
        'sched-old',
        {
          id: 'sched-old',
          kind: 'daily',
          title: '旧巡检任务',
          prompt: 'old',
          status: 'active',
          scheduledAt: '2026-12-01T01:00:00.000Z',
          target: { kind: 'session', sessionId: 'session-origin-old' },
          involvedSessionIds: ['session-origin-old'],
        },
      ],
      [
        'sched-keep',
        {
          id: 'sched-keep',
          kind: 'daily',
          title: '保留巡检任务',
          prompt: 'keep',
          status: 'active',
          scheduledAt: '2026-12-01T02:00:00.000Z',
          target: { kind: 'new' },
          involvedSessionIds: ['session-slow-lookup'],
        },
      ],
    ])
    store.upsertScheduleBinding({
      scheduleId: 'sched-keep',
      enabled: true,
      targets: [{ botId: 'bot-a', chatId: 'oc_team' }],
      deliveryMode: 'chat',
      notifyOn: 'non_empty',
    })

    let pauseLookup = false
    let releaseLookup!: () => void
    const lookupGate = new Promise<void>((r) => {
      releaseLookup = r
    })

    const scheduleService: HostScheduleService = {
      catalog: async () => [...currentEntries.values()],
      view: async ({ id }) => currentEntries.get(id) ?? { code: 'schedule_not_found' },
      run: async ({ id }) => currentEntries.get(id) ?? { code: 'schedule_not_found' },
    }
    const persistence = {
      open: async (sid: string) => ({
        header: {},
        read: async () => {
          if (sid === 'session-slow-lookup' && pauseLookup) {
            await lookupGate
          }
          if (sid === 'session-origin-old') {
            return {
              events: [
                {
                  type: 'plugin/record',
                  recordType: 'workmate/origin',
                  data: {
                    botId: 'bot-a',
                    chatId: 'oc_origin',
                    chatName: 'OriginChat',
                    chatType: 'group',
                    trigger: 'mention',
                  },
                },
              ],
            }
          }
          return { events: [] }
        },
        close: async () => {},
      }),
    }

    const fakeCtx = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      sessions: { get: () => undefined },
      on: () => () => {},
      get: (name: string) => {
        if (name === 'schedule') return scheduleService
        if (name === 'sessionPersistence') return persistence
        return undefined
      },
    } as unknown as Context

    const notifier = new ScheduleNotifier({
      ctx: fakeCtx,
      store,
      workspaces: {
        attachSession: vi.fn().mockResolvedValue(undefined),
        archiveSession: vi.fn().mockResolvedValue(true),
      } as unknown as WorkspaceGrouping,
      sendScheduleMessage: vi.fn(async () => ({ messageId: 'om_1' })),
    })

    // Seed initial cache
    await notifier.refreshScheduleContextCache()
    expect((await notifier.listViews()).schedules.find((s) => s.id === 'sched-old')?.inferredOrigin?.chatId).toBe(
      'oc_origin',
    )

    // Remove sched-old from catalog and start a refresh that pauses mid-iteration
    currentEntries.delete('sched-old')
    pauseLookup = true
    const pendingRefresh = notifier.refreshScheduleContextCache()
    await new Promise((r) => setTimeout(r, 10))

    // While refresh is paused mid-flight, catalogById for sched-keep must NOT have been wiped
    const reminderMidFlight = (
      notifier as unknown as { buildScheduleReminderSync: (sid: string, id: string) => string | undefined }
    ).buildScheduleReminderSync('sess-run-1', 'sched-keep')
    expect(reminderMidFlight).toContain('保留巡检任务')

    releaseLookup()
    await pendingRefresh

    // Stale inferredOrigin for deleted sched-old must be purged after refresh settles
    const internalOrigins = (notifier as unknown as { inferredOriginById: Map<string, unknown> }).inferredOriginById
    expect(internalOrigins.has('sched-old')).toBe(false)

    store.close()
  })

  it('enforces CLI session scope on schedule and reminder mutations (blocks cross-chat, cross-bot, unbound, and unresolved session writes)', async () => {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    const cliAuth = ensureCliAuthEndpoint(dir, 'http://127.0.0.1:3980')
    store.upsertBot({
      id: 'bot-a',
      name: 'BotA',
      larkAppId: 'cli_a',
      larkAppSecret: 'sec_a',
      defaultWorkingDir: dir,
    })
    store.upsertBot({
      id: 'bot-b',
      name: 'BotB',
      larkAppId: 'cli_b',
      larkAppSecret: 'sec_b',
      defaultWorkingDir: dir,
    })
    store.upsertBinding({
      routeKey: 'cli_a:oc_chat_a:main',
      botId: 'bot-a',
      larkAppId: 'cli_a',
      chatId: 'oc_chat_a',
      chatName: 'ChatA',
      chatType: 'group',
      workspaceName: 'ChatA',
      sessionId: 'sess-chat-a',
      agentPreset: 'agy',
      trigger: 'mention',
      createdAtMs: Date.now(),
      lastActivityMs: Date.now(),
    })

    const entries = new Map<string, ScheduleEntryLike>([
      [
        'sched-a',
        {
          id: 'sched-a',
          kind: 'daily',
          title: 'ChatA Task',
          prompt: 'run a',
          status: 'active',
          scheduledAt: '2026-12-01T01:00:00.000Z',
          target: { kind: 'new' },
          involvedSessionIds: [],
        },
      ],
      [
        'sched-b',
        {
          id: 'sched-b',
          kind: 'daily',
          title: 'ChatB Task',
          prompt: 'run b',
          status: 'active',
          scheduledAt: '2026-12-01T02:00:00.000Z',
          target: { kind: 'new' },
          involvedSessionIds: [],
        },
      ],
      [
        'sched-owner',
        {
          id: 'sched-owner',
          kind: 'daily',
          title: 'Owner Unbound Task',
          prompt: 'run owner',
          status: 'active',
          scheduledAt: '2026-12-01T03:00:00.000Z',
          target: { kind: 'new' },
          involvedSessionIds: [],
        },
      ],
    ])
    store.upsertScheduleBinding({
      scheduleId: 'sched-a',
      enabled: true,
      targets: [{ botId: 'bot-a', chatId: 'oc_chat_a' }],
      deliveryMode: 'chat',
      notifyOn: 'non_empty',
    })
    store.upsertScheduleBinding({
      scheduleId: 'sched-b',
      enabled: true,
      targets: [{ botId: 'bot-b', chatId: 'oc_chat_b' }],
      deliveryMode: 'chat',
      notifyOn: 'non_empty',
    })

    const scheduleService: HostScheduleService = {
      catalog: async () => [...entries.values()],
      view: async ({ id }) => entries.get(id) ?? { code: 'schedule_not_found' },
      run: async ({ id }) => entries.get(id) ?? { code: 'schedule_not_found' },
      edit: async (req) => {
        const cur = entries.get(req.id)
        if (!cur) return { id: req.id, code: 'schedule_not_found' }
        if (req.action === 'delete') {
          entries.delete(req.id)
          return { id: req.id, deleted: true }
        }
        const next = { ...cur, ...(req.patch.title ? { title: req.patch.title } : {}) }
        entries.set(req.id, next)
        return next
      },
      create: async (req) => {
        const item: ScheduleEntryLike = {
          id: 'sched-created',
          kind: req.timing.kind,
          title: req.title,
          prompt: req.prompt,
          status: 'active',
          scheduledAt: '2026-12-01T04:00:00.000Z',
          target: { kind: 'new' },
          involvedSessionIds: [],
        }
        entries.set(item.id, item)
        return item
      },
    }

    const fakeCtx = {
      on: () => () => {},
      get: (name: string) => (name === 'schedule' ? scheduleService : undefined),
      sessions: { get: () => undefined },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as Context

    const schedules = new ScheduleNotifier({
      ctx: fakeCtx,
      store,
      workspaces: { attachSession: async () => {} } as unknown as WorkspaceGrouping,
      sendScheduleMessage: async () => {},
    })
    const reminders = new ProactiveReminderService({
      ctx: fakeCtx,
      store,
      workspaces: { attachSession: async () => {} } as unknown as WorkspaceGrouping,
      deliverReminderOutput: async () => ({ messageIds: ['om_r1'] }),
      sendConfirmationCard: async () => 'om_conf',
      updateCardMessage: async () => {},
    } as never)
    const facade = new AgentToolFacade({
      ctx: fakeCtx,
      store,
      connections: {
        listBotStatuses: () => [
          { botId: 'bot-a', larkAppId: 'cli_a', name: 'BotA', enabled: true, connected: true, activeBindings: 1 },
          { botId: 'bot-b', larkAppId: 'cli_b', name: 'BotB', enabled: true, connected: true, activeBindings: 0 },
        ],
        transportFor: () => ({}) as never,
      } as never,
      sessions: {} as never,
      inbound: { getExecutingTurnContext: () => undefined } as never,
      getSchedules: () => schedules,
      getReminders: () => reminders,
      sessionWebUrl: (sid) => `http://127.0.0.1:3980/#session=${sid}`,
    })

    const remB = await reminders.create({
      botId: 'bot-b',
      chatId: 'oc_chat_b',
      title: 'BotB Reminder',
      prompt: 'ping b',
      afterSeconds: 3600,
      mentions: [{ openId: 'ou_owner', name: 'Owner' }],
    })

    const manager = {
      store,
      cliAuth,
      schedules,
      reminders,
      resolveCliSessionIdentity: facade.resolveCliSessionIdentity.bind(facade),
      resolveAgentContext: facade.resolveAgentContext.bind(facade),
      assertCliScheduleScope: facade.assertCliScheduleScope.bind(facade),
      assertCliReminderScope: facade.assertCliReminderScope.bind(facade),
      agentCreateSchedule: facade.agentCreateSchedule.bind(facade),
      agentUpdateSchedule: facade.agentUpdateSchedule.bind(facade),
      agentDeleteSchedule: facade.agentDeleteSchedule.bind(facade),
    } as unknown as LarkBridgeManager

    const admitter: ConnectionAdmitter = { admit: () => ({ rejection: 401 }) }
    const handler = createLarkHttpHandler(fakeCtx, admitter, manager)
    const cliHeadersA = {
      authorization: `Bearer ${cliAuth.token}`,
      [CLI_SESSION_ID_HEADER]: 'sess-chat-a',
    }

    // 1. Same-scope schedule PATCH succeeds (200)
    const okPatch = await invokeHandler(handler, {
      method: 'PATCH',
      url: '/api/workmate/agent/schedules/sched-a',
      headers: cliHeadersA,
      body: { title: 'Updated ChatA Task' },
    })
    expect(okPatch.status).toBe(200)

    // 2. Cross-scope schedule PATCH/DELETE/RUN/BIND are blocked with 403
    const crossPatch = await invokeHandler(handler, {
      method: 'PATCH',
      url: '/api/workmate/agent/schedules/sched-b',
      headers: cliHeadersA,
      body: { title: 'Hijack B' },
    })
    expect(crossPatch.status).toBe(403)
    expect(crossPatch.json.code).toBe('cross_scope_schedule_forbidden')

    const ownerRun = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/workmate/schedules/sched-owner/run',
      headers: cliHeadersA,
    })
    expect(ownerRun.status).toBe(403)

    const crossBind = await invokeHandler(handler, {
      method: 'PUT',
      url: '/api/workmate/schedules/sched-a',
      headers: cliHeadersA,
      body: { enabled: true, targets: [{ botId: 'bot-b', chatId: 'oc_chat_b' }] },
    })
    expect(crossBind.status).toBe(403)

    const crossCreate = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/workmate/agent/schedules',
      headers: cliHeadersA,
      body: {
        title: 'Cross Create',
        prompt: 'p',
        timing: { kind: 'daily', daily: { time: '09:00:00', time_zone: 'Asia/Shanghai' } },
        botId: 'bot-b',
        chatId: 'oc_chat_b',
      },
    })
    expect(crossCreate.status).toBe(403)

    // 3. Cross-scope reminder PUT/CANCEL/DELETE are blocked with 403
    const crossRemUpdate = await invokeHandler(handler, {
      method: 'PUT',
      url: `/api/workmate/reminders/${remB.id}`,
      headers: cliHeadersA,
      body: { title: 'Hijack Rem' },
    })
    expect(crossRemUpdate.status).toBe(403)
    expect(crossRemUpdate.json.code).toBe('cross_scope_reminder_forbidden')

    const crossRemCancel = await invokeHandler(handler, {
      method: 'POST',
      url: `/api/workmate/reminders/${remB.id}/cancel`,
      headers: cliHeadersA,
    })
    expect(crossRemCancel.status).toBe(403)

    const crossRemDelete = await invokeHandler(handler, {
      method: 'DELETE',
      url: `/api/workmate/reminders/${remB.id}`,
      headers: cliHeadersA,
    })
    expect(crossRemDelete.status).toBe(403)

    // 4. Unresolved CLI session header fails closed with 400
    const unresolvedPatch = await invokeHandler(handler, {
      method: 'PATCH',
      url: '/api/workmate/agent/schedules/sched-a',
      headers: {
        authorization: `Bearer ${cliAuth.token}`,
        [CLI_SESSION_ID_HEADER]: 'ext:nonexistent-conv',
      },
      body: { title: 'Fail Closed' },
    })
    expect(unresolvedPatch.status).toBe(400)
    expect(unresolvedPatch.json.code).toBe('unresolved_session_context')

    reminders.stop()
    store.close()
  })

  it('bounds activeSessionContexts beyond capacity and clears cached state on stop()', () => {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    store.upsertBot({
      id: 'sched-bound-bot',
      name: 'SchedBoundBot',
      larkAppId: 'app_bound',
      larkAppSecret: 'sec_bound',
      defaultWorkingDir: '~',
    })
    store.upsertScheduleBinding({
      scheduleId: 'sched-bound-1',
      enabled: true,
      targets: [{ botId: 'sched-bound-bot', chatId: 'chat_bound_1' }],
      deliveryMode: 'chat',
      notifyOn: 'non_empty',
    })

    const fakeCtx = {
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
      sessions: { get: () => undefined },
      on: () => () => {},
      get: () => undefined,
    } as unknown as Context

    const notifier = new ScheduleNotifier({
      ctx: fakeCtx,
      store,
      workspaces: {
        resolveBotWorkspaceName: () => 'SchedBoundBot',
        resolveGroupWorkspaceName: () => 'SchedBoundBot / BoundGroup',
        attachSession: vi.fn(async () => {}),
      } as unknown as WorkspaceGrouping,
      sendScheduleMessage: vi.fn(async () => undefined),
    })

    for (let i = 0; i < 505; i += 1) {
      const fakeAgent = {
        session: { id: `session-bound-${i}`, header: {}, snapshotEvents: () => [] },
        followup: vi.fn(),
      }
      notifier.instrumentAgent(fakeAgent as never)
      fakeAgent.followup({
        source: { kind: 'schedule' },
        content: [
          {
            type: 'text',
            text: '[SCHEDULE REMINDER]\nschedule_id_json: "sched-bound-1"\nreminder_prompt_json: "ping"',
          },
        ],
      })
    }

    expect(notifier.getActiveSessionContext('session-bound-0')).toBeUndefined()
    expect(notifier.getActiveSessionContext('session-bound-4')).toBeUndefined()
    expect(notifier.getActiveSessionContext('session-bound-5')?.scheduleId).toBe('sched-bound-1')
    expect(notifier.getActiveSessionContext('session-bound-504')?.scheduleId).toBe('sched-bound-1')

    notifier.stop()
    expect(notifier.getActiveSessionContext('session-bound-504')).toBeUndefined()
    store.close()
  })

  it('aborts in-flight schedule cache refresh and turn finalization cleanly after stop and store.close()', async () => {
    const dataDir = makeTempDir('sched-stop-')
    const store = new LarkBridgeStore(dataDir)
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    let resolveCatalog!: (entries: unknown[]) => void
    const catalogPromise = new Promise<unknown[]>((r) => {
      resolveCatalog = r
    })
    const listeners = new Map<string, (...args: unknown[]) => void>()
    const fakeCtx = {
      logger,
      on: (event: string, fn: (...args: unknown[]) => void) => {
        listeners.set(event, fn)
        return () => listeners.delete(event)
      },
      get: (name: string) =>
        name === 'schedule'
          ? {
              catalog: () => catalogPromise,
              view: async () => ({ code: 'schedule_not_found' }),
            }
          : undefined,
      sessions: { get: () => undefined },
    } as unknown as Context

    const notifier = new ScheduleNotifier({
      ctx: fakeCtx,
      store,
      workspaces: { attachSession: vi.fn(async () => {}) } as unknown as WorkspaceGrouping,
      sendScheduleMessage: vi.fn(async () => undefined),
    })

    const rejections: unknown[] = []
    const onUnhandled = (err: unknown) => rejections.push(err)
    process.on('unhandledRejection', onUnhandled)
    try {
      notifier.start()
      const refreshPromise = notifier.refreshScheduleContextCache()
      notifier.stop()
      store.close()

      resolveCatalog([
        {
          id: 'sched-race-1',
          title: 'Race Schedule',
          kind: 'cron',
          target: { kind: 'session', sessionId: 'sess-sched-1' },
          involvedSessionIds: ['sess-sched-1'],
        },
      ])
      await expect(refreshPromise).resolves.toBeUndefined()
      await new Promise((r) => setTimeout(r, 20))
      expect(rejections).toEqual([])
      expect(logger.warn).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', onUnhandled)
      if (store.isOpen) store.close()
    }
  })

  it('records an explicit failure summary with error reason in audit events when a scheduled turn ends in error', async () => {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    store.upsertBot({
      id: 'dsh-bot',
      name: 'DSH-Bot',
      larkAppId: 'cli_err_1',
      larkAppSecret: 'sec',
      defaultWorkingDir: '~',
    })
    store.upsertScheduleBinding({
      scheduleId: 'sched-err-1',
      enabled: true,
      deliveryMode: 'chat',
      notifyOn: 'non_empty',
      targets: [{ botId: 'dsh-bot', chatId: 'oc_ops' }],
      updatedAtMs: Date.now(),
    })

    const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const emit = (event: string, ...args: unknown[]) => {
      for (const fn of listeners.get(event) ?? []) fn(...args)
    }

    const catalogEntries: ScheduleEntryLike[] = [
      {
        id: 'sched-err-1',
        title: '每日巡检任务',
        kind: 'cron',
        target: { kind: 'new', create: { cwd: '/repo', agentPreset: 'agy' } },
        involvedSessionIds: ['session-sched-err-1'],
        lastDelivery: { messageId: 'msg-sched-err-1' },
      },
    ]

    const sendScheduleMessage = vi.fn(async () => undefined)
    const notifier = new ScheduleNotifier({
      ctx: {
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        on: (event: string, fn: (...args: unknown[]) => void) => {
          const list = listeners.get(event) ?? []
          list.push(fn)
          listeners.set(event, list)
          return () => {}
        },
        get: (name: string) =>
          name === 'schedule'
            ? {
                catalog: async () => catalogEntries,
                view: async () => ({ code: 'schedule_not_found' }),
              }
            : undefined,
        sessions: { get: () => undefined },
      } as unknown as Context,
      store,
      workspaces: {
        attachSession: vi.fn(async () => {}),
      } as unknown as WorkspaceGrouping,
      sendScheduleMessage,
    })

    notifier.start()
    const session = {
      id: 'session-sched-err-1',
      header: { cwd: '/repo', agentPreset: 'agy' },
      snapshotEvents: () => [],
    } as unknown as Session

    emit('session/event', session, {
      type: 'turn/start',
      seq: 0,
      time: Date.now(),
      data: { turn: 1 },
    } as unknown as SessionEvent)

    emit('session/event', session, {
      type: 'user/message',
      seq: 1,
      time: Date.now(),
      data: {
        id: 'msg-sched-err-1',
        source: { kind: 'schedule' },
        content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nschedule_id_json: "sched-err-1"' }],
      },
    } as unknown as SessionEvent)

    emit('session/event', session, {
      type: 'turn/end',
      seq: 2,
      time: Date.now(),
      data: {
        turn: 1,
        reason: {
          kind: 'error',
          error: { message: 'acp(agy) RPC "authenticate" timed out after 120000ms\ncheck sign-in' },
        },
      },
    } as unknown as SessionEvent)

    await vi.waitFor(() => {
      expect(sendScheduleMessage).toHaveBeenCalledTimes(1)
    })

    const errorEvents = store.listEvents(10).filter((e) => e.kind === 'error')
    expect(errorEvents).toHaveLength(1)
    expect(errorEvents[0]?.summary).toContain('自动化任务「每日巡检任务」执行异常（已推送异常通知）')
    expect(errorEvents[0]?.summary).toContain(
      'acp(agy) RPC "authenticate" timed out after 120000ms check sign-in',
    )

    notifier.stop()
    store.close()
  })

  it('records error metrics when final schedule delivery throws in sendScheduleMessage', async () => {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    store.upsertBot({
      id: 'dsh-bot',
      name: 'DSH-Bot',
      larkAppId: 'cli_err_send',
      larkAppSecret: 'sec_test',
      defaultWorkingDir: '~',
    })
    store.upsertScheduleBinding({
      scheduleId: 'sched-send-fail-1',
      enabled: true,
      deliveryMode: 'chat',
      notifyOn: 'non_empty',
      targets: [
        { botId: 'dsh-bot', chatId: 'oc_ops_ok' },
        { botId: 'dsh-bot', chatId: 'oc_ops_fail' },
      ],
      updatedAtMs: Date.now(),
    })

    const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const emit = (event: string, ...args: unknown[]) => {
      for (const fn of listeners.get(event) ?? []) fn(...args)
    }

    const catalogEntries: ScheduleEntryLike[] = [
      {
        id: 'sched-send-fail-1',
        title: '推送失败指标巡检',
        kind: 'cron',
        target: { kind: 'new', create: { cwd: '/repo', agentPreset: 'agy' } },
        involvedSessionIds: ['session-sched-send-fail-1'],
        lastDelivery: { messageId: 'msg-sched-send-fail-1' },
      },
    ]

    const recordMetricSpy = vi.spyOn(store, 'recordMetric')
    const sendScheduleMessage = vi.fn(async (input: { chatId: string }) => {
      if (input.chatId === 'oc_ops_fail') {
        throw new Error('feishu send failed: 503')
      }
      return { messageId: 'om_sched_ok' }
    })

    const notifier = new ScheduleNotifier({
      ctx: {
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        on: (event: string, fn: (...args: unknown[]) => void) => {
          const list = listeners.get(event) ?? []
          list.push(fn)
          listeners.set(event, list)
          return () => {}
        },
        get: (name: string) =>
          name === 'schedule'
            ? {
                catalog: async () => catalogEntries,
                view: async () => ({ code: 'schedule_not_found' }),
              }
            : undefined,
        sessions: { get: () => undefined },
      } as unknown as Context,
      store,
      workspaces: {
        attachSession: vi.fn(async () => {}),
      } as unknown as WorkspaceGrouping,
      sendScheduleMessage,
    })

    notifier.start()
    const session = {
      id: 'session-sched-send-fail-1',
      header: { cwd: '/repo', agentPreset: 'agy' },
      snapshotEvents: () => [],
    } as unknown as Session

    emit('session/event', session, {
      type: 'turn/start',
      seq: 0,
      time: Date.now(),
      data: { turn: 1 },
    } as unknown as SessionEvent)
    emit('session/event', session, {
      type: 'user/message',
      seq: 1,
      time: Date.now(),
      data: {
        id: 'msg-sched-send-fail-1',
        source: { kind: 'schedule' },
        content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nschedule_id_json: "sched-send-fail-1"' }],
      },
    } as unknown as SessionEvent)
    emit('session/event', session, {
      type: 'assistant/message',
      seq: 2,
      time: Date.now(),
      data: {
        turn: 1,
        step: 1,
        message: { content: [{ type: 'text', text: '巡检完成：等待推送' }] },
      },
    } as unknown as SessionEvent)
    emit('session/event', session, {
      type: 'turn/end',
      seq: 3,
      time: Date.now(),
      data: { turn: 1, reason: { kind: 'completed' } },
    } as unknown as SessionEvent)

    await vi.waitFor(() => {
      expect(sendScheduleMessage).toHaveBeenCalledTimes(2)
      expect(recordMetricSpy).toHaveBeenCalledTimes(2)
    })

    expect(recordMetricSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        botId: 'dsh-bot',
        chatId: 'oc_ops_ok',
        sessionId: 'session-sched-send-fail-1',
        trigger: 'schedule',
        agentPreset: 'agy',
        kind: 'replied',
        latencyMs: expect.any(Number),
      }),
    )
    expect(recordMetricSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        botId: 'dsh-bot',
        chatId: 'oc_ops_fail',
        sessionId: 'session-sched-send-fail-1',
        trigger: 'schedule',
        agentPreset: 'agy',
        kind: 'error',
        latencyMs: expect.any(Number),
      }),
    )

    const hourlyErrors = [...store.telemetryRepo.listHourlyBucketsMap().values()].reduce(
      (sum, bucket) => sum + bucket.errors,
      0,
    )
    expect(hourlyErrors).toBe(1)
    expect(store.telemetryRepo.listBotMetricsMap().get('dsh-bot')?.errorTotal).toBe(1)
    expect(store.telemetryRepo.listBotMetricsMap().get('dsh-bot')?.repliedTotal).toBe(1)
    const rollupRow = store.db
      .prepare(
        "SELECT COALESCE(SUM(error_count), 0) AS errors, COALESCE(SUM(replied_count), 0) AS replied FROM telemetry_daily_rollups WHERE bot_id = ? AND trigger = 'schedule'",
      )
      .get('dsh-bot') as { errors: number; replied: number }
    expect(rollupRow).toEqual({ errors: 1, replied: 1 })
    const agg = store.queryObservabilityAggregate({ window: '24h', botId: 'dsh-bot' })
    expect(agg.current.errors).toBe(1)
    expect(agg.current.replied).toBe(1)

    const errorEvents = store.listEvents(10).filter((e) => e.kind === 'error')
    expect(errorEvents).toHaveLength(1)
    expect(errorEvents[0]?.summary).toContain('推送失败：feishu send failed: 503')

    notifier.stop()
    store.close()
  })
})
