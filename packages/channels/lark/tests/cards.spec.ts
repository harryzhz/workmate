import { describe, expect, it } from 'vitest'
import {
  buildApprovalCard,
  buildApprovalStatusCard,
  buildReminderConfirmCard,
  buildReminderNoticeCard,
  buildReminderStatusCard,
  buildReplyCard,
  LarkBotConfigSchema,
  LarkReminderItemSchema,
  sanitizeApprovalReasonForCard,
} from '../src/index.js'

function createBot() {
  return LarkBotConfigSchema.parse({
    id: 'dsh-bot',
    name: 'DSH-Bot',
    larkAppId: 'cli_test',
    larkAppSecret: 'sec_test',
    defaultWorkingDir: '~/workspace',
  })
}

function createReminderItem() {
  return LarkReminderItemSchema.parse({
    id: 'rem-width-1',
    botId: 'dsh-bot',
    title: '跟进发版验证',
    prompt: '检查灰度指标并在正常后同步结果',
    reason: '确认灰度稳定',
    scheduledAt: '2026-11-26T12:00:00+08:00',
    status: 'scheduled',
    createdAtMs: Date.parse('2026-11-26T10:00:00+08:00'),
    updatedAtMs: Date.parse('2026-11-26T10:00:00+08:00'),
    workingDir: '~/workspace',
    mentions: [{ openId: 'ou_owner', name: 'Alex Chen' }],
    ccMentions: [{ openId: 'ou_peer', name: 'Sam' }],
    origin: {
      botId: 'dsh-bot',
      botName: 'DSH-Bot',
      larkAppId: 'cli_test',
      chatType: 'group',
      deliveryMode: 'thread',
      chatId: 'oc_team',
      chatName: '核心研发群',
      replyToMessageId: 'om_root_1',
    },
  })
}

describe('Feishu Card JSON 2.0 width_mode configuration', () => {
  it('sets width_mode=fill and update_multi=true on reply cards without deprecated wide_screen_mode', () => {
    const card = buildReplyCard({
      title: '分析结论',
      markdown: '| 列A | 列B | 列C |\n| --- | --- | --- |\n| 1 | 2 | 3 |',
      bot: createBot(),
      modelLabel: 'demo-model',
      sessionUrl: 'http://127.0.0.1:3880/#session=s1',
    }) as {
      schema: string
      config: Record<string, unknown>
    }

    expect(card.schema).toBe('2.0')
    expect(card.config).toEqual({
      update_multi: true,
      width_mode: 'fill',
    })
    expect(card.config).not.toHaveProperty('wide_screen_mode')
  })

  it('keeps width_mode=default and update_multi=true on compact action and status cards', () => {
    const item = createReminderItem()
    const compactCards = [
      buildApprovalCard({
        approvalId: 'apr-1',
        toolName: 'bash',
        reason: '执行构建检查',
        sessionUrl: 'http://127.0.0.1:3880/#session=s1',
      }),
      buildReminderConfirmCard(item, '2026-11-26 12:00'),
      buildReminderNoticeCard(item, '2026-11-26 12:00'),
      buildReminderStatusCard('已取消提醒', '用户已主动取消该跟进提醒。'),
    ] as Array<{
      schema: string
      config: Record<string, unknown>
    }>

    for (const card of compactCards) {
      expect(card.schema).toBe('2.0')
      expect(card.config).toEqual({
        update_multi: true,
        width_mode: 'default',
      })
      expect(card.config).not.toHaveProperty('wide_screen_mode')
    }
  })

  it('builds interactive approval card with three decisions and redacts secrets/PII in reason', () => {
    const rawReason =
      'Deploy with Bearer secret_abc token=tok_123 sk-1234567890abcd contact user@example.com 13800138000'
    const sanitized = sanitizeApprovalReasonForCard(rawReason)
    expect(sanitized).toContain('Bearer [REDACTED]')
    expect(sanitized).toContain('[REDACTED_SECRET]')
    expect(sanitized).toContain('sk-[REDACTED]')
    expect(sanitized).toContain('[已脱敏邮箱]')
    expect(sanitized).toContain('[已脱敏号码]')
    expect(sanitized).not.toContain('secret_abc')
    expect(sanitized).not.toContain('user@example.com')
    expect(sanitized).not.toContain('13800138000')

    const card = buildApprovalCard({
      approvalId: 'appr_demo_1',
      toolName: 'bash',
      reason: rawReason,
      requesterName: 'Alex Chen',
      timeoutMinutes: 5,
      sessionUrl: 'http://127.0.0.1:3980/#session=s1',
    }) as {
      header: { title: { content: string }; template: string }
      body: { elements: Array<Record<string, unknown>> }
    }

    expect(card.header.template).toBe('orange')
    expect(card.header.title.content).toContain('bash')
    const md = String(card.body.elements[0]?.content ?? '')
    expect(md).toContain('Alex Chen')
    expect(md).toContain('5 分钟')
    expect(md).not.toContain('user@example.com')

    const columns = (card.body.elements[1]?.columns as Array<{ elements: Array<{ value?: Record<string, unknown> }> }>) ?? []
    const decisions = columns.map((c) => c.elements[0]?.value?.decision)
    expect(decisions).toEqual(['allow_once', 'allow_session', 'reject'])

    const approvedStatus = buildApprovalStatusCard({
      toolName: 'bash',
      reason: rawReason,
      status: 'allowed_session',
      operatorLabel: 'Alex Chen',
      resolvedAtText: '12:30:00',
    }) as {
      header: { title: { content: string }; template: string }
      body: { elements: Array<Record<string, unknown>> }
    }
    expect(approvedStatus.header.template).toBe('green')
    expect(approvedStatus.body.elements.some((el) => el.tag === 'column_set')).toBe(false)

    const timedOutStatus = buildApprovalStatusCard({
      toolName: 'bash',
      reason: '执行高危命令',
      status: 'timed_out',
    }) as { header: { template: string } }
    expect(timedOutStatus.header.template).toBe('grey')

    const rejectedStatus = buildApprovalStatusCard({
      toolName: 'bash',
      reason: '执行高危命令',
      status: 'rejected',
      operatorLabel: 'Sam',
    }) as { header: { template: string } }
    expect(rejectedStatus.header.template).toBe('red')
  })
})
