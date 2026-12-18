import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import {
  LarkBotConfigSchema,
  type LarkBotConfig,
  type LarkBotTransport,
  type LarkChatTab,
} from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LarkBridgeManager } from '../src/bridge-manager.js'
import { createLarkHttpHandler, type ConnectionAdmitter } from '../src/http-api.js'
import type { RuntimeCatalog } from '../src/runtime-catalog.js'
import { LarkSessionViewerService } from '../src/session-viewer.js'
import { handleSlashCommand, type SlashCommandHost } from '../src/slash-commands.js'
import { BridgeDatabase } from '../src/storage/database.js'
import { ALL_MIGRATIONS } from '../src/storage/migrations/index.js'
import { TopicBoardRepo } from '../src/storage/topic-board-repo.js'
import { LarkBridgeStore } from '../src/store.js'
import {
  DEFAULT_BOARD_ROLL_AGE_MS,
  TopicBoardService,
} from '../src/topics/topic-board-service.js'
import {
  TopicBoardViewerService,
  WORKMATE_CHAT_BOARD_PATH,
  WORKMATE_PUBLIC_CHAT_BOARD_API_PATH,
} from '../src/topics/topic-board-viewer.js'
import { TopicService } from '../src/topics/topic-service.js'

const execFileAsync = promisify(execFile)
const here = fileURLToPath(new URL('.', import.meta.url))
const cliEntryPath = resolve(here, '../../cli/bin/workmate.mjs')

const tempDirs: string[] = []

function createTempDir(prefix = 'workmate-topic-board-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeBot(overrides: Partial<LarkBotConfig> = {}): LarkBotConfig {
  return LarkBotConfigSchema.parse({
    id: overrides.id ?? 'bot_coord',
    name: overrides.name ?? 'Coordinator Bot',
    larkAppId: overrides.larkAppId ?? 'cli_coord',
    larkAppSecret: overrides.larkAppSecret ?? 'sec_coord',
    defaultWorkingDir: overrides.defaultWorkingDir ?? '/tmp',
    adminUsers: overrides.adminUsers ?? ['ou_admin_1'],
    ...overrides,
  })
}

function makeMockCtx(): Context {
  return {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    get: () => undefined,
    agents: { get: () => undefined },
  } as unknown as Context
}

interface MockBoardTransportOptions {
  readonly failPatch?: boolean
  readonly failTopNotice?: boolean
  readonly failPin?: boolean
  readonly failChatTabs?: boolean
  readonly initialTabs?: LarkChatTab[]
  readonly members?: readonly { readonly openId: string }[]
}

function createMockBoardTransport(options: MockBoardTransportOptions = {}) {
  let msgSeq = 0
  let tabSeq = 0
  let reactionSeq = 0
  const tabs: LarkChatTab[] = [...(options.initialTabs ?? [])]
  const calls = {
    sentCards: [] as Array<{ chatId: string; card: Record<string, unknown>; messageId: string }>,
    patchedCards: [] as Array<{ messageId: string; card: Record<string, unknown> }>,
    topNotices: [] as Array<{ chatId: string; messageId: string }>,
    deletedTopNotices: [] as string[],
    pinned: [] as string[],
    unpinned: [] as string[],
    createdTabs: [] as Array<{ chatId: string; tabName: string; url: string; tabId: string }>,
    updatedTabs: [] as Array<{ chatId: string; tabId: string; tabName: string; url: string }>,
    deletedTabs: [] as Array<{ chatId: string; tabIds: readonly string[] }>,
    addedReactions: [] as Array<{ messageId: string; emoji: string }>,
    removedReactions: [] as Array<{ messageId: string; reactionId: string }>,
  }

  let failPatch = Boolean(options.failPatch)
  let failTopNotice = Boolean(options.failTopNotice)
  let failPin = Boolean(options.failPin)
  let failChatTabs = Boolean(options.failChatTabs)

  const transport = {
    sendProactiveMessage: vi.fn(async (input: { receiveId?: string; content: string }) => {
      msgSeq += 1
      const messageId = `om_board_${msgSeq}`
      calls.sentCards.push({
        chatId: input.receiveId ?? '',
        card: JSON.parse(input.content) as Record<string, unknown>,
        messageId,
      })
      return { messageId }
    }),
    patchMessageCard: vi.fn(
      async (messageId: string, card: Record<string, unknown>, opts?: { throwOnError?: boolean }) => {
        if (failPatch) {
          if (opts?.throwOnError) throw new Error('card_deleted_or_expired')
          return
        }
        calls.patchedCards.push({ messageId, card })
      },
    ),
    putChatTopNotice: vi.fn(async (chatId: string, messageId: string) => {
      if (failTopNotice) throw new Error('code 99991672: lack im:chat.top_notice:write_only')
      calls.topNotices.push({ chatId, messageId })
    }),
    deleteChatTopNotice: vi.fn(async (chatId: string) => {
      calls.deletedTopNotices.push(chatId)
    }),
    pinMessage: vi.fn(async (messageId: string) => {
      if (failPin) throw new Error('code 230027: lack pin scope')
      calls.pinned.push(messageId)
    }),
    unpinMessage: vi.fn(async (messageId: string) => {
      calls.unpinned.push(messageId)
    }),
    listChatTabs: vi.fn(async () => {
      if (failChatTabs) throw new Error('code 99991672: lack im:chat.tabs:write_only')
      return [...tabs]
    }),
    createChatTab: vi.fn(async (chatId: string, input: { tabName: string; url: string }) => {
      if (failChatTabs) throw new Error('code 99991672: lack im:chat.tabs:write_only')
      tabSeq += 1
      const tab: LarkChatTab = {
        tabId: `tab_${tabSeq}`,
        tabName: input.tabName,
        tabType: 'url',
        url: input.url,
      }
      tabs.push(tab)
      calls.createdTabs.push({ chatId, ...input, tabId: tab.tabId })
      return tab
    }),
    updateChatTab: vi.fn(
      async (chatId: string, input: { tabId: string; tabName: string; url: string }) => {
        if (failChatTabs) throw new Error('code 99991672: lack im:chat.tabs:write_only')
        const idx = tabs.findIndex((t) => t.tabId === input.tabId)
        const next: LarkChatTab = {
          tabId: input.tabId,
          tabName: input.tabName,
          tabType: 'url',
          url: input.url,
        }
        if (idx >= 0) tabs[idx] = next
        else tabs.push(next)
        calls.updatedTabs.push({ chatId, ...input })
        return next
      },
    ),
    deleteChatTabs: vi.fn(async (chatId: string, tabIds: readonly string[]) => {
      if (failChatTabs) throw new Error('code 99991672: lack im:chat.tabs:write_only')
      const removeSet = new Set(tabIds)
      for (let i = tabs.length - 1; i >= 0; i -= 1) {
        if (removeSet.has(tabs[i]!.tabId)) tabs.splice(i, 1)
      }
      calls.deletedTabs.push({ chatId, tabIds })
    }),
    addReaction: vi.fn(async (messageId: string, emoji: string) => {
      reactionSeq += 1
      calls.addedReactions.push({ messageId, emoji })
      return `rx_${reactionSeq}`
    }),
    removeReaction: vi.fn(async (messageId: string, reactionId: string) => {
      calls.removedReactions.push({ messageId, reactionId })
    }),
    listChatMembersAndBots: vi.fn(async () => options.members ?? []),
  } as unknown as LarkBotTransport

  return {
    transport,
    calls,
    tabs,
    setFlags(next: {
      failPatch?: boolean
      failTopNotice?: boolean
      failPin?: boolean
      failChatTabs?: boolean
    }) {
      if (next.failPatch !== undefined) failPatch = next.failPatch
      if (next.failTopNotice !== undefined) failTopNotice = next.failTopNotice
      if (next.failPin !== undefined) failPin = next.failPin
      if (next.failChatTabs !== undefined) failChatTabs = next.failChatTabs
    },
  }
}

describe('Migration 031 & TopicBoardRepo', () => {
  it('applies Migration 031 and supports board message + chat tab persistence lifecycle', () => {
    const dir = createTempDir()
    const db = new BridgeDatabase(join(dir, 'test.db'), { migrations: ALL_MIGRATIONS })
    const repo = new TopicBoardRepo(db)

    try {
      expect(db.getStats().schemaVersion).toBeGreaterThanOrEqual(31)
      const created = repo.updateBoardMessage('oc_team_1', {
        botId: 'bot_coord',
        boardMessageId: 'om_board_1',
        boardCreatedAtMs: 1_700_000_000_000,
        pinnedMode: 'top_notice',
        lastSyncedAtMs: 1_700_000_000_500,
        updatedAtMs: 1_700_000_000_500,
      })
      expect(created?.boardMessageId).toBe('om_board_1')
      expect(created?.pinnedMode).toBe('top_notice')

      const withTab = repo.updateBoardTab('oc_team_1', {
        botId: 'bot_coord',
        chatTabId: 'tab_1',
        chatTabUrl: 'https://workmate.example.com/workmate/chat-board?chat=oc_team_1&ticket=t',
        updatedAtMs: 1_700_000_001_000,
      })
      expect(withTab?.boardMessageId).toBe('om_board_1')
      expect(withTab?.chatTabId).toBe('tab_1')
      expect(repo.listBoards('bot_coord')).toHaveLength(1)

      const clearedMsg = repo.clearBoardMessage('oc_team_1')
      expect(clearedMsg?.boardMessageId).toBeUndefined()
      expect(clearedMsg?.pinnedMode).toBe('none')
      expect(clearedMsg?.chatTabId).toBe('tab_1')

      const clearedTab = repo.clearBoardTab('oc_team_1')
      expect(clearedTab?.chatTabId).toBeUndefined()
      expect(repo.deleteBoard('oc_team_1')).toBe(true)
      expect(repo.getBoard('oc_team_1')).toBeUndefined()
    } finally {
      db.close()
    }
  })
})

describe('TopicBoardService lifecycle, rolling, degradation, callbacks & Chat Tabs', () => {
  it('coalesces rapid topic updates with debounce, rolls after 13 days or patch failure, and cascades top_notice -> pin -> none', async () => {
    const dir = createTempDir()
    const store = new LarkBridgeStore(dir)
    const bot = makeBot({ topicBoardEnabled: true })
    store.upsertBot(bot)
    store.upsertGroup({ botId: bot.id, chatId: 'oc_team', chatName: '研发群', enabled: true })

    let fakeNow = 1_700_000_000_000
    const mock = createMockBoardTransport()
    const ctx = makeMockCtx()
    const topicService = new TopicService({
      ctx,
      store,
      getTransport: () => mock.transport,
    })
    const viewer = new TopicBoardViewerService(store)
    const boardService = new TopicBoardService({
      ctx,
      store,
      topics: topicService,
      getTransport: (id) => (id === bot.id ? mock.transport : undefined),
      getAdvertisedWebOrigin: () => 'https://workmate.example.com',
      sessionWebUrl: (sid) => `https://workmate.example.com/session/${sid}`,
      buildPublicBoardUrl: (origin, chatId) => viewer.buildBoardUrl(origin, chatId),
      debounceMs: 30,
      now: () => fakeNow,
    })

    try {
      // 1. Initial creation via syncBoardNow -> top_notice
      store.topicRepo.upsertTopic({
        chatId: 'oc_team',
        topicAnchor: 'om_root_1',
        rootMessageId: 'om_root_1',
        threadId: 'omt_1',
        ownerBotId: bot.id,
        title: '上线二期动态看板',
        status: 'active',
        nowMs: fakeNow,
      })
      const first = await boardService.syncBoardNow('oc_team', bot.id)
      expect(first.ok).toBe(true)
      expect(first.action).toBe('created')
      expect(first.pinnedMode).toBe('top_notice')
      expect(mock.calls.sentCards).toHaveLength(1)
      expect(mock.calls.topNotices).toEqual([{ chatId: 'oc_team', messageId: 'om_board_1' }])

      // 2. Three rapid topic changes coalesce into ONE debounced patch call
      topicService.renameTopic({ chatId: 'oc_team', botId: bot.id, topicAnchor: 'om_root_1', rawTitle: '标题一' })
      topicService.renameTopic({ chatId: 'oc_team', botId: bot.id, topicAnchor: 'om_root_1', rawTitle: '标题二' })
      topicService.renameTopic({ chatId: 'oc_team', botId: bot.id, topicAnchor: 'om_root_1', rawTitle: '标题三' })
      await new Promise((r) => setTimeout(r, 90))
      expect(mock.calls.patchedCards).toHaveLength(1)
      expect(JSON.stringify(mock.calls.patchedCards[0]!.card)).toContain('标题三')

      // 3. After 13 days, rolls a new card & degrades top_notice -> pin
      fakeNow += DEFAULT_BOARD_ROLL_AGE_MS + 1_000
      mock.setFlags({ failTopNotice: true })
      const rolledPin = await boardService.syncBoardNow('oc_team', bot.id)
      expect(rolledPin.ok).toBe(true)
      expect(rolledPin.action).toBe('rolled')
      expect(rolledPin.pinnedMode).toBe('pin')
      expect(rolledPin.warning).toContain('降级为群 Pin')
      expect(mock.calls.pinned).toEqual(['om_board_2'])

      // 4. Patch failure rolls again, unpins previous pinned card, and degrades pin -> none
      mock.setFlags({ failPatch: true, failTopNotice: true, failPin: true })
      const rolledNone = await boardService.syncBoardNow('oc_team', bot.id)
      expect(rolledNone.ok).toBe(true)
      expect(rolledNone.action).toBe('rolled')
      expect(rolledNone.pinnedMode).toBe('none')
      expect(mock.calls.unpinned).toEqual(['om_board_2'])
      expect(store.topicBoardRepo.getBoard('oc_team')?.boardMessageId).toBe('om_board_3')
      expect(store.topicBoardRepo.getBoard('oc_team')?.lastError).toContain('均不可用')
    } finally {
      boardService.dispose()
      topicService.dispose()
      store.close()
    }
  })

  it('enforces single coordinator owner in multi-bot team chats', async () => {
    const dir = createTempDir()
    const store = new LarkBridgeStore(dir)
    const coord = makeBot({ id: 'bot_coord', name: 'Leader', larkAppId: 'cli_c', topicBoardEnabled: true })
    const worker = makeBot({ id: 'bot_worker', name: 'Builder', larkAppId: 'cli_w', topicBoardEnabled: true })
    store.upsertBot(coord)
    store.upsertBot(worker)
    store.collabTeamRepo.upsertTeam({
      id: 'team_1',
      name: 'Dev Team',
      coordinatorMemberId: 'm_coord',
      members: [
        { memberId: 'm_coord', botId: coord.id, roleName: 'Leader', roleSummary: 'Lead' },
        { memberId: 'm_worker', botId: worker.id, roleName: 'Builder', roleSummary: 'Build' },
      ],
    })
    store.collabTeamRepo.upsertBinding({
      chatId: 'oc_collab',
      teamId: 'team_1',
      enabled: true,
      coordinatorMemberId: 'm_coord',
    })

    const coordMock = createMockBoardTransport()
    const workerMock = createMockBoardTransport()
    const ctx = makeMockCtx()
    const topicService = new TopicService({
      ctx,
      store,
      getTransport: (id) => (id === coord.id ? coordMock.transport : workerMock.transport),
    })
    const viewer = new TopicBoardViewerService(store)
    const boardService = new TopicBoardService({
      ctx,
      store,
      topics: topicService,
      getTransport: (id) => (id === coord.id ? coordMock.transport : workerMock.transport),
      getAdvertisedWebOrigin: () => 'https://workmate.example.com',
      sessionWebUrl: (sid) => `https://workmate.example.com/session/${sid}`,
      buildPublicBoardUrl: (origin, chatId) => viewer.buildBoardUrl(origin, chatId),
      debounceMs: 20,
    })

    try {
      const res = await boardService.syncBoardNow('oc_collab', worker.id)
      expect(res.ok).toBe(true)
      expect(coordMock.calls.sentCards).toHaveLength(1)
      expect(workerMock.calls.sentCards).toHaveLength(0)
      expect(store.topicBoardRepo.getBoard('oc_collab')?.botId).toBe(coord.id)
    } finally {
      boardService.dispose()
      topicService.dispose()
      store.close()
    }
  })

  it('enforces Fail-Closed card.action.trigger authorization and supports mark_done / reopen / refresh', async () => {
    const dir = createTempDir()
    const store = new LarkBridgeStore(dir)
    const bot = makeBot({ adminUsers: ['ou_admin_1'], topicBoardEnabled: true })
    store.upsertBot(bot)
    store.topicRepo.upsertTopic({
      chatId: 'oc_team',
      topicAnchor: 'om_root_1',
      rootMessageId: 'om_root_1',
      threadId: 'omt_1',
      ownerBotId: bot.id,
      latestSessionId: 'sess_1',
      title: '排查发布超时',
      status: 'active',
      creatorOpenId: 'ou_creator_1',
      nowMs: Date.now(),
    })

    const mock = createMockBoardTransport({ members: [{ openId: 'ou_member_1' }] })
    const unbindSpy = vi.fn(async () => {})
    const ctx = makeMockCtx()
    const topicService = new TopicService({ ctx, store, getTransport: () => mock.transport })
    const viewer = new TopicBoardViewerService(store)
    const boardService = new TopicBoardService({
      ctx,
      store,
      topics: topicService,
      getTransport: () => mock.transport,
      getAdvertisedWebOrigin: () => 'https://workmate.example.com',
      sessionWebUrl: (sid) => `https://workmate.example.com/session/${sid}`,
      buildPublicBoardUrl: (origin, chatId) => viewer.buildBoardUrl(origin, chatId),
      unbindTopicSession: unbindSpy,
    })

    try {
      // Unrelated action ignored
      expect(
        await boardService.handleCardAction({
          botId: bot.id,
          larkAppId: bot.larkAppId,
          operatorOpenId: 'ou_member_1',
          actionValue: { kind: 'dsh_approval' },
        }),
      ).toBeUndefined()

      // Missing operatorOpenId -> Fail-Closed
      const noOp = await boardService.handleCardAction({
        botId: bot.id,
        larkAppId: bot.larkAppId,
        actionValue: { kind: 'topic_board', op: 'mark_done', chatId: 'oc_team', topicAnchor: 'om_root_1' },
      })
      expect(noOp?.toastType).toBe('error')
      expect(noOp?.card).toBeUndefined()

      // Cross-chat mismatch -> Fail-Closed
      const crossChat = await boardService.handleCardAction({
        botId: bot.id,
        larkAppId: bot.larkAppId,
        operatorOpenId: 'ou_admin_1',
        chatId: 'oc_other_group',
        actionValue: { kind: 'topic_board', op: 'mark_done', chatId: 'oc_team', topicAnchor: 'om_root_1' },
      })
      expect(crossChat?.toastType).toBe('error')
      expect(store.topicRepo.getTopic('oc_team', 'om_root_1')?.status).toBe('active')

      // Stranger outside chat -> Fail-Closed
      const stranger = await boardService.handleCardAction({
        botId: bot.id,
        larkAppId: bot.larkAppId,
        operatorOpenId: 'ou_stranger',
        chatId: 'oc_team',
        actionValue: { kind: 'topic_board', op: 'mark_done', chatId: 'oc_team', topicAnchor: 'om_root_1' },
      })
      expect(stranger?.toastType).toBe('error')
      expect(store.topicRepo.getTopic('oc_team', 'om_root_1')?.status).toBe('active')

      // Authorized chat member marks topic done -> status=done, unbinds session, adds DONE reaction, returns fresh card
      const doneRes = await boardService.handleCardAction({
        botId: bot.id,
        larkAppId: bot.larkAppId,
        operatorOpenId: 'ou_member_1',
        chatId: 'oc_team',
        actionValue: { kind: 'topic_board', op: 'mark_done', chatId: 'oc_team', topicAnchor: 'om_root_1' },
      })
      expect(doneRes?.toastType).toBe('success')
      expect(doneRes?.card).toBeDefined()
      expect(store.topicRepo.getTopic('oc_team', 'om_root_1')?.status).toBe('done')
      expect(unbindSpy).toHaveBeenCalledTimes(1)
      expect(mock.calls.addedReactions.at(-1)?.emoji).toBe('DONE')

      // Topic creator reopens topic -> status=active, closedAtMs cleared, OnIt restored
      const reopenRes = await boardService.handleCardAction({
        botId: bot.id,
        larkAppId: bot.larkAppId,
        operatorOpenId: 'ou_creator_1',
        chatId: 'oc_team',
        actionValue: { kind: 'topic_board', op: 'reopen', chatId: 'oc_team', topicAnchor: 'om_root_1' },
      })
      expect(reopenRes?.toastType).toBe('success')
      const reopened = store.topicRepo.getTopic('oc_team', 'om_root_1')
      expect(reopened?.status).toBe('active')
      expect(reopened?.closedAtMs).toBeUndefined()
      expect(mock.calls.addedReactions.at(-1)?.emoji).toBe('OnIt')

      // Refresh action returns fresh card
      const refreshRes = await boardService.handleCardAction({
        botId: bot.id,
        larkAppId: bot.larkAppId,
        operatorOpenId: 'ou_admin_1',
        chatId: 'oc_team',
        actionValue: { kind: 'topic_board', op: 'refresh', chatId: 'oc_team' },
      })
      expect(refreshRes?.toastType).toBe('info')
      expect(refreshRes?.card).toBeDefined()
    } finally {
      boardService.dispose()
      topicService.dispose()
      store.close()
    }
  })

  it('rejects loopback origin for Chat Tab and performs idempotent create -> unchanged -> update -> delete', async () => {
    const dir = createTempDir()
    const store = new LarkBridgeStore(dir)
    const bot = makeBot()
    store.upsertBot(bot)
    const mock = createMockBoardTransport()
    const ctx = makeMockCtx()
    let origin = 'http://127.0.0.1:3980'
    const topicService = new TopicService({ ctx, store, getTransport: () => mock.transport })
    const viewer = new TopicBoardViewerService(store)
    const boardService = new TopicBoardService({
      ctx,
      store,
      topics: topicService,
      getTransport: () => mock.transport,
      getAdvertisedWebOrigin: () => origin,
      sessionWebUrl: (sid) => `${origin}/session/${sid}`,
      buildPublicBoardUrl: (o, chatId) => viewer.buildBoardUrl(o, chatId),
    })

    try {
      // Loopback rejected
      const loopbackRes = await boardService.syncChatTab('oc_team', bot.id)
      expect(loopbackRes.ok).toBe(false)
      expect(loopbackRes.code).toBe('loopback_origin')
      expect(mock.calls.createdTabs).toHaveLength(0)

      // Non-loopback creates tab
      origin = 'https://workmate.example.com'
      const created = await boardService.syncChatTab('oc_team', bot.id)
      expect(created.ok).toBe(true)
      expect(created.action).toBe('created')
      expect(created.tabId).toBe('tab_1')
      expect(created.url).toContain('/workmate/chat-board?chat=oc_team&ticket=')

      // Repeat sync is idempotent (unchanged)
      const repeat = await boardService.syncChatTab('oc_team', bot.id)
      expect(repeat.ok).toBe(true)
      expect(repeat.action).toBe('unchanged')
      expect(mock.calls.createdTabs).toHaveLength(1)
      expect(mock.calls.updatedTabs).toHaveLength(0)

      // Rotate viewer secret -> URL changes -> updates existing tab in-place
      store.rotateViewerTicketSecret()
      const updated = await boardService.syncChatTab('oc_team', bot.id)
      expect(updated.ok).toBe(true)
      expect(updated.action).toBe('updated')
      expect(updated.tabId).toBe('tab_1')
      expect(mock.calls.updatedTabs).toHaveLength(1)

      // Remove tab cleans up both Feishu and DB
      const removed = await boardService.removeChatTab('oc_team', bot.id)
      expect(removed.ok).toBe(true)
      expect(removed.action).toBe('removed')
      expect(mock.calls.deletedTabs).toEqual([{ chatId: 'oc_team', tabIds: ['tab_1'] }])
      expect(store.topicBoardRepo.getBoard('oc_team')?.chatTabId).toBeUndefined()

      // Slash commands: /board, /tasks unpin, /tasks tab, /tasks untab
      const replies: string[] = []
      const slashHost: SlashCommandHost = {
        ctx,
        store,
        runtimes: {} as RuntimeCatalog,
        topics: topicService,
        topicBoard: boardService,
        unbindRoute: vi.fn(async () => true),
        sessionWebUrl: (sid) => `${origin}/session/${sid}`,
        runTurn: vi.fn(async () => ''),
      }
      await handleSlashCommand(slashHost, {
        bot,
        chatType: 'group',
        chatId: 'oc_team',
        messageId: 'om_cmd_1',
        command: { name: 'board', args: '' },
        routeKey: `${bot.larkAppId}:oc_team:om_cmd_1`,
        workingDir: '/tmp',
        workspaceName: 'demo',
        reply: async (t) => {
          replies.push(t)
        },
      })
      expect(store.getGroup(bot.id, 'oc_team')?.topicBoardEnabled).toBe('on')
      expect(replies.at(-1)).toContain('动态任务看板')

      await handleSlashCommand(slashHost, {
        bot,
        chatType: 'group',
        chatId: 'oc_team',
        messageId: 'om_cmd_2',
        command: { name: 'tasks', args: 'unpin' },
        routeKey: `${bot.larkAppId}:oc_team:om_cmd_2`,
        workingDir: '/tmp',
        workspaceName: 'demo',
        reply: async (t) => {
          replies.push(t)
        },
      })
      expect(store.getGroup(bot.id, 'oc_team')?.topicBoardEnabled).toBe('off')

      await handleSlashCommand(slashHost, {
        bot,
        chatType: 'group',
        chatId: 'oc_team',
        messageId: 'om_cmd_3',
        command: { name: 'tasks', args: 'tab' },
        routeKey: `${bot.larkAppId}:oc_team:om_cmd_3`,
        workingDir: '/tmp',
        workspaceName: 'demo',
        reply: async (t) => {
          replies.push(t)
        },
      })
      expect(store.getGroup(bot.id, 'oc_team')?.topicChatTabEnabled).toBe('on')

      await handleSlashCommand(slashHost, {
        bot,
        chatType: 'group',
        chatId: 'oc_team',
        messageId: 'om_cmd_4',
        command: { name: 'tasks', args: 'untab' },
        routeKey: `${bot.larkAppId}:oc_team:om_cmd_4`,
        workingDir: '/tmp',
        workspaceName: 'demo',
        reply: async (t) => {
          replies.push(t)
        },
      })
      expect(store.getGroup(bot.id, 'oc_team')?.topicChatTabEnabled).toBe('off')
    } finally {
      boardService.dispose()
      topicService.dispose()
      store.close()
    }
  })
})

describe('TopicBoardViewer security & Console topic API routes', () => {
  it('enforces HMAC domain isolation, zero launchToken leakage, loopback guard, and Fail-Closed 403 on bad/cross-chat tickets', async () => {
    const dir = createTempDir()
    const store = new LarkBridgeStore(dir)
    const bot = makeBot({
      id: 'bot_pub',
      topicBoardEnabled: false,
      dshSessionLinkInCard: true,
      sessionLinkGuestReadOnly: true,
    })
    store.upsertBot(bot)
    store.upsertGroup({
      botId: bot.id,
      chatId: 'oc_chat_a',
      chatName: '前端项目群',
      enabled: true,
      topicBoardEnabled: 'on',
    })
    store.upsertGroup({
      botId: bot.id,
      chatId: 'oc_chat_b',
      chatName: '私密财务群',
      enabled: true,
      topicBoardEnabled: 'off',
    })
    store.topicRepo.upsertTopic({
      chatId: 'oc_chat_a',
      topicAnchor: 'om_a_1',
      rootMessageId: 'om_a_1',
      threadId: 'omt_a_1',
      ownerBotId: bot.id,
      latestSessionId: 'sess_a_1',
      title: '重构看板接口',
      status: 'active',
      nowMs: Date.now(),
    })
    store.topicRepo.upsertTopic({
      chatId: 'oc_chat_b',
      topicAnchor: 'om_b_1',
      rootMessageId: 'om_b_1',
      ownerBotId: bot.id,
      title: '机密预算',
      status: 'active',
      nowMs: Date.now(),
    })

    const ctx = makeMockCtx()
    const sessionViewer = new LarkSessionViewerService(ctx, store)
    const boardViewer = new TopicBoardViewerService(store, () => sessionViewer)
    const topicService = new TopicService({ ctx, store, getTransport: () => undefined })
    const mockTransport = createMockBoardTransport()
    const boardService = new TopicBoardService({
      ctx,
      store,
      topics: topicService,
      getTransport: () => mockTransport.transport,
      getAdvertisedWebOrigin: () => 'https://workmate.example.com',
      sessionWebUrl: (sid) => `https://workmate.example.com/session/${sid}`,
      buildPublicBoardUrl: (o, cid) => boardViewer.buildBoardUrl(o, cid),
    })

    // Loopback URLs refused
    expect(boardViewer.buildBoardUrl('http://127.0.0.1:3980', 'oc_chat_a')).toBeUndefined()
    expect(boardViewer.buildBoardUrl('http://localhost:3980', 'oc_chat_a')).toBeUndefined()

    // Independent HMAC domain: session viewer ticket cannot validate as chat board ticket
    const sessionTicket = sessionViewer.signTicket('oc_chat_a')
    const boardTicketA = boardViewer.signTicket('oc_chat_a')
    expect(boardTicketA).not.toBe(sessionTicket)
    expect(boardViewer.verifyTicket('oc_chat_a', sessionTicket)).toBe(false)
    expect(boardViewer.verifyTicket('oc_chat_a', boardTicketA)).toBe(true)
    expect(boardViewer.verifyTicket('oc_chat_b', boardTicketA)).toBe(false)

    const connection: ConnectionAdmitter = {
      admit: () => ({ peer: { principal: { kind: 'owner' } } }),
    }
    let serverPort = 0
    const fakeManager = {
      store,
      topics: topicService,
      topicBoard: boardService,
      topicBoardViewer: boardViewer,
      sessionViewer,
      getLiveWebOrigin: () => `http://127.0.0.1:${serverPort}`,
      getAdvertisedWebOrigin: () => `http://127.0.0.1:${serverPort}`,
      sessionWebUrl: (sid: string) => `https://workmate.example.com/#session=${sid}`,
      unbindTopicSession: vi.fn(async () => {}),
      recordApiTiming: vi.fn(),
    } as unknown as LarkBridgeManager

    const handler = createLarkHttpHandler(ctx, connection, fakeManager)
    const server = createServer((req, res) => {
      void handler(req, res)
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    serverPort = (server.address() as { port: number }).port
    const base = `http://127.0.0.1:${serverPort}`

    try {
      // Valid ticket -> 200 HTML (no launchToken, Feishu frame-ancestors allowed)
      const htmlRes = await fetch(
        `${base}${WORKMATE_CHAT_BOARD_PATH}?chat=oc_chat_a&ticket=${encodeURIComponent(boardTicketA)}`,
      )
      expect(htmlRes.status).toBe(200)
      const html = await htmlRes.text()
      expect(html).toContain('前端项目群')
      expect(html).toContain('重构看板接口')
      expect(html).not.toContain('launchToken')
      expect(html).not.toContain('机密预算')
      expect(htmlRes.headers.get('content-security-policy')).toContain('frame-ancestors')

      // Valid ticket -> 200 JSON (single-chat scoped)
      const apiRes = await fetch(
        `${base}${WORKMATE_PUBLIC_CHAT_BOARD_API_PATH}?chat=oc_chat_a&ticket=${encodeURIComponent(boardTicketA)}`,
      )
      expect(apiRes.status).toBe(200)
      const apiJson = (await apiRes.json()) as {
        ok: boolean
        chatId: string
        items: Array<{ title: string }>
      }
      expect(apiJson.ok).toBe(true)
      expect(apiJson.chatId).toBe('oc_chat_a')
      expect(apiJson.items.map((i) => i.title)).toEqual(['重构看板接口'])

      // Wrong ticket -> 403
      const badTicketRes = await fetch(
        `${base}${WORKMATE_PUBLIC_CHAT_BOARD_API_PATH}?chat=oc_chat_a&ticket=wrong_ticket`,
      )
      expect(badTicketRes.status).toBe(403)

      // Cross-chat attempt with Chat A's ticket against Chat B -> 403
      const crossRes = await fetch(
        `${base}${WORKMATE_PUBLIC_CHAT_BOARD_API_PATH}?chat=oc_chat_b&ticket=${encodeURIComponent(boardTicketA)}`,
      )
      expect(crossRes.status).toBe(403)

      // Even with Chat B's valid ticket, topicBoardEnabled=off & topicChatTabEnabled=off -> 403
      const boardTicketB = boardViewer.signTicket('oc_chat_b')
      const disabledRes = await fetch(
        `${base}${WORKMATE_PUBLIC_CHAT_BOARD_API_PATH}?chat=oc_chat_b&ticket=${encodeURIComponent(boardTicketB)}`,
      )
      expect(disabledRes.status).toBe(403)

      // Console routes: GET /topics, POST /topics/rename, POST /topics/status, sync endpoints
      const listRes = await fetch(`${base}/api/workmate/topics?chatId=oc_chat_a`)
      expect(listRes.status).toBe(200)
      const listJson = (await listRes.json()) as {
        ok: boolean
        topics: Array<{ title: string; chatName: string }>
        counts: { active: number }
      }
      expect(listJson.ok).toBe(true)
      expect(listJson.counts.active).toBe(1)
      expect(listJson.topics[0]?.chatName).toBe('前端项目群')

      const renameRes = await fetch(`${base}/api/workmate/topics/rename`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chatId: 'oc_chat_a',
          topicAnchor: 'om_a_1',
          title: '新看板标题',
        }),
      })
      expect(renameRes.status).toBe(200)
      expect(store.topicRepo.getTopic('oc_chat_a', 'om_a_1')?.title).toBe('新看板标题')

      const doneRes = await fetch(`${base}/api/workmate/topics/status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chatId: 'oc_chat_a',
          topicAnchor: 'om_a_1',
          status: 'done',
        }),
      })
      expect(doneRes.status).toBe(200)
      expect(store.topicRepo.getTopic('oc_chat_a', 'om_a_1')?.status).toBe('done')

      const reopenRes = await fetch(`${base}/api/workmate/topics/status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chatId: 'oc_chat_a',
          topicAnchor: 'om_a_1',
          status: 'active',
        }),
      })
      expect(reopenRes.status).toBe(200)
      expect(store.topicRepo.getTopic('oc_chat_a', 'om_a_1')?.status).toBe('active')

      const syncBoardRes = await fetch(
        `${base}/api/workmate/groups/${bot.id}/oc_chat_a/topic-board/sync`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'sync' }),
        },
      )
      expect(syncBoardRes.status).toBe(200)
      expect(mockTransport.calls.sentCards).toHaveLength(1)

      const syncTabRes = await fetch(
        `${base}/api/workmate/groups/${bot.id}/oc_chat_a/topic-tab/sync`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'sync' }),
        },
      )
      expect(syncTabRes.status).toBe(200)
      expect(mockTransport.calls.createdTabs).toHaveLength(1)
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
      boardService.dispose()
      topicService.dispose()
      sessionViewer.dispose()
      store.close()
    }
  })

  it('supports Phase 2 CLI boolean & group tri-state flags in both leading and trailing orders (--dry-run)', async () => {
    const server = createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/api/workmate/bots/bot_alpha') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            bot: {
              id: 'bot_alpha',
              name: 'Alpha Bot',
              larkAppId: 'cli_alpha',
              defaultWorkingDir: '/tmp',
              enabled: true,
            },
          }),
        )
        return
      }
      if (req.method === 'GET' && req.url === '/api/workmate/groups/bot_alpha/oc_team') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            group: {
              botId: 'bot_alpha',
              chatId: 'oc_team',
              config: {
                key: 'bot_alpha:oc_team',
                botId: 'bot_alpha',
                chatId: 'oc_team',
                enabled: true,
              },
            },
          }),
        )
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'not_found' }))
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const port = (server.address() as { port: number }).port
    const apiBaseUrl = `http://127.0.0.1:${port}/api/workmate`

    const runDry = async (args: string[]) => {
      const { stdout } = await execFileAsync(process.execPath, [cliEntryPath, ...args], {
        env: {
          ...process.env,
          WORKMATE_API_URL: apiBaseUrl,
          WORKMATE_CLI_TOKEN: 'test-cli-token',
          WORKMATE_OPERATOR_TOKEN: 'test-op-token',
          DSH_SESSION_ID: '',
          DSH_IN_AGENT_SESSION: '',
          ANTIGRAVITY_CONVERSATION_ID: '',
          CLAUDE_SESSION_ID: '',
          CODEX_THREAD_ID: '',
        },
      })
      return JSON.parse(stdout) as {
        readonly ok: boolean
        readonly dryRun: boolean
        readonly botId?: string
        readonly chatId?: string
        readonly payload: Record<string, unknown>
      }
    }

    try {
      // Bot flags placed BEFORE positional botId must NOT consume botId
      const botLeadingOn = await runDry([
        'bot',
        'update',
        '--topic-board',
        '--topic-chat-tab',
        'bot_alpha',
        '--dry-run',
      ])
      expect(botLeadingOn.ok).toBe(true)
      expect(botLeadingOn.botId).toBe('bot_alpha')
      expect(botLeadingOn.payload.topicBoardEnabled).toBe(true)
      expect(botLeadingOn.payload.topicChatTabEnabled).toBe(true)

      const botLeadingOff = await runDry([
        'bot',
        'update',
        '--no-topic-board',
        '--no-topic-chat-tab',
        'bot_alpha',
        '--dry-run',
      ])
      expect(botLeadingOff.botId).toBe('bot_alpha')
      expect(botLeadingOff.payload.topicBoardEnabled).toBe(false)
      expect(botLeadingOff.payload.topicChatTabEnabled).toBe(false)

      // Group tri-state flags (--topic-board on / --topic-chat-tab off)
      const groupUpdate = await runDry([
        'group',
        'update',
        'bot_alpha',
        'oc_team',
        '--topic-board',
        'on',
        '--topic-chat-tab',
        'off',
        '--dry-run',
      ])
      expect(groupUpdate.ok).toBe(true)
      expect(groupUpdate.chatId).toBe('oc_team')
      expect(groupUpdate.payload.topicBoardEnabled).toBe('on')
      expect(groupUpdate.payload.topicChatTabEnabled).toBe('off')
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })
})
