import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  LarkBotConfigSchema,
  type InboundLarkMessage,
  type LarkBotConfig,
  type LarkBotTransport,
  type LarkGroupConfig,
} from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { InboundPipeline, type InboundPipelineHost } from '../src/inbound-pipeline.js'
import { OriginHumanResolver } from '../src/peer/origin-human-resolver.js'
import { LarkBridgeStore } from '../src/store.js'

const tempDirs: string[] = []

function createTempStore(): LarkBridgeStore {
  const dir = mkdtempSync(join(tmpdir(), 'wm-pr3b-'))
  tempDirs.push(dir)
  return new LarkBridgeStore(dir)
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function makeBot(id: string, name: string, larkAppId: string): LarkBotConfig {
  return LarkBotConfigSchema.parse({
    id,
    name,
    larkAppId,
    larkAppSecret: 'demo-secret',
    defaultWorkingDir: tmpdir(),
    groupAccessMode: 'all_joined',
    description: `${name} desc`,
  })
}

function makeMsg(overrides: Partial<InboundLarkMessage>): InboundLarkMessage {
  return {
    botId: 'bot-b',
    larkAppId: 'cli_b',
    botOpenId: 'ou_beta',
    messageId: 'om_msg_1',
    chatId: 'oc_team_demo',
    chatType: 'group',
    rootId: 'om_root_1',
    threadId: 'omt_thread_1',
    msgType: 'text',
    senderOpenId: 'ou_alpha',
    senderType: 'bot',
    text: '@_user_1 hello',
    rawContent: '{"text":"@_user_1 hello"}',
    mentions: [{ key: '@_user_1', openId: 'ou_beta', name: 'Beta' }],
    imageKeys: [],
    createTimeMs: Date.now(),
    ...overrides,
  }
}

describe('PR-3B: OriginHumanResolver & ObservabilityRepo.findHumanSenderByUnionId', () => {
  it('passes through same-bot open_id, maps cross-bot human open_id via union_id (ignoring bot rows), and never leaks source open_id when union_id is missing', async () => {
    const store = createTempStore()
    try {
      store.upsertBot(makeBot('bot-a', 'Alpha', 'cli_a'))
      store.upsertBot(makeBot('bot-b', 'Beta', 'cli_b'))
      store.upsertBot(makeBot('bot-c', 'Gamma', 'cli_c'))

      // Seed sender profiles:
      // - bot-a sees human Alice as ou_alice_a (union on_alice)
      // - bot-b has an older human row + a bot row (must ignore bot row!) + a newer human row ou_alice_b2
      // - bot-a sees Bob as ou_bob_a WITHOUT union_id
      store.upsertSenderProfile({
        botId: 'bot-a',
        openId: 'ou_alice_a',
        unionId: 'on_alice',
        name: 'Alice',
        senderType: 'user',
        updatedAtMs: 1_000,
      })
      store.upsertSenderProfile({
        botId: 'bot-b',
        openId: 'ou_alice_b_old',
        unionId: 'on_alice',
        name: 'AliceOld',
        senderType: 'user',
        updatedAtMs: 1_500,
      })
      store.upsertSenderProfile({
        botId: 'bot-b',
        openId: 'ou_alice_b_new',
        unionId: 'on_alice',
        name: 'AliceInB',
        senderType: 'user',
        updatedAtMs: 2_500,
      })
      store.upsertSenderProfile({
        botId: 'bot-b',
        openId: 'ou_fake_bot',
        unionId: 'on_alice',
        name: 'BotRow',
        senderType: 'bot',
        updatedAtMs: 9_999,
      })
      store.upsertSenderProfile({
        botId: 'bot-a',
        openId: 'ou_bob_a',
        name: 'BobNoUnion',
        senderType: 'user',
        updatedAtMs: 1_200,
      })

      // Direct repository contract
      expect(store.findHumanSenderByUnionId('bot-b', 'on_alice')).toEqual({
        openId: 'ou_alice_b_new',
        name: 'AliceInB',
      })
      expect(store.findHumanSenderByUnionId('bot-c', 'on_alice')).toBeUndefined()
      expect(store.findHumanSenderByUnionId('', 'on_alice')).toBeUndefined()

      const listMessages = vi.fn(async () => [])
      const resolver = new OriginHumanResolver(store, {
        getTransport: (botId) =>
          botId === 'bot-c' ? ({ listMessages } as unknown as Pick<LarkBotTransport, 'listMessages'>) : undefined,
      })

      // 1. Same-bot direct pass-through
      expect(resolver.resolveTargetBotSenderOpenId('bot-a', 'bot-a', 'ou_bob_a')).toBe('ou_bob_a')
      await expect(
        resolver.resolveOriginHumanForTargetBot({
          sourceBotId: 'bot-a',
          targetBotId: 'bot-a',
          chatId: 'oc_team_demo',
          sourceHumanOpenId: 'ou_bob_a',
          sourceHumanName: 'BobNoUnion',
        }),
      ).resolves.toEqual({
        openId: 'ou_bob_a',
        name: 'BobNoUnion',
      })

      // 2. Cross-bot mapping via union_id (resolved through bot-a profile -> bot-b human row)
      expect(resolver.resolveTargetBotSenderOpenId('bot-a', 'bot-b', 'ou_alice_a')).toBe(
        'ou_alice_b_new',
      )
      await expect(
        resolver.resolveOriginHumanForTargetBot({
          sourceBotId: 'bot-a',
          targetBotId: 'bot-b',
          chatId: 'oc_team_demo',
          sourceHumanOpenId: 'ou_alice_a',
        }),
      ).resolves.toEqual({
        openId: 'ou_alice_b_new',
        name: 'AliceInB',
        unionId: 'on_alice',
      })

      // 3. Cross-bot with no union_id -> strictly undefined (NEVER leaks ou_bob_a to bot-b!)
      expect(resolver.resolveTargetBotSenderOpenId('bot-a', 'bot-b', 'ou_bob_a')).toBeUndefined()
      await expect(
        resolver.resolveOriginHumanForTargetBot({
          sourceBotId: 'bot-a',
          targetBotId: 'bot-b',
          chatId: 'oc_team_demo',
          sourceHumanOpenId: 'ou_bob_a',
        }),
      ).resolves.toBeUndefined()

      // 4. Cross-bot where union_id exists on source bot, target bot-c never saw open_id and thread history empty:
      //    resolveTargetBotSenderOpenId -> undefined; resolveOriginHumanForTargetBot -> preserves unionId without leaking source openId.
      expect(resolver.resolveTargetBotSenderOpenId('bot-a', 'bot-c', 'ou_alice_a')).toBeUndefined()
      await expect(
        resolver.resolveOriginHumanForTargetBot({
          sourceBotId: 'bot-a',
          targetBotId: 'bot-c',
          chatId: 'oc_team_demo',
          threadRef: 'omt_1',
          sourceHumanOpenId: 'ou_alice_a',
        }),
      ).resolves.toEqual({
        unionId: 'on_alice',
        name: 'Alice',
      })
      expect(listMessages).toHaveBeenCalledTimes(1)
    } finally {
      store.close()
    }
  })
})

describe('PR-3B: InboundPipeline peer collab event mode/direction & cross-host summary', () => {
  it('records accurate mode, fromBotId/fromOpenId, and toBotId/toOpenId for both same-host local and cross-host feishu blocked & polite-silenced events', async () => {
    const store = createTempStore()
    try {
      const botA = store.upsertBot(makeBot('bot-a', 'Alpha', 'cli_a'))
      const botB = store.upsertBot(makeBot('bot-b', 'Beta', 'cli_b'))
      const groupB: LarkGroupConfig = store.upsertGroup({
        botId: botB.id,
        chatId: 'oc_team_demo',
        chatName: '研发协作群',
        enabled: true,
        collab: {
          enabled: true,
          coordinatorOpenId: 'ou_alpha',
          maxHops: 1,
          multiMentionWaitSec: 8,
          peers: [
            {
              openId: 'ou_alpha',
              name: 'Alpha',
              larkAppId: 'cli_a',
              localBotId: 'bot-a',
              roleSummary: 'Leader',
              allowHandoff: true,
              allowAsk: true,
            },
            {
              openId: 'ou_ext_named',
              name: 'RemoteLead',
              larkAppId: 'cli_ext_named',
              localBotId: '',
              roleSummary: 'External Leader',
              allowHandoff: true,
              allowAsk: false,
            },
            {
              openId: 'ou_ext_anon',
              name: '',
              larkAppId: 'cli_ext_anon',
              localBotId: '',
              roleSummary: 'External Peer',
              allowHandoff: true,
              allowAsk: false,
            },
          ],
        },
      })
      expect(groupB.collab?.enabled).toBe(true)

      const acquireAgent = vi.fn(async () => {
        throw new Error('stop_after_acquire')
      })

      const host: InboundPipelineHost = {
        ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as unknown as InboundPipelineHost['ctx'],
        store,
        runtimes: { list: vi.fn(async () => []) } as unknown as InboundPipelineHost['runtimes'],
        connections: {
          getTransport: vi.fn(() => undefined),
          isActiveTransport: vi.fn(() => true),
          listBotStatuses: vi.fn(() => [
            {
              botId: botA.id,
              larkAppId: botA.larkAppId,
              name: botA.name,
              enabled: true,
              connected: true,
              botOpenId: 'ou_alpha',
              activeBindings: 0,
            },
            {
              botId: botB.id,
              larkAppId: botB.larkAppId,
              name: botB.name,
              enabled: true,
              connected: true,
              botOpenId: 'ou_beta',
              activeBindings: 0,
            },
          ]),
          resolveGroupMemberProfile: vi.fn(async () => undefined),
        } as unknown as InboundPipelineHost['connections'],
        sessions: { acquireAgent } as unknown as InboundPipelineHost['sessions'],
        titleGuard: { ensureCleanSessionTitle: vi.fn() } as unknown as InboundPipelineHost['titleGuard'],
        shutdownSignal: new AbortController().signal,
        isDisposed: () => false,
        sessionWebUrl: (sid) => `http://127.0.0.1/sessions/${sid}`,
      }

      const transportB = {
        state: { botOpenId: 'ou_beta' },
        resolveUserSummary: vi.fn(async () => undefined),
        addReaction: vi.fn(async () => undefined),
        removeReaction: vi.fn(async () => {}),
        sendReply: vi.fn(async () => ({})),
      } as unknown as LarkBotTransport

      const pipeline = new InboundPipeline(host)

      // 1. Same-host synthetic handoff polite closing -> mode='local', fromBotId='bot-a', toBotId='bot-b'
      await pipeline.handleInbound(
        botB.id,
        transportB,
        makeMsg({
          messageId: 'om_local_polite',
          rootId: 'om_root_polite',
          threadId: 'omt_polite',
          senderOpenId: 'ou_alpha',
          localBusSynthetic: true,
          text: '@_user_1 收到，谢谢！',
        }),
      )

      // 2. Cross-host Feishu polite closing -> mode='feishu', fromBotId='', fromOpenId='ou_ext_named', toBotId='bot-b'
      await pipeline.handleInbound(
        botB.id,
        transportB,
        makeMsg({
          messageId: 'om_remote_polite',
          rootId: 'om_root_remote_polite',
          threadId: 'omt_remote_polite',
          senderOpenId: 'ou_ext_named',
          localBusSynthetic: false,
          text: '@_user_1 好的，感谢',
        }),
      )

      // 3. Exhaust maxHops=1 on thread omt_hop_local via hop 1 (A -> B), then hop 2 (localBusSynthetic=true) hits peer_collab_hop_limit
      await pipeline.handleInbound(
        botB.id,
        transportB,
        makeMsg({
          messageId: 'om_hop_1',
          rootId: 'om_root_hop_local',
          threadId: 'omt_hop_local',
          senderOpenId: 'ou_alpha',
          localBusSynthetic: true,
          text: '@_user_1 请分析模块依赖',
        }),
      )
      await pipeline.handleInbound(
        botB.id,
        transportB,
        makeMsg({
          messageId: 'om_hop_2_blocked_local',
          rootId: 'om_root_hop_local',
          threadId: 'omt_hop_local',
          senderOpenId: 'ou_alpha',
          localBusSynthetic: true,
          text: '@_user_1 再接力一次',
        }),
      )

      // 4. Cross-host Feishu hop limit from anonymous external peer ou_ext_anon (no localBotId, no name)
      await pipeline.handleInbound(
        botB.id,
        transportB,
        makeMsg({
          messageId: 'om_hop_remote_1',
          rootId: 'om_root_hop_remote',
          threadId: 'omt_hop_remote',
          senderOpenId: 'ou_ext_anon',
          localBusSynthetic: false,
          text: '@_user_1 跨机首轮任务',
        }),
      )
      await pipeline.handleInbound(
        botB.id,
        transportB,
        makeMsg({
          messageId: 'om_hop_remote_2_blocked',
          rootId: 'om_root_hop_remote',
          threadId: 'omt_hop_remote',
          senderOpenId: 'ou_ext_anon',
          localBusSynthetic: false,
          text: '@_user_1 跨机超限接力',
        }),
      )

      const events = store.listPeerCollabEvents({ botId: botB.id, limit: 20 })
      expect(events).toHaveLength(4)

      const localPolite = events.find((e) => e.status === 'silenced' && e.mode === 'local')
      expect(localPolite).toMatchObject({
        kind: 'handoff',
        mode: 'local',
        fromBotId: 'bot-a',
        fromOpenId: 'ou_alpha',
        toBotId: 'bot-b',
        toOpenId: 'ou_beta',
        status: 'silenced',
      })

      const remotePolite = events.find((e) => e.status === 'silenced' && e.mode === 'feishu')
      expect(remotePolite).toMatchObject({
        kind: 'handoff',
        mode: 'feishu',
        fromBotId: '',
        fromOpenId: 'ou_ext_named',
        toBotId: 'bot-b',
        toOpenId: 'ou_beta',
        status: 'silenced',
      })

      const localBlocked = events.find((e) => e.kind === 'blocked' && e.mode === 'local')
      expect(localBlocked).toMatchObject({
        kind: 'blocked',
        mode: 'local',
        fromBotId: 'bot-a',
        fromOpenId: 'ou_alpha',
        toBotId: 'bot-b',
        toOpenId: 'ou_beta',
        status: 'cancelled',
      })

      const remoteBlocked = events.find((e) => e.kind === 'blocked' && e.mode === 'feishu')
      expect(remoteBlocked).toMatchObject({
        kind: 'blocked',
        mode: 'feishu',
        fromBotId: '',
        fromOpenId: 'ou_ext_anon',
        toBotId: 'bot-b',
        toOpenId: 'ou_beta',
        status: 'cancelled',
      })

      // Verify store.summarizePeerCollab resolves names & chatName cleanly for cross-host empty fromBotId
      const summary = store.summarizePeerCollab({ botId: botB.id, limit: 20 })
      expect(summary.totals.total).toBe(4)
      expect(summary.totals.local).toBe(2)
      expect(summary.totals.feishu).toBe(2)
      expect(summary.recent.find((e) => e.fromOpenId === 'ou_ext_named')).toMatchObject({
        fromBotId: '',
        fromBotName: 'RemoteLead',
        toBotId: 'bot-b',
        toBotName: 'Beta',
        chatName: '研发协作群',
      })
      expect(summary.recent.find((e) => e.fromOpenId === 'ou_ext_anon')).toMatchObject({
        fromBotId: '',
        fromOpenId: 'ou_ext_anon',
        toBotId: 'bot-b',
        toBotName: 'Beta',
        chatName: '研发协作群',
      })
      expect(summary.routes.some((r) => r.fromBotId === '' && r.fromOpenId === 'ou_ext_named' && r.fromBotName === 'RemoteLead' && r.toBotName === 'Beta')).toBe(true)
      expect(summary.routes.some((r) => r.fromBotId === '' && r.fromOpenId === 'ou_ext_anon' && !r.fromBotName && r.toBotName === 'Beta')).toBe(true)
    } finally {
      store.close()
    }
  })
})
