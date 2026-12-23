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
  type LarkBotTransport,
  type LarkChatTab,
} from '@workmate/channel-lark'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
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
    createChatTab: vi.fn(async (chatId: string, input: { tabName: string; url: string; isBuiltIn?: boolean }) => {
      if (failChatTabs) throw new Error('code 99991672: lack im:chat.tabs:write_only')
      tabSeq += 1
      const tab: LarkChatTab = {
        tabId: `tab_${tabSeq}`,
        tabName: input.tabName,
        tabType: 'url',
        url: input.url,
        isBuiltIn: input.isBuiltIn,
      }
      tabs.push(tab)
      calls.createdTabs.push({ chatId, ...input, tabId: tab.tabId })
      return tab
    }),
    updateChatTab: vi.fn(
      async (chatId: string, input: { tabId: string; tabName: string; url: string; isBuiltIn?: boolean }) => {
        if (failChatTabs) throw new Error('code 99991672: lack im:chat.tabs:write_only')
        const idx = tabs.findIndex((t) => t.tabId === input.tabId)
        const next: LarkChatTab = {
          tabId: input.tabId,
          tabName: input.tabName,
          tabType: 'url',
          url: input.url,
          isBuiltIn: input.isBuiltIn,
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
      return dispatchLarkApiRequest(ctx, { store, topicBoard: board, syncBot } as unknown as LarkBridgeManager, {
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
    return { store, bot, chatId, mock, board, command, remove, syncBot, dispose }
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

  function tabFixture() {
    const store = new LarkBridgeStore(createTempDir())
    const bot = makeBot()
    store.upsertBot(bot)
    store.upsertGroup({ botId: bot.id, chatId: 'oc_team', topicBoardEnabled: 'on', topicChatTabEnabled: 'on' })
    const mock = createMockBoardTransport()
    const ctx = makeMockCtx()
    const topics = new TopicService({ ctx, store, getTransport: () => mock.transport })
    const viewer = new TopicBoardViewerService(store)
    const service = new TopicBoardService({
      ctx, store, topics, getTransport: () => mock.transport,
      getAdvertisedWebOrigin: () => 'https://workmate.example.com',
      sessionWebUrl: () => '', buildPublicBoardUrl: (origin, chat) => viewer.buildBoardUrl(origin, chat),
    })
    onTestFinished(() => { service.dispose(); topics.dispose(); store.close() })
    return { store, service, viewer, topics, mock, bot }
  }

  it.each([false, undefined])('upgrades a fresh legacy URL in place (embedded=%s) and preserves the existing Pin', async (isBuiltIn) => {
    const { store, viewer, service, mock, bot } = tabFixture()
    const url = viewer.buildBoardUrl('https://workmate.example.com', 'oc_team')!
    mock.tabs.push({ tabId: 'other', tabName: '任务看板', tabType: 'url', url: 'https://other.example.com' })
    mock.tabs.push({ tabId: 'legacy', tabName: '任务看板', tabType: 'url', url, isBuiltIn })
    store.topicBoardRepo.upsertBoard({
      chatId: 'oc_team', botId: bot.id, boardMessageId: 'kept', pinnedMode: 'pin',
      chatTabId: 'legacy', chatTabUrl: url,
    })
    expect(await service.syncChatTab('oc_team', bot.id)).toMatchObject({ ok: true, action: 'updated', tabId: 'legacy', url })
    expect(mock.calls.updatedTabs).toEqual([{ chatId: 'oc_team', tabId: 'legacy', tabName: '任务看板', url, isBuiltIn: true }])
    expect(mock.calls.createdTabs).toHaveLength(0)
    expect(await service.syncChatTab('oc_team', bot.id)).toMatchObject({ action: 'unchanged' })
    expect(mock.calls.updatedTabs).toHaveLength(1)
    expect(store.topicBoardRepo.getBoard('oc_team')).toMatchObject({ boardMessageId: 'kept', pinnedMode: 'pin' })
    await service.removeChatTab('oc_team', bot.id)
    expect(mock.tabs.map((tab) => tab.tabId)).toEqual(['other'])
  })

  it.each([true, false])('upgrades a previous origin in place (stored ID=%s) and verifies the same Tab', async (withId) => {
    const { store, service, mock, bot, viewer } = tabFixture()
    const url = viewer.buildBoardUrl('https://old.example.org', 'oc_team')!
    mock.tabs.push({ tabId: 'legacy', tabName: '任务看板', tabType: 'url', url })
    store.topicBoardRepo.upsertBoard({
      chatId: 'oc_team', botId: bot.id, chatTabId: withId ? 'legacy' : undefined, chatTabUrl: url,
    })
    expect(await service.syncChatTab('oc_team', bot.id)).toMatchObject({ ok: true, action: 'updated', tabId: 'legacy' })
    expect(mock.transport.listChatTabs).toHaveBeenCalledTimes(2)
    expect(mock.tabs).toEqual([expect.objectContaining({ tabId: 'legacy', isBuiltIn: true })])
    expect(new URL(mock.tabs[0]!.url!).origin).toBe('https://workmate.example.com')
    expect(store.topicBoardRepo.getBoard('oc_team')).toMatchObject({ chatTabId: 'legacy', chatTabUrl: mock.tabs[0]!.url })
    expect(await service.syncChatTab('oc_team', bot.id)).toMatchObject({ ok: true, action: 'unchanged' })
    expect(mock.calls.createdTabs).toHaveLength(0)
    expect(mock.calls.updatedTabs).toHaveLength(1)
  })

  it('removes only an exact URL-only legacy match after a change of origin', async () => {
    const { store, service, mock, bot, viewer } = tabFixture()
    const url = viewer.buildBoardUrl('https://old.example.org', 'oc_team')!
    const legacy = { tabId: 'legacy', tabName: '任务看板', tabType: 'url', url }
    mock.tabs.push(legacy, { ...legacy, tabId: 'changed', url: url + '-changed' }, { ...legacy, tabId: 'doc', tabType: 'doc' })
    store.topicBoardRepo.upsertBoard({ chatId: 'oc_team', botId: bot.id, chatTabUrl: url })
    expect(await service.removeChatTab('oc_team', bot.id)).toMatchObject({ ok: true })
    expect(mock.calls.deletedTabs).toEqual([{ chatId: 'oc_team', tabIds: ['legacy'] }])
    expect(mock.tabs.map(tab => tab.tabId)).toEqual(['changed', 'doc'])
    expect(store.topicBoardRepo.getBoard('oc_team')?.chatTabUrl).toBeUndefined()
  })

  it.each(['duplicate', 'current'])('stops both sync and removal on ambiguous %s URL matches', async (other) => {
    const { store, service, mock, bot, viewer } = tabFixture()
    const url = viewer.buildBoardUrl('https://old.example.org', 'oc_team')!
    const second = other === 'duplicate' ? url : viewer.buildBoardUrl('https://workmate.example.com', 'oc_team')
    mock.tabs.push(
      { tabId: 'old', tabName: '任务看板', tabType: 'url', url },
      { tabId: 'second', tabName: '任务看板', tabType: 'url', url: second },
    )
    store.topicBoardRepo.upsertBoard({ chatId: 'oc_team', botId: bot.id, chatTabUrl: url })
    for (const action of ['syncChatTab', 'removeChatTab'] as const) {
      expect(await service[action]('oc_team', bot.id)).toMatchObject({ ok: false, error: expect.stringContaining('多个') })
      expect(store.topicBoardRepo.getBoard('oc_team')?.chatTabUrl).toBe(url)
    }
    expect(mock.calls.createdTabs).toHaveLength(0)
    expect(mock.calls.updatedTabs).toHaveLength(0)
    expect(mock.calls.deletedTabs).toHaveLength(0)
  })

  it.each([
    'https://old.example.org/workmate/chat-board?chat=other',
    'https://old.example.org/other?chat=oc_team',
    'https://old.example.org/workmate/chat-board?chat=oc_team&chat=other',
    'file:///workmate/chat-board?chat=oc_team',
  ])('does not adopt an unrelated saved URL %s', async (url) => {
    const { store, service, mock, bot } = tabFixture()
    mock.tabs.push({ tabId: 'other', tabName: '任务看板', tabType: 'url', url })
    store.topicBoardRepo.upsertBoard({ chatId: 'oc_team', botId: bot.id, chatTabUrl: url })
    expect(await service.syncChatTab('oc_team', bot.id)).toMatchObject({ ok: true, action: 'created' })
    expect(mock.calls.updatedTabs).toHaveLength(0)
    expect(mock.tabs[0]?.url).toBe(url)
  })

  it('does not replace an unrelated link even when the name and a stale stored ID match', async () => {
    const { store, service, mock, bot } = tabFixture()
    mock.tabs.push({ tabId: 'unrelated', tabName: '任务看板', tabType: 'url', url: 'https://other.example.org/workmate/chat-board?chat=oc_team' })
    store.topicBoardRepo.upsertBoard({ chatId: 'oc_team', botId: bot.id, chatTabId: 'unrelated' })
    const created = await service.syncChatTab('oc_team', bot.id)
    expect(created).toMatchObject({ ok: true, action: 'created', tabId: 'tab_1' })
    expect(mock.calls.updatedTabs).toHaveLength(0)
    expect(mock.tabs[1]?.isBuiltIn).toBe(true)
    mock.tabs[1] = { ...mock.tabs[1]!, url: 'https://other.example.org/replaced' }
    await service.removeChatTab('oc_team', bot.id)
    expect(mock.calls.deletedTabs).toHaveLength(0)
  })

  it.each(['none', 'unique', 'duplicate', 'duplicate-with-id', 'wrong-id', 'wrong-url'])(
    'checks the complete first readback with %s receipt or match', async mode => {
      const { store, service, mock, bot } = tabFixture()
      vi.mocked(mock.transport.createChatTab).mockImplementationOnce(async (_chat, input) => {
        const tab = { ...input, tabId: 'first', tabType: 'url' }
        if (mode !== 'none') mock.tabs.push(mode === 'wrong-url' ? { ...tab, url: input.url + '-other' } : tab)
        if (mode.startsWith('duplicate')) mock.tabs.push({ ...tab, tabId: 'second' })
        if (mode === 'wrong-id') return { ...tab, tabId: 'different' }
        return mode === 'duplicate-with-id' ? tab : undefined
      })
      const first = await service.syncChatTab('oc_team', bot.id)
      const board = store.topicBoardRepo.getBoard('oc_team')
      expect(first.ok).toBe(mode === 'unique')
      expect(board?.chatTabId).toBe(mode === 'unique' ? 'first' : undefined)
      expect(Boolean(board?.lastSyncedAtMs)).toBe(mode === 'unique')
      expect(board?.chatTabUrl).toBeTruthy()
      if (mode !== 'unique') {
        expect((await service.syncChatTab('oc_team', bot.id)).ok).toBe(false)
        expect((await service.removeChatTab('oc_team', bot.id)).ok).toBe(false)
        expect(mock.transport.createChatTab).toHaveBeenCalledOnce()
        expect(mock.calls.deletedTabs).toHaveLength(0)
      }
    },
  )

  it('keeps the verified old ID and URL when an upgrade reads back multiple candidates', async () => {
    const { store, service, mock, bot, viewer } = tabFixture()
    const url = viewer.buildBoardUrl('https://old.example.org', 'oc_team')!
    const previous = { chatTabId: 'legacy', chatTabUrl: url, lastSyncedAtMs: 100 }
    store.topicBoardRepo.upsertBoard({ chatId: 'oc_team', botId: bot.id, ...previous })
    mock.tabs.push({ tabId: 'legacy', tabType: 'url', tabName: '任务看板', url })
    vi.mocked(mock.transport.listChatTabs).mockResolvedValueOnce([...mock.tabs]).mockImplementationOnce(async () => [
      mock.tabs[0]!, { ...mock.tabs[0]!, tabId: 'other' },
    ])
    expect(await service.syncChatTab('oc_team', bot.id)).toMatchObject({ ok: false, error: expect.stringContaining('多个') })
    expect(store.topicBoardRepo.getBoard('oc_team')).toMatchObject(previous)
  })

  it.each(['missing', 'false', 'denied', 'changed app'])('never confirms an unverifiable write on %s readback', async (fault) => {
    const { store, service, mock, bot } = tabFixture()
    const read = vi.mocked(mock.transport.listChatTabs)
    read.mockResolvedValueOnce([]).mockImplementationOnce(async () => {
      if (fault === 'denied') throw { code: 99991672 }
      if (fault === 'changed app') store.upsertBot({ ...bot, larkAppId: 'changed' })
      return [{ ...mock.tabs[0]!, isBuiltIn: fault === 'false' ? false : fault === 'missing' ? undefined : true }]
    })
    expect(await service.syncChatTab('oc_team', bot.id)).toMatchObject({ ok: false })
    expect(store.topicBoardRepo.getBoard('oc_team')?.chatTabId).toBeUndefined()
    expect(mock.calls.createdTabs).toHaveLength(1)
    if (fault !== 'changed app') {
      expect(await service.syncChatTab('oc_team', bot.id)).toMatchObject({ ok: true, action: 'unchanged' })
      expect(mock.calls.createdTabs).toHaveLength(1)
    }
  })

  it('renews expiring links with embedding enabled, skips list reads on ordinary renames and respects disable', async () => {
    const { store, service, mock, bot, viewer, topics } = tabFixture()
    const chatId = 'oc_team'
    const url = viewer.buildBoardUrl('https://workmate.example.com', chatId, { ttlMs: 60_000 })!
    mock.tabs.push({ tabId: 'legacy', tabName: '任务看板', tabType: 'url', url, isBuiltIn: false })
    store.topicBoardRepo.upsertBoard({ chatId, botId: bot.id, chatTabId: 'legacy', chatTabUrl: url })
    await service.syncBoardNow(chatId, bot.id)
    expect(mock.calls.updatedTabs[0]).toMatchObject({ tabId: 'legacy', isBuiltIn: true })
    expect(mock.tabs[0]?.url).not.toBe(url)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const reads = vi.mocked(mock.transport.listChatTabs).mock.calls.length
      store.topicRepo.upsertTopic({ chatId, topicAnchor: 'topic', ownerBotId: bot.id, title: 'old' })
      topics.renameTopic({ chatId, topicAnchor: 'topic', botId: bot.id, rawTitle: 'new' })
      await vi.advanceTimersByTimeAsync(2200)
      expect(mock.calls.patchedCards.length).toBeGreaterThan(0)
      expect(mock.transport.listChatTabs).toHaveBeenCalledTimes(reads)
      store.upsertGroup({ chatId, botId: bot.id, topicBoardEnabled: 'on', topicChatTabEnabled: 'off' })
      expect((await service.syncChatTab(chatId, bot.id)).ok).toBe(false)
      expect(mock.transport.listChatTabs).toHaveBeenCalledTimes(reads)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['replacement app', 'replacement ID', 'empty read', 'original'])(
    'checks confirmed ownership when a card refresh renews a ticket with %s', async mode => {
      const { store, service, mock, bot, topics } = tabFixture()
      const chatId = 'oc_team'
      const original = await service.syncChatTab(chatId, bot.id)
      expect(original.ok).toBe(true)
      expect((await service.syncBoardNow(chatId, bot.id)).ok).toBe(true)
      const tab = mock.tabs[0]!
      if (mode === 'replacement app') {
        store.upsertBot({ ...bot, larkAppId: 'other-app' })
        Object.assign(mock.transport.state, { larkAppId: 'other-app' })
      }
      if (mode === 'replacement ID') mock.tabs[0] = { ...tab, tabId: 'replacement' }
      if (mode === 'empty read') vi.mocked(mock.transport.listChatTabs).mockResolvedValueOnce([])
      store.rotateViewerTicketSecret()
      store.topicRepo.upsertTopic({ chatId, topicAnchor: 'topic', ownerBotId: bot.id, title: 'old' })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        topics.renameTopic({ chatId, topicAnchor: 'topic', botId: bot.id, rawTitle: 'new' })
        await vi.advanceTimersByTimeAsync(2200)
      } finally {
        vi.useRealTimers()
      }
      expect(mock.calls.patchedCards.length + mock.calls.sentCards.length).toBeGreaterThan(1)
      expect(mock.calls.createdTabs).toHaveLength(1)
      expect(mock.calls.updatedTabs).toHaveLength(mode === 'original' ? 1 : 0)
      expect(store.topicBoardRepo.tabActor(chatId)).toMatchObject({ botId: bot.id, appId: bot.larkAppId })
      expect(store.topicBoardRepo.getBoard(chatId)?.chatTabId).toBe(tab.tabId)
      if (mode !== 'original') expect(store.topicBoardRepo.getBoard(chatId)?.chatTabUrl).toBe(tab.url)
    },
  )

  it('pages each status independently and searches titles or actual owners with matching totals', () => {
    const { store, viewer, bot } = tabFixture()
    const chatId = 'oc_team'
    store.upsertBot(makeBot({ id: 'other', name: '海风', larkAppId: 'another' }))
    for (let i = 0; i < 65; i++) {
      store.topicRepo.upsertTopic({
        chatId, topicAnchor: 'work-' + i, ownerBotId: bot.id, status: 'active',
        title: '新任务 ' + i, nowMs: 2000, lastActorName: '海风',
      })
    }
    for (const status of ['waiting', 'done'] as const) {
      store.topicRepo.upsertTopic({ chatId, topicAnchor: status, ownerBotId: 'other', status, title: '旧任务 ' + status, nowMs: 10 })
    }
    store.topicRepo.upsertTopic({ chatId: 'elsewhere', topicAnchor: 'another', ownerBotId: 'other', title: '旧任务' })
    const read = (pages = {}, query?: string) => viewer.buildPublicPayload(chatId, '', { pages, query })
    const first = read()
    expect(first.counts).toEqual({ active: 65, waiting: 1, done: 1 })
    expect(first.items).toHaveLength(first.pageSize! + 2)
    expect(first.items.filter((t) => t.status !== 'active')).toHaveLength(2)
    const next = read({ active: 2, waiting: -1, done: 999 })
    expect(next.pages).toEqual({ active: 2, waiting: 1, done: 1 })
    const active = [...first.items, ...next.items].filter((t) => t.status === 'active').map((t) => t.topicAnchor)
    expect(new Set(active).size).toBe(first.pageSize! * 2)
    for (const query of ['旧任务', '海风']) {
      const result = read({}, query)
      expect(result.counts).toEqual({ active: 0, waiting: 1, done: 1 })
      expect(result.totalMatched).toBe(2)
      expect(result.items.map((t) => t.ownerName)).toEqual(['海风', '海风'])
    }
    expect(read({}, '%').totalMatched).toBe(0)
  })

  it('checks guest links in one batch and excludes private, cross-chat and dreaming sessions', () => {
    const { store, bot } = tabFixture()
    const chatId = 'oc_team'
    const sessionViewer = new LarkSessionViewerService(makeMockCtx(), store)
    onTestFinished(() => sessionViewer.dispose())
    const viewer = new TopicBoardViewerService(store, () => sessionViewer)
    store.upsertBot({ ...bot, dshSessionLinkInCard: true, sessionLinkGuestReadOnly: true })
    store.upsertBot(makeBot({ id: 'private', larkAppId: 'other', sessionLinkGuestReadOnly: false }))
    for (const key of ['ok', 'private', 'cross', 'dream', 'unknown']) {
      const sid = 'session-' + key
      store.topicRepo.upsertTopic({
        chatId, topicAnchor: key, ownerBotId: bot.id, latestSessionId: sid, title: key,
      })
      if (key !== 'unknown') store.upsertManagedSession({
        sessionId: sid, botId: key === 'private' ? 'private' : bot.id, chatId: key === 'cross' ? 'elsewhere' : chatId,
        createdAtMs: 10, lastActivityMs: 20,
      })
    }
    store.db.prepare('INSERT INTO dream_sessions (bot_id, session_id, status, date_key, last_activity_ms, payload_json) VALUES (?, ?, ?, ?, ?, ?)')
      .run(bot.id, 'session-dream', 'done', '2026-01-01', 10, '{}')
    const batch = vi.spyOn(store.runtimeRepo, 'boardSessionOwners')
    const read = () => viewer.buildPublicPayload(chatId, 'https://workmate.example.com', { pages: {} })
    expect(read().items.filter((t) => t.sessionUrl).map((t) => t.title)).toEqual(['ok'])
    expect(batch).toHaveBeenCalledTimes(1)
    store.upsertBot({ ...bot, sessionLinkGuestReadOnly: false })
    expect(read().items.every((t) => !t.sessionUrl)).toBe(true)
    expect(batch).toHaveBeenCalledTimes(1)
  })

  it('upgrades a still-valid external tab on explicit board sync without creating a second card', async () => {
    const { mock, bot, service } = tabFixture()
    expect((await service.syncChatTab('oc_team', bot.id)).ok).toBe(true)
    mock.tabs[0] = { ...mock.tabs[0]!, isBuiltIn: false }
    await service.syncBoardNow('oc_team', bot.id)
    await service.syncBoardNow('oc_team', bot.id)
    expect(mock.calls.updatedTabs).toHaveLength(1)
    expect(mock.calls.sentCards).toHaveLength(1)
    expect(mock.calls.createdTabs).toHaveLength(1)
    expect(mock.tabs[0]?.isBuiltIn).toBe(true)
  })

  it('keeps secrets out of display fields and refuses disabled or departed groups', () => {
    const { viewer, bot, store } = tabFixture()
    const chatId = 'oc_team'
    store.topicRepo.upsertTopic({
      chatId, topicAnchor: 'topic', ownerBotId: bot.id,
      title: '交付 https://example.org/path?ticket=hidden launchToken=private-value',
    })
    const item = viewer.buildPublicPayload(chatId, '').items[0]!
    expect(item.title).toContain('交付')
    expect(item.title).not.toMatch(/hidden|private-value|launchToken/)
    expect(viewer.buildBoardUrl('file:///tmp/board', chatId)).toBeUndefined()
    expect(viewer.isChatBoardAccessible(chatId)).toBe(true)
    store.mergeDiscoveredChats(bot.id, [])
    expect(viewer.isChatBoardAccessible(chatId)).toBe(false)
    store.mergeDiscoveredChats(bot.id, [{ botId: bot.id, chatId, chatName: 'fixture', botName: 'fixture', larkAppId: bot.larkAppId }])
    store.upsertGroup({ botId: bot.id, chatId, topicChatTabEnabled: 'on', enabled: false })
    expect(viewer.isChatBoardAccessible(chatId)).toBe(false)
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

      // The first mount can precede discovery, but renewal needs an active binding.
      expect((await boardService.syncChatTab('oc_team', bot.id)).ok).toBe(false)
      store.upsertGroup({ botId: bot.id, chatId: 'oc_team', topicChatTabEnabled: 'on', enabled: true })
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
      expect(htmlRes.headers.get('content-security-policy')).toContain("frame-ancestors 'self' https://*.feishu.cn")
      expect(htmlRes.headers.get('cache-control')).toBe('no-store')
      expect(htmlRes.headers.get('referrer-policy')).toBe('no-referrer')
      expect(html).not.toMatch(/<script[^>]* src=/)
      const columns = await fetch(`${base}${WORKMATE_PUBLIC_CHAT_BOARD_API_PATH}?chat=oc_chat_a&view=columns&q=前端`, {
        headers: { 'x-workmate-board-ticket': boardTicketA }, credentials: 'omit',
      })
      expect(columns.status).toBe(200)
      expect(await columns.json()).toMatchObject({ counts: { active: 0, waiting: 0, done: 0 }, totalMatched: 0, items: [] })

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
    store.upsertGroup({ botId: adminBot.id, chatId: 'oc_team', topicChatTabEnabled: 'on', enabled: true })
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
        counts: { active: 1, waiting: 0, done: 1 },
        totalMatched: 2, pageSize: 12, pages: { active: 1, waiting: 1, done: 1 },
        items: [
          {
            topicAnchor: 'om_1',
            title: '初始进行中',
            status: 'active',
            turnCount: 1,
            createdAtMs: 1_700_000_000_000,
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
      id?: string
      contains(el: unknown): boolean
      style: { setProperty(name: string, value: string): void }
      attrs: Record<string, string>
      children: MockElement[]
      _text: string
      onclick: (() => void) | null
      listeners: Record<string, Array<() => void>>
      textContent: string
      readonly childNodes: MockElement[]
      appendChild(child: MockElement): MockElement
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
        style: { setProperty() {} },
        contains: () => false,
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
        appendChild(child: MockElement) {
          this.children.push(child)
          return child
        },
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
      'board-sub': makeEl('div'),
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
        getElementById: (id: string) => elements[id] ?? Object.values(elements).flatMap((e) => e.children).find((e) => e.id === id),
        addEventListener: vi.fn(),
        createElement: (tag: string) => makeEl(tag),
      },
      fetch: mockFetch,
      URLSearchParams,
      AbortController,
      Date,
      setTimeout,
      clearTimeout,
    })

    const filters = elements['status-tabs']!.children
    const input = elements['search-input']!
    const refresh = elements['refresh-btn']!.listeners.click![0]!
    input.value = '进行中'
    refresh()
    refresh()
    expect(pendingFetches).toHaveLength(1)
    expect(pendingFetches[0]!.url).not.toContain('ticket=')
    expect(pendingFetches[0]!.url).toContain('view=columns')
    filters[2]!.onclick!()
    input.value = '已完成'
    input.listeners.input![0]!()
    expect(pendingFetches[0]!.signal?.aborted).toBe(true)
    refresh()
    expect(pendingFetches).toHaveLength(2)
    expect(pendingFetches[1]!.url).toContain('q=' + encodeURIComponent('已完成'))

    // Request #2 resolves first with done item
    pendingFetches[1]!.resolve({
      ok: true,
      chatId: 'oc_race',
      chatName: '竞态验证群',
      counts: { active: 1, waiting: 0, done: 1 },
      totalMatched: 1,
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
    const activeTabAfter = filters.find((c) => c.attrs['aria-pressed'] === 'true')
    expect(activeTabAfter?.textContent).toContain('已完成')
  })
})
