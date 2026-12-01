import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  LarkBotConfigSchema,
  LarkGroupConfigSchema,
  type InboundLarkMessage,
  type LarkBotTransport,
  type LarkHistoryMessage,
} from '@workmate/channel-lark'
import { resolveFeishuApprovalOrigin } from '../src/approval-policy.js'
import { InboundPipeline } from '../src/inbound-pipeline.js'
import { buildExecutingTurnContext, type InboundPipelineHost } from '../src/inbound/turn-state-registry.js'
import { PeerCollabError, PeerCollabService } from '../src/peer/collab-service.js'
import { PeerCollabRepo } from '../src/storage/peer-collab-repo.js'
import { LarkBridgeStore } from '../src/store.js'

const tempDirs: string[] = []

function createTempStore(): LarkBridgeStore {
  const dir = mkdtempSync(join(tmpdir(), 'workmate-peer-collab-'))
  tempDirs.push(dir)
  return new LarkBridgeStore(dir)
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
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
    role: { enabled: true, name: `${name}工程师`, systemPrompt: '' },
  })
}

function makeInboundMsg(overrides: Partial<InboundLarkMessage> = {}): InboundLarkMessage {
  return {
    botId: 'bot-a',
    larkAppId: 'cli_a',
    botOpenId: 'ou_alpha',
    messageId: 'om_msg_1',
    chatId: 'oc_team',
    chatType: 'group',
    msgType: 'text',
    senderOpenId: 'ou_beta',
    senderType: 'bot',
    text: '@_user_1 请复核方案',
    rawContent: '{"text":"@_user_1 请复核方案"}',
    mentions: [{ key: '@_user_1', openId: 'ou_alpha', name: 'Alpha' }],
    imageKeys: [],
    rootId: 'om_root_1',
    threadId: 'omt_1',
    createTimeMs: 1_700_000_000_000,
    ...overrides,
  }
}

describe('PeerCollabRepo & Migration 017', () => {
  it('records, filters, trims excess rows, and prunes expired peer_collab_events', () => {
    const store = createTempStore()
    try {
      const repo = new PeerCollabRepo(store.db, 3)
      const now = 1_700_000_000_000

      repo.recordEvent({
        kind: 'handoff',
        mode: 'feishu',
        chatId: 'oc_1',
        fromBotId: 'bot-a',
        toOpenId: 'ou_b',
        hopCount: 1,
        status: 'ok',
        summary: 'first',
        artifacts: [{ kind: 'pr', value: 'https://github.com/org/repo/pull/1' }],
        createdAtMs: now - 10_000,
      })
      repo.recordEvent({
        kind: 'cancel',
        mode: 'feishu',
        chatId: 'oc_1',
        fromBotId: 'bot-a',
        status: 'cancelled',
        summary: 'second',
        createdAtMs: now - 5_000,
      })
      repo.recordEvent({
        kind: 'handoff',
        mode: 'local',
        chatId: 'oc_2',
        fromBotId: 'bot-b',
        toBotId: 'bot-a',
        status: 'ok',
        summary: 'third',
        createdAtMs: now - 2_000,
      })
      repo.recordEvent({
        kind: 'handoff',
        mode: 'feishu',
        chatId: 'oc_1',
        fromBotId: 'bot-a',
        status: 'silenced',
        summary: 'fourth',
        createdAtMs: now,
      })

      expect(repo.trimExcess()).toBe(1)
      const remaining = repo.listEvents({ limit: 10 })
      expect(remaining.map((e) => e.summary)).toEqual(['fourth', 'third', 'second'])

      const filtered = repo.listEvents({ chatId: 'oc_1', kind: 'handoff' })
      expect(filtered).toHaveLength(1)
      expect(filtered[0]!.summary).toBe('fourth')

      expect(repo.pruneOlderThan(now - 3_000)).toBe(1)
      expect(repo.listEvents({ limit: 10 }).map((e) => e.summary)).toEqual(['fourth', 'third'])
    } finally {
      store.close()
    }
  })
})

describe('PeerCollabService — candidates, local sync, staging, Turn-End Dispatch & final-round block', () => {
  it('discovers local/cross-host candidates and syncs reciprocal configs to selected local peers', async () => {
    const store = createTempStore()
    try {
      const botA = store.upsertBot(makeBot('bot-a', 'Alpha', 'cli_a'))
      const botB = store.upsertBot(makeBot('bot-b', 'Beta', 'cli_b'))
      store.upsertGroup({
        botId: botA.id,
        chatId: 'oc_team',
        chatName: '研发协作群',
        enabled: true,
      })

      const connections = {
        listBotStatuses: vi.fn(() => [
          {
            botId: 'bot-a',
            larkAppId: 'cli_a',
            name: 'Alpha',
            enabled: true,
            connected: true,
            botOpenId: 'ou_alpha',
            activeBindings: 0,
          },
          {
            botId: 'bot-b',
            larkAppId: 'cli_b',
            name: 'Beta',
            enabled: true,
            connected: true,
            botOpenId: 'ou_beta',
            activeBindings: 0,
          },
        ]),
        listGroupMembers: vi.fn(async () => [
          { openId: 'ou_human', name: 'Alice', memberType: 'user' as const },
          { openId: 'ou_beta', name: 'Beta', memberType: 'bot' as const, larkAppId: 'cli_b' },
          { openId: 'ou_gamma', name: 'Gamma', memberType: 'bot' as const, larkAppId: 'cli_g' },
        ]),
        transportFor: vi.fn(),
      }

      const svc = new PeerCollabService({
        ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never,
        store,
        connections: connections as never,
        getFacade: () => ({}) as never,
        getInbound: () => ({}) as never,
      })

      const candidates = await svc.listGroupCollabCandidates('bot-a', 'oc_team')
      expect(candidates).toHaveLength(2)
      // Local peer sorted first
      expect(candidates[0]).toMatchObject({
        openId: 'ou_beta',
        isLocal: true,
        localBotId: 'bot-b',
        connected: true,
        defaultRoleSummary: 'Beta工程师',
      })
      expect(candidates[1]).toMatchObject({
        openId: 'ou_gamma',
        isLocal: false,
      })

      const synced = await svc.syncLocalPeerGroupConfigs('bot-a', 'oc_team', {
        enabled: true,
        coordinatorOpenId: 'ou_alpha',
        maxHops: 5,
        multiMentionWaitSec: 8,
        peers: [
          {
            openId: 'ou_beta',
            larkAppId: 'cli_b',
            localBotId: 'bot-b',
            name: 'Beta',
            roleSummary: '代码评审',
            allowHandoff: true,
            allowAsk: true,
          },
          {
            openId: 'ou_gamma',
            larkAppId: 'cli_g',
            localBotId: '',
            name: 'Gamma',
            roleSummary: 'QA 验收',
            allowHandoff: true,
            allowAsk: true,
          },
        ],
      })

      expect(synced).toEqual(['bot-b'])
      const syncedGroupB = store.getGroup(botB.id, 'oc_team')
      expect(syncedGroupB?.collab?.enabled).toBe(true)
      expect(syncedGroupB?.collab?.maxHops).toBe(5)
      expect(syncedGroupB?.collab?.coordinatorOpenId).toBe('ou_alpha')
      // Bot B's peer list includes Alpha + Gamma and excludes Beta itself
      expect(syncedGroupB?.collab?.peers.map((p) => p.openId).sort()).toEqual([
        'ou_alpha',
        'ou_gamma',
      ])
    } finally {
      store.close()
    }
  })

  it('stages handoff on active turn (last call wins), blocks final_round, and dispatches native text @ at turn end', async () => {
    const store = createTempStore()
    try {
      const botA = store.upsertBot(makeBot('bot-a', 'Alpha', 'cli_a'))
      const group = store.upsertGroup({
        botId: botA.id,
        chatId: 'oc_team',
        chatName: '研发协作群',
        enabled: true,
        collab: {
          enabled: true,
          maxHops: 4,
          peers: [
            { openId: 'ou_beta', name: 'Beta', larkAppId: 'cli_b', roleSummary: '后端开发' },
          ],
        },
      })

      const sentProactive: Array<Record<string, unknown>> = []
      const uploadedFiles: string[] = []
      const fakeTransport = {
        state: { botOpenId: 'ou_alpha' },
        uploadFileBuffer: vi.fn(async (_buf: Buffer, name: string) => {
          uploadedFiles.push(name)
          return { fileKey: `fk_${name}` }
        }),
        sendProactiveMessage: vi.fn(async (opts: Record<string, unknown>) => {
          sentProactive.push(opts)
          return { messageId: `om_sent_${sentProactive.length}`, rootId: 'om_root_1', threadId: 'omt_1' }
        }),
      } as unknown as LarkBotTransport

      let stagedPending: unknown = undefined
      let isFinalRound = false
      const inbound = {
        stagePendingHandoff: vi.fn((_sid: string, pending: unknown) => {
          if (isFinalRound) {
            return { matched: true, finalRoundBlocked: true, turnId: 'turn_1' }
          }
          stagedPending = pending
          return { matched: true, finalRoundBlocked: false, turnId: 'turn_1' }
        }),
        isSessionInFinalCollabRound: vi.fn(() => isFinalRound),
      }
      const facade = {
        resolveCliSessionIdentity: vi.fn(() => ({
          canonicalSessionId: 'sess_1',
          provided: true,
          unresolved: false,
          rawSessionId: 'sess_1',
        })),
        resolveAgentContext: vi.fn(() => ({
          sessionId: 'sess_1',
          bound: true,
          botId: 'bot-a',
          chatId: 'oc_team',
          replyToMessageId: 'om_root_1',
          replyInThread: true,
          threadId: 'omt_1',
          routeKey: 'cli_a:oc_team:om_root_1',
        })),
      }
      const connections = {
        listBotStatuses: vi.fn(() => [
          {
            botId: 'bot-a',
            larkAppId: 'cli_a',
            name: 'Alpha',
            enabled: true,
            connected: true,
            botOpenId: 'ou_alpha',
            activeBindings: 1,
          },
        ]),
        transportFor: vi.fn(() => fakeTransport),
      }

      const svc = new PeerCollabService({
        ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never,
        store,
        connections: connections as never,
        getFacade: () => facade as never,
        getInbound: () => inbound as never,
      })

      // Staging during active turn does NOT send immediately
      const stageRes = await svc.stageOrDispatchHandoff({
        sessionId: 'sess_1',
        to: 'Beta',
        summary: '请复核接口变更并补充回归测试',
        artifacts: [{ kind: 'pr', value: 'https://github.com/org/repo/pull/42' }],
        files: [{ fileName: 'diff.txt', dataBase64: Buffer.from('hello').toString('base64') }],
        enforceCliScope: true,
      })
      expect(stageRes.staged).toBe(true)
      expect(stageRes.dispatched).toBe(false)
      expect(sentProactive).toHaveLength(0)

      // Final round blocks both staged and immediate handoffs
      isFinalRound = true
      await expect(
        svc.stageOrDispatchHandoff({
          sessionId: 'sess_1',
          to: 'Beta',
          summary: '试图越界交棒',
          enforceCliScope: true,
        }),
      ).rejects.toMatchObject({ code: 'peer_collab_final_round', status: 409 })
      await expect(
        svc.stageOrDispatchHandoff({
          sessionId: 'sess_1',
          to: 'Beta',
          summary: '试图立即越界交棒',
          immediate: true,
          enforceCliScope: true,
        }),
      ).rejects.toMatchObject({ code: 'peer_collab_final_round', status: 409 })
      isFinalRound = false

      // Turn-End Dispatch sends file + native `msg_type: 'text'` with `<at user_id="ou_beta">`
      await svc.dispatchStagedHandoff({
        bot: botA,
        transport: fakeTransport,
        msg: makeInboundMsg({ senderType: 'user', senderOpenId: 'ou_human' }),
        decision: {
          action: 'agent',
          trigger: 'mention',
          routeKey: 'cli_a:oc_team:om_root_1',
          replyMode: 'new-topic',
          sessionMode: 'thread',
          workingDir: botA.defaultWorkingDir,
          workspaceName: 'demo',
          agentPreset: 'standard',
          userText: 'hi',
          useCard: true,
          sendIntermediateMessages: false,
          allowSilentEmptyReply: false,
          autoCloseAfterCompletion: false,
        },
        pending: stagedPending as never,
        traceId: 'tr_test',
        sessionId: 'sess_1',
        deliveredRouteKey: 'cli_a:oc_team:om_root_1',
        sentReply: { messageId: 'om_card_1', rootId: 'om_root_1', threadId: 'omt_1' },
        replyText: '主回复已完成',
        hopIndex: 1,
      })

      expect(uploadedFiles).toEqual(['diff.txt'])
      expect(sentProactive).toHaveLength(2)
      expect(sentProactive[0]).toMatchObject({
        msgType: 'file',
        replyToMessageId: 'om_root_1',
        replyInThread: true,
      })
      expect(sentProactive[1]).toMatchObject({
        msgType: 'text',
        replyToMessageId: 'om_root_1',
        replyInThread: true,
      })
      const parsedText = JSON.parse(String(sentProactive[1]!.content)) as { text: string }
      expect(parsedText.text).toContain('<at user_id="ou_beta">Beta</at>')
      expect(parsedText.text).toContain('https://github.com/org/repo/pull/42')
      expect(parsedText.text).toContain('diff.txt')

      const logged = store.listPeerCollabEvents({ chatId: group.chatId })
      expect(logged).toHaveLength(1)
      expect(logged[0]).toMatchObject({
        kind: 'handoff',
        mode: 'feishu',
        fromBotId: 'bot-a',
        toOpenId: 'ou_beta',
        status: 'ok',
        hopCount: 1,
      })

      // Unlisted target rejected fail-closed
      await expect(
        svc.stageOrDispatchHandoff({
          sessionId: 'sess_1',
          to: 'UnknownBot',
          summary: 'test',
          enforceCliScope: true,
        }),
      ).rejects.toBeInstanceOf(PeerCollabError)
    } finally {
      store.close()
    }
  })
})

describe('InboundPipeline — polite closing skip, bare /cancel & approval human backtrace', () => {
  it('fast-skips pure polite closings from peer bots with zero LLM calls and keeps bare /cancel silent when idle', async () => {
    const bot = makeBot('bot-a', 'Alpha', 'cli_a')
    const group = LarkGroupConfigSchema.parse({
      key: 'bot-a:oc_team',
      botId: 'bot-a',
      chatId: 'oc_team',
      chatName: '协作群',
      enabled: true,
      collab: {
        enabled: true,
        maxHops: 4,
        peers: [{ openId: 'ou_beta', name: 'Beta', roleSummary: '后端' }],
      },
    })
    const events: Array<{ kind: string; summary: string }> = []
    const collabEvents: Array<Record<string, unknown>> = []
    const acquireAgent = vi.fn()
    const sendReply = vi.fn(async () => ({ messageId: 'om_reply' }))

    const host: InboundPipelineHost = {
      ctx: {
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        agents: { get: vi.fn(() => undefined) },
      } as unknown as InboundPipelineHost['ctx'],
      store: {
        getBot: vi.fn(() => bot),
        getGroup: vi.fn(() => group),
        getBinding: vi.fn(() => undefined),
        resolveChatName: vi.fn(() => '协作群'),
        resolveGroupWorkspaceName: vi.fn(() => 'demo'),
        resolveBotWorkspaceName: vi.fn(() => 'demo'),
        listSeenMessages: vi.fn(() => []),
        rememberSeenMessage: vi.fn(),
        upsertPendingTurn: vi.fn(),
        deletePendingTurn: vi.fn(),
        listPendingTurns: vi.fn(() => []),
        recordEvent: vi.fn((ev) => events.push({ kind: ev.kind, summary: ev.summary })),
        recordMetric: vi.fn(),
        recordPeerCollabEvent: vi.fn((ev) => collabEvents.push(ev)),
      } as unknown as InboundPipelineHost['store'],
      runtimes: { list: vi.fn(async () => []) } as unknown as InboundPipelineHost['runtimes'],
      connections: {
        getTransport: vi.fn(() => undefined),
        isActiveTransport: vi.fn(() => true),
        listBotStatuses: vi.fn(() => []),
        resolveGroupMemberProfile: vi.fn(async () => undefined),
      } as unknown as InboundPipelineHost['connections'],
      sessions: {
        acquireAgent,
        getActor: vi.fn(() => undefined),
      } as unknown as InboundPipelineHost['sessions'],
      titleGuard: { ensureCleanSessionTitle: vi.fn() } as unknown as InboundPipelineHost['titleGuard'],
      shutdownSignal: new AbortController().signal,
      isDisposed: () => false,
      sessionWebUrl: (sid) => `http://localhost/s/${sid}`,
    }

    const transport = {
      state: { botOpenId: 'ou_alpha' },
      sendReply,
      listMessages: vi.fn(async (): Promise<LarkHistoryMessage[]> => []),
    } as unknown as LarkBotTransport

    const pipeline = new InboundPipeline(host)

    // 1. Polite closing from whitelisted peer -> zero LLM calls, silent skip recorded
    await pipeline.handleInbound(
      bot.id,
      transport,
      makeInboundMsg({
        messageId: 'om_polite_1',
        text: '@_user_1 收到，辛苦了！',
      }),
    )
    expect(acquireAgent).not.toHaveBeenCalled()
    expect(sendReply).not.toHaveBeenCalled()
    expect(events.some((e) => e.kind === 'silent_skip')).toBe(true)
    expect(collabEvents.some((e) => e.status === 'silenced')).toBe(true)

    // 2. Bare /cancel from human inside collab thread while idle -> silent (no reply spam)
    await pipeline.handleInbound(
      bot.id,
      transport,
      makeInboundMsg({
        messageId: 'om_cancel_1',
        senderType: 'user',
        senderOpenId: 'ou_human_1',
        text: '/cancel',
        mentions: [],
      }),
    )
    expect(sendReply).not.toHaveBeenCalled()
  })

  it('backtraces approval requesterOpenId to the thread human initiator when triggered by a peer bot', () => {
    const bot = makeBot('bot-b', 'Beta', 'cli_b')
    const execTurn = buildExecutingTurnContext(
      bot,
      makeInboundMsg({
        botId: 'bot-b',
        larkAppId: 'cli_b',
        botOpenId: 'ou_beta',
        senderType: 'bot',
        senderOpenId: 'ou_alpha',
      }),
      {
        action: 'agent',
        trigger: 'peer-collab',
        routeKey: 'cli_b:oc_team:om_root_1',
        replyMode: 'new-topic',
        sessionMode: 'thread',
        workingDir: bot.defaultWorkingDir,
        workspaceName: 'demo',
        agentPreset: 'standard',
        userText: '请执行发布',
        useCard: true,
        sendIntermediateMessages: false,
        allowSilentEmptyReply: false,
        autoCloseAfterCompletion: false,
      },
      '协作群',
      'Alpha',
      { openId: 'ou_human_in_b_scope', name: 'Harry' },
    )

    const resolved = resolveFeishuApprovalOrigin(
      {
        store: {
          getBot: () => bot,
          resolveChatName: () => '协作群',
          listBindings: () => [],
          listReminders: () => [],
        } as never,
        getExecutingTurnContext: () => execTurn,
      },
      'sess_b',
    )

    expect(resolved?.requesterOpenId).toBe('ou_human_in_b_scope')
    expect(resolved?.requesterName).toBe('Harry')
    expect(resolved?.origin.deliveryMode).toBe('thread')
    expect(resolved?.origin.replyToMessageId).toBe('om_root_1')
  })
})
