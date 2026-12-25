import { describe, expect, it, vi } from 'vitest'
import { LarkBotConfigSchema, LarkBotTransport } from '../src/index.js'
import {
  extractMessageResources,
  inferLarkUploadFileType,
  normalizeBotAddedEvent,
  normalizeCardAction,
  normalizeReactionCreatedEvent,
  normalizeRecalledEvent,
  normalizeReceiveEvent,
} from '../src/lark-transport-events.js'

const SCOPE = {
  botId: 'bot-alpha',
  larkAppId: 'cli_alpha_001',
  botOpenId: 'ou_bot_self',
} as const

describe('lark-transport-events', () => {
  it('infers Lark upload file types from file extensions', () => {
    expect(inferLarkUploadFileType('voice.OPUS')).toBe('opus')
    expect(inferLarkUploadFileType('clip.mp4')).toBe('mp4')
    expect(inferLarkUploadFileType('spec.pdf')).toBe('pdf')
    expect(inferLarkUploadFileType('report.docx')).toBe('doc')
    expect(inferLarkUploadFileType('metrics.csv')).toBe('xls')
    expect(inferLarkUploadFileType('deck.pptx')).toBe('ppt')
    expect(inferLarkUploadFileType('archive.tar.gz')).toBe('stream')
  })

  it('extracts image, file, and deduplicated nested rich-text image resources', () => {
    expect(extractMessageResources('image', JSON.stringify({ image_key: 'img_demo_001' }))).toEqual([
      { type: 'image', key: 'img_demo_001', name: 'img_demo_001.png' },
    ])
    expect(
      extractMessageResources(
        'file',
        JSON.stringify({ file_key: 'file_demo_001', file_name: ' design.pdf ' }),
      ),
    ).toEqual([{ type: 'file', key: 'file_demo_001', name: 'design.pdf' }])
    expect(
      extractMessageResources(
        'post',
        JSON.stringify({
          content: [
            [{ tag: 'img', image_key: 'img_a' }, { tag: 'img', img_key: 'img_a' }],
            [{ tag: 'img', image_key: 'img_b' }],
          ],
        }),
      ),
    ).toEqual([
      { type: 'image', key: 'img_a', name: 'img_a.png' },
      { type: 'image', key: 'img_b', name: 'img_b.png' },
    ])
    expect(extractMessageResources('text', 'not-json')).toEqual([])
  })

  it('normalizes receive, recalled, bot-added, reaction, and card-action payloads', () => {
    const received = normalizeReceiveEvent(
      {
        message: {
          message_id: 'om_msg_001',
          chat_id: 'oc_chat_001',
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text: 'hello @_user_1' }),
          mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_self' }, name: 'AlphaBot' }],
          create_time: '1700000000000',
        },
        sender: {
          sender_type: 'user',
          sender_id: { open_id: 'ou_user_001', union_id: 'on_union_001' },
        },
      },
      SCOPE,
    )
    expect(received).toMatchObject({
      botId: 'bot-alpha',
      larkAppId: 'cli_alpha_001',
      botOpenId: 'ou_bot_self',
      messageId: 'om_msg_001',
      chatId: 'oc_chat_001',
      senderOpenId: 'ou_user_001',
      senderUnionId: 'on_union_001',
      senderType: 'user',
      createTimeMs: 1700000000000,
    })
    expect(received?.createTimeEstimated).toBeUndefined()
    for (const create_time of [undefined, 'invalid', 0, -1]) {
      const message = { chat_id: 'oc_chat_001', message_id: 'om_delayed', create_time }
      expect(normalizeReceiveEvent({ message }, SCOPE)?.createTimeEstimated).toBe(true)
    }
    expect(normalizeReceiveEvent({ message: { chat_id: 'oc_chat_001' } }, SCOPE)).toBeUndefined()

    const recalled = normalizeRecalledEvent(
      {
        event_id: 'evt_001',
        message_id: 'om_msg_001',
        chat_id: 'oc_chat_001',
        recall_time: '1700000000',
        recall_type: 'message_owner',
      },
      SCOPE,
    )
    expect(recalled).toEqual({
      botId: 'bot-alpha',
      larkAppId: 'cli_alpha_001',
      eventId: 'evt_001',
      messageId: 'om_msg_001',
      chatId: 'oc_chat_001',
      recallTimeMs: 1700000000000,
      recallType: 'message_owner',
    })

    const added = normalizeBotAddedEvent(
      {
        event_id: 'evt_002',
        chat_id: 'oc_chat_001',
        i18n_names: { zh_cn: '测试协作群' },
        operator_id: { open_id: 'ou_user_001' },
        external: false,
      },
      SCOPE,
    )
    expect(added).toEqual({
      botId: 'bot-alpha',
      larkAppId: 'cli_alpha_001',
      eventId: 'evt_002',
      chatId: 'oc_chat_001',
      chatName: '测试协作群',
      operatorOpenId: 'ou_user_001',
      external: false,
    })

    const reaction = normalizeReactionCreatedEvent(
      {
        message_id: 'om_msg_001',
        reaction_id: 'react_001',
        reaction_type: { emoji_type: 'THUMBSUP' },
        operator_type: 'user',
        user_id: { open_id: 'ou_user_001' },
        action_time: '1700000000123',
      },
      SCOPE,
    )
    expect(reaction).toEqual({
      botId: 'bot-alpha',
      larkAppId: 'cli_alpha_001',
      messageId: 'om_msg_001',
      reactionId: 'react_001',
      emojiType: 'THUMBSUP',
      operatorOpenId: 'ou_user_001',
      operatorType: 'user',
      actionTimeMs: 1700000000123,
    })

    const cardAction = normalizeCardAction(
      {
        operator: { open_id: 'ou_user_001', union_id: 'on_member' },
        action: {
          value: { kind: 'approve' },
          options: ['a', 123, 'b'],
          tag: 'button',
          name: 'submit',
        },
        context: { open_message_id: 'om_card_001' },
      },
      SCOPE,
    )
    expect(cardAction).toEqual({
      botId: 'bot-alpha',
      larkAppId: 'cli_alpha_001',
      operatorOpenId: 'ou_user_001',
      operatorUnionId: 'on_member',
      actionValue: { kind: 'approve' },
      options: ['a', 'b'],
      tag: 'button',
      name: 'submit',
      messageId: 'om_card_001',
    })
    expect(normalizeCardAction({ action: {} }, SCOPE)).toBeUndefined()
  })

  it('bounds long-lived user detail, contact-denied, and observed-chat-bot caches', async () => {
    const transport = new LarkBotTransport(
      LarkBotConfigSchema.parse({
        id: 'bot-alpha',
        name: 'AlphaBot',
        larkAppId: 'cli_alpha_001',
        larkAppSecret: 'sec_alpha_001',
        defaultWorkingDir: '~',
      }),
      { onMessage: () => {} },
    )

    const internals = transport as unknown as {
      client: { contact: { user: { get: ReturnType<typeof vi.fn> } } }
      lookupUserDetail: (openId: string) => Promise<unknown>
      rememberObservedChatBot: (chatId: string, openId: string, label: string) => void
      userCache: Map<string, unknown>
      contactDeniedUntilMs: Map<string, number>
      observedChatBots: Map<string, Map<string, string>>
    }

    internals.client.contact.user.get = vi.fn(async ({ path }: { path: { user_id: string } }) => ({
      code: 0, data: { user: { open_id: path.user_id, name: `User ${path.user_id}` } },
    }))
    for (let i = 0; i < 2005; i += 1) {
      await internals.lookupUserDetail(`ou_user_${i}`)
    }
    expect(internals.userCache.size).toBe(2000)
    expect(internals.userCache.has('ou_user_0')).toBe(false)
    expect(internals.userCache.has('ou_user_2004')).toBe(true)

    internals.client.contact.user.get = vi.fn(async () => {
      throw new Error('41050 permission denied')
    })
    for (let i = 0; i < 2005; i += 1) {
      await internals.lookupUserDetail(`ou_denied_${i}`)
    }
    expect(internals.contactDeniedUntilMs.size).toBe(2000)
    expect(internals.contactDeniedUntilMs.has('ou_denied_0')).toBe(false)
    expect(internals.contactDeniedUntilMs.has('ou_denied_2004')).toBe(true)

    for (let i = 0; i < 505; i += 1) {
      internals.rememberObservedChatBot(`oc_chat_${i}`, 'ou_peer_001', 'PeerBot')
    }
    expect(internals.observedChatBots.size).toBe(500)
    expect(internals.observedChatBots.has('oc_chat_0')).toBe(false)
    expect(internals.observedChatBots.has('oc_chat_504')).toBe(true)
  })
})
