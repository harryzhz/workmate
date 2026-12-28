import { describe, expect, it, vi } from 'vitest'
import {
  LarkBotConfigSchema,
  LarkBotTransport,
  LarkGroupConfigSchema,
  type InboundLarkMessage,
  type PeerCollabTurnMeta,
} from '@workmate/channel-lark'
import { InboundPipeline, type InboundPipelineHost } from '../src/inbound-pipeline.js'
import { PeerCollabService } from '../src/peer/collab-service.js'

const thread = { chatId: 'oc_team', threadId: 'omt_delivery', rootId: 'om_origin' }

function item(messageId: string, sender: string, msgType = 'text') {
  return {
    message_id: messageId,
    msg_type: msgType,
    sender: { id: sender, sender_type: sender === 'ou_human' ? 'user' : 'app' },
  }
}

type Item = ReturnType<typeof item>
type PageRequest = { params: { page_size: number; page_token?: string } }

function host(name: string, peer: string, maxHops = 30) {
  const bot = LarkBotConfigSchema.parse({
    id: name, name, larkAppId: 'cli_' + name, larkAppSecret: 'sec_test',
    defaultWorkingDir: '/tmp/demo', groupAccessMode: 'all_joined',
  })
  const group = LarkGroupConfigSchema.parse({
    key: name + ':' + thread.chatId, botId: name, chatId: thread.chatId, enabled: true,
    collab: { enabled: true, maxHops, peers: [{ openId: 'ou_' + peer, larkAppId: 'cli_' + peer }] },
  })
  const transport = new LarkBotTransport(bot, { onMessage: () => {} })
  // Keep real history pagination, but never send a reaction or the simulated agent error to Feishu.
  vi.spyOn(transport, 'addReaction').mockResolvedValue(undefined)
  vi.spyOn(transport, 'sendReply').mockResolvedValue({})
  const list = vi.fn<(req: PageRequest) => Promise<unknown>>()
  const sdk = (transport as unknown as { client: { im: { message: { list: typeof list } } } }).client
  sdk.im.message.list = list
  const ctx = { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never
  const blocked = vi.fn()
  const store = {
    getBot: () => bot, listBots: () => [bot], getGroup: () => group, getBinding: vi.fn(),
    resolveChatName: () => 'Demo', resolveGroupWorkspaceName: () => 'Demo',
    listSeenMessages: () => [], rememberSeenMessage: vi.fn(), upsertPendingTurn: vi.fn(),
    deletePendingTurn: vi.fn(), listPendingTurns: () => [], recordMetric: vi.fn(),
    recordEvent: vi.fn(), recordPeerCollabEvent: blocked,
  } as unknown as InboundPipelineHost['store']
  const connections = {
    listBotStatuses: () => [], isActiveTransport: () => true, getTransport: () => transport,
    resolveGroupMemberProfile: vi.fn(async () => undefined),
  } as unknown as InboundPipelineHost['connections']
  const decisions: PeerCollabTurnMeta[] = []
  const acquireAgent = vi.fn(async (_bot, _msg, decision) => {
    decisions.push(decision.peerCollab)
    throw new Error('stop before running the agent')
  })
  const service = new PeerCollabService({
    ctx, store, connections, getFacade: () => ({}) as never, getInbound: () => pipeline,
  })
  const pipeline: InboundPipeline = new InboundPipeline({
    ctx, store, connections, peerCollab: service, sessions: { acquireAgent } as never,
    runtimes: { list: async () => [] } as never, titleGuard: {} as never,
    shutdownSignal: new AbortController().signal, isDisposed: () => false, sessionWebUrl: () => '',
  })
  const receive = (messageId: string, human = false) => {
    const msg: InboundLarkMessage = {
      ...thread, botId: name, larkAppId: bot.larkAppId, botOpenId: 'ou_' + name,
      messageId, chatType: 'group', msgType: 'text', senderType: human ? 'user' : 'bot',
      senderOpenId: human ? 'ou_human' : 'ou_' + peer, text: '@_user_1 请复核本次改动',
      mentions: human ? [] : [{ key: '@_user_1', openId: 'ou_' + name, name }],
      rawContent: '', imageKeys: [], createTimeMs: Date.now(),
    }
    return pipeline.handleInbound(name, transport, msg)
  }
  return { name, receive, list, decisions, blocked, pipeline }
}

describe('cross-host peer history', () => {
  it.each([[30, 1], [30, 5], [10, 1]])(
    'enforces %i hops across independent hosts with %i attachment(s) per turn',
    async (limit, fileCount) => {
      const hosts = [host('alpha', 'beta', limit), host('beta', 'alpha', limit)]
      const history: Item[] = [item(thread.rootId, 'ou_human')]
      for (const h of hosts) {
        h.list.mockImplementation(async ({ params }) => {
          const offset = Number(params.page_token ?? 0)
          const end = offset + params.page_size
          return { data: {
            items: history.slice(offset, end),
            has_more: end < history.length,
            page_token: String(end),
          } }
        })
      }

      for (let hop = 1; hop <= limit + 1; hop++) {
        const sender = hosts[(hop - 1) % 2]!
        const receiver = hosts[hop % 2]!
        const types = ['interactive', 'interactive', ...Array(fileCount).fill('file'), 'text']
        for (const [n, type] of types.entries()) {
          history.unshift(item(`om_${hop}_${n}`, 'cli_' + sender.name, type))
        }
        receiver.list.mockClear()
        const before = receiver.decisions.length
        await receiver.receive(history[0]!.message_id)
        if (hop <= limit) {
          expect(receiver.decisions[before]).toMatchObject({ hopCount: hop, maxHops: limit, finalRound: hop === limit })
        } else {
          expect(receiver.decisions).toHaveLength(before)
          expect(receiver.blocked).toHaveBeenCalledWith(expect.objectContaining({ kind: 'blocked', hopCount: limit }))
        }
        if (limit === 30 && hop >= 29) expect(receiver.list.mock.calls.length).toBeGreaterThanOrEqual(3)
      }

      history.unshift(item('om_reset', 'ou_human', 'file'))
      await Promise.all(hosts.map((h) => h.receive('om_reset', true)))
      history.unshift(item('om_after_reset', 'cli_alpha'))
      hosts[1]!.list.mockClear()
      await hosts[1]!.receive('om_after_reset')
      expect(hosts[1]!.decisions.at(-1)).toMatchObject({ hopCount: 1, finalRound: false })
      expect(hosts[1]!.list).toHaveBeenCalledTimes(1)
    },
  )

  it.each([
    ['missing-token', 1], ['repeat-token', 2], ['empty', 2],
    ['error', 2], ['unknown-end', 1], ['page-cap', 8],
  ] as const)(
    'blocks incomplete history (%s) without advancing the counter',
    async (fault, expectedPages) => {
      const h = host('alpha', 'beta')
      h.list.mockImplementation(async ({ params }) => {
        if (params.page_token) {
          if (fault === 'error') throw new Error('network interrupted')
          if (fault === 'empty') return { data: { items: [], has_more: false } }
        }
        const token = fault === 'page-cap' ? String(h.list.mock.calls.length) : 'more'
        return { data: {
          items: [item('om_current', 'cli_beta')],
          has_more: fault === 'unknown-end' ? undefined : true,
          page_token: fault === 'missing-token' ? undefined : token,
        } }
      })
      await h.receive('om_current')
      expect(h.decisions).toEqual([])
      expect(h.blocked).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'blocked', summary: expect.stringContaining('历史不完整'),
      }))
      expect(h.blocked.mock.calls[0]![0].hopCount).toBeUndefined()
      expect(h.list).toHaveBeenCalledTimes(expectedPages)
      h.list.mockResolvedValue({ data: { items: [item('om_next', 'cli_beta')], has_more: false } })
      await h.receive('om_next')
      expect(h.decisions[0]).toMatchObject({ hopCount: 1 })
    },
  )

  it('stops once enough speakers prove the limit, even when older pages remain', async () => {
    const h = host('alpha', 'beta', 2)
    h.list.mockResolvedValueOnce({ data: {
      items: [item('om_third', 'cli_beta'), item('om_second', 'cli_alpha'), item('om_first', 'cli_beta')],
      has_more: true, page_token: 'unused',
    } })
    await h.receive('om_third')
    expect(h.list).toHaveBeenCalledOnce()
    expect(h.decisions).toEqual([])
    expect(h.blocked).toHaveBeenCalledWith(expect.objectContaining({ hopCount: 2 }))
  })

  it.each(['deadline', 'reset'])('stops paging after %s even if the SDK resolves late', async cause => {
    vi.useFakeTimers()
    try {
      const h = host('alpha', 'beta')
      let resolvePage!: (value: unknown) => void
      const late = new Promise<unknown>((resolve) => { resolvePage = resolve })
      const page = { data: { items: [item('om_slow', 'cli_beta')], has_more: true, page_token: 'second' } }
      h.list.mockResolvedValueOnce(page).mockReturnValueOnce(late)
      const pending = h.receive('om_slow')
      await vi.advanceTimersByTimeAsync(0)
      expect(h.list).toHaveBeenCalledTimes(2)
      if (cause === 'reset') {
        h.pipeline.retireThreadParticipation(h.name, thread.chatId, new Set([`cli_alpha:${thread.chatId}:${thread.threadId}`]))
      }
      await vi.advanceTimersByTimeAsync(cause === 'deadline' ? 2_000 : 0)
      expect(vi.getTimerCount()).toBe(0)
      await pending
      expect(h.blocked).toHaveBeenCalledTimes(cause === 'deadline' ? 1 : 0)
      expect(h.decisions).toEqual([])
      resolvePage({ data: { ...page.data, page_token: 'third' } })
      await vi.advanceTimersByTimeAsync(1)
      expect(h.list).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })
})
