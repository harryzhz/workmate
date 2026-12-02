import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import {
  buildApprovalCard,
  buildApprovalStatusCard,
  buildAskUserCard,
  buildReminderConfirmCard,
  buildReminderNoticeCard,
  createReadyCardCallbackStatus,
  evaluateCardCallbackFromAppInfo,
  type LarkCardCallbackStatus,
} from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AgentToolFacade,
  LarkBridgeManager,
  LarkBridgeStore,
  buildDiagnosticAlerts,
  dispatchLarkApiRequest,
} from '../src/index.js'

const tempDirs: string[] = []
const openStores: LarkBridgeStore[] = []
const activeManagers: LarkBridgeManager[] = []

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'wm-cb-fallback-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (activeManagers.length > 0) {
    await activeManagers.pop()?.stop().catch(() => {})
  }
  while (openStores.length > 0) {
    openStores.pop()?.close()
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('unified interactive card callback fallback, alerts & sync-events API', () => {
  it('attaches callback guide to all interactive cards when callback is missing and skips ready/non-interactive cards', async () => {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    openStores.push(store)
    const bot = store.upsertBot({
      id: 'bot_cb_test',
      name: 'CallbackTestBot',
      larkAppId: 'cli_cb_test_1',
      larkAppSecret: 'mock_secret',
      defaultWorkingDir: dir,
    })

    const sentCards: Array<Record<string, unknown>> = []
    let currentCallbackStatus: LarkCardCallbackStatus = evaluateCardCallbackFromAppInfo({
      larkAppId: bot.larkAppId,
      consoleOrigin: 'https://open.larkoffice.com',
    })

    const fakeTransport = {
      sendReply: vi.fn(async (opts: { card?: Record<string, unknown> }) => {
        if (opts.card) sentCards.push(opts.card)
        return { messageId: `om_sent_${sentCards.length}` }
      }),
      sendProactiveMessage: vi.fn(async (opts: { msgType: string; content: string }) => {
        if (opts.msgType === 'interactive') {
          sentCards.push(JSON.parse(opts.content) as Record<string, unknown>)
        }
        return { messageId: `om_sent_${sentCards.length}` }
      }),
      patchMessageCard: vi.fn(async () => {}),
    }

    const facade = new AgentToolFacade({
      ctx: { logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } } as unknown as Context,
      store,
      connections: {
        listBotStatuses: () => [],
        transportFor: () => fakeTransport,
        getTransport: () => fakeTransport,
        getCardCallbackStatus: () => currentCallbackStatus,
        ensureFreshCardCallbackStatus: async () => currentCallbackStatus,
      } as unknown as ConstructorParameters<typeof AgentToolFacade>[0]['connections'],
      sessions: {} as unknown as ConstructorParameters<typeof AgentToolFacade>[0]['sessions'],
      inbound: {} as unknown as ConstructorParameters<typeof AgentToolFacade>[0]['inbound'],
      getSchedules: () => ({}) as ReturnType<ConstructorParameters<typeof AgentToolFacade>[0]['getSchedules']>,
      getReminders: () => ({}) as ReturnType<ConstructorParameters<typeof AgentToolFacade>[0]['getReminders']>,
      sessionWebUrl: (sid: string) => `https://workmate.local/session/${sid}`,
    })

    const origin = {
      botId: bot.id,
      chatType: 'group' as const,
      chatId: 'oc_demo_group',
      deliveryMode: 'thread' as const,
      replyToMessageId: 'om_root_1',
    }

    // 1. All four built-in interactive cards receive the unified callback guide when missing
    await facade.sendOriginCard(
      origin,
      buildApprovalCard({
        approvalId: 'appr_1',
        toolName: 'bash',
        reason: 'git push',
        sessionUrl: 'https://workmate.local/session/s1',
      }),
    )
    await facade.sendOriginCard(
      origin,
      buildAskUserCard({
        questionId: 'ask_1',
        questions: [{ id: 'q1', question: '确认发布？', options: [{ label: '确认' }, { label: '取消' }] }],
        sessionUrl: 'https://workmate.local/session/s1',
      }),
    )
    await facade.sendOriginCard(
      origin,
      buildReminderConfirmCard(
        { id: 'rem_1', title: '核对发版', scheduledAt: Date.now() + 60_000, prompt: 'check' },
        '今天 18:00',
      ),
    )
    await facade.sendOriginCard(
      origin,
      buildReminderNoticeCard({ id: 'rem_2', title: '跟进 PR' }, '明天 10:00'),
    )
    // Custom interactive card via agentSend({ card })
    await facade.agentSend({
      botId: bot.id,
      chatId: 'oc_demo_group',
      card: {
        schema: '2.0',
        body: {
          elements: [
            {
              tag: 'button',
              text: { tag: 'plain_text', content: '点我' },
              value: { kind: 'custom_click' },
            },
          ],
        },
      },
    })

    expect(sentCards).toHaveLength(5)
    for (const card of sentCards) {
      const text = JSON.stringify(card)
      expect(text).toContain('当前应用尚未生效卡片回调')
      expect(text).toContain('https://open.larkoffice.com/app/cli_cb_test_1/event?tab=callback')
      expect(text).toContain('card.action.trigger')
    }
    // Approval & AskUser cards with WorkMate link mention the console fallback
    expect(JSON.stringify(sentCards[0])).toContain('在 WorkMate 查看上下文')
    expect(JSON.stringify(sentCards[1])).toContain('在 WorkMate 查看上下文')

    // 2. Non-interactive status card never receives callback warning even while missing
    sentCards.length = 0
    await facade.sendOriginCard(
      origin,
      buildApprovalStatusCard({ toolName: 'bash', reason: 'git push', status: 'allowed_once' }),
    )
    expect(sentCards).toHaveLength(1)
    expect(JSON.stringify(sentCards[0])).not.toContain('当前应用尚未生效卡片回调')

    // 3. Once callback status becomes ready, interactive cards are sent cleanly without warning
    currentCallbackStatus = createReadyCardCallbackStatus(bot.larkAppId, currentCallbackStatus)
    sentCards.length = 0
    await facade.sendOriginCard(
      origin,
      buildApprovalCard({ approvalId: 'appr_2', toolName: 'bash', reason: 'ls' }),
    )
    expect(sentCards).toHaveLength(1)
    expect(JSON.stringify(sentCards[0])).not.toContain('当前应用尚未生效卡片回调')
  })

  it('emits card_callback_missing diagnostic alert with direct actionUrl only for enabled missing bots', () => {
    const missing = evaluateCardCallbackFromAppInfo({
      larkAppId: 'cli_diag_1',
      consoleOrigin: 'https://open.larkoffice.com',
    })
    const ready = createReadyCardCallbackStatus('cli_diag_2')
    const alerts = buildDiagnosticAlerts({
      integrity: { ok: true, foreignKeyErrors: 0, messages: [] },
      splitBrainAlerts: [],
      botStatuses: [
        {
          botId: 'b1',
          larkAppId: 'cli_diag_1',
          name: 'MissingBot',
          enabled: true,
          connected: true,
          activeBindings: 0,
          cardCallback: missing,
        },
        {
          botId: 'b2',
          larkAppId: 'cli_diag_2',
          name: 'ReadyBot',
          enabled: true,
          connected: true,
          activeBindings: 0,
          cardCallback: ready,
        },
        {
          botId: 'b3',
          larkAppId: 'cli_diag_3',
          name: 'DisabledBot',
          enabled: false,
          connected: false,
          activeBindings: 0,
          cardCallback: missing,
        },
      ],
    })

    const cbAlerts = alerts.filter((a) => a.code === 'card_callback_missing')
    expect(cbAlerts).toHaveLength(1)
    expect(cbAlerts[0]).toMatchObject({
      botId: 'b1',
      severity: 'warning',
      actionUrl: 'https://open.larkoffice.com/app/cli_diag_1/event?tab=callback',
    })
    expect(cbAlerts[0]?.title).toContain('MissingBot')
  })

  it('enforces console_admin auth on POST /bots/:botId/sync-events and returns structured sync result', async () => {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    openStores.push(store)
    store.upsertBot({
      id: 'bot_sync_api',
      name: 'SyncApiBot',
      enabled: false,
      larkAppId: 'cli_sync_api_1',
      larkAppSecret: 'mock_secret',
      defaultWorkingDir: dir,
    })

    const fakeCtx = {
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
      sessions: { get: () => undefined },
      llm: { listProviders: () => [] },
      on: () => () => {},
      get: () => undefined,
      provide: () => {},
    } as unknown as Context

    const manager = new LarkBridgeManager(
      fakeCtx,
      { dataDir: dir, publicBaseUrl: 'http://127.0.0.1:3880', idleSweepIntervalMs: 0, maxAuditEvents: 50 },
      store,
    )
    activeManagers.push(manager)

    const syncSpy = vi.spyOn(manager.platform, 'syncAppBaselineEvents').mockResolvedValue({
      synced: true,
      addedEvents: [],
      addedCallbacks: ['card.action.trigger'],
      callbackReady: true,
      callbackModeSwitched: true,
      consoleCallbackUrl: 'https://open.feishu.cn/app/cli_sync_api_1/event?tab=callback',
      version: '1.0.4',
    })

    // Unauthenticated / non-owner denied (fail-closed)
    const denied = await dispatchLarkApiRequest(fakeCtx, manager, {
      method: 'POST',
      path: '/bots/bot_sync_api/sync-events',
      body: { callbacksOnly: true },
      isCliAuthenticated: false,
      principalKind: 'viewer',
    })
    expect(denied.status).toBe(403)
    expect(syncSpy).not.toHaveBeenCalled()

    // Owner succeeds and forwards callbacksOnly
    const allowed = await dispatchLarkApiRequest(fakeCtx, manager, {
      method: 'POST',
      path: '/bots/bot_sync_api/sync-events',
      body: { callbacksOnly: true },
      isCliAuthenticated: false,
      principalKind: 'owner',
    })
    expect(allowed.status).toBe(200)
    expect(syncSpy).toHaveBeenCalledWith('cli_sync_api_1', { callbacksOnly: true })
    expect(allowed.payload).toMatchObject({
      ok: true,
      result: {
        synced: true,
        callbackReady: true,
        version: '1.0.4',
      },
      cardCallback: {
        status: 'ready',
      },
    })
  })
})
