import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { runInNewContext } from 'node:vm'
import type { Context } from '@deepseek-ai/cordis'
import {
  LarkBotConfigSchema,
  type LarkBotConfig,
  LarkBotTransport,
  type InboundLarkMessage,
  type LarkChatTab,
} from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LarkBridgeManager } from '../src/bridge-manager.js'
import {
  createLarkHttpHandler,
  dispatchLarkApiRequest,
  type ConnectionAdmitter,
} from '../src/http-api.js'
import type { ExecutingTurnContext } from '../src/inbound/turn-state-registry.js'
import type { RuntimeCatalog } from '../src/runtime-catalog.js'
import { LarkSessionViewerService } from '../src/session-viewer.js'
import { handleSlashCommand, type SlashCommandHost } from '../src/slash-commands.js'
import { BridgeDatabase } from '../src/storage/database.js'
import { ALL_MIGRATIONS } from '../src/storage/migrations/index.js'
import { TopicBoardRepo } from '../src/storage/topic-board-repo.js'
import { LarkBridgeStore } from '../src/store.js'
import { renderChatBoardHtml } from '../src/topics/topic-board-html.js'
import {
  DEFAULT_BOARD_ROLL_AGE_MS,
  TopicBoardService,
} from '../src/topics/topic-board-service.js'
import {
  TopicBoardViewerService,
  WORKMATE_CHAT_BOARD_PATH,
  WORKMATE_CHAT_TASKS_PATH,
  WORKMATE_PUBLIC_CHAT_BOARD_API_PATH,
} from '../src/topics/topic-board-viewer.js'
import { TopicService } from '../src/topics/topic-service.js'
import { loopbackCliEnv } from './loopback-cli-env.js'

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
  readonly larkAppId?: string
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
    state: { larkAppId: options.larkAppId ?? makeBot().larkAppId },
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
          if (opts?.throwOnError) throw new Error('code 230011: message recalled')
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

describe('TopicBoardRepo migrations and persistence', () => {
  it('upgrades only legacy message Pins and retains cleanup targets across a restart', () => {
    const path = join(createTempDir(), 'legacy.db')
    const old = new BridgeDatabase(path, { migrations: ALL_MIGRATIONS.filter((m) => m.version < 34) })
    try {
      for (const mode of ['none', 'pin', 'top_notice']) {
        old.prepare(
          `INSERT INTO chat_topic_boards (chat_id, bot_id, board_message_id, pinned_mode, updated_at_ms)
           VALUES (?, 'bot_old', 'om_old', ?, 100)`,
        ).run(mode, mode)
      }
      old.prepare(
        `INSERT INTO outbound_card_contents (message_id, bot_id, chat_id, text, updated_at_ms)
         VALUES ('om_old', 'sender', 'top_notice', 'card', 100)`,
      ).run()
    } finally {
      old.close()
    }
    const upgraded = new BridgeDatabase(path)
    try {
      const repo = new TopicBoardRepo(upgraded)
      expect(repo.getBoard('top_notice')?.boardSenderBotId).toBe('sender')
      expect(repo.getBoard('pin')?.boardSenderBotId).toBe('bot_old')
      expect(repo.listPins('none')).toEqual([])
      expect(repo.listPins('top_notice')).toEqual([])
      expect(repo.listPins('pin')).toEqual([{ messageId: 'om_old', botId: 'bot_old' }])
      repo.updateBoardMessage('pin', {
        botId: 'bot_new', boardMessageId: 'om_new', boardCreatedAtMs: 200, pinnedMode: 'none',
      })
      repo.trackPin('pin', 'om_new', 'bot_new')
    } finally {
      upgraded.close()
    }
    const reopened = new BridgeDatabase(path)
    try {
      const repo = new TopicBoardRepo(reopened)
      expect(repo.listPins('pin')).toHaveLength(2)
      expect(() => repo.deleteBoard('pin')).toThrow(/Pin/)
      expect(repo.listPins('pin')).toHaveLength(2)
      repo.forgetPin('pin', 'om_old')
      repo.forgetPin('pin', 'om_new')
      expect(repo.deleteBoard('pin')).toBe(true)
    } finally {
      reopened.close()
    }
  })

  it('recovers an already transferred card from its original Pin target when upgrading v34', () => {
    const path = join(createTempDir(), 'handoff.db')
    const old = new BridgeDatabase(path, { migrations: ALL_MIGRATIONS.filter((m) => m.version <= 34) })
    try {
      old.prepare(
        `INSERT INTO chat_topic_boards (chat_id, bot_id, board_message_id, updated_at_ms)
         VALUES ('chat', 'next', 'previous-card', 100)`,
      ).run()
      old.prepare("INSERT INTO chat_topic_board_pins VALUES ('chat', 'previous-card', 'previous')").run()
    } finally {
      old.close()
    }
    const db = new BridgeDatabase(path)
    try {
      const repo = new TopicBoardRepo(db)
      expect(repo.getBoard('chat')).toMatchObject({ botId: 'next', boardSenderBotId: 'previous' })
      expect(repo.boardSenderStatus('chat', 'previous-card', 'next', 'next-app')).toBe('different')
      expect(repo.listPins('chat')).toEqual([{ botId: 'previous', messageId: 'previous-card' }])
    } finally {
      db.close()
    }
  })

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

describe('group task board Pin commands', () => {
  function setup(dir = createTempDir(), mock = createMockBoardTransport()) {
    const store = new LarkBridgeStore(dir)
    const bot = makeBot()
    const chatId = 'oc_team'
    if (!store.getBot(bot.id)) store.upsertBot(bot)
    const ctx = makeMockCtx()
    const getTransport = () => mock.transport
    const topics = new TopicService({ ctx, store, getTransport })
    const board = new TopicBoardService({
      ctx, store, topics, getTransport,
      getAdvertisedWebOrigin: () => '',
      sessionWebUrl: () => '',
      buildPublicBoardUrl: () => undefined,
    })
    const host: SlashCommandHost = {
      ctx, store, topics, topicBoard: board, runtimes: {} as RuntimeCatalog,
      unbindRoute: vi.fn(async () => true), sessionWebUrl: () => '', runTurn: vi.fn(async () => ''),
    }
    async function command(name: 'tasks' | 'board', args = '', chatType: 'group' | 'p2p' = 'group') {
      const reply = vi.fn(async (_text: string) => {})
      await handleSlashCommand(host, {
        bot, chatId, chatType, command: { name, args }, messageId: 'om_command',
        routeKey: 'test:thread', workingDir: '/tmp', workspaceName: 'demo', reply,
      })
      return reply.mock.calls[0]![0]
    }
    const syncBot = vi.fn(async () => {})
    function remove(kind: 'group' | 'bot') {
      return dispatchLarkApiRequest(ctx, { store, topics, topicBoard: board, syncBot } as unknown as LarkBridgeManager, {
        method: 'DELETE',
        path: kind === 'group' ? `/groups/${bot.id}/${chatId}` : `/bots/${bot.id}`,
        principalKind: 'owner',
        isCliAuthenticated: false,
      })
    }
    function dispose() {
      board.dispose()
      topics.dispose()
      store.close()
    }
    return { store, bot, chatId, mock, board, topics, command, remove, syncBot, dispose }
  }

  it.each(['none', 'pin', 'top_notice'] as const)('repairs a missing Pin on a legacy %s card without posting or replacing notices', async (pinnedMode) => {
    const { store, bot, chatId, mock, command, dispose } = setup()
    try {
      store.topicBoardRepo.upsertBoard({
        chatId,
        botId: bot.id,
        boardMessageId: 'om_existing',
        boardCreatedAtMs: pinnedMode === 'none' ? undefined : Date.now(),
        pinnedMode,
      })
      const replies = await Promise.all([command('tasks', 'pin'), command('board')])
      for (const reply of replies) expect(reply).toContain('群 Pin')
      expect(mock.calls.pinned).toEqual(['om_existing', 'om_existing'])
      expect(mock.calls.sentCards).toHaveLength(0)
      expect(mock.calls.topNotices).toHaveLength(0)
      expect(store.getGroup(bot.id, chatId)?.topicBoardEnabled).toBe('on')
      const reply = await command('tasks', 'unpin')
      expect(mock.calls.unpinned).toEqual(['om_existing'])
      expect(mock.calls.deletedTopNotices).toEqual([])
      expect(reply.includes('手动')).toBe(pinnedMode === 'top_notice')
      expect(reply).not.toMatch(/重试|已取消置顶/)
      expect(store.topicBoardRepo.getBoard(chatId)?.boardMessageId).toBeUndefined()
    } finally {
      dispose()
    }
  })

  it('reports failed Pin independently of top notice and reuses the card across retries', async () => {
    const { store, bot, chatId, mock, board, command, dispose } = setup()
    try {
      vi.mocked(mock.transport.pinMessage)
        .mockRejectedValueOnce({ code: 230046, msg: 'No Permission' })
        .mockRejectedValueOnce({ code: 230047, msg: 'limited' })
      const created = await command('tasks', 'pin')
      expect(created).toContain('Pin 失败')
      expect(created).toContain('群管理员')
      expect(created).toContain('/tasks pin')
      expect(mock.calls.topNotices).toHaveLength(1)
      await board.syncBoardNow(chatId, bot.id)
      expect(store.topicBoardRepo.getBoard(chatId)?.lastError).toContain('230046')
      expect(mock.transport.pinMessage).toHaveBeenCalledTimes(1)
      const patched = await command('board')
      expect(patched).toContain('Pin 失败')
      expect(patched).toContain('限频')
      expect(patched).not.toContain('已加入群 Pin')
      expect(await command('tasks', 'pin')).toContain('已加入群 Pin')
      expect(mock.calls.pinned).toEqual(['om_board_1'])
      expect(mock.calls.sentCards).toHaveLength(1)
      expect(store.topicBoardRepo.getBoard(chatId)?.lastError).toBeUndefined()
    } finally {
      dispose()
    }
  })

  it('keeps app permission links out of group replies and a rejected Pin out of cleanup', async () => {
    const { mock, command, dispose } = setup()
    try {
      const denied = { code: 99991672, msg: 'Access denied https://example.com/grant?app=demo' }
      vi.mocked(mock.transport.putChatTopNotice).mockRejectedValueOnce(denied)
      vi.mocked(mock.transport.pinMessage).mockRejectedValueOnce(denied)
      const reply = await command('board')
      expect(reply).toContain('99991672')
      expect(reply).not.toContain('example.com')
      expect(await command('tasks', 'unpin')).toContain('已关闭')
      expect(mock.transport.unpinMessage).not.toHaveBeenCalled()
      expect(mock.calls.deletedTopNotices).toHaveLength(0)
    } finally {
      dispose()
    }
  })

  it('retains ambiguous Pin timeouts for targeted removal', async () => {
    const { mock, command, dispose } = setup()
    try {
      vi.mocked(mock.transport.pinMessage).mockRejectedValueOnce(new Error('timeout'))
      expect(await command('board')).toContain('Pin 失败')
      await command('tasks', 'unpin')
      expect(mock.calls.unpinned).toEqual(['om_board_1'])
    } finally {
      dispose()
    }
  })

  it.each(['first', 'retry', 'legacy'])('never clears a replacement notice on %s unpin', async (scenario) => {
    const { store, bot, chatId, mock, command, dispose } = setup()
    try {
      if (scenario === 'legacy') {
        store.topicBoardRepo.upsertBoard({
          chatId, botId: bot.id, boardMessageId: 'om_legacy', pinnedMode: 'top_notice',
        })
      } else {
        await command('board')
      }
      if (scenario === 'retry') {
        vi.mocked(mock.transport.unpinMessage).mockRejectedValueOnce({ code: 230046 })
        const failure = await command('tasks', 'unpin')
        expect(failure).toMatch(/230046.*重试/)
        expect(store.topicBoardRepo.getBoard(chatId)?.boardMessageId).toBe('om_board_1')
      }
      // An administrator may have changed the notice before either attempt.
      const reply = await command('tasks', 'unpin')
      expect(mock.calls.deletedTopNotices).toEqual([])
      expect(mock.calls.unpinned).toEqual(scenario === 'legacy' ? [] : ['om_board_1'])
      expect(reply).toMatch(/管理员.*手动/)
      expect(reply).not.toMatch(/重试|已取消置顶|失败/)
      expect(store.topicBoardRepo.getBoard(chatId)?.lastError).toBeUndefined()
      expect(store.topicBoardRepo.listPins(chatId)).toEqual([])
    } finally {
      dispose()
    }
  })

  it('does not re-add the cleared current Pin when retrying an older one', async () => {
    const { store, bot, chatId, mock, command, dispose } = setup()
    try {
      mock.setFlags({ failTopNotice: true })
      await command('board')
      store.topicBoardRepo.trackPin(chatId, 'om_old', bot.id)
      vi.mocked(mock.transport.unpinMessage).mockRejectedValueOnce({ code: 230046 })
      expect(await command('tasks', 'unpin')).toContain('230046')
      expect(mock.calls.unpinned).toEqual(['om_board_1'])
      expect(await command('tasks', 'unpin')).toContain('已关闭')
      expect(mock.calls.unpinned).toEqual(['om_board_1', 'om_old'])
    } finally {
      dispose()
    }
  })

  it.each(['group', 'bot'] as const)('keeps the final %s binding and retries only outstanding Pins after restart', async (kind) => {
    const dir = createTempDir()
    const initial = setup(dir)
    const { bot, chatId, mock } = initial
    const remaining = new Set(['om_old', 'om_board_1'])
    let denied = true
    vi.mocked(mock.transport.unpinMessage).mockImplementation(async (id) => {
      if (denied && id === 'om_board_1') throw { code: 230046 }
      remaining.delete(id)
    })
    try {
      await initial.command('board')
      initial.store.topicBoardRepo.trackPin(chatId, 'om_old', bot.id)
      const result = await initial.remove(kind)
      expect(result.status).toBe(409)
      expect(result.payload).toMatchObject({ ok: false, error: expect.stringContaining('230046') })
      expect(initial.syncBot).not.toHaveBeenCalled()
      expect(remaining).toEqual(new Set(['om_board_1']))
      expect(initial.store.getGroup(bot.id, chatId)).toBeDefined()
      expect(initial.store.getBot(bot.id)).toBeDefined()
    } finally {
      initial.dispose()
    }

    const restarted = setup(dir, mock)
    try {
      expect(restarted.store.getGroup(bot.id, chatId)).toBeDefined()
      expect(restarted.store.topicBoardRepo.listPins(chatId)).toEqual([{ botId: bot.id, messageId: 'om_board_1' }])
      expect(restarted.store.topicBoardRepo.getBoard(chatId)).toMatchObject({
        botId: bot.id, boardMessageId: 'om_board_1', lastError: expect.stringContaining('230046'),
      })
      denied = false
      const success = await restarted.remove(kind)
      expect(success.status).toBe(200)
      expect(success.payload).toMatchObject({ ok: true, warning: expect.stringContaining('手动') })
      expect(remaining.size).toBe(0)
      expect(mock.transport.unpinMessage).toHaveBeenCalledTimes(3)
      expect(mock.calls.deletedTopNotices).toEqual([])
      expect(restarted.store.getGroup(bot.id, chatId)).toBeUndefined()
      expect(Boolean(restarted.store.getBot(bot.id))).toBe(kind === 'group')
      expect(restarted.store.topicBoardRepo.getBoard(chatId)).toBeUndefined()
      expect(restarted.store.topicBoardRepo.listPins(chatId)).toEqual([])
    } finally {
      restarted.dispose()
    }
  })

  it.each(['present', 'unreadable', 'absent', 'success'] as const)(
    'keeps Pin and Tab until the owner reaction deletion is confirmed (%s)', async mode => {
      const { store, bot, chatId, mock, topics, remove, syncBot, dispose } = setup()
      const owner = store.upsertBot({ ...bot, topicStatusReaction: true, topicBoardEnabled: true, topicChatTabEnabled: true })
      store.upsertGroup({ botId: owner.id, chatId, enabled: true })
      const adapter = new LarkBotTransport(owner, { onMessage() {} })
      const drop = vi.fn(async () => ({ code: 0 }))
      if (mode !== 'success') drop.mockRejectedValueOnce(new Error('timeout'))
      const list = vi.fn(async () => {
        if (mode === 'unreadable') throw new Error('offline')
        const items = mode === 'present' ? [{ reaction_id: 'rx_1' }] : []
        return { code: 0, data: { items, has_more: false } }
      })
      Object.assign(adapter, { client: { im: { messageReaction: { delete: drop, list } } } })
      mock.transport.removeReaction = adapter.removeReaction.bind(adapter)
      try {
        await topics.recordReplyDelivery({
          bot: owner, sessionMode: 'thread', sent: { messageId: 'om_reply' },
          msg: { botId: owner.id, chatId, chatType: 'group', messageId: 'om_root', text: '测试', imageKeys: [] } as InboundLarkMessage,
        })
        const repo = store.topicBoardRepo
        repo.upsertBoard({
          chatId, botId: owner.id, boardMessageId: 'om_board', boardCreatedAtMs: Date.now(),
          pinnedMode: 'pin', chatTabId: 'tab_board', chatTabUrl: 'https://example.com/board',
        })
        repo.trackPin(chatId, 'om_board', owner.id)
        const initial = repo.getBoard(chatId)
        const reaction = () => store.topicRepo.getTopic(chatId, 'om_root')
        expect(reaction()).toMatchObject({ statusReactionId: 'rx_1', statusReactionEmoji: 'DONE' })
        let result = await remove('bot')
        const retry = mode === 'present' || mode === 'unreadable'
        if (retry) {
          expect(result.status).toBe(409)
          expect(syncBot).not.toHaveBeenCalled()
          expect(mock.transport.unpinMessage).not.toHaveBeenCalled()
          expect(mock.transport.deleteChatTabs).not.toHaveBeenCalled()
          expect(repo.getBoard(chatId)).toEqual(initial)
          expect(repo.listPins(chatId)).toEqual([{ botId: owner.id, messageId: 'om_board' }])
          expect(store.getBot(owner.id)).toBeDefined()
          expect(reaction()).toMatchObject({ statusReactionId: 'rx_1', statusReactionBotId: owner.id })
          result = await remove('bot')
        }
        expect(result.status).toBe(200)
        expect(drop).toHaveBeenCalledTimes(retry ? 2 : 1)
        expect(drop).toHaveBeenLastCalledWith({ path: { message_id: 'om_root', reaction_id: 'rx_1' } })
        expect(list).toHaveBeenCalledTimes(mode === 'success' ? 0 : 1)
        expect(drop).toHaveBeenCalledBefore(vi.mocked(mock.transport.unpinMessage))
        expect(mock.calls.unpinned).toEqual(['om_board'])
        expect(mock.calls.deletedTabs).toEqual([{ chatId, tabIds: ['tab_board'] }])
        expect(syncBot).toHaveBeenCalledTimes(1)
        expect(store.getBot(owner.id)).toBeUndefined()
        expect(repo.getBoard(chatId)).toBeUndefined()
      } finally { dispose() }
    },
  )

  it.each(['group', 'bot'] as const)('preserves the live board for an enabled successor on %s deletion', async (kind) => {
    const { store, bot, chatId, mock, command, remove, dispose } = setup()
    try {
      await command('board')
      const peer = store.upsertBot(makeBot({ id: 'bot_peer', larkAppId: 'cli_peer' }))
      store.upsertGroup({ botId: peer.id, chatId, enabled: true, topicBoardEnabled: 'on' })
      expect((await remove(kind)).status).toBe(200)
      expect(mock.transport.unpinMessage).not.toHaveBeenCalled()
      expect(mock.calls.deletedTopNotices).toEqual([])
      expect(store.topicBoardRepo.getBoard(chatId)?.boardMessageId).toBe('om_board_1')
      expect(store.topicBoardRepo.listPins(chatId)).toEqual([{ botId: bot.id, messageId: 'om_board_1' }])
      expect(store.getGroup(peer.id, chatId)).toBeDefined()
    } finally {
      dispose()
    }
  })

  it.each(['group', 'bot'] as const)('rolls back %s deletion if another Pin appeared after cleanup', async (kind) => {
    const { store, bot, chatId, board, command, remove, dispose } = setup()
    try {
      await command('board')
      const unpin = board.unpinBoard.bind(board)
      vi.spyOn(board, 'unpinBoard').mockImplementationOnce(async (...args) => {
        const result = await unpin(...args)
        store.topicBoardRepo.trackPin(chatId, 'om_raced', bot.id)
        return result
      })
      const result = await remove(kind)
      expect(result.status).toBeGreaterThanOrEqual(400)
      expect(result.payload).toMatchObject({ ok: false, error: expect.stringContaining('Pin') })
      expect(store.getBot(bot.id)).toBeDefined()
      expect(store.getGroup(bot.id, chatId)).toBeDefined()
      expect(store.topicBoardRepo.listPins(chatId)).toEqual([{ botId: bot.id, messageId: 'om_raced' }])
      expect((await remove(kind)).status).toBe(200)
      expect(store.topicBoardRepo.listPins(chatId)).toEqual([])
    } finally {
      dispose()
    }
  })

  it.each([true, false])('clears only the same-card refresh error after restart (failed Pin = %s)', async failedPin => {
    const dir = createTempDir()
    const first = setup(dir)
    const { chatId, bot } = first
    try {
      if (failedPin) vi.mocked(first.mock.transport.pinMessage).mockRejectedValueOnce({ code: 230046 })
      await first.command('board')
      vi.mocked(first.mock.transport.patchMessageCard).mockRejectedValueOnce({ code: 99991672 })
      expect((await first.board.syncBoardNow(chatId, bot.id)).ok).toBe(false)
      expect(first.store.topicBoardRepo.getBoard(chatId)?.lastError).toContain('99991672')
    } finally { first.dispose() }

    const next = setup(dir)
    try {
      const repo = next.store.topicBoardRepo
      repo.updateBoardTab(chatId, { botId: bot.id, chatTabId: 'external', chatTabUrl: 'https://example.com' })
      expect((await next.board.syncBoardNow(chatId, bot.id))).toMatchObject({
        ok: true, action: 'patched', messageId: 'om_board_1',
      })
      expect(next.mock.calls.sentCards).toHaveLength(0)
      expect(next.mock.calls.pinned).toHaveLength(0)
      const error = repo.getBoard(chatId)?.lastError
      if (failedPin) expect(error).toContain('230046')
      else expect(error).toBeUndefined()
      expect(repo.listBoards(bot.id)[0]?.lastError).toBe(error)
      await next.command('tasks', 'pin')
      expect(next.mock.calls.pinned).toEqual(['om_board_1'])
      expect(repo.getBoard(chatId)?.lastError).toBeUndefined()
    } finally { next.dispose() }
  })

  it.each(['mark_done', 'reopen'] as const)('never confirms or archives a failed %s callback', async op => {
    const { store, bot, chatId, topics, mock, dispose } = setup()
    const unbindTopicSession = vi.fn(async () => {})
    const board = new TopicBoardService({
      ctx: makeMockCtx(), store, topics, getTransport: () => mock.transport,
      getAdvertisedWebOrigin: () => '', sessionWebUrl: () => '', buildPublicBoardUrl: () => undefined,
      unbindTopicSession,
    })
    const topicAnchor = 'om_target'
    const status = op === 'mark_done' ? 'active' : 'done'
    store.topicRepo.upsertTopic({ chatId, topicAnchor, ownerBotId: bot.id, status })
    try {
      for (const failure of ['IGNORE', "ABORT, 'reject'"]) {
        store.db.exec(`CREATE TRIGGER reject_status BEFORE UPDATE OF status ON chat_topics
          BEGIN SELECT RAISE(${failure}); END`)
        const res = await board.handleCardAction({
          botId: bot.id, larkAppId: bot.larkAppId, operatorOpenId: bot.adminUsers[0], chatId,
          actionValue: { kind: 'topic_board', op, chatId, topicAnchor },
        })
        expect(res?.toastType).toBe('error')
        expect(res?.card).toBeUndefined()
        expect(store.topicRepo.getTopic(chatId, topicAnchor)?.status).toBe(status)
        expect(unbindTopicSession).not.toHaveBeenCalled()
        store.db.exec('DROP TRIGGER reject_status')
      }
    } finally { board.dispose(); dispose() }
  })

  it('does not archive a new follow-up while the close reaction is in flight', async () => {
    const { store, bot, chatId, topics, mock, dispose } = setup()
    const reaction = Promise.withResolvers<string>()
    vi.mocked(mock.transport.addReaction).mockImplementationOnce(() => reaction.promise)
    const topicAnchor = 'om_target'
    store.topicRepo.upsertTopic({ chatId, topicAnchor, rootMessageId: topicAnchor, ownerBotId: bot.id })
    try {
      const closing = topics.markDone({ chatId, topicAnchor, botId: bot.id })
      await vi.waitFor(() => expect(mock.transport.addReaction).toHaveBeenCalled())
      const execution = topics.beginExecution({
        msg: {
          botId: bot.id, larkAppId: bot.larkAppId, chatId, chatType: 'group', rootId: topicAnchor, messageId: 'om_new',
          senderType: 'user', createTimeMs: Date.now() + 1,
        } as InboundLarkMessage,
        sessionMode: 'thread', startedAtMs: Date.now(),
      })
      reaction.resolve('rx_closed')
      expect(await closing).toBeUndefined()
      expect(store.topicRepo.getTopic(chatId, topicAnchor)?.status).toBe('active')
      await execution?.finish()
      expect(store.topicRepo.getTopic(chatId, topicAnchor)?.status).toBe('unverified')
    } finally { reaction.resolve('rx_closed'); dispose() }
  })

  it('serializes concurrent creation, keeps transient patch failures on the same card and retries cleanup', async () => {
    const { store, bot, chatId, mock, command, dispose } = setup()
    try {
      expect(await command('board', '', 'p2p')).toContain('群聊')
      expect(store.getGroup(bot.id, chatId)).toBeUndefined()
      await Promise.all([command('board'), command('tasks', 'pin')])
      expect(mock.calls.sentCards).toHaveLength(1)
      expect(mock.calls.pinned).toEqual(['om_board_1', 'om_board_1'])
      vi.mocked(mock.transport.patchMessageCard).mockRejectedValueOnce(new Error('timeout'))
      expect(await command('board')).toContain('timeout')
      expect(mock.calls.sentCards).toHaveLength(1)
      vi.mocked(mock.transport.patchMessageCard).mockRejectedValueOnce({ code: 230031 })
      vi.mocked(mock.transport.unpinMessage).mockRejectedValueOnce({ code: 230046 })
      expect(await command('board')).toContain('旧卡')
      expect(mock.calls.sentCards).toHaveLength(2)
      expect(mock.calls.pinned.at(-1)).toBe('om_board_2')
      await command('board')
      expect(mock.calls.unpinned).toEqual(['om_board_1'])
      expect(mock.calls.sentCards).toHaveLength(2)
    } finally {
      dispose()
    }
  })
})

describe('TopicBoardService lifecycle, rolling, degradation, callbacks & Chat Tabs', () => {
  it('coalesces rapid topic updates with debounce, rolls after 13 days or recall, and retires old Pins only after replacement', async () => {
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

      expect(mock.calls.pinned).toEqual(['om_board_1'])

      // 2. Three rapid topic changes coalesce into ONE debounced patch call
      topicService.renameTopic({ chatId: 'oc_team', botId: bot.id, topicAnchor: 'om_root_1', rawTitle: '标题一' })
      topicService.renameTopic({ chatId: 'oc_team', botId: bot.id, topicAnchor: 'om_root_1', rawTitle: '标题二' })
      topicService.renameTopic({ chatId: 'oc_team', botId: bot.id, topicAnchor: 'om_root_1', rawTitle: '标题三' })
      await new Promise((r) => setTimeout(r, 90))
      expect(mock.calls.patchedCards).toHaveLength(1)
      expect(JSON.stringify(mock.calls.patchedCards[0]!.card)).toContain('标题三')

      expect(mock.calls.pinned).toEqual(['om_board_1'])

      // 3. After 13 days, rolls a new card & degrades top_notice -> pin
      fakeNow += DEFAULT_BOARD_ROLL_AGE_MS + 1_000
      mock.setFlags({ failTopNotice: true })
      const rolledPin = await boardService.syncBoardNow('oc_team', bot.id)
      expect(rolledPin.ok).toBe(true)
      expect(rolledPin.action).toBe('rolled')
      expect(rolledPin.pinnedMode).toBe('pin')
      expect(rolledPin.warning).toContain('群置顶')
      expect(mock.calls.pinned).toEqual(['om_board_1', 'om_board_2'])
      expect(mock.calls.unpinned).toEqual(['om_board_1'])
      expect(mock.calls.deletedTopNotices).toEqual([])

      // 4. A recalled card is replaced. A failed Pin must keep the previous Pin recoverable.
      mock.setFlags({ failPatch: true, failTopNotice: true, failPin: true })
      const rolledNone = await boardService.syncBoardNow('oc_team', bot.id)
      expect(rolledNone.ok).toBe(false)
      expect(rolledNone.action).toBe('rolled')
      expect(rolledNone.pinnedMode).toBe('none')
      expect(mock.calls.unpinned).toEqual(['om_board_1'])
      expect(store.topicBoardRepo.getBoard('oc_team')?.boardMessageId).toBe('om_board_3')
      expect(store.topicBoardRepo.getBoard('oc_team')?.lastError).toContain('Pin 失败')

      mock.setFlags({ failPatch: false, failPin: false })
      const retry = await boardService.syncBoardNow('oc_team', bot.id, { ensurePin: true })
      expect(retry).toMatchObject({ ok: true, action: 'patched', messageId: 'om_board_3' })
      expect(mock.calls.sentCards).toHaveLength(3)
      expect(mock.calls.pinned.at(-1)).toBe('om_board_3')
      expect(mock.calls.unpinned).toEqual(['om_board_1', 'om_board_2'])
      expect(retry.board?.lastError).toBeUndefined()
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

    const coordMock = createMockBoardTransport({ larkAppId: coord.larkAppId })
    const workerMock = createMockBoardTransport({ larkAppId: worker.larkAppId })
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
      expect(coordMock.calls.pinned).toEqual([res.messageId])
      expect(workerMock.calls.pinned).toEqual([])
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

      // Topic creator reopens topic -> status=active, closedAtMs cleared, no execution yet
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
      expect(reopened?.statusReactionId).toBeUndefined()
      expect(mock.calls.addedReactions.at(-1)?.emoji).toBe('DONE')
      expect(mock.calls.removedReactions.at(-1)?.messageId).toBe('om_root_1')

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

  it('migrates an existing tab without a Pin refresh, renews it and never replaces a removed tab', async () => {
    const store = new LarkBridgeStore(createTempDir())
    const bot = store.upsertBot(makeBot({ topicBoardEnabled: false }))
    const chatId = 'oc_team'
    const group = { botId: bot.id, chatId, enabled: true, topicBoardEnabled: 'off' as const, topicChatTabEnabled: 'on' as const }
    store.upsertGroup(group)
    const ctx = makeMockCtx()
    const origin = 'https://workmate.example.com'
    const viewer = new TopicBoardViewerService(store)
    let nowMs = Date.now()
    let advertisedOrigin = ''
    let connected = false
    const oldUrl = viewer.buildBoardUrl(origin, chatId, { nowMs })!
    const tab = { tabId: 'old-tab', tabName: 'Task', tabType: 'url', url: oldUrl }
    const mock = createMockBoardTransport({ initialTabs: [
      { ...tab, tabId: 'other-tab', url: viewer.buildBoardUrl(origin, 'oc_other') },
      { ...tab, tabId: 'foreign', url: viewer.buildBoardUrl('https://other.example.com', chatId) },
      tab,
    ] })
    store.topicBoardRepo.upsertBoard({
      botId: bot.id, chatId, chatTabUrl: oldUrl, boardMessageId: 'om_original', pinnedMode: 'pin',
    })
    const topics = new TopicService({ ctx, store })
    const service = new TopicBoardService({
      ctx, store, topics, getTransport: () => connected ? mock.transport : undefined,
      getAdvertisedWebOrigin: () => advertisedOrigin, sessionWebUrl: () => '',
      buildPublicBoardUrl: (o, id) => viewer.buildBoardUrl(o, id, { nowMs }), now: () => nowMs,
    })
    try {
      expect(viewer.isChatBoardAccessible(chatId)).toBe(true)
      await service.maintainChatTabs()
      advertisedOrigin = origin
      await service.maintainChatTabs()
      expect(mock.transport.listChatTabs).not.toHaveBeenCalled()
      connected = true
      await Promise.all([service.maintainChatTabs('ready'), service.maintainChatTabs('ready')])
      expect(mock.calls.updatedTabs).toHaveLength(1)
      expect((await service.syncChatTab(chatId, bot.id)).action).toBe('unchanged')
      expect(mock.calls.updatedTabs).toHaveLength(1)
      expect(mock.calls.updatedTabs[0]).toMatchObject({ chatId, tabId: 'old-tab', tabName: 'Task' })
      const url = new URL(mock.calls.updatedTabs[0]!.url)
      expect(url.pathname).toBe(WORKMATE_CHAT_TASKS_PATH)
      expect(viewer.verifyTicket(chatId, url.searchParams.get('ticket')!)).toBe(true)
      expect(viewer.verifyTicket(chatId, new URL(oldUrl).searchParams.get('ticket')!)).toBe(true)
      expect(store.topicBoardRepo.getBoard(chatId)).toMatchObject({
        chatTabId: 'old-tab', chatTabUrl: url.href, pinnedMode: 'pin', boardMessageId: 'om_original',
      })
      expect(JSON.stringify(service.buildBoardCard(chatId, bot))).toContain(WORKMATE_CHAT_BOARD_PATH)
      expect(JSON.stringify(service.buildBoardCard(chatId, bot))).not.toContain(WORKMATE_CHAT_TASKS_PATH)

      nowMs += 25 * 86_400_000
      await service.maintainChatTabs()
      expect(mock.calls.updatedTabs).toHaveLength(2)
      expect(mock.calls.updatedTabs[1]!.url).not.toBe(url.href)
      nowMs += 25 * 86_400_000
      store.upsertGroup({ ...group, topicChatTabEnabled: 'off' })
      const reads = vi.mocked(mock.transport.listChatTabs).mock.calls.length
      await service.maintainChatTabs()
      expect(mock.transport.listChatTabs).toHaveBeenCalledTimes(reads)
      store.upsertGroup(group)
      mock.tabs.pop()
      nowMs += 86_400_000
      await service.maintainChatTabs()
      expect(mock.calls.updatedTabs).toHaveLength(2)
      expect(mock.calls).toMatchObject({
        createdTabs: [], deletedTabs: [], sentCards: [], patchedCards: [],
        pinned: [], unpinned: [], topNotices: [], deletedTopNotices: [],
      })
    } finally { service.dispose(); topics.dispose(); store.close() }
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
      expect(created.url).toContain('/workmate/tasks?chat=oc_team&ticket=')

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

describe('Chat Tab maintenance with multiple partners', () => {
  const chatId = 'oc_team'
  const origin = 'https://workmate.example.com'
  const day = 86_400_000
  let cleanup: (() => void) | undefined
  afterEach(() => { cleanup?.(); cleanup = undefined })

  function setup({ pin = true, team = false } = {}) {
    const store = new LarkBridgeStore(createTempDir())
    const ctx = makeMockCtx()
    const viewer = new TopicBoardViewerService(store)
    let now = Date.now()
    const a = store.upsertBot(makeBot())
    const b = store.upsertBot(makeBot({ id: 'peer', name: 'Peer', larkAppId: 'cli_peer', topicChatTabEnabled: true }))
    const setTab = (bot: LarkBotConfig, enabled: boolean) => store.upsertGroup({
      botId: bot.id, chatId, enabled: true, topicChatTabEnabled: enabled ? 'on' : 'off',
      topicBoardEnabled: bot.id === a.id && pin ? 'on' : 'off',
    })
    setTab(a, false)
    setTab(b, true)
    for (const bot of [a, b]) {
      store.mergeDiscoveredChats(bot.id, [{
        botId: bot.id, botName: bot.name, larkAppId: bot.larkAppId, chatId, name: 'Demo',
      }])
    }
    if (team) {
      store.collabTeamRepo.upsertTeam({
        id: 'team', name: 'Demo', coordinatorMemberId: a.id,
        members: [a, b].map(({ id }) => ({ memberId: id, botId: id, roleName: id, roleSummary: 'Test' })),
      })
      store.collabTeamRepo.upsertBinding({ chatId, teamId: 'team', enabled: true, coordinatorMemberId: a.id })
    }
    const repo = store.topicBoardRepo
    if (pin) {
      repo.updateBoardMessage(chatId, {
        botId: a.id, boardMessageId: 'om_original', senderAppId: a.larkAppId, boardCreatedAtMs: now, pinnedMode: 'pin',
      })
      repo.trackPin(chatId, 'om_original', a.id)
    }
    const url = viewer.buildBoardUrl(origin, chatId, { nowMs: now })!
    const tab = { tabId: 'old-tab', tabName: 'Task', tabType: 'url', url }
    repo.updateBoardTab(chatId, { botId: b.id, chatTabId: tab.tabId, chatTabUrl: url })
    const primary = createMockBoardTransport({ larkAppId: a.larkAppId, initialTabs: [tab] })
    const peer = createMockBoardTransport({ larkAppId: b.larkAppId, initialTabs: [tab] })
    const transports = new Map([[a.id, primary.transport], [b.id, peer.transport]])
    for (const [botId, transport] of transports) Object.assign(transport.state, { botId, connected: true })
    const getTransport = (id: string) => transports.get(id)
    const topics = new TopicService({ ctx, store, getTransport })
    const service = new TopicBoardService({
      ctx, store, topics, getTransport, now: () => now,
      getAdvertisedWebOrigin: () => origin, sessionWebUrl: () => '',
      buildPublicBoardUrl: (o, id) => viewer.buildBoardUrl(o, id, { nowMs: now }),
    })
    cleanup = () => { service.dispose(); topics.dispose(); store.close() }
    const advance = (days: number) => { now += days * day }
    const valid = () => viewer.verifyTicket(chatId, new URL(peer.tabs[0]!.url!).searchParams.get('ticket')!, now)
    return { ctx, store, repo, topics, a, b, setTab, primary, peer, transports, service, tab, advance, valid }
  }

  it('migrates and renews with the Tab partner across automatic and manual cycles without taking the Pin', async () => {
    const { service, repo, a, b, primary, peer, tab, advance, valid } = setup()
    const original = repo.getBoard(chatId)!
    expect(original.botId).toBe(a.id)
    await service.maintainChatTabs('ready')
    expect(peer.calls.updatedTabs).toHaveLength(1)
    expect(new URL(peer.tabs[0]!.url!).pathname).toBe(WORKMATE_CHAT_TASKS_PATH)
    advance(25)
    await service.maintainChatTabs()
    advance(6)
    expect(valid()).toBe(true)
    expect(peer.calls.updatedTabs).toHaveLength(2)
    advance(19)
    expect(await service.syncChatTab(chatId, b.id)).toMatchObject({ action: 'updated', tabId: tab.tabId })
    advance(25)
    await service.maintainChatTabs()
    advance(6)
    expect(valid()).toBe(true)
    expect(peer.transport.listChatTabs).toHaveBeenCalledTimes(4)
    expect(peer.calls.updatedTabs).toHaveLength(4)
    for (const update of peer.calls.updatedTabs) {
      expect(update).toMatchObject({ chatId, tabId: tab.tabId, tabName: tab.tabName })
      expect(new URL(update.url).pathname).toBe(WORKMATE_CHAT_TASKS_PATH)
    }
    expect(primary.transport.listChatTabs).not.toHaveBeenCalled()
    for (const mock of [primary, peer]) {
      expect(mock.calls).toMatchObject({
        createdTabs: [], deletedTabs: [], sentCards: [], patchedCards: [], pinned: [],
        unpinned: [], topNotices: [], deletedTopNotices: [],
      })
    }
    expect(repo.getBoard(chatId)).toMatchObject({
      botId: a.id, boardMessageId: original.boardMessageId, boardSenderBotId: a.id,
      pinnedMode: 'pin', chatTabId: tab.tabId, chatTabUrl: peer.tabs[0]!.url,
    })
    expect(repo.boardSenderStatus(chatId, 'om_original', a.id, a.larkAppId)).toBe('verified')
    expect(repo.listPins(chatId)).toEqual([{ messageId: 'om_original', botId: a.id }])
  })

  it('uses the enabled peer for Tab maintenance inside a Pin refresh on the same group queue', async () => {
    const { service, primary, peer, a, repo } = setup({ team: true })
    expect(await service.syncBoardNow(chatId, a.id)).toMatchObject({ ok: true, action: 'patched' })
    expect(primary.calls.patchedCards).toHaveLength(1)
    expect(primary.transport.listChatTabs).not.toHaveBeenCalled()
    expect(peer.transport.listChatTabs).toHaveBeenCalledTimes(1)
    expect(peer.calls.updatedTabs).toHaveLength(1)
    expect(repo.getBoard(chatId)).toMatchObject({ botId: a.id, boardMessageId: 'om_original', pinnedMode: 'pin' })
  })

  it.each(['Pin', 'scan'])('updates the Tab once without a warning when the %s queues first', async first => {
    const { ctx, service, a, peer, repo, tab, valid } = setup({ team: true })
    const refresh = () => service.syncBoardNow(chatId, a.id)
    const scan = () => service.maintainChatTabs()
    const queued = first === 'Pin' ? [refresh(), scan()] : [scan(), refresh()]
    await Promise.all([...queued, service.maintainChatTabs('ready')])

    expect(peer.transport.listChatTabs).toHaveBeenCalledTimes(1)
    expect(peer.calls.updatedTabs).toHaveLength(1)
    expect(valid()).toBe(true)
    const board = repo.getBoard(chatId)!
    expect(board).toMatchObject({ botId: a.id, chatTabId: tab.tabId, chatTabUrl: peer.tabs[0]!.url })
    expect(board.lastError).toBeUndefined()
    expect(ctx.logger.warn).not.toHaveBeenCalled()
  })

  it('warns and records an update failure without failing the Pin refresh', async () => {
    const { ctx, service, a, peer, repo, tab } = setup()
    vi.mocked(peer.transport.updateChatTab).mockRejectedValueOnce(new Error('update denied'))
    expect(await service.syncBoardNow(chatId, a.id)).toMatchObject({ ok: true, action: 'patched' })
    expect(ctx.logger.warn).toHaveBeenCalledTimes(1)
    expect(repo.getBoard(chatId)).toMatchObject({
      chatTabId: tab.tabId, chatTabUrl: tab.url, lastError: expect.stringContaining('update denied'),
    })
  })

  it('does not redirect a Tab-only group to its coordinator with Tabs disabled', async () => {
    const { service, topics, repo, primary, peer, a, b } = setup({ pin: false, team: true })
    expect(topics.resolveOwnerBotId(chatId, b.id)).toBe(a.id)
    expect(repo.getBoard(chatId)?.botId).toBe(b.id)
    await service.maintainChatTabs()
    expect(primary.transport.listChatTabs).not.toHaveBeenCalled()
    expect(peer.transport.listChatTabs).toHaveBeenCalledTimes(1)
    expect(peer.calls.updatedTabs).toHaveLength(1)
  })

  it.each(['missing', 'disconnected', 'different app'])('skips a preferred partner whose connection is %s', async kind => {
    const { service, primary, peer, a, transports, setTab } = setup({ team: true })
    setTab(a, true)
    if (kind === 'missing') transports.delete(a.id)
    if (kind === 'disconnected') Object.assign(primary.transport.state, { connected: false })
    if (kind === 'different app') Object.assign(primary.transport.state, { larkAppId: 'cli_elsewhere' })
    await service.maintainChatTabs()
    expect(primary.transport.listChatTabs).not.toHaveBeenCalled()
    expect(primary.calls.updatedTabs).toHaveLength(0)
    expect(peer.transport.listChatTabs).toHaveBeenCalledTimes(1)
    expect(peer.calls.updatedTabs).toHaveLength(1)
  })

  it('never starts remote maintenance while both partners are off or a removal owns the group', async () => {
    const { service, primary, peer, b, setTab } = setup()
    setTab(b, false)
    await service.maintainChatTabs()
    setTab(b, true)
    const removal = service.beginRemoval(b.id, chatId)
    expect(removal).not.toBeNull()
    try { await service.maintainChatTabs('ready') } finally { removal!.release() }
    expect(primary.transport.listChatTabs).not.toHaveBeenCalled()
    expect(peer.transport.listChatTabs).not.toHaveBeenCalled()
    await service.maintainChatTabs('ready')
    expect(peer.calls.updatedTabs).toHaveLength(1)
  })

  it('allows an explicit first mount before saving the Tab preference, without enabling automatic renewal', async () => {
    const { service, repo, b, peer, primary, setTab, advance } = setup({ pin: false })
    setTab(b, false)
    repo.clearBoardTab(chatId)
    peer.tabs.length = 0
    expect(await service.syncChatTab(chatId, b.id)).toMatchObject({ ok: true, action: 'created' })
    advance(25)
    await service.maintainChatTabs()
    expect(peer.transport.listChatTabs).toHaveBeenCalledTimes(1)
    expect(peer.calls.createdTabs).toHaveLength(1)
    expect(peer.calls.updatedTabs).toHaveLength(0)
    expect(primary.transport.listChatTabs).not.toHaveBeenCalled()
  })

  it('rechecks a queued Tab refresh when the peer opts out during a Pin patch', async () => {
    const { ctx, service, a, b, peer, primary, setTab } = setup()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    vi.mocked(primary.transport.patchMessageCard).mockImplementationOnce(() => {
      entered.resolve()
      return release.promise
    })
    const patch = service.syncBoardNow(chatId, a.id)
    await Promise.race([entered.promise, patch])
    expect(primary.transport.patchMessageCard).toHaveBeenCalledTimes(1)
    const scan = service.maintainChatTabs()
    await new Promise<void>(resolve => setImmediate(resolve))
    setTab(b, false)
    release.resolve()
    await Promise.all([patch, scan])
    expect(primary.transport.listChatTabs).not.toHaveBeenCalled()
    expect(peer.transport.listChatTabs).not.toHaveBeenCalled()
    expect(ctx.logger.warn).toHaveBeenCalledTimes(1)
    setTab(b, true)
    await service.maintainChatTabs('ready')
    expect(peer.calls.updatedTabs).toHaveLength(1)
  })

  const interruptions: Array<[string, (app: ReturnType<typeof setup>) => void]> = [
    ['Tab disabled', ({ setTab, b }) => setTab(b, false)],
    ['group disabled', ({ store, b }) => store.upsertGroup({ botId: b.id, chatId, enabled: false })],
    ['bot disabled', ({ store, b }) => store.upsertBot({ ...b, enabled: false })],
    ['left group', ({ store, b }) => store.mergeDiscoveredChats(b.id, [])],
    ['unbound', ({ store, b }) => store.deleteGroup(b.id, chatId)],
    ['app changed', ({ store, b }) => store.upsertBot({ ...b, larkAppId: 'cli_replaced' })],
    ['disconnected', ({ peer }) => Object.assign(peer.transport.state, { connected: false })],
    ['connection replaced', ({ b, transports }) => {
      const replacement = createMockBoardTransport({ larkAppId: b.larkAppId })
      Object.assign(replacement.transport.state, { botId: b.id, connected: true })
      transports.set(b.id, replacement.transport)
    }],
    ['local Tab removed', ({ repo }) => repo.clearBoardTab(chatId)],
    ['remote Tab removed', ({ peer }) => { peer.tabs.length = 0 }],
    ['another Tab has the same URL', ({ peer, tab }) => { peer.tabs[0] = { ...tab, tabId: 'replacement' } }],
    ['disposed', ({ service }) => service.dispose()],
  ]

  it.each(interruptions)('abandons a pending Tab read when the target becomes invalid (%s)', async (_, interrupt) => {
    const app = setup({ pin: false })
    const { service, repo, b, primary, peer, transports } = app
    const entered = Promise.withResolvers<void>()
    const listed = Promise.withResolvers<LarkChatTab[]>()
    vi.mocked(peer.transport.listChatTabs).mockImplementationOnce(() => {
      entered.resolve()
      return listed.promise
    })
    const scan = service.maintainChatTabs()
    await Promise.race([entered.promise, scan])
    let expected: ReturnType<typeof repo.getBoard>
    try {
      expect(peer.transport.listChatTabs).toHaveBeenCalledTimes(1)
      expect(service.beginRemoval(b.id, chatId)).toBeNull()
      interrupt(app)
      expected = repo.getBoard(chatId)
    } finally {
      listed.resolve([...peer.tabs])
      await scan
    }
    expect(primary.transport.listChatTabs).not.toHaveBeenCalled()
    for (const mock of [primary, peer]) {
      expect(mock.calls).toMatchObject({ updatedTabs: [], createdTabs: [], deletedTabs: [] })
    }
    const current = transports.get(b.id)!
    expect(current.updateChatTab).not.toHaveBeenCalled()
    expect(current.createChatTab).not.toHaveBeenCalled()
    expect(repo.getBoard(chatId)).toEqual(expected)
  })

  it.each(['other', 'old-tab'])('keeps the original registration and retries a stale URL from %s', async tabId => {
    const { ctx, service, repo, peer, tab, valid } = setup()
    vi.mocked(peer.transport.updateChatTab).mockResolvedValueOnce({ ...tab, tabId })
    await service.maintainChatTabs()
    expect(ctx.logger.warn).toHaveBeenCalledTimes(1)
    expect(repo.getBoard(chatId)).toMatchObject({
      chatTabId: tab.tabId, chatTabUrl: tab.url, lastError: expect.stringContaining('不一致'),
    })
    expect(repo.getBoard(chatId)?.lastError).not.toContain('ticket=')
    await service.maintainChatTabs('ready')
    expect(peer.transport.updateChatTab).toHaveBeenCalledTimes(2)
    expect(peer.calls.createdTabs).toHaveLength(0)
    expect(valid()).toBe(true)
    expect(repo.getBoard(chatId)?.lastError).toBeUndefined()
  })

  it.each([true, false])('checks an empty receipt against the remote Tab (applied: %s)', async applied => {
    const { ctx, service, repo, peer, tab } = setup()
    vi.mocked(peer.transport.updateChatTab).mockImplementationOnce(async (_, input) => {
      if (applied) peer.tabs[0] = { ...tab, url: input.url }
      return undefined
    })
    await service.maintainChatTabs()
    expect(peer.transport.listChatTabs).toHaveBeenCalledTimes(2)
    expect(peer.transport.updateChatTab).toHaveBeenCalledTimes(1)
    expect(repo.getBoard(chatId)?.chatTabUrl).toBe(peer.tabs[0]!.url)
    expect(Boolean(repo.getBoard(chatId)?.lastError)).toBe(!applied)
    expect(ctx.logger.warn).toHaveBeenCalledTimes(applied ? 0 : 1)
  })

  it('preserves a new link on the same Tab during a manual update read-back', async () => {
    const { service, repo, peer, tab, b } = setup()
    const newer = { chatTabId: tab.tabId, chatTabUrl: tab.url + '&new=1', lastError: 'independent error' }
    vi.mocked(peer.transport.updateChatTab).mockImplementationOnce(async (_, input) => {
      vi.mocked(peer.transport.listChatTabs).mockImplementationOnce(async () => {
        repo.updateBoardTab(chatId, { botId: b.id, ...newer })
        return [{ ...tab, url: input.url }]
      })
      return undefined
    })
    expect(await service.syncChatTab(chatId, b.id)).toMatchObject({ ok: false })
    expect(repo.getBoard(chatId)).toMatchObject(newer)
  })

  it.each(['list', 'create', 'update', 'reject', 'empty', 'mismatch'])(
    'protects a newer registration and its independent error during manual %s', async stage => {
      const { service, repo, peer, b, tab, setTab } = setup({ pin: false })
      setTab(b, false)
      const replace = () => repo.updateBoardTab(chatId, {
        botId: b.id, chatTabId: 'replacement', chatTabUrl: tab.url, lastError: 'independent error',
      })
      if (stage === 'list') {
        vi.mocked(peer.transport.listChatTabs).mockImplementationOnce(async () => {
          replace()
          return [tab]
        })
      } else if (stage === 'create') {
        repo.clearBoardTab(chatId)
        peer.tabs.length = 0
        vi.mocked(peer.transport.createChatTab).mockImplementationOnce(async (_, input) => {
          replace()
          return { ...tab, url: input.url }
        })
      } else {
        vi.mocked(peer.transport.updateChatTab).mockImplementationOnce(async (_, input) => {
          replace()
          if (stage === 'reject') throw new Error('late failure')
          if (stage === 'empty') return undefined
          return stage === 'mismatch' ? tab : { ...tab, url: input.url }
        })
      }
      expect(await service.syncChatTab(chatId, b.id)).toMatchObject({ ok: false, error: expect.stringContaining('已变更') })
      expect(repo.getBoard(chatId)).toMatchObject({
        chatTabId: 'replacement', chatTabUrl: tab.url, lastError: 'independent error',
      })
      expect(peer.transport.listChatTabs).toHaveBeenCalledTimes(1)
      if (stage === 'list') expect(peer.transport.updateChatTab).not.toHaveBeenCalled()
    },
  )

  it('warns on a failed in-flight update without overwriting a newer Tab registration', async () => {
    const { ctx, service, repo, peer, b, tab } = setup()
    vi.mocked(peer.transport.updateChatTab).mockImplementationOnce(async () => {
      repo.updateBoardTab(chatId, { botId: b.id, chatTabId: 'replacement', chatTabUrl: tab.url })
      throw new Error('late failure')
    })
    await service.maintainChatTabs()
    expect(ctx.logger.warn).toHaveBeenCalledTimes(1)
    expect(repo.getBoard(chatId)?.chatTabId).toBe('replacement')
    expect(repo.getBoard(chatId)?.lastError).toBeUndefined()
  })

  it.each(['success', 'error'])('does not restore a deleted group on a late Tab update %s', async outcome => {
    const { service, repo, store, a, b, peer, tab } = setup({ pin: false })
    const entered = Promise.withResolvers<void>()
    const receipt = Promise.withResolvers<LarkChatTab>()
    vi.mocked(peer.transport.updateChatTab).mockImplementationOnce(() => {
      entered.resolve()
      return receipt.promise
    })
    const scan = service.maintainChatTabs()
    await Promise.race([entered.promise, scan])
    expect(peer.transport.updateChatTab).toHaveBeenCalledTimes(1)
    try {
      store.deleteGroup(a.id, chatId)
      store.deleteGroup(b.id, chatId)
      expect(repo.getBoard(chatId)).toBeUndefined()
    } finally {
      if (outcome === 'error') receipt.reject(new Error('late error'))
      else receipt.resolve(tab)
      await scan
    }
    expect(repo.getBoard(chatId)).toBeUndefined()
    expect(peer.calls.createdTabs).toHaveLength(0)
  })
})

describe('TopicBoardViewer security & Console topic API routes', () => {
  it('exposes only group-scoped status counts and public fields for exceptions across tasks and Pin', async () => {
    const store = new LarkBridgeStore(createTempDir())
    const bot = store.upsertBot(makeBot({ topicBoardEnabled: true }))
    const chatId = 'oc_team'
    const group = store.upsertGroup({ botId: bot.id, chatId, enabled: true, topicChatTabEnabled: 'on' })
    const viewer = new TopicBoardViewerService(store)
    const ctx = makeMockCtx()
    const topics = new TopicService({ ctx, store })
    const board = new TopicBoardService({
      ctx, store, topics, getTransport: () => undefined, getAdvertisedWebOrigin: () => '',
      sessionWebUrl: () => '', buildPublicBoardUrl: () => undefined,
    })
    try {
      for (const status of ['failed', 'unverified'] as const) {
        store.topicRepo.upsertTopic({
          chatId, topicAnchor: status, status, title: status === 'failed' ? '检查失败项' : '复核旧话题',
          statusReason: 'private-reason', ownerBotId: bot.id, latestSessionId: 'private-session',
        })
      }
      store.topicRepo.upsertTopic({ chatId: 'oc_other', topicAnchor: 'failed', ownerBotId: bot.id, status: 'failed', title: '其他群' })
      const view = viewer.buildPublicPayload(chatId, '', { board: true })
      expect(view).toMatchObject({
        counts: { waiting: 0, active: 0, done: 0, failed: 1, unverified: 1 }, totalMatched: 2, items: [],
      })
      const list = viewer.buildPublicPayload(chatId, '', { status: 'unverified' })
      expect(list).toMatchObject({ totalMatched: 1, items: [{ title: '复核旧话题', status: 'unverified' }] })
      const pin = JSON.stringify(board.buildBoardCard(chatId, bot, group))
      expect(pin).toContain('异常 1 · 待核实 1')
      expect(pin).toContain('复核旧话题')
      expect(pin).toContain('检查失败项')
      expect(JSON.stringify([list, view, pin])).not.toMatch(/private-|其他群|statusReason/)
      const host: SlashCommandHost = {
        ctx, store, topics, runtimes: {} as RuntimeCatalog, unbindRoute: vi.fn(async () => false),
        sessionWebUrl: () => '', runTurn: vi.fn(async () => ''),
      }
      for (const args of ['failed', '异常', 'unverified', '待核实', 'all']) {
        const cards: unknown[] = []
        await handleSlashCommand(host, {
          bot, chatId, chatType: 'group', messageId: 'om_cmd', command: { name: 'tasks', args },
          routeKey: 'sample', workingDir: '/tmp', workspaceName: 'demo', reply: async () => {},
          replyCard: async card => { cards.push(card) },
        })
        const card = JSON.stringify(cards)
        expect(card).toContain('异常 1 · 待核实 1')
        expect(card.includes('检查失败项')).toBe(['failed', '异常', 'all'].includes(args))
        expect(card.includes('复核旧话题')).toBe(['unverified', '待核实', 'all'].includes(args))
        expect(card).not.toMatch(/private-|其他群|statusReason/)
      }
    } finally { board.dispose(); topics.dispose(); store.close() }
  })

  it('paginates each column separately and limits public search to visible fields in this chat', () => {
    const store = new LarkBridgeStore(createTempDir())
    const bot = store.upsertBot(makeBot({ name: '设计助手' }))
    const chatId = 'oc_team'
    store.upsertGroup({ botId: bot.id, chatId, enabled: true, topicChatTabEnabled: 'on' })
    const viewer = new TopicBoardViewerService(store)
    const now = Date.now()
    try {
      for (let i = 0; i < 135; i++) {
        const status = i < 13 ? 'waiting' : i === 13 ? 'done' : 'active'
        store.topicRepo.upsertTopic({
          chatId, topicAnchor: 'topic-' + i, ownerBotId: bot.id, status,
          title: '封面 ' + i + ' ou_private', nowMs: now + i, creatorName: '未公开姓名',
        })
      }
      store.topicRepo.updateSummary(chatId, 'topic-1', '不可公开的确认正文', now)
      store.topicRepo.upsertTopic({ chatId: 'oc_other', topicAnchor: 'topic-0', ownerBotId: bot.id, title: '另一群话题' })
      const read = (query?: string) => viewer.buildPublicPayload(chatId, '', { board: true, query })
      const board = read()
      expect(board.counts).toEqual({ waiting: 13, done: 1, active: 121 })
      expect(board.items.filter(t => t.status === 'waiting')).toHaveLength(12)
      expect(board.items[0]).toMatchObject({ status: 'waiting', title: '封面 12 [标识已隐藏]' })
      expect(board.items.at(-1)?.status).toBe('done')
      const next = viewer.buildPublicPayload(chatId, '', { board: true, offsets: { waiting: 12 } })
      expect(next.items[0]?.title).toBe('封面 0 [标识已隐藏]')
      expect(next.items.filter(t => t.status === 'active')).toEqual(board.items.filter(t => t.status === 'active'))
      const list = viewer.buildPublicPayload(chatId, '', { offsets: { list: 100 } })
      expect(list.items).toHaveLength(35)
      expect(list.items[0]?.title).toBe('封面 34 [标识已隐藏]')
      expect(list.items.at(-1)?.title).toBe('封面 0 [标识已隐藏]')
      expect(read('设计助手').totalMatched).toBe(135)
      expect(read('封面 12 ').totalMatched).toBe(11)
      for (const query of ['ou_private', '另一群话题', '未公开姓名', '不可公开的确认正文']) {
        expect(read(query)).toMatchObject({ totalMatched: 0, counts: { waiting: 0, active: 0, done: 0 }, items: [] })
      }
      expect(JSON.stringify(board)).not.toMatch(/ou_private|另一群|未公开|不可公开|topic-|summaryText|creatorName/)
    } finally { store.close() }
  })

  it('preserves ordinary field names but masks identifiers next to Chinese text on both boards', async () => {
    const store = new LarkBridgeStore(createTempDir())
    const bot = store.upsertBot(makeBot({ topicBoardEnabled: true }))
    const chatId = 'oc_team'
    store.upsertGroup({ chatId, botId: bot.id, enabled: true })
    const ctx = makeMockCtx()
    const mock = createMockBoardTransport()
    const topics = new TopicService({ ctx, store, getTransport: () => mock.transport })
    const board = new TopicBoardService({
      ctx, store, topics, getTransport: () => mock.transport, getAdvertisedWebOrigin: () => '',
      sessionWebUrl: () => '', buildPublicBoardUrl: () => undefined,
    })
    try {
      const fields = 'action_type from_user version_info session_id'
      for (const [i, title] of [fields, '检查用户ou_sample和消息om_mock'].entries()) {
        store.topicRepo.upsertTopic({ chatId, topicAnchor: 'topic-' + i, ownerBotId: bot.id, title })
      }
      const viewer = new TopicBoardViewerService(store)
      const titles = viewer.buildPublicPayload(chatId, '').items.map(item => item.title)
      expect(titles).toContain(fields)
      expect(titles).toContain('检查用户[标识已隐藏]和消息[标识已隐藏]')
      await board.syncBoardNow(chatId, bot.id)
      const card = JSON.stringify(mock.calls.sentCards[0]!.card)
      expect(card).not.toMatch(/ou_sample|om_mock/)
      expect(card).not.toContain('acti[标识')
    } finally { board.dispose(); topics.dispose(); store.close() }
  })

  it.each(['launchToken', 'ticket', 'sessionId'])('redacts quoted %s values across board display fields', key => {
    const store = new LarkBridgeStore(createTempDir())
    try {
      const raw = JSON.stringify({ session: 123, [key]: 'sample "quoted" private-marker', action_type: 'visible' })
      const nested = JSON.stringify({ detail: raw })
      const bot = store.upsertBot(makeBot({ name: '成员' + nested, topicBoardEnabled: true }))
      const chatId = 'oc_team'
      store.upsertGroup({ chatId, botId: bot.id, chatName: '示例' + nested, enabled: true })
      store.topicRepo.upsertTopic({
        chatId, topicAnchor: 'sample', ownerBotId: bot.id, title: '标题' + nested, lastActorName: '经办' + nested,
      })
      const viewer = new TopicBoardViewerService(store)
      for (const summary of [raw, nested, JSON.stringify({ detail: nested })]) {
        store.topicRepo.updateSummary(chatId, 'sample', '摘要' + summary, Date.now())
        const { chatName, items: [item] } = viewer.buildPublicPayload(chatId, '')
        expect(item).not.toHaveProperty('actorName')
        expect(item).not.toHaveProperty('summaryText')
        for (const text of [chatName, item!.title, item!.ownerName]) {
          expect(text).not.toMatch(/123|sample|quoted|private-marker/)
          expect(text).toContain('action_type')
          expect(text).toContain('visible')
        }
      }
    } finally { store.close() }
  })

  it('only links sessions owned by this group and redacts every public display field', () => {
    const store = new LarkBridgeStore(createTempDir())
    const bot = store.upsertBot(makeBot({
      name: 'Alpha ou_owner', dshSessionLinkInCard: true, sessionLinkGuestReadOnly: true,
    }))
    const chatId = 'oc_team'
    const group = { botId: bot.id, chatId, chatName: '开发 /Users/demo/private', enabled: true, topicBoardEnabled: 'on' as const }
    store.upsertGroup(group)
    const privateBot = store.upsertBot(makeBot({
      id: 'private', larkAppId: 'cli_private', sessionLinkGuestReadOnly: false,
    }))
    store.upsertGroup({ ...group, botId: privateBot.id, topicBoardEnabled: 'off' })
    const sessionViewer = new LarkSessionViewerService(makeMockCtx(), store)
    const viewer = new TopicBoardViewerService(store, () => sessionViewer)
    const origin = 'https://workmate.example.com'
    const read = () => viewer.buildPublicPayload(chatId, origin)
    try {
      for (const key of ['ok', 'cross', 'private', 'p2p', 'dream', 'missing', 'ambiguous']) {
        const sessionId = 'session-' + key
        store.topicRepo.upsertTopic({
          chatId, topicAnchor: key, ownerBotId: bot.id, latestSessionId: sessionId,
          title: key + ' https://example.com/?ticket=hidden', lastActorName: 'Sam cli_actor',
        })
        store.topicRepo.updateSummary(chatId, key, '摘要 launchToken=private-value session=another-secret', Date.now())
        if (key !== 'missing') store.upsertManagedSession({
          sessionId, botId: key === 'private' ? privateBot.id : bot.id,
          chatId: key === 'cross' ? 'oc_other' : chatId, trigger: key === 'p2p' ? 'p2p' : 'mention',
          createdAtMs: 10, lastActivityMs: 20,
        })
      }
      store.upsertBinding({
        routeKey: 'test:oc_other:om_other', botId: bot.id, larkAppId: bot.larkAppId, chatId: 'oc_other',
        chatType: 'group', workspaceName: 'ws', sessionId: 'session-ambiguous', agentPreset: 'standard',
        workingDir: '.', trigger: 'mention', createdAtMs: 10, lastActivityMs: 20,
      })
      store.db.prepare('INSERT INTO dream_sessions (bot_id, session_id, status, date_key, last_activity_ms, payload_json) VALUES (?, ?, ?, ?, ?, ?)')
        .run(bot.id, 'session-dream', 'done', '2026-01-01', 10, '{}')
      const payload = read()
      expect(payload.items.filter(t => t.sessionUrl).map(t => t.title)).toEqual([expect.stringMatching(/^ok /)])
      const url = new URL(payload.items.find(t => t.sessionUrl)!.sessionUrl!)
      expect(sessionViewer.verifyTicket('session-ok', url.searchParams.get('ticket')!)).toBe(true)
      expect(JSON.stringify(payload)).not.toMatch(/private-value|another-secret|hidden|ou_owner|cli_actor|demo\/private/)
      expect(JSON.stringify(payload)).not.toMatch(/摘要|summaryText|topicAnchor|actorName/)
      for (const invalid of ['file:///tmp/board', 'https://user@example.com', origin + '/?ticket=foo']) {
        expect(viewer.buildBoardUrl(invalid, chatId)).toBeUndefined()
        expect(viewer.buildPublicPayload(chatId, invalid).items.every(t => !t.sessionUrl)).toBe(true)
      }
      store.upsertGroup({ ...group, sessionLinkGuestReadOnly: 'off' })
      expect(read().items.every(t => !t.sessionUrl)).toBe(true)
      store.upsertGroup({ ...group, enabled: false })
      expect(viewer.isChatBoardAccessible(chatId)).toBe(false)
      store.upsertGroup(group)
      store.mergeDiscoveredChats(bot.id, [])
      expect(viewer.isChatBoardAccessible(chatId)).toBe(false)
    } finally { sessionViewer.dispose(); store.close() }
  })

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

      // Both paths require the same current, group-scoped grant, even for an authenticated Owner.
      const taskPage = (chat: string, ticket: string) =>
        base + WORKMATE_CHAT_TASKS_PATH + '?' + new URLSearchParams({ chat, ticket })
      const taskUrl = taskPage('oc_chat_a', boardTicketA)
      const response = await fetch(taskUrl)
      expect(response.status).toBe(200)
      const tasks = await response.text()
      expect(tasks).toContain('本群只读')
      expect(tasks).toContain('重构看板接口')
      expect(tasks).not.toMatch(/机密预算|launchToken|summaryText|topicAnchor|\/approvals|\/questions/)
      expect((await fetch(taskPage('oc_chat_b', boardTicketA))).status).toBe(403)
      expect((await fetch(taskPage('oc_chat_a', 'invalid'))).status).toBe(403)
      const expired = boardViewer.signTicket('oc_chat_a', { nowMs: Date.now() - 5000, ttlMs: 1000 })
      expect((await fetch(taskPage('oc_chat_a', expired))).status).toBe(403)
      expect((await fetch(taskUrl, { method: 'POST' })).status).toBe(405)
      const publicApi = base + WORKMATE_PUBLIC_CHAT_BOARD_API_PATH + '?chat=oc_chat_a&view=board'
      const headers = { 'x-workmate-board-ticket': boardTicketA }
      expect((await fetch(publicApi, { headers })).status).toBe(200)
      expect((await fetch(publicApi, { headers, method: 'POST' })).status).toBe(405)
      store.upsertGroup({ botId: bot.id, chatId: 'oc_chat_a', topicBoardEnabled: 'off', topicChatTabEnabled: 'off' })
      expect((await fetch(taskUrl)).status).toBe(403)
      expect((await fetch(publicApi, { headers })).status).toBe(403)
      store.upsertGroup({ botId: bot.id, chatId: 'oc_chat_a', topicBoardEnabled: 'on' })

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

      for (const status of ['failed', 'unverified'] as const) {
        store.topicRepo.upsertTopic({
          chatId: 'oc_chat_a', topicAnchor: status, status, title: '测试任务', ownerBotId: bot.id,
          statusReason: 'private-reason',
        })
        const query = new URLSearchParams({ chat: 'oc_chat_a', view: 'list', status })
        const guest = await fetch(base + WORKMATE_PUBLIC_CHAT_BOARD_API_PATH + '?' + query, { headers })
        expect(guest.status).toBe(200)
        const payload = await guest.json()
        expect(payload).toMatchObject({ totalMatched: 1, items: [{ status }] })
        expect(JSON.stringify(payload)).not.toMatch(/private-reason|statusReason|topicAnchor/)
        const owner = await fetch(`${base}/api/workmate/topics?chatId=oc_chat_a&status=${status}`)
        expect(await owner.json()).toMatchObject({ topics: [{ status, statusReason: 'private-reason' }] })
        const refused = await fetch(`${base}/api/workmate/topics/status`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ chatId: 'oc_chat_a', topicAnchor: 'om_a_1', status }),
        })
        expect(refused.status).toBe(400)
      }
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

    const env = loopbackCliEnv({
      WORKMATE_DATA_DIR: createTempDir(),
      WORKMATE_API_URL: apiBaseUrl,
      WORKMATE_CLI_TOKEN: 'test-cli-token',
      WORKMATE_OPERATOR_TOKEN: 'test-op-token',
    })
    const runDry = async (args: string[]) => {
      const { stdout } = await execFileAsync(process.execPath, [cliEntryPath, ...args], { env })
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

  it('enforces console_admin policy on all 4 topic write/sync routes while keeping GET /topics owner_or_cli', async () => {
    const dir = createTempDir()
    const store = new LarkBridgeStore(dir)
    const adminBot = makeBot({
      id: 'bot_admin',
      larkAppId: 'cli_admin',
      adminUsers: ['ou_human_admin'],
      adminCliControlEnabled: true,
    })
    const plainBot = makeBot({
      id: 'bot_plain',
      larkAppId: 'cli_plain',
      adminUsers: ['ou_human_admin'],
      adminCliControlEnabled: false,
    })
    store.upsertBot(adminBot)
    store.upsertBot(plainBot)
    store.upsertGroup({ botId: adminBot.id, chatId: 'oc_team', chatName: '开发群', enabled: true })
    store.topicRepo.upsertTopic({
      chatId: 'oc_team',
      topicAnchor: 'om_t_1',
      rootMessageId: 'om_t_1',
      ownerBotId: adminBot.id,
      title: '原始标题',
      status: 'active',
      nowMs: Date.now(),
    })

    const ctx = makeMockCtx()
    const mockTransport = createMockBoardTransport({ larkAppId: adminBot.larkAppId })
    const topicService = new TopicService({ ctx, store, getTransport: () => mockTransport.transport })
    const viewer = new TopicBoardViewerService(store)
    const boardService = new TopicBoardService({
      ctx,
      store,
      topics: topicService,
      getTransport: () => mockTransport.transport,
      getAdvertisedWebOrigin: () => 'https://workmate.example.com',
      sessionWebUrl: (sid) => `https://workmate.example.com/#session=${sid}`,
      buildPublicBoardUrl: (o, cid) => viewer.buildBoardUrl(o, cid),
    })

    const executingTurns = new Map<string, ExecutingTurnContext>([
      [
        'sess_plain',
        {
          botId: plainBot.id,
          larkAppId: plainBot.larkAppId,
          chatId: 'oc_team',
          chatType: 'group',
          trigger: 'mention',
          senderOpenId: 'ou_human_admin',
          senderType: 'user',
          batchAllHuman: true,
          batchSenderOpenIds: ['ou_human_admin'],
          routeKey: `${plainBot.larkAppId}:oc_team:om_1`,
          messageId: 'om_1',
          replyMode: 'new-topic',
          replyInThread: true,
        },
      ],
      [
        'sess_admin',
        {
          botId: adminBot.id,
          larkAppId: adminBot.larkAppId,
          chatId: 'oc_team',
          chatType: 'group',
          trigger: 'mention',
          senderOpenId: 'ou_human_admin',
          senderType: 'user',
          batchAllHuman: true,
          batchSenderOpenIds: ['ou_human_admin'],
          routeKey: `${adminBot.larkAppId}:oc_team:om_2`,
          messageId: 'om_2',
          replyMode: 'new-topic',
          replyInThread: true,
        },
      ],
    ])

    const fakeManager = {
      store,
      topics: topicService,
      topicBoard: boardService,
      inbound: {
        getExecutingTurnContext: (sid: string) => executingTurns.get(sid),
      },
      resolveCliSessionIdentity: (raw?: string) => ({
        ...(raw?.trim() ? { canonicalSessionId: raw.trim() } : {}),
        provided: Boolean(raw?.trim()),
        unresolved: false,
        ...(raw?.trim() ? { rawSessionId: raw.trim() } : {}),
      }),
      sessionWebUrl: (sid: string) => `https://workmate.example.com/#session=${sid}`,
      unbindTopicSession: vi.fn(async () => {}),
      recordApiTiming: vi.fn(),
    } as unknown as LarkBridgeManager

    const writeCases = [
      {
        path: '/topics/rename',
        body: { chatId: 'oc_team', topicAnchor: 'om_t_1', title: '新标题' },
      },
      {
        path: '/topics/status',
        body: { chatId: 'oc_team', topicAnchor: 'om_t_1', status: 'done' },
      },
      {
        path: `/groups/${adminBot.id}/oc_team/topic-board/sync`,
        body: { action: 'sync' },
      },
      {
        path: `/groups/${adminBot.id}/oc_team/topic-tab/sync`,
        body: { action: 'sync' },
      },
    ] as const

    try {
      // Plain CLI session: GET /topics allowed (200), all 4 write/sync routes denied (403)
      const readRes = await dispatchLarkApiRequest(ctx, fakeManager, {
        method: 'GET',
        path: '/topics',
        isCliAuthenticated: true,
        principalKind: 'cli',
        sessionId: 'sess_plain',
      })
      expect(readRes.status).toBe(200)

      for (const tc of writeCases) {
        const deniedNoSession = await dispatchLarkApiRequest(ctx, fakeManager, {
          method: 'POST',
          path: tc.path,
          body: tc.body,
          isCliAuthenticated: true,
          principalKind: 'cli',
        })
        expect(deniedNoSession.status).toBe(403)

        const deniedPlainBot = await dispatchLarkApiRequest(ctx, fakeManager, {
          method: 'POST',
          path: tc.path,
          body: tc.body,
          isCliAuthenticated: true,
          principalKind: 'cli',
          sessionId: 'sess_plain',
        })
        expect(deniedPlainBot.status).toBe(403)
      }

      // Owner Web, pure Host Operator, and authorized Admin CLI session all succeed (200)
      for (const caller of [
        { isCliAuthenticated: false, isOperatorAuthenticated: false, principalKind: 'owner' },
        { isCliAuthenticated: false, isOperatorAuthenticated: true, principalKind: 'operator' },
        {
          isCliAuthenticated: true,
          isOperatorAuthenticated: false,
          principalKind: 'cli',
          sessionId: 'sess_admin',
        },
      ]) {
        for (const tc of writeCases) {
          const res = await dispatchLarkApiRequest(ctx, fakeManager, {
            method: 'POST',
            path: tc.path,
            body: tc.body,
            ...caller,
          })
          expect(res.status).toBe(200)
        }
      }
    } finally {
      boardService.dispose()
      topicService.dispose()
      store.close()
    }
  })

  it('formats all 6 Feishu API error/degradation paths readably without [object Object] and notes tab read/write scopes', async () => {
    const dir = createTempDir()
    const store = new LarkBridgeStore(dir)
    const bot = makeBot()
    store.upsertBot(bot)
    const ctx = makeMockCtx()
    const mock = createMockBoardTransport()
    const topicService = new TopicService({ ctx, store, getTransport: () => mock.transport })
    const viewer = new TopicBoardViewerService(store)
    const boardService = new TopicBoardService({
      ctx,
      store,
      topics: topicService,
      getTransport: () => mock.transport,
      getAdvertisedWebOrigin: () => 'https://workmate.example.com',
      sessionWebUrl: (sid) => `https://workmate.example.com/session/${sid}`,
      buildPublicBoardUrl: (o, cid) => viewer.buildBoardUrl(o, cid),
    })

    try {
      // 1. Send card failure
      ;(mock.transport.sendProactiveMessage as ReturnType<typeof vi.fn>).mockRejectedValueOnce({
        code: 230002,
        msg: 'bot not in chat',
      })
      const sendFail = await boardService.syncBoardNow('oc_err', bot.id)
      expect(sendFail.ok).toBe(false)
      expect(sendFail.error).not.toContain('[object Object]')
      expect(sendFail.error).toContain('230002')

      // 2. Missing top notice permission does not block Pin.
      mock.setFlags({ failTopNotice: true, failPin: false })
      const pinDegrade = await boardService.syncBoardNow('oc_err', bot.id)
      expect(pinDegrade.ok).toBe(true)
      expect(pinDegrade.pinnedMode).toBe('pin')
      expect(pinDegrade.warning).not.toContain('[object Object]')
      expect(pinDegrade.warning).toContain('99991672')

      // 3. A failed Pin is a failure even when the card was sent.
      mock.setFlags({ failTopNotice: true, failPin: true })
      const noneDegrade = await boardService.syncBoardNow('oc_err', bot.id, { forceNewCard: true })
      expect(noneDegrade.ok).toBe(false)
      expect(noneDegrade.pinnedMode).toBe('none')
      expect(noneDegrade.error).not.toContain('[object Object]')
      expect(noneDegrade.error).toContain('230027')

      // 4. unpin fails -> error formatted cleanly
      store.topicBoardRepo.updateBoardMessage('oc_err', {
        botId: bot.id,
        boardMessageId: 'om_board_pinned',
        boardCreatedAtMs: Date.now(),
        pinnedMode: 'pin',
      })
      ;(mock.transport.unpinMessage as ReturnType<typeof vi.fn>).mockRejectedValueOnce({
        code: 230027,
        msg: 'pin delete denied',
      })
      const unpinWarn = await boardService.unpinBoard('oc_err', bot.id)
      expect(unpinWarn.ok).toBe(false)
      expect(unpinWarn.error).not.toContain('[object Object]')
      expect(unpinWarn.error).toContain('230027')

      // 5. syncChatTab fails -> mentions both im:chat.tabs:read and im:chat.tabs:write_only, zero [object Object]
      mock.setFlags({ failChatTabs: true })
      const tabSyncFail = await boardService.syncChatTab('oc_err', bot.id)
      expect(tabSyncFail.ok).toBe(false)
      expect(tabSyncFail.error).not.toContain('[object Object]')
      expect(tabSyncFail.error).toContain('im:chat.tabs:read')
      expect(tabSyncFail.error).toContain('im:chat.tabs:write_only')
      expect(tabSyncFail.error).toContain('99991672')

      // 6. removeChatTab fails -> formatted cleanly
      store.topicBoardRepo.updateBoardTab('oc_err', {
        botId: bot.id,
        chatTabId: 'tab_err',
        chatTabUrl: 'https://workmate.example.com/workmate/chat-board?chat=oc_err&ticket=t',
      })
      const tabDelFail = await boardService.removeChatTab('oc_err', bot.id)
      expect(tabDelFail.ok).toBe(false)
      expect(tabDelFail.error).not.toContain('[object Object]')
      expect(tabDelFail.error).toContain('99991672')
    } finally {
      boardService.dispose()
      topicService.dispose()
      store.close()
    }
  })

  it('aligns card callback membership auth and cache key to actionBotId open_id namespace after multi-bot handover', async () => {
    const dir = createTempDir()
    const store = new LarkBridgeStore(dir)
    const coord = makeBot({
      id: 'bot_coord',
      name: 'Leader',
      larkAppId: 'cli_coord_app',
      adminUsers: ['ou_admin_coord_app'],
    })
    const worker = makeBot({
      id: 'bot_worker',
      name: 'Builder',
      larkAppId: 'cli_worker_app',
      adminUsers: ['ou_admin_worker_app'],
    })
    store.upsertBot(coord)
    store.upsertBot(worker)
    store.collabTeamRepo.upsertTeam({
      id: 'team_ns',
      name: 'NS Team',
      coordinatorMemberId: 'm_coord',
      members: [
        { memberId: 'm_coord', botId: coord.id, roleName: 'Leader', roleSummary: 'Lead' },
        { memberId: 'm_worker', botId: worker.id, roleName: 'Builder', roleSummary: 'Build' },
      ],
    })
    store.collabTeamRepo.upsertBinding({
      chatId: 'oc_ns',
      teamId: 'team_ns',
      enabled: true,
      coordinatorMemberId: 'm_coord',
    })
    store.topicRepo.upsertTopic({
      chatId: 'oc_ns',
      topicAnchor: 'om_ns_1',
      rootMessageId: 'om_ns_1',
      ownerBotId: coord.id,
      title: '跨应用命名空间鉴权测试',
      status: 'active',
      nowMs: Date.now(),
    })

    const coordMock = createMockBoardTransport({ larkAppId: coord.larkAppId })
    const workerMock = createMockBoardTransport({ larkAppId: worker.larkAppId })
    const listChatMembers = vi.fn(async (botId: string) => {
      if (botId === worker.id) return [{ openId: 'ou_alice_worker_app' }]
      if (botId === coord.id) return [{ openId: 'ou_alice_coord_app' }]
      return []
    })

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
      buildPublicBoardUrl: (o, cid) => viewer.buildBoardUrl(o, cid),
      listChatMembers,
    })

    try {
      // User clicks historical card sent by `bot_worker`; operatorOpenId is in `bot_worker`'s app namespace.
      const resWorker = await boardService.handleCardAction({
        botId: worker.id,
        larkAppId: worker.larkAppId,
        operatorOpenId: 'ou_alice_worker_app',
        chatId: 'oc_ns',
        actionValue: { kind: 'topic_board', op: 'mark_done', chatId: 'oc_ns', topicAnchor: 'om_ns_1' },
      })
      expect(resWorker?.toastType).toBe('success')
      expect(listChatMembers).toHaveBeenCalledWith(worker.id, 'oc_ns')
      expect(store.topicRepo.getTopic('oc_ns', 'om_ns_1')?.status).toBe('done')

      // Wrong-namespace openId on `bot_coord` must NOT hit `bot_worker`'s cache -> Fail-Closed!
      const crossNsDenied = await boardService.handleCardAction({
        botId: coord.id,
        larkAppId: coord.larkAppId,
        operatorOpenId: 'ou_alice_worker_app',
        chatId: 'oc_ns',
        actionValue: { kind: 'topic_board', op: 'reopen', chatId: 'oc_ns', topicAnchor: 'om_ns_1' },
      })
      expect(crossNsDenied?.toastType).toBe('error')
      expect(listChatMembers).toHaveBeenCalledWith(coord.id, 'oc_ns')

      // Valid `bot_coord` namespace openId succeeds (and hits `bot_coord:oc_ns` cache)
      const resCoord = await boardService.handleCardAction({
        botId: coord.id,
        larkAppId: coord.larkAppId,
        operatorOpenId: 'ou_alice_coord_app',
        chatId: 'oc_ns',
        actionValue: { kind: 'topic_board', op: 'reopen', chatId: 'oc_ns', topicAnchor: 'om_ns_1' },
      })
      expect(resCoord?.toastType).toBe('success')
      expect(store.topicRepo.getTopic('oc_ns', 'om_ns_1')?.status).toBe('active')
      expect(listChatMembers).toHaveBeenCalledTimes(2)
    } finally {
      boardService.dispose()
      topicService.dispose()
      store.close()
    }
  })

  it('prevents stale response overwrite and dropped tab switches in /workmate/chat-board inline client script', async () => {
    const html = renderChatBoardHtml({
      apiPath: WORKMATE_PUBLIC_CHAT_BOARD_API_PATH,
      ticket: 'tok_demo',
      initialPayload: {
        ok: true,
        chatId: 'oc_race',
        chatName: '竞态验证群',
        counts: { active: 1, waiting: 0, done: 1, failed: 3, unverified: 9 },
        totalMatched: 14,
        limit: 12,
        offsets: { active: 0, done: 0, waiting: 0 },
        items: [
          {
            title: '初始进行中',
            status: 'active',
            turnCount: 1,
            updatedAtMs: 1_700_000_000_000,
          },
        ],
      },
    })

    const bootstrapMatch = /<script id="board-bootstrap" type="application\/json">([\s\S]*?)<\/script>/.exec(
      html,
    )
    const scriptMatch = /<script id="board-bootstrap"[^>]*>[\s\S]*?<\/script>\s*<script>([\s\S]*?)<\/script>/.exec(
      html,
    )
    expect(bootstrapMatch?.[1]).toBeTruthy()
    expect(scriptMatch?.[1]).toBeTruthy()

    interface MockElement {
      tagName: string
      className: string
      type: string
      value: string
      disabled: boolean
      title: string
      href: string
      target: string
      rel: string
      style: Record<string, string>
      attrs: Record<string, string>
      children: MockElement[]
      _text: string
      onclick: (() => void) | null
      listeners: Record<string, Array<() => void>>
      textContent: string
      readonly childNodes: MockElement[]
      append(...children: MockElement[]): void
      setAttribute(k: string, v: string): void
      addEventListener(ev: string, fn: () => void): void
    }
    const makeEl = (tag: string, initialText = ''): MockElement => {
      const node: MockElement = {
        tagName: tag,
        className: '',
        type: '',
        value: '',
        disabled: false,
        title: '',
        href: '',
        target: '',
        rel: '',
        style: {},
        attrs: {},
        children: [],
        _text: initialText,
        onclick: null,
        listeners: {},
        get textContent() {
          return this._text || this.children.map((c) => c.textContent).join('')
        },
        set textContent(v: string) {
          this._text = String(v)
          this.children = []
        },
        get childNodes() {
          return this.children
        },
        append(...children: MockElement[]) { this.children.push(...children) },
        setAttribute(k: string, v: string) {
          this.attrs[k] = v
        },
        addEventListener(ev: string, fn: () => void) {
          ;(this.listeners[ev] ??= []).push(fn)
        },
      }
      return node
    }

    const elements: Record<string, MockElement> = {
      'board-bootstrap': makeEl('script', bootstrapMatch![1]!),
      'status-tabs': makeEl('div'),
      'topic-list': makeEl('section'),
      'view-board': makeEl('button'),
      'view-list': makeEl('button'),
      'detail': makeEl('dialog'),
      'detail-body': makeEl('article'),
      'close-detail': makeEl('button'),
      'stamp': makeEl('small'),
      'board-err': makeEl('div'),
      'search-input': makeEl('input'),
      'refresh-btn': makeEl('button'),
    }

    interface PendingFetch {
      readonly url: string
      readonly signal?: AbortSignal
      resolve: (payload: Record<string, unknown>) => void
    }
    const pendingFetches: PendingFetch[] = []
    const mockFetch = (url: string, init?: { signal?: AbortSignal }) =>
      new Promise<{ ok: boolean; json: () => Promise<Record<string, unknown>> }>((resolveFetch) => {
        pendingFetches.push({
          url,
          ...(init?.signal ? { signal: init.signal } : {}),
          resolve: (payload) =>
            resolveFetch({
              ok: true,
              json: async () => payload,
            }),
        })
      })

    runInNewContext(scriptMatch![1]!, {
      document: {
        getElementById: (id: string) => elements[id] ?? null,
        createElement: (tag: string) => makeEl(tag),
      },
      fetch: mockFetch,
      URLSearchParams,
      AbortController,
      Date,
      setTimeout,
      clearTimeout,
    })

    expect(elements['view-board']!.attrs['aria-pressed']).toBe('true')
    expect(elements['topic-list']!.children.map(column => column.children[0]!.textContent))
      .toEqual(['待确认0', '进行中1', '已完成1'])
    expect(elements['topic-list']!.textContent).toContain('初始进行中')
    elements['search-input']!.value = '目标'
    const exceptions = elements['status-tabs']!.children
    expect(exceptions.map(tab => tab.textContent)).toEqual(['异常3', '待核实9'])
    exceptions[1]!.onclick!()
    expect(elements['view-list']!.attrs['aria-pressed']).toBe('true')
    expect(elements['status-tabs']!.children[0]!.textContent).toBe('全部14')
    const initial = pendingFetches.shift()!
    expect(new URL(initial.url, 'https://example.com').searchParams.get('q')).toBe('目标')
    expect(initial.url).not.toContain('tok_demo')
    expect(initial.url).toContain('status=unverified')

    // Click "进行中" -> starts slow Request #1
    const activeTab = elements['status-tabs']!.children.find((c) => c.textContent.includes('进行中'))
    expect(activeTab).toBeDefined()
    activeTab!.onclick!()
    expect(pendingFetches).toHaveLength(1)
    expect(pendingFetches[0]!.url).toContain('status=active')

    // Immediately click "已完成" while Request #1 is still in flight -> NOT dropped, aborts #1, starts #2
    const doneTab = elements['status-tabs']!.children.find((c) => c.textContent.includes('已完成'))
    expect(doneTab).toBeDefined()
    doneTab!.onclick!()
    expect(pendingFetches).toHaveLength(2)
    expect(pendingFetches[0]!.signal?.aborted).toBe(true)
    expect(pendingFetches[1]!.url).toContain('status=done')

    // Request #2 resolves first with done item
    pendingFetches[1]!.resolve({
      ok: true,
      chatId: 'oc_race',
      chatName: '竞态验证群',
      counts: { active: 1, waiting: 0, done: 1 },
      totalMatched: 1,
      limit: 50,
      offsets: { list: 0 },
      items: [
        {
          topicAnchor: 'om_done',
          title: '已完成目标项',
          status: 'done',
          turnCount: 2,
          createdAtMs: 1_700_000_000_000,
          updatedAtMs: 1_700_000_000_000,
        },
      ],
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(elements['topic-list']!.textContent).toContain('已完成目标项')
    expect(elements['refresh-btn']!.disabled).toBe(false)

    // Stale Request #1 resolves LATE -> must be discarded without overwriting "已完成目标项"
    pendingFetches[0]!.resolve({
      ok: true,
      chatId: 'oc_race',
      chatName: '竞态验证群',
      counts: { active: 1, waiting: 0, done: 1 },
      totalMatched: 1,
      limit: 50,
      offsets: { list: 0 },
      items: [
        {
          topicAnchor: 'om_stale',
          title: '过期进行中数据',
          status: 'active',
          turnCount: 1,
          createdAtMs: 1_700_000_000_000,
          updatedAtMs: 1_700_000_000_000,
        },
      ],
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(elements['topic-list']!.textContent).toContain('已完成目标项')
    expect(elements['topic-list']!.textContent).not.toContain('过期进行中数据')
    const activeTabAfter = elements['status-tabs']!.children.find((c) => c.className.includes('active'))
    expect(activeTabAfter?.textContent).toContain('已完成')
    elements['view-board']!.onclick!()
    expect(pendingFetches[2]!.url).toContain('view=board')
    expect(pendingFetches[2]!.url).not.toContain('status=')
    expect(new URL(pendingFetches[2]!.url, 'https://example.com').searchParams.get('q')).toBe('目标')
  })
})
