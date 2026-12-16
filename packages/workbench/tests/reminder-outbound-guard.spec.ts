import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@deepseek-ai/dsh-session')>()
  return {
    ...actual,
    appendPluginRecord: vi.fn(),
  }
})

import { AgentToolFacade } from '../src/agent-tool-facade.js'
import { ProactiveReminderService } from '../src/reminder-service.js'
import type { RuntimeCatalog } from '../src/runtime-catalog.js'
import { LarkBridgeStore } from '../src/store.js'
import type { WorkspaceGrouping } from '../src/workspace-grouping.js'

const tempDirs: string[] = []
const openStores: LarkBridgeStore[] = []
const activeServices: ProactiveReminderService[] = []

afterEach(async () => {
  while (activeServices.length > 0) {
    await activeServices.pop()!.stop()
  }
  while (openStores.length > 0) {
    const store = openStores.pop()
    if (store?.isOpen) store.close()
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeTempDir(prefix = 'workmate-rem-outbound-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

describe('AgentToolFacade.deliverReminderOutput immediate outboundSent guard', () => {
  it('blocks duplicate transient retry when group sendReply succeeds before replaceRouteBinding throws a transient error', async () => {
    const dataDir = makeTempDir()
    const workDir = makeTempDir()
    const store = new LarkBridgeStore(dataDir)
    openStores.push(store)

    store.upsertBot({
      id: 'guard-bot',
      name: 'GuardBot',
      enabled: true,
      larkAppId: 'cli_guard_app',
      larkAppSecret: 'sec_test',
      defaultWorkingDir: workDir,
      experimental: {
        proactive: { remindersEnabled: true, reminderCreationMode: 'silent' },
      },
    })
    store.upsertGroup({
      botId: 'guard-bot',
      chatId: 'oc_guard_group',
      chatName: '提醒防重测试群',
      enabled: true,
    })

    const sendReplySpy = vi.fn(async () => ({
      messageId: 'om_delivered_card',
      threadId: 'omt_delivered_thread',
    }))
    const sendProactiveSpy = vi.fn(async () => ({
      messageId: 'om_delivered_p2p',
    }))
    let replaceRouteBindingImpl: () => Promise<void> = async () => {
      throw new Error('503 Service Unavailable during route binding persistence')
    }

    const disposeSpies = new Map<string, ReturnType<typeof vi.fn>>()
    const fakeCtx = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      agents: {
        create: vi.fn(
          async ({
            sessionId,
            setup,
          }: {
            sessionId: string
            setup?: (c: unknown, a: unknown) => void
          }) => {
            const agent = {
              session: { id: sessionId, header: { cwd: workDir, agentPreset: 'codex' } },
            }
            setup?.({}, agent)
            const dispose = vi.fn(async () => {})
            disposeSpies.set(sessionId, dispose)
            return {
              agent,
              dispose,
            }
          },
        ),
      },
      get: () => undefined,
    } as unknown as Context

    const runtimes = {
      resolveAgentLaunch: vi.fn(async () => ({
        provider: 'mock-provider',
        model: 'mock-model',
        mountPreset: vi.fn(async () => {}),
      })),
    } as unknown as RuntimeCatalog

    let facade!: AgentToolFacade
    const reminders = new ProactiveReminderService({
      ctx: fakeCtx,
      store,
      runtimes,
      workspaces: {
        attachSession: vi.fn(async () => {}),
        archiveSession: vi.fn(async () => true),
      } as unknown as WorkspaceGrouping,
      runTurn: vi.fn(async () => '请核对当前发布状态'),
      sendOriginCard: vi.fn(async () => ({ messageId: 'om_origin_card' })),
      patchOriginCard: vi.fn(async () => {}),
      deliverReminderOutput: (input) => facade.deliverReminderOutput(input),
    })
    activeServices.push(reminders)

    facade = new AgentToolFacade({
      ctx: fakeCtx,
      store,
      connections: {
        listBotStatuses: () => [
          {
            botId: 'guard-bot',
            larkAppId: 'cli_guard_app',
            name: 'GuardBot',
            enabled: true,
            connected: true,
            activeBindings: 0,
          },
        ],
        transportFor: () => ({
          sendReply: sendReplySpy,
          sendProactiveMessage: sendProactiveSpy,
        }),
      } as never,
      sessions: {
        replaceRouteBinding: vi.fn(() => replaceRouteBindingImpl()),
        adoptSessionHandle: vi.fn(),
      } as never,
      inbound: { getExecutingTurnContext: () => undefined } as never,
      getSchedules: () => ({}) as never,
      getReminders: () => reminders,
      sessionWebUrl: (sid) => `http://127.0.0.1:3980/#session=${sid}`,
    })

    // 1. Group reminder: sendReply succeeds, then replaceRouteBinding throws transient 503 -> MUST NOT retry
    const groupItem = await reminders.create({
      botId: 'guard-bot',
      chatId: 'oc_guard_group',
      replyToMessageId: 'om_thread_root_1',
      title: '群聊投递后绑定失败防重测试',
      prompt: '检查进展',
      mentions: [{ openId: 'ou_owner_alex', name: 'Alex' }],
      afterSeconds: 300,
    })

    const groupResult = await reminders.runNow(groupItem.id)
    expect(sendReplySpy).toHaveBeenCalledTimes(1)
    expect(groupResult).toMatchObject({
      status: 'archived',
      resolution: 'error',
    })
    expect(groupResult.retryCount).toBeUndefined()
    expect(groupResult.lastSessionId).toBeTruthy()
    expect(disposeSpies.get(groupResult.lastSessionId!)).toHaveBeenCalledTimes(1)
    expect(reminders.releaseSessionHandle(groupResult.lastSessionId!)).toBeUndefined()
    expect(store.telemetryRepo.listBotMetricsMap().get('guard-bot')?.errorTotal).toBe(1)
    expect(
      store
        .listEvents(10)
        .some((e) => e.kind === 'error' && e.summary.includes('群聊投递后绑定失败防重测试')),
    ).toBe(true)

    // 2. Pre-send transient error: sendReply itself throws 503 before delivery -> still reschedules once
    sendReplySpy.mockImplementationOnce(async () => {
      throw new Error('503 Service Unavailable before card send')
    })
    replaceRouteBindingImpl = async () => {}

    const preSendItem = await reminders.create({
      botId: 'guard-bot',
      chatId: 'oc_guard_group',
      replyToMessageId: 'om_thread_root_2',
      title: '外发前瞬时失败正常重试测试',
      prompt: '检查进展',
      mentions: [{ openId: 'ou_owner_alex', name: 'Alex' }],
      afterSeconds: 300,
    })

    const preSendResult = await reminders.runNow(preSendItem.id)
    expect(preSendResult).toMatchObject({
      status: 'scheduled',
      retryCount: 1,
    })
    expect(disposeSpies.get(preSendResult.lastSessionId!)).toHaveBeenCalledTimes(1)
    expect(store.telemetryRepo.listBotMetricsMap().get('guard-bot')?.errorTotal).toBe(1)

    // 3. P2P reminder: sendProactiveMessage marks session outboundSent immediately and retains handle until idle sweep
    const markSpy = vi.spyOn(reminders, 'markSessionOutboundSent')
    const p2pItem = await reminders.create({
      botId: 'guard-bot',
      userOpenId: 'ou_p2p_user',
      title: '私聊投递即时标记测试',
      prompt: '检查进展',
      afterSeconds: 300,
    })

    const p2pResult = await reminders.runNow(p2pItem.id)
    expect(sendProactiveSpy).toHaveBeenCalledTimes(1)
    expect(p2pResult).toMatchObject({
      status: 'archived',
      resolution: 'reminded',
    })
    expect(markSpy).toHaveBeenCalledWith(p2pResult.lastSessionId)
    expect(disposeSpies.get(p2pResult.lastSessionId!)).not.toHaveBeenCalled()
  })
})
