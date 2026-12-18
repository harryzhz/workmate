import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { InboundLarkMessage, LarkBotTransport } from '@workmate/channel-lark'
import { InboundPipeline, type InboundPipelineHost } from '../src/inbound-pipeline.js'
import { canAccessPeerMemoryEntry, resolveTrustedMemoryScopes } from '../src/memory-trust.js'
import { PeerCollabService } from '../src/peer/collab-service.js'
import { LocalPeerBus } from '../src/peer/local-bus.js'
import { LocalPeerOpenIdCache } from '../src/peer/local-peer-openid-cache.js'
import { CollabTeamService } from '../src/peer/team-service.js'
import { LarkBridgeStore } from '../src/store.js'
import { handleGroupCommand } from '../../cli/bin/commands/group-command.mjs'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function seedBot(
  store: LarkBridgeStore,
  id: string,
  name: string,
  workingDir: string,
  overrides: Record<string, unknown> = {},
) {
  return store.upsertBot({
    id,
    name,
    enabled: true,
    larkAppId: `cli_${id}`,
    larkAppSecret: `sec_${id}`,
    defaultWorkingDir: workingDir,
    groupAccessMode: 'all_joined',
    role: { enabled: true, name: `${name}角色`, systemPrompt: `你是 ${name}` },
    ...overrides,
  })
}

describe('Plan B1: default group multi-agent collaboration (auto-local trust, cache, lazy heal, downstream & CLI)', () => {
  it('enforces all 6 auto-local admission rules, single-bot silence, memory-trust, summarizePeerCollab, and CockpitProjector SSOT', () => {
    const dir = makeTempDir('wm-b1-store-')
    const sharedDir = makeTempDir('wm-b1-shared-')
    const store = new LarkBridgeStore(dir)
    try {
      const botA = seedBot(store, 'bot-a', 'Alpha', sharedDir)
      const botB = seedBot(store, 'bot-b', 'Beta', sharedDir)
      const botConfiguredOnly = seedBot(store, 'bot-cfg', 'CfgOnly', sharedDir, {
        groupAccessMode: 'configured_only',
      })
      const botDisabled = seedBot(store, 'bot-off', 'DisabledBot', sharedDir, {
        enabled: false,
      })
      const botCollabOff = seedBot(store, 'bot-no-collab', 'NoCollab', sharedDir)
      const botExcludesA = seedBot(store, 'bot-excl', 'ExcludesA', sharedDir)
      const botManualOnly = seedBot(store, 'bot-manual', 'ManualOnly', sharedDir)

      // 1. Single-bot discovered chat: zero effective collab, zero task admission, zero enabledGroupCount
      store.mergeDiscoveredChats(botA.id, [
        { botId: botA.id, botName: botA.name, larkAppId: botA.larkAppId, chatId: 'oc_solo', name: '单伙伴群' },
      ])
      const soloResolved = store.resolveEffectiveGroupWithInspection(botA.id, 'oc_solo')
      expect(soloResolved?.group).toBeUndefined()
      expect(soloResolved?.inspection.collabEnabled).toBe(false)
      expect(soloResolved?.inspection.collabSource).toBe('disabled')
      expect(soloResolved?.inspection.collabPeerCount).toBe(0)
      expect(store.summarizePeerCollab().enabledGroupCount).toBe(0)
      expect(
        store.isCollabTaskSessionAdmitted({
          chatId: 'oc_solo',
          chatType: 'group',
          groupConfig: soloResolved?.group,
          trigger: 'mention',
        }),
      ).toBe(false)

      // 2. Multi-bot discovered chat with mixed eligibility: ONLY bot-a and bot-b satisfy all 6 rules
      store.mergeDiscoveredChats(botA.id, [
        { botId: botA.id, botName: botA.name, larkAppId: botA.larkAppId, chatId: 'oc_solo', name: '单伙伴群' },
        { botId: botA.id, botName: botA.name, larkAppId: botA.larkAppId, chatId: 'oc_auto', name: '自动互信群' },
      ])
      for (const b of [botB, botConfiguredOnly, botDisabled, botCollabOff, botExcludesA, botManualOnly]) {
        store.mergeDiscoveredChats(b.id, [
          { botId: b.id, botName: b.name, larkAppId: b.larkAppId, chatId: 'oc_auto', name: '自动互信群' },
        ])
      }
      store.upsertGroup({
        botId: botCollabOff.id,
        chatId: 'oc_auto',
        enabled: true,
        collab: { enabled: false },
      })
      store.upsertGroup({
        botId: botExcludesA.id,
        chatId: 'oc_auto',
        enabled: true,
        collab: { enabled: true, autoLocalPeers: true, excludedLocalBotIds: [botA.id] },
      })
      store.upsertGroup({
        botId: botManualOnly.id,
        chatId: 'oc_auto',
        enabled: true,
        collab: { enabled: true, autoLocalPeers: false, peers: [] },
      })

      const resA = store.resolveEffectiveGroupWithInspection(botA.id, 'oc_auto')
      expect(resA?.inspection.collabEnabled).toBe(true)
      expect(resA?.inspection.collabSource).toBe('auto_local')
      expect(resA?.inspection.collabPeerCount).toBe(1)
      expect(resA?.group?.collab.peers.map((p) => p.localBotId)).toEqual(['bot-b'])
      expect(resA?.group?.collab.peers[0]?.openId).toBe('local:bot-b')

      // configured_only bot without explicit group row stays disabled
      const resCfg = store.resolveEffectiveGroupWithInspection(botConfiguredOnly.id, 'oc_auto')
      expect(resCfg?.group).toBeUndefined()
      expect(resCfg?.inspection.collabEnabled).toBe(false)

      // summarizePeerCollab counts ONLY the 1 genuine multi-bot chat (not oc_solo)
      expect(store.summarizePeerCollab().enabledGroupCount).toBe(1)
      expect(store.summarizePeerCollab({ botId: botA.id }).enabledGroupCount).toBe(1)
      expect(store.summarizePeerCollab({ botId: botConfiguredOnly.id }).enabledGroupCount).toBe(0)

      // memory-trust works on discovered-only auto-local chats for chat + workspace, never bot scope
      const scopesA = resolveTrustedMemoryScopes(store, botA.id)
      expect(scopesA).toEqual([
        {
          botId: botB.id,
          chatIds: ['oc_auto'],
          workspaceDirs: [sharedDir],
        },
      ])
      expect(
        canAccessPeerMemoryEntry(store, botA.id, { botId: botB.id, scope: 'chat', scopeId: 'oc_auto' }),
      ).toBe(true)
      expect(
        canAccessPeerMemoryEntry(store, botA.id, { botId: botB.id, scope: 'bot', scopeId: botB.id }),
      ).toBe(false)

      // CockpitProjector exposes SSOT effectiveCollab fields accurately
      const views = store.listGroupViews()
      const autoViewA = views.find((v) => v.botId === botA.id && v.chatId === 'oc_auto')
      const soloViewA = views.find((v) => v.botId === botA.id && v.chatId === 'oc_solo')
      expect(autoViewA).toMatchObject({
        effectiveCollabEnabled: true,
        collabSource: 'auto_local',
        effectiveCollabPeerCount: 1,
      })
      expect(soloViewA).toMatchObject({
        effectiveCollabEnabled: false,
        collabSource: 'disabled',
        effectiveCollabPeerCount: 0,
      })

      // Active team binding on a chat excludes managed team members from an outside non-team bot's auto-local peers
      const botOutsider = seedBot(store, 'bot-out', 'Outsider', sharedDir)
      for (const b of [botA, botB, botOutsider]) {
        store.mergeDiscoveredChats(b.id, [
          { botId: b.id, botName: b.name, larkAppId: b.larkAppId, chatId: 'oc_team_excl', name: '小队隔离群' },
        ])
      }
      store.upsertCollabTeam({
        id: 'team_excl',
        name: '核心小队',
        members: [
          { memberId: 'tm_a', botId: botA.id, roleName: 'Lead' },
          { memberId: 'tm_b', botId: botB.id, roleName: 'Dev' },
        ],
      })
      store.upsertCollabTeamBinding({
        chatId: 'oc_team_excl',
        teamId: 'team_excl',
        enabled: true,
      })
      const outsiderResolved = store.resolveEffectiveGroupWithInspection(botOutsider.id, 'oc_team_excl')
      expect(outsiderResolved?.inspection.unmanagedReason).toBe('not_team_member')
      expect(outsiderResolved?.inspection.collabEnabled).toBe(false)
      expect(outsiderResolved?.inspection.collabSource).toBe('disabled')
      expect(outsiderResolved?.group).toBeUndefined()
    } finally {
      store.close()
    }
  })

  it('bounds LocalPeerOpenIdCache via LRU eviction, rejects local:* placeholders, and cleans up on deleteGroup/deleteBot', () => {
    const cache = new LocalPeerOpenIdCache(2)
    cache.merge('bot-a', 'oc_1', { 'bot-b': 'ou_b_1', 'bot-c': 'local:bot-c', 'bot-a': 'ou_self' })
    expect(cache.get('bot-a', 'oc_1')).toEqual({ 'bot-b': 'ou_b_1' })

    cache.merge('bot-a', 'oc_2', { 'bot-b': 'ou_b_2' })
    // Touch oc_1 so oc_2 becomes least-recently-used
    expect(cache.get('bot-a', 'oc_1')).toEqual({ 'bot-b': 'ou_b_1' })
    cache.merge('bot-b', 'oc_3', { 'bot-a': 'ou_a_3' })
    expect(cache.size).toBe(2)
    expect(cache.get('bot-a', 'oc_2')).toBeUndefined()
    expect(cache.get('bot-a', 'oc_1')).toEqual({ 'bot-b': 'ou_b_1' })
    expect(cache.get('bot-b', 'oc_3')).toEqual({ 'bot-a': 'ou_a_3' })

    cache.deleteGroup('bot-a', 'oc_1')
    expect(cache.get('bot-a', 'oc_1')).toBeUndefined()

    cache.merge('bot-c', 'oc_4', { 'bot-a': 'ou_a_4', 'bot-b': 'ou_b_4' })
    cache.deleteBot('bot-a')
    expect(cache.get('bot-b', 'oc_3')).toBeUndefined()
    expect(cache.get('bot-c', 'oc_4')).toEqual({ 'bot-b': 'ou_b_4' })
  })

  it('supports zero-config auto-local peer list/ask, Feishu fallback open_id resolution & fail-closed, and adoptGroupAsTeam', async () => {
    const dir = makeTempDir('wm-b1-bus-')
    const workDir = makeTempDir('wm-b1-work-')
    const store = new LarkBridgeStore(dir)
    try {
      const botA = seedBot(store, 'bot-a', 'Alpha', workDir)
      const botB = seedBot(store, 'bot-b', 'Beta', workDir)
      store.mergeDiscoveredChats(botA.id, [
        { botId: botA.id, botName: botA.name, larkAppId: botA.larkAppId, chatId: 'oc_auto', name: '零配置协作群' },
      ])
      store.mergeDiscoveredChats(botB.id, [
        { botId: botB.id, botName: botB.name, larkAppId: botB.larkAppId, chatId: 'oc_auto', name: '零配置协作群' },
      ])

      const sentMessages: Array<{ msgType: string; content: string }> = []
      const transportA = {
        state: { botOpenId: 'ou_alpha_self' },
        listMessages: vi.fn(async () => []),
        sendProactiveMessage: vi.fn(async (opts: { msgType: string; content: string }) => {
          sentMessages.push({ msgType: opts.msgType, content: opts.content })
          return { messageId: 'om_handoff_1' }
        }),
      } as unknown as LarkBotTransport
      const transportB = {
        state: { botOpenId: 'ou_beta_self' },
        listMessages: vi.fn(async () => []),
      } as unknown as LarkBotTransport

      let memberLookupSucceeds = false
      const listGroupMembers = vi.fn(async (viewerBotId: string) => {
        if (!memberLookupSucceeds) return []
        if (viewerBotId === botA.id) {
          return [{ openId: 'ou_beta_in_alpha', name: 'Beta', memberType: 'bot' as const, larkAppId: botB.larkAppId }]
        }
        return [{ openId: 'ou_alpha_in_beta', name: 'Alpha', memberType: 'bot' as const, larkAppId: botA.larkAppId }]
      })
      const connections = {
        listBotStatuses: vi.fn(() => [
          { botId: botA.id, larkAppId: botA.larkAppId, name: botA.name, enabled: true, connected: true, botOpenId: 'ou_alpha_self', activeBindings: 1 },
          { botId: botB.id, larkAppId: botB.larkAppId, name: botB.name, enabled: true, connected: true, botOpenId: 'ou_beta_self', activeBindings: 0 },
        ]),
        getTransport: vi.fn((id: string) => (id === botA.id ? transportA : id === botB.id ? transportB : undefined)),
        transportFor: vi.fn((b: { id: string }) => (b.id === botB.id ? transportB : transportA)),
        listGroupMembers,
      }
      const facade = {
        resolveCliSessionIdentity: vi.fn((sid?: string) => ({ provided: Boolean(sid), canonicalSessionId: sid })),
        resolveAgentContext: vi.fn(() => ({
          bound: true,
          botId: botA.id,
          chatId: 'oc_auto',
          rootId: 'om_root_1',
          threadId: 'omt_1',
          replyToMessageId: 'om_root_1',
          replyInThread: true,
        })),
      }
      const inbound = {
        getExecutingTurnContext: vi.fn(() => ({
          botId: botA.id,
          larkAppId: botA.larkAppId,
          chatId: 'oc_auto',
          chatType: 'group',
          senderOpenId: 'ou_user_1',
          senderType: 'user',
          routeKey: 'cli_bot-a:oc_auto:om_root_1',
          messageId: 'om_root_1',
          rootId: 'om_root_1',
          threadId: 'omt_1',
          replyMode: 'new-topic',
          replyToMessageId: 'om_root_1',
          replyInThread: true,
        })),
        registerEphemeralExecutingContext: vi.fn(() => () => {}),
        getSessionCancelSignal: vi.fn(() => undefined),
        isSessionInFinalCollabRound: vi.fn(() => false),
        stagePendingHandoff: vi.fn(() => ({ matched: false, finalRoundBlocked: false })),
      }
      const sessions = {
        acquireAgent: vi.fn(async () => ({ sessionId: 'eph_auto_1', agent: { session: { id: 'eph_auto_1' } } })),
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
        runTurn: async () => 'auto-local-ask-ok',
      })
      collabService.attachLocalBus(bus)

      // 1. peer list works automatically with local mode even while openId is still local:bot-b
      const listed = collabService.listGroupPeers({ sessionId: 'sess_a', enforceCliScope: true })
      expect(listed.enabled).toBe(true)
      expect(listed.peers).toEqual([
        expect.objectContaining({
          localBotId: botB.id,
          openId: 'local:bot-b',
          mode: 'local',
        }),
      ])

      // 2. peer ask succeeds directly on zero-config auto-local group
      const askRes = await bus.executePeerAsk({
        sessionId: 'sess_a',
        to: 'Beta',
        question: '核对配置',
        enforceCliScope: true,
      })
      expect(askRes.answer).toBe('auto-local-ask-ok')

      // 3. Feishu immediate handoff with unresolved local:* fails cleanly instead of sending broken <at user_id="local:...">
      await expect(
        collabService.stageOrDispatchHandoff({
          sessionId: 'sess_a',
          to: 'Beta',
          summary: '请接力核查',
          immediate: true,
          enforceCliScope: true,
        }),
      ).rejects.toMatchObject({ code: 'peer_open_id_unresolved', status: 502 })
      expect(sentMessages).toHaveLength(0)

      // 4. Once listGroupMembers resolves real open_id, Feishu handoff resolves on-demand and sends real ou_*
      memberLookupSucceeds = true
      const dispatched = await collabService.stageOrDispatchHandoff({
        sessionId: 'sess_a',
        to: 'Beta',
        summary: '请接力核查',
        immediate: true,
        enforceCliScope: true,
      })
      expect(dispatched.dispatched).toBe(true)
      expect(sentMessages).toHaveLength(1)
      expect(sentMessages[0]?.content).toContain('<at user_id=\\"ou_beta_in_alpha\\">Beta</at>')
      expect(sentMessages[0]?.content).not.toContain('local:bot-b')

      // 5. adoptGroupAsTeam works directly on an auto-local group without manual rawGroup.collab.peers
      const teamService = new CollabTeamService({
        store,
        connections: connections as never,
      })
      const adopted = await teamService.adoptGroupAsTeam({
        botId: botA.id,
        chatId: 'oc_auto',
        teamName: '自动转存小队',
      })
      expect(adopted.team.members.map((m) => m.botId)).toEqual([botA.id, botB.id])
      expect(adopted.binding.chatId).toBe('oc_auto')
      expect(adopted.binding.resolvedPeerOpenIds[botA.id]?.[botB.id]).toBe('ou_beta_in_alpha')
    } finally {
      store.close()
    }
  })

  it('lazily self-heals local:* open_ids in InboundPipeline ONLY for native bot @ and human multi-@, keeping normal single-@ zero-API and unknown bots fail-closed', async () => {
    const dir = makeTempDir('wm-b1-inbound-')
    const workDir = makeTempDir('wm-b1-inb-work-')
    const store = new LarkBridgeStore(dir)
    try {
      const botA = seedBot(store, 'bot-a', 'Alpha', workDir)
      const botB = seedBot(store, 'bot-b', 'Beta', workDir)
      store.mergeDiscoveredChats(botA.id, [
        { botId: botA.id, botName: botA.name, larkAppId: botA.larkAppId, chatId: 'oc_auto', name: '联调群' },
      ])
      store.mergeDiscoveredChats(botB.id, [
        { botId: botB.id, botName: botB.name, larkAppId: botB.larkAppId, chatId: 'oc_auto', name: '联调群' },
      ])

      const transportA = {
        state: { botOpenId: 'ou_alpha_self' },
        resolveUserSummary: vi.fn(async () => undefined),
        addReaction: vi.fn(async () => undefined),
        removeReaction: vi.fn(async () => {}),
        sendReply: vi.fn(async () => ({ messageId: 'om_reply_1' })),
        listMessages: vi.fn(async () => []),
      } as unknown as LarkBotTransport
      const transportB = {
        state: { botOpenId: 'ou_beta_self' },
        resolveUserSummary: vi.fn(async () => undefined),
        addReaction: vi.fn(async () => undefined),
        removeReaction: vi.fn(async () => {}),
        sendReply: vi.fn(async () => ({ messageId: 'om_reply_2' })),
        listMessages: vi.fn(async () => []),
      } as unknown as LarkBotTransport

      const listGroupMembers = vi.fn(async (viewerBotId: string) => {
        if (viewerBotId === botA.id) {
          return [{ openId: 'ou_beta_in_alpha', name: 'Beta', memberType: 'bot' as const, larkAppId: botB.larkAppId }]
        }
        return [{ openId: 'ou_alpha_in_beta', name: 'Alpha', memberType: 'bot' as const, larkAppId: botA.larkAppId }]
      })
      const connections = {
        getTransport: vi.fn((id: string) => (id === botA.id ? transportA : id === botB.id ? transportB : undefined)),
        isActiveTransport: vi.fn(() => true),
        listBotStatuses: vi.fn(() => [
          { botId: botA.id, larkAppId: botA.larkAppId, name: botA.name, enabled: true, connected: true, botOpenId: 'ou_alpha_self', activeBindings: 0 },
          { botId: botB.id, larkAppId: botB.larkAppId, name: botB.name, enabled: true, connected: true, botOpenId: 'ou_beta_self', activeBindings: 0 },
        ]),
        resolveGroupMemberProfile: vi.fn(async () => undefined),
        listGroupMembers,
      }
      const acquireAgent = vi.fn(async () => {
        throw new Error('stop_before_llm')
      })

      let pipeline!: InboundPipeline
      const collabService = new PeerCollabService({
        ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never,
        store,
        connections: connections as never,
        getFacade: () => ({}) as never,
        getInbound: () => pipeline,
      })
      const bus = new LocalPeerBus({
        ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never,
        store,
        connections: connections as never,
        sessions: { acquireAgent } as never,
        shutdownSignal: new AbortController().signal,
        getFacade: () => ({}) as never,
        getInbound: () => pipeline,
        getCollabService: () => collabService,
      })
      collabService.attachLocalBus(bus)

      const host: InboundPipelineHost = {
        ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never,
        store,
        runtimes: { list: vi.fn(async () => []) } as never,
        connections: connections as never,
        sessions: { acquireAgent } as never,
        titleGuard: { ensureCleanSessionTitle: vi.fn() } as never,
        peerCollab: collabService,
        shutdownSignal: new AbortController().signal,
        isDisposed: () => false,
        sessionWebUrl: (sid) => `http://127.0.0.1/sessions/${sid}`,
      }
      pipeline = new InboundPipeline(host)

      // 1. Normal single-@ human message triggers ZERO listGroupMembers calls
      const singleMention: InboundLarkMessage = {
        botId: botA.id,
        larkAppId: botA.larkAppId,
        botOpenId: 'ou_alpha_self',
        messageId: 'om_single_1',
        chatId: 'oc_auto',
        chatType: 'group',
        msgType: 'text',
        senderOpenId: 'ou_user_1',
        senderType: 'user',
        text: '@_user_1 看下日志',
        rawContent: '{"text":"@_user_1 看下日志"}',
        mentions: [{ key: '@_user_1', openId: 'ou_alpha_self', name: 'Alpha' }],
        imageKeys: [],
        createTimeMs: Date.now(),
      }
      await pipeline.handleInbound(botA.id, transportA, singleMention)
      expect(listGroupMembers).toHaveBeenCalledTimes(0)
      expect(acquireAgent).toHaveBeenCalledTimes(1)

      // 2. Native Feishu bot @ from Beta heals local:bot-b -> ou_beta_in_alpha and passes Step 0
      const nativeBotMention: InboundLarkMessage = {
        botId: botA.id,
        larkAppId: botA.larkAppId,
        botOpenId: 'ou_alpha_self',
        messageId: 'om_bot_1',
        chatId: 'oc_auto',
        chatType: 'group',
        msgType: 'text',
        senderOpenId: 'ou_beta_in_alpha',
        senderType: 'bot',
        text: '@_user_1 请复核接口改动',
        rawContent: '{"text":"@_user_1 请复核接口改动"}',
        mentions: [{ key: '@_user_1', openId: 'ou_alpha_self', name: 'Alpha' }],
        imageKeys: [],
        createTimeMs: Date.now(),
      }
      await pipeline.handleInbound(botA.id, transportA, nativeBotMention)
      expect(listGroupMembers).toHaveBeenCalledTimes(1)
      expect(acquireAgent).toHaveBeenCalledTimes(2)
      expect(acquireAgent.mock.calls[1]?.[2]).toMatchObject({ trigger: 'peer-collab' })

      // 3. Unknown third-party bot remains fail-closed blocked
      const strangerBotMention: InboundLarkMessage = {
        ...nativeBotMention,
        messageId: 'om_stranger_1',
        senderOpenId: 'ou_unknown_third_party_bot',
      }
      await pipeline.handleInbound(botA.id, transportA, strangerBotMention)
      expect(acquireAgent).toHaveBeenCalledTimes(2)

      // 4. Human multi-@ delivered to Beta heals Beta's view of Alpha and deterministically yields to Alpha
      const multiMentionForBeta: InboundLarkMessage = {
        botId: botB.id,
        larkAppId: botB.larkAppId,
        botOpenId: 'ou_beta_self',
        messageId: 'om_multi_1',
        chatId: 'oc_auto',
        chatType: 'group',
        msgType: 'text',
        senderOpenId: 'ou_user_1',
        senderType: 'user',
        text: '@_user_1 @_user_2 一起排查',
        rawContent: '{"text":"@_user_1 @_user_2 一起排查"}',
        mentions: [
          { key: '@_user_1', openId: 'ou_alpha_in_beta', name: 'Alpha' },
          { key: '@_user_2', openId: 'ou_beta_self', name: 'Beta' },
        ],
        imageKeys: [],
        createTimeMs: Date.now(),
      }
      await pipeline.handleInbound(botB.id, transportB, multiMentionForBeta)
      expect(listGroupMembers).toHaveBeenCalledTimes(2)
      // Beta yielded deterministically -> acquireAgent was NOT called a 3rd time!
      expect(acquireAgent).toHaveBeenCalledTimes(2)
    } finally {
      store.close()
    }
  })

  it('supports CLI group update flags (--collab-off, --collab-on, --auto-local-peers, --no-auto-local-peers, --collab-peer)', async () => {
    const putPayloads: Array<Record<string, unknown>> = []
    const apiRequest = vi.fn(async (_ep: string, method: string, path: string, body?: unknown) => {
      if (method === 'GET' && path.startsWith('/groups/bot-a/oc_1/collab/candidates')) {
        return {
          candidates: [
            { openId: 'ou_beta', name: 'Beta', localBotId: 'bot-b', larkAppId: 'cli_b', isLocal: true },
          ],
        }
      }
      if (method === 'GET' && path === '/groups/bot-a/oc_1') {
        return {
          group: {
            config: {
              botId: 'bot-a',
              chatId: 'oc_1',
              enabled: true,
              collab: { enabled: true, autoLocalPeers: true, excludedLocalBotIds: ['bot-b'], peers: [] },
            },
          },
        }
      }
      if (method === 'PUT') {
        putPayloads.push(body as Record<string, unknown>)
        return { ok: true, group: body }
      }
      return { ok: true }
    })

    const run = (flags: Record<string, unknown>) =>
      handleGroupCommand({
        endpoint: 'http://127.0.0.1:3980',
        positionals: ['group', 'update', 'bot-a', 'oc_1'],
        flags,
        apiRequest,
        adminHeaders: () => ({}),
        printJson: () => {},
        readPipedStdin: async () => '',
      })

    // 1. --collab-off explicitly writes enabled: false
    await run({ 'collab-off': true })
    expect((putPayloads[0]?.collab as Record<string, unknown>)?.enabled).toBe(false)

    // 2. --no-auto-local-peers writes autoLocalPeers: false
    await run({ 'no-auto-local-peers': true })
    expect((putPayloads[1]?.collab as Record<string, unknown>)?.autoLocalPeers).toBe(false)

    // 3. --collab-peer preserves legacy manual-only semantics (`autoLocalPeers: false`) and un-excludes added bot
    await run({ 'collab-on': true, 'collab-peer': 'bot-b::代码审查' })
    expect(putPayloads[2]?.collab).toMatchObject({
      enabled: true,
      autoLocalPeers: false,
      excludedLocalBotIds: [],
      peers: [expect.objectContaining({ openId: 'ou_beta', localBotId: 'bot-b', roleSummary: '代码审查' })],
    })

    // 4. --auto-local-peers with --collab-peer explicitly keeps autoLocalPeers: true
    await run({ 'auto-local-peers': true, 'collab-peer': 'bot-b' })
    expect((putPayloads[3]?.collab as Record<string, unknown>)?.autoLocalPeers).toBe(true)
  })
})
