import { describe, expect, it, vi } from 'vitest'
import {
  FEISHU_CARD_FALLBACK_TEXT,
  InMemoryOutboundMessageContentStore,
  LarkBotTransport,
  LarkBotConfigSchema,
  OUTBOUND_CARD_TEXT_MAX_CHARS,
  buildReplyCard,
  extractInteractiveCardMarkdown,
  isFeishuCardPlaceholderText,
  type OutboundMessageContentStore,
} from '../src/index.js'

function createBot(id = 'bot-alpha', name = 'Alpha') {
  return LarkBotConfigSchema.parse({
    id,
    name,
    larkAppId: `cli_${id}`,
    larkAppSecret: 'sec_test',
    defaultWorkingDir: '/tmp',
  })
}

function attachMockClient(transport: LarkBotTransport, client: Record<string, unknown>) {
  ;(transport as unknown as { client: Record<string, unknown> }).client = client
}

describe('Outbound Feishu Schema 2.0 interactive card Markdown extraction & backfill', () => {
  it('detects Feishu Schema 2.0 upgrade placeholder texts while preserving real content', () => {
    expect(isFeishuCardPlaceholderText('')).toBe(true)
    expect(isFeishuCardPlaceholderText('   ')).toBe(true)
    expect(isFeishuCardPlaceholderText(FEISHU_CARD_FALLBACK_TEXT)).toBe(true)
    expect(isFeishuCardPlaceholderText('请升级至最新版本客户端，以查看内容。')).toBe(true)
    expect(isFeishuCardPlaceholderText('Please upgrade to the latest version to view content.')).toBe(true)
    expect(isFeishuCardPlaceholderText('巡检汇总\n请升级至最新版本客户端，以查看内容')).toBe(true)
    expect(isFeishuCardPlaceholderText('## 发布结论\n一切正常，P95=32ms')).toBe(false)
  })

  it('extracts Schema 2.0 body.elements (header, markdown, column_set, collapsible_panel, note, div) and Schema 1.0 elements', () => {
    const schema2Card = {
      schema: '2.0',
      header: {
        title: { tag: 'plain_text', content: '发布周报' },
        subtitle: { tag: 'plain_text', content: '2026-W51' },
      },
      body: {
        elements: [
          { tag: 'markdown', content: '核心指标 **P95=45ms**，错误率 0.01%。' },
          { tag: 'hr' },
          {
            tag: 'column_set',
            columns: [
              {
                tag: 'column',
                elements: [
                  { tag: 'markdown', content: '- 服务 A：正常' },
                  { tag: 'button', text: { tag: 'plain_text', content: '忽略按钮' } },
                ],
              },
              {
                tag: 'column',
                elements: [{ tag: 'div', text: { tag: 'lark_md', content: '- 服务 B：已扩容' } }],
              },
            ],
          },
          {
            tag: 'collapsible_panel',
            header: { title: { tag: 'plain_text', content: '详细变更清单' } },
            elements: [{ tag: 'markdown', content: '1. 修复卡片历史回填\n2. 加固 CLI 会话证明' }],
          },
          {
            tag: 'note',
            elements: [{ tag: 'plain_text', content: '由数字伙伴自动汇总' }],
          },
        ],
      },
    }

    const extracted = extractInteractiveCardMarkdown(JSON.stringify(schema2Card))
    expect(extracted).toContain('发布周报')
    expect(extracted).toContain('2026-W51')
    expect(extracted).toContain('核心指标 **P95=45ms**')
    expect(extracted).toContain('- 服务 A：正常')
    expect(extracted).toContain('- 服务 B：已扩容')
    expect(extracted).toContain('详细变更清单')
    expect(extracted).toContain('1. 修复卡片历史回填')
    expect(extracted).toContain('由数字伙伴自动汇总')
    expect(extracted).not.toContain('忽略按钮')

    const schema1Card = {
      header: { title: { tag: 'plain_text', content: '旧版卡片' } },
      elements: [
        { tag: 'div', text: { tag: 'lark_md', content: '正文内容' } },
        { tag: 'note', elements: [{ tag: 'plain_text', content: '备注' }] },
      ],
    }
    const v1Text = extractInteractiveCardMarkdown(JSON.stringify(schema1Card))
    expect(v1Text).toBe('旧版卡片\n\n正文内容\n\n备注')

    // Malformed JSON and oversized payloads degrade safely
    expect(extractInteractiveCardMarkdown('{invalid-json')).toBe('')
    const hugeCard = JSON.stringify({
      schema: '2.0',
      body: { elements: [{ tag: 'markdown', content: 'x'.repeat(OUTBOUND_CARD_TEXT_MAX_CHARS + 500) }] },
    })
    const truncated = extractInteractiveCardMarkdown(hugeCard)
    expect(truncated.length).toBe(OUTBOUND_CARD_TEXT_MAX_CHARS)
  })

  it('bounds InMemoryOutboundMessageContentStore via LRU eviction', () => {
    const store = new InMemoryOutboundMessageContentStore(2)
    store.record({ messageId: 'om_1', text: 'first', updatedAtMs: 1 })
    store.record({ messageId: 'om_2', text: 'second', updatedAtMs: 2 })
    // Touch om_1 so om_2 becomes least-recently-used
    expect(store.getMany(['om_1']).get('om_1')).toBe('first')
    store.record({ messageId: 'om_3', text: 'third', updatedAtMs: 3 })

    const res = store.getMany(['om_1', 'om_2', 'om_3'])
    expect(res.get('om_1')).toBe('first')
    expect(res.has('om_2')).toBe(false)
    expect(res.get('om_3')).toBe('third')
  })

  it('records outbound cards on sendReply, sendProactiveMessage, and patchMessageCard, and backfills across bots with a single getMany call', async () => {
    const sharedStore = new InMemoryOutboundMessageContentStore(50)
    const getManySpy = vi.spyOn(sharedStore, 'getMany')

    const botA = createBot('bot-a', 'Alpha')
    const botB = createBot('bot-b', 'Beta')
    const transportA = new LarkBotTransport(botA, { onMessage: () => {} }, { outboundMessageStore: sharedStore })
    const transportB = new LarkBotTransport(botB, { onMessage: () => {} }, { outboundMessageStore: sharedStore })

    const replyCard = buildReplyCard({
      title: '评审结论',
      markdown: 'PR #123 静态门禁全绿，建议合入。',
      bot: botA,
    })
    const proactiveCard = {
      schema: '2.0',
      header: { title: { tag: 'plain_text', content: '定时巡检' } },
      body: { elements: [{ tag: 'markdown', content: '所有实例在线，无告警。' }] },
    }
    const patchedCard = {
      schema: '2.0',
      header: { title: { tag: 'plain_text', content: '定时巡检（已更新）' } },
      body: { elements: [{ tag: 'markdown', content: '已补充最新延迟指标 P95=18ms。' }] },
    }

    attachMockClient(transportA, {
      im: {
        message: {
          reply: vi.fn(async () => ({ code: 0, data: { message_id: 'om_card_reply' } })),
          create: vi.fn(async () => ({ code: 0, data: { message_id: 'om_card_proactive' } })),
          patch: vi.fn(async () => ({ code: 0 })),
        },
      },
    })

    await transportA.sendReply({
      chatId: 'oc_team',
      replyToMessageId: 'om_user_1',
      replyMode: 'reply',
      card: replyCard,
    })
    await transportA.sendProactiveMessage({
      receiveIdType: 'chat_id',
      receiveId: 'oc_team',
      msgType: 'interactive',
      content: JSON.stringify(proactiveCard),
    })
    await transportA.patchMessageCard('om_card_proactive', patchedCard, { throwOnError: true })

    // Bot B reads chat history and merge_forward message detail where Feishu returns upgrade placeholders
    attachMockClient(transportB, {
      im: {
        message: {
          list: vi.fn(async () => ({
            data: {
              has_more: false,
              items: [
                {
                  message_id: 'om_card_proactive',
                  chat_id: 'oc_team',
                  msg_type: 'interactive',
                  create_time: '1700000002000',
                  sender: { id: 'ou_bot_a', sender_type: 'app' },
                  body: { content: JSON.stringify({ text: FEISHU_CARD_FALLBACK_TEXT }) },
                },
                {
                  message_id: 'om_card_reply',
                  chat_id: 'oc_team',
                  msg_type: 'interactive',
                  create_time: '1700000001000',
                  sender: { id: 'ou_bot_a', sender_type: 'app' },
                  body: { content: JSON.stringify({ text: FEISHU_CARD_FALLBACK_TEXT }) },
                },
                {
                  message_id: 'om_plain_1',
                  chat_id: 'oc_team',
                  msg_type: 'text',
                  create_time: '1700000000000',
                  sender: { id: 'ou_human', sender_type: 'user' },
                  body: { content: JSON.stringify({ text: '请汇报结果' }) },
                },
              ],
            },
          })),
          get: vi.fn(async ({ path }: { path: { message_id: string } }) => {
            if (path.message_id === 'om_card_reply') {
              return {
                data: {
                  items: [
                    {
                      message_id: 'om_card_reply',
                      chat_id: 'oc_team',
                      msg_type: 'interactive',
                      create_time: '1700000001000',
                      sender: { id: 'ou_bot_a', sender_type: 'app' },
                      body: { content: JSON.stringify({ text: FEISHU_CARD_FALLBACK_TEXT }) },
                    },
                  ],
                },
              }
            }
            return {
              data: {
                items: [
                  {
                    message_id: 'om_forward_1',
                    chat_id: 'oc_team',
                    msg_type: 'merge_forward',
                    create_time: '1700000003000',
                    sender: { id: 'ou_human', sender_type: 'user' },
                    body: { content: '{}' },
                  },
                  {
                    message_id: 'om_card_reply',
                    chat_id: 'oc_team',
                    msg_type: 'interactive',
                    create_time: '1700000001000',
                    sender: { id: 'ou_bot_a', sender_type: 'app' },
                    body: { content: JSON.stringify({ text: FEISHU_CARD_FALLBACK_TEXT }) },
                  },
                  {
                    message_id: 'om_card_proactive',
                    chat_id: 'oc_team',
                    msg_type: 'interactive',
                    create_time: '1700000002000',
                    sender: { id: 'ou_bot_a', sender_type: 'app' },
                    body: { content: JSON.stringify({ text: FEISHU_CARD_FALLBACK_TEXT }) },
                  },
                ],
              },
            }
          }),
        },
        contact: { user: { get: vi.fn(async () => ({ data: {} })) } },
      },
    })

    // listMessages performs ONE batched getMany call for both placeholder cards (zero N+1)
    getManySpy.mockClear()
    const history = await transportB.listMessages({ chatId: 'oc_team', limit: 10 })
    expect(getManySpy).toHaveBeenCalledTimes(1)
    expect(getManySpy.mock.calls[0]?.[0]).toEqual(['om_card_reply', 'om_card_proactive'])

    const replyItem = history.find((m) => m.messageId === 'om_card_reply')
    const patchedItem = history.find((m) => m.messageId === 'om_card_proactive')
    expect(replyItem?.text).toContain('PR #123 静态门禁全绿')
    expect(patchedItem?.text).toContain('已补充最新延迟指标 P95=18ms')
    expect(patchedItem?.text).not.toContain('所有实例在线')

    // Single interactive message detail backfills real Markdown
    const singleDetail = await transportB.getMessageDetail('om_card_reply')
    expect(singleDetail?.text).toContain('评审结论')
    expect(singleDetail?.text).toContain('PR #123 静态门禁全绿')

    // merge_forward detail backfills all nested interactive cards in ONE batched getMany call
    getManySpy.mockClear()
    const forwardDetail = await transportB.getMessageDetail('om_forward_1')
    expect(getManySpy).toHaveBeenCalledTimes(1)
    expect(forwardDetail?.text).toContain('PR #123 静态门禁全绿')
    expect(forwardDetail?.text).toContain('已补充最新延迟指标 P95=18ms')

    // Graceful degradation when backing store throws
    const brokenStore: OutboundMessageContentStore = {
      record: () => {
        throw new Error('disk full')
      },
      getMany: () => {
        throw new Error('read failure')
      },
    }
    const transportC = new LarkBotTransport(botB, { onMessage: () => {} }, { outboundMessageStore: brokenStore })
    attachMockClient(transportC, {
      im: {
        message: {
          create: vi.fn(async () => ({ code: 0, data: { message_id: 'om_broken' } })),
          list: vi.fn(async () => ({
            data: {
              has_more: false,
              items: [
                {
                  message_id: 'om_broken',
                  chat_id: 'oc_team',
                  msg_type: 'interactive',
                  create_time: '1700000001000',
                  sender: { id: 'ou_bot_a', sender_type: 'app' },
                  body: { content: JSON.stringify({ text: FEISHU_CARD_FALLBACK_TEXT }) },
                },
              ],
            },
          })),
        },
      },
    })
    await expect(
      transportC.sendProactiveMessage({
        receiveIdType: 'chat_id',
        receiveId: 'oc_team',
        msgType: 'interactive',
        content: JSON.stringify(proactiveCard),
      }),
    ).resolves.toMatchObject({ messageId: 'om_broken' })
    const degraded = await transportC.listMessages({ chatId: 'oc_team' })
    expect(degraded[0]?.text).toBe(FEISHU_CARD_FALLBACK_TEXT)
  })
})
