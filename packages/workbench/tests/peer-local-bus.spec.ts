import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  LarkBotConfigSchema,
  type InboundLarkMessage,
  type LarkBotTransport,
} from '@workmate/channel-lark'
import { resolveFeishuApprovalOrigin } from '../src/approval-policy.js'
import { MemberIdentityService } from '../src/identity/identity-service.js'
import { PeerCollabService } from '../src/peer/collab-service.js'
import {
  DEFAULT_PEER_ASK_TIMEOUT_MS,
  LocalPeerBus,
  MAX_PEER_ASK_TIMEOUT_MS,
} from '../src/peer/local-bus.js'
import { handleSlashCommand } from '../src/slash-commands.js'
import { LarkBridgeStore } from '../src/store.js'

const tempDirs: string[] = []

function createTempStore(): LarkBridgeStore {
  const dir = mkdtempSync(join(tmpdir(), 'workmate-local-bus-'))
  tempDirs.push(dir)
  return new LarkBridgeStore(dir)
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeBot(id: string, name: string, appId: string) {
  return LarkBotConfigSchema.parse({
    id,
    name,
    larkAppId: appId,
    larkAppSecret: `sec_${id}`,
    defaultWorkingDir: tmpdir(),
    groupAccessMode: 'all_joined',
    role: { enabled: true, name: `${name}专家`, systemPrompt: '' },
  })
}

function seedTwoLocalBots(store: LarkBridgeStore) {
  const botA = store.upsertBot(makeBot('bot-a', 'Alpha', 'cli_a'))
  const botB = store.upsertBot(makeBot('bot-b', 'Beta', 'cli_b'))
  const botC = store.upsertBot(makeBot('bot-c', 'Gamma', 'cli_c'))
  const groupA = store.upsertGroup({
    botId: botA.id,
    chatId: 'oc_team',
    chatName: '研发群',
    enabled: true,
    collab: {
      enabled: true,
      maxHops: 4,
      peers: [
        { openId: 'ou_beta', larkAppId: 'cli_b', localBotId: 'bot-b', name: 'Beta', roleSummary: '后端' },
        { openId: 'ou_gamma', larkAppId: 'cli_c', localBotId: 'bot-c', name: 'Gamma', roleSummary: 'QA' },
        { openId: 'ou_remote', larkAppId: 'cli_r', localBotId: '', name: 'Remote', roleSummary: '跨机' },
      ],
    },
  })
  const groupB = store.upsertGroup({
    botId: botB.id,
    chatId: 'oc_team',
    chatName: '研发群',
    enabled: true,
    collab: {
      enabled: true,
      maxHops: 4,
      peers: [
        { openId: 'ou_alpha', larkAppId: 'cli_a', localBotId: 'bot-a', name: 'Alpha', roleSummary: '架构' },
        { openId: 'ou_gamma', larkAppId: 'cli_c', localBotId: 'bot-c', name: 'Gamma', roleSummary: 'QA' },
      ],
    },
  })
  const groupC = store.upsertGroup({
    botId: botC.id,
    chatId: 'oc_team',
    chatName: '研发群',
    enabled: true,
    collab: {
      enabled: true,
      maxHops: 4,
      peers: [
        { openId: 'ou_alpha', larkAppId: 'cli_a', localBotId: 'bot-a', name: 'Alpha', roleSummary: '架构' },
        { openId: 'ou_beta', larkAppId: 'cli_b', localBotId: 'bot-b', name: 'Beta', roleSummary: '后端' },
      ],
    },
  })
  return { botA, botB, botC, groupA, groupB, groupC }
}

describe('LocalPeerBus — zero-tail handoff, deterministic multi-@ arbitration & peer ask', () => {
  it('deterministically serializes same-host multi-@ mentions and dispatches zero-tail local handoffs', async () => {
    const store = createTempStore()
    try {
      const { botA, botB, groupA, groupB } = seedTwoLocalBots(store)
      const transportA = { state: { botOpenId: 'ou_alpha' }, sendProactiveMessage: vi.fn() } as unknown as LarkBotTransport
      const transportB = { state: { botOpenId: 'ou_beta' }, sendProactiveMessage: vi.fn() } as unknown as LarkBotTransport
      const receivedInbound: Array<{ botId: string; msg: InboundLarkMessage }> = []

      const connections = {
        listBotStatuses: vi.fn(() => [
          { botId: 'bot-a', larkAppId: 'cli_a', name: 'Alpha', enabled: true, connected: true, botOpenId: 'ou_alpha', activeBindings: 0 },
          { botId: 'bot-b', larkAppId: 'cli_b', name: 'Beta', enabled: true, connected: true, botOpenId: 'ou_beta', activeBindings: 0 },
        ]),
        getTransport: vi.fn((id: string) => (id === 'bot-a' ? transportA : id === 'bot-b' ? transportB : undefined)),
        transportFor: vi.fn((b: { id: string }) => (b.id === 'bot-a' ? transportA : transportB)),
      }
      const inbound = {
        handleInbound: vi.fn(async (botId: string, _t: unknown, msg: InboundLarkMessage) => {
          receivedInbound.push({ botId, msg })
        }),
      }
      const collabService = new PeerCollabService({
        ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never,
        store,
        connections: connections as never,
        getFacade: () => ({}) as never,
        getInbound: () => inbound as never,
      })
      const bus = new LocalPeerBus({
        ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never,
        store,
        connections: connections as never,
        sessions: {} as never,
        shutdownSignal: new AbortController().signal,
        getFacade: () => ({}) as never,
        getInbound: () => inbound as never,
        getCollabService: () => collabService,
      })
      collabService.attachLocalBus(bus)

      // 1. Multi-@ arbitration: human mentions Alpha then Beta -> Alpha leads, Beta deterministically yields
      const multiMentionMsg: InboundLarkMessage = {
        botId: 'bot-a',
        larkAppId: 'cli_a',
        botOpenId: 'ou_alpha',
        messageId: 'om_multi_1',
        chatId: 'oc_team',
        chatType: 'group',
        msgType: 'text',
        senderOpenId: 'ou_human',
        senderType: 'user',
        text: '@_user_1 @_user_2 讨论方案',
        rawContent: '{}',
        mentions: [
          { key: '@_user_1', openId: 'ou_alpha', name: 'Alpha' },
          { key: '@_user_2', openId: 'ou_beta', name: 'Beta' },
        ],
        imageKeys: [],
        createTimeMs: Date.now(),
      }
      const resA = await collabService.arbitrateMultiMention(botA, transportA, multiMentionMsg, groupA)
      expect(resA.action).toBe('lead')
      const resB = await collabService.arbitrateMultiMention(
        botB,
        transportB,
        { ...multiMentionMsg, botId: 'bot-b', larkAppId: 'cli_b', botOpenId: 'ou_beta' },
        groupB,
      )
      expect(resB).toMatchObject({
        action: 'yield',
        mode: 'local',
        coordinatorOpenId: 'ou_alpha',
      })

      // 2. Zero-tail local handoff: delivers synthetic inbound to BotB without calling Feishu sendProactiveMessage
      const delivered = await bus.dispatchLocalHandoff({
        bot: botA,
        transport: transportA,
        msg: multiMentionMsg,
        decision: {
          action: 'agent',
          trigger: 'mention',
          routeKey: 'cli_a:oc_team:om_multi_1',
          replyMode: 'new-topic',
          sessionMode: 'thread',
          workingDir: botA.defaultWorkingDir,
          workspaceName: 'demo',
          agentPreset: 'standard',
          turnReminders: [],
          userText: '讨论方案',
          promptText: '讨论方案',
          useCard: true,
          sendIntermediateMessages: false,
          allowSilentEmptyReply: false,
          autoCloseAfterCompletion: false,
        },
        pending: {
          targetOpenId: 'ou_beta',
          targetName: 'Beta',
          targetLocalBotId: 'bot-b',
          targetAppId: 'cli_b',
          mode: 'local',
          summary: '架构已定，请补充后端接口细节',
          artifacts: [{ kind: 'doc', value: 'https://example.feishu.cn/docx/1' }],
          files: [],
          stagedAtMs: Date.now(),
        },
        traceId: 'tr_local',
        sessionId: 'sess_a',
        deliveredRouteKey: 'cli_a:oc_team:om_multi_1',
        sentReply: { messageId: 'om_card_a', rootId: 'om_multi_1', threadId: 'omt_1' },
        replyText: '我的架构提案如下...',
        hopIndex: 1,
      })

      expect(delivered.delivered).toBe(true)
      expect(transportA.sendProactiveMessage).not.toHaveBeenCalled()
      await vi.waitFor(() => expect(receivedInbound).toHaveLength(1))
      expect(receivedInbound[0]!.botId).toBe('bot-b')
      expect(receivedInbound[0]!.msg.localBusSynthetic).toBe(true)
      expect(receivedInbound[0]!.msg.replyAnchorMessageId).toBe('om_multi_1')
      expect(receivedInbound[0]!.msg.threadId).toBe('omt_1')
      expect(receivedInbound[0]!.msg.senderOpenId).toBe('ou_alpha')
    } finally {
      store.close()
    }
  })

  it('executes synchronous local peer ask with cross-app human backtrace, rejects cross-host, cycles, depth>2, and cascades cancel', async () => {
    const store = createTempStore()
    try {
      const { botA, botB, botC } = seedTwoLocalBots(store)
      // Seed cross-app union_id mapping for the human initiator
      store.upsertSenderProfile({
        botId: botA.id,
        openId: 'ou_harry_in_a',
        unionId: 'on_harry_union',
        name: 'Harry',
        senderType: 'user',
      })
      store.upsertSenderProfile({
        botId: botB.id,
        openId: 'ou_harry_in_b',
        unionId: 'on_harry_union',
        name: 'Harry',
        senderType: 'user',
      })

      const transportA = { state: { botOpenId: 'ou_alpha' } } as unknown as LarkBotTransport
      const transportB = { state: { botOpenId: 'ou_beta' } } as unknown as LarkBotTransport
      const transportC = { state: { botOpenId: 'ou_gamma' } } as unknown as LarkBotTransport

      const connections = {
        listBotStatuses: vi.fn(() => [
          { botId: 'bot-a', larkAppId: 'cli_a', name: 'Alpha', enabled: true, connected: true, botOpenId: 'ou_alpha', activeBindings: 1 },
          { botId: 'bot-b', larkAppId: 'cli_b', name: 'Beta', enabled: true, connected: true, botOpenId: 'ou_beta', activeBindings: 0 },
          { botId: 'bot-c', larkAppId: 'cli_c', name: 'Gamma', enabled: true, connected: true, botOpenId: 'ou_gamma', activeBindings: 0 },
        ]),
        getTransport: vi.fn((id: string) =>
          id === 'bot-a' ? transportA : id === 'bot-b' ? transportB : id === 'bot-c' ? transportC : undefined,
        ),
        transportFor: vi.fn((b: { id: string }) =>
          b.id === 'bot-a' ? transportA : b.id === 'bot-b' ? transportB : transportC,
        ),
      }

      const execContexts = new Map<string, Record<string, unknown>>()
      execContexts.set('sess_a', {
        botId: 'bot-a',
        larkAppId: 'cli_a',
        chatId: 'oc_team',
        chatType: 'group',
        senderType: 'user',
        senderOpenId: 'ou_harry_in_a',
        senderName: 'Harry',
        routeKey: 'cli_a:oc_team:om_root_1',
        messageId: 'om_root_1',
        rootId: 'om_root_1',
        threadId: 'omt_1',
        replyMode: 'new-topic',
        replyToMessageId: 'om_root_1',
        replyInThread: true,
      })

      const parentCancel = new AbortController()
      const inbound = {
        getExecutingTurnContext: vi.fn((sid: string) => execContexts.get(sid)),
        getSessionCancelSignal: vi.fn((sid: string) =>
          sid === 'sess_a' ? parentCancel.signal : undefined,
        ),
        registerEphemeralExecutingContext: vi.fn((sid: string, ctx: Record<string, unknown>) => {
          execContexts.set(sid, ctx)
          return () => execContexts.delete(sid)
        }),
      }
      const facade = {
        resolveCliSessionIdentity: vi.fn((sid?: string) => ({
          canonicalSessionId: sid,
          provided: Boolean(sid),
          unresolved: !sid,
          rawSessionId: sid,
        })),
        resolveAgentContext: vi.fn((sid?: string) => {
          if (sid === 'ephemeral_b') {
            return { sessionId: 'ephemeral_b', bound: true, botId: 'bot-b', chatId: 'oc_team' }
          }
          if (sid === 'ephemeral_c') {
            return { sessionId: 'ephemeral_c', bound: true, botId: 'bot-c', chatId: 'oc_team' }
          }
          return { sessionId: 'sess_a', bound: true, botId: 'bot-a', chatId: 'oc_team' }
        }),
      }

      const disposedSessions: string[] = []
      let sessionSeq = 0
      const sessions = {
        acquireAgent: vi.fn(async (bot: { id: string }, _msg: unknown, decision: { routeKey: string }) => {
          sessionSeq += 1
          const sid =
            bot.id === 'bot-b' ? 'ephemeral_b' : bot.id === 'bot-c' ? 'ephemeral_c' : `ephemeral_${sessionSeq}`
          return {
            sessionId: sid,
            routeKey: decision.routeKey,
            agent: { session: { id: sid } },
            isNew: true,
            disposeAfter: true,
          }
        }),
        disposeEphemeral: vi.fn(async (sid: string) => {
          disposedSessions.push(sid)
        }),
      }

      const collabService = new PeerCollabService({
        ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never,
        store,
        connections: connections as never,
        getFacade: () => facade as never,
        getInbound: () => inbound as never,
      })

      let observedApprovalRequester: string | undefined
      let nestedCycleError: unknown
      let nestedDepthError: unknown
      let customRunTurn:
        | ((
            agent: { session: { id: string } },
            content: unknown,
            opts: { signal: AbortSignal; cancelSignal: AbortSignal },
          ) => Promise<string>)
        | undefined

      const bus = new LocalPeerBus({
        ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never,
        store,
        connections: connections as never,
        sessions: sessions as never,
        shutdownSignal: new AbortController().signal,
        getFacade: () => facade as never,
        getInbound: () => inbound as never,
        getCollabService: () => collabService,
        runTurn: async (agent, content, opts) => {
          if (customRunTurn) {
            return customRunTurn(agent as never, content, opts)
          }
          const sid = String((agent as unknown as { session: { id: string } }).session.id)
          if (sid === 'ephemeral_b') {
            // Verify approval backtrace maps Harry into BotB's app scope!
            const origin = resolveFeishuApprovalOrigin(
              {
                store: {
                  getBot: (id: string) => (id === 'bot-b' ? botB : id === 'bot-c' ? botC : botA),
                  resolveChatName: () => '研发群',
                  listBindings: () => [],
                  listReminders: () => [],
                } as never,
                getExecutingTurnContext: (s: string) => execContexts.get(s) as never,
              },
              sid,
            )
            observedApprovalRequester = origin?.requesterOpenId

            // Nested cycle check: B -> A must fail with 409 peer_ask_cycle_detected
            try {
              await bus.executePeerAsk({
                sessionId: 'ephemeral_b',
                to: 'Alpha',
                question: '反问 Alpha',
                enforceCliScope: true,
              })
            } catch (err) {
              nestedCycleError = err
            }

            // Nested depth 2 (A -> B -> C) succeeds, and inside C asking another exceeds depth 2
            const cRes = await bus.executePeerAsk({
              sessionId: 'ephemeral_b',
              to: 'Gamma',
              question: '请确认测试覆盖率',
              enforceCliScope: true,
            })
            return `已确认后端逻辑；Gamma 反馈：${cRes.answer}`
          }
          if (sid === 'ephemeral_c') {
            try {
              await bus.executePeerAsk({
                sessionId: 'ephemeral_c',
                to: 'Beta',
                question: '循环调用测试',
                enforceCliScope: true,
              })
            } catch (err) {
              nestedDepthError = err
            }
            return '核心单测全部通过'
          }
          return 'ok'
        },
      })
      collabService.attachLocalBus(bus)

      // 1. Cross-host peer ask fails explicitly with guidance to use handoff
      await expect(
        bus.executePeerAsk({
          sessionId: 'sess_a',
          to: 'Remote',
          question: '跨机测试',
          enforceCliScope: true,
        }),
      ).rejects.toMatchObject({ code: 'peer_ask_local_only', status: 400 })

      // 2. Local peer ask succeeds + maps human requesterOpenId + cleans up ephemeral sessions
      const result = await bus.executePeerAsk({
        sessionId: 'sess_a',
        to: 'Beta',
        question: '核查并发幂等键',
        enforceCliScope: true,
      })
      expect(result.mode).toBe('local')
      expect(result.toBotId).toBe('bot-b')
      expect(result.answer).toContain('核心单测全部通过')
      expect(observedApprovalRequester).toBe('ou_harry_in_b')
      expect(nestedCycleError).toMatchObject({ code: 'peer_ask_cycle_detected', status: 409 })
      expect(nestedDepthError).toMatchObject({ code: 'peer_ask_cycle_detected', status: 409 })
      expect(disposedSessions).toEqual(['ephemeral_c', 'ephemeral_b'])
      expect(bus.activeAskCount).toBe(0)

      // 3. Cascading cancel aborts in-flight peer ask immediately
      customRunTurn = (_agent, _content, opts) =>
        new Promise<string>((_resolve, reject) => {
          opts.cancelSignal.addEventListener(
            'abort',
            () => reject(opts.cancelSignal.reason ?? new Error('aborted')),
            { once: true },
          )
        })
      const inflightAsk = bus.executePeerAsk({
        sessionId: 'sess_a',
        to: 'Beta',
        question: '长任务测试',
        enforceCliScope: true,
      })
      await vi.waitFor(() => expect(bus.activeAskCount).toBe(1))
      expect(bus.cancelSessionAsks('sess_a')).toBe(1)
      await expect(inflightAsk).rejects.toMatchObject({ code: 'peer_ask_cancelled' })
      expect(bus.activeAskCount).toBe(0)
    } finally {
      store.close()
    }
  })

  it('precisely stops a single parallel peer ask or single peer agent without interrupting sibling agents', async () => {
    const store = createTempStore()
    try {
      const { botA } = seedTwoLocalBots(store)
      const transportA = { state: { botOpenId: 'ou_alpha' } } as unknown as LarkBotTransport
      const transportB = { state: { botOpenId: 'ou_beta' } } as unknown as LarkBotTransport
      const transportC = { state: { botOpenId: 'ou_gamma' } } as unknown as LarkBotTransport

      const connections = {
        listBotStatuses: vi.fn(() => [
          { botId: 'bot-a', larkAppId: 'cli_a', name: 'Alpha', enabled: true, connected: true, botOpenId: 'ou_alpha', activeBindings: 1 },
          { botId: 'bot-b', larkAppId: 'cli_b', name: 'Beta', enabled: true, connected: true, botOpenId: 'ou_beta', activeBindings: 0 },
          { botId: 'bot-c', larkAppId: 'cli_c', name: 'Gamma', enabled: true, connected: true, botOpenId: 'ou_gamma', activeBindings: 0 },
        ]),
        getTransport: vi.fn((id: string) =>
          id === 'bot-a' ? transportA : id === 'bot-b' ? transportB : id === 'bot-c' ? transportC : undefined,
        ),
        transportFor: vi.fn((b: { id: string }) => (b.id === 'bot-b' ? transportB : b.id === 'bot-c' ? transportC : transportA)),
      }

      const facade = {
        resolveCliSessionIdentity: vi.fn((sid?: string) => ({
          provided: Boolean(sid),
          canonicalSessionId: sid,
        })),
        resolveAgentContext: vi.fn(() => ({
          bound: true,
          botId: 'bot-a',
          chatId: 'oc_team',
          replyToMessageId: 'om_root_1',
          replyInThread: true,
          threadId: 'omt_1',
        })),
      }

      const cancelThreadForBot = vi.fn(async () => 0)
      const inbound = {
        getExecutingTurnContext: vi.fn(() => ({
          botId: 'bot-a',
          larkAppId: 'cli_a',
          chatId: 'oc_team',
          chatType: 'group',
          senderOpenId: 'ou_harry_in_a',
          senderType: 'user',
          routeKey: 'cli_a:oc_team:om_root_1',
          messageId: 'om_root_1',
          rootId: 'om_root_1',
          threadId: 'omt_1',
          replyMode: 'new-topic',
          replyToMessageId: 'om_root_1',
          replyInThread: true,
        })),
        registerEphemeralExecutingContext: vi.fn(() => () => {}),
        getSessionCancelSignal: vi.fn(() => undefined),
        listActiveTurnSummaries: vi.fn(() => []),
        cancelThreadForBot,
      }

      let resolveGamma!: (val: string) => void
      const sessions = {
        acquireAgent: vi.fn(async (targetBot: { id: string }) => ({
          sessionId: `eph_${targetBot.id}`,
          agent: { session: { id: `eph_${targetBot.id}` } },
        })),
        disposeEphemeral: vi.fn(async () => {}),
      }

      const collabService = new PeerCollabService({
        ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never,
        store,
        connections: connections as never,
        getFacade: () => facade as never,
        getInbound: () => inbound as never,
      })
      const bus = new LocalPeerBus({
        ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never,
        store,
        connections: connections as never,
        sessions: sessions as never,
        shutdownSignal: new AbortController().signal,
        getFacade: () => facade as never,
        getInbound: () => inbound as never,
        getCollabService: () => collabService,
        runTurn: (agent, _content, opts) => {
          const sid = String((agent as unknown as { session: { id: string } }).session.id)
          return new Promise<string>((resolve, reject) => {
            opts.cancelSignal.addEventListener(
              'abort',
              () => reject(opts.cancelSignal.reason ?? new Error('aborted')),
              { once: true },
            )
            if (sid === 'eph_bot-c') {
              resolveGamma = resolve
            }
          })
        },
      })
      collabService.attachLocalBus(bus)

      // Start two parallel background peer asks: Alpha -> Beta and Alpha -> Gamma
      const askBeta = bus.executePeerAsk({
        sessionId: 'sess_a',
        to: 'Beta',
        question: '核查后端慢查询',
        enforceCliScope: true,
      })
      const askGamma = bus.executePeerAsk({
        sessionId: 'sess_a',
        to: 'Gamma',
        question: '核查回归测试覆盖率',
        enforceCliScope: true,
      })
      await vi.waitFor(() => expect(bus.activeAskCount).toBe(2))

      const active = collabService.listActivePeers({
        sessionId: 'sess_a',
        enforceCliScope: true,
      })
      expect(active.activeAsks).toHaveLength(2)
      expect(active.activeAsks.map((a) => a.toBotId).sort()).toEqual(['bot-b', 'bot-c'])

      // Precisely stop ONLY Beta -> Beta aborts, Gamma keeps running and resolves cleanly!
      const stopBeta = await collabService.stopSinglePeer({
        sessionId: 'sess_a',
        to: 'Beta',
        enforceCliScope: true,
      })
      expect(stopBeta.stopped).toBe(true)
      expect(stopBeta.cancelledAsks).toBe(1)
      expect(stopBeta.target.botId).toBe('bot-b')
      await expect(askBeta).rejects.toMatchObject({ code: 'peer_ask_cancelled' })

      // Gamma must still be alive and complete normally
      expect(bus.activeAskCount).toBe(1)
      resolveGamma('Gamma 回归测试全部通过')
      const gammaRes = await askGamma
      expect(gammaRes.answer).toBe('Gamma 回归测试全部通过')
      expect(bus.activeAskCount).toBe(0)

      // Audit trail recorded targeted single-agent stop
      const cancelEvents = store.listPeerCollabEvents({ chatId: 'oc_team', kind: 'cancel' })
      expect(cancelEvents.some((e) => e.toBotId === 'bot-b' && e.status === 'cancelled')).toBe(true)

      // Cross-host peer stop fails with clear guidance
      await expect(
        collabService.stopSinglePeer({
          sessionId: 'sess_a',
          to: 'Remote',
          enforceCliScope: true,
        }),
      ).rejects.toMatchObject({ code: 'peer_stop_local_only', status: 400 })

      // Slash command `@Alpha /stop Beta` delegates targeted stop without cancelling Alpha itself
      const cancelRouteTurns = vi.fn(async () => ({ cancelledTurns: 0, cancelledAgent: false }))
      const stopTargetPeer = vi.fn(async (req) => collabService.stopSinglePeer(req))
      const replies: string[] = []
      await handleSlashCommand(
        {
          ctx: { agents: { get: () => undefined } } as never,
          store,
          runtimes: { list: vi.fn(async () => []) } as never,
          unbindRoute: vi.fn(async () => false),
          cancelRouteTurns,
          stopTargetPeer,
          sessionWebUrl: (sid) => `http://localhost/s/${sid}`,
          runTurn: vi.fn(async () => ''),
        },
        {
          bot: botA,
          chatId: 'oc_team',
          chatType: 'group',
          threadId: 'omt_1',
          rootId: 'om_root_1',
          senderOpenId: 'ou_harry_in_a',
          senderType: 'user',
          command: { name: 'stop', args: 'Beta' },
          routeKey: 'cli_a:oc_team:om_root_1',
          workingDir: tmpdir(),
          workspaceName: 'demo',
          reply: async (text) => {
            replies.push(text)
          },
        },
      )
      expect(cancelRouteTurns).not.toHaveBeenCalled()
      expect(stopTargetPeer).toHaveBeenCalledWith(
        expect.objectContaining({ botId: 'bot-a', chatId: 'oc_team', to: 'Beta' }),
      )
      expect(replies[0]).toContain('Beta')
    } finally {
      store.close()
    }
  })

  it('defaults peer ask timeout to 120s, caps at 600s, injects budget prompt, and guides timed-out callers to handoff', async () => {
    expect(DEFAULT_PEER_ASK_TIMEOUT_MS).toBe(120_000)
    expect(MAX_PEER_ASK_TIMEOUT_MS).toBe(600_000)

    const store = createTempStore()
    vi.useFakeTimers()
    try {
      seedTwoLocalBots(store)
      const transportA = { state: { botOpenId: 'ou_alpha' } } as unknown as LarkBotTransport
      const transportB = { state: { botOpenId: 'ou_beta' } } as unknown as LarkBotTransport

      const connections = {
        listBotStatuses: vi.fn(() => [
          { botId: 'bot-a', larkAppId: 'cli_a', name: 'Alpha', enabled: true, connected: true, botOpenId: 'ou_alpha', activeBindings: 1 },
          { botId: 'bot-b', larkAppId: 'cli_b', name: 'Beta', enabled: true, connected: true, botOpenId: 'ou_beta', activeBindings: 0 },
        ]),
        getTransport: vi.fn((id: string) => (id === 'bot-a' ? transportA : id === 'bot-b' ? transportB : undefined)),
        transportFor: vi.fn((b: { id: string }) => (b.id === 'bot-b' ? transportB : transportA)),
      }

      const facade = {
        resolveCliSessionIdentity: vi.fn((sid?: string) => ({
          provided: Boolean(sid),
          canonicalSessionId: sid,
        })),
        resolveAgentContext: vi.fn(() => ({
          bound: true,
          botId: 'bot-a',
          chatId: 'oc_team',
          replyToMessageId: 'om_root_1',
          replyInThread: true,
          threadId: 'omt_1',
        })),
      }

      const inbound = {
        getExecutingTurnContext: vi.fn(() => ({
          botId: 'bot-a',
          larkAppId: 'cli_a',
          chatId: 'oc_team',
          chatType: 'group',
          senderOpenId: 'ou_harry_in_a',
          senderType: 'user',
          routeKey: 'cli_a:oc_team:om_root_1',
          messageId: 'om_root_1',
          rootId: 'om_root_1',
          threadId: 'omt_1',
          replyMode: 'new-topic',
          replyToMessageId: 'om_root_1',
          replyInThread: true,
        })),
        registerEphemeralExecutingContext: vi.fn(() => () => {}),
        getSessionCancelSignal: vi.fn(() => undefined),
      }

      const sessions = {
        acquireAgent: vi.fn(async () => ({
          sessionId: 'eph_timeout',
          agent: { session: { id: 'eph_timeout' } },
        })),
        disposeEphemeral: vi.fn(async () => {}),
      }

      const collabService = new PeerCollabService({
        ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never,
        store,
        connections: connections as never,
        getFacade: () => facade as never,
        getInbound: () => inbound as never,
      })

      const capturedPrompts: string[] = []
      const bus = new LocalPeerBus({
        ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never,
        store,
        connections: connections as never,
        sessions: sessions as never,
        shutdownSignal: new AbortController().signal,
        getFacade: () => facade as never,
        getInbound: () => inbound as never,
        getCollabService: () => collabService,
        runTurn: (_agent, content, opts) => {
          const firstBlock = content[0]
          if (firstBlock && firstBlock.type === 'text') {
            capturedPrompts.push(firstBlock.text)
          }
          return new Promise<string>((_resolve, reject) => {
            opts.cancelSignal.addEventListener(
              'abort',
              () => reject(opts.cancelSignal.reason ?? new Error('aborted')),
              { once: true },
            )
          })
        },
      })
      collabService.attachLocalBus(bus)

      // 1. Default timeout is 120s: still running at 119s, times out at 120s with handoff guidance & budget prompt
      const defaultAsk = bus.executePeerAsk({
        sessionId: 'sess_a',
        to: 'Beta',
        question: '长耗时复核测试',
        enforceCliScope: true,
      })
      // Attach catch early to prevent unhandled rejection when timer fires
      const defaultAskResult = defaultAsk.then(
        () => ({ ok: true as const }),
        (err: unknown) => ({ ok: false as const, err }),
      )
      await vi.advanceTimersByTimeAsync(119_000)
      expect(bus.activeAskCount).toBe(1)

      await vi.advanceTimersByTimeAsync(1_000)
      const outcome1 = await defaultAskResult
      expect(outcome1.ok).toBe(false)
      if (!outcome1.ok) {
        expect(outcome1.err).toMatchObject({ code: 'peer_ask_timeout', status: 504 })
        expect((outcome1.err as Error).message).toContain('120s')
        expect((outcome1.err as Error).message).toContain('workmate peer handoff')
      }
      expect(capturedPrompts[0]).toContain('timeout_sec="120"')
      expect(capturedPrompts[0]).toContain('120 秒')
      expect(capturedPrompts[0]).toContain('workmate peer handoff')
      expect(bus.activeAskCount).toBe(0)

      // 2. Requested timeout above 600s is clamped to MAX_PEER_ASK_TIMEOUT_MS (600s)
      const cappedAsk = bus.executePeerAsk({
        sessionId: 'sess_a',
        to: 'Beta',
        question: '超上限超时测试',
        timeoutMs: 900_000,
        enforceCliScope: true,
      })
      const cappedAskResult = cappedAsk.then(
        () => ({ ok: true as const }),
        (err: unknown) => ({ ok: false as const, err }),
      )
      await vi.advanceTimersByTimeAsync(600_000)
      const outcome2 = await cappedAskResult
      expect(outcome2.ok).toBe(false)
      if (!outcome2.ok) {
        expect(outcome2.err).toMatchObject({ code: 'peer_ask_timeout', status: 504 })
        expect((outcome2.err as Error).message).toContain('600s')
        expect((outcome2.err as Error).message).toContain('workmate peer handoff')
      }
      expect(bus.activeAskCount).toBe(0)
    } finally {
      vi.useRealTimers()
      store.close()
    }
  })

  it('preserves originHuman unionId in peer ask & local handoff even when target bot has never seen member openId', async () => {
    const store = createTempStore()
    const sandboxDataDir = mkdtempSync(join(tmpdir(), 'workmate-peer-id-'))
    tempDirs.push(sandboxDataDir)
    try {
      const { botA } = seedTwoLocalBots(store)
      const transportA = {
        state: { botOpenId: 'ou_alpha' },
        sendProactiveMessage: vi.fn(),
        listMessages: vi.fn(async () => []),
      } as unknown as LarkBotTransport
      const transportB = {
        state: { botOpenId: 'ou_beta' },
        sendProactiveMessage: vi.fn(),
        // Simulate target bot thread history returning empty (e.g. non-thread / first interaction)
        listMessages: vi.fn(async () => []),
      } as unknown as LarkBotTransport

      const connections = {
        listBotStatuses: vi.fn(() => [
          { botId: 'bot-a', larkAppId: 'cli_a', name: 'Alpha', enabled: true, connected: true, botOpenId: 'ou_alpha', activeBindings: 1 },
          { botId: 'bot-b', larkAppId: 'cli_b', name: 'Beta', enabled: true, connected: true, botOpenId: 'ou_beta', activeBindings: 0 },
        ]),
        getTransport: vi.fn((id: string) => (id === 'bot-a' ? transportA : id === 'bot-b' ? transportB : undefined)),
        transportFor: vi.fn((b: { id: string }) => (b.id === 'bot-b' ? transportB : transportA)),
      }

      const facade = {
        resolveCliSessionIdentity: vi.fn((sid?: string) => ({
          provided: Boolean(sid),
          canonicalSessionId: sid,
        })),
        resolveAgentContext: vi.fn(() => ({
          bound: true,
          botId: 'bot-a',
          chatId: 'oc_team',
          replyToMessageId: 'om_root_new',
          replyInThread: true,
          threadId: 'omt_new',
        })),
      }

      const liveExecCtxs = new Map<string, Record<string, unknown>>()
      liveExecCtxs.set('sess_parent', {
        botId: 'bot-a',
        larkAppId: 'cli_a',
        chatId: 'oc_team',
        chatType: 'group',
        trigger: 'mention',
        senderOpenId: 'ou_alex_in_a',
        senderUnionId: 'on_alex_canonical',
        senderType: 'user',
        senderName: 'Alex Chen',
        routeKey: 'cli_a:oc_team:om_root_new',
        messageId: 'om_root_new',
        rootId: 'om_root_new',
        threadId: 'omt_new',
        replyMode: 'new-topic',
        replyToMessageId: 'om_root_new',
        replyInThread: true,
      })

      const handoffCalls: Array<{ botId: string; options?: { localHandoffOriginHuman?: unknown } }> = []
      const inbound = {
        getExecutingTurnContext: vi.fn((sid: string) => liveExecCtxs.get(sid)),
        registerEphemeralExecutingContext: vi.fn((sid: string, ctx: Record<string, unknown>) => {
          liveExecCtxs.set(sid, ctx)
          return () => {
            liveExecCtxs.delete(sid)
          }
        }),
        getSessionCancelSignal: vi.fn(() => undefined),
        handleInbound: vi.fn(
          async (botId: string, _t: unknown, _m: unknown, options?: { localHandoffOriginHuman?: unknown }) => {
            handoffCalls.push({ botId, ...(options ? { options } : {}) })
          },
        ),
      }

      const identityService = new MemberIdentityService({
        dataDir: sandboxDataDir,
        endpointFile: join(sandboxDataDir, 'cli-endpoint.json'),
        db: store.db,
        resolveCliSessionIdentity: (sid?: string) => ({
          provided: Boolean(sid),
          canonicalSessionId: sid,
          unresolved: false,
        }),
        getExecutingTurnContext: (sid: string) => liveExecCtxs.get(sid) as never,
      })
      identityService.updateConfig({
        enabled: true,
        tools: [
          {
            name: 'demo-cli',
            enabled: true,
            mode: 'profile-env',
            profileEnvKey: 'DEMO_PROFILE',
            requireAuth: true,
          },
        ],
      })
      const member = identityService.ensureMember({
        unionId: 'on_alex_canonical',
        displayName: 'Alex Chen',
      })
      identityService.markGrantAuthorized({
        unionIdOrSlug: member.unionId,
        toolName: 'demo-cli',
        accountLabel: 'alex',
      })

      let resolvedDuringPeerAsk: Awaited<ReturnType<MemberIdentityService['resolveForExecution']>> | undefined
      let approvalOriginDuringPeerAsk: ReturnType<typeof resolveFeishuApprovalOrigin> | undefined

      const sessions = {
        acquireAgent: vi.fn(async () => ({
          sessionId: 'eph_beta_1',
          agent: { session: { id: 'eph_beta_1' } },
        })),
        disposeEphemeral: vi.fn(async () => {}),
      }

      const collabService = new PeerCollabService({
        ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never,
        store,
        connections: connections as never,
        getFacade: () => facade as never,
        getInbound: () => inbound as never,
      })

      const bus = new LocalPeerBus({
        ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never,
        store,
        connections: connections as never,
        sessions: sessions as never,
        shutdownSignal: new AbortController().signal,
        getFacade: () => facade as never,
        getInbound: () => inbound as never,
        getCollabService: () => collabService,
        runTurn: async () => {
          resolvedDuringPeerAsk = await identityService.resolveForExecution({
            toolName: 'demo-cli',
            sessionId: 'eph_beta_1',
          })
          approvalOriginDuringPeerAsk = resolveFeishuApprovalOrigin(
            {
              store,
              getExecutingTurnContext: (sid: string) => liveExecCtxs.get(sid) as never,
            },
            'eph_beta_1',
          )
          return 'ok from beta'
        },
      })
      collabService.attachLocalBus(bus)

      // 1. Peer ask: target bot (bot-b) has NEVER seen Alex's open_id, yet identity sandbox resolves via unionId
      const askResult = await bus.executePeerAsk({
        sessionId: 'sess_parent',
        to: 'Beta',
        question: '核查配置',
        enforceCliScope: true,
      })
      expect(askResult.answer).toBe('ok from beta')
      expect(resolvedDuringPeerAsk).toMatchObject({
        allowed: true,
        toolName: 'demo-cli',
        member: {
          unionId: 'on_alex_canonical',
          slug: member.slug,
        },
        envSet: {
          DEMO_PROFILE: member.slug,
        },
      })
      expect(approvalOriginDuringPeerAsk?.requesterOpenId).toBeUndefined()
      expect(approvalOriginDuringPeerAsk?.requesterName).toBe('Alex Chen')

      // 1b. Peer ask when parentExecCtx lacks senderUnionId directly and resolves it via source bot sender profile
      store.db
        .prepare(
          `INSERT INTO telemetry_sender_profiles (bot_id, open_id, union_id, name, sender_type, updated_at_ms)
           VALUES (?, ?, ?, ?, 'user', ?)`,
        )
        .run('bot-a', 'ou_alex_in_a', 'on_alex_canonical', 'Alex Chen', Date.now())
      liveExecCtxs.set('sess_parent_no_union', {
        botId: 'bot-a',
        larkAppId: 'cli_a',
        chatId: 'oc_team',
        chatType: 'group',
        trigger: 'mention',
        senderOpenId: 'ou_alex_in_a',
        senderType: 'user',
        routeKey: 'cli_a:oc_team:om_root_new',
        messageId: 'om_root_new',
        rootId: 'om_root_new',
        threadId: 'omt_new',
        replyMode: 'new-topic',
        replyToMessageId: 'om_root_new',
        replyInThread: true,
      })
      resolvedDuringPeerAsk = undefined
      await bus.executePeerAsk({
        sessionId: 'sess_parent_no_union',
        to: 'Beta',
        question: '核查配置（profile 反查）',
        enforceCliScope: true,
      })
      expect(resolvedDuringPeerAsk).toMatchObject({
        allowed: true,
        member: { unionId: 'on_alex_canonical', slug: member.slug },
      })

      // 2. Local handoff: forwards localHandoffOriginHuman with unionId to target bot's handleInbound
      const handoffRes = await bus.dispatchLocalHandoff({
        bot: botA,
        transport: transportA,
        msg: {
          botId: botA.id,
          larkAppId: botA.larkAppId,
          botOpenId: 'ou_alpha',
          messageId: 'om_root_new',
          chatId: 'oc_team',
          chatType: 'group',
          msgType: 'text',
          senderOpenId: 'ou_alex_in_a',
          senderUnionId: 'on_alex_canonical',
          senderType: 'user',
          text: '请交给 Beta',
          rawContent: '{}',
          mentions: [],
          imageKeys: [],
          createTimeMs: Date.now(),
        },
        decision: {
          action: 'agent',
          trigger: 'mention',
          routeKey: 'cli_a:oc_team:om_root_new',
          replyMode: 'new-topic',
          sessionMode: 'thread',
          workingDir: tmpdir(),
          workspaceName: 'demo',
          agentPreset: 'agy',
          turnReminders: [],
          userText: '请交给 Beta',
          promptText: '请交给 Beta',
          useCard: false,
          sendIntermediateMessages: false,
          allowSilentEmptyReply: false,
          autoCloseAfterCompletion: false,
        },
        pending: {
          targetOpenId: 'ou_beta',
          targetName: 'Beta',
          targetLocalBotId: 'bot-b',
          targetAppId: 'cli_b',
          mode: 'local',
          summary: '请接力处理',
          artifacts: [],
          files: [],
          stagedAtMs: Date.now(),
        },
        traceId: 'trace_handoff_1',
        sessionId: 'sess_parent',
        deliveredRouteKey: 'cli_a:oc_team:om_root_new',
        replyText: '已交棒',
        hopIndex: 1,
      })
      expect(handoffRes.delivered).toBe(true)
      expect(handoffCalls).toHaveLength(1)
      expect(handoffCalls[0]).toMatchObject({
        botId: 'bot-b',
        options: {
          localHandoffOriginHuman: {
            unionId: 'on_alex_canonical',
            name: 'Alex Chen',
          },
        },
      })
    } finally {
      store.close()
    }
  })

  it('re-acquires evicted or disposed peer-ask agent before running turn and exits cleanly if cancelled', async () => {
    const store = createTempStore()
    try {
      seedTwoLocalBots(store)
      const transportA = { state: { botOpenId: 'ou_alpha' } } as unknown as LarkBotTransport
      const transportB = { state: { botOpenId: 'ou_beta' } } as unknown as LarkBotTransport
      const connections = {
        listBotStatuses: vi.fn(() => [
          { botId: 'bot-a', larkAppId: 'cli_a', name: 'Alpha', enabled: true, connected: true, botOpenId: 'ou_alpha', activeBindings: 1 },
          { botId: 'bot-b', larkAppId: 'cli_b', name: 'Beta', enabled: true, connected: true, botOpenId: 'ou_beta', activeBindings: 0 },
        ]),
        getTransport: vi.fn((id: string) => (id === 'bot-a' ? transportA : id === 'bot-b' ? transportB : undefined)),
        transportFor: vi.fn((b: { id: string }) => (b.id === 'bot-b' ? transportB : transportA)),
      }
      const facade = {
        resolveCliSessionIdentity: vi.fn((sid?: string) => ({
          provided: Boolean(sid),
          canonicalSessionId: sid,
        })),
        resolveAgentContext: vi.fn(() => ({
          bound: true,
          botId: 'bot-a',
          chatId: 'oc_team',
          replyToMessageId: 'om_root_1',
          replyInThread: true,
          threadId: 'omt_1',
        })),
      }
      const registeredSessions: string[] = []
      const unregisteredSessions: string[] = []
      const inbound = {
        getExecutingTurnContext: vi.fn(() => ({
          botId: 'bot-a',
          larkAppId: 'cli_a',
          chatId: 'oc_team',
          chatType: 'group',
          senderOpenId: 'ou_alex',
          senderType: 'user',
          routeKey: 'cli_a:oc_team:om_root_1',
          messageId: 'om_root_1',
          rootId: 'om_root_1',
          threadId: 'omt_1',
          replyMode: 'new-topic',
          replyToMessageId: 'om_root_1',
          replyInThread: true,
        })),
        registerEphemeralExecutingContext: vi.fn((sid: string) => {
          registeredSessions.push(sid)
          return () => {
            unregisteredSessions.push(sid)
          }
        }),
        getSessionCancelSignal: vi.fn(() => undefined),
      }

      const staleAgent = { id: 'eph_stale', disposed: true, session: { id: 'eph_stale' } }
      const freshAgent = { id: 'eph_fresh', disposed: false, session: { id: 'eph_fresh' } }
      let acquireCalls = 0
      const sessions = {
        acquireAgent: vi.fn(async () => {
          acquireCalls += 1
          if (acquireCalls === 1) {
            return { sessionId: 'eph_stale', agent: staleAgent }
          }
          return { sessionId: 'eph_fresh', agent: freshAgent }
        }),
        isAgentLive: vi.fn((_sid: string, agent: { disposed?: boolean }) => agent.disposed !== true),
        disposeEphemeral: vi.fn(async () => {}),
      }

      const collabService = new PeerCollabService({
        ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never,
        store,
        connections: connections as never,
        getFacade: () => facade as never,
        getInbound: () => inbound as never,
      })
      const runTurn = vi.fn(async (agent: unknown) => {
        if (agent === staleAgent) {
          throw new Error('session "eph_stale" cannot append outside a SessionStore')
        }
        return 'fresh-agent-answer'
      })
      const bus = new LocalPeerBus({
        ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never,
        store,
        connections: connections as never,
        sessions: sessions as never,
        shutdownSignal: new AbortController().signal,
        getFacade: () => facade as never,
        getInbound: () => inbound as never,
        getCollabService: () => collabService,
        runTurn,
      })
      collabService.attachLocalBus(bus)

      const res = await bus.executePeerAsk({
        sessionId: 'sess_a',
        to: 'Beta',
        question: '确认接口边界',
        enforceCliScope: true,
      })
      expect(res.answer).toBe('fresh-agent-answer')
      expect(sessions.acquireAgent).toHaveBeenCalledTimes(2)
      expect(sessions.acquireAgent).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: 'bot-b' }),
        expect.anything(),
        expect.objectContaining({ trigger: 'peer-ask' }),
        expect.objectContaining({ forceResumeSessionId: 'eph_stale', ephemeralUntracked: true }),
      )
      expect(runTurn).toHaveBeenCalledTimes(1)
      expect(runTurn.mock.calls[0]?.[0]).toBe(freshAgent)
      expect(registeredSessions).toEqual(['eph_stale', 'eph_fresh'])
      expect(unregisteredSessions).toEqual(['eph_stale', 'eph_fresh'])
      expect(sessions.disposeEphemeral).toHaveBeenCalledWith(
        'eph_fresh',
        expect.any(String),
        { archive: false },
      )

      // Cancelled before re-acquire exits cleanly without calling runner
      const abortCtrl = new AbortController()
      sessions.acquireAgent.mockImplementationOnce(async () => {
        abortCtrl.abort()
        return { sessionId: 'eph_aborted', agent: staleAgent }
      })
      await expect(
        bus.executePeerAsk({
          sessionId: 'sess_a',
          to: 'Beta',
          question: '取消前重获测试',
          signal: abortCtrl.signal,
          enforceCliScope: true,
        }),
      ).rejects.toMatchObject({ code: 'peer_ask_cancelled' })
      expect(runTurn).toHaveBeenCalledTimes(1)
    } finally {
      store.close()
    }
  })

  it('closes peer ask concurrency TOCTOU under 8 concurrent slow calls (4 allowed, 4 rejected with 429) and enforces fail-closed target validation (403)', async () => {
    const store = createTempStore()
    try {
      const { botB } = seedTwoLocalBots(store)

      const transportA = {
        state: { botOpenId: 'ou_alpha' },
        listMessages: vi.fn(async () => []),
      } as unknown as LarkBotTransport
      const transportB = {
        state: { botOpenId: 'ou_beta' },
        // Slow listMessages simulates slow resolveOriginHumanForTargetBot async window
        listMessages: vi.fn(async () => {
          await new Promise((r) => setTimeout(r, 50))
          return []
        }),
      } as unknown as LarkBotTransport
      const transportC = {
        state: { botOpenId: 'ou_gamma' },
        listMessages: vi.fn(async () => []),
      } as unknown as LarkBotTransport

      const connections = {
        listBotStatuses: vi.fn(() => [
          { botId: 'bot-a', larkAppId: 'cli_a', name: 'Alpha', enabled: true, connected: true, botOpenId: 'ou_alpha', activeBindings: 1 },
          { botId: 'bot-b', larkAppId: 'cli_b', name: 'Beta', enabled: true, connected: true, botOpenId: 'ou_beta', activeBindings: 0 },
          { botId: 'bot-c', larkAppId: 'cli_c', name: 'Gamma', enabled: true, connected: true, botOpenId: 'ou_gamma', activeBindings: 0 },
        ]),
        getTransport: vi.fn((id: string) =>
          id === 'bot-a' ? transportA : id === 'bot-b' ? transportB : id === 'bot-c' ? transportC : undefined,
        ),
        transportFor: vi.fn((b: { id: string }) =>
          b.id === 'bot-b' ? transportB : b.id === 'bot-c' ? transportC : transportA,
        ),
      }
      const facade = {
        resolveCliSessionIdentity: vi.fn((sid?: string) => ({
          provided: Boolean(sid),
          canonicalSessionId: sid,
        })),
        resolveAgentContext: vi.fn(() => ({
          bound: true,
          botId: 'bot-a',
          chatId: 'oc_team',
          rootId: 'om_root_conc',
          threadId: 'omt_conc',
          replyToMessageId: 'om_root_conc',
          replyInThread: true,
        })),
      }
      const inbound = {
        getExecutingTurnContext: vi.fn(() => ({
          botId: 'bot-a',
          larkAppId: 'cli_a',
          chatId: 'oc_team',
          chatType: 'group',
          senderOpenId: 'ou_unknown_user',
          senderType: 'user',
          routeKey: 'cli_a:oc_team:om_root_conc',
          messageId: 'om_root_conc',
          rootId: 'om_root_conc',
          threadId: 'omt_conc',
          replyMode: 'new-topic',
          replyToMessageId: 'om_root_conc',
          replyInThread: true,
        })),
        registerEphemeralExecutingContext: vi.fn(() => () => {}),
        getSessionCancelSignal: vi.fn(() => undefined),
      }
      let seq = 0
      const sessions = {
        acquireAgent: vi.fn(async () => {
          seq += 1
          return { sessionId: `eph_conc_${seq}`, agent: { session: { id: `eph_conc_${seq}` } } }
        }),
        disposeEphemeral: vi.fn(async () => {}),
      }

      const collabService = new PeerCollabService({
        ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never,
        store,
        connections: connections as never,
        getFacade: () => facade as never,
        getInbound: () => inbound as never,
      })
      const bus = new LocalPeerBus({
        ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never,
        store,
        connections: connections as never,
        sessions: sessions as never,
        shutdownSignal: new AbortController().signal,
        getFacade: () => facade as never,
        getInbound: () => inbound as never,
        getCollabService: () => collabService,
        runTurn: async () => {
          await new Promise((r) => setTimeout(r, 30))
          return 'ok'
        },
      })
      collabService.attachLocalBus(bus)

      // 1. Fire 8 concurrent peer asks simultaneously while resolveOriginHumanForTargetBot awaits 50ms:
      // strictly 4 succeed and 4 fail immediately with HTTP 429 peer_ask_concurrency_limit.
      const settled = await Promise.allSettled(
        Array.from({ length: 8 }, (_, idx) =>
          bus.executePeerAsk({
            sessionId: 'sess_a',
            to: 'Beta',
            question: `并发探测 #${idx + 1}`,
            enforceCliScope: true,
          }),
        ),
      )
      const fulfilled = settled.filter((r) => r.status === 'fulfilled')
      const rejected = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      expect(fulfilled).toHaveLength(4)
      expect(rejected).toHaveLength(4)
      for (const rej of rejected) {
        expect(rej.reason).toMatchObject({ code: 'peer_ask_concurrency_limit', status: 429 })
      }
      expect(bus.activeAskCount).toBe(0)

      // 2. Fail-closed target group / collab / reciprocal whitelist checks (all 403):
      // 2a. Target bot has NO group config for chatId
      store.deleteGroup(botB.id, 'oc_team')
      await expect(
        bus.executePeerAsk({
          sessionId: 'sess_a',
          to: 'Beta',
          question: '未配置群测试',
          enforceCliScope: true,
        }),
      ).rejects.toMatchObject({ code: 'peer_target_group_disabled', status: 403 })

      // 2b. Target group exists but collab is disabled
      store.upsertGroup({
        botId: botB.id,
        chatId: 'oc_team',
        enabled: true,
        collab: { enabled: false, maxHops: 4, peers: [] },
      })
      await expect(
        bus.executePeerAsk({
          sessionId: 'sess_a',
          to: 'Beta',
          question: '对端关协作测试',
          enforceCliScope: true,
        }),
      ).rejects.toMatchObject({ code: 'peer_target_collab_disabled', status: 403 })

      // 2c. Target group has collab enabled (manual-only), but source bot is NOT in reciprocal peers whitelist
      store.upsertGroup({
        botId: botB.id,
        chatId: 'oc_team',
        enabled: true,
        collab: {
          enabled: true,
          autoLocalPeers: false,
          maxHops: 4,
          peers: [{ openId: 'ou_gamma', larkAppId: 'cli_c', localBotId: 'bot-c', name: 'Gamma' }],
        },
      })
      await expect(
        bus.executePeerAsk({
          sessionId: 'sess_a',
          to: 'Beta',
          question: '无互信白名单测试',
          enforceCliScope: true,
        }),
      ).rejects.toMatchObject({ code: 'peer_not_whitelisted', status: 403 })

      // 2d. Reciprocal peer exists with allowAsk: false
      store.upsertGroup({
        botId: botB.id,
        chatId: 'oc_team',
        enabled: true,
        collab: {
          enabled: true,
          maxHops: 4,
          peers: [
            {
              openId: 'ou_alpha',
              larkAppId: 'cli_a',
              localBotId: 'bot-a',
              name: 'Alpha',
              allowAsk: false,
            },
          ],
        },
      })
      await expect(
        bus.executePeerAsk({
          sessionId: 'sess_a',
          to: 'Beta',
          question: '禁问测试',
          enforceCliScope: true,
        }),
      ).rejects.toMatchObject({ code: 'peer_ask_disabled', status: 403 })
    } finally {
      store.close()
    }
  })

  it('matches mixed omt_/om_ threadAnchors on cancel/stop, maps cross-bot senderOpenId via unionId, and avoids false collab errors in non-collab groups', async () => {
    const store = createTempStore()
    try {
      const { botA, botB } = seedTwoLocalBots(store)
      store.upsertSenderProfile({
        botId: 'bot-a',
        openId: 'ou_human_in_a',
        unionId: 'on_human_u1',
        name: 'Alex',
        senderType: 'user',
      })
      store.upsertSenderProfile({
        botId: 'bot-b',
        openId: 'ou_human_in_b',
        unionId: 'on_human_u1',
        name: 'Alex',
        senderType: 'user',
      })
      // Non-collab group for botA
      const plainGroup = store.upsertGroup({
        botId: botA.id,
        chatId: 'oc_plain',
        chatName: '普通群',
        enabled: true,
        collab: { enabled: false, maxHops: 4, peers: [] },
      })

      const transportA = { state: { botOpenId: 'ou_alpha' } } as unknown as LarkBotTransport
      const transportB = { state: { botOpenId: 'ou_beta' } } as unknown as LarkBotTransport
      const connections = {
        listBotStatuses: vi.fn(() => [
          { botId: 'bot-a', larkAppId: 'cli_a', name: 'Alpha', enabled: true, connected: true, botOpenId: 'ou_alpha', activeBindings: 1 },
          { botId: 'bot-b', larkAppId: 'cli_b', name: 'Beta', enabled: true, connected: true, botOpenId: 'ou_beta', activeBindings: 0 },
        ]),
        getTransport: vi.fn((id: string) => (id === 'bot-a' ? transportA : id === 'bot-b' ? transportB : undefined)),
        transportFor: vi.fn((b: { id: string }) => (b.id === 'bot-b' ? transportB : transportA)),
      }
      const facade = {
        resolveCliSessionIdentity: vi.fn((sid?: string) => ({
          provided: Boolean(sid),
          canonicalSessionId: sid,
        })),
        resolveAgentContext: vi.fn(() => ({
          bound: true,
          botId: 'bot-a',
          chatId: 'oc_team',
          rootId: 'om_root_mix',
          threadId: 'omt_mix',
          replyToMessageId: 'om_root_mix',
          replyInThread: true,
        })),
      }
      const cancelThreadCalls: Array<Record<string, unknown>> = []
      const inbound = {
        getExecutingTurnContext: vi.fn(() => ({
          botId: 'bot-a',
          larkAppId: 'cli_a',
          chatId: 'oc_team',
          chatType: 'group',
          senderOpenId: 'ou_human_in_a',
          senderUnionId: 'on_human_u1',
          senderType: 'user',
          routeKey: 'cli_a:oc_team:om_root_mix',
          messageId: 'om_root_mix',
          rootId: 'om_root_mix',
          threadId: 'omt_mix',
          replyMode: 'new-topic',
          replyToMessageId: 'om_root_mix',
          replyInThread: true,
        })),
        registerEphemeralExecutingContext: vi.fn(() => () => {}),
        getSessionCancelSignal: vi.fn(() => undefined),
        cancelThreadForBot: vi.fn(async (req: Record<string, unknown>) => {
          cancelThreadCalls.push(req)
          return 0
        }),
      }
      const sessions = {
        acquireAgent: vi.fn(async () => ({
          sessionId: 'eph_mix',
          agent: { session: { id: 'eph_mix' } },
        })),
        disposeEphemeral: vi.fn(async () => {}),
      }
      const collabService = new PeerCollabService({
        ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never,
        store,
        connections: connections as never,
        getFacade: () => facade as never,
        getInbound: () => inbound as never,
      })
      const bus = new LocalPeerBus({
        ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never,
        store,
        connections: connections as never,
        sessions: sessions as never,
        shutdownSignal: new AbortController().signal,
        getFacade: () => facade as never,
        getInbound: () => inbound as never,
        getCollabService: () => collabService,
        runTurn: (_agent, _content, opts) =>
          new Promise<string>((_resolve, reject) => {
            if (opts.cancelSignal.aborted) {
              reject(opts.cancelSignal.reason ?? new Error('aborted'))
              return
            }
            opts.cancelSignal.addEventListener(
              'abort',
              () => reject(opts.cancelSignal.reason ?? new Error('aborted')),
              { once: true },
            )
          }),
      })
      collabService.attachLocalBus(bus)

      // 1. Start ask with threadId='omt_mix', rootId='om_root_mix' -> cancel using ONLY rootId='om_root_mix'
      const ask1 = bus.executePeerAsk({
        sessionId: 'sess_a',
        to: 'Beta',
        question: '混合锚点测试 1',
        enforceCliScope: true,
      })
      await vi.waitFor(() => expect(bus.activeAskCount).toBe(1))
      // Cascade cancel passes ONLY rootId (while ask.threadAnchor is 'omt_mix') AND source senderOpenId
      const cascaded = await collabService.cancelThreadCollabCascade({
        excludeBotId: 'bot-a',
        chatId: 'oc_team',
        rootId: 'om_root_mix',
        senderOpenId: 'ou_human_in_a',
      })
      expect(cascaded).toBe(1)
      await expect(ask1).rejects.toMatchObject({ code: 'peer_ask_cancelled' })
      // Verify cross-bot cancel mapped senderOpenId to target bot's app scope (NOT leaking ou_human_in_a!)
      const betaCall = cancelThreadCalls.find((c) => c.botId === 'bot-b')
      expect(betaCall?.senderOpenId).toBe('ou_human_in_b')
      // Gamma has no profile for on_human_u1 -> senderOpenId omitted (never leaked ou_human_in_a!)
      const gammaCall = cancelThreadCalls.find((c) => c.botId === 'bot-c')
      expect(gammaCall?.senderOpenId).toBeUndefined()

      // 2. Start ask again -> stop target bot using ONLY rootId='om_root_mix' via cancelTargetBotLocalAsks
      const ask2 = bus.executePeerAsk({
        sessionId: 'sess_a',
        to: 'Beta',
        question: '混合锚点测试 2',
        enforceCliScope: true,
      })
      await vi.waitFor(() => expect(bus.activeAskCount).toBe(1))
      const stoppedTargetAsks = collabService.cancelTargetBotLocalAsks({
        chatId: 'oc_team',
        targetBotId: botB.id,
        threadAnchors: ['om_root_mix'],
      })
      expect(stoppedTargetAsks).toBe(1)
      await expect(ask2).rejects.toMatchObject({ code: 'peer_ask_cancelled' })

      // 3. Non-collab group `@Alpha /stop 停一下` stops current turn instead of throwing collab_disabled!
      const cancelRouteTurns = vi.fn(async () => ({ cancelledTurns: 1, cancelledAgent: false }))
      const stopTargetPeer = vi.fn(async (req) => collabService.stopSinglePeer(req))
      const plainReplies: string[] = []
      await handleSlashCommand(
        {
          ctx: { agents: { get: () => undefined } } as never,
          store,
          runtimes: { list: vi.fn(async () => []) } as never,
          unbindRoute: vi.fn(async () => false),
          cancelRouteTurns,
          stopTargetPeer,
          sessionWebUrl: (sid) => `http://localhost/s/${sid}`,
          runTurn: vi.fn(async () => ''),
        },
        {
          bot: botA,
          group: plainGroup,
          chatId: 'oc_plain',
          chatType: 'group',
          senderOpenId: 'ou_human_in_a',
          senderType: 'user',
          command: { name: 'stop', args: '停一下' },
          routeKey: 'cli_a:oc_plain:om_1',
          workingDir: tmpdir(),
          workspaceName: 'demo',
          reply: async (text) => {
            plainReplies.push(text)
          },
        },
      )
      expect(stopTargetPeer).not.toHaveBeenCalled()
      expect(cancelRouteTurns).toHaveBeenCalledTimes(1)
      expect(plainReplies).toEqual(['已停止当前任务。'])
    } finally {
      store.close()
    }
  })
})
