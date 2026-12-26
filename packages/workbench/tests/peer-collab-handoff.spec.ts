import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  LarkBotConfigSchema,
  LarkGroupConfigSchema,
  decideLarkRouting,
  type InboundLarkMessage,
  type LarkBotTransport,
  type LarkHistoryMessage,
} from '@workmate/channel-lark'
import {
  DEFAULT_PEER_ASK_TIMEOUT_SEC,
  MAX_PEER_ASK_TIMEOUT_SEC,
  PEER_ASK_HTTP_TIMEOUT_BUFFER_MS,
  handlePeerCommand,
} from '../../cli/bin/peer-command.mjs'
import { apiRequest } from '../../cli/bin/workmate-helper.mjs'
import { resolveFeishuApprovalOrigin } from '../src/approval-policy.js'
import { InboundPipeline } from '../src/inbound-pipeline.js'
import { InboundPayloadHydrator } from '../src/inbound/payload-hydrator.js'
import { buildExecutingTurnContext, type InboundPipelineHost } from '../src/inbound/turn-state-registry.js'
import { InboundMediaCache } from '../src/media-intake.js'
import { PeerCollabError, PeerCollabService } from '../src/peer/collab-service.js'
import { LocalPeerBus } from '../src/peer/local-bus.js'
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

  it('deduplicates local bots across app-scoped Feishu openIds and preserves current-app openId & saved roleSummary', async () => {
    const store = createTempStore()
    try {
      const botA = store.upsertBot(makeBot('bot-a', 'Alpha', 'cli_a'))
      const botB = store.upsertBot(makeBot('bot-b', 'Beta', 'cli_b'))
      const botC = store.upsertBot(makeBot('bot-c', 'Charlie', 'cli_c'))
      store.upsertGroup({
        botId: botA.id,
        chatId: 'oc_team',
        chatName: '研发协作群',
        enabled: true,
        collab: {
          enabled: true,
          coordinatorOpenId: 'ou_b_in_a',
          maxHops: 6,
          peers: [
            {
              openId: 'ou_b_in_a',
              larkAppId: 'cli_b',
              localBotId: 'bot-b',
              name: 'Beta',
              roleSummary: '负责需求拆解与架构规划',
            },
            {
              // Simulate a previously polluted cross-app openId saved in config
              openId: 'ou_c_self',
              larkAppId: 'cli_c',
              localBotId: 'bot-c',
              name: 'Charlie',
              roleSummary: '负责独立评审与端到端验证',
            },
          ],
        },
      })
      store.upsertGroup({ botId: botB.id, chatId: 'oc_team', chatName: '研发协作群', enabled: true })
      store.upsertGroup({ botId: botC.id, chatId: 'oc_team', chatName: '研发协作群', enabled: true })

      const connections = {
        listBotStatuses: vi.fn(() => [
          {
            botId: 'bot-a',
            larkAppId: 'cli_a',
            name: 'Alpha',
            enabled: true,
            connected: true,
            botOpenId: 'ou_a_self',
            activeBindings: 0,
          },
          {
            botId: 'bot-b',
            larkAppId: 'cli_b',
            name: 'Beta',
            enabled: true,
            connected: true,
            botOpenId: 'ou_b_self',
            activeBindings: 0,
          },
          {
            botId: 'bot-c',
            larkAppId: 'cli_c',
            name: 'Charlie',
            enabled: true,
            connected: true,
            botOpenId: 'ou_c_self',
            activeBindings: 0,
          },
        ]),
        listGroupMembers: vi.fn(async () => [
          { openId: 'ou_human_in_a', name: 'Alex Chen', memberType: 'user' as const },
          // Feishu returns app-scoped openIds under bot-a's app, different from bot-b/bot-c self openIds
          { openId: 'ou_b_in_a', name: 'Beta', memberType: 'bot' as const, larkAppId: 'cli_b' },
          { openId: 'ou_c_in_a', name: 'Charlie', memberType: 'bot' as const, larkAppId: 'cli_c' },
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
      expect(candidates[0]).toMatchObject({
        openId: 'ou_b_in_a',
        larkAppId: 'cli_b',
        localBotId: 'bot-b',
        isLocal: true,
        connected: true,
        defaultRoleSummary: '负责需求拆解与架构规划',
      })
      expect(candidates[1]).toMatchObject({
        openId: 'ou_c_in_a',
        larkAppId: 'cli_c',
        localBotId: 'bot-c',
        isLocal: true,
        connected: true,
        defaultRoleSummary: '负责独立评审与端到端验证',
      })

      // Also verify fallback deduplication when /members/bots omits larkAppId on a brand-new group
      store.upsertGroup({ botId: botA.id, chatId: 'oc_fresh', chatName: '新群', enabled: true })
      store.upsertGroup({ botId: botB.id, chatId: 'oc_fresh', chatName: '新群', enabled: true })
      connections.listGroupMembers.mockResolvedValueOnce([
        { openId: 'ou_b_in_a_fresh', name: 'Beta', memberType: 'bot' as const },
      ])
      const freshCandidates = await svc.listGroupCollabCandidates('bot-a', 'oc_fresh')
      expect(freshCandidates).toHaveLength(1)
      expect(freshCandidates[0]).toMatchObject({
        openId: 'ou_b_in_a_fresh',
        larkAppId: 'cli_b',
        localBotId: 'bot-b',
        isLocal: true,
      })
    } finally {
      store.close()
    }
  })

  it('syncLocalPeerGroupConfigs translates peer openIds and coordinatorOpenId into each target local bot app scope', async () => {
    const store = createTempStore()
    try {
      const botA = store.upsertBot(makeBot('bot-a', 'Alpha', 'cli_a'))
      const botB = store.upsertBot(makeBot('bot-b', 'Beta', 'cli_b'))
      const botC = store.upsertBot(makeBot('bot-c', 'Charlie', 'cli_c'))

      store.upsertGroup({
        botId: botA.id,
        chatId: 'oc_team',
        chatName: '研发协作群',
        enabled: true,
      })
      store.upsertGroup({
        botId: botB.id,
        chatId: 'oc_team',
        chatName: '研发协作群',
        enabled: true,
        collab: {
          enabled: true,
          coordinatorOpenId: 'ou_b_self',
          maxHops: 6,
          peers: [
            {
              openId: 'ou_a_in_b',
              larkAppId: 'cli_a',
              localBotId: 'bot-a',
              name: 'Alpha',
              roleSummary: '负责编码实现与单测交付',
            },
          ],
        },
      })
      store.upsertGroup({
        botId: botC.id,
        chatId: 'oc_team',
        chatName: '研发协作群',
        enabled: true,
      })

      const membersByBot: Record<string, Array<{ openId: string; name: string; memberType: 'bot'; larkAppId: string }>> = {
        'bot-a': [
          { openId: 'ou_b_in_a', name: 'Beta', memberType: 'bot', larkAppId: 'cli_b' },
          { openId: 'ou_c_in_a', name: 'Charlie', memberType: 'bot', larkAppId: 'cli_c' },
          { openId: 'ou_g_in_a', name: 'Gamma', memberType: 'bot', larkAppId: 'cli_g' },
        ],
        'bot-b': [
          { openId: 'ou_a_in_b', name: 'Alpha', memberType: 'bot', larkAppId: 'cli_a' },
          { openId: 'ou_c_in_b', name: 'Charlie', memberType: 'bot', larkAppId: 'cli_c' },
          { openId: 'ou_g_in_b', name: 'Gamma', memberType: 'bot', larkAppId: 'cli_g' },
        ],
        'bot-c': [
          { openId: 'ou_a_in_c', name: 'Alpha', memberType: 'bot', larkAppId: 'cli_a' },
          { openId: 'ou_b_in_c', name: 'Beta', memberType: 'bot', larkAppId: 'cli_b' },
          { openId: 'ou_g_in_c', name: 'Gamma', memberType: 'bot', larkAppId: 'cli_g' },
        ],
      }

      const connections = {
        listBotStatuses: vi.fn(() => [
          {
            botId: 'bot-a',
            larkAppId: 'cli_a',
            name: 'Alpha',
            enabled: true,
            connected: true,
            botOpenId: 'ou_a_self',
            activeBindings: 0,
          },
          {
            botId: 'bot-b',
            larkAppId: 'cli_b',
            name: 'Beta',
            enabled: true,
            connected: true,
            botOpenId: 'ou_b_self',
            activeBindings: 0,
          },
          {
            botId: 'bot-c',
            larkAppId: 'cli_c',
            name: 'Charlie',
            enabled: true,
            connected: true,
            botOpenId: 'ou_c_self',
            activeBindings: 0,
          },
        ]),
        listGroupMembers: vi.fn(async (targetBotId: string) => membersByBot[targetBotId] ?? []),
        transportFor: vi.fn(),
      }

      const svc = new PeerCollabService({
        ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never,
        store,
        connections: connections as never,
        getFacade: () => ({}) as never,
        getInbound: () => ({}) as never,
      })

      const synced = await svc.syncLocalPeerGroupConfigs('bot-a', 'oc_team', {
        enabled: true,
        coordinatorOpenId: 'ou_b_in_a',
        maxHops: 8,
        multiMentionWaitSec: 8,
        peers: [
          {
            openId: 'ou_b_in_a',
            larkAppId: 'cli_b',
            localBotId: 'bot-b',
            name: 'Beta',
            roleSummary: '负责需求拆解与统筹',
            allowHandoff: true,
            allowAsk: true,
          },
          {
            openId: 'ou_c_in_a',
            larkAppId: 'cli_c',
            localBotId: 'bot-c',
            name: 'Charlie',
            roleSummary: '负责独立验收',
            allowHandoff: true,
            allowAsk: true,
          },
          {
            openId: 'ou_g_in_a',
            larkAppId: 'cli_g',
            localBotId: '',
            name: 'Gamma',
            roleSummary: '跨机安全审查',
            allowHandoff: true,
            allowAsk: true,
          },
        ],
      })

      expect(synced).toEqual(['bot-b', 'bot-c'])

      const syncedB = store.getGroup(botB.id, 'oc_team')
      expect(syncedB?.collab?.coordinatorOpenId).toBe('ou_b_self')
      expect(syncedB?.collab?.peers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            openId: 'ou_a_in_b',
            larkAppId: 'cli_a',
            localBotId: 'bot-a',
            roleSummary: '负责编码实现与单测交付',
          }),
          expect.objectContaining({
            openId: 'ou_c_in_b',
            larkAppId: 'cli_c',
            localBotId: 'bot-c',
            roleSummary: '负责独立验收',
          }),
          expect.objectContaining({
            openId: 'ou_g_in_b',
            larkAppId: 'cli_g',
            roleSummary: '跨机安全审查',
          }),
        ]),
      )
      expect(syncedB?.collab?.peers).toHaveLength(3)

      const syncedC = store.getGroup(botC.id, 'oc_team')
      expect(syncedC?.collab?.coordinatorOpenId).toBe('ou_b_in_c')
      expect(syncedC?.collab?.peers.map((p) => p.openId).sort()).toEqual([
        'ou_a_in_c',
        'ou_b_in_c',
        'ou_g_in_c',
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
      for (const immediate of [false, true]) {
        await expect(
          svc.stageOrDispatchHandoff({
            sessionId: 'sess_1',
            to: 'Beta',
            summary: '试图越界交棒',
            immediate,
            enforceCliScope: true,
          }),
        ).rejects.toMatchObject({
          code: 'peer_collab_final_round',
          status: 409,
          message: expect.stringMatching(/禁止继续交棒.*通知不等于要求确认/),
        })
      }
      expect(sentProactive).toHaveLength(0)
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

  it('injects <collab_peers> on first turn (including listener) and compact followup note on subsequent turns', async () => {
    const store = createTempStore()
    try {
      const botA = store.upsertBot(makeBot('bot-a', 'Alpha', 'cli_a'))
      const botB = store.upsertBot(makeBot('bot-b', 'Beta', 'cli_b'))
      store.upsertGroup({
        botId: botA.id,
        chatId: 'oc_team',
        chatName: '研发协作群',
        enabled: true,
        collab: {
          enabled: true,
          coordinatorOpenId: 'ou_alpha',
          maxHops: 6,
          peers: [
            {
              openId: 'ou_beta',
              larkAppId: 'cli_b',
              localBotId: botB.id,
              name: 'Beta',
              roleSummary: '负责编码实现与单测',
              allowHandoff: true,
              allowAsk: true,
            },
            {
              openId: 'ou_gamma',
              larkAppId: 'cli_g',
              localBotId: '',
              name: 'Gamma',
              roleSummary: '负责独立审查验证',
              allowHandoff: true,
              allowAsk: true,
            },
          ],
        },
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
        transportFor: vi.fn(),
        getTransport: vi.fn(),
      }

      const svc = new PeerCollabService({
        ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never,
        store,
        connections: connections as never,
        getFacade: () => ({}) as never,
        getInbound: () => ({}) as never,
      })
      svc.setLocalHandoffHandler(async () => ({ delivered: true }))

      const roster = svc.resolvePromptCollabRoster({
        botId: 'bot-a',
        chatId: 'oc_team',
        selfBotOpenId: 'ou_alpha',
      })
      expect(roster).toMatchObject({
        selfRole: 'coordinator',
        maxHops: 6,
      })
      expect(roster?.peers).toHaveLength(2)
      expect(roster?.peers[0]).toMatchObject({ name: 'Beta', mode: 'local' })
      expect(roster?.peers[1]).toMatchObject({ name: 'Gamma', mode: 'feishu' })

      const hydrator = new InboundPayloadHydrator({
        ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never,
        store,
        connections: connections as never,
        peerCollab: svc,
      } as unknown as InboundPipelineHost)

      const transport = { state: { botOpenId: 'ou_alpha' } } as unknown as LarkBotTransport
      const baseDecision = {
        action: 'agent' as const,
        trigger: 'listener' as const,
        routeKey: 'cli_a:oc_team:om_msg_1',
        replyMode: 'new-topic' as const,
        sessionMode: 'thread' as const,
        workingDir: botA.defaultWorkingDir,
        workspaceName: 'demo',
        agentPreset: 'standard',
        userText: '请评估扩容计划',
        promptText: '请评估扩容计划',
        turnReminders: [],
        useCard: true,
        cotEnabled: false,
        cotToolResultEnabled: false,
        sendIntermediateMessages: false,
        allowSilentEmptyReply: true,
        autoCloseAfterCompletion: false,
      }
      const makeQueued = (
        msg: InboundLarkMessage,
        decision: typeof baseDecision & { peerCollab?: { hopCount: number; maxHops: number; finalRound: boolean } },
      ) => ({
        msg,
        decision,
        traceId: 'tr_test',
        mediaCache: new InboundMediaCache(),
        activeTurn: { settled: false } as never,
      })

      // 1. First turn via listener -> receives full <collab_peers> block
      const firstBlocks = await hydrator.buildBatchPrompt(
        botA,
        transport,
        [makeQueued(makeInboundMsg({ senderType: 'user', senderOpenId: 'ou_human', mentions: [] }), baseDecision)],
        baseDecision,
        true,
        '研发协作群',
        'sess_1',
      )
      const firstText = (firstBlocks[0] as { type: 'text'; text: string }).text
      expect(firstText).toContain('<collab_peers role="coordinator" max_hops="6">')
      expect(firstText).not.toContain('小队暂停')
      expect(firstText).toContain('Beta（同机在线，支持 handoff / ask）：负责编码实现与单测')
      expect(firstText).toContain('Gamma（跨机飞书，支持 handoff）：负责独立审查验证')

      // 2. Follow-up active-thread turn -> omits full block, injects compact single-line anchor in <lark_context>
      const followupDecision = {
        ...baseDecision,
        trigger: 'active-thread' as const,
        userText: '按方案 B 执行',
        promptText: '按方案 B 执行',
      }
      const followupBlocks = await hydrator.buildBatchPrompt(
        botA,
        transport,
        [makeQueued(makeInboundMsg({ messageId: 'om_msg_2', senderType: 'user', senderOpenId: 'ou_human', mentions: [] }), followupDecision)],
        followupDecision,
        false,
        '研发协作群',
        'sess_1',
      )
      const followupText = (followupBlocks[0] as { type: 'text'; text: string }).text
      expect(followupText).not.toContain('<collab_peers')
      expect(followupText).not.toContain('小队暂停')
      expect(followupText).toContain('协作伙伴：Beta（负责编码实现与单测）、Gamma（负责独立审查验证）')

      // 3. Final peer-collab round follow-up -> skips handoff nudge so it does not contradict final_round
      const finalRoundDecision = {
        ...followupDecision,
        trigger: 'peer-collab' as const,
        peerCollab: { hopCount: 6, maxHops: 6, finalRound: true },
      }
      const finalBlocks = await hydrator.buildBatchPrompt(
        botA,
        transport,
        [makeQueued(makeInboundMsg({ messageId: 'om_msg_3' }), finalRoundDecision)],
        finalRoundDecision,
        false,
        '研发协作群',
        'sess_1',
      )
      const finalText = (finalBlocks[0] as { type: 'text'; text: string }).text
      expect(finalText).not.toContain('协作伙伴：')
      expect(finalText).not.toContain('小队暂停')
    } finally {
      store.close()
    }
  })

  function teamPromptFixture(store: LarkBridgeStore, coordinator: string) {
    const bot = store.upsertBot({
      ...makeBot('bot-a', 'Alpha', 'cli_a'),
      mentionTriggerMode: 'mention_only',
    })
    const peer = store.upsertBot(makeBot('bot-b', 'Beta', 'cli_b'))
    const third = store.upsertBot(makeBot('bot-c', 'Gamma', 'cli_c'))
    const chatId = 'oc_team'
    for (const member of coordinator === 'absent' ? [bot, peer] : [bot, peer, third]) {
      store.mergeDiscoveredChats(member.id, [
        { botId: member.id, botName: member.name, larkAppId: member.larkAppId, chatId, name: '协作群' },
      ])
    }
    if (coordinator === 'group-disabled') {
      store.upsertGroup({ botId: third.id, chatId, enabled: false })
    }
    const ctx = { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never
    const states = [bot, peer, third].map((member, index) => ({
      botId: member.id,
      larkAppId: member.larkAppId,
      name: member.name,
      connected: member !== third || coordinator !== 'offline',
      remoteBotName: ['飞书甲', '飞书乙', '飞书丙'][index],
    }))
    const fetchBotProfile = vi.fn()
    const connections = {
      listBotStatuses: () => states.map(({ botId, larkAppId, name, connected }) =>
        ({ botId, larkAppId, name, connected })),
      getTransport: (id: string) => {
        const state = states.find((entry) => entry.botId === id)
        return state ? { state, fetchBotProfile } : undefined
      },
    } as never
    const peerCollab = new PeerCollabService({
      ctx,
      store,
      connections,
      getFacade: () => ({
        resolveCliSessionIdentity: () => ({ canonicalSessionId: 'sess_team', provided: true }),
        resolveAgentContext: () => ({ bound: true, botId: bot.id, chatId }),
      }) as never,
      getInbound: () => ({
        stagePendingHandoff: () => ({ matched: true, finalRoundBlocked: false }),
      }) as never,
    })
    const hydrator = new InboundPayloadHydrator({
      ctx, store, connections, peerCollab,
    } as unknown as InboundPipelineHost)
    const transport = { state: { botOpenId: 'ou_alpha' } } as unknown as LarkBotTransport
    const route = (priorHops: number, human = false) => {
      const msg = makeInboundMsg({
        messageId: `om_turn_${priorHops}`,
        ...(human ? { senderType: 'user' as const, senderOpenId: 'ou_human' } : {}),
      })
      const decision = decideLarkRouting(bot, msg, {
        groupConfig: store.getEffectiveGroup(bot.id, chatId),
        hasActiveSessionForRoute: () => priorHops > 0,
        getPeerCollabHopCount: () => priorHops,
      })
      if (decision.action !== 'agent') throw new Error(`Unexpected routing: ${decision.action}`)
      return {
        msg,
        decision,
        traceId: 'tr_test',
        mediaCache: new InboundMediaCache(),
        cancelController: new AbortController(),
        activeTurn: { settled: false } as never,
      }
    }
    const render = async (items: ReturnType<typeof route>[], first: boolean) => {
      const blocks = await hydrator.buildBatchPrompt(bot, transport, items, items.at(-1)!.decision, first)
      return blocks.map((block) => block.type === 'text' ? block.text : '').join('')
    }
    const bindTeam = () => {
      store.upsertCollabTeam({
        id: 'team_review',
        name: '复核小队',
        maxHops: 3,
        coordinatorMemberId: coordinator === 'self' ? 'lead' : coordinator === 'peer' ? 'review' : 'other',
        members: [
          { memberId: 'lead', botId: bot.id, roleName: 'Alpha' },
          { memberId: 'review', botId: peer.id, roleName: 'Beta' },
          { memberId: 'other', botId: third.id, roleName: 'Gamma' },
        ],
      })
      store.upsertCollabTeamBinding({
        chatId,
        teamId: 'team_review',
        enabled: true,
        memberOverrides: coordinator === 'disabled' ? { other: { enabled: false } } : {},
        resolvedPeerOpenIds: { [bot.id]: { [peer.id]: 'ou_beta', [third.id]: 'ou_gamma' } },
      })
    }
    return { bot, chatId, bindTeam, route, render, peerCollab, states, fetchBotProfile }
  }

  const coordinators = ['self', 'peer', 'disabled', 'absent', 'offline', 'group-disabled']
  it.each(coordinators)('guides managed public turns with coordinator: %s', async (coordinator) => {
    const store = createTempStore()
    try {
      const { bot, chatId, bindTeam, route, render } = teamPromptFixture(store, coordinator)
      const target = coordinator === 'peer' ? '主控「飞书乙」' : '当前回复伙伴「飞书甲」'
      expect(store.inspectEffectiveGroup(bot.id, chatId)?.collabSource).toBe('auto_local')
      expect(await render([route(0, true)], true)).not.toContain('小队暂停')
      bindTeam()
      const initial = route(0, true)
      const middle = route(1)
      const last = route(2)
      const firstText = await render([initial], true)
      const middleText = await render([middle], false)
      expect(firstText).toContain(`<collab_peers role="${coordinator === 'self' ? 'coordinator' : 'member'}"`)
      expect(middleText).toContain('协作伙伴：')
      expect(middleText).not.toContain('<collab_peers')
      expect(middleText).not.toContain('继续接力')
      const lastFirst = await render([last], true)
      const lastFollowup = await render([middle, last], false)
      for (const text of [firstText, middleText, lastFirst, lastFollowup]) {
        expect(text.match(/小队暂停/g)).toHaveLength(1)
        expect(text).toMatch(/仅确需人介入.*第一句.*谁.*哪里.*原因、完成标准/)
        expect(text).toMatch(/选项、影响、推荐及理由.*不在群里索要密钥/)
        expect(text).toMatch(/有效的原卡.*提交.*不重问、不另要点名或文字.*审批超时未授权/)
        expect(text).toContain('不再另发等待提醒')
        expect(text).toMatch(/无有效原卡.*补资料.*原话题输入 @.*选中当前回复伙伴「飞书甲」.*同一条消息.*不代为点名/)
        expect(text).toMatch(/内部可解决.*已完成.*不要人确认/)
      }
      for (const text of [lastFirst, lastFollowup]) {
        expect(text).toContain('final_round="true"')
        expect(text).toContain(`仅当只差继续接力，首句请发起人在原话题输入 @，从列表选中${target}`)
        expect(text).toMatch(/「继续」开头.*剩余任务.*可复制/)
        expect(text.includes('由你本人接收和跟进')).toBe(coordinator !== 'peer' && coordinator !== 'self')
        if (coordinator === 'disabled' || coordinator === 'absent') {
          expect(text).not.toMatch(/Gamma|提及主控|选中主控/)
        }
        expect(text).not.toMatch(/主控[：「]Gamma|选中主控「Gamma」|飞书丙/)
        expect(text).toContain('继续不等于授权')
        expect(text).not.toMatch(/协作伙伴：|协作指引：|handoff --to|礼貌性互回|确认拍板/)
      }
      const replay = { ...middle, activeTurn: { peerCollabFinalRound: true } as never }
      const recoveredText = await render([replay], false)
      expect(recoveredText).toContain('禁止继续交棒')
      expect(recoveredText).not.toMatch(/handoff --to|礼貌性互回/)
      const supplement = (mention: boolean) => decideLarkRouting(bot, makeInboundMsg({
        senderType: 'user',
        senderOpenId: 'ou_human',
        text: mention ? '@_user_1 2026-12' : '2026-12',
        mentions: mention ? initial.msg.mentions : [],
      }), {
        groupConfig: store.getEffectiveGroup(bot.id, chatId),
        hasActiveSessionForRoute: () => true,
        getRouteTrigger: () => 'peer-collab',
      })
      expect(supplement(false)).toMatchObject({ action: 'ignore', reason: 'no_matching_rule' })
      expect(supplement(true)).toMatchObject({
        action: 'agent', trigger: 'mention', routeKey: middle.decision.routeKey, userText: '2026-12',
      })
      const privateTurn = { ...initial, msg: { ...initial.msg, chatType: 'p2p' as const } }
      expect(await render([privateTurn], true)).not.toContain('小队暂停')
      const ask = { ...initial, decision: { ...initial.decision, trigger: 'peer-ask' as const } }
      const askText = await render([ask], false)
      expect(askText).toContain('仅返回给发起伙伴')
      expect(askText).not.toContain('小队暂停')
      store.upsertCollabTeamBinding({ chatId, teamId: 'team_review', enabled: false })
      expect(await render([initial], false)).not.toContain('小队暂停')
    } finally {
      store.close()
    }
  })

  const senderTarget = '与本条消息发送者同名、同头像的机器人'
  it.each([
    { coordinator: 'self', currentName: undefined, leadName: '飞书乙', target: senderTarget },
    { coordinator: 'disabled', currentName: ' ', leadName: '飞书乙', target: senderTarget },
    { coordinator: 'peer', currentName: '飞书甲', leadName: undefined, target: senderTarget },
    { coordinator: 'peer', currentName: undefined, leadName: '飞书乙', target: '主控「飞书乙」' },
    { coordinator: 'peer', currentName: 'ou_alpha', leadName: 'cli_b', target: senderTarget },
  ])('uses only verified mention names ($coordinator, $currentName, $leadName)', async ({
    coordinator, currentName, leadName, target,
  }) => {
    const store = createTempStore()
    try {
      const { bindTeam, route, render, states, fetchBotProfile } = teamPromptFixture(store, coordinator)
      bindTeam()
      states[0]!.remoteBotName = currentName
      states[1]!.remoteBotName = leadName
      const receiver = currentName === '飞书甲' ? '当前回复伙伴「飞书甲」' : senderTarget
      for (const first of [true, false]) {
        const middle = await render([route(1)], first)
        const final = await render([route(2)], first)
        for (const text of [middle, final]) {
          const instruction = text.match(/小队暂停：[^\n]*/)?.[0]
          expect(instruction).toContain(`从列表选中${receiver}，在同一条消息中发所需内容`)
          expect(instruction).not.toMatch(/Alpha|Beta|Gamma|ou_alpha|cli_b/)
        }
        expect(final).toContain(`从列表选中${target}，并给出同条发送`)
        expect(final).not.toContain('handoff --to')
      }
      expect(fetchBotProfile).not.toHaveBeenCalled()
    } finally {
      store.close()
    }
  })

  it('falls back to the sender when the transport belongs to a previous app', async () => {
    const store = createTempStore()
    try {
      const { bindTeam, route, render, states } = teamPromptFixture(store, 'peer')
      bindTeam()
      states[0]!.larkAppId = 'cli_old'
      states[1]!.larkAppId = 'cli_previous'
      const prompt = await render([route(2)], false)
      expect(prompt.split(`从列表选中${senderTarget}`)).toHaveLength(3)
      expect(prompt).not.toMatch(/飞书甲|飞书乙/)
      expect(prompt).toContain('由你本人接收和跟进')
    } finally {
      store.close()
    }
  })

  it('keeps internal aliases for handoffs when the Feishu display name changes', async () => {
    const store = createTempStore()
    try {
      const { bindTeam, route, render, peerCollab, states } = teamPromptFixture(store, 'peer')
      bindTeam()
      const first = await render([route(0, true)], true)
      expect(first).toContain('coordinator="Beta"')
      expect(first).toContain('- Beta（')
      states[1]!.remoteBotName = '飞书新名'
      expect(await render([route(2)], false)).toContain('选中主控「飞书新名」')
      const handoff = (to: string) => peerCollab.stageOrDispatchHandoff({
        sessionId: 'sess_team', to, summary: '复核行数', enforceCliScope: true,
      })
      await expect(handoff('Beta')).resolves.toMatchObject({
        staged: true, dispatched: false, target: { name: 'Beta', localBotId: 'bot-b' },
      })
      await expect(handoff('飞书新名')).rejects.toMatchObject({ code: 'peer_not_whitelisted', status: 403 })
    } finally {
      store.close()
    }
  })

  it('supports same-host --context-file references in peer handoff while blocking cross-host/immediate leakage', async () => {
    const store = createTempStore()
    const tempDir = mkdtempSync(join(tmpdir(), 'workmate-peer-ctx-'))
    tempDirs.push(tempDir)
    const snapshotFile = join(tempDir, 'capacity-plan.md')
    writeFileSync(snapshotFile, '# 扩容分析\n方案 B：20+20 卡', 'utf8')

    try {
      const botA = store.upsertBot(makeBot('bot-a', 'Alpha', 'cli_a'))
      const botB = store.upsertBot(makeBot('bot-b', 'Beta', 'cli_b'))
      store.upsertGroup({
        botId: botA.id,
        chatId: 'oc_team',
        chatName: '研发协作群',
        enabled: true,
        collab: {
          enabled: true,
          maxHops: 4,
          peers: [
            { openId: 'ou_beta', larkAppId: 'cli_b', localBotId: botB.id, name: 'Beta' },
            { openId: 'ou_remote', larkAppId: 'cli_r', localBotId: '', name: 'Remote' },
          ],
        },
      })
      store.upsertGroup({
        botId: botB.id,
        chatId: 'oc_team',
        chatName: '研发协作群',
        enabled: true,
        collab: {
          enabled: true,
          maxHops: 4,
          peers: [{ openId: 'ou_alpha', larkAppId: 'cli_a', localBotId: botA.id, name: 'Alpha' }],
        },
      })

      let stagedPending: unknown
      const inboundMessages: InboundLarkMessage[] = []
      const inbound = {
        stagePendingHandoff: vi.fn((_sid: string, pending: unknown) => {
          stagedPending = pending
          return { matched: true }
        }),
        isSessionInFinalCollabRound: vi.fn(() => false),
        handleInbound: vi.fn(async (_botId: string, _t: unknown, msg: InboundLarkMessage) => {
          inboundMessages.push(msg)
        }),
      }
      const transportA = { state: { botOpenId: 'ou_alpha' }, sendProactiveMessage: vi.fn() }
      const transportB = { state: { botOpenId: 'ou_beta' } }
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
        getTransport: vi.fn((id: string) => (id === 'bot-a' ? transportA : transportB)),
        transportFor: vi.fn(() => transportA),
      }
      const facade = {
        resolveCliSessionIdentity: () => ({ provided: true, canonicalSessionId: 'sess_a' }),
        resolveAgentContext: () => ({
          bound: true,
          botId: 'bot-a',
          chatId: 'oc_team',
          threadId: 'om_root_1',
        }),
      }

      const svc = new PeerCollabService({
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
        sessions: {} as never,
        shutdownSignal: new AbortController().signal,
        getFacade: () => facade as never,
        getInbound: () => inbound as never,
        getCollabService: () => svc,
      })
      svc.attachLocalBus(bus)

      // 1. CLI handoff parses --context-file with optional label::path and verifies file existence
      let capturedHandoffBody: Record<string, unknown> | undefined
      await handlePeerCommand({
        endpoint: { baseUrl: 'http://127.0.0.1:1', token: 'tok' },
        positionals: ['peer', 'handoff'],
        flags: {
          to: 'Beta',
          summary: '请按方案执行',
          'context-file': [`扩容分析::${snapshotFile}`],
        },
        sessionId: 'sess_a',
        apiRequest: vi.fn(async (_ep, _method, _path, body) => {
          capturedHandoffBody = body as Record<string, unknown>
          return { ok: true, staged: true }
        }),
        printJson: vi.fn(),
        readPipedStdin: async () => '',
      })
      expect(capturedHandoffBody?.artifacts).toEqual([
        { kind: 'context_file', label: '扩容分析', value: snapshotFile },
      ])

      // Missing context file fails early at CLI layer
      await expect(
        handlePeerCommand({
          endpoint: { baseUrl: 'http://127.0.0.1:1', token: 'tok' },
          positionals: ['peer', 'handoff'],
          flags: {
            to: 'Beta',
            summary: '请执行',
            'context-file': join(tempDir, 'missing.md'),
          },
          sessionId: 'sess_a',
          apiRequest: vi.fn(),
          printJson: vi.fn(),
          readPipedStdin: async () => '',
        }),
      ).rejects.toThrow('本地上下文路径不存在')

      // CLI `peer ask --context-file` still reads file content inline into `context` without adding artifacts
      let capturedAskBody: Record<string, unknown> | undefined
      await handlePeerCommand({
        endpoint: { baseUrl: 'http://127.0.0.1:1', token: 'tok' },
        positionals: ['peer', 'ask'],
        flags: {
          to: 'Beta',
          question: '请复核结果',
          'context-file': [snapshotFile],
        },
        sessionId: 'sess_a',
        apiRequest: vi.fn(async (_ep, _method, _path, body) => {
          capturedAskBody = body as Record<string, unknown>
          return { ok: true, answer: '通过' }
        }),
        printJson: vi.fn(),
        readPipedStdin: async () => '',
      })
      expect(capturedAskBody?.context).toContain('方案 B：20+20 卡')
      expect(capturedAskBody?.artifacts).toBeUndefined()

      // 2. Service accepts context_file for same-host staged handoff & formats label cleanly via LocalPeerBus
      const stagedRes = await svc.stageOrDispatchHandoff({
        sessionId: 'sess_a',
        to: 'Beta',
        summary: '请按方案执行',
        artifacts: [{ kind: 'context_file', value: snapshotFile }],
        enforceCliScope: true,
      })
      expect(stagedRes.staged).toBe(true)

      await bus.dispatchLocalHandoff({
        bot: botA,
        transport: transportA as never,
        msg: makeInboundMsg({ senderType: 'user', senderOpenId: 'ou_human' }),
        decision: { replyMode: 'new-topic' } as never,
        pending: stagedPending as never,
        traceId: 'tr_ctx',
        sessionId: 'sess_a',
        deliveredRouteKey: 'cli_a:oc_team:om_root_1',
        replyText: '已交棒',
        hopIndex: 1,
      })
      expect(inboundMessages).toHaveLength(1)
      expect(inboundMessages[0]!.text).toContain(`• 本地上下文：${snapshotFile}`)

      // 3. Cross-host peer rejects context_file explicitly (never leak local paths to Feishu)
      await expect(
        svc.stageOrDispatchHandoff({
          sessionId: 'sess_a',
          to: 'Remote',
          summary: '请跨机复核',
          artifacts: [{ kind: 'context_file', value: snapshotFile }],
          enforceCliScope: true,
        }),
      ).rejects.toMatchObject({ code: 'context_file_local_only', status: 400 })

      // 4. --immediate also rejects context_file because immediate bypasses LocalPeerBus and posts to Feishu
      await expect(
        svc.stageOrDispatchHandoff({
          sessionId: 'sess_a',
          to: 'Beta',
          summary: '立即交棒',
          artifacts: [{ kind: 'context_file', value: snapshotFile }],
          immediate: true,
          enforceCliScope: true,
        }),
      ).rejects.toMatchObject({ code: 'context_file_local_only', status: 400 })
    } finally {
      store.close()
    }
  })

  it('configures CLI peer ask HTTP timeout buffer (+30s, default 120s up to 600s) and documents handoff guidance', async () => {
    expect(DEFAULT_PEER_ASK_TIMEOUT_SEC).toBe(120)
    expect(MAX_PEER_ASK_TIMEOUT_SEC).toBe(600)
    expect(PEER_ASK_HTTP_TIMEOUT_BUFFER_MS).toBe(30_000)

    // 1. CLI help and usage error include 120s default and multi-step handoff guidance
    await expect(
      handlePeerCommand({
        endpoint: { apiBaseUrl: 'http://127.0.0.1:1', token: 'tok' },
        positionals: ['peer', 'help'],
        flags: {},
        sessionId: 'sess_a',
        apiRequest: vi.fn(),
        printJson: vi.fn(),
        readPipedStdin: async () => '',
      }),
    ).rejects.toThrow(/120s[\s\S]*多步复核[\s\S]*workmate peer handoff/)

    await expect(
      handlePeerCommand({
        endpoint: { apiBaseUrl: 'http://127.0.0.1:1', token: 'tok' },
        positionals: ['peer', 'ask'],
        flags: {},
        sessionId: 'sess_a',
        apiRequest: vi.fn(),
        printJson: vi.fn(),
        readPipedStdin: async () => '',
      }),
    ).rejects.toThrow(/默认120，上限600[\s\S]*workmate peer handoff/)

    // 2. Default ask passes 150s HTTP client timeout (120s + 30s buffer)
    const capturedOptions: Array<{ body: Record<string, unknown>; options: Record<string, unknown> }> = []
    const mockApiRequest = vi.fn(async (_ep, _method, _path, body, _headers, options) => {
      capturedOptions.push({
        body: body as Record<string, unknown>,
        options: (options ?? {}) as Record<string, unknown>,
      })
      return { ok: true, answer: 'ok' }
    })

    await handlePeerCommand({
      endpoint: { apiBaseUrl: 'http://127.0.0.1:1', token: 'tok' },
      positionals: ['peer', 'ask'],
      flags: { to: 'Beta', question: '快速口径确认' },
      sessionId: 'sess_a',
      apiRequest: mockApiRequest,
      printJson: vi.fn(),
      readPipedStdin: async () => '',
    })

    // 3. Explicit --timeout 600 and over-cap --timeout 900 both get 630s HTTP timeout
    await handlePeerCommand({
      endpoint: { apiBaseUrl: 'http://127.0.0.1:1', token: 'tok' },
      positionals: ['peer', 'ask'],
      flags: { to: 'Beta', question: '满额 600s 测试', timeout: '600' },
      sessionId: 'sess_a',
      apiRequest: mockApiRequest,
      printJson: vi.fn(),
      readPipedStdin: async () => '',
    })

    await handlePeerCommand({
      endpoint: { apiBaseUrl: 'http://127.0.0.1:1', token: 'tok' },
      positionals: ['peer', 'ask'],
      flags: { to: 'Beta', question: '超上限测试', timeout: '900' },
      sessionId: 'sess_a',
      apiRequest: mockApiRequest,
      printJson: vi.fn(),
      readPipedStdin: async () => '',
    })

    expect(capturedOptions[0]?.body.timeoutMs).toBeUndefined()
    expect(capturedOptions[0]?.options).toEqual({ retryOnReload: false, timeoutMs: 150_000 })
    expect(capturedOptions[1]?.body.timeoutMs).toBe(600_000)
    expect(capturedOptions[1]?.options).toEqual({ retryOnReload: false, timeoutMs: 630_000 })
    expect(capturedOptions[2]?.body.timeoutMs).toBe(900_000)
    expect(capturedOptions[2]?.options).toEqual({ retryOnReload: false, timeoutMs: 630_000 })

    // 4. Real apiRequest with explicit timeoutMs uses node:http transport and enforces client timeout
    const timers: Array<ReturnType<typeof setTimeout>> = []
    const srv = createServer((req, res) => {
      if (req.url === '/ok') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, answer: 'fast' }))
        return
      }
      // Deliberately hold response open to verify client timeout enforcement
      timers.push(
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ ok: true }))
          }
        }, 5_000),
      )
    })
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
    try {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      const endpoint = { apiBaseUrl: `http://127.0.0.1:${port}`, token: 'test-token' }

      const okRes = await apiRequest(
        endpoint,
        'POST',
        '/ok',
        { hello: 'world' },
        undefined,
        { retryOnReload: false, timeoutMs: 5_000 },
      )
      expect(okRes).toEqual({ ok: true, answer: 'fast' })

      await expect(
        apiRequest(
          endpoint,
          'POST',
          '/slow',
          { hello: 'slow' },
          undefined,
          { retryOnReload: false, timeoutMs: 80 },
        ),
      ).rejects.toThrow('本机桥接请求超时')
    } finally {
      for (const t of timers) clearTimeout(t)
      srv.close()
    }
  })

  it('enforces stopSinglePeer validation, askId stop, self turn-only stop, and handoff fallback/error propagation', async () => {
    const store = createTempStore()
    try {
      const botA = store.upsertBot(makeBot('bot-a', 'Alpha', 'cli_a'))
      const botB = store.upsertBot(makeBot('bot-b', 'Beta', 'cli_b'))
      store.upsertGroup({
        botId: botA.id,
        chatId: 'oc_disabled',
        chatName: '未开启群',
        enabled: true,
      })
      store.upsertGroup({
        botId: botA.id,
        chatId: 'oc_team',
        chatName: '协作群',
        enabled: true,
        collab: {
          enabled: true,
          coordinatorOpenId: 'ou_alpha',
          maxHops: 4,
          multiMentionWaitSec: 8,
          peers: [
            {
              openId: 'ou_beta',
              larkAppId: 'cli_b',
              localBotId: 'bot-b',
              name: 'Beta',
              roleSummary: '评审',
              allowHandoff: true,
              allowAsk: true,
            },
            {
              openId: 'ou_no_handoff',
              larkAppId: 'cli_no_handoff',
              name: 'ReadOnlyPeer',
              roleSummary: '只读',
              allowHandoff: false,
              allowAsk: true,
            },
          ],
        },
      })

      const cancelThreadForBot = vi.fn(async () => 1)
      const sendProactiveMessage = vi.fn(async () => ({
        messageId: 'om_fallback_sent',
        threadId: 'omt_promoted_1',
      }))
      const transportA = {
        state: { botOpenId: 'ou_alpha' },
        uploadFileBuffer: vi.fn(async () => ({ fileKey: 'file_k1' })),
        sendProactiveMessage,
      } as unknown as LarkBotTransport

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
        getTransport: vi.fn((id: string) => (id === 'bot-a' ? transportA : undefined)),
        transportFor: vi.fn(() => transportA),
      }
      const facade = {
        resolveCliSessionIdentity: vi.fn(() => ({ provided: false })),
        resolveAgentContext: vi.fn(() => ({ bound: false })),
      }
      const inbound = {
        cancelThreadForBot,
        stagePendingHandoff: vi.fn(() => ({ matched: false, finalRoundBlocked: false })),
        isSessionInFinalCollabRound: vi.fn(() => false),
      }

      const svc = new PeerCollabService({
        ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never,
        store,
        connections: connections as never,
        getFacade: () => facade as never,
        getInbound: () => inbound as never,
      })

      // 1. stopSinglePeer guard errors
      await expect(
        svc.stopSinglePeer({ botId: 'bot-a', chatId: 'oc_disabled', to: 'Beta' }),
      ).rejects.toMatchObject({ code: 'collab_disabled', status: 403 })
      await expect(
        svc.stopSinglePeer({ botId: 'bot-a', chatId: 'oc_team' }),
      ).rejects.toMatchObject({ code: 'missing_target', status: 400 })
      await expect(
        svc.stopSinglePeer({ botId: 'bot-a', chatId: 'oc_team', to: 'ask_123' }),
      ).rejects.toMatchObject({ code: 'peer_stop_unavailable', status: 503 })
      await expect(
        svc.stopSinglePeer({ botId: 'bot-a', chatId: 'oc_team', to: 'UnknownPeer' }),
      ).rejects.toMatchObject({ code: 'peer_not_whitelisted', status: 403 })

      // 2. stopSinglePeer askId & self turn-only stop
      const cancelTargetPeerAsks = vi.fn(() => ({
        cancelledCount: 1,
        cancelledAskIds: ['ask_42'],
        matchedTargets: [{ botId: botB.id, botName: 'Beta', openId: 'ou_beta' }],
      }))
      svc.attachLocalBus({
        dispatchLocalHandoff: vi.fn(async () => {
          throw new Error('local bus transient error')
        }),
        arbitrateSameHostMultiMention: vi.fn(() => ({ action: 'proceed' as const })),
        cancelSessionAsks: vi.fn(() => 0),
        cancelThreadAsks: vi.fn(() => 0),
        listActiveAsks: vi.fn(() => []),
        cancelTargetPeerAsks,
      })

      const askStopRes = await svc.stopSinglePeer({
        botId: 'bot-a',
        chatId: 'oc_team',
        to: 'ask_42',
      })
      expect(askStopRes).toMatchObject({
        stopped: true,
        scope: 'ask',
        cancelledAsks: 1,
        cancelledAskIds: ['ask_42'],
        cancelledTurns: 0,
      })

      const selfStopRes = await svc.stopSinglePeer({
        botId: 'bot-a',
        chatId: 'oc_team',
        to: '@Alpha',
        scope: 'turn',
        threadId: 'omt_self_1',
      })
      expect(selfStopRes).toMatchObject({
        stopped: true,
        scope: 'turn',
        cancelledAsks: 0,
        cancelledTurns: 1,
        target: { botId: 'bot-a', name: 'Alpha' },
      })
      expect(cancelTargetPeerAsks).toHaveBeenCalledTimes(1)
      expect(cancelThreadForBot).toHaveBeenCalledWith(
        expect.objectContaining({ botId: 'bot-a', chatId: 'oc_team', threadId: 'omt_self_1' }),
      )

      // 3. stageOrDispatchHandoff validation boundaries
      await expect(
        svc.stageOrDispatchHandoff({ botId: 'bot-a', chatId: 'oc_team', to: 'Beta', summary: '   ' }),
      ).rejects.toMatchObject({ code: 'missing_summary', status: 400 })
      await expect(
        svc.stageOrDispatchHandoff({
          botId: 'bot-a',
          chatId: 'oc_team',
          to: 'Beta',
          summary: 'x'.repeat(2_001),
        }),
      ).rejects.toMatchObject({ code: 'summary_too_long', status: 400 })
      await expect(
        svc.stageOrDispatchHandoff({
          botId: 'bot-a',
          chatId: 'oc_team',
          to: 'ReadOnlyPeer',
          summary: '请查看',
        }),
      ).rejects.toMatchObject({ code: 'peer_handoff_disabled', status: 403 })
      await expect(
        svc.stageOrDispatchHandoff({
          botId: 'bot-a',
          chatId: 'oc_team',
          to: 'Beta',
          summary: '太多附件',
          files: Array.from({ length: 6 }, (_, i) => ({
            fileName: `f${i}.txt`,
            dataBase64: Buffer.from('ok').toString('base64'),
          })),
        }),
      ).rejects.toMatchObject({ code: 'too_many_files', status: 400 })

      // 4. Local handoff failure falls back to Feishu, records event, and propagates Feishu error on failure
      const promoteSpy = vi.spyOn(store, 'promoteCollabTaskAnchor')
      await svc.dispatchStagedHandoff({
        bot: botA,
        transport: transportA,
        msg: makeInboundMsg({ rootId: 'om_root_fallback', threadId: undefined }),
        decision: { replyMode: 'new-topic' },
        pending: {
          targetOpenId: 'ou_beta',
          targetName: 'Beta',
          targetLocalBotId: 'bot-b',
          mode: 'local',
          summary: '本地失败降级飞书',
          artifacts: [],
          files: [],
          stagedAtMs: Date.now(),
        },
        traceId: 'trace-fb-1',
        sessionId: 'sess-fb-1',
        deliveredRouteKey: 'rk-1',
        replyText: '主回复',
        hopIndex: 1,
      })
      expect(sendProactiveMessage).toHaveBeenCalledTimes(1)
      expect(promoteSpy).toHaveBeenCalledWith('oc_team', 'om_root_fallback', 'omt_promoted_1')

      sendProactiveMessage.mockRejectedValueOnce(new Error('feishu down'))
      await expect(
        svc.dispatchStagedHandoff({
          bot: botA,
          transport: transportA,
          msg: makeInboundMsg({ rootId: 'om_root_err', threadId: 'omt_err_1' }),
          decision: { replyMode: 'reply' },
          pending: {
            targetOpenId: 'ou_beta',
            targetName: 'Beta',
            targetLocalBotId: 'bot-b',
            mode: 'feishu',
            summary: '飞书发送失败',
            artifacts: [],
            files: [],
            stagedAtMs: Date.now(),
          },
          traceId: 'trace-err-1',
          sessionId: 'sess-err-1',
          deliveredRouteKey: 'rk-2',
          replyText: '主回复',
          hopIndex: 2,
        }),
      ).rejects.toThrow('feishu down')

      const events = store.listPeerCollabEvents({ chatId: 'oc_team', limit: 10 })
      expect(events.some((e) => e.status === 'error' && e.summary.includes('feishu down'))).toBe(true)
      expect(events.some((e) => e.kind === 'cancel' && e.status === 'cancelled')).toBe(true)
    } finally {
      store.close()
    }
  })
})
