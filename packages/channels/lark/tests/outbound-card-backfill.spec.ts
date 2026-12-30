import { describe, expect, it, vi } from 'vitest'
import {
  FEISHU_CARD_FALLBACK_TEXT,
  InMemoryOutboundMessageContentStore,
  LarkBotTransport,
  LarkBotConfigSchema,
  OUTBOUND_CARD_TEXT_MAX_CHARS,
  buildReplyCard,
  formatSdkLogArgs,
  describeLarkApiError,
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
      recall: () => {},
      isRecalled: () => false,
      recalledIds: () => new Set(),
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

describe('Feishu history and PATCH receipts', () => {
  const card = (content: string) => ({ body: { elements: [{ tag: 'markdown', content }] } })
  const item = (message_id: string, msg_type = 'interactive', content = '{}') => ({
    message_id, chat_id: 'oc_team', msg_type, sender: { sender_type: 'app' }, body: { content },
  })

  function fixture(items: unknown[] = []) {
    const store = new InMemoryOutboundMessageContentStore()
    const logger = vi.fn()
    const transport = new LarkBotTransport(createBot(), { onMessage: () => {}, logger }, { outboundMessageStore: store })
    const messages = async () => ({ code: 0, data: { items } })
    const create = vi.fn<() => Promise<unknown>>()
    const reply = vi.fn<() => Promise<unknown>>()
    const patch = vi.fn<() => Promise<unknown>>()
    attachMockClient(transport, { im: { message: { create, reply, patch, get: messages, list: messages } } })
    return { store, transport, create, reply, patch, logger }
  }

  function privateMessage(signal = new AbortController().signal) {
    return {
      privateCard: { signal, deadlineMs: Date.now() + 5000 },
      receiveIdType: 'open_id', receiveId: 'ou_requester', msgType: 'interactive',
      content: JSON.stringify(card('私密读数')),
    } as const
  }

  it('sends and updates a direct private card without storing either version for history backfill', async () => {
    const { store, transport, create, reply, patch } = fixture([
      item('om_private', 'interactive', JSON.stringify({ text: FEISHU_CARD_FALLBACK_TEXT })),
    ])
    const record = vi.spyOn(store, 'record')
    create.mockResolvedValue({ code: 0, data: { message_id: 'om_private', chat_id: 'oc_direct' } })
    patch.mockResolvedValue({ code: 0 })
    const options = privateMessage()
    const { messageId } = await transport.sendProactiveMessage(options)
    expect(messageId).toBe('om_private')
    expect(create).toHaveBeenCalledWith({
      params: { receive_id_type: 'open_id' },
      data: { receive_id: 'ou_requester', msg_type: 'interactive', content: options.content },
    })
    expect(reply).not.toHaveBeenCalled()
    const updated = card('更新后的私密读数')
    await transport.patchMessageCard(messageId!, updated, { privateCard: true, throwOnError: true })
    expect(patch).toHaveBeenCalledWith({
      path: { message_id: 'om_private' }, data: { content: JSON.stringify(updated) },
    })
    expect(record).not.toHaveBeenCalled()
    expect((await transport.getMessageDetail(messageId!))?.text).toBe(FEISHU_CARD_FALLBACK_TEXT)
  })

  it('rejects a group, reply, missing recipient or non-card before sending private content', async () => {
    const { transport, create, reply } = fixture()
    for (const overrides of [
      { receiveIdType: 'chat_id', receiveId: 'oc_team' }, { receiveIdType: undefined },
      { receiveId: undefined }, { receiveId: '   ' }, { replyToMessageId: 'om_group' }, { msgType: 'text' },
    ] as const) {
      await expect(transport.sendProactiveMessage({ ...privateMessage(), ...overrides })).rejects.toThrow()
    }
    expect(create).not.toHaveBeenCalled()
    expect(reply).not.toHaveBeenCalled()
  })

  it('requires explicit SDK success and a nonblank message ID for each private card receipt', async () => {
    const { transport, store, create, reply, logger } = fixture()
    const data = { message_id: 'om_private' }
    for (const response of [
      undefined, { data }, { code: '0', data }, { code: 1, msg: 'private failure', data },
      { code: 0 }, { code: 0, data: {} }, { code: 0, data: { message_id: '   ' } },
      { code: 0, data: { ...data, deleted: true } }, { code: 0, data: { ...data, msg_type: 'text' } },
    ]) {
      create.mockResolvedValueOnce(response)
      await expect(transport.sendProactiveMessage(privateMessage())).rejects.toThrow('回执')
    }
    expect(store.getMany([data.message_id]).size).toBe(0)
    expect(reply).not.toHaveBeenCalled()
    expect(logger).not.toHaveBeenCalled()
  })

  it('propagates failures from private card updates without logging or caching the contents', async () => {
    const { transport, store, patch, logger } = fixture()
    const update = () => transport.patchMessageCard('om_private', card('私密读数'), {
      privateCard: true, throwOnError: true,
    })
    const interrupted = new Error('connection reset')
    patch.mockRejectedValueOnce(interrupted).mockResolvedValueOnce({ code: 230025 }).mockResolvedValueOnce({})
    await expect(update()).rejects.toBe(interrupted)
    await expect(update()).rejects.toMatchObject({ code: 230025 })
    await expect(update()).rejects.toThrow('回执')
    for (const data of [{ message_id: 'other' }, { msg_type: 'text' }, { deleted: true }]) {
      patch.mockResolvedValueOnce({ code: 0, data })
      await expect(update()).rejects.toThrow('回执')
    }
    expect(store.getMany(['om_private']).size).toBe(0)
    expect(logger).not.toHaveBeenCalled()
  })

  it('does not start an SDK call after cancellation of a private card send or update', async () => {
    const { transport, create, reply, patch } = fixture()
    const reason = new Error('cancelled')
    const signal = AbortSignal.abort(reason)
    await expect(transport.sendProactiveMessage(privateMessage(signal))).rejects.toBe(reason)
    await expect(transport.patchMessageCard('om_private', card('私密读数'), {
      privateCard: true, throwOnError: true, signal,
    })).rejects.toBe(reason)
    expect(create).not.toHaveBeenCalled()
    expect(reply).not.toHaveBeenCalled()
    expect(patch).not.toHaveBeenCalled()
  })

  it('ignores deleted items before reading their bodies, consulting the cache or downloading resources', async () => {
    const deleted = {
      ...item('om_removed'), deleted: true,
      get body() { throw new Error('deleted message body was accessed') },
    }
    const items = [deleted] as unknown[]
    const { store, transport } = fixture(items)
    store.record({ messageId: 'om_removed', chatId: 'oc_team', text: '撤回正文', updatedAtMs: 1 })
    const lookup = vi.spyOn(store, 'getMany')
    const download = vi.spyOn(transport, 'downloadResourceBuffer')
    const options = { includeRaw: true, downloadResources: true }
    expect(await transport.getMessageDetail('om_removed', options)).toBeUndefined()
    expect(await transport.listMessages({ chatId: 'oc_team' })).toEqual([])
    items.unshift(item('om_forward', 'merge_forward'))
    items.push(item('om_visible', 'text', JSON.stringify({ text: '保留正文' })))
    const detail = await transport.getMessageDetail('om_forward', options)
    expect(detail?.text).toContain('保留正文')
    expect(await transport.getMessageDetail('om_forward', { forQuote: true })).toBeUndefined()
    expect(JSON.stringify(detail)).not.toContain('撤回正文')
    expect(lookup).not.toHaveBeenCalled()
    expect(download).not.toHaveBeenCalled()
  })

  it('honors a recall before a lagging list or forwarded child reports deletion', async () => {
    const stale = { ...item('om_stale', 'text'), get body() { throw Error('stale body accessed') } }
    const items = [stale] as unknown[]
    const { transport, store } = fixture(items)
    store.recall('om_stale', 'bot-alpha', 'oc_team')
    expect(await transport.listMessages({ chatId: 'oc_team' })).toEqual([])
    items.unshift(item('om_forward', 'merge_forward'))
    items.push(item('om_visible', 'text', JSON.stringify({ text: '保留正文' })))
    const publicDetail = await transport.getMessageDetail('om_forward')
    expect(publicDetail?.text).toContain('保留正文')
    expect(publicDetail).not.toHaveProperty('forwardedMessageIds')
    expect(await transport.getMessageDetail('om_forward', { forQuote: true })).toBeUndefined()
    items.splice(1, 1)
    const detail = await transport.getMessageDetail('om_forward', { forQuote: true })
    expect(detail?.forwardedMessageIds).toEqual(['om_visible'])
    const ids = ['om_forward', ...detail!.forwardedMessageIds!]
    expect(transport.hasRecalledMessage(ids)).toBe(false)
    store.recall('om_visible', 'bot-beta', 'oc_team')
    expect(transport.hasRecalledMessage(ids)).toBe(true)
  })

  it('drops a combined quote if a child is recalled while formatting the remaining children', async () => {
    const items = [item('forward', 'merge_forward'), item('first', 'text', '{"text":"旧正文"}')]
    const { transport, store } = fixture(items)
    items.push({
      ...item('second', 'text'),
      get body() {
        store.recall('first', 'other-bot', 'oc_team')
        return { content: '{"text":"保留正文"}' }
      },
    })
    expect(await transport.getMessageDetail('forward', { forQuote: true })).toBeUndefined()
    expect((await transport.getMessageDetail('forward'))?.text).toContain('保留正文')
  })

  it('never backfills another chat or allows a conflicting writer to replace a cached card', async () => {
    const entry = item('om_scoped')
    const { store, transport } = fixture([entry])
    const original = { messageId: 'om_scoped', botId: 'sender', chatId: 'oc_original', text: '原群正文', updatedAtMs: 1 }
    store.record(original)
    store.record({ ...original, chatId: 'oc_team', text: '错误群' })
    store.record({ ...original, botId: 'other', text: '错误应用' })
    expect((await transport.getMessageDetail('om_scoped'))?.text).toBe('')
    expect((await transport.listMessages({ chatId: 'oc_team' }))[0]?.text).toBe('')
    entry.chat_id = 'oc_original'
    expect((await transport.getMessageDetail('om_scoped'))?.text).toBe('原群正文')
    expect((await transport.listMessages({ chatId: 'oc_team' }))[0]?.text).toBe('')
  })

  it('removes fragmented page sources at card extraction and on reads from an older cache', async () => {
    const elements = ['公开结论', '```workmate-pa', 'ge', '<div>privateSource</div>']
      .map(content => ({ tag: 'markdown', content }))
    expect(extractInteractiveCardMarkdown(JSON.stringify({ body: { elements } }))).toBe('公开结论')
    const entry = item('old-page')
    const { store, transport } = fixture([entry])
    vi.spyOn(store, 'getMany').mockReturnValue(new Map([['old-page', '公开结论\n```workmate-page\n<script>privateSource()']]))
    expect((await transport.getMessageDetail('old-page'))?.text).toBe('公开结论')
    expect((await transport.listMessages({ chatId: entry.chat_id }))[0]?.text).toBe('公开结论')
  })

  it.each(['`', '~'])('keeps every %s fragment until a private fence can be recognized', marker => {
    const elements = ['公开结论', marker, marker, marker + 'workmate-page', 'privateSource', marker.repeat(3)]
      .map(content => ({ tag: 'markdown', content }))
    const note = { tag: 'note', elements: elements.slice(1, 4) }
    for (const parts of [elements, [elements[0], note, ...elements.slice(4)]]) {
      expect(extractInteractiveCardMarkdown(JSON.stringify({ body: { elements: parts } }))).toBe('公开结论')
    }
  })

  it.each([
    ['```workmate-pa', 'ge'],
    ['`', '`workmate-page'],
    ['~', '~workmate-live-jsx'],
    ['`', 'workmate-history'],
    ['`', '`workmate-l', 'ive'],
  ])('cleans old card fragments on detail, quote and list reads %#', async (...head) => {
    const entry = item('old-joined')
    const { store, transport } = fixture([entry])
    const text = ['公开结论', ...head, '<div>privateSource</div>'].join('\n\n')
    store.record({ messageId: entry.message_id, chatId: entry.chat_id, text, updatedAtMs: 1 })
    expect((await transport.getMessageDetail(entry.message_id))?.text).toBe('公开结论')
    expect((await transport.getMessageDetail(entry.message_id, { forQuote: true }))?.text).toBe('公开结论')
    expect((await transport.listMessages({ chatId: entry.chat_id }))[0]?.text).toBe('公开结论')
    store.recall(entry.message_id, 'other-bot', entry.chat_id)
    expect(await transport.getMessageDetail(entry.message_id)).toBeUndefined()
  })

  it('keeps ordinary examples, note spacing and public duplicate suppression', async () => {
    const examples = ['公开结论', '```ts\nconst value = 1\n```', '`', '`公开引用', '    ```workmate-page\n    代码示例\n    ```']
    const elements = [examples[0], ...examples].map(content => ({ tag: 'markdown', content }))
    const note = { tag: 'note', elements: ['第一段', '第二段'].map(content => ({ tag: 'plain_text', content })) }
    const expected = [...examples, '第一段 第二段'].join('\n\n')
    expect(extractInteractiveCardMarkdown(JSON.stringify({ elements: [...elements, note] }))).toBe(expected)
    const entry = item('example')
    const { store, transport } = fixture([entry])
    store.record({ messageId: entry.message_id, chatId: entry.chat_id, text: expected, updatedAtMs: 1 })
    expect((await transport.getMessageDetail(entry.message_id))?.text).toBe(expected)
  })

  it.each([
    ['`', '`', '`workmate-page'], ['``', '`', 'workmate-page'], ['`', '`workmate-pa', 'ge'],
  ])('keeps the public suffix after a split marker in a cached card %#', async (...head) => {
    const entry = item('public-suffix')
    const { store, transport } = fixture([entry])
    const text = ['结论', ...head, 'privateSource', '```', '补充'].join('\n\n')
    store.record({ messageId: entry.message_id, chatId: entry.chat_id, text, updatedAtMs: 1 })
    expect((await transport.getMessageDetail(entry.message_id))?.text).toBe('结论\n\n补充')
  })

  it('does not promote initial indented examples or a lone backtick ahead of other prose', async () => {
    const example = '    ```workmate-page\n    合法示例\n    ```'
    const outer = '````md\n```workmate-page\n合法示例\n```\n````'
    const entry = item('public-example')
    const { store, transport } = fixture([entry])
    for (const text of [example, outer]) {
      const cached = extractInteractiveCardMarkdown(JSON.stringify(card(text)))
      expect(cached).toBe(text)
      store.record({ messageId: entry.message_id, chatId: entry.chat_id, text: cached, updatedAtMs: 1 })
      expect((await transport.getMessageDetail(entry.message_id))?.text).toBe(text)
    }
    const text = ['公开结论', '`', 'w', '普通文本', '```workmate-page', 'privateSource'].join('\n\n')
    store.record({ messageId: entry.message_id, chatId: entry.chat_id, text, updatedAtMs: 1 })
    const detail = await transport.getMessageDetail(entry.message_id)
    expect(detail?.text).toContain('普通文本')
    expect(detail?.text).not.toContain('privateSource')
  })

  it('projects cached and native fields as a single message before storing new cards', () => {
    const extract = (...blocks: string[]) => extractInteractiveCardMarkdown(JSON.stringify({
      body: { elements: blocks.map(content => ({ tag: 'markdown', content })) },
    }))
    for (const boundary of ['\n\n', '\r\n\r\n']) {
      const split = ['```workmate-pa', 'ge'].join(boundary)
      expect(extract('公开结论', split, 'privateSource', '```')).toBe('公开结论')
      expect(extract('````markdown', '示例' + boundary + '```workmate-page\n可见代码\n```', '````')).toContain('可见代码')
    }
  })

  it('keeps public links but strips page, follow and session grants from post history, raw replies, cache and logs', async () => {
    const page = 'https://example.org/workmate-live#grantMarker~followMarker'
    const viewer = 'https://example.org/api/workmate/open?session=grantMarker&ticket=grantMarker'
    const wrapped = 'https://example.org/open?url=' + encodeURIComponent(encodeURIComponent(page))
    const publicUrl = 'https://example.org/guide?q=a%20b'
    const urls = [page, viewer, wrapped, encodeURIComponent(viewer), encodeURIComponent(encodeURIComponent(page)), publicUrl]
    const content = JSON.stringify({ content: [urls.map(href => ({ tag: 'a', text: '链接', href }))] })
    const { store, transport, patch, logger } = fixture([item('om_post', 'post', content)])
    const detail = await transport.getMessageDetail('om_post', { includeRaw: true })
    const history = await transport.listMessages({ chatId: 'oc_team' })
    const markdown = urls.map(href => '[链接](' + href + ')').join(' ')
    patch.mockResolvedValueOnce({ code: 0 }).mockResolvedValueOnce({ code: 230025, msg: markdown })
    await transport.patchMessageCard('om_cached', card(markdown), { throwOnError: true })
    await transport.patchMessageCard('om_cached', card('rejected'))
    for (const projected of [detail?.text, JSON.parse(detail!.rawContent!), history,
      store.getMany(['om_cached']).get('om_cached'), logger.mock.calls,
      formatSdkLogArgs([new Error(markdown)]).text, describeLarkApiError({ msg: markdown }).message]) {
      expect(JSON.stringify(projected)).toContain(publicUrl)
      expect(JSON.stringify(projected)).not.toMatch(/grantMarker|followMarker|rejected/)
    }
  })

  it.each([undefined, null, {}, { code: '0' }, { code: false }, { code: 1 }, { code: 230025 },
    Object.assign([], { code: 0 }), Object.create({ code: 0 })])('does not cache invalid PATCH receipt %#', async result => {
    const { store, transport, patch, logger } = fixture()
    patch.mockResolvedValue(result)
    await expect(transport.patchMessageCard('om_patch', card('新正文'), { throwOnError: true })).rejects.toThrow()
    await transport.patchMessageCard('om_patch', card('新正文'))
    expect(logger).toHaveBeenCalledWith('warn', expect.stringContaining('patchMessageCard'))
    expect(store.getMany(['om_patch']).size).toBe(0)
  })

  it('stops a stalled PATCH at its deadline and ignores its late receipt', async () => {
    vi.useFakeTimers()
    try {
      const { store, transport, patch } = fixture()
      const deferred = Promise.withResolvers<unknown>()
      patch.mockReturnValueOnce(deferred.promise)
      const pending = transport.patchMessageCard('om_wait', card('迟到正文'), {
        httpDeadlineMs: Date.now() + 200, throwOnError: true,
      })
      const failed = expect(pending).rejects.toThrow('超时')
      await vi.advanceTimersByTimeAsync(200)
      await failed
      deferred.resolve({ code: 0 })
      await vi.advanceTimersByTimeAsync(1)
      expect(store.getMany(['om_wait']).size).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('rejects late PATCH receipts after cancellation, a newer update, or a recall', async () => {
    const { store, transport, patch } = fixture()
    for (const reason of ['cancel', 'replace', 'recall']) {
      const id = 'om_' + reason
      const controller = new AbortController()
      const deferred = Promise.withResolvers<unknown>()
      patch.mockReturnValueOnce(deferred.promise)
      const first = transport.patchMessageCard(id, card('迟到正文'), { throwOnError: true, signal: controller.signal })
      if (reason === 'cancel') controller.abort()
      if (reason === 'recall') store.recall(id, 'bot-alpha', 'oc_team')
      if (reason === 'replace') {
        patch.mockResolvedValueOnce({ code: 0 })
        await transport.patchMessageCard(id, card('新正文'), { throwOnError: true })
      }
      deferred.resolve({ code: 0 })
      await expect(first).rejects.toThrow()
      expect(store.getMany([id]).get(id)).toBe(reason === 'replace' ? '新正文' : undefined)
    }
  })
})
