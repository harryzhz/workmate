import { describe, expect, it } from 'vitest'
import {
  CARD_ACTION_TRIGGER_CALLBACK,
  attachCardCallbackGuideIfNeeded,
  buildApprovalCard,
  buildApprovalStatusCard,
  buildAskUserCard,
  buildAskUserStatusCard,
  buildCardCallbackGuideMarkdown,
  buildDefaultNewBotSettings,
  buildOpenPlatformCallbackUrl,
  buildReminderConfirmCard,
  buildReminderNoticeCard,
  buildReminderStatusCard,
  buildReplyCard,
  createReadyCardCallbackStatus,
  createUnknownCardCallbackStatus,
  evaluateCardCallbackFromAppInfo,
  evaluateCardCallbackFromConsole,
  hasInteractiveCallbackElements,
} from '../src/index.js'

const TEST_APP_ID = 'cli_demo_cb_001'

function makeBaseBot() {
  return {
    ...buildDefaultNewBotSettings(),
    id: 'bot-demo',
    name: 'DemoBot',
    larkAppId: TEST_APP_ID,
    larkAppSecret: 'mock_secret',
    defaultWorkingDir: '/tmp',
  }
}

describe('card-callback-guide', () => {
  it('builds direct Open Platform callback deep links for default and tenant origins', () => {
    expect(buildOpenPlatformCallbackUrl(TEST_APP_ID)).toBe(
      `https://open.feishu.cn/app/${TEST_APP_ID}/event?tab=callback`,
    )
    expect(buildOpenPlatformCallbackUrl(TEST_APP_ID, 'https://open.larkoffice.com/')).toBe(
      `https://open.larkoffice.com/app/${TEST_APP_ID}/event?tab=callback`,
    )
    expect(buildOpenPlatformCallbackUrl(TEST_APP_ID, 'http://insecure.example.com')).toBe(
      `https://open.feishu.cn/app/${TEST_APP_ID}/event?tab=callback`,
    )
    expect(buildOpenPlatformCallbackUrl('')).toBe('https://open.feishu.cn/app')
  })

  it('evaluates callback readiness accurately from application/v6 and console payloads', () => {
    const ready = evaluateCardCallbackFromAppInfo({
      larkAppId: TEST_APP_ID,
      callbackInfo: {
        callback_type: 'websocket',
        subscribed_callbacks: [CARD_ACTION_TRIGGER_CALLBACK],
      },
      createSource: 'developer_console',
    })
    expect(ready.status).toBe('ready')
    expect(ready.callbackType).toBe('websocket')
    expect(ready.createSource).toBe('developer_console')

    const missingEmpty = evaluateCardCallbackFromAppInfo({
      larkAppId: TEST_APP_ID,
      createSource: 'developer_console',
    })
    expect(missingEmpty.status).toBe('missing')
    expect(missingEmpty.callbackType).toBe('none')

    const missingWebhook = evaluateCardCallbackFromAppInfo({
      larkAppId: TEST_APP_ID,
      callbackInfo: {
        callback_type: 'webhook',
        request_url: 'https://example.com/hook',
        subscribed_callbacks: [CARD_ACTION_TRIGGER_CALLBACK],
      },
    })
    expect(missingWebhook.status).toBe('missing')
    expect(missingWebhook.callbackType).toBe('webhook')
    expect(missingWebhook.hasCustomWebhookUrl).toBe(true)

    const consoleReady = evaluateCardCallbackFromConsole({
      larkAppId: TEST_APP_ID,
      consoleOrigin: 'https://open.larkoffice.com',
      callbackMode: 4,
      callbacks: [CARD_ACTION_TRIGGER_CALLBACK],
    })
    expect(consoleReady.status).toBe('ready')
    expect(consoleReady.consoleUrl).toBe(
      `https://open.larkoffice.com/app/${TEST_APP_ID}/event?tab=callback`,
    )

    const consoleWebhook = evaluateCardCallbackFromConsole({
      larkAppId: TEST_APP_ID,
      callbackMode: 1,
      verificationUrl: 'https://example.com/cb',
      callbacks: [],
    })
    expect(consoleWebhook.status).toBe('missing')
    expect(consoleWebhook.callbackType).toBe('webhook')
    expect(consoleWebhook.hasCustomWebhookUrl).toBe(true)

    const upgraded = createReadyCardCallbackStatus(TEST_APP_ID, missingEmpty)
    expect(upgraded.status).toBe('ready')
    expect(upgraded.subscribedCallbacks).toContain(CARD_ACTION_TRIGGER_CALLBACK)
  })

  it('detects interactive callback elements across all four built-in interactive cards and excludes non-callback cards', () => {
    const approvalCard = buildApprovalCard({
      approvalId: 'appr_1',
      toolName: 'bash',
      reason: 'run build',
      sessionUrl: 'https://workmate.local/session/s1',
    })
    const askQuickCard = buildAskUserCard({
      questionId: 'ask_1',
      questions: [{ id: 'q1', question: '选择分支', options: [{ label: 'main' }, { label: 'dev' }] }],
      sessionUrl: 'https://workmate.local/session/s1',
    })
    const askFormCard = buildAskUserCard({
      questionId: 'ask_2',
      questions: [{ id: 'q1', question: '输入目标环境' }],
    })
    const reminderConfirm = buildReminderConfirmCard(
      { id: 'rem_1', title: '发版复查', scheduledAt: Date.now() + 60_000, prompt: 'check' },
      '明天 10:00',
    )
    const reminderNotice = buildReminderNoticeCard(
      { id: 'rem_2', title: '跟进 PR' },
      '明天 11:00',
    )

    expect(hasInteractiveCallbackElements(approvalCard)).toBe(true)
    expect(hasInteractiveCallbackElements(askQuickCard)).toBe(true)
    expect(hasInteractiveCallbackElements(askFormCard)).toBe(true)
    expect(hasInteractiveCallbackElements(reminderConfirm)).toBe(true)
    expect(hasInteractiveCallbackElements(reminderNotice)).toBe(true)

    // Non-callback cards must return false
    expect(
      hasInteractiveCallbackElements(
        buildReplyCard({ markdown: '普通回复内容', bot: makeBaseBot() }),
      ),
    ).toBe(false)
    expect(
      hasInteractiveCallbackElements(
        buildApprovalStatusCard({ toolName: 'bash', reason: 'done', status: 'allowed_once' }),
      ),
    ).toBe(false)
    expect(
      hasInteractiveCallbackElements(
        buildAskUserStatusCard({
          questions: [{ id: 'q1', question: '选择分支' }],
          status: 'answered',
        }),
      ),
    ).toBe(false)
    expect(
      hasInteractiveCallbackElements(
        buildReminderStatusCard('已取消提醒', '用户取消'),
      ),
    ).toBe(false)

    // Pure URL button without callback value/behavior must NOT trigger warning
    expect(
      hasInteractiveCallbackElements({
        schema: '2.0',
        body: {
          elements: [
            {
              tag: 'button',
              text: { tag: 'plain_text', content: '打开网页' },
              behaviors: [{ type: 'open_url', default_url: 'https://example.com' }],
            },
          ],
        },
      }),
    ).toBe(false)

    // Schema 1.0 card with callback button must return true
    expect(
      hasInteractiveCallbackElements({
        elements: [
          {
            tag: 'action',
            actions: [
              {
                tag: 'button',
                text: { tag: 'plain_text', content: '确认' },
                value: { action: 'ok' },
              },
            ],
          },
        ],
      }),
    ).toBe(true)
  })

  it('attaches unified callback configuration guidance immutably and idempotently only when missing', () => {
    const missing = evaluateCardCallbackFromAppInfo({
      larkAppId: TEST_APP_ID,
      consoleOrigin: 'https://open.larkoffice.com',
      callbackInfo: { callback_type: 'webhook', request_url: 'https://example.com/hook' },
      createSource: 'bot_builder',
    })
    const missingWithReason = {
      ...missing,
      autoSyncAttempted: true,
      autoSyncError: '存在审核中版本，token=secret123456 暂不可发布',
    }
    const approvalCard = buildApprovalCard({
      approvalId: 'appr_2',
      toolName: 'bash',
      reason: 'workmate memory list',
      sessionUrl: 'https://workmate.local/session/s1',
    })
    const origLen = ((approvalCard.body as { elements: unknown[] }).elements).length

    // Ready & unknown leave card untouched
    expect(
      attachCardCallbackGuideIfNeeded(approvalCard, {
        larkAppId: TEST_APP_ID,
        callbackStatus: createReadyCardCallbackStatus(TEST_APP_ID),
      }),
    ).toBe(approvalCard)
    expect(
      attachCardCallbackGuideIfNeeded(approvalCard, {
        larkAppId: TEST_APP_ID,
        callbackStatus: createUnknownCardCallbackStatus(TEST_APP_ID),
      }),
    ).toBe(approvalCard)

    // Missing attaches guide immutably
    const enriched = attachCardCallbackGuideIfNeeded(approvalCard, {
      larkAppId: TEST_APP_ID,
      callbackStatus: missingWithReason,
    })
    expect(enriched).not.toBe(approvalCard)
    expect(((approvalCard.body as { elements: unknown[] }).elements).length).toBe(origLen)

    const serialized = JSON.stringify(enriched)
    expect(serialized).toContain(`https://open.larkoffice.com/app/${TEST_APP_ID}/event?tab=callback`)
    expect(serialized).toContain('card.action.trigger')
    expect(serialized).toContain('使用长连接接收回调')
    expect(serialized).toContain('版本管理与发布')
    expect(serialized).toContain('应用不存在')
    expect(serialized).toContain('在 WorkMate 查看上下文')
    expect(serialized).toContain('bot_builder')
    expect(serialized).toContain('[REDACTED_SECRET]')
    expect(serialized).not.toContain('secret123456')

    // Idempotent second call returns identical reference
    const again = attachCardCallbackGuideIfNeeded(enriched, {
      larkAppId: TEST_APP_ID,
      callbackStatus: missingWithReason,
    })
    expect(again).toBe(enriched)

    // Schema 1.0 custom interactive card is also supported
    const v1Card = {
      elements: [
        {
          tag: 'action',
          actions: [{ tag: 'button', text: { tag: 'plain_text', content: '同意' }, value: { ok: 1 } }],
        },
      ],
    }
    const enrichedV1 = attachCardCallbackGuideIfNeeded(v1Card, {
      larkAppId: TEST_APP_ID,
      callbackStatus: missing,
    })
    expect(JSON.stringify(enrichedV1)).toContain('lark_md')
    expect(JSON.stringify(enrichedV1)).toContain(
      `https://open.larkoffice.com/app/${TEST_APP_ID}/event?tab=callback`,
    )
  })

  it('generates console fallback hint when card has no WorkMate session link', () => {
    const md = buildCardCallbackGuideMarkdown({
      larkAppId: TEST_APP_ID,
      callbackStatus: evaluateCardCallbackFromAppInfo({ larkAppId: TEST_APP_ID }),
      hasWorkmateFallback: false,
    })
    expect(md).toContain('WorkMate 控制台')
    expect(md).not.toContain('点击「在 WorkMate 查看上下文」')
  })
})
