import { once } from 'node:events'
import { createServer } from 'node:http'
import * as lark from '@larksuiteoapi/node-sdk'
import { describe, expect, it, vi } from 'vitest'
import {
  buildReplyPost,
  InMemoryOutboundMessageContentStore,
  LarkBotConfigSchema,
  LarkBotTransport,
  isLarkMessageRecalledError,
  type LarkBotProfile,
  type RecalledLarkMessageEvent,
} from '../src/index.js'

function createBot() {
  return LarkBotConfigSchema.parse({
    id: 'bot-alpha',
    name: 'AlphaBot',
    larkAppId: 'cli_alpha_001',
    larkAppSecret: 'sec_alpha_001',
    defaultWorkingDir: '~',
  })
}

function contactRequest() {
  return { signal: new AbortController().signal, deadlineMs: Date.now() + 10_000 }
}

describe('LarkBotTransport profile description sync & member/bot avatar resolution', () => {
  it('surfaces rejected status replacements while allowing best-effort receipt cleanup', async () => {
    const transport = new LarkBotTransport(createBot(), { onMessage: () => {} })
    const client = (transport as unknown as { client: lark.Client }).client
    vi.spyOn(client.im.messageReaction, 'delete').mockResolvedValue({ code: 1, msg: 'denied' })
    vi.spyOn(client.im.messageReaction, 'list').mockResolvedValue({ code: 1, msg: 'denied' })
    await expect(transport.removeReaction('om_root', 'rx_status', { requireSuccess: true })).rejects.toThrow('denied')
    await expect(transport.removeReaction('om_root', 'rx_temporary')).resolves.toBeUndefined()
  })

  it('accepts a lost delete receipt only after checking all pages for the exact reaction', async () => {
    const transport = new LarkBotTransport(createBot(), { onMessage: () => {} })
    const client = (transport as unknown as { client: lark.Client }).client
    vi.spyOn(client.im.messageReaction, 'delete').mockResolvedValue({})
    const list = vi.spyOn(client.im.messageReaction, 'list')
    const remove = () => transport.removeReaction('om_root', 'rx_target', { requireSuccess: true })
    const first = { code: 0, data: { has_more: true, page_token: 'next', items: [{ reaction_id: 'other' }] } }
    const last = { code: 0, data: { has_more: false, page_token: '', items: [] } }
    list.mockResolvedValueOnce(first).mockResolvedValueOnce({
      code: 0, data: { ...last.data, items: [{ reaction_id: 'rx_target' }] },
    })
    await expect(remove()).rejects.toThrow('Unconfirmed')
    list.mockResolvedValueOnce(first).mockResolvedValueOnce(first)
    await expect(remove()).rejects.toThrow('Unconfirmed')
    list.mockRejectedValueOnce(new Error('offline'))
    await expect(remove()).rejects.toThrow('offline')
    list.mockResolvedValueOnce(first).mockResolvedValueOnce(last)
    await expect(remove()).resolves.toBeUndefined()
    expect(list).toHaveBeenLastCalledWith({
      path: { message_id: 'om_root' }, params: { page_size: 50, page_token: 'next' },
    })
  })

  it('fetches both bot/v3/info and application/v6/applications/:app_id to sync avatar and description', async () => {
    const observedProfiles: LarkBotProfile[] = []
    const transport = new LarkBotTransport(createBot(), {
      onMessage: () => {},
      onBotProfile: (profile) => observedProfiles.push(profile),
    })

    const client = (transport as unknown as { client: { request: ReturnType<typeof vi.fn> } }).client
    client.request = vi.fn(async (req: { url: string }) => {
      if (req.url === '/open-apis/bot/v3/info/') {
        return {
          bot: {
            open_id: 'ou_bot_self',
            app_name: 'AlphaBot',
            avatar_url: 'https://cdn.example.com/bot-alpha.png',
          },
        }
      }
      if (req.url.startsWith('/open-apis/application/v6/applications/')) {
        return {
          data: {
            app: {
              app_name: 'AlphaBot',
              description: 'Fallback description',
              i18n: [
                {
                  i18n_key: 'zh_cn',
                  name: 'AlphaBot',
                  description: '24 小时在线研发协作分身',
                },
              ],
            },
          },
        }
      }
      return {}
    })

    const profile = await transport.fetchBotProfile()
    expect(profile).toMatchObject({
      openId: 'ou_bot_self',
      name: 'AlphaBot',
      avatarUrl: 'https://cdn.example.com/bot-alpha.png',
      description: '24 小时在线研发协作分身',
      cardCallback: {
        status: 'missing',
        callbackType: 'none',
        subscribedCallbacks: [],
        consoleUrl: 'https://open.feishu.cn/app/cli_alpha_001/event?tab=callback',
      },
    })
    expect(observedProfiles).toHaveLength(1)
    expect(transport.state.description).toBe('24 小时在线研发协作分身')
    expect(transport.state.cardCallback?.status).toBe('missing')
  })

  it('marks cardCallback ready when application/v6 reports websocket card.action.trigger', async () => {
    const transport = new LarkBotTransport(createBot(), { onMessage: () => {} })
    const client = (transport as unknown as { client: { request: ReturnType<typeof vi.fn> } }).client
    client.request = vi.fn(async (req: { url: string }) => {
      if (req.url === '/open-apis/bot/v3/info/') {
        return { bot: { open_id: 'ou_bot_self', app_name: 'AlphaBot' } }
      }
      if (req.url.startsWith('/open-apis/application/v6/applications/')) {
        return {
          data: {
            app: {
              app_name: 'AlphaBot',
              create_source: 'developer_console',
              callback_info: {
                callback_type: 'websocket',
                subscribed_callbacks: ['card.action.trigger'],
              },
            },
          },
        }
      }
      return {}
    })

    const profile = await transport.fetchBotProfile()
    expect(profile.cardCallback).toMatchObject({
      status: 'ready',
      callbackType: 'websocket',
      subscribedCallbacks: ['card.action.trigger'],
      createSource: 'developer_console',
    })
    expect(transport.getCardCallbackStatus()?.status).toBe('ready')
  })

  it.each([
    { code: 41050, data: { user: { open_id: 'ou_peer', union_id: 'on_other' } } },
    { data: { user: { open_id: 'ou_peer' } } },
    { code: 0, data: {} },
    { code: 0, data: { user: { union_id: 'on_other' } } },
    { code: 0, data: { user: { open_id: 'ou_other', union_id: 'on_other' } } },
    { code: 0, data: { user: { open_id: 'ou_peer', union_id: ' ' } } },
    { code: 0, data: { user: { open_id: 'ou_peer', union_id: 'open:ou_other' } } },
  ])('keeps invalid contact results out of the cache and backs off until retry %#', async response => {
    const bot = createBot()
    const transport = new LarkBotTransport(bot, { onMessage: () => {} })
    const client = (transport as unknown as { client: lark.Client }).client
    const get = vi.spyOn(client.contact.user, 'get').mockResolvedValueOnce(response)
      .mockResolvedValue({ code: 0, data: { user: { open_id: 'ou_peer', union_id: 'on_peer' } } })
    const verify = () => transport.verifyUserIdentity('ou_peer', bot.larkAppId, contactRequest())
    vi.useFakeTimers()
    try {
      expect(await transport.resolveUserSummary('ou_peer', 'Peer')).toEqual({ openId: 'ou_peer', name: 'Peer' })
      expect(transport.getCachedUserProfile('ou_peer')).toBeUndefined()
      await expect(verify()).rejects.toThrow('退避')
      expect(get).toHaveBeenCalledOnce()
      vi.advanceTimersByTime(5 * 60_000)
      expect(await verify()).toEqual({ openId: 'ou_peer', unionId: 'on_peer' })
      expect(get).toHaveBeenCalledTimes(2)
    } finally { vi.useRealTimers() }
  })

  it.each(['contact', 'credential'])('aborts the SDK %s connection without cancelling another lookup', async phase => {
    const bot = createBot()
    const transport = new LarkBotTransport(bot, { onMessage: () => {} })
    const client = (transport as unknown as { client: lark.Client }).client
    const received = Promise.withResolvers<string>()
    const closed = Promise.withResolvers<void>()
    let calls = 0
    const server = createServer((req, res) => {
      req.resume()
      if (++calls === 1) {
        res.once('close', () => closed.resolve())
        received.resolve(req.url!)
        return
      }
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ code: 0, data: { user: { open_id: 'ou_peer' } } }))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing test listener')
    // The SDK interprets a port in the contact URL as a path placeholder.
    client.domain = 'http://127.0.0.1'
    const base = `http://127.0.0.1:${address.port}`
    client.tokenManager.domain = base
    const sendHttp = client.httpInstance.request
    client.httpInstance.request = options =>
      sendHttp({ ...options, url: base + new URL(options.url!).pathname })
    client.disableTokenCache = phase === 'contact'
    const network = phase === 'contact'
      ? vi.spyOn(lark.defaultHttpInstance, 'request')
      : vi.spyOn(lark.defaultHttpInstance, 'post')
    const controller = new AbortController()
    const send = (signal: AbortSignal) =>
      transport.verifyUserIdentity('ou_peer', bot.larkAppId, { signal, deadlineMs: Date.now() + 10_000 })
    try {
      const pending = send(controller.signal)
      expect(await Promise.race([received.promise, pending])).toBe(phase === 'contact'
        ? '/open-apis/contact/v3/users/ou_peer?user_id_type=open_id'
        : '/open-apis/auth/v3/tenant_access_token/internal')
      const options = network.mock.calls[0]!.at(-1) as { signal: AbortSignal; timeout: number }
      expect(options.signal).toBe(controller.signal)
      expect(options.timeout).toBeGreaterThan(0)
      expect(options.timeout).toBeLessThanOrEqual(10_000)
      client.disableTokenCache = true
      const concurrent = send(new AbortController().signal)
      controller.abort()
      await expect(pending).rejects.toThrow()
      await closed.promise
      expect(await concurrent).toEqual({ openId: 'ou_peer' })
      expect(await send(new AbortController().signal)).toEqual({ openId: 'ou_peer' })
      expect(calls).toBe(3)
    } finally {
      controller.abort()
      network.mockRestore()
      server.closeAllConnections()
      server.close()
    }
  })

  it('does not let an outstanding request clear backoff after a concurrent failure', async () => {
    const bot = createBot()
    const transport = new LarkBotTransport(bot, { onMessage: () => {} })
    const client = (transport as unknown as { client: lark.Client }).client
    const earlier = Promise.withResolvers<Awaited<ReturnType<typeof client.contact.user.get>>>()
    const get = vi.spyOn(client.contact.user, 'get').mockReturnValueOnce(earlier.promise)
      .mockRejectedValue(new Error('offline'))
    const verify = () => transport.verifyUserIdentity('ou_peer', bot.larkAppId, contactRequest())
    const pending = verify()
    await expect(verify()).rejects.toThrow('offline')
    earlier.resolve({ code: 0, data: { user: { open_id: 'ou_peer' } } })
    await expect(pending).rejects.toThrow('退避')
    await expect(verify()).rejects.toThrow('退避')
    expect(get).toHaveBeenCalledTimes(2)
  })

  it('never attests an identity from a display cache or another app', async () => {
    const bot = createBot()
    const transport = new LarkBotTransport(bot, { onMessage: () => {} })
    const client = (transport as unknown as { client: lark.Client }).client
    const get = vi.spyOn(client.contact.user, 'get')
      .mockResolvedValueOnce({ code: 0, data: { user: { open_id: 'ou_peer', union_id: 'on_peer' } } })
      .mockRejectedValue(new Error('offline'))
    expect((await transport.resolveUserSummary('ou_peer'))?.unionId).toBe('on_peer')
    await expect(transport.verifyUserIdentity('ou_peer', 'cli_other', contactRequest())).rejects.toThrow('应用')
    expect(get).toHaveBeenCalledOnce()
    await expect(transport.verifyUserIdentity('ou_peer', bot.larkAppId, contactRequest())).rejects.toThrow('offline')
    await expect(transport.verifyUserIdentity('ou_peer', bot.larkAppId, contactRequest())).rejects.toThrow('退避')
    expect(get).toHaveBeenCalledTimes(2)
  })

  it('classifies is_agent=true as bot, enriches 41050 human avatars via directory lookup, and resolves peer bot avatars', async () => {
    const transport = new LarkBotTransport(createBot(), { onMessage: () => {} })
    const internalClient = (
      transport as unknown as {
        client: {
          request: ReturnType<typeof vi.fn>
          im: { chatMembers: { get: ReturnType<typeof vi.fn> } }
          contact: { user: { get: ReturnType<typeof vi.fn> } }
        }
      }
    ).client

    internalClient.request = vi.fn(async (req: { url: string }) => {
      if (req.url === '/open-apis/bot/v3/info/') {
        return { bot: { open_id: 'ou_bot_self', app_name: 'AlphaBot' } }
      }
      if (req.url.endsWith('/members/list')) {
        return {
          data: {
            bots: [
              { app_id: 'cli_alpha_001', member_id: 'ou_bot_self', name: 'AlphaBot' },
              { app_id: 'cli_peer_002', member_id: 'ou_peer_bot', name: 'PeerBot' },
            ],
            has_more: false,
          },
        }
      }
      if (req.url.endsWith('/members/bots')) {
        return {
          data: {
            items: [
              { bot_id: 'ou_bot_self', bot_name: 'AlphaBot' },
              { bot_id: 'ou_peer_bot', bot_name: 'PeerBot' },
            ],
            has_more: false,
          },
        }
      }
      return {}
    })

    internalClient.im.chatMembers.get = vi.fn(async ({ params }: { params: { member_id_type: string } }) => {
      if (params.member_id_type === 'user_id') {
        return {
          data: {
            items: [
              { member_id: 'emp_owner', name: 'Owner', is_agent: false },
              { member_id: 'emp_colleague', name: 'Colleague', is_agent: false },
              { member_id: 'emp_agent', name: 'AgentClone', is_agent: true },
            ],
            has_more: false,
          },
        }
      }
      return {
        data: {
          items: [
            { member_id: 'ou_owner', name: 'Owner', is_agent: false },
            { member_id: 'ou_colleague', name: 'Colleague', is_agent: false },
            { member_id: 'ou_agent_clone', name: 'AgentClone', is_agent: true },
          ],
          has_more: false,
        },
      }
    })

    internalClient.contact.user.get = vi.fn(async ({ path }: { path: { user_id: string } }) => {
      if (path.user_id === 'ou_owner') {
        return {
          code: 0,
          data: {
            user: {
              open_id: 'ou_owner',
              name: 'Owner',
              avatar: { avatar_72: 'https://cdn.example.com/owner.png' },
            },
          },
        }
      }
      const err = new Error('41050 no user authority error')
      throw err
    })

    const members = await transport.listChatMembersAndBots('oc_demo', {
      userDirectoryLookup: async (queries) => {
        expect(queries).toEqual(['Colleague'])
        return [
          {
            openId: 'ou_other_app_scoped_id',
            userId: 'emp_colleague',
            name: 'Colleague',
            avatarUrl: 'https://cdn.example.com/colleague.png',
          },
        ]
      },
      resolveBotAvatar: async (bot) => {
        if (bot.larkAppId === 'cli_peer_002') {
          return 'https://cdn.example.com/peer-bot.png'
        }
        return undefined
      },
    })

    expect(members).toEqual([
      {
        openId: 'ou_colleague',
        userId: 'emp_colleague',
        name: 'Colleague',
        memberType: 'user',
        avatarUrl: 'https://cdn.example.com/colleague.png',
      },
      {
        openId: 'ou_owner',
        name: 'Owner',
        memberType: 'user',
        avatarUrl: 'https://cdn.example.com/owner.png',
      },
      {
        openId: 'ou_agent_clone',
        name: 'AgentClone',
        memberType: 'bot',
      },
      {
        openId: 'ou_peer_bot',
        larkAppId: 'cli_peer_002',
        name: 'PeerBot',
        memberType: 'bot',
        avatarUrl: 'https://cdn.example.com/peer-bot.png',
      },
    ])
    expect(await transport.resolveUserSummary('ou_colleague')).toEqual({
      openId: 'ou_colleague', name: 'Colleague', avatarUrl: 'https://cdn.example.com/colleague.png',
    })
    await expect(transport.verifyUserIdentity('ou_colleague', createBot().larkAppId, contactRequest())).rejects.toThrow('退避')
    expect(internalClient.contact.user.get).toHaveBeenCalledTimes(2)
  })

  it('refuses blank/invisible-only sendReply payloads, ACKs inbound events without blocking on onMessage, and prevents WSClient leaks on concurrent start/stop', async () => {
    const logs: string[] = []
    let releaseMessageHandler!: () => void
    const onMessageStarted = vi.fn()
    const onChatMembershipChange = vi.fn()
    const onBotAddedToChat = vi.fn()

    const transport = new LarkBotTransport(createBot(), {
      onMessage: async () => {
        onMessageStarted()
        await new Promise<void>((resolve) => {
          releaseMessageHandler = resolve
        })
      },
      onChatMembershipChange,
      onBotAddedToChat,
      logger: (_level, msg) => logs.push(msg),
    })

    const internalClient = (
      transport as unknown as {
        client: {
          request: ReturnType<typeof vi.fn>
          im: {
            message: {
              create: ReturnType<typeof vi.fn>
              reply: ReturnType<typeof vi.fn>
            }
          }
        }
      }
    ).client
    internalClient.im.message.create = vi.fn()
    internalClient.im.message.reply = vi.fn()

    // 1. Blank / zero-width replies are refused at the transport boundary without hitting Feishu API
    expect(
      await transport.sendReply({ chatId: 'oc_demo', replyMode: 'chat', text: '\u200b' }),
    ).toEqual({})
    expect(
      await transport.sendReply({
        chatId: 'oc_demo',
        replyToMessageId: 'om_1',
        replyMode: 'reply',
        text: ' \u200c\uFEFF\n ',
      }),
    ).toEqual({})
    expect(internalClient.im.message.create).not.toHaveBeenCalled()
    expect(internalClient.im.message.reply).not.toHaveBeenCalled()
    expect(logs.some((l) => l.includes('Refused to send blank reply'))).toBe(true)

    // 2. Non-blocking ACK + subscribed event handlers + concurrent start/stop WSClient leak guard
    let capturedDispatcher: lark.EventDispatcher | undefined
    const closeSpy = vi.fn()
    let releaseProfile!: () => void
    internalClient.request = vi.fn(async (req: { url: string }) => {
      if (req.url === '/open-apis/bot/v3/info/') {
        await new Promise<void>((resolve) => {
          releaseProfile = resolve
        })
        return { bot: { open_id: 'ou_bot_self', app_name: 'AlphaBot' } }
      }
      return {}
    })

    const wsStartSpy = vi
      .spyOn(lark.WSClient.prototype, 'start')
      .mockImplementation(async function (this: lark.WSClient, params: { eventDispatcher: lark.EventDispatcher }) {
        capturedDispatcher = params.eventDispatcher
      })
    const wsCloseSpy = vi
      .spyOn(lark.WSClient.prototype, 'close')
      .mockImplementation(function () {
        closeSpy()
      })

    try {
      // Concurrent start() calls share one startup and only spawn one WSClient
      const p1 = transport.start()
      const p2 = transport.start()
      await vi.waitFor(() => expect(releaseProfile).toBeTypeOf('function'))
      releaseProfile()
      await Promise.all([p1, p2])
      expect(wsStartSpy).toHaveBeenCalledTimes(1)
      expect(capturedDispatcher).toBeDefined()

      // im.message.receive_v1 resolves immediately without awaiting slow onMessage (preventing Feishu 3s ACK timeout)
      const invokeResult = capturedDispatcher!.invoke(
        {
          schema: '2.0',
          header: { event_type: 'im.message.receive_v1' },
          event: {
            sender: { sender_id: { open_id: 'ou_user_1' }, sender_type: 'user' },
            message: {
              message_id: 'om_ack_fast',
              chat_id: 'oc_demo',
              chat_type: 'group',
              message_type: 'text',
              content: '{"text":"hello"}',
            },
          },
        },
        { needCheck: false },
      )
      await expect(invokeResult).resolves.toBeUndefined()
      await vi.waitFor(() => expect(onMessageStarted).toHaveBeenCalledTimes(1))
      releaseMessageHandler()

      // Common subscribed events are registered so SDK does not spam unhandled-event warnings
      await capturedDispatcher!.invoke(
        { schema: '2.0', header: { event_type: 'im.message.reaction.created_v1' }, event: {} },
        { needCheck: false },
      )
      await capturedDispatcher!.invoke(
        {
          schema: '2.0',
          header: { event_type: 'im.chat.member.bot.added_v1', event_id: 'ev_join_1' },
          event: {
            chat_id: 'oc_new_group',
            name: '新协作群',
            operator_id: { open_id: 'ou_inviter_1' },
          },
        },
        { needCheck: false },
      )
      expect(onChatMembershipChange).toHaveBeenCalledTimes(1)
      await vi.waitFor(() => expect(onBotAddedToChat).toHaveBeenCalledTimes(1))
      expect(onBotAddedToChat).toHaveBeenCalledWith(
        expect.objectContaining({
          botId: 'bot-alpha',
          chatId: 'oc_new_group',
          chatName: '新协作群',
          operatorOpenId: 'ou_inviter_1',
        }),
      )

      await transport.stop()
      expect(closeSpy).toHaveBeenCalledTimes(1)

      // Calling stop() mid-start (during fetchBotProfile) aborts startup without creating a zombie WSClient
      wsStartSpy.mockClear()
      let releaseAbortedProfile!: () => void
      internalClient.request = vi.fn(async (req: { url: string }) => {
        if (req.url === '/open-apis/bot/v3/info/') {
          await new Promise<void>((resolve) => {
            releaseAbortedProfile = resolve
          })
        }
        return {}
      })
      const startAborted = transport.start()
      await vi.waitFor(() => expect(releaseAbortedProfile).toBeTypeOf('function'))
      await transport.stop()
      releaseAbortedProfile()
      await startAborted
      expect(wsStartSpy).not.toHaveBeenCalled()
    } finally {
      wsStartSpy.mockRestore()
      wsCloseSpy.mockRestore()
    }
  })

  it('caps listMessages page_size to <= 50 and paginates via page_token when filtering non-thread om_* roots or fetching > 50 items', async () => {
    const transport = new LarkBotTransport(createBot(), { onMessage: () => {} })
    const internalClient = (
      transport as unknown as {
        client: {
          im: {
            message: {
              get: ReturnType<typeof vi.fn>
              list: ReturnType<typeof vi.fn>
            }
          }
        }
      }
    ).client

    // Non-thread message (no thread_id) -> falls back to chat list filtering by filterRootMessageId
    internalClient.im.message.get = vi.fn().mockResolvedValue({
      data: { items: [{ message_id: 'om_root_1' }] },
    })

    const observedPageSizes: number[] = []
    internalClient.im.message.list = vi.fn(
      async ({ params }: { params: { page_size: number; page_token?: string } }) => {
        observedPageSizes.push(params.page_size)
        expect(params.page_size).toBeLessThanOrEqual(50)
        if (!params.page_token) {
          return {
            data: {
              has_more: true,
              page_token: 'tok_page_2',
              items: [
                {
                  message_id: 'om_unrelated',
                  chat_id: 'oc_demo',
                  msg_type: 'text',
                  body: { content: '{"text":"unrelated"}' },
                  sender: { id: 'ou_other', sender_type: 'user' },
                  create_time: '2000',
                },
                {
                  message_id: 'om_reply_1',
                  root_id: 'om_root_1',
                  chat_id: 'oc_demo',
                  msg_type: 'text',
                  body: { content: '{"text":"second reply"}' },
                  sender: { id: 'ou_user_1', sender_type: 'user' },
                  create_time: '1900',
                },
              ],
            },
          }
        }
        return {
          data: {
            has_more: false,
            items: [
              {
                message_id: 'om_root_1',
                chat_id: 'oc_demo',
                msg_type: 'text',
                body: { content: '{"text":"initial root"}' },
                sender: { id: 'ou_user_1', sender_type: 'user' },
                create_time: '1000',
              },
            ],
          },
        }
      },
    )

    const threadMsgs = await transport.listMessages({
      chatId: 'oc_demo',
      threadId: 'om_root_1',
      limit: 30,
    })
    expect(observedPageSizes).toEqual([50, 50])
    expect(threadMsgs.map((m) => m.messageId)).toEqual(['om_root_1', 'om_reply_1'])

    // Unfiltered request with limit=75 must split into 50 + 25 pages
    observedPageSizes.length = 0
    internalClient.im.message.list = vi.fn(
      async ({ params }: { params: { page_size: number; page_token?: string } }) => {
        observedPageSizes.push(params.page_size)
        expect(params.page_size).toBeLessThanOrEqual(50)
        if (!params.page_token) {
          return {
            data: {
              has_more: true,
              page_token: 'tok_2',
              items: Array.from({ length: 50 }, (_, idx) => ({
                message_id: `om_p1_${idx}`,
                chat_id: 'oc_demo',
                msg_type: 'text',
                body: { content: `{"text":"msg ${idx}"}` },
                sender: { id: 'ou_user_1', sender_type: 'user' },
                create_time: String(3000 - idx),
              })),
            },
          }
        }
        return {
          data: {
            has_more: false,
            items: Array.from({ length: 25 }, (_, idx) => ({
              message_id: `om_p2_${idx}`,
              chat_id: 'oc_demo',
              msg_type: 'text',
              body: { content: `{"text":"older ${idx}"}` },
              sender: { id: 'ou_user_1', sender_type: 'user' },
              create_time: String(2000 - idx),
            })),
          },
        }
      },
    )

    const chatMsgs = await transport.listMessages({ chatId: 'oc_demo', limit: 75 })
    expect(observedPageSizes).toEqual([50, 25])
    expect(chatMsgs).toHaveLength(75)
  })

  it('keeps general history capped at 100 and scopes peer pages to the requested root', async () => {
    const transport = new LarkBotTransport(createBot(), { onMessage: () => {} })
    const sdk = (transport as unknown as {
      client: { im: { message: { get: ReturnType<typeof vi.fn>; list: ReturnType<typeof vi.fn> } } }
    }).client.im.message
    const makeItem = (id: string, sender = 'app', root = 'om_root') => ({
      message_id: id, root_id: root, msg_type: 'text',
      sender: { id: 'sender_' + sender, sender_type: sender },
    })
    sdk.list = vi.fn(async ({ params }) => ({ data: {
      has_more: true, page_token: 'more',
      items: Array.from({ length: 50 }, (_, i) => makeItem(`om_${params.page_token ?? 'first'}_${i}`)),
    } }))
    expect(await transport.listMessages({ chatId: 'oc_demo', limit: 400 })).toHaveLength(100)
    expect(sdk.list).toHaveBeenCalledTimes(2)

    sdk.get = vi.fn().mockResolvedValue({ data: { items: [makeItem('om_root')] } })
    sdk.list = vi.fn()
      .mockResolvedValueOnce({ data: {
        items: [makeItem('om_other', 'user', 'om_elsewhere'), makeItem('om_current')],
        has_more: true, page_token: 'next',
      } })
      .mockResolvedValueOnce({ data: {
        items: [makeItem('om_root'), makeItem('om_older')], has_more: true, page_token: 'unused',
      } })
    const options = { chatId: 'oc_demo', threadId: 'om_root', signal: new AbortController().signal }
    const pages = []
    for await (const page of transport.listPeerCollabHistoryPages(options)) {
      pages.push([page.complete, page.messages.map((m) => m.messageId)])
    }
    expect(pages).toEqual([[false, ['om_current']], [true, ['om_root']]])
    expect(sdk.list).toHaveBeenCalledTimes(2)
    sdk.get.mockRejectedValueOnce(new Error('root lookup interrupted'))
    await expect(transport.listPeerCollabHistoryPages(options).next()).rejects.toThrow('root lookup interrupted')
    expect(sdk.list).toHaveBeenCalledTimes(2)
  })

  it('normalizes and dispatches im.message.recalled_v1 without blocking ACK and recognizes 230006 recall errors', async () => {
    const recalledEvents: RecalledLarkMessageEvent[] = []
    const store = new InMemoryOutboundMessageContentStore()
    store.record({ messageId: 'om_recalled_1', botId: 'bot-alpha', chatId: 'oc_demo', text: '旧正文', updatedAtMs: 1 })
    let releaseRecallHandler!: () => void
    const transport = new LarkBotTransport(createBot(), {
      onMessage: () => {},
      onMessageRecalled: async (ev) => {
        recalledEvents.push(ev)
        await new Promise<void>((resolve) => {
          releaseRecallHandler = resolve
        })
      },
    }, { outboundMessageStore: store })

    const internalClient = (
      transport as unknown as { client: { request: ReturnType<typeof vi.fn> } }
    ).client
    internalClient.request = vi.fn(async () => ({
      bot: { open_id: 'ou_bot_self', app_name: 'AlphaBot' },
    }))

    let capturedDispatcher: lark.EventDispatcher | undefined
    const wsStartSpy = vi
      .spyOn(lark.WSClient.prototype, 'start')
      .mockImplementation(async function (this: lark.WSClient, params: { eventDispatcher: lark.EventDispatcher }) {
        capturedDispatcher = params.eventDispatcher
      })
    const wsCloseSpy = vi
      .spyOn(lark.WSClient.prototype, 'close')
      .mockImplementation(function () {})

    try {
      await transport.start()
      expect(capturedDispatcher).toBeDefined()

      const invokePromise = capturedDispatcher!.invoke(
        {
          schema: '2.0',
          header: { event_id: 'evt_recall_1', event_type: 'im.message.recalled_v1' },
          event: {
            message_id: 'om_recalled_1',
            chat_id: 'oc_demo',
            recall_time: '1730000000000',
            recall_type: 'message_owner',
          },
        },
        { needCheck: false },
      )
      await expect(invokePromise).resolves.toBeUndefined()
      expect(store.isRecalled('om_recalled_1')).toBe(true)
      expect(store.getMany(['om_recalled_1']).size).toBe(0)
      await vi.waitFor(() => expect(recalledEvents).toHaveLength(1))
      expect(recalledEvents[0]).toMatchObject({
        botId: 'bot-alpha',
        larkAppId: 'cli_alpha_001',
        messageId: 'om_recalled_1',
        chatId: 'oc_demo',
        recallTimeMs: 1730000000000,
        recallType: 'message_owner',
      })
      releaseRecallHandler()
      await transport.stop()
    } finally {
      wsStartSpy.mockRestore()
      wsCloseSpy.mockRestore()
    }

    expect(
      isLarkMessageRecalledError(
        Object.assign(new Error('400'), { response: { data: { code: 230006, msg: 'recalled' } } }),
      ),
    ).toBe(true)
    expect(isLarkMessageRecalledError('code=230006 message recalled')).toBe(true)
    expect(isLarkMessageRecalledError(new Error('code=230002 not in chat'))).toBe(false)
  })

  it('destroys stream and returns undefined when downloadResourceBuffer exceeds maxBytes or times out', async () => {
    const logs: string[] = []
    const transport = new LarkBotTransport(createBot(), {
      onMessage: () => {},
      logger: (_level, msg) => logs.push(msg),
    })

    const internalClient = (
      transport as unknown as {
        client: {
          im: {
            messageResource: {
              get: ReturnType<typeof vi.fn>
            }
          }
        }
      }
    ).client

    // 1. Oversized stream -> immediately destroyed without buffering full payload
    let destroyedOnOverflow = false
    let emittedChunks = 0
    internalClient.im.messageResource.get = vi.fn().mockResolvedValue({
      getReadableStream: () => {
        const stream = {
          destroy: vi.fn(() => {
            destroyedOnOverflow = true
          }),
          async *[Symbol.asyncIterator]() {
            for (let i = 0; i < 10; i += 1) {
              if (destroyedOnOverflow) break
              emittedChunks += 1
              yield Buffer.alloc(60, 0x41)
            }
          },
        }
        return stream
      },
    })
    const oversized = await transport.downloadResourceBuffer('om_big', 'file_big', 'file', {
      maxBytes: 100,
    })
    expect(oversized).toBeUndefined()
    expect(destroyedOnOverflow).toBe(true)
    expect(emittedChunks).toBeLessThanOrEqual(2)
    expect(logs.some((l) => l.includes('exceeded limit'))).toBe(true)

    // 2. Stalled stream -> destroyed on timeout
    let destroyedOnTimeout = false
    internalClient.im.messageResource.get = vi.fn().mockResolvedValue({
      getReadableStream: () => {
        let rejectNext: ((err: Error) => void) | undefined
        return {
          destroy: vi.fn((err?: Error) => {
            destroyedOnTimeout = true
            rejectNext?.(err ?? new Error('destroyed'))
          }),
          [Symbol.asyncIterator]() {
            return {
              next: () =>
                new Promise<IteratorResult<Buffer>>((_resolve, reject) => {
                  rejectNext = reject
                }),
            }
          },
        }
      },
    })
    const stalled = await transport.downloadResourceBuffer('om_slow', 'file_slow', 'file', {
      timeoutMs: 30,
    })
    expect(stalled).toBeUndefined()
    expect(destroyedOnTimeout).toBe(true)
    expect(logs.some((l) => l.includes('timed out'))).toBe(true)
  })

  it('populates memberProfileCache on listChatMembersAndBots and skips contact.user.get when resolveUserDetails is false', async () => {
    const transport = new LarkBotTransport(createBot(), { onMessage: () => {} })
    const internalClient = (
      transport as unknown as {
        client: {
          request: ReturnType<typeof vi.fn>
          im: { chatMembers: { get: ReturnType<typeof vi.fn> } }
          contact: { user: { get: ReturnType<typeof vi.fn> } }
        }
      }
    ).client

    internalClient.request = vi.fn(async (req: { url: string }) => {
      if (req.url === '/open-apis/bot/v3/info/') {
        return { bot: { open_id: 'ou_bot_self', app_name: 'AlphaBot' } }
      }
      if (req.url.endsWith('/members/list')) {
        return {
          data: {
            bots: [
              { app_id: 'cli_alert_01', member_id: 'ou_alert_bot', name: 'Alert Bot' },
            ],
            has_more: false,
          },
        }
      }
      if (req.url.endsWith('/members/bots')) {
        return { data: { items: [], has_more: false } }
      }
      return {}
    })
    internalClient.im.chatMembers.get = vi.fn(async () => ({
      data: {
        items: [
          { member_id: 'ou_colleague_41050', name: '林晓', is_agent: false },
        ],
        has_more: false,
      },
    }))
    internalClient.contact.user.get = vi.fn(async () => {
      throw new Error('should not call contact.user.get when resolveUserDetails is false')
    })

    const members = await transport.listChatMembersAndBots('oc_alert', {
      resolveUserDetails: false,
      resolveBotAvatar: async (bot) =>
        bot.larkAppId === 'cli_alert_01' ? 'https://cdn.example.com/alert-bot.png' : undefined,
    })

    expect(internalClient.contact.user.get).not.toHaveBeenCalled()
    expect(members).toEqual([
      { openId: 'ou_colleague_41050', name: '林晓', memberType: 'user' },
      {
        openId: 'ou_alert_bot',
        larkAppId: 'cli_alert_01',
        name: 'Alert Bot',
        memberType: 'bot',
        avatarUrl: 'https://cdn.example.com/alert-bot.png',
      },
    ])

    expect(transport.getCachedUserName('ou_alert_bot')).toBe('Alert Bot')
    expect(transport.getCachedUserProfile('ou_alert_bot')).toEqual({
      openId: 'ou_alert_bot',
      name: 'Alert Bot',
      avatarUrl: 'https://cdn.example.com/alert-bot.png',
    })
    expect(transport.getCachedUserName('ou_colleague_41050')).toBe('林晓')
    expect(transport.getCachedUserProfile('ou_colleague_41050')).toEqual({
      openId: 'ou_colleague_41050',
      name: '林晓',
    })
  })

  it('extracts app creator open_id via application/v6 with user_id_type=open_id and resolves open_id by email', async () => {
    const observedProfiles: LarkBotProfile[] = []
    const transport = new LarkBotTransport(createBot(), {
      onMessage: () => {},
      onBotProfile: (profile) => observedProfiles.push(profile),
    })
    const client = (transport as unknown as { client: { request: ReturnType<typeof vi.fn> } }).client

    // 1. Primary creator_id (ou_*) with explicit user_id_type=open_id
    const seenParams: Array<Record<string, unknown> | undefined> = []
    client.request = vi.fn(async (req: { url: string; params?: Record<string, unknown> }) => {
      if (req.url === '/open-apis/bot/v3/info/') {
        return { bot: { open_id: 'ou_bot_self', app_name: 'AlphaBot' } }
      }
      if (req.url.startsWith('/open-apis/application/v6/applications/')) {
        seenParams.push(req.params)
        return {
          data: {
            app: {
              app_name: 'AlphaBot',
              creator_id: 'ou_creator_primary',
              owner: { type: 2, owner_id: 'ou_owner_secondary' },
            },
          },
        }
      }
      return {}
    })

    const primaryProfile = await transport.fetchBotProfile()
    expect(seenParams[0]).toEqual({ lang: 'zh_cn', user_id_type: 'open_id' })
    expect(primaryProfile.creatorOpenId).toBe('ou_creator_primary')
    expect(transport.state.creatorOpenId).toBe('ou_creator_primary')
    expect(observedProfiles.at(-1)?.creatorOpenId).toBe('ou_creator_primary')

    // 2. Falls back to owner.owner_id when creator_id is absent and owner.type === 2; ignores non-ou_ IDs
    const transportOwnerFallback = new LarkBotTransport(createBot(), { onMessage: () => {} })
    const fallbackClient = (
      transportOwnerFallback as unknown as { client: { request: ReturnType<typeof vi.fn> } }
    ).client
    fallbackClient.request = vi.fn(async (req: { url: string }) => {
      if (req.url === '/open-apis/bot/v3/info/') {
        return { bot: { open_id: 'ou_bot_self', app_name: 'AlphaBot' } }
      }
      if (req.url.startsWith('/open-apis/application/v6/applications/')) {
        return {
          data: {
            app: {
              app_name: 'AlphaBot',
              owner: { type: 2, owner_id: 'ou_self_built_owner' },
            },
          },
        }
      }
      return {}
    })
    const ownerProfile = await transportOwnerFallback.fetchBotProfile()
    expect(ownerProfile.creatorOpenId).toBe('ou_self_built_owner')

    // Non-ou_ creator_id or non-type-2 owner_id is ignored
    const transportNonOpenId = new LarkBotTransport(createBot(), { onMessage: () => {} })
    const nonOpenIdClient = (
      transportNonOpenId as unknown as { client: { request: ReturnType<typeof vi.fn> } }
    ).client
    nonOpenIdClient.request = vi.fn(async (req: { url: string }) => {
      if (req.url === '/open-apis/bot/v3/info/') {
        return { bot: { open_id: 'ou_bot_self', app_name: 'AlphaBot' } }
      }
      if (req.url.startsWith('/open-apis/application/v6/applications/')) {
        return {
          data: {
            app: {
              app_name: 'AlphaBot',
              creator_id: 'emp_raw_user_id',
              owner: { type: 1, owner_id: 'ou_isv_owner' },
            },
          },
        }
      }
      return {}
    })
    const ignoredProfile = await transportNonOpenId.fetchBotProfile()
    expect(ignoredProfile.creatorOpenId).toBeUndefined()

    // 3. resolveOpenIdByEmail resolves ou_* and degrades cleanly on failure or non-ou_ IDs
    client.request = vi.fn(async (req: { url: string; data?: { emails?: string[] } }) => {
      if (req.url === '/open-apis/contact/v3/users/batch_get_id') {
        const email = req.data?.emails?.[0]
        if (email === 'alex@example.com') {
          return { data: { user_list: [{ email, user_id: 'ou_alex_email' }] } }
        }
        if (email === 'invalid@example.com') {
          return { data: { user_list: [{ email, user_id: 'not_an_open_id' }] } }
        }
        throw new Error('permission denied')
      }
      return {}
    })
    expect(await transport.resolveOpenIdByEmail('alex@example.com')).toBe('ou_alex_email')
    expect(await transport.resolveOpenIdByEmail('invalid@example.com')).toBeUndefined()
    expect(await transport.resolveOpenIdByEmail('blocked@example.com')).toBeUndefined()
    expect(await transport.resolveOpenIdByEmail('not-an-email')).toBeUndefined()
  })

  it('sends prebuilt rich-text post payloads with hr divider and muted footer via sendReply', async () => {
    const bot = createBot()
    const transport = new LarkBotTransport(bot, { onMessage: () => {} })
    const replySpy = vi.fn(async () => ({ data: { message_id: 'om_post_footer_1' } }))
    const client = (
      transport as unknown as {
        client: { im: { message: { reply: ReturnType<typeof vi.fn> } } }
      }
    ).client
    client.im.message.reply = replySpy

    const post = buildReplyPost({
      markdown: '正文结论',
      bot,
      modelLabel: 'Codex · GPT-6.1-Sol',
      sessionUrl: 'http://127.0.0.1:3980/#session=s_post',
    })
    const res = await transport.sendReply({
      chatId: 'oc_team',
      replyToMessageId: 'om_origin_1',
      replyMode: 'new-topic',
      text: '正文结论',
      post,
    })

    expect(res.messageId).toBe('om_post_footer_1')
    expect(replySpy).toHaveBeenCalledTimes(1)
    const callArg = replySpy.mock.calls[0]?.[0] as {
      data?: { msg_type?: string; content?: string; reply_in_thread?: boolean }
    }
    expect(callArg?.data?.msg_type).toBe('post')
    expect(callArg?.data?.reply_in_thread).toBe(true)
    expect(JSON.parse(callArg?.data?.content ?? '{}')).toEqual(post)
  })
})
