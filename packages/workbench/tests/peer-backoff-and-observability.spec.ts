import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  LarkBotConfigSchema,
  type InboundLarkMessage,
  type LarkBotTransport,
  type LarkGroupConfig,
} from '@workmate/channel-lark'
import { CrossHostBackoffCoordinator } from '../src/peer/backoff-coordinator.js'
import { opsRoutes } from '../src/routes/ops.js'
import { LarkBridgeStore } from '../src/store.js'

const tempDirs: string[] = []

function createTempStore(): LarkBridgeStore {
  const dir = mkdtempSync(join(tmpdir(), 'workmate-peer-obs-'))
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
  })
}

function makeCollabGroup(botId: string, chatId: string): LarkGroupConfig {
  return {
    botId,
    chatId,
    chatName: '协作群',
    enabled: true,
    runtimeMode: 'inherit',
    sessionMode: 'thread',
    replyMode: 'reply',
    useCard: 'inherit',
    cotEnabled: 'inherit',
    cotToolResultEnabled: 'inherit',
    sendIntermediateMessages: 'inherit',
    receivedReactionEmoji: 'inherit',
    workingDir: '',
    workspaceName: '',
    mentionTriggerMode: 'inherit',
    guestReadOnly: 'inherit',
    listeners: [],
    collab: {
      enabled: true,
      coordinatorOpenId: '',
      maxHops: 4,
      multiMentionWaitSec: 6,
      peers: [
        {
          openId: 'ou_remote_lead',
          larkAppId: 'cli_remote_lead',
          localBotId: '',
          name: 'RemoteLead',
          roleSummary: '跨机架构师',
          allowHandoff: true,
          allowAsk: true,
        },
      ],
    },
  }
}

function makeMultiMentionMsg(messageId: string): InboundLarkMessage {
  return {
    botId: 'bot-local',
    botOpenId: 'ou_local_peer',
    messageId,
    chatId: 'oc_team',
    chatType: 'group',
    msgType: 'text',
    rawContent: JSON.stringify({ text: '@_user_1 @_user_2 讨论一下方案' }),
    text: '@_user_1 @_user_2 讨论一下方案',
    mentions: [
      { key: '@_user_1', name: 'RemoteLead', openId: 'ou_remote_lead' },
      { key: '@_user_2', name: 'LocalPeer', openId: 'ou_local_peer' },
    ],
    mentionedBot: true,
    imageKeys: [],
    fileKeys: [],
    senderType: 'user',
    senderOpenId: 'ou_human_1',
    createdAtMs: Date.now(),
  }
}

describe('CrossHostBackoffCoordinator', () => {
  it('elects lead immediately when self is coordinator and ignores human reactions', async () => {
    const coord = new CrossHostBackoffCoordinator(30)
    const bot = makeBot('bot-local', 'LocalPeer', 'cli_local')
    const group = makeCollabGroup(bot.id, 'oc_team')
    const transport = {
      state: { botOpenId: 'ou_local_peer' },
      listMessageReactions: vi.fn(async () => []),
    } as unknown as LarkBotTransport

    // Self mentioned first -> lead immediately.
    const selfFirstMsg: InboundLarkMessage = {
      ...makeMultiMentionMsg('om_lead_1'),
      mentions: [
        { key: '@_user_1', name: 'LocalPeer', openId: 'ou_local_peer' },
        { key: '@_user_2', name: 'RemoteLead', openId: 'ou_remote_lead' },
      ],
    }
    const leadRes = await coord.arbitrateCrossHostMultiMention({
      bot,
      transport,
      msg: selfFirstMsg,
      group,
      waitMsOverride: 80,
    })
    expect(leadRes.action).toBe('lead')
    if (leadRes.action === 'lead') {
      expect(leadRes.coMentionedPeers.map((p) => p.openId)).toEqual(['ou_remote_lead'])
    }

    // Human (user) reaction must NOT trigger backoff yield -> times out and fails over.
    const msg2 = makeMultiMentionMsg('om_human_react')
    coord.observeReaction({
      botId: bot.id,
      messageId: msg2.messageId,
      emojiType: 'THUMBSUP',
      operatorType: 'user',
      operatorOpenId: 'ou_remote_lead',
    })
    const failoverRes = await coord.arbitrateCrossHostMultiMention({
      bot,
      transport,
      msg: msg2,
      group,
      waitMsOverride: 70,
    })
    expect(failoverRes).toEqual({ action: 'proceed' })
    coord.dispose()
  })

  it('yields immediately when remote coordinator claims via WS app reaction or bot reply', async () => {
    const coord = new CrossHostBackoffCoordinator(50)
    const bot = makeBot('bot-local', 'LocalPeer', 'cli_local')
    const group = makeCollabGroup(bot.id, 'oc_team')
    const transport = {
      state: { botOpenId: 'ou_local_peer' },
      listMessageReactions: vi.fn(async () => []),
    } as unknown as LarkBotTransport

    // 1. Mid-window WS reaction wakeup (matched by app_id)
    const msg1 = makeMultiMentionMsg('om_ws_react')
    const pending1 = coord.arbitrateCrossHostMultiMention({
      bot,
      transport,
      msg: msg1,
      group,
      waitMsOverride: 500,
    })
    setTimeout(() => {
      coord.observeReaction({
        botId: bot.id,
        messageId: msg1.messageId,
        emojiType: 'OnIt',
        operatorType: 'app',
        operatorAppId: 'cli_remote_lead',
      })
    }, 15)
    const res1 = await pending1
    expect(res1.action).toBe('yield')
    if (res1.action === 'yield') {
      expect(res1.mode).toBe('feishu')
      expect(res1.coordinatorOpenId).toBe('ou_remote_lead')
    }

    // 2. Mid-window bot reply wakeup (matched by parentId/rootId)
    const msg2 = makeMultiMentionMsg('om_bot_reply')
    const pending2 = coord.arbitrateCrossHostMultiMention({
      bot,
      transport,
      msg: msg2,
      group,
      waitMsOverride: 500,
    })
    setTimeout(() => {
      coord.observeBotMessage({
        ...msg2,
        messageId: 'om_remote_ans',
        parentId: msg2.messageId,
        rootId: msg2.messageId,
        senderType: 'bot',
        senderOpenId: 'ou_remote_lead',
      })
    }, 15)
    const res2 = await pending2
    expect(res2.action).toBe('yield')
    coord.dispose()
  })

  it('detects remote coordinator claim via mid-window listMessageReactions fallback poll', async () => {
    const coord = new CrossHostBackoffCoordinator(30)
    const bot = makeBot('bot-local', 'LocalPeer', 'cli_local')
    const group = makeCollabGroup(bot.id, 'oc_team')
    const listMessageReactions = vi.fn(async () => [
      {
        reactionId: 'r1',
        emojiType: 'OnIt',
        operatorType: 'app' as const,
        operatorId: 'cli_remote_lead',
      },
    ])
    const transport = {
      state: { botOpenId: 'ou_local_peer' },
      listMessageReactions,
    } as unknown as LarkBotTransport

    const res = await coord.arbitrateCrossHostMultiMention({
      bot,
      transport,
      msg: makeMultiMentionMsg('om_poll_claim'),
      group,
      waitMsOverride: 400,
    })
    expect(listMessageReactions).toHaveBeenCalledWith('om_poll_claim')
    expect(res.action).toBe('yield')
    if (res.action === 'yield') {
      expect(res.mode).toBe('feishu')
    }
    coord.dispose()
  })
})

describe('PeerCollabRepo.summarizeEvents & GET /observability/peer-collab', () => {
  it('aggregates counts, ask latency, and resolves local + remote peer names via SQL push-down', () => {
    const store = createTempStore()
    try {
      store.upsertBot(makeBot('bot-a', 'Alpha', 'cli_a'))
      store.upsertBot(makeBot('bot-b', 'Beta', 'cli_b'))
      store.upsertGroup({
        botId: 'bot-a',
        chatId: 'oc_team',
        chatName: '研发主群',
        enabled: true,
        collab: {
          enabled: true,
          maxHops: 4,
          peers: [
            { openId: 'ou_remote_x', larkAppId: 'cli_rx', name: 'RemoteQA', roleSummary: 'QA' },
          ],
        },
      })
      // Mirrored same-host config for bot-b in the same chat should count as 1 unique group globally.
      store.upsertGroup({
        botId: 'bot-b',
        chatId: 'oc_team',
        chatName: '研发主群',
        enabled: true,
        collab: {
          enabled: true,
          maxHops: 4,
          peers: [
            { openId: 'ou_alpha', larkAppId: 'cli_a', name: 'Alpha', roleSummary: 'Dev' },
          ],
        },
      })

      const now = Date.now()
      store.recordPeerCollabEvent({
        kind: 'handoff',
        mode: 'local',
        chatId: 'oc_team',
        fromBotId: 'bot-a',
        toBotId: 'bot-b',
        hopCount: 1,
        maxHops: 4,
        status: 'ok',
        summary: '同机直通交棒',
        createdAtMs: now - 5_000,
      })
      store.recordPeerCollabEvent({
        kind: 'handoff',
        mode: 'feishu',
        chatId: 'oc_team',
        fromBotId: 'bot-a',
        toOpenId: 'ou_remote_x',
        hopCount: 2,
        maxHops: 4,
        status: 'ok',
        summary: '跨机交棒',
        createdAtMs: now - 4_000,
      })
      store.recordPeerCollabEvent({
        kind: 'ask',
        mode: 'local',
        chatId: 'oc_team',
        fromBotId: 'bot-a',
        toBotId: 'bot-b',
        status: 'ok',
        summary: '查核幂等键',
        durationMs: 1_200,
        createdAtMs: now - 3_000,
      })
      store.recordPeerCollabEvent({
        kind: 'ask',
        mode: 'local',
        chatId: 'oc_team',
        fromBotId: 'bot-a',
        toBotId: 'bot-b',
        status: 'timeout',
        summary: '委派超时',
        durationMs: 2_800,
        createdAtMs: now - 2_000,
      })
      store.recordPeerCollabEvent({
        kind: 'backoff',
        mode: 'feishu',
        chatId: 'oc_team',
        fromBotId: 'bot-a',
        toOpenId: 'ou_remote_x',
        status: 'silenced',
        summary: '跨机主控已认领，退让',
        createdAtMs: now - 1_000,
      })
      // Older event outside sinceMs window
      store.recordPeerCollabEvent({
        kind: 'cancel',
        mode: 'feishu',
        chatId: 'oc_other',
        fromBotId: 'bot-b',
        status: 'cancelled',
        summary: '旧取消事件',
        createdAtMs: now - 10 * 24 * 60 * 60_000,
      })

      const summary = store.summarizePeerCollab({ sinceMs: now - 60_000 })
      expect(summary.enabledGroupCount).toBe(1)
      expect(summary.totals).toEqual({
        total: 5,
        handoff: 2,
        ask: 2,
        backoff: 1,
        cancel: 0,
        blocked: 0,
        local: 3,
        feishu: 2,
        ok: 3,
        silenced: 1,
        timeout: 1,
        error: 0,
        cancelled: 0,
        avgAskDurationMs: 2_000,
      })
      expect(summary.recent).toHaveLength(5)
      expect(summary.recent[0]?.fromBotName).toBe('Alpha')
      expect(summary.recent[0]?.toBotName).toBe('RemoteQA')
      expect(summary.recent[0]?.chatName).toBe('研发主群')

      // Route handler test
      const route = opsRoutes.find((r) => r.method === 'GET' && r.pattern === '/observability/peer-collab')
      expect(route).toBeDefined()
      const getPeerCollabObservability = vi.fn(() => ({
        window: '7d' as const,
        sinceMs: now - 7 * 86_400_000,
        generatedAtMs: now,
        ...summary,
      }))
      const resp = route!.handler({
        manager: { getPeerCollabObservability } as never,
        auth: { principalKind: 'owner' } as never,
        request: { method: 'GET', url: '', headers: {}, body: undefined } as never,
        url: new URL('http://localhost/observability/peer-collab?window=7d&botId=bot-a&limit=20'),
        params: {},
      }) as { status: number; payload: Record<string, unknown> }
      expect(resp.status).toBe(200)
      expect(resp.payload.ok).toBe(true)
      expect(getPeerCollabObservability).toHaveBeenCalledWith({
        window: '7d',
        botId: 'bot-a',
        limit: 20,
      })
    } finally {
      store.close()
    }
  })
})
