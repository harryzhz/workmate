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
  redactSecretsAndPii,
  redactSecretsAndPiiPreservingWhitespace,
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

  it('renders Card 2.0 footer with hr divider, notation text_size, grey font labels, and clickable link', () => {
    const bot = createBot()
    const card = buildReplyCard({
      markdown: '正文内容',
      bot,
      modelLabel: 'Codex (ark-proxy) · GPT-6.1-Sol (xhigh)',
      sessionUrl: 'http://127.0.0.1:3980/#session=s1',
    }) as {
      body: { elements: Array<{ tag: string; text_size?: string; content?: string }> }
    }

    expect(card.body.elements).toHaveLength(3)
    expect(card.body.elements[1]).toEqual({ tag: 'hr' })
    expect(card.body.elements[2]).toEqual({
      tag: 'markdown',
      text_size: 'notation',
      content:
        "<font color='grey'>AI 可能出错，请谨慎判断结果~ · Codex (ark-proxy) · GPT-6.1-Sol (xhigh) · </font>[在 WorkMate 接管会话](http://127.0.0.1:3980/#session=s1)",
    })

    // Labels only (no trailing separator) + escapes angle brackets & newlines safely
    const labelsOnly = buildReplyCard({
      markdown: '正文',
      bot: {
        ...bot,
        dshSessionLinkInCard: false,
        signature: '第一行\n第二行 </font>',
      },
      modelLabel: 'DemoModel',
    }) as { body: { elements: Array<{ tag: string; text_size?: string; content?: string }> } }
    expect(labelsOnly.body.elements[2]).toEqual({
      tag: 'markdown',
      text_size: 'notation',
      content: "<font color='grey'>第一行 第二行 &lt;/font&gt; · DemoModel</font>",
    })

    // Link only (no empty <font> wrapper)
    const linkOnly = buildReplyCard({
      markdown: '正文',
      bot: { ...bot, replyFooterEnabled: false, dshSessionLinkInCard: true },
      sessionUrl: 'http://127.0.0.1:3980/#session=s2',
    }) as { body: { elements: Array<{ tag: string; text_size?: string; content?: string }> } }
    expect(linkOnly.body.elements[2]).toEqual({
      tag: 'markdown',
      text_size: 'notation',
      content: '[在 WorkMate 接管会话](http://127.0.0.1:3980/#session=s2)',
    })

    // All footer items disabled -> no divider or footer element
    const noFooter = buildReplyCard({
      markdown: '正文',
      bot: { ...bot, replyFooterEnabled: false, dshSessionLinkInCard: false },
      modelLabel: 'DemoModel',
      sessionUrl: 'http://127.0.0.1:3980/#session=s3',
    }) as { body: { elements: Array<{ tag: string }> } }
    expect(noFooter.body.elements).toHaveLength(1)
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

    // Protected tools set allowSessionGrant: false -> hides "本会话允许" button
    const restrictedCard = buildApprovalCard({
      approvalId: 'appr_protected',
      toolName: 'console-admin:delete-bot',
      reason: '删除数字伙伴',
      allowSessionGrant: false,
    }) as {
      body: { elements: Array<Record<string, unknown>> }
    }
    const restrictedCols =
      (restrictedCard.body.elements[1]?.columns as Array<{
        elements: Array<{ value?: Record<string, unknown> }>
      }>) ?? []
    expect(restrictedCols.map((c) => c.elements[0]?.value?.decision)).toEqual([
      'allow_once',
      'reject',
    ])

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

  it('preserves whitespace, JSON escaping, and quotes when redacting secrets and PII', () => {
    // Whitespace preservation vs default trimmed wrapper
    expect(redactSecretsAndPiiPreservingWhitespace('  Bearer secret_abc  \n')).toBe(
      '  Bearer [REDACTED]  \n',
    )
    expect(redactSecretsAndPii('  Bearer secret_abc  \n')).toBe('Bearer [REDACTED]')

    // Escaped quotes inside serialized JSON commands remain valid JSON after redaction
    const jsonCmd = JSON.stringify({
      command:
        'curl -H "Authorization: Bearer secret_abc" "https://api.example.com/v1?token=tok_demo_123&ok=1"',
    })
    const redactedJsonCmd = redactSecretsAndPiiPreservingWhitespace(jsonCmd)
    const parsedCmd = JSON.parse(redactedJsonCmd) as { command: string }
    expect(parsedCmd.command).toBe(
      'curl -H "Authorization: Bearer [REDACTED]" "https://api.example.com/v1?[REDACTED_SECRET]&ok=1"',
    )

    // Quoted assignments and JSON credential fields preserve quote structure and do not touch resource tokens
    const quotedShell =
      'export token="tok_demo_123" api_key=\'key_demo_456\' password="pwd_demo_789" && echo ok'
    expect(redactSecretsAndPii(quotedShell)).toBe(
      'export token="[REDACTED_SECRET]" api_key=\'[REDACTED_SECRET]\' password="[REDACTED_SECRET]" && echo ok',
    )

    const jsonSecrets = JSON.stringify({
      token: 'tok_demo_123',
      api_key: 'key_demo_456',
      secret: 'sec_demo_789',
      password: 'pwd_demo_000',
      page_token: 'pt_keep_me',
      wiki_token: 'wk_keep_me',
      command: 'export token="nested_tok"',
    })
    const redactedJsonSecrets = redactSecretsAndPii(jsonSecrets)
    expect(JSON.parse(redactedJsonSecrets)).toEqual({
      token: '[REDACTED_SECRET]',
      api_key: '[REDACTED_SECRET]',
      secret: '[REDACTED_SECRET]',
      password: '[REDACTED_SECRET]',
      page_token: 'pt_keep_me',
      wiki_token: 'wk_keep_me',
      command: 'export token="[REDACTED_SECRET]"',
    })

    // Idempotent on already redacted output and avoids false positives on 13-digit timestamps
    expect(redactSecretsAndPii(redactedJsonSecrets)).toBe(redactedJsonSecrets)
    expect(redactSecretsAndPii('ts=1765494461000 contact user@example.com 13800138000')).toBe(
      'ts=1765494461000 contact [已脱敏邮箱] [已脱敏号码]',
    )

    // Embedded escaped JSON secret fields keep symmetric escaping and preserve outer+inner JSON validity
    const nestedShellCmd =
      'echo "{\\"password\\": \\"pwd_demo\\", \\"token\\": \\"\\", \\"page_token\\": \\"pt_keep\\"}"'
    const redactedNestedCmd = redactSecretsAndPiiPreservingWhitespace(nestedShellCmd)
    expect(redactedNestedCmd).toBe(
      'echo "{\\"password\\": \\"[REDACTED_SECRET]\\", \\"token\\": \\"\\", \\"page_token\\": \\"pt_keep\\"}"',
    )
    const serializedNestedJson = JSON.stringify({ command: nestedShellCmd })
    const redactedSerializedNested = redactSecretsAndPiiPreservingWhitespace(serializedNestedJson)
    const parsedOuter = JSON.parse(redactedSerializedNested) as { command: string }
    expect(parsedOuter.command).toBe(redactedNestedCmd)
    expect(redactedSerializedNested).not.toContain('pwd_demo')

    // Truncated trailing isolated backslashes still redact cleanly
    expect(redactSecretsAndPii('{"token": "tok_demo\\')).toBe('{"token": "[REDACTED_SECRET]"')
    expect(redactSecretsAndPii('token="tok_demo\\')).toBe('token="[REDACTED_SECRET]"')
    expect(redactSecretsAndPii('password=\\"pwd_demo\\')).toBe('password=\\"[REDACTED_SECRET]\\"')
    expect(redactSecretsAndPii('\\"token\\": \\"tok_demo\\')).toBe(
      '\\"token\\": \\"[REDACTED_SECRET]\\"',
    )
  })

  it('completes redaction in linear time on >= 100 KB adversarial inputs without ReDoS backtracking', () => {
    const cases = [
      `${'a.b_c+d-e'.repeat(12_000)}!`,
      `${'9'.repeat(120_000)}!`,
      `user@${'sub1.'.repeat(25_000)}!`,
      `"token": "${'x'.repeat(110_000)}\\`,
      `token="${'y'.repeat(110_000)}\\\n`,
      `\\"password\\": \\"${'z'.repeat(110_000)}\n`,
    ]
    const startMs = performance.now()
    for (const input of cases) {
      expect(input.length).toBeGreaterThanOrEqual(100_000)
      const out = redactSecretsAndPiiPreservingWhitespace(input)
      expect(out.length).toBeGreaterThan(0)
    }
    const elapsedMs = performance.now() - startMs
    expect(elapsedMs).toBeLessThan(200)
  })
})
