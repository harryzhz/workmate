import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import {
  REMINDER_SILENT_SENTINEL,
  TRANSIENT_RETRY_DELAY_MS,
} from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@deepseek-ai/dsh-session')>()
  return {
    ...actual,
    appendPluginRecord: vi.fn(),
  }
})

import { AgentToolFacade } from '../src/agent-tool-facade.js'
import { LarkBridgeManager } from '../src/bridge-manager.js'
import { ensureCliAuthEndpoint } from '../src/cli-support.js'
import { createLarkHttpHandler, type ConnectionAdmitter } from '../src/http-api.js'
import { MemoryService } from '../src/memory-service.js'
import { ProactiveReminderService } from '../src/reminder-service.js'
import { RuntimeCatalog } from '../src/runtime-catalog.js'
import { LarkBridgeStore } from '../src/store.js'
import { TurnAbortedError } from '../src/turn-runner.js'
import type { WorkspaceGrouping } from '../src/workspace-grouping.js'

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const LARK_BRIDGE_CLI = resolve(THIS_DIR, '../../cli/bin/workmate.mjs')

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeTempDir(prefix = 'lark-proactive-test-'): string {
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

describe('ProactiveReminderService one-shot lifecycle, origin auto-routing & confirmation modes', () => {
  it('infers group thread/chat/P2P origins, supports silent/notify/confirm modes with card actions, and archives after one-shot execution', async () => {
    const dataDir = makeTempDir()
    const workDir = makeTempDir()
    const store = new LarkBridgeStore(dataDir)

    store.upsertBot({
      id: 'dsh-agent',
      name: '研发助手',
      enabled: true,
      larkAppId: 'cli_agent',
      larkAppSecret: 'sec_agent',
      defaultWorkingDir: workDir,
      experimental: {
        dreaming: { enabled: false },
        proactive: {
          remindersEnabled: true,
          reminderCreationMode: 'silent',
          autoCodeEnabled: true,
          branchPrefix: 'agent/',
        },
      },
    })
    store.upsertGroup({
      botId: 'dsh-agent',
      chatId: 'oc_release',
      chatName: '发版协同群',
      enabled: true,
    })

    // Seed an active group topic session binding and a P2P binding
    store.upsertBinding({
      routeKey: 'dsh-agent:oc_release:om_topic_root_1',
      botId: 'dsh-agent',
      chatId: 'oc_release',
      chatType: 'group',
      replyToMessageId: 'om_topic_root_1',
      workspaceName: '研发助手',
      sessionId: 'sess-topic-1',
      agentPreset: 'codex',
      workingDir: workDir,
      trigger: 'listener',
      lastActivityMs: Date.now(),
    })
    store.upsertBinding({
      routeKey: 'dsh-agent:p2p:ou_pm_1',
      botId: 'dsh-agent',
      chatId: 'oc_p2p_1',
      chatType: 'p2p',
      userOpenId: 'ou_pm_1',
      userName: 'Taylor',
      workspaceName: '研发助手',
      sessionId: 'sess-p2p-1',
      agentPreset: 'codex',
      workingDir: workDir,
      trigger: 'p2p',
      lastActivityMs: Date.now(),
    })

    const archivedSessions: string[] = []
    const attachedSessions: Array<{ workingDir: string; workspaceName: string; sessionId: string }> = []
    const disposedSessions: string[] = []
    const submittedReminderPrompts: string[] = []
    let nextAgentReply = ''

    const fakeCtx = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      agents: {
        create: vi.fn(async ({ sessionId, setup }: { sessionId: string; setup?: (c: unknown, a: unknown) => void }) => {
          const agent = {
            session: { id: sessionId, header: { cwd: workDir, agentPreset: 'codex' } },
          }
          setup?.({}, agent)
          return {
            agent,
            dispose: vi.fn(async () => {
              disposedSessions.push(sessionId)
            }),
          }
        }),
      },
      get: () => undefined,
    } as unknown as Context

    const sentOriginCards: Array<{ chatType: string; deliveryMode: string; card: Record<string, unknown> }> = []
    const patchedCards: Array<{ messageId: string; card: Record<string, unknown> }> = []
    const deliveredOutputs: Array<{ reminderId: string; markdown: string; deliveryMode: string }> = []

    const reminders = new ProactiveReminderService({
      ctx: fakeCtx,
      store,
      runtimes: new RuntimeCatalog(fakeCtx),
      workspaces: {
        attachSession: vi.fn(async (workingDir: string, workspaceName: string, sessionId: string) => {
          attachedSessions.push({ workingDir, workspaceName, sessionId })
        }),
        archiveSession: vi.fn(async (sid: string) => {
          archivedSessions.push(sid)
          return true
        }),
      } as unknown as WorkspaceGrouping,
      runTurn: vi.fn(async (_agent, content) => {
        submittedReminderPrompts.push(content.map((b) => ('text' in b ? b.text : '')).join('\n'))
        return nextAgentReply
      }),
      sendOriginCard: vi.fn(async (origin, card) => {
        sentOriginCards.push({ chatType: origin.chatType, deliveryMode: origin.deliveryMode, card })
        return { messageId: `om_card_${sentOriginCards.length}` }
      }),
      patchOriginCard: vi.fn(async (_botId, messageId, card) => {
        patchedCards.push({ messageId, card })
      }),
      deliverReminderOutput: vi.fn(async ({ item, markdown }) => {
        deliveredOutputs.push({
          reminderId: item.id,
          markdown,
          deliveryMode: item.origin.deliveryMode,
        })
        return { messageId: 'om_delivered_1' }
      }),
    })

    // 1. Silent mode (default) from group topic session -> infers thread origin without sending creation notice
    const silentItem = await reminders.create({
      sessionId: 'sess-topic-1',
      title: '核查下午 17:00 发版是否已执行',
      prompt: '检查本群发版消息，若已完成输出 <no_reminder_needed/>，未完成则提醒 @Sam',
      afterSeconds: 600,
      mentions: [{ openId: 'ou_dev_1', name: 'Sam' }],
    })
    expect(silentItem.status).toBe('scheduled')
    expect(silentItem.origin).toMatchObject({
      botId: 'dsh-agent',
      chatType: 'group',
      chatId: 'oc_release',
      chatName: '发版协同群',
      replyToMessageId: 'om_topic_root_1',
      deliveryMode: 'thread',
    })
    expect(sentOriginCards).toHaveLength(0)

    // Execute when release was ALREADY completed -> `<no_reminder_needed/>` silently archives the reminder
    // while keeping the session visible (attached, unarchived, not disposed) in the workspace!
    nextAgentReply = REMINDER_SILENT_SENTINEL
    const silentResult = await reminders.runNow(silentItem.id)
    expect(silentResult).toMatchObject({
      status: 'archived',
      resolution: 'silent_ok',
    })
    expect(silentResult.lastSessionId).toBeTruthy()
    expect(submittedReminderPrompts[0]).toContain('- 主负责人（必 @）：Sam(open_id="ou_dev_1")')
    expect(submittedReminderPrompts[0]).not.toContain('- 群成员：')
    expect(submittedReminderPrompts[0]).toContain('workmate members --query <姓名>')
    expect(silentResult.resultSummary).not.toContain('核查')
    expect(deliveredOutputs).toHaveLength(0)
    expect(archivedSessions).toHaveLength(0)
    expect(disposedSessions).toHaveLength(0)
    expect(attachedSessions).toHaveLength(1)
    expect(attachedSessions[0]?.sessionId).toBe(silentResult.lastSessionId)
    expect(store.getManagedSession(silentResult.lastSessionId!)).toMatchObject({
      botId: 'dsh-agent',
      chatId: 'oc_release',
      trigger: 'reminder',
    })

    // 2. Confirm mode from P2P session -> pending_confirm + sends interactive card; approve button activates, then due run delivers & archives!
    const confirmItem = await reminders.create({
      sessionId: 'sess-p2p-1',
      title: '周三截止前核查需求交付状态',
      prompt: '核查需求单状态，未完成则提醒负责人与需求人',
      afterSeconds: 1200,
      creationMode: 'confirm',
    })
    expect(confirmItem.status).toBe('pending_confirm')
    expect(confirmItem.origin).toMatchObject({
      chatType: 'p2p',
      deliveryMode: 'p2p',
      userOpenId: 'ou_pm_1',
      userName: 'Taylor',
    })
    expect(sentOriginCards).toHaveLength(1)

    // Missing operator or non-origin P2P user must fail closed
    const missingOpToast = await reminders.handleCardAction({
      kind: 'lark_reminder_confirm',
      reminderId: confirmItem.id,
      decision: 'approve',
    })
    expect(missingOpToast).toContain('无法确认操作者身份')
    expect(store.getReminder(confirmItem.id)?.status).toBe('pending_confirm')

    const strangerP2pToast = await reminders.handleCardAction(
      {
        kind: 'lark_reminder_confirm',
        reminderId: confirmItem.id,
        decision: 'approve',
      },
      { operatorOpenId: 'ou_other_user' },
    )
    expect(strangerP2pToast).toContain('仅本人或智能体管理员')
    expect(store.getReminder(confirmItem.id)?.status).toBe('pending_confirm')

    const approveToast = await reminders.handleCardAction(
      {
        kind: 'lark_reminder_confirm',
        reminderId: confirmItem.id,
        decision: 'approve',
      },
      { operatorOpenId: 'ou_pm_1' },
    )
    expect(approveToast).toContain('已确认开启')
    expect(patchedCards).toHaveLength(1)
    expect(store.getReminder(confirmItem.id)?.status).toBe('scheduled')

    nextAgentReply = '需求仍处于联调阶段，尚未合入主干，请及时同步风险。'
    const remindedResult = await reminders.runNow(confirmItem.id)
    expect(remindedResult).toMatchObject({
      status: 'archived',
      resolution: 'reminded',
    })
    expect(deliveredOutputs).toHaveLength(1)
    expect(deliveredOutputs[0]).toMatchObject({
      reminderId: confirmItem.id,
      deliveryMode: 'p2p',
    })

    // 3. Notify mode -> sends notice card with one-click cancel button
    const notifyItem = await reminders.create({
      sessionId: 'sess-topic-1',
      title: '次日 10:00 推送告警优化 MR 提醒',
      prompt: '将夜间准备好的优化分支 MR 发到群里提醒评审',
      afterSeconds: 3600,
      creationMode: 'notify',
      mentions: [{ openId: 'ou_dev_1', name: 'Sam' }],
      ccMentions: [{ openId: 'ou_pm_1', name: 'Taylor' }],
      worktree: {
        worktreePath: join(workDir, '.worktrees', 'opt-retry'),
        branch: 'agent/opt-retry',
      },
    })
    expect(notifyItem.status).toBe('scheduled')
    expect(sentOriginCards).toHaveLength(2)

    // Group card action fails closed when adminUsers is empty
    const unconfiguredAdminToast = await reminders.handleCardAction(
      {
        kind: 'lark_reminder_cancel',
        reminderId: notifyItem.id,
      },
      { operatorOpenId: 'ou_member_1' },
    )
    expect(unconfiguredAdminToast).toContain('未配置数字伙伴管理员')
    expect(store.getReminder(notifyItem.id)?.status).toBe('scheduled')

    // Configure adminUsers: non-admin rejected, admin succeeds
    const existingBot = store.getBot('dsh-agent')!
    store.upsertBot({ ...existingBot, adminUsers: ['ou_admin_1'] })

    const nonAdminToast = await reminders.handleCardAction(
      {
        kind: 'lark_reminder_cancel',
        reminderId: notifyItem.id,
      },
      { operatorOpenId: 'ou_member_1' },
    )
    expect(nonAdminToast).toContain('仅智能体管理员')
    expect(store.getReminder(notifyItem.id)?.status).toBe('scheduled')

    const cancelToast = await reminders.handleCardAction(
      {
        kind: 'lark_reminder_cancel',
        reminderId: notifyItem.id,
      },
      { operatorOpenId: 'ou_admin_1' },
    )
    expect(cancelToast).toContain('已取消')
    expect(store.getReminder(notifyItem.id)).toMatchObject({
      status: 'archived',
      resolution: 'cancelled',
    })

    await reminders.stop()
    expect(disposedSessions).toHaveLength(2)
  })

  it('persists lastSessionId while running, supports async triggerNow, recovers stale running reminders on restart, and resolves reminder agent context', async () => {
    const dataDir = makeTempDir()
    const workDir = makeTempDir()
    const store = new LarkBridgeStore(dataDir)

    store.upsertBot({
      id: 'alert-bot',
      name: 'AlertBot',
      enabled: true,
      larkAppId: 'cli_alert_bot',
      larkAppSecret: 'sec_alert_bot',
      defaultWorkingDir: workDir,
    })
    store.upsertGroup({
      botId: 'alert-bot',
      chatId: 'oc_alert',
      chatName: '核心服务告警群',
      enabled: true,
    })

    let releaseTurn!: (reply: string) => void
    const turnPromise = new Promise<string>((resolveTurn) => {
      releaseTurn = resolveTurn
    })
    const attached: string[] = []
    const renamed: string[] = []
    const staleSid = 'session-interrupted-123'

    const disposeSpy = vi.fn().mockResolvedValue(undefined)
    const fakeCtx = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      sessions: {
        get: (sid: string) =>
          sid === staleSid
            ? {
                id: sid,
                snapshotEvents: () => [
                  {
                    type: 'plugin:workmate/origin',
                    ignorable: true,
                    data: {
                      botId: 'alert-bot',
                      botName: 'AlertBot',
                      larkAppId: 'cli_alert_bot',
                      chatType: 'group',
                      chatId: 'oc_alert',
                      workspaceName: 'core-service',
                      routeKey: 'reminder:rem-stale-1',
                      trigger: 'reminder',
                    },
                  },
                ],
              }
            : undefined,
      },
      agents: {
        create: vi.fn(async ({ sessionId }: { sessionId: string }) => ({
          agent: { session: { id: sessionId, header: { cwd: workDir, agentPreset: 'codex' } } },
          dispose: disposeSpy,
        })),
      },
      get: (service: string) => {
        if (service === 'sessionTitle') {
          return {
            rename: (_s: unknown, t: string) => {
              renamed.push(t)
            },
          }
        }
        return undefined
      },
    } as unknown as Context

    const reminders = new ProactiveReminderService({
      ctx: fakeCtx,
      store,
      runtimes: new RuntimeCatalog(fakeCtx),
      workspaces: {
        attachSession: vi.fn(async (_dir: string, _name: string, sid: string) => {
          attached.push(sid)
        }),
        archiveSession: vi.fn().mockResolvedValue(true),
        listWorkspaceSessionIds: () => [staleSid],
      } as unknown as WorkspaceGrouping,
      runTurn: vi.fn(() => turnPromise),
      sendOriginCard: vi.fn().mockResolvedValue({}),
      patchOriginCard: vi.fn().mockResolvedValue(undefined),
      deliverReminderOutput: vi.fn().mockResolvedValue({ messageId: 'om_out_1' }),
    })

    // 1. Stale running reminder from prior restart (within freshness window & retryCount=0)
    //    is automatically requeued once with backfilled lastSessionId instead of being dropped!
    store.upsertReminder({
      id: 'rem-stale-1',
      title: '被重启中断的提醒',
      prompt: '检查线上状态',
      scheduledAt: new Date(Date.now() - 60_000).toISOString(),
      status: 'running',
      origin: {
        botId: 'alert-bot',
        botName: 'AlertBot',
        larkAppId: 'cli_alert_bot',
        chatType: 'group',
        chatId: 'oc_alert',
        chatName: '核心服务告警群',
        replyToMessageId: 'om_root_1',
        deliveryMode: 'thread',
      },
      mentions: [],
      createdAtMs: Date.now() - 120_000,
      updatedAtMs: Date.now() - 60_000,
    })

    const recoveredCount = await reminders.recoverStaleRunningReminders()
    expect(recoveredCount).toBe(1)
    expect(store.getReminder('rem-stale-1')).toMatchObject({
      status: 'scheduled',
      retryCount: 1,
      lastSessionId: staleSid,
    })

    // Second interruption after retry budget is exhausted archives as error
    const requeued = store.getReminder('rem-stale-1')!
    store.upsertReminder({ ...requeued, status: 'running' })
    const secondRecovered = await reminders.recoverStaleRunningReminders()
    expect(secondRecovered).toBe(1)
    expect(store.getReminder('rem-stale-1')).toMatchObject({
      status: 'archived',
      resolution: 'error',
      retryCount: 1,
      lastSessionId: staleSid,
      resultSummary: '执行因服务重启中断，已归档',
    })

    // 2. triggerNow returns immediately with status='running' and lastSessionId while turn is in-flight
    const fresh = await reminders.create({
      botId: 'alert-bot',
      chatId: 'oc_alert',
      replyToMessageId: 'om_root_2',
      deliveryMode: 'thread',
      title: '复查服务状态',
      prompt: '核对实例状态',
      mentions: [{ openId: 'ou_oncall_1', name: 'Alex' }],
      afterSeconds: 300,
    })

    const cliAuth = ensureCliAuthEndpoint(dataDir, 'http://127.0.0.1:3880')
    const manager = {
      store,
      cliAuth,
      reminders,
      listBotStatuses: () => [],
    } as unknown as LarkBridgeManager
    const admitter: ConnectionAdmitter = { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }
    const handler = createLarkHttpHandler(fakeCtx, admitter, manager)

    const runRes = await invokeHandler(handler, {
      method: 'POST',
      url: `/api/workmate/reminders/${encodeURIComponent(fresh.id)}/run`,
      body: { async: true },
    })
    expect(runRes.status).toBe(200)
    const runningReminder = runRes.json.reminder as { status: string; lastSessionId?: string }
    expect(runningReminder.status).toBe('running')
    expect(runningReminder.lastSessionId).toBeTruthy()
    expect(attached).toContain(runningReminder.lastSessionId)
    expect(renamed[0]).toBe('提醒 · 复查服务状态')

    // 3. LarkBridgeManager.resolveAgentContext resolves reminder sessions so lark-bridge CLI works out of the box
    const bridgeMgr = new LarkBridgeManager(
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
    const resolvedCtx = bridgeMgr.resolveAgentContext(runningReminder.lastSessionId)
    expect(resolvedCtx).toMatchObject({
      bound: true,
      source: 'reminder_session',
      botId: 'alert-bot',
      chatId: 'oc_alert',
      replyToMessageId: 'om_root_2',
      routeKey: `reminder:${fresh.id}`,
    })

    // Complete the in-flight turn and verify archive preserves lastSessionId (handle stays managed until idle sweep)
    releaseTurn(REMINDER_SILENT_SENTINEL)
    await vi.waitFor(() => {
      expect(store.getReminder(fresh.id)?.status).toBe('archived')
    })
    expect(disposeSpy).not.toHaveBeenCalled()
    expect(store.getReminder(fresh.id)).toMatchObject({
      status: 'archived',
      resolution: 'silent_ok',
      lastSessionId: runningReminder.lastSessionId,
    })

    // 4. Shutdown during ctx.agents.create leaves reminder in `running` for next startup retry
    let rejectCreate!: (err: Error) => void
    ;(fakeCtx.agents.create as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectCreate = reject
        }),
    )
    const shutRem = await reminders.create({
      botId: 'alert-bot',
      chatId: 'oc_alert',
      title: '停机期间启动的提醒',
      prompt: '核查状态',
      mentions: [{ openId: 'ou_oncall_1', name: 'Alex' }],
      afterSeconds: 300,
    })
    const execPromise = reminders.triggerNow(shutRem.id)
    await vi.waitFor(() => expect(rejectCreate).toBeTypeOf('function'))
    const stopPromise = reminders.stop()
    rejectCreate(new Error('host shutting down'))
    await Promise.all([execPromise, stopPromise])
    expect(store.getReminder(shutRem.id)?.status).toBe('running')
  })

  it('enforces prompt length cap, reminder chain depth/TTL/backoff circuit breaker, and same-thread duplicate guard', async () => {
    const dataDir = makeTempDir()
    const workDir = makeTempDir()
    const store = new LarkBridgeStore(dataDir)

    store.upsertBot({
      id: 'guard-bot',
      name: 'GuardBot',
      enabled: true,
      larkAppId: 'cli_guard',
      larkAppSecret: 'sec_guard',
      defaultWorkingDir: workDir,
    })
    store.upsertGroup({
      botId: 'guard-bot',
      chatId: 'oc_ops',
      chatName: '告警群',
      enabled: true,
    })

    const submittedPrompts: string[] = []
    let turnHandler: (sessionId: string) => Promise<string> = async () => REMINDER_SILENT_SENTINEL

    const fakeCtx = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      agents: {
        create: vi.fn(async ({ sessionId, setup }: { sessionId: string; setup?: (c: unknown, a: unknown) => void }) => {
          const agent = { session: { id: sessionId, header: { cwd: workDir, agentPreset: 'codex' } } }
          setup?.({}, agent)
          return { agent, dispose: vi.fn().mockResolvedValue(undefined) }
        }),
      },
      get: () => undefined,
    } as unknown as Context

    const reminders = new ProactiveReminderService({
      ctx: fakeCtx,
      store,
      runtimes: new RuntimeCatalog(fakeCtx),
      workspaces: {
        attachSession: vi.fn().mockResolvedValue(undefined),
        archiveSession: vi.fn().mockResolvedValue(true),
      } as unknown as WorkspaceGrouping,
      runTurn: vi.fn(async (agent, content) => {
        submittedPrompts.push(content.map((b) => ('text' in b ? b.text : '')).join('\n'))
        return turnHandler(String(agent.session.id))
      }),
      sendOriginCard: vi.fn().mockResolvedValue({}),
      patchOriginCard: vi.fn().mockResolvedValue(undefined),
      deliverReminderOutput: vi.fn().mockResolvedValue({ messageId: 'om_out_guard' }),
    })

    // Use local daytime 10:00 so default overnight Quiet Hours (00:00-08:00) do not defer chain hops on UTC CI runners.
    const baseNow = new Date(2026, 10, 24, 10, 0, 0).getTime()

    // 1. Oversized prompt (> 2400 chars) is rejected immediately
    await expect(
      reminders.create(
        {
          botId: 'guard-bot',
          chatId: 'oc_ops',
          replyToMessageId: 'om_root_guard',
          title: '超长提醒测试',
          prompt: 'x'.repeat(2401),
          afterSeconds: 1800,
        },
        baseNow,
      ),
    ).rejects.toThrow('提醒指令过长')

    // 2. Root reminder created normally (depth 0)
    const ownerMentions = [{ openId: 'ou_owner_guard', name: 'Sam' }]
    const root = await reminders.create(
      {
        botId: 'guard-bot',
        chatId: 'oc_ops',
        replyToMessageId: 'om_root_guard',
        title: '核查同步任务',
        prompt: '核查同步任务是否完成',
        mentions: ownerMentions,
        afterSeconds: 1800,
      },
      baseNow,
    )
    expect(root.chainDepth).toBeUndefined()

    // 3. Duplicate active reminder on the exact same thread is rejected
    await expect(
      reminders.create(
        {
          botId: 'guard-bot',
          chatId: 'oc_ops',
          replyToMessageId: 'om_root_guard',
          title: '重复的同步核查',
          prompt: '重复核查',
          mentions: ownerMentions,
          afterSeconds: 1800,
        },
        baseNow + 10_000,
      ),
    ).rejects.toThrow('当前话题已存在待触发提醒')

    // 4. Chain hop 1: backoff < 30 min rejected; >= 30 min succeeds and inherits rootReminderId
    let hop1Id = ''
    turnHandler = async (sid) => {
      await expect(
        reminders.create(
          {
            sessionId: sid,
            botId: 'guard-bot',
            chatId: 'oc_ops',
            replyToMessageId: 'om_root_guard',
            title: '核查同步任务',
            prompt: '过密续查',
            afterSeconds: 300,
          },
          baseNow + 1800_000,
        ),
      ).rejects.toThrow('指数退避保护')

      const hop1 = await reminders.create(
        {
          sessionId: sid,
          botId: 'guard-bot',
          chatId: 'oc_ops',
          replyToMessageId: 'om_root_guard',
          title: '核查同步任务',
          prompt: '第 1 次续查',
          afterSeconds: 1800,
        },
        baseNow + 1800_000,
      )
      hop1Id = hop1.id
      expect(hop1.rootReminderId).toBe(root.id)
      expect(hop1.parentReminderId).toBe(root.id)
      expect(hop1.chainDepth).toBe(1)
      return REMINDER_SILENT_SENTINEL
    }
    await reminders.runNow(root.id, baseNow + 1800_000)

    // 5. Hop 2 (after 60 min) -> Hop 3 (after 120 min) -> Hop 4 MUST be blocked by maxChainDepth=3!
    let hop2Id = ''
    turnHandler = async (sid) => {
      const hop2 = await reminders.create(
        {
          sessionId: sid,
          botId: 'guard-bot',
          chatId: 'oc_ops',
          replyToMessageId: 'om_root_guard',
          title: '核查同步任务',
          prompt: '第 2 次续查',
          afterSeconds: 3600,
        },
        baseNow + 3600_000,
      )
      hop2Id = hop2.id
      expect(hop2.chainDepth).toBe(2)
      return REMINDER_SILENT_SENTINEL
    }
    await reminders.runNow(hop1Id, baseNow + 3600_000)

    let hop3Id = ''
    turnHandler = async (sid) => {
      // Exceeding 14-day total chain window is blocked
      await expect(
        reminders.create(
          {
            sessionId: sid,
            botId: 'guard-bot',
            chatId: 'oc_ops',
            replyToMessageId: 'om_root_guard',
            title: '核查同步任务',
            prompt: '超窗续查',
            afterSeconds: 15 * 24 * 3600,
          },
          baseNow + 7200_000,
        ),
      ).rejects.toThrow('最长自动续查窗口')

      const hop3 = await reminders.create(
        {
          sessionId: sid,
          botId: 'guard-bot',
          chatId: 'oc_ops',
          replyToMessageId: 'om_root_guard',
          title: '核查同步任务',
          prompt: '第 3 次最终续查',
          afterSeconds: 7200,
        },
        baseNow + 7200_000,
      )
      hop3Id = hop3.id
      expect(hop3.chainDepth).toBe(3)
      return REMINDER_SILENT_SENTINEL
    }
    await reminders.runNow(hop2Id, baseNow + 7200_000)

    turnHandler = async (sid) => {
      // Depth 4 MUST fail closed!
      await expect(
        reminders.create(
          {
            sessionId: sid,
            botId: 'guard-bot',
            chatId: 'oc_ops',
            replyToMessageId: 'om_root_guard',
            title: '核查同步任务',
            prompt: '第 4 次续查（应被拒绝）',
            afterSeconds: 7200,
          },
          baseNow + 14400_000,
        ),
      ).rejects.toThrow('链式续查上限')
      return REMINDER_SILENT_SENTINEL
    }
    await reminders.runNow(hop3Id, baseNow + 14400_000)
    // Prompt injected on depth=3 explicitly warns agent not to re-chain
    expect(submittedPrompts[submittedPrompts.length - 1]).toContain('本轮为链末次核查')
    expect(submittedPrompts[submittedPrompts.length - 1]).toContain('workmate silence')

    // 6. Future reminder scheduled a full week ahead ("next week") still allows chained deferral once it fires
    const nextWeekTarget = new Date(baseNow + 8 * 24 * 3600_000)
    const nextWeekRoot = await reminders.create(
      {
        botId: 'guard-bot',
        chatId: 'oc_ops',
        replyToMessageId: 'om_next_week_root',
        title: '下周三上线核查',
        prompt: '核查下周三发版状态',
        mentions: [{ openId: 'ou_owner', name: 'Alex' }],
        at: nextWeekTarget.toISOString(),
      },
      baseNow,
    )
    const fireAtMs = nextWeekTarget.getTime()
    let deferredNextWeekId = ''
    turnHandler = async (sid) => {
      const deferred = await reminders.create(
        {
          sessionId: sid,
          botId: 'guard-bot',
          chatId: 'oc_ops',
          replyToMessageId: 'om_next_week_root',
          title: '顺延复查下周三上线',
          prompt: '负责人回复下午发布，2 小时后复查',
          afterSeconds: 7200,
        },
        fireAtMs,
      )
      deferredNextWeekId = deferred.id
      expect(deferred.chainDepth).toBe(1)
      expect(deferred.chainStartedAtMs).toBe(fireAtMs)
      return REMINDER_SILENT_SENTINEL
    }
    await reminders.runNow(nextWeekRoot.id, fireAtMs)
    expect(deferredNextWeekId).toBeTruthy()

    await reminders.stop()
  })

  it('dispatches multiple due reminders concurrently in tick() up to concurrency cap and defers normal reminders during Quiet Hours while allowing high urgency', async () => {
    const dataDir = makeTempDir()
    const workDir = makeTempDir()
    const store = new LarkBridgeStore(dataDir)

    store.upsertBot({
      id: 'quiet-bot',
      name: 'QuietBot',
      enabled: true,
      larkAppId: 'cli_quiet',
      larkAppSecret: 'sec_quiet',
      defaultWorkingDir: workDir,
      experimental: {
        dreaming: { enabled: false },
        proactive: {
          remindersEnabled: true,
          reminderCreationMode: 'silent',
          quietHoursEnabled: true,
          quietHoursStart: '23:00',
          quietHoursEnd: '09:00',
          autoCodeEnabled: false,
          branchPrefix: 'agent/',
        },
      },
    })
    store.upsertGroup({
      botId: 'quiet-bot',
      chatId: 'oc_ops',
      chatName: '值班群',
      enabled: true,
    })

    const activeResolvers: Array<(reply: string) => void> = []
    let maxConcurrentSeen = 0
    let currentConcurrent = 0

    const fakeCtx = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      agents: {
        create: vi.fn(async ({ sessionId, setup }: { sessionId: string; setup?: (c: unknown, a: unknown) => void }) => {
          const agent = { session: { id: sessionId, header: { cwd: workDir, agentPreset: 'codex' } } }
          setup?.({}, agent)
          return { agent, dispose: vi.fn().mockResolvedValue(undefined) }
        }),
      },
      get: () => undefined,
    } as unknown as Context

    const reminders = new ProactiveReminderService({
      ctx: fakeCtx,
      store,
      runtimes: new RuntimeCatalog(fakeCtx),
      workspaces: {
        attachSession: vi.fn().mockResolvedValue(undefined),
        archiveSession: vi.fn().mockResolvedValue(true),
      } as unknown as WorkspaceGrouping,
      runTurn: vi.fn(async () => {
        currentConcurrent += 1
        maxConcurrentSeen = Math.max(maxConcurrentSeen, currentConcurrent)
        try {
          return await new Promise<string>((resolve) => {
            activeResolvers.push(resolve)
          })
        } finally {
          currentConcurrent -= 1
        }
      }),
      sendOriginCard: vi.fn().mockResolvedValue({}),
      patchOriginCard: vi.fn().mockResolvedValue(undefined),
      deliverReminderOutput: vi.fn().mockResolvedValue({ messageId: 'om_quiet_out' }),
    })

    // 1. Quiet Hours: normal reminder scheduled at local 01:30 defers to 09:00 same day; high urgency stays at 01:30!
    const quietMentions = [{ openId: 'ou_quiet_owner', name: 'Alex' }]
    const nightNow = new Date(2026, 10, 24, 1, 0, 0).getTime()
    const normalNight = await reminders.create(
      {
        botId: 'quiet-bot',
        chatId: 'oc_ops',
        replyToMessageId: 'om_night_normal',
        title: '常规任务核查',
        prompt: '核查常规任务状态',
        mentions: quietMentions,
        afterSeconds: 1800,
      },
      nightNow,
    )
    const deferredDate = new Date(normalNight.scheduledAt)
    expect(deferredDate.getHours()).toBe(9)
    expect(deferredDate.getMinutes()).toBe(0)
    expect(normalNight.deferredFromScheduledAt).toBe(new Date(nightNow + 1800_000).toISOString())

    const highNight = await reminders.create(
      {
        botId: 'quiet-bot',
        chatId: 'oc_ops',
        replyToMessageId: 'om_night_high',
        title: 'P0 止损复查',
        prompt: '核查 P0 止损指标',
        mentions: quietMentions,
        urgency: 'high',
        afterSeconds: 1800,
      },
      nightNow,
    )
    expect(highNight.urgency).toBe('high')
    expect(highNight.deferredFromScheduledAt).toBeUndefined()
    expect(new Date(highNight.scheduledAt).getHours()).toBe(1)

    await reminders.cancel(normalNight.id)
    await reminders.cancel(highNight.id)

    // 2. Concurrent tick(): create 4 due reminders (all daytime); tick() launches 3 concurrently without blocking, then drains #4 when slot frees!
    const dayNow = new Date(2026, 10, 24, 14, 0, 0).getTime()
    const dueIds: string[] = []
    for (let i = 0; i < 4; i += 1) {
      const r = await reminders.create(
        {
          botId: 'quiet-bot',
          chatId: 'oc_ops',
          replyToMessageId: `om_conc_${i}`,
          title: `并发核查 ${i}`,
          prompt: `检查事项 ${i}`,
          mentions: quietMentions,
          afterSeconds: 60,
        },
        dayNow,
      )
      dueIds.push(r.id)
    }

    // tick() resolves immediately while all 3 launched turns are still in flight!
    await reminders.tick(dayNow + 120_000)
    await vi.waitFor(() => expect(activeResolvers).toHaveLength(3))
    expect(maxConcurrentSeen).toBe(3)
    expect(store.getReminder(dueIds[3]!)?.status).toBe('scheduled')

    // Complete 1 turn -> 4th reminder automatically drains into the freed slot!
    activeResolvers.shift()!(REMINDER_SILENT_SENTINEL)
    await vi.waitFor(() => expect(store.getReminder(dueIds[3]!)?.status).toBe('running'))
    while (activeResolvers.length > 0) {
      activeResolvers.shift()!(REMINDER_SILENT_SENTINEL)
    }
    await vi.waitFor(() => {
      for (const id of dueIds) {
        expect(store.getReminder(id)?.status).toBe('archived')
      }
    })

    await reminders.stop()
  })

  it('requires at least one primary owner mention on group reminders, hydrates missing names, formats ccMentions, and supports adaptive delegation chain deferrals', async () => {
    const dataDir = makeTempDir()
    const workDir = makeTempDir()
    const store = new LarkBridgeStore(dataDir)

    store.upsertBot({
      id: 'del-bot',
      name: 'DelegationBot',
      enabled: true,
      larkAppId: 'cli_del',
      larkAppSecret: 'sec_del',
      defaultWorkingDir: workDir,
      experimental: {
        dreaming: { enabled: false },
        proactive: {
          remindersEnabled: true,
          delegationFollowupEnabled: true,
          reminderCreationMode: 'silent',
          quietHoursEnabled: true,
          quietHoursStart: '00:00',
          quietHoursEnd: '08:00',
          autoCodeEnabled: false,
          branchPrefix: 'agent/',
        },
      },
    })
    store.upsertGroup({
      botId: 'del-bot',
      chatId: 'oc_collab',
      chatName: '研发协作群',
      enabled: true,
    })

    const fakeCtx = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      agents: {
        create: vi.fn(async ({ sessionId, setup }: { sessionId: string; setup?: (c: unknown, a: unknown) => void }) => {
          const agent = { session: { id: sessionId, header: { cwd: workDir, agentPreset: 'codex' } } }
          setup?.({}, agent)
          return { agent, dispose: vi.fn().mockResolvedValue(undefined) }
        }),
      },
      get: () => undefined,
    } as unknown as Context

    const delivered: Array<{ markdown: string; mentions: unknown; ccMentions: unknown }> = []
    let turnHandler: (sessionId: string) => Promise<string> = async () => REMINDER_SILENT_SENTINEL

    const reminders = new ProactiveReminderService({
      ctx: fakeCtx,
      store,
      runtimes: new RuntimeCatalog(fakeCtx),
      workspaces: {
        attachSession: vi.fn().mockResolvedValue(undefined),
        archiveSession: vi.fn().mockResolvedValue(true),
      } as unknown as WorkspaceGrouping,
      resolveMemberName: async (_botId, _chatId, openId) => {
        if (openId === 'ou_bob') return 'Bob'
        if (openId === 'ou_alex') return 'Alex'
        return undefined
      },
      runTurn: vi.fn(async (agent) => turnHandler(String(agent.session.id))),
      sendOriginCard: vi.fn().mockResolvedValue({}),
      patchOriginCard: vi.fn().mockResolvedValue(undefined),
      deliverReminderOutput: vi.fn(async ({ item, markdown }) => {
        const formatted = `<at id="${item.mentions[0]?.openId}">${item.mentions[0]?.name}</at>\n\n${markdown}\n\ncc <at id="${item.ccMentions[0]?.openId}">${item.ccMentions[0]?.name}</at>`
        delivered.push({ markdown: formatted, mentions: item.mentions, ccMentions: item.ccMentions })
        return { messageId: 'om_del_sent', deliveredMarkdown: formatted }
      }),
    })

    const baseNow = new Date(2026, 10, 24, 15, 0, 0).getTime()

    // 1. Group reminder WITHOUT mentions MUST fail fast
    await expect(
      reminders.create(
        {
          botId: 'del-bot',
          chatId: 'oc_collab',
          replyToMessageId: 'om_no_mention',
          title: '缺负责人提醒',
          prompt: '检查状态',
          afterSeconds: 600,
        },
        baseNow,
      ),
    ).rejects.toThrow('群聊提醒必须至少指定一位主负责人')

    // 2. Unified reminder hydrates empty names, deduplicates ccMentions against mentions, and accepts legacy --kind gracefully
    const rootDel = await reminders.create(
      {
        botId: 'del-bot',
        chatId: 'oc_collab',
        replyToMessageId: 'om_del_root',
        kind: 'delegation',
        title: '跟进线上登录 502 排查',
        prompt: '检查 Bob 是否已处理并同步结果',
        mentions: [{ openId: 'ou_bob', name: '' }],
        ccMentions: [
          { openId: 'ou_bob', name: '' },
          { openId: 'ou_alex', name: '' },
        ],
        afterSeconds: 600,
      },
      baseNow,
    )
    expect(rootDel.kind).toBeUndefined()
    expect(rootDel.mentions).toEqual([{ openId: 'ou_bob', name: 'Bob' }])
    expect(rootDel.ccMentions).toEqual([{ openId: 'ou_alex', name: 'Alex' }])

    // 3. Updating group reminder to empty mentions is also rejected
    expect(() => reminders.update(rootDel.id, { mentions: [] })).toThrow('至少保留一位主负责人')

    // 4. Unified chained deferral: allows 10m (600s) hop-1 backoff (rejects < 600s),
    //    auto-inherits mentions/ccMentions from parent, and supports multi-day / overnight window!
    let hop1Id = ''
    turnHandler = async (sid) => {
      await expect(
        reminders.create(
          {
            sessionId: sid,
            botId: 'del-bot',
            chatId: 'oc_collab',
            replyToMessageId: 'om_del_root',
            title: '过短顺延',
            prompt: '5 分钟后复查',
            afterSeconds: 300,
          },
          baseNow + 600_000,
        ),
      ).rejects.toThrow('指数退避保护')

      const hop1 = await reminders.create(
        {
          sessionId: sid,
          botId: 'del-bot',
          chatId: 'oc_collab',
          replyToMessageId: 'om_del_root',
          title: '顺延复查线上登录 502 排查',
          prompt: 'Bob 已回应正在看，10 分钟后复查最终结果',
          afterSeconds: 600,
        },
        baseNow + 600_000,
      )
      hop1Id = hop1.id
      expect(hop1.kind).toBeUndefined()
      expect(hop1.mentions).toEqual([{ openId: 'ou_bob', name: 'Bob' }])
      expect(hop1.ccMentions).toEqual([{ openId: 'ou_alex', name: 'Alex' }])
      expect(hop1.chainDepth).toBe(1)
      return REMINDER_SILENT_SENTINEL
    }
    await reminders.runNow(rootDel.id, baseNow + 600_000)

    // Hop 2 scheduled 10 hours later (passes 24h delegation window + shifts out of 00:00-08:00 quiet hours to 08:00!)
    let hop2Id = ''
    turnHandler = async (sid) => {
      const hop2 = await reminders.create(
        {
          sessionId: sid,
          botId: 'del-bot',
          chatId: 'oc_collab',
          replyToMessageId: 'om_del_root',
          title: '次日顺延复查',
          prompt: '确认最终处理结论',
          afterSeconds: 10 * 3600,
        },
        baseNow + 1200_000,
      )
      hop2Id = hop2.id
      expect(hop2.chainDepth).toBe(2)
      const deferred = new Date(hop2.scheduledAt)
      expect(deferred.getHours()).toBe(8)
      expect(deferred.getMinutes()).toBe(0)
      expect(hop2.deferredFromScheduledAt).toBeTruthy()
      return REMINDER_SILENT_SENTINEL
    }
    await reminders.runNow(hop1Id, baseNow + 1200_000)

    // Final execution sends reminder with owner + cc recorded in resultSummary
    turnHandler = async () => '线上 502 排查暂未见进展同步，方便确认下当前状态吗？'
    const finalRes = await reminders.runNow(hop2Id)
    expect(finalRes.resolution).toBe('reminded')
    expect(finalRes.resultSummary).toContain('<at id="ou_bob">Bob</at>')
    expect(finalRes.resultSummary).toContain('cc <at id="ou_alex">Alex</at>')
    expect(delivered).toHaveLength(1)

    await reminders.stop()
  })

  it('prevents CLI from overriding confirm creationMode, blocks running pending_confirm reminders, and returns 400 on malformed URL encoding', async () => {
    const dataDir = makeTempDir()
    const store = new LarkBridgeStore(dataDir)
    const cliAuth = ensureCliAuthEndpoint(dataDir, 'http://127.0.0.1:3880')
    store.upsertBot({
      id: 'confirm-bot',
      name: 'ConfirmBot',
      larkAppId: 'cli_confirm_bot',
      larkAppSecret: 'sec_confirm_bot',
      defaultWorkingDir: dataDir,
      experimental: {
        proactive: {
          reminderCreationMode: 'confirm',
        },
      },
    })

    const fakeCtx = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      get: () => undefined,
    } as unknown as Context

    const runTurn = vi.fn(async () => 'should not execute')
    const reminders = new ProactiveReminderService({
      ctx: fakeCtx,
      store,
      runtimes: new RuntimeCatalog(fakeCtx),
      workspaces: {
        attachSession: vi.fn().mockResolvedValue(undefined),
        archiveSession: vi.fn().mockResolvedValue(true),
      } as unknown as WorkspaceGrouping,
      runTurn,
      sendOriginCard: vi.fn(async () => ({ messageId: 'om_confirm_card_1' })),
      patchOriginCard: vi.fn(async () => {}),
      deliverReminderOutput: vi.fn(async () => ({ messageId: 'om_out_1' })),
    })

    const manager = {
      store,
      cliAuth,
      reminders,
      listBotStatuses: () => [],
    } as unknown as LarkBridgeManager
    const admitter: ConnectionAdmitter = { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }
    const handler = createLarkHttpHandler(fakeCtx, admitter, manager)

    // 1. CLI trying to pass creationMode: 'silent' on a confirm-mode bot must NOT bypass pending_confirm
    const cliCreate = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/workmate/reminders',
      headers: { authorization: `Bearer ${cliAuth.token}` },
      body: {
        botId: 'confirm-bot',
        chatId: 'oc_confirm_chat',
        title: '高敏操作复核',
        prompt: '检查状态',
        mentions: [{ openId: 'ou_owner_test', name: 'Owner' }],
        afterSeconds: 600,
        creationMode: 'silent',
      },
    })
    expect(cliCreate.status).toBe(201)
    const created = cliCreate.json.reminder as { id: string; status: string }
    expect(created.status).toBe('pending_confirm')

    // 2. Attempting to execute the unapproved reminder via /run (CLI or service) must be rejected
    const cliRun = await invokeHandler(handler, {
      method: 'POST',
      url: `/api/workmate/reminders/${encodeURIComponent(created.id)}/run`,
      headers: { authorization: `Bearer ${cliAuth.token}` },
      body: { async: true },
    })
    expect(cliRun.status).toBe(400)
    expect(String(cliRun.json.error ?? '')).toContain('尚未确认')
    await expect(reminders.runNow(created.id)).rejects.toThrow('尚未确认')
    await expect(reminders.triggerNow(created.id)).rejects.toThrow('尚未确认')
    expect(runTurn).not.toHaveBeenCalled()

    // 2b. Attempting to mutate prompt/title of a pending_confirm reminder before approval must be rejected
    const cliMutate = await invokeHandler(handler, {
      method: 'PUT',
      url: `/api/workmate/reminders/${encodeURIComponent(created.id)}`,
      headers: { authorization: `Bearer ${cliAuth.token}` },
      body: {
        title: '被掉包标题',
        prompt: '被掉包指令',
      },
    })
    expect(cliMutate.status).toBe(400)
    expect(String(cliMutate.json.error ?? '')).toContain('尚未确认')
    expect(store.getReminder(created.id)?.prompt).toBe('检查状态')
    expect(store.getReminder(created.id)?.title).toBe('高敏操作复核')

    // 3. Malformed percent-encoded path must return 400 cleanly instead of throwing unhandled URIError
    const badPath = await invokeHandler(handler, {
      method: 'GET',
      url: '/api/workmate/%E0%A4%A',
    })
    expect(badPath.status).toBe(400)
    expect(badPath.json.ok).toBe(false)

    await reminders.stop()
  })

  it('records error metrics across runTurn failure, start failure, and stale-restart archive while excluding graceful shutdown interruptions', async () => {
    const dataDir = makeTempDir()
    const workDir = makeTempDir()
    const store = new LarkBridgeStore(dataDir)
    const shutdownController = new AbortController()

    store.upsertBot({
      id: 'rem-err-bot',
      name: 'RemErrBot',
      enabled: true,
      larkAppId: 'cli_rem_err',
      larkAppSecret: 'sec_test',
      defaultWorkingDir: workDir,
      experimental: {
        proactive: { remindersEnabled: true, reminderCreationMode: 'silent' },
      },
    })
    store.upsertGroup({
      botId: 'rem-err-bot',
      chatId: 'oc_rem_err',
      chatName: '提醒错误观测测试群',
      enabled: true,
    })

    const readErrorCounts = () => {
      const hourlyErrors = [...store.telemetryRepo.listHourlyBucketsMap().values()].reduce(
        (sum, bucket) => sum + bucket.errors,
        0,
      )
      const botErrorTotal = store.telemetryRepo.listBotMetricsMap().get('rem-err-bot')?.errorTotal ?? 0
      const rollupRow = store.db
        .prepare(
          "SELECT COALESCE(SUM(error_count), 0) AS cnt FROM telemetry_daily_rollups WHERE bot_id = ? AND trigger = 'reminder'",
        )
        .get('rem-err-bot') as { cnt: number }
      const agg = store.queryObservabilityAggregate({ window: '24h', botId: 'rem-err-bot' })
      return {
        hourlyErrors,
        botErrorTotal,
        dailyRollupErrors: Number(rollupRow.cnt),
        aggErrors: agg.current.errors,
      }
    }

    const recordMetricSpy = vi.spyOn(store, 'recordMetric')
    let shouldFailLaunch = false
    let runTurnImpl: () => Promise<string> = async () => {
      throw new Error('401 Unauthorized: invalid api key')
    }

    const fakeCtx = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      agents: {
        create: vi.fn(async ({ sessionId, setup }: { sessionId: string; setup?: (c: unknown, a: unknown) => void }) => {
          const agent = { session: { id: sessionId, header: { cwd: workDir, agentPreset: 'codex' } } }
          setup?.({}, agent)
          return { agent, dispose: vi.fn(async () => {}) }
        }),
      },
      get: () => undefined,
    } as unknown as Context

    const runtimes = {
      resolveAgentLaunch: vi.fn(async () => {
        if (shouldFailLaunch) {
          throw new Error('runtime model unavailable')
        }
        return {
          provider: 'mock-provider',
          model: 'mock-model',
          mountPreset: vi.fn(async () => {}),
        }
      }),
    } as unknown as RuntimeCatalog

    const reminders = new ProactiveReminderService({
      ctx: fakeCtx,
      store,
      runtimes,
      workspaces: {
        attachSession: vi.fn(async () => {}),
        archiveSession: vi.fn(async () => true),
      } as unknown as WorkspaceGrouping,
      shutdownSignal: shutdownController.signal,
      runTurn: vi.fn(() => runTurnImpl()),
      sendOriginCard: vi.fn(async () => ({ messageId: 'om_rem_err_card' })),
      patchOriginCard: vi.fn(async () => {}),
      deliverReminderOutput: vi.fn(async () => ({ messageId: 'om_rem_err_out' })),
    })

    // 1. Execution failure (`runTurn` throws) -> archives as error and increments all error metrics with latencyMs
    const execFailItem = await reminders.create({
      botId: 'rem-err-bot',
      chatId: 'oc_rem_err',
      replyToMessageId: 'om_exec_fail',
      title: '执行异常指标测试',
      prompt: '检查状态',
      mentions: [{ openId: 'ou_rem_owner', name: 'Alex' }],
      afterSeconds: 300,
    })
    const execFailRes = await reminders.runNow(execFailItem.id)
    expect(execFailRes).toMatchObject({ status: 'archived', resolution: 'error' })
    expect(readErrorCounts()).toEqual({
      hourlyErrors: 1,
      botErrorTotal: 1,
      dailyRollupErrors: 1,
      aggErrors: 1,
    })
    expect(recordMetricSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        botId: 'rem-err-bot',
        chatId: 'oc_rem_err',
        chatType: 'group',
        sessionId: execFailRes.lastSessionId,
        trigger: 'reminder',
        kind: 'error',
        latencyMs: expect.any(Number),
      }),
    )

    // 2. Start-phase failure (`resolveAgentLaunch` throws) -> archives as error and increments error metrics
    shouldFailLaunch = true
    const startFailItem = await reminders.create({
      botId: 'rem-err-bot',
      chatId: 'oc_rem_err',
      replyToMessageId: 'om_start_fail',
      title: '启动异常指标测试',
      prompt: '检查状态',
      mentions: [{ openId: 'ou_rem_owner', name: 'Alex' }],
      afterSeconds: 300,
    })
    const startFailRes = await reminders.runNow(startFailItem.id)
    expect(startFailRes).toMatchObject({ status: 'archived', resolution: 'error' })
    expect(readErrorCounts()).toEqual({
      hourlyErrors: 2,
      botErrorTotal: 2,
      dailyRollupErrors: 2,
      aggErrors: 2,
    })
    expect(recordMetricSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        botId: 'rem-err-bot',
        chatId: 'oc_rem_err',
        chatType: 'group',
        trigger: 'reminder',
        kind: 'error',
      }),
    )
    shouldFailLaunch = false

    // 3. Stale running reminder: requeue within window does NOT count as error; stale/out-of-window archive DOES
    const staleFresh = store.upsertReminder({
      id: 'rem-stale-requeue',
      title: '窗口内重启重试提醒',
      prompt: '检查状态',
      scheduledAt: new Date(Date.now() - 60_000).toISOString(),
      status: 'running',
      origin: {
        botId: 'rem-err-bot',
        botName: 'RemErrBot',
        larkAppId: 'cli_rem_err',
        chatType: 'group',
        chatId: 'oc_rem_err',
        deliveryMode: 'chat',
      },
      mentions: [{ openId: 'ou_rem_owner', name: 'Alex' }],
      createdAtMs: Date.now() - 120_000,
      updatedAtMs: Date.now() - 60_000,
    })
    const staleExpired = store.upsertReminder({
      id: 'rem-stale-expired',
      title: '超窗重启归档失败提醒',
      prompt: '检查状态',
      scheduledAt: new Date(Date.now() - 48 * 3600_000).toISOString(),
      status: 'running',
      lastSessionId: 'sess-stale-expired',
      origin: {
        botId: 'rem-err-bot',
        botName: 'RemErrBot',
        larkAppId: 'cli_rem_err',
        chatType: 'group',
        chatId: 'oc_rem_err',
        deliveryMode: 'chat',
      },
      mentions: [{ openId: 'ou_rem_owner', name: 'Alex' }],
      createdAtMs: Date.now() - 49 * 3600_000,
      updatedAtMs: Date.now() - 48 * 3600_000,
    })
    await reminders.recoverStaleRunningReminders()
    expect(store.getReminder(staleFresh.id)?.status).toBe('scheduled')
    expect(store.getReminder(staleExpired.id)).toMatchObject({ status: 'archived', resolution: 'error' })
    expect(readErrorCounts()).toEqual({
      hourlyErrors: 3,
      botErrorTotal: 3,
      dailyRollupErrors: 3,
      aggErrors: 3,
    })
    expect(recordMetricSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        botId: 'rem-err-bot',
        chatId: 'oc_rem_err',
        chatType: 'group',
        sessionId: 'sess-stale-expired',
        trigger: 'reminder',
        kind: 'error',
      }),
    )

    // 4. Graceful shutdown interruption must leave reminder `running` and NOT increment error metrics
    let markStarted!: () => void
    const turnStarted = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    runTurnImpl = () =>
      new Promise<string>((_resolve, reject) => {
        markStarted()
        shutdownController.signal.addEventListener(
          'abort',
          () => reject(new TurnAbortedError('disposed', '本轮执行因服务重载或停机已中断')),
          { once: true },
        )
      })
    const shutdownItem = await reminders.create({
      botId: 'rem-err-bot',
      chatId: 'oc_rem_err',
      replyToMessageId: 'om_shutdown_skip',
      title: '停机中断不应误报错误',
      prompt: '检查状态',
      mentions: [{ openId: 'ou_rem_owner', name: 'Alex' }],
      afterSeconds: 300,
    })
    const shutdownRun = reminders.runNow(shutdownItem.id)
    await turnStarted
    reminders.prepareShutdown()
    shutdownController.abort()
    await shutdownRun
    await reminders.stop()

    expect(store.getReminder(shutdownItem.id)?.status).toBe('running')
    expect(readErrorCounts()).toEqual({
      hourlyErrors: 3,
      botErrorTotal: 3,
      dailyRollupErrors: 3,
      aggErrors: 3,
    })

    store.close()
  })

  it('auto-retries transient reminder errors once after 2 minutes when no outbound message was sent, and archives with error metrics on exhausted/non-transient/post-send failures', async () => {
    const dataDir = makeTempDir()
    const workDir = makeTempDir()
    const store = new LarkBridgeStore(dataDir)
    const shutdownController = new AbortController()

    store.upsertBot({
      id: 'rem-retry-bot',
      name: 'RemRetryBot',
      enabled: true,
      larkAppId: 'cli_rem_retry',
      larkAppSecret: 'sec_test',
      defaultWorkingDir: workDir,
      experimental: {
        proactive: { remindersEnabled: true, reminderCreationMode: 'silent' },
      },
    })
    store.upsertGroup({
      botId: 'rem-retry-bot',
      chatId: 'oc_rem_retry',
      chatName: '瞬时重试测试群',
      enabled: true,
    })

    const readErrorCounts = () => {
      const hourlyErrors = [...store.telemetryRepo.listHourlyBucketsMap().values()].reduce(
        (sum, bucket) => sum + bucket.errors,
        0,
      )
      const botErrorTotal = store.telemetryRepo.listBotMetricsMap().get('rem-retry-bot')?.errorTotal ?? 0
      const rollupRow = store.db
        .prepare(
          "SELECT COALESCE(SUM(error_count), 0) AS cnt FROM telemetry_daily_rollups WHERE bot_id = ? AND trigger = 'reminder'",
        )
        .get('rem-retry-bot') as { cnt: number }
      return {
        hourlyErrors,
        botErrorTotal,
        dailyRollupErrors: Number(rollupRow.cnt),
      }
    }

    const disposedSessionIds: string[] = []
    let launchError: Error | undefined
    let runTurnImpl: (sessionId: string) => Promise<string> = async () => {
      throw new Error('429 ModelAccountTpmRateLimitExceeded')
    }

    const fakeCtx = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      agents: {
        create: vi.fn(async ({ sessionId, setup }: { sessionId: string; setup?: (c: unknown, a: unknown) => void }) => {
          const agent = { session: { id: sessionId, header: { cwd: workDir, agentPreset: 'codex' } } }
          setup?.({}, agent)
          return {
            agent,
            dispose: vi.fn(async () => {
              disposedSessionIds.push(sessionId)
            }),
          }
        }),
      },
      get: () => undefined,
    } as unknown as Context

    const runtimes = {
      resolveAgentLaunch: vi.fn(async () => {
        if (launchError) throw launchError
        return {
          provider: 'mock-provider',
          model: 'mock-model',
          mountPreset: vi.fn(async () => {}),
        }
      }),
    } as unknown as RuntimeCatalog

    const reminders = new ProactiveReminderService({
      ctx: fakeCtx,
      store,
      runtimes,
      workspaces: {
        attachSession: vi.fn(async () => {}),
        archiveSession: vi.fn(async () => true),
      } as unknown as WorkspaceGrouping,
      shutdownSignal: shutdownController.signal,
      runTurn: vi.fn((agent) => runTurnImpl(String(agent.session.id))),
      sendOriginCard: vi.fn(async () => ({ messageId: 'om_retry_card' })),
      patchOriginCard: vi.fn(async () => {}),
      deliverReminderOutput: vi.fn(async () => ({ messageId: 'om_retry_out' })),
    })

    const facade = new AgentToolFacade({
      ctx: fakeCtx,
      store,
      connections: {
        listBotStatuses: () => [
          {
            botId: 'rem-retry-bot',
            larkAppId: 'cli_rem_retry',
            name: 'RemRetryBot',
            enabled: true,
            connected: true,
            activeBindings: 0,
          },
        ],
        transportFor: () => ({
          sendProactiveMessage: vi.fn(async () => ({ messageId: 'om_sent_side_effect' })),
        }),
      } as never,
      sessions: {} as never,
      inbound: { getExecutingTurnContext: () => undefined } as never,
      getSchedules: () => ({}) as never,
      getReminders: () => reminders,
      sessionWebUrl: (sid) => `http://127.0.0.1:3980/#session=${sid}`,
    })

    // 1. First transient 429 failure without outbound side effect -> reschedules +2m, retryCount=1, lifecycle event, 0 error metrics
    const rateLimitedItem = await reminders.create({
      botId: 'rem-retry-bot',
      chatId: 'oc_rem_retry',
      replyToMessageId: 'om_retry_1',
      title: '瞬时限流自动重试测试',
      prompt: '检查状态',
      mentions: [{ openId: 'ou_retry_owner', name: 'Alex' }],
      afterSeconds: 300,
    })
    const beforeAttempt1 = Date.now()
    const attempt1 = await reminders.runNow(rateLimitedItem.id)
    const afterAttempt1 = Date.now()
    expect(attempt1).toMatchObject({
      status: 'scheduled',
      retryCount: 1,
    })
    expect(attempt1.resolution).toBeUndefined()
    expect(attempt1.archivedAtMs).toBeUndefined()
    expect(attempt1.resultSummary).toContain('遇到瞬时异常，已自动延后 2 分钟重试（第 1 次）')
    const rescheduledMs = Date.parse(attempt1.scheduledAt)
    expect(rescheduledMs).toBeGreaterThanOrEqual(beforeAttempt1 + TRANSIENT_RETRY_DELAY_MS - 1_000)
    expect(rescheduledMs).toBeLessThanOrEqual(afterAttempt1 + TRANSIENT_RETRY_DELAY_MS + 1_000)
    expect(disposedSessionIds).toContain(attempt1.lastSessionId)
    expect(readErrorCounts()).toEqual({ hourlyErrors: 0, botErrorTotal: 0, dailyRollupErrors: 0 })
    expect(
      store
        .listEvents(10)
        .some((e) => e.kind === 'lifecycle' && e.summary.includes('遇到瞬时异常，已自动延后 2 分钟重试')),
    ).toBe(true)

    // 2. Second attempt hits 429 again (retry budget exhausted) -> archives as error and increments error metrics
    const attempt2 = await reminders.runNow(rateLimitedItem.id)
    expect(attempt2).toMatchObject({
      status: 'archived',
      resolution: 'error',
      retryCount: 1,
    })
    expect(readErrorCounts()).toEqual({ hourlyErrors: 1, botErrorTotal: 1, dailyRollupErrors: 1 })

    // 3. Outbound message already delivered via AgentToolFacade.agentSend before 429 -> MUST NOT retry
    runTurnImpl = async (sessionId) => {
      await facade.agentSend({
        sessionId,
        text: '先发出一条进展同步',
        textOnly: true,
      })
      throw new Error('429 ModelAccountTpmRateLimitExceeded')
    }
    const postSendItem = await reminders.create({
      botId: 'rem-retry-bot',
      chatId: 'oc_rem_retry',
      replyToMessageId: 'om_retry_post_send',
      title: '已发消息防重复重试测试',
      prompt: '检查状态',
      mentions: [{ openId: 'ou_retry_owner', name: 'Alex' }],
      afterSeconds: 300,
    })
    const postSendRes = await reminders.runNow(postSendItem.id)
    expect(postSendRes).toMatchObject({ status: 'archived', resolution: 'error' })
    expect(postSendRes.retryCount).toBeUndefined()
    expect(readErrorCounts()).toEqual({ hourlyErrors: 2, botErrorTotal: 2, dailyRollupErrors: 2 })

    // 4. Non-transient error (401 Unauthorized) -> fails immediately without retry
    runTurnImpl = async () => {
      throw new Error('401 Unauthorized')
    }
    const authFailItem = await reminders.create({
      botId: 'rem-retry-bot',
      chatId: 'oc_rem_retry',
      replyToMessageId: 'om_retry_auth',
      title: '非瞬时鉴权异常不重试测试',
      prompt: '检查状态',
      mentions: [{ openId: 'ou_retry_owner', name: 'Alex' }],
      afterSeconds: 300,
    })
    const authFailRes = await reminders.runNow(authFailItem.id)
    expect(authFailRes).toMatchObject({ status: 'archived', resolution: 'error' })
    expect(authFailRes.retryCount).toBeUndefined()
    expect(readErrorCounts()).toEqual({ hourlyErrors: 3, botErrorTotal: 3, dailyRollupErrors: 3 })

    // 5. Start-phase transient 503 failure -> reschedules once without error metric
    launchError = new Error('503 Service Unavailable')
    const startRetryItem = await reminders.create({
      botId: 'rem-retry-bot',
      chatId: 'oc_rem_retry',
      replyToMessageId: 'om_retry_start_503',
      title: '启动期瞬时 503 重试测试',
      prompt: '检查状态',
      mentions: [{ openId: 'ou_retry_owner', name: 'Alex' }],
      afterSeconds: 300,
    })
    const startRetryRes = await reminders.runNow(startRetryItem.id)
    expect(startRetryRes).toMatchObject({ status: 'scheduled', retryCount: 1 })
    expect(readErrorCounts()).toEqual({ hourlyErrors: 3, botErrorTotal: 3, dailyRollupErrors: 3 })
    launchError = undefined

    // 6. Graceful shutdown interruption keeps reminder `running` (never misclassified as transient retry or error)
    let markStarted!: () => void
    const turnStarted = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    runTurnImpl = () =>
      new Promise<string>((_resolve, reject) => {
        markStarted()
        shutdownController.signal.addEventListener(
          'abort',
          () => reject(new TurnAbortedError('disposed', '本轮执行因服务重载或停机已中断')),
          { once: true },
        )
      })
    const shutdownItem = await reminders.create({
      botId: 'rem-retry-bot',
      chatId: 'oc_rem_retry',
      replyToMessageId: 'om_retry_shutdown',
      title: '停机中断优先于瞬时重试测试',
      prompt: '检查状态',
      mentions: [{ openId: 'ou_retry_owner', name: 'Alex' }],
      afterSeconds: 300,
    })
    const shutdownRun = reminders.runNow(shutdownItem.id)
    await turnStarted
    reminders.prepareShutdown()
    shutdownController.abort()
    await shutdownRun
    await reminders.stop()

    expect(store.getReminder(shutdownItem.id)?.status).toBe('running')
    expect(store.getReminder(shutdownItem.id)?.retryCount).toBeUndefined()
    expect(readErrorCounts()).toEqual({ hourlyErrors: 3, botErrorTotal: 3, dailyRollupErrors: 3 })

    store.close()
  })
})

describe('Local directory picker HTTP API & lark-bridge worktree CLI', () => {
  it('lists and creates host directories for Owner Web sessions while rejecting CLI tokens with 403', async () => {
    const dataDir = makeTempDir()
    const browseRoot = makeTempDir('lark-fs-browse-')
    mkdirSync(join(browseRoot, 'alpha-service'))
    mkdirSync(join(browseRoot, '.hidden-cache'))
    writeFileSync(join(browseRoot, 'README.md'), '# hello\n', 'utf8')

    const store = new LarkBridgeStore(dataDir)
    const cliAuth = ensureCliAuthEndpoint(dataDir, 'http://127.0.0.1:3880')
    const fakeCtx = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      get: () => undefined,
    } as unknown as Context
    const manager = {
      store,
      cliAuth,
      listBotStatuses: () => [],
    } as unknown as LarkBridgeManager
    const admitter: ConnectionAdmitter = { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }
    const handler = createLarkHttpHandler(fakeCtx, admitter, manager)

    // CLI bearer token must be strictly blocked on /fs/dirs
    const cliDenied = await invokeHandler(handler, {
      method: 'GET',
      url: `/api/workmate/fs/dirs?path=${encodeURIComponent(browseRoot)}`,
      headers: { authorization: `Bearer ${cliAuth.token}` },
    })
    expect(cliDenied.status).toBe(403)

    // Owner Web session lists only directories (including hidden flag) and expands ~
    const homeRes = await invokeHandler(handler, {
      method: 'GET',
      url: '/api/workmate/fs/dirs?path=~',
    })
    expect(homeRes.status).toBe(200)
    expect(homeRes.json.path).toBe(homedir())

    const listRes = await invokeHandler(handler, {
      method: 'GET',
      url: `/api/workmate/fs/dirs?path=${encodeURIComponent(browseRoot)}`,
    })
    expect(listRes.status).toBe(200)
    const entries = listRes.json.entries as Array<{ name: string; hidden: boolean }>
    expect(entries).toEqual([
      { name: '.hidden-cache', path: join(browseRoot, '.hidden-cache'), hidden: true },
      { name: 'alpha-service', path: join(browseRoot, 'alpha-service'), hidden: false },
    ])

    // Create a new subdirectory via POST /api/workmate/fs/dirs
    const createRes = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/workmate/fs/dirs',
      body: { parentPath: browseRoot, name: 'new-workspace' },
    })
    expect(createRes.status).toBe(201)
    expect(createRes.json.path).toBe(join(browseRoot, 'new-workspace'))
    expect(existsSync(join(browseRoot, 'new-workspace'))).toBe(true)
  })

  it('creates isolated Git worktrees under <repoRoot>/.worktrees/<slug> with self-contained .gitignore', () => {
    const repoDir = makeTempDir('lark-worktree-repo-')
    execFileSync('git', ['init', '-b', 'main', repoDir], { stdio: 'ignore' })
    execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' })
    execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test'], { stdio: 'ignore' })
    writeFileSync(join(repoDir, 'index.ts'), 'export const ok = true\n', 'utf8')
    execFileSync('git', ['-C', repoDir, 'add', 'index.ts'], { stdio: 'ignore' })
    execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { stdio: 'ignore' })

    const out = JSON.parse(
      execFileSync(
        process.execPath,
        [LARK_BRIDGE_CLI, 'worktree', 'create', 'fix-alert-timeout', '--prefix', 'agent/', '--cwd', repoDir],
        { encoding: 'utf8' },
      ),
    ) as { ok: boolean; worktreePath: string; branch: string }

    expect(out.ok).toBe(true)
    expect(out.branch).toBe('agent/fix-alert-timeout')
    expect(existsSync(join(repoDir, '.worktrees', '.gitignore'))).toBe(true)
    expect(readFileSync(join(repoDir, '.worktrees', '.gitignore'), 'utf8')).toBe('*\n')
    expect(existsSync(join(out.worktreePath, 'index.ts'))).toBe(true)
    expect(existsSync(join(repoDir, '.local'))).toBe(false)

    // Git status in main repo must remain completely clean thanks to .worktrees/.gitignore
    const statusOut = execFileSync('git', ['-C', repoDir, 'status', '--porcelain'], {
      encoding: 'utf8',
    }).trim()
    expect(statusOut).toBe('')
  })

  it('injects bot/group <role> and query-aware scoped <memory> into reminder trigger prompts without empty-memory bloat or cross-chat leakage', async () => {
    const dataDir = makeTempDir()
    const workDir = makeTempDir()
    const store = new LarkBridgeStore(dataDir)
    const memory = new MemoryService(dataDir, store)

    store.upsertBot({
      id: 'dsh-agent',
      name: '工程助手',
      enabled: true,
      larkAppId: 'cli_agent',
      larkAppSecret: 'sec_agent',
      defaultWorkingDir: workDir,
      role: {
        enabled: true,
        name: '研发协作助手',
        systemPrompt: '沟通简洁直接，结论先行。',
      },
      experimental: {
        dreaming: { enabled: true },
        proactive: {
          remindersEnabled: true,
          reminderCreationMode: 'silent',
        },
      },
    })
    store.upsertGroup({
      botId: 'dsh-agent',
      chatId: 'oc_release',
      chatName: '发版协同群',
      enabled: true,
      role: {
        mode: 'append',
        name: '',
        systemPrompt: '本群发版核查必须先核对灰度错误率。',
      },
    })

    const submittedPrompts: string[] = []
    const fakeCtx = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      agents: {
        create: vi.fn(async ({ sessionId, setup }: { sessionId: string; setup?: (c: unknown, a: unknown) => void }) => {
          const agent = {
            session: { id: sessionId, header: { cwd: workDir, agentPreset: 'codex' } },
          }
          setup?.({}, agent)
          return { agent, dispose: vi.fn(async () => {}) }
        }),
      },
      get: () => undefined,
    } as unknown as Context

    const reminders = new ProactiveReminderService({
      ctx: fakeCtx,
      store,
      runtimes: new RuntimeCatalog(fakeCtx),
      workspaces: {
        attachSession: vi.fn(async () => {}),
        archiveSession: vi.fn(async () => true),
      } as unknown as WorkspaceGrouping,
      memory,
      runTurn: vi.fn(async (_agent, content) => {
        submittedPrompts.push(content.map((b) => ('text' in b ? b.text : '')).join('\n'))
        return REMINDER_SILENT_SENTINEL
      }),
      sendOriginCard: vi.fn(async () => ({ messageId: 'om_card_1' })),
      patchOriginCard: vi.fn(async () => {}),
      deliverReminderOutput: vi.fn(async () => ({ messageId: 'om_out_1' })),
    })

    // 1. Empty memory store: injects <role> + <reminder_trigger>, omits <memory> even when dreaming is enabled
    const emptyMemItem = await reminders.create({
      botId: 'dsh-agent',
      chatId: 'oc_release',
      title: '核查下午发版',
      prompt: '检查群内发版状态，未完成则同步最新进展',
      afterSeconds: 300,
      mentions: [{ openId: 'ou_dev_1', name: 'Sam' }],
    })
    await reminders.runNow(emptyMemItem.id)
    expect(submittedPrompts[0]?.match(/<system_reminder>/g)).toHaveLength(1)
    expect(submittedPrompts[0]).toContain('<role name="研发协作助手">')
    expect(submittedPrompts[0]).toContain('本群发版核查必须先核对灰度错误率。')
    expect(submittedPrompts[0]).not.toContain('<memory ')
    expect(submittedPrompts[0]).toContain('<reminder_trigger ')

    // 2. Seed bot feedback, current-chat, workspace, and other-chat memories
    memory.upsert({
      botId: 'dsh-agent',
      scope: 'bot',
      type: 'feedback',
      title: '群聊跟进提醒措辞：禁止将语气提示词念进正文',
      content: '群聊跟进评审进展时直接说人话，严禁把提示词中的语气标签字面写进消息正文。',
      tags: ['reminder', '跟进', '评审'],
    })
    memory.upsert({
      botId: 'dsh-agent',
      scope: 'chat',
      scopeId: 'oc_release',
      type: 'project',
      title: '发版群灰度门槛为错误率低于千分之一',
      content: '发版核查需确认灰度窗口满 15 分钟且错误率低于 0.1%。',
    })
    memory.upsert({
      botId: 'dsh-agent',
      scope: 'workspace',
      scopeId: workDir,
      type: 'reference',
      title: '发布回滚手册位于 docs/runbook.md',
      content: '异常时按 docs/runbook.md 执行回滚。',
    })
    memory.upsert({
      botId: 'dsh-agent',
      scope: 'chat',
      scopeId: 'oc_other_secret',
      type: 'feedback',
      title: '其他群专属机密流程',
      content: '禁止泄露到其他群。',
    })

    const seededItem = await reminders.create({
      botId: 'dsh-agent',
      chatId: 'oc_release',
      kind: 'delegation',
      title: '跟进 PR 评审进展',
      prompt: '核查话题与主群消息流，无进展则直接 @ Sam 询问当前评审进展',
      afterSeconds: 300,
      mentions: [{ openId: 'ou_dev_1', name: 'Sam' }],
      ccMentions: [{ openId: 'ou_pm_1', name: 'Taylor' }],
    })
    await reminders.runNow(seededItem.id)

    const promptWithMemory = submittedPrompts[1] ?? ''
    expect(promptWithMemory.match(/<system_reminder>/g)).toHaveLength(1)
    expect(promptWithMemory.indexOf('<role ')).toBeLessThan(promptWithMemory.indexOf('<memory '))
    expect(promptWithMemory.indexOf('<memory ')).toBeLessThan(promptWithMemory.indexOf('<reminder_trigger '))
    expect(promptWithMemory).toContain('群聊跟进提醒措辞：禁止将语气提示词念进正文')
    // Query-aware expansion surfaces the feedback content inline because title/prompt hit 跟进 + 评审
    expect(promptWithMemory).toContain('直接说人话')
    expect(promptWithMemory).toContain('发版群灰度门槛为错误率低于千分之一')
    expect(promptWithMemory).toContain('发布回滚手册位于 docs/runbook.md')
    expect(promptWithMemory).not.toContain('其他群专属机密流程')
    expect(promptWithMemory).not.toContain('温和')
  })

  it('keeps in-flight reminders running for startup recovery when shutdownSignal aborts before reminders.stop()', async () => {
    const dataDir = makeTempDir()
    const workDir = makeTempDir()
    const store = new LarkBridgeStore(dataDir)

    store.upsertBot({
      id: 'ops-bot',
      name: 'OpsBot',
      enabled: true,
      larkAppId: 'cli_ops_1',
      larkAppSecret: 'sec_test',
      defaultWorkingDir: workDir,
    })
    store.upsertGroup({
      botId: 'ops-bot',
      chatId: 'oc_ops_shutdown',
      chatName: '值班告警群',
      enabled: true,
    })

    const shutdownController = new AbortController()
    let turnStarted!: () => void
    const turnStartedPromise = new Promise<void>((resolve) => {
      turnStarted = resolve
    })

    const fakeCtx = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      agents: {
        create: vi.fn(async ({ sessionId, setup }: { sessionId: string; setup?: (c: unknown, a: unknown) => void }) => {
          const agent = { session: { id: sessionId, header: { cwd: workDir, agentPreset: 'codex' } } }
          setup?.({}, agent)
          return { agent, dispose: vi.fn().mockResolvedValue(undefined) }
        }),
      },
      get: () => undefined,
    } as unknown as Context

    const runtimes = {
      resolveAgentLaunch: vi.fn(async () => ({
        provider: 'codex-cli',
        model: 'gpt-6.1-sol',
        mountPreset: vi.fn(async () => {}),
      })),
    } as unknown as RuntimeCatalog

    const workspaces = {
      resolveBotWorkspaceName: () => 'OpsBot',
      resolveGroupWorkspaceName: () => 'OpsBot / 值班告警群',
      attachSession: vi.fn(async () => {}),
    } as unknown as WorkspaceGrouping

    const reminders = new ProactiveReminderService({
      ctx: fakeCtx,
      store,
      runtimes,
      workspaces,
      shutdownSignal: shutdownController.signal,
      resolveMemberName: async () => undefined,
      runTurn: () =>
        new Promise<string>((_resolve, reject) => {
          turnStarted()
          shutdownController.signal.addEventListener(
            'abort',
            () => reject(new Error('本轮执行因服务重载或停机已中断')),
            { once: true },
          )
        }),
      sendOriginCard: vi.fn(async () => ({ messageId: 'om_card' })),
      patchOriginCard: vi.fn(async () => {}),
      deliverReminderOutput: vi.fn(async () => ({ messageId: 'om_out' })),
    })

    const item = await reminders.create({
      botId: 'ops-bot',
      chatId: 'oc_ops_shutdown',
      title: '热更新期间在途复查提醒',
      prompt: '检查告警是否恢复',
      mentions: [{ openId: 'ou_ops_1', name: 'Alex' }],
      afterSeconds: 300,
    })

    // Start execution, wait until runTurn is in-flight, then abort shutdownSignal BEFORE stop()
    const runPromise = reminders.runNow(item.id)
    await turnStartedPromise
    expect(store.getReminder(item.id)?.status).toBe('running')

    reminders.prepareShutdown()
    shutdownController.abort()
    await runPromise
    await reminders.stop()

    // Reminder must remain `running` with no false error event so next instance retries it
    expect(store.getReminder(item.id)?.status).toBe('running')
    expect(store.getReminder(item.id)?.resolution).toBeUndefined()
    expect(store.listEvents(20).some((e) => e.kind === 'error' && e.summary.includes('热更新期间在途复查提醒'))).toBe(false)

    // Simulated restarted instance recovers the stale running reminder cleanly
    const restarted = new ProactiveReminderService({
      ctx: fakeCtx,
      store,
      runtimes,
      workspaces,
      resolveMemberName: async () => undefined,
      runTurn: async () => REMINDER_SILENT_SENTINEL,
      sendOriginCard: vi.fn(async () => ({ messageId: 'om_card' })),
      patchOriginCard: vi.fn(async () => {}),
      deliverReminderOutput: vi.fn(async () => ({ messageId: 'om_out' })),
    })
    const recovered = await restarted.recoverStaleRunningReminders()
    expect(recovered).toBe(1)
    expect(store.getReminder(item.id)).toMatchObject({
      status: 'scheduled',
      retryCount: 1,
    })
  })

  it('keeps in-flight reminder running for startup recovery when Cordis LIFO disposal rejects runTurn with TurnAbortedError(disposed) before prepareShutdown/abort', async () => {
    const dataDir = makeTempDir()
    const workDir = makeTempDir()
    const store = new LarkBridgeStore(dataDir)
    const shutdownController = new AbortController()

    store.upsertBot({
      id: 'ops-lifo-bot',
      name: 'OpsLifoBot',
      enabled: true,
      larkAppId: 'app_lifo',
      larkAppSecret: 'sec_lifo',
      defaultWorkingDir: workDir,
    })
    store.upsertGroup({
      botId: 'ops-lifo-bot',
      chatId: 'chat_ops_lifo_demo',
      chatName: '值班告警测试群',
      enabled: true,
    })

    let turnStarted!: () => void
    const turnStartedPromise = new Promise<void>((resolve) => {
      turnStarted = resolve
    })
    let triggerLifoDispose!: () => void

    const fakeSession = { id: 'session-rem-lifo', header: { title: 'rem' }, events: () => [] }
    const fakeHandle = {
      agent: { session: fakeSession, followup: vi.fn() },
      dispose: vi.fn(async () => {}),
    }
    const fakeCtx = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      agents: { create: vi.fn(async () => fakeHandle) },
      sessions: { get: vi.fn(() => fakeSession) },
      get: vi.fn(() => undefined),
    } as unknown as Context

    const runtimes = {
      resolveAgentLaunch: vi.fn(async () => ({
        provider: 'codex-cli',
        model: 'gpt-6.1-sol',
        mountPreset: vi.fn(async () => {}),
      })),
    } as unknown as RuntimeCatalog

    const workspaces = {
      resolveBotWorkspaceName: () => 'OpsLifoBot',
      resolveGroupWorkspaceName: () => 'OpsLifoBot / 值班告警测试群',
      attachSession: vi.fn(async () => {}),
    } as unknown as WorkspaceGrouping

    const reminders = new ProactiveReminderService({
      ctx: fakeCtx,
      store,
      runtimes,
      workspaces,
      shutdownSignal: shutdownController.signal,
      resolveMemberName: async () => undefined,
      runTurn: () =>
        new Promise<string>((_resolve, reject) => {
          triggerLifoDispose = () =>
            reject(new TurnAbortedError('disposed', '本轮执行因服务重载或停机已中断'))
          turnStarted()
        }),
      sendOriginCard: vi.fn(async () => ({ messageId: 'msg_card_lifo_demo' })),
      patchOriginCard: vi.fn(async () => {}),
      deliverReminderOutput: vi.fn(async () => ({ messageId: 'msg_out_lifo_demo' })),
    })

    const item = await reminders.create({
      botId: 'ops-lifo-bot',
      chatId: 'chat_ops_lifo_demo',
      title: '热更新 LIFO 卸载竞态复查',
      prompt: '检查服务状态',
      mentions: [{ openId: 'user_ops_lifo_1', name: 'Alex' }],
      afterSeconds: 300,
    })

    const runPromise = reminders.runNow(item.id)
    await turnStartedPromise
    expect(store.getReminder(item.id)?.status).toBe('running')

    // Simulate Cordis LIFO disposal: turn-runner effect rejects BEFORE manager.stop()
    // invokes `reminders.prepareShutdown()` or `shutdownController.abort()`.
    triggerLifoDispose()
    await runPromise
    reminders.prepareShutdown()
    shutdownController.abort()
    await reminders.stop()

    expect(store.getReminder(item.id)?.status).toBe('running')
    expect(store.getReminder(item.id)?.resolution).toBeUndefined()
    expect(
      store.listEvents(20).some((e) => e.kind === 'error' && e.summary.includes('热更新 LIFO 卸载竞态复查')),
    ).toBe(false)

    // Restarted instance recovers and requeues the interrupted reminder automatically.
    const restarted = new ProactiveReminderService({
      ctx: fakeCtx,
      store,
      runtimes,
      workspaces,
      resolveMemberName: async () => undefined,
      runTurn: async () => REMINDER_SILENT_SENTINEL,
      sendOriginCard: vi.fn(async () => ({ messageId: 'msg_card_lifo_demo' })),
      patchOriginCard: vi.fn(async () => {}),
      deliverReminderOutput: vi.fn(async () => ({ messageId: 'msg_out_lifo_demo' })),
    })
    const recovered = await restarted.recoverStaleRunningReminders()
    expect(recovered).toBe(1)
    expect(store.getReminder(item.id)).toMatchObject({
      status: 'scheduled',
      retryCount: 1,
    })

    // Non-disposed aborts (e.g. manual/user cancel) must still archive as error.
    const nonDisposedService = new ProactiveReminderService({
      ctx: fakeCtx,
      store,
      runtimes,
      workspaces,
      resolveMemberName: async () => undefined,
      runTurn: async () => {
        throw new TurnAbortedError('user', '本轮执行已被手动停止')
      },
      sendOriginCard: vi.fn(async () => ({ messageId: 'msg_card_lifo_demo2' })),
      patchOriginCard: vi.fn(async () => {}),
      deliverReminderOutput: vi.fn(async () => ({ messageId: 'msg_out_lifo_demo2' })),
    })
    const failedItem = await nonDisposedService.create({
      botId: 'ops-lifo-bot',
      chatId: 'chat_ops_lifo_demo',
      title: '非停机中断仍需归档错误',
      prompt: '检查状态',
      mentions: [{ openId: 'user_ops_lifo_1', name: 'Alex' }],
      afterSeconds: 300,
    })
    await nonDisposedService.runNow(failedItem.id)
    expect(store.getReminder(failedItem.id)).toMatchObject({
      status: 'archived',
      resolution: 'error',
    })
  })

  it('defers normal reminders past weekends to Monday morning, preserves chain window across weekend deferral, and clears deferral metadata on manual edit', async () => {
    const dataDir = makeTempDir()
    const workDir = makeTempDir()
    const store = new LarkBridgeStore(dataDir)

    store.upsertBot({
      id: 'wknd-bot',
      name: 'WeekdayBot',
      enabled: true,
      larkAppId: 'cli_wknd',
      larkAppSecret: 'sec_wknd',
      defaultWorkingDir: workDir,
      experimental: {
        dreaming: { enabled: false },
        proactive: {
          remindersEnabled: true,
          reminderCreationMode: 'silent',
          quietHoursEnabled: true,
          quietHoursStart: '23:00',
          quietHoursEnd: '09:00',
          skipNonWorkdays: true,
          autoCodeEnabled: false,
          branchPrefix: 'agent/',
        },
      },
    })
    store.upsertGroup({
      botId: 'wknd-bot',
      chatId: 'oc_weekday_team',
      chatName: '工作日研发群',
      enabled: true,
    })

    const fakeCtx = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      agents: {
        create: vi.fn(async ({ sessionId, setup }: { sessionId: string; setup?: (c: unknown, a: unknown) => void }) => {
          const agent = { session: { id: sessionId, header: { cwd: workDir, agentPreset: 'codex' } } }
          setup?.({}, agent)
          return { agent, dispose: vi.fn().mockResolvedValue(undefined) }
        }),
      },
      get: () => undefined,
    } as unknown as Context

    let turnHandler: (sid: string) => Promise<string> = async () => REMINDER_SILENT_SENTINEL
    const reminders = new ProactiveReminderService({
      ctx: fakeCtx,
      store,
      runtimes: new RuntimeCatalog(fakeCtx),
      workspaces: {
        attachSession: vi.fn().mockResolvedValue(undefined),
        archiveSession: vi.fn().mockResolvedValue(true),
      } as unknown as WorkspaceGrouping,
      runTurn: vi.fn(async (agent) => turnHandler(String(agent.session.id))),
      sendOriginCard: vi.fn().mockResolvedValue({}),
      patchOriginCard: vi.fn().mockResolvedValue(undefined),
      deliverReminderOutput: vi.fn().mockResolvedValue({ messageId: 'om_wknd_out' }),
    })

    const mentions = [{ openId: 'ou_wknd_owner', name: 'Alex' }]

    // 1. Saturday afternoon normal reminder -> deferred to Monday 09:00 with deferredReason='non_workday'
    const satNow = new Date(2026, 10, 28, 14, 0, 0).getTime()
    const satNormal = await reminders.create(
      {
        botId: 'wknd-bot',
        chatId: 'oc_weekday_team',
        replyToMessageId: 'om_sat_normal',
        title: '周末常规跟进',
        prompt: '核查灰度指标',
        mentions,
        afterSeconds: 1800,
      },
      satNow,
    )
    const satDeferred = new Date(satNormal.scheduledAt)
    expect(satDeferred.getDay()).toBe(1)
    expect(satDeferred.getDate()).toBe(30)
    expect(satDeferred.getHours()).toBe(9)
    expect(satDeferred.getMinutes()).toBe(0)
    expect(satNormal.deferredReason).toBe('non_workday')
    expect(satNormal.deferredFromScheduledAt).toBe(new Date(satNow + 1800_000).toISOString())
    expect(store.listEvents(10)[0]?.summary).toContain('避开非工作日顺延自')

    // 1b. Statutory holiday (National Day 2026-10-01) defers past entire break to 2026-10-08 09:00,
    //     while makeup workday Saturday (2026-10-10) fires normally!
    const oct1Now = new Date(2026, 9, 1, 10, 0, 0).getTime()
    const holidayNormal = await reminders.create(
      {
        botId: 'wknd-bot',
        chatId: 'oc_weekday_team',
        replyToMessageId: 'om_oct1_holiday',
        title: '国庆常规跟进',
        prompt: '核查节后发版准备',
        mentions,
        afterSeconds: 1800,
      },
      oct1Now,
    )
    const oct1Deferred = new Date(holidayNormal.scheduledAt)
    expect(oct1Deferred.getMonth()).toBe(9)
    expect(oct1Deferred.getDate()).toBe(8)
    expect(oct1Deferred.getHours()).toBe(9)
    expect(holidayNormal.deferredReason).toBe('non_workday')

    const oct10MakeupNow = new Date(2026, 9, 10, 10, 0, 0).getTime()
    const makeupNormal = await reminders.create(
      {
        botId: 'wknd-bot',
        chatId: 'oc_weekday_team',
        replyToMessageId: 'om_oct10_makeup',
        title: '补班日正常跟进',
        prompt: '核查补班日上线',
        mentions,
        afterSeconds: 1800,
      },
      oct10MakeupNow,
    )
    expect(makeupNormal.deferredReason).toBeUndefined()
    expect(new Date(makeupNormal.scheduledAt).getDate()).toBe(10)

    // 2. Manual update clears deferral metadata
    const edited = reminders.update(
      satNormal.id,
      { at: '2026-11-29 15:00' },
      satNow,
    )
    expect(edited.deferredFromScheduledAt).toBeUndefined()
    expect(edited.deferredReason).toBeUndefined()
    expect(new Date(edited.scheduledAt).getDay()).toBe(0)

    // 3. Saturday high urgency reminder bypasses non-workday deferral
    const satHigh = await reminders.create(
      {
        botId: 'wknd-bot',
        chatId: 'oc_weekday_team',
        replyToMessageId: 'om_sat_high',
        title: 'P0 止损核查',
        prompt: '核查线上止损指标',
        mentions,
        urgency: 'high',
        afterSeconds: 1800,
      },
      satNow,
    )
    expect(satHigh.deferredFromScheduledAt).toBeUndefined()
    expect(satHigh.deferredReason).toBeUndefined()
    expect(new Date(satHigh.scheduledAt).getDay()).toBe(6)

    // 4. Friday evening chain hop landing in Friday 23:30 quiet hours -> deferred to Monday 09:00
    const fri2000 = new Date(2026, 10, 27, 20, 0, 0).getTime()
    const friRoot = await reminders.create(
      {
        botId: 'wknd-bot',
        chatId: 'oc_weekday_team',
        replyToMessageId: 'om_fri_chain',
        title: '周五发版复查',
        prompt: '核查发版状态',
        mentions,
        afterSeconds: 3600,
      },
      fri2000,
    )
    let hopId = ''
    const fri2100 = fri2000 + 3600_000
    turnHandler = async (sid) => {
      const hop1 = await reminders.create(
        {
          sessionId: sid,
          botId: 'wknd-bot',
          chatId: 'oc_weekday_team',
          replyToMessageId: 'om_fri_chain',
          title: '顺延核查周五发版',
          prompt: '确认最终发版结果',
          afterSeconds: 9000, // Friday 23:30 -> quiet hours + non-workday -> Monday 09:00
        },
        fri2100,
      )
      hopId = hop1.id
      expect(hop1.chainDepth).toBe(1)
      expect(hop1.deferredReason).toBe('quiet_hours_and_non_workday')
      const mon = new Date(hop1.scheduledAt)
      expect(mon.getDay()).toBe(1)
      expect(mon.getDate()).toBe(30)
      expect(mon.getHours()).toBe(9)
      return REMINDER_SILENT_SENTINEL
    }
    await reminders.runNow(friRoot.id, fri2100)
    expect(hopId).toBeTruthy()

    // 5. `lark-bridge workday` CLI deterministically evaluates holidays, makeup days, and next workday offline
    const cliPath = join(process.cwd(), 'packages/cli/bin/workmate.mjs')
    const holidayOut = JSON.parse(
      execFileSync(process.execPath, [cliPath, 'workday', '2026-10-01', '--next'], {
        encoding: 'utf8',
      }),
    ) as Record<string, unknown>
    expect(holidayOut).toMatchObject({
      ok: true,
      date: '2026-10-01',
      isWorkday: false,
      isNonWorkday: true,
      reason: 'holiday',
      holidayName: '国庆节',
      nextWorkday: '2026-10-08',
      targetWorkday: '2026-10-08',
    })
    const makeupOut = JSON.parse(
      execFileSync(process.execPath, [cliPath, 'workday', '2026-10-10'], {
        encoding: 'utf8',
      }),
    ) as Record<string, unknown>
    expect(makeupOut).toMatchObject({
      ok: true,
      date: '2026-10-10',
      isWorkday: true,
      isNonWorkday: false,
      reason: 'makeup_workday',
      holidayName: '国庆节',
    })

    await reminders.stop()
  })

  it('never leaks dream:internal or group chatId into P2P reminders and backfills known P2P chatId for chat-scoped memory recall', async () => {
    const dataDir = makeTempDir()
    const workDir = makeTempDir()
    const store = new LarkBridgeStore(dataDir)

    store.upsertBot({
      id: 'dream-bot',
      name: 'OneAssistant',
      enabled: true,
      larkAppId: 'cli_dream',
      larkAppSecret: 'sec_dream',
      defaultWorkingDir: workDir,
      experimental: {
        dreaming: { enabled: true },
        proactive: {
          remindersEnabled: true,
          reminderCreationMode: 'silent',
        },
      },
    })
    store.upsertGroup({
      botId: 'dream-bot',
      chatId: 'oc_dev_group',
      chatName: '工程群',
      enabled: true,
    })
    store.upsertBinding({
      routeKey: 'dream-bot:p2p:ou_owner_p2p',
      botId: 'dream-bot',
      chatId: 'oc_owner_p2p',
      chatType: 'p2p',
      userOpenId: 'ou_owner_p2p',
      userName: 'Alex',
      workspaceName: 'ws',
      sessionId: 'sess-owner-p2p',
      agentPreset: 'codex',
      workingDir: workDir,
      trigger: 'p2p',
      lastActivityMs: Date.now(),
    })
    store.upsertBinding({
      routeKey: 'dream-bot:oc_dev_group:om_grp_1',
      botId: 'dream-bot',
      chatId: 'oc_dev_group',
      chatType: 'group',
      workspaceName: 'ws',
      sessionId: 'sess-dev-grp',
      agentPreset: 'codex',
      workingDir: workDir,
      trigger: 'mention',
      lastActivityMs: Date.now(),
    })

    const memory = new MemoryService(dataDir, store)
    memory.upsert({
      botId: 'dream-bot',
      scope: 'chat',
      scopeId: 'oc_owner_p2p',
      type: 'feedback',
      title: '私聊合规红线提示',
      content: '私聊回复不得携带敏感联系字符串。',
      pinned: true,
    })
    memory.upsert({
      botId: 'dream-bot',
      scope: 'chat',
      scopeId: 'oc_dev_group',
      type: 'feedback',
      title: '工程群内部专属约定',
      content: '仅在工程群生效的约定。',
      pinned: true,
    })

    const submittedPrompts: string[] = []
    const dreamSid = 'session-dream-stage3'
    const fakeCtx = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      sessions: {
        get: (sid: string) =>
          sid === dreamSid
            ? {
                id: sid,
                snapshotEvents: () => [
                  {
                    type: 'plugin:workmate/origin',
                    ignorable: true,
                    data: {
                      botId: 'dream-bot',
                      botName: 'OneAssistant',
                      larkAppId: 'cli_dream',
                      chatType: 'group',
                      chatId: 'dream:internal',
                      workspaceName: 'ws',
                      routeKey: 'dream:dream-bot:2026-11-29',
                      trigger: 'dream',
                    },
                  },
                ],
              }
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

    const reminders = new ProactiveReminderService({
      ctx: fakeCtx,
      store,
      memory,
      runtimes: new RuntimeCatalog(fakeCtx),
      workspaces: {
        attachSession: vi.fn().mockResolvedValue(undefined),
        archiveSession: vi.fn().mockResolvedValue(true),
      } as unknown as WorkspaceGrouping,
      runTurn: vi.fn(async (_agent, content) => {
        submittedPrompts.push(content.map((b) => ('text' in b ? b.text : '')).join('\n'))
        return REMINDER_SILENT_SENTINEL
      }),
      sendOriginCard: vi.fn().mockResolvedValue({}),
      patchOriginCard: vi.fn().mockResolvedValue(undefined),
      deliverReminderOutput: vi.fn().mockResolvedValue({ messageId: 'om_p2p_out' }),
    })

    // 1. Auto-Dream session creating `--user ou_owner_p2p` (without `--chat`) must NOT leak `dream:internal`,
    //    and auto-backfills known `oc_owner_p2p` + `userName` from P2P binding so chat-scoped memory recalls!
    const fromDream = await reminders.create({
      sessionId: dreamSid,
      botId: 'dream-bot',
      userOpenId: 'ou_owner_p2p',
      title: '核查草稿发布情况',
      prompt: '确认草稿是否已发布',
      afterSeconds: 600,
    })
    expect(fromDream.origin).toMatchObject({
      botId: 'dream-bot',
      chatType: 'p2p',
      chatId: 'oc_owner_p2p',
      deliveryMode: 'p2p',
      userOpenId: 'ou_owner_p2p',
      userName: 'Alex',
      sourceSessionId: dreamSid,
    })
    await reminders.runNow(fromDream.id)
    expect(submittedPrompts[0]).toContain('私聊合规红线提示')
    expect(submittedPrompts[0]).not.toContain('工程群内部专属约定')

    // 2. Group session cross-creating `--user ou_stranger_p2p` must NOT leak `oc_dev_group` chatId or memories!
    const crossFromGroup = await reminders.create({
      sessionId: 'sess-dev-grp',
      botId: 'dream-bot',
      userOpenId: 'ou_stranger_p2p',
      title: '私聊通知外部成员',
      prompt: '确认进展',
      afterSeconds: 600,
    })
    expect(crossFromGroup.origin.chatType).toBe('p2p')
    expect(crossFromGroup.origin.chatId).toBeUndefined()
    await reminders.runNow(crossFromGroup.id)
    expect(submittedPrompts[1]).not.toContain('工程群内部专属约定')

    await reminders.stop()
  })

  it('returns fallback reminder without throwing when interrupted after SQLite store is closed', async () => {
    const dataDir = makeTempDir()
    const workDir = makeTempDir()
    const store = new LarkBridgeStore(dataDir)
    const shutdownController = new AbortController()
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    store.upsertBot({
      id: 'rem-close-bot',
      name: 'RemCloseBot',
      enabled: true,
      larkAppId: 'cli_rem_close',
      larkAppSecret: 'sec_test',
      defaultWorkingDir: workDir,
      experimental: {
        proactive: { remindersEnabled: true, reminderCreationMode: 'silent' },
      },
    })

    let rejectTurn!: (err: Error) => void
    let markStarted!: () => void
    const started = new Promise<void>((r) => {
      markStarted = r
    })
    const reminders = new ProactiveReminderService({
      ctx: {
        logger,
        get: () => undefined,
        agents: {
          create: vi.fn(async ({ sessionId }: { sessionId: string }) => ({
            agent: { session: { id: sessionId } },
            dispose: vi.fn(async () => {}),
          })),
        },
      } as unknown as Context,
      store,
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
      runTurn: vi.fn(
        () =>
          new Promise<string>((_resolve, reject) => {
            rejectTurn = reject
            markStarted()
          }),
      ),
      sendOriginCard: vi.fn().mockResolvedValue({}),
      patchOriginCard: vi.fn().mockResolvedValue(undefined),
      deliverReminderOutput: vi.fn().mockResolvedValue({ messageId: 'om_rem_out' }),
    })

    const created = await reminders.create({
      botId: 'rem-close-bot',
      chatId: 'oc_rem_close',
      mentions: [{ openId: 'ou_owner', name: 'Alex' }],
      title: '关闭竞态测试',
      prompt: '检查状态',
      afterSeconds: 1,
    })

    const rejections: unknown[] = []
    const onUnhandled = (err: unknown) => rejections.push(err)
    process.on('unhandledRejection', onUnhandled)
    try {
      const runPromise = reminders.runNow(created.id)
      await started
      reminders.prepareShutdown()
      shutdownController.abort()
      await reminders.stop()
      store.close()

      rejectTurn(new TurnAbortedError('disposed', '本轮执行因服务重载或停机已中断'))
      const result = await runPromise
      await new Promise((r) => setTimeout(r, 20))

      expect(result.id).toBe(created.id)
      expect(result.status).toBe('running')
      expect(rejections).toEqual([])
      expect(logger.error).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', onUnhandled)
      if (store.isOpen) store.close()
    }
  })

  it('creates reminder sessions on host root agents and hands off bound handle ownership to SessionCoordinator without double-disposal on reminders.stop()', async () => {
    const dataDir = makeTempDir()
    const store = new LarkBridgeStore(dataDir)
    store.upsertBot({
      id: 'handoff-bot',
      name: 'HandoffBot',
      larkAppId: 'cli_handoff',
      larkAppSecret: 'sec_handoff',
      defaultWorkingDir: dataDir,
    })

    const disposeSpy = vi.fn(async () => {})
    const pluginCreateSpy = vi.fn()
    const liveAgents = new Map<string, Agent>()
    const rootCreateSpy = vi.fn(async (opts: { sessionId: string }) => {
      const agent = {
        id: opts.sessionId,
        status: 'idle',
        session: { id: opts.sessionId, header: {}, snapshotEvents: () => [] },
        whenIdle: async () => {},
      } as unknown as Agent
      liveAgents.set(opts.sessionId, agent)
      return { agent, dispose: disposeSpy }
    })
    const rootAgents = {
      get: (id: string) => liveAgents.get(String(id)),
      create: rootCreateSpy,
    }
    const fakeCtx = {
      root: {
        get: (name: string) => (name === 'agents' ? rootAgents : undefined),
      },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      get: () => undefined,
      agents: {
        get: (id: string) => liveAgents.get(String(id)),
        create: pluginCreateSpy,
      },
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

    const { SessionCoordinator } = await import('../src/session-coordinator.js')
    const sessions = new SessionCoordinator({
      ctx: fakeCtx,
      dataDir,
      store,
      runtimes,
      workspaces,
      instrumentAgent: vi.fn(),
      disposeReminderHandle: vi.fn(async () => {}),
    })

    let adoptedSessionId = ''
    const reminders = new ProactiveReminderService({
      ctx: fakeCtx,
      store,
      runtimes,
      workspaces,
      runTurn: vi.fn(async () => '请负责人复核当前变更状态'),
      sendOriginCard: vi.fn().mockResolvedValue({}),
      patchOriginCard: vi.fn().mockResolvedValue(undefined),
      deliverReminderOutput: vi.fn(async ({ sessionId }) => {
        adoptedSessionId = sessionId
        const released = reminders.releaseSessionHandle(sessionId)
        if (released) {
          sessions.adoptSessionHandle(sessionId, released)
        }
        return { messageId: 'om_bound_card', deliveredMarkdown: '请负责人复核当前变更状态' }
      }),
    })

    const created = await reminders.create({
      botId: 'handoff-bot',
      chatId: 'oc_handoff_chat',
      mentions: [{ openId: 'ou_owner', name: 'Alex' }],
      title: '提醒句柄移交测试',
      prompt: '检查状态',
      afterSeconds: 1,
    })

    const result = await reminders.runNow(created.id)
    expect(result.resolution).toBe('reminded')
    expect(adoptedSessionId).toBeTruthy()
    expect(rootCreateSpy).toHaveBeenCalledTimes(1)
    expect(pluginCreateSpy).not.toHaveBeenCalled()

    // Stopping ReminderService must NOT dispose the handle already adopted by SessionCoordinator.
    await reminders.stop()
    expect(disposeSpy).not.toHaveBeenCalled()
    expect(sessions.getActor(adoptedSessionId)?.handle).toBeDefined()

    // SessionCoordinator now owns disposal cleanly.
    await sessions.disposeAll({ preserveActiveForHotReload: false })
    expect(disposeSpy).toHaveBeenCalledTimes(1)

    store.close()
  })
})
