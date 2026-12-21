import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, type ContentBlock, type UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionStore, type SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { ExternalAgent } from '../../runtimes/plugin/src/external-agent.js'
import type { AcpRuntimePool, OpenedPooledSession } from '../../runtimes/plugin/src/runtime/acp-pool.js'
import { createAcpRuntime } from '../../runtimes/plugin/src/runtime/acp-runtime.js'
import { resolveRuntimeSpecs } from '../../runtimes/plugin/src/runtime/config.js'
import { licenseBanner } from '../../runtimes/plugin/tests/fixtures/acp-license.js'
import { DreamingService } from '../src/dreaming-service.js'
import { MemoryService } from '../src/memory-service.js'
import { ProactiveReminderService } from '../src/reminder-service.js'
import type { RuntimeCatalog } from '../src/runtime-catalog.js'
import { ScheduleNotifier } from '../src/schedule-notifier.js'
import { LarkBridgeStore } from '../src/store.js'
import { runTurnAndCollectReply } from '../src/turn-runner.js'
import type { WorkspaceGrouping } from '../src/workspace-grouping.js'

function setupAutomation(failAt = 1) {
  const dataDir = mkdtempSync(join(tmpdir(), 'acp-license-'))
  const ctx = new Context()
  const sessions = new SessionStore(ctx)
  const store = new LarkBridgeStore(dataDir)
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    store.close()
    rmSync(dataDir, { recursive: true, force: true })
  })
  store.upsertBot({
    id: 'demo',
    name: 'Demo',
    enabled: true,
    larkAppId: 'cli_demo',
    larkAppSecret: 'sec_test',
    defaultWorkingDir: dataDir,
    experimental: {
      dreaming: {
        enabled: true,
        minNewSessions: 1,
        maxSessionsPerRun: 0,
        deepConsolidation: true,
        maxRemindersPerRun: 1,
      },
      proactive: { remindersEnabled: true, reminderCreationMode: 'silent' },
    },
  })

  // Script the transport, keeping the real driver, agent, session events and collectors.
  let turns = 0
  const runTurn: OpenedPooledSession['handle']['runTurn'] = async (_prompt, handlers) => {
    const text = ++turns === failAt ? licenseBanner : '没有需要更新的记忆。'
    handlers?.onEvent?.({ type: 'text-delta', text: text.slice(0, 8) })
    handlers?.onEvent?.({ type: 'text-delta', text: text.slice(8) })
    return { text, stopReason: 'end_turn' }
  }
  const spec = resolveRuntimeSpecs([]).find((s) => s.id === 'agy')!
  const runtime = createAcpRuntime(spec, {
    pool: {
      openSession: async () => ({
        appDataDir: dataDir,
        release: async () => {},
        handle: { sessionId: 'demo-acp', isOpen: true, runTurn },
      }),
    } as unknown as AcpRuntimePool,
  })
  const create = createAgentFactory(ctx, sessions, dataDir, runtime)
  ctx.provide('agents')
  ctx.set('agents', { create } as never)
  const host = {
    ctx,
    store,
    dataDir,
    runtimes: {
      resolveAgentLaunch: async () => ({ model: 'demo-model', mountPreset: vi.fn() }),
    } as unknown as RuntimeCatalog,
    workspaces: {
      attachSession: vi.fn(), archiveSession: vi.fn(async () => true),
    } as unknown as WorkspaceGrouping,
    runTurn: (agent: Agent, content: ContentBlock[]) => runTurnAndCollectReply(ctx, agent, content),
  }
  return { host, create, sessions, turns: () => turns }
}

function createAgentFactory(
  ctx: Context,
  sessions: SessionStore,
  dataDir: string,
  runtime: ReturnType<typeof createAcpRuntime>,
) {
  return async ({ sessionId, setup }: CreateAgentOptions) => {
    const session = sessions.create(sessionId, { meta: { cwd: dataDir } })
    const inbox = { 'next-turn': [] as UserMessage[], 'next-step': [] as UserMessage[] }
    const off = ctx.on('session/event', (source, event) => {
      if (source !== session || event.type !== 'agent/inbox/spliced') return
      const { target, start, removedCount, inserted } = event.data
      inbox[target].splice(start, removedCount ?? 0, ...inserted)
    }, { global: true })
    const agent = new ExternalAgent({
      rootCtx: ctx, id: session.id, session, runtime, lastTurn: 0, idleEvictMs: 0,
      options: { provider: runtime.providerId, model: 'demo-model' },
      projections: { inbox: () => inbox, modelSelection: () => ({ lastUsed: null, pending: null }) },
    })
    await setup?.(agent.ctx, agent)
    return {
      agent,
      dispose: async () => {
        off()
        await agent.disposeExternal()
      },
    }
  }
}

function expectOneFailure(store: LarkBridgeStore) {
  expect(store.listEvents(20).filter((e) => e.kind === 'error' || e.kind === 'reply')).toEqual([
    expect.objectContaining({ kind: 'error', summary: expect.stringContaining('valid license') }),
  ])
  expect(store.telemetryRepo.listBotMetricsMap().get('demo')).toMatchObject({ errorTotal: 1, repliedTotal: 0 })
}

describe('ACP license failure through automation consumers', () => {
  it('archives the reminder once without sending business output or scheduling a retry', async () => {
    const { host, turns } = setupAutomation()
    const deliverReminderOutput = vi.fn(async () => ({ messageId: 'om_demo' }))
    const reminders = new ProactiveReminderService({
      ...host, deliverReminderOutput, sendOriginCard: vi.fn(), patchOriginCard: vi.fn(),
    })
    onTestFinished(() => reminders.stop())
    const item = await reminders.create({
      botId: 'demo', userOpenId: 'ou_demo', title: '提醒', prompt: '检查状态', afterSeconds: 300,
    })
    const result = await reminders.runNow(item.id)
    expect(result).toMatchObject({ status: 'archived', resolution: 'error' })
    expect(result.retryCount).toBeUndefined()
    expect(deliverReminderOutput).not.toHaveBeenCalled()
    expect(turns()).toBe(1)
    expectOneFailure(host.store)
  })

  it('delivers just an error notification for a scheduled turn', async () => {
    const { host, create, turns } = setupAutomation()
    const { ctx, store } = host
    const { agent, dispose } = await create({ sessionId: brandString<SessionId>('schedule-demo') })
    onTestFinished(dispose)
    // The optional schedule plugin extends DSH's source types at runtime.
    const message = createUserMessage({
      source: { kind: 'schedule' } as unknown as UserMessage['source'],
      content: [{ type: 'text', text: '检查状态' }],
    })
    ctx.provide('schedule')
    ctx.set('schedule', {
      catalog: async () => [{
        id: 'scheduled', title: '检查', kind: 'cron', target: { kind: 'new' },
        involvedSessionIds: [agent.id], lastDelivery: { messageId: message.id },
      }],
      view: async () => ({ code: 'schedule_not_found' }),
    })
    store.upsertScheduleBinding({
      scheduleId: 'scheduled', enabled: true, deliveryMode: 'chat', notifyOn: 'non_empty',
      targets: [{ botId: 'demo', chatId: 'oc_demo' }], updatedAtMs: Date.now(),
    })
    const sendScheduleMessage = vi.fn(async () => undefined)
    const notifier = new ScheduleNotifier({ ...host, sendScheduleMessage })
    notifier.start()
    onTestFinished(() => notifier.stop())
    agent.followup(message)
    await agent.whenIdle()
    await vi.waitFor(() => expect(sendScheduleMessage).toHaveBeenCalledTimes(1))
    expect(sendScheduleMessage).toHaveBeenCalledWith(expect.objectContaining({ isError: true }))
    expect(turns()).toBe(1)
    expectOneFailure(store)
  })

  it('allows a successful Dreaming run with no memory changes', async () => {
    const { host, turns } = setupAutomation(0)
    const memory = new MemoryService(host.dataDir, host.store)
    const dreaming = new DreamingService({ ...host, memory })
    onTestFinished(() => dreaming.stop())
    const state = await dreaming.runForBot('demo', { force: true })
    expect(turns()).toBeGreaterThan(0)
    expect(state.status).toBe('succeeded')
    expect(memory.countActiveForBot('demo')).toBe(0)
  })

  it.each([
    { failAt: 1, processed: 0, completed: [] },
    { failAt: 2, processed: 15, completed: ['ingest'] },
    { failAt: 3, processed: 16, completed: ['ingest', 'ingest'] },
    { failAt: 4, processed: 16, completed: ['ingest', 'ingest', 'deep_consolidate'] },
  ])('retains only committed Dreaming progress when turn $failAt fails', async ({ failAt, processed, completed }) => {
    const { host, sessions, turns } = setupAutomation(failAt)
    const { store, dataDir } = host
    const ids = Array.from({ length: 16 }, (_, i) => brandString<SessionId>(`input-${i}`))
    for (const [i, sessionId] of ids.entries()) {
      const s = sessions.create(sessionId, { meta: { cwd: dataDir } })
      if (i === 15) {
        const previous = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '已处理' }] })
        s.append('user/message', previous, { surfaceOp: 'append' })
        store.upsertDreamSessionWatermarks([{
          botId: 'demo', sessionId, lastActivityMs: i + 1, lastEventSeq: 0, updatedAtMs: 1,
        }])
      }
      const msg = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: `检查项目 ${i}` }] })
      s.append('user/message', msg, { surfaceOp: 'append' })
      store.upsertManagedSession({
        sessionId, botId: 'demo', chatId: 'oc_demo', trigger: 'mention', createdAtMs: i + 1, lastActivityMs: i + 2,
      })
    }
    const memory = new MemoryService(dataDir, store)
    // Stage 2 requires existing memory even when the ingest turns legitimately made no changes.
    memory.upsert({ botId: 'demo', type: 'feedback', title: '示例约定', content: '回答请简洁。', scope: 'bot' })
    const dreaming = new DreamingService({ ...host, memory })
    onTestFinished(() => dreaming.stop())
    const state = await dreaming.runForBot('demo', { force: true })
    expect(state.status).toBe('failed')
    expect(turns()).toBe(failAt)
    expect(state.lastSummary).toContain('valid license')
    expect(state.processedSessionIds.slice().sort()).toEqual(ids.slice(0, processed).sort())
    const watermarks = store.listDreamSessionWatermarks('demo')
    const last = watermarks.find((w) => w.sessionId === ids[15])
    expect(last?.lastEventSeq).toBe(processed === 16 ? 1 : 0)
    expect(watermarks.filter((w) => w !== last).map((w) => w.sessionId).sort())
      .toEqual(ids.slice(0, Math.min(processed, 15)).sort())
    expect(store.listEvents(20).filter((event) => event.kind === 'error')).toHaveLength(1)
    expect(state.proactiveStats?.stageSessions?.map((s) => s.stage) ?? []).toEqual(completed)
    expect(state.proactiveStats).toMatchObject({
      deepConsolidated: failAt === 4, openLoopsAudited: false, backlogRemaining: 16 - processed,
    })
    expect(store.listDreamSessions('demo')).toEqual([
      expect.objectContaining({ status: 'failed', outcome: 'failed', processedCount: processed }),
    ])
  })
})
