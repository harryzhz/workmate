import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { LarkBotConfigSchema, parseSlashCommand, LarkBotTransport } from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BotConnectionPool, type BotConnectionPoolHost } from '../src/bot-connection-pool.js'
import type { LarkBridgeManager } from '../src/bridge-manager.js'
import { dispatchLarkApiRequest } from '../src/http-api.js'
import { handleSlashCommand } from '../src/slash-commands.js'
import { ALL_MIGRATIONS } from '../src/storage/migrations/index.js'
import { BridgeDatabase, DB_FILENAME } from '../src/storage/database.js'
import { LarkBridgeStore } from '../src/store.js'
import { TopicBoardViewerService } from '../src/topics/topic-board-viewer.js'
import { TopicBoardService } from '../src/topics/topic-board-service.js'
import { TopicService } from '../src/topics/topic-service.js'

const chatId = 'board-fixture'
const primary = 'first'
const peer = 'second'
const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  vi.useRealTimers()
})

interface LegacyCard {
  version: 33 | 34 | 35
  changedApp: boolean
  sentAfterMigration?: boolean
}

function seedLegacyBoard(dir: string, { version, sentAfterMigration }: LegacyCard) {
  const bot = LarkBotConfigSchema.parse({
    id: primary, name: primary, larkAppId: 'app-first', larkAppSecret: 'fixture', defaultWorkingDir: dir,
  })
  const db = new BridgeDatabase(join(dir, DB_FILENAME), {
    migrations: ALL_MIGRATIONS.filter((migration) => migration.version <= version),
  })
  try {
    const now = Date.now()
    db.prepare(
      'INSERT INTO bots (id, name, lark_app_id, enabled, config_json, updated_at_ms) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(bot.id, bot.name, bot.larkAppId, JSON.stringify(bot), now)
    db.prepare(
      `INSERT INTO chat_topic_boards (chat_id, bot_id, board_message_id, board_created_at_ms, pinned_mode, updated_at_ms)
       VALUES (?, ?, 'first-legacy', ?, 'pin', ?)`,
    ).run(chatId, primary, now - 3_600_000, now)
    db.prepare(
      `INSERT INTO outbound_card_contents (message_id, bot_id, chat_id, text, updated_at_ms)
       VALUES ('first-legacy', ?, ?, 'legacy', ?)`,
    ).run(primary, chatId, now)
    if (version >= 34) {
      db.prepare("INSERT INTO chat_topic_board_pins VALUES (?, 'first-legacy', ?)").run(chatId, primary)
    }
    if (version === 35) {
      // v35 stores the same value for a migrated app guess and a real send.
      if (sentAfterMigration) {
        db.prepare('UPDATE schema_migrations SET applied_at_ms = ? WHERE version = 35').run(now - 7_200_000)
      }
      db.prepare('UPDATE chat_topic_boards SET board_sender_bot_id = ?, board_sender_app_id = ?')
        .run(primary, bot.larkAppId)
    }
  } finally {
    db.close()
  }
}

function setup(legacy?: LegacyCard) {
  const dir = mkdtempSync(join(tmpdir(), 'board-handoff-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const ctx = { logger: { warn: vi.fn(), info: vi.fn() } } as unknown as Context
  if (legacy) seedLegacyBoard(dir, legacy)
  const pins = new Set<string>(legacy ? ['first-legacy'] : [])
  const events: string[] = []
  const pinActors: string[] = []
  const unpinActors: string[] = []
  let seq = 0
  const send = vi.fn(async (id: string) => ({ messageId: id + '-' + ++seq }))
  const tabs: Array<{ tabId: string; tabType: string; url: string; tabName: string; isBuiltIn: boolean }> = []
  const listTabs = vi.fn(async () => [...tabs])
  let closeCurrent: (() => void) | undefined
  cleanups.push(() => closeCurrent?.())
  const pin = vi.fn(async (messageId: string) => {
    pins.add(messageId)
    events.push('pin ' + messageId)
  })
  const unpin = vi.fn(async (messageId: string) => {
    pins.delete(messageId)
    events.push('unpin ' + messageId)
  })
  const patch = vi.fn(async (id: string, messageId: string) => {
    const oldApp = messageId === 'first-legacy' && legacy?.changedApp
    if (oldApp || !messageId.startsWith(id + '-')) throw { code: 230027 }
  })
  const notice = vi.fn(async () => {})
  function start() {
    const store = new LarkBridgeStore(dir)
    const transports = new Map<string, LarkBotTransport>()
    const makeTransport = (id: string, larkAppId: string) => ({
      state: { botId: id, larkAppId },
      sendProactiveMessage: () => send(id),
      putChatTopNotice: notice,
      pinMessage: (messageId: string) => {
        pinActors.push(id)
        return pin(messageId)
      },
      unpinMessage: (messageId: string) => {
        unpinActors.push(id)
        return unpin(messageId)
      },
      patchMessageCard: (messageId: string) => patch(id, messageId),
      listChatTabs: listTabs,
      deleteChatTabs: async (_chat: string, ids: readonly string[]) => {
        for (const id of ids) {
          const index = tabs.findIndex(tab => tab.tabId === id)
          if (index >= 0) tabs.splice(index, 1)
        }
      },
      createChatTab: async (_chat: string, input: { tabName: string; url: string; isBuiltIn: boolean }) => {
        const tab = { ...input, tabId: 'board-tab', tabType: 'url' }
        tabs.push(tab)
        return tab
      },
    } as unknown as LarkBotTransport)
    const getTransport = vi.fn((id: string) => {
      const bot = store.getBot(id)
      if (!bot) return undefined
      const current = transports.get(id)
      if (current?.state.larkAppId === bot.larkAppId) return current
      const next = makeTransport(id, bot.larkAppId)
      transports.set(id, next)
      return next
    })
    const topics = new TopicService({ ctx, store, getTransport })
    const board = new TopicBoardService({
      ctx, store, topics, getTransport, sessionWebUrl: () => '',
      getAdvertisedWebOrigin: () => 'https://fixture.example.org',
      buildPublicBoardUrl: (origin, chat) => new TopicBoardViewerService(store).buildBoardUrl(origin, chat),
    })
    const manager = { ctx, store, topics, topicBoard: board, syncBot: vi.fn() } as unknown as LarkBridgeManager
    function bind(id: string, enabled: 'on' | 'off' = 'on') {
      store.upsertBot({ id, name: id, larkAppId: 'app-' + id, larkAppSecret: 'fixture', defaultWorkingDir: dir })
      store.upsertGroup({ botId: id, chatId, topicBoardEnabled: enabled })
    }
    function remove(kind: 'group' | 'bot', id = primary) {
      return dispatchLarkApiRequest(ctx, manager, {
        method: 'DELETE', principalKind: 'owner', isCliAuthenticated: false,
        path: kind === 'group' ? '/groups/' + id + '/' + chatId : '/bots/' + id,
      })
    }
    async function command(id: string, text = '/board') {
      const reply = vi.fn(async (_text: string) => {})
      await handleSlashCommand(manager, {
        bot: store.getBot(id)!, chatId, chatType: 'group', command: parseSlashCommand(text)!,
        messageId: 'command', routeKey: 'test:thread', workingDir: dir, workspaceName: 'demo', reply,
      })
      return reply.mock.calls[0]![0]
    }
    function close() {
      board.dispose()
      topics.dispose()
      store.close()
    }
    closeCurrent = close
    return { board, store, topics, bind, remove, command, ctx, getTransport }
  }
  function restart() {
    closeCurrent?.()
    return start()
  }
  const service = start()
  service.bind(primary)
  return { ...service, restart, send, listTabs, notice, patch, pin, unpin, pins, events, pinActors, unpinActors }
}

async function renameAndWait(app: ReturnType<typeof setup>) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  app.store.topicRepo.upsertTopic({ chatId, topicAnchor: 'topic', ownerBotId: primary, title: 'before' })
  expect(app.topics.renameTopic({ chatId, botId: primary, topicAnchor: 'topic', rawTitle: 'after' }).ok).toBe(true)
  await vi.advanceTimersByTimeAsync(2_100)
}

describe('board sender and deletion lifecycle', () => {
  it.each(['bot', 'group'] as const)('rolls once after %s handoff and keeps the original Pin until confirmation', async (kind) => {
    const app = setup()
    await app.command(primary)
    app.bind(peer)
    if (kind === 'group') {
      await app.board.syncChatTab(chatId, peer)
      expect(app.store.topicBoardRepo.getBoard(chatId)).toMatchObject({
        botId: primary, boardSenderBotId: primary,
      })
    }
    expect((await app.remove(kind)).status).toBe(200)
    expect(app.pins).toEqual(new Set(['first-1']))
    if (kind === 'group') {
      expect(app.store.topicBoardRepo.getBoard(chatId)?.chatTabId).toBeUndefined()
      expect(await app.board.syncChatTab(chatId, peer)).toMatchObject({ ok: true, action: 'created' })
      app.listTabs.mockRejectedValueOnce({ code: 230027 })
      expect((await app.board.syncChatTab(chatId, peer)).ok).toBe(false)
    }
    const next = app.restart()
    expect(next.store.topicBoardRepo.getBoard(chatId)).toMatchObject({
      botId: peer, boardSenderBotId: primary, boardMessageId: 'first-1',
    })
    app.pin.mockRejectedValueOnce({ code: 230046 })
    const roll = await next.board.syncBoardNow(chatId, peer)
    expect(roll).toMatchObject({ action: 'rolled', messageId: 'second-2', ok: false })
    expect(app.patch).not.toHaveBeenCalled()
    expect(app.pins).toEqual(new Set(['first-1']))
    const retry = app.restart()
    expect(await retry.command(peer)).toContain('已刷新原任务看板')
    expect(app.events).toEqual(['pin first-1', 'pin second-2', 'unpin first-1'])
    expect(app.pins).toEqual(new Set(['second-2']))
    expect((await retry.board.syncBoardNow(chatId, peer)).action).toBe('patched')
    app.patch.mockRejectedValueOnce({ code: 230027 })
    expect(await retry.command(peer)).toContain('230027')
    expect(app.send).toHaveBeenCalledTimes(2)
    expect(app.pins).toEqual(new Set(['second-2']))
  })

  it('rolls when a bot changes its sending application', async () => {
    const app = setup()
    await app.command(primary)
    app.store.upsertBot({ ...app.store.getBot(primary)!, larkAppId: 'replacement-app' })
    expect((await app.board.syncBoardNow(chatId, primary)).action).toBe('rolled')
    expect(app.patch).not.toHaveBeenCalled()
    expect(app.events).toEqual(['pin first-1', 'pin first-2', 'unpin first-1'])
  })

  it.each([
    ['bot', false], ['group', false], ['bot', true], ['group', true],
  ] as const)('rejects %s deletion while waiting for a send receipt (rolling=%s)', async (kind, rolling) => {
    const app = setup()
    if (kind === 'group') app.bind(peer, 'off')
    if (rolling) await app.command(primary)
    const started = Promise.withResolvers<void>()
    const receipt = Promise.withResolvers<{ messageId: string }>()
    app.send.mockImplementationOnce(() => {
      started.resolve()
      return receipt.promise
    })
    const publish = app.board.syncBoardNow(chatId, primary, { forceNewCard: rolling })
    await started.promise
    const conflict = await app.remove(kind)
    receipt.resolve({ messageId: 'first-new' })
    expect((await publish).ok).toBe(true)
    expect(conflict.status).toBe(409)
    expect(conflict.payload).toMatchObject({ error: expect.stringContaining('重试') })
    expect(app.store.getGroup(primary, chatId)).toBeDefined()
    expect(app.pins).toEqual(new Set(['first-new']))
    app.unpin.mockRejectedValueOnce({ code: 230046 })
    expect((await app.remove(kind)).status).toBe(409)
    expect(app.store.getGroup(primary, chatId)).toBeDefined()
    expect(app.store.topicBoardRepo.listPins(chatId)).toEqual([{ botId: primary, messageId: 'first-new' }])
    const retry = app.restart()
    expect((await retry.remove(kind)).status).toBe(200)
    expect(retry.store.getGroup(primary, chatId)).toBeUndefined()
    expect(retry.store.topicBoardRepo.getBoard(chatId)?.boardMessageId).toBeUndefined()
    expect(app.pins.size).toBe(0)
  })

  it('protects unbound first sends and queued operations before a board row exists', async () => {
    const app = setup()
    const send = app.board.syncBoardNow('unbound', primary)
    const queued = app.board.syncBoardNow('unbound', primary, { ensurePin: true })
    expect((await app.remove('bot')).status).toBe(409)
    expect((await send).action).toBe('created')
    expect((await queued).action).toBe('patched')
    expect((await app.remove('bot')).status).toBe(200)
    expect(app.pins.size).toBe(0)
    expect(app.store.topicBoardRepo.getBoard('unbound')).toBeUndefined()
  })

  it.each(['bot', 'group'] as const)('cancels a pending first refresh on %s deletion with only disabled peers', async (kind) => {
    const app = setup()
    app.bind(peer, 'off')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    app.board.scheduleRefresh(chatId, primary)
    expect((await app.remove(kind)).status).toBe(200)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(app.send).not.toHaveBeenCalled()
    expect(app.store.topicBoardRepo.getBoard(chatId)).toBeUndefined()
  })

  it.each(['bot', 'group'] as const)('blocks new tasks during %s cleanup and cancels deferred sends', async (kind) => {
    const app = setup()
    await app.command(primary)
    app.bind(peer, 'off')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    app.board.scheduleRefresh(chatId, primary)
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    app.unpin.mockImplementationOnce(async (messageId) => {
      started.resolve()
      await release.promise
      app.pins.delete(messageId)
    })
    const deleting = app.remove(kind)
    await started.promise
    try {
      expect(await app.command(peer)).toContain('重试')
      expect(app.store.getGroup(peer, chatId)?.topicBoardEnabled).toBe('off')
      expect((await app.board.syncBoardNow(chatId, peer)).ok).toBe(false)
      expect((await app.board.syncChatTab(chatId, peer)).ok).toBe(false)
      expect((await app.remove(kind)).status).toBe(409)
      app.board.scheduleRefresh(chatId, peer)
      expect((await app.board.syncBoardNow('other', peer)).ok).toBe(true)
    } finally {
      release.resolve()
      await deleting
    }
    expect((await deleting).status).toBe(200)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(app.send).toHaveBeenCalledTimes(2)
    expect(app.notice).toHaveBeenCalledTimes(2)
    expect(app.patch).not.toHaveBeenCalled()
    expect(app.pins).toEqual(new Set(['second-2']))
    expect(app.store.topicBoardRepo.listPins(chatId)).toEqual([])
    expect(app.store.topicBoardRepo.getBoard(chatId)?.boardMessageId).toBeUndefined()
  })
})

function setCoordinator(store: LarkBridgeStore, coordinator: string) {
  store.collabTeamRepo.upsertTeam({
    id: 'team', name: 'Test', coordinatorMemberId: coordinator,
    members: [primary, peer].map((botId) => ({ memberId: botId, botId, roleName: botId, roleSummary: 'test' })),
  })
  store.collabTeamRepo.upsertBinding({ chatId, teamId: 'team', enabled: true, coordinatorMemberId: coordinator })
}

describe('automatic board maintenance after a topic rename', () => {
  function prepare() {
    const app = setup()
    app.bind(peer)
    const topicAnchor = 'topic'
    app.store.topicRepo.upsertTopic({ chatId, topicAnchor, ownerBotId: primary, title: 'before' })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    function rename(rawTitle: string) {
      const result = app.topics.renameTopic({ chatId, topicAnchor, botId: peer, rawTitle })
      expect(result.ok).toBe(true)
      expect(app.store.topicRepo.getTopic(chatId, topicAnchor)?.title).toBe(rawTitle)
    }
    return { ...app, rename }
  }

  it.each(['on', 'inherit'] as const)('keeps all current bindings closed after /tasks unpin, including %s', async (mode) => {
    const app = prepare()
    app.store.upsertBot({ ...app.store.getBot(peer)!, topicBoardEnabled: true })
    app.store.upsertGroup({ botId: peer, chatId, topicBoardEnabled: mode, topicChatTabEnabled: 'on' })
    app.store.upsertGroup({ botId: peer, chatId: 'elsewhere', topicBoardEnabled: 'on' })
    await app.command(primary)
    app.rename('pending')
    expect(await app.command(primary, '/tasks unpin')).toContain('已关闭本群')
    expect(app.pins.size).toBe(0)
    app.rename('after closing')
    await vi.advanceTimersByTimeAsync(2_100)
    const reboot = app.restart()
    for (const actor of [primary, peer]) {
      expect(reboot.topics.renameTopic({ chatId, topicAnchor: 'topic', botId: actor, rawTitle: actor }).ok).toBe(true)
      await vi.advanceTimersByTimeAsync(2_100)
    }
    expect(app.send).toHaveBeenCalledTimes(1)
    expect(app.pins.size).toBe(0)
    expect(reboot.store.topicBoardRepo.getBoard(chatId)?.boardMessageId).toBeUndefined()
    expect(reboot.store.getBot(peer)?.topicBoardEnabled).toBe(true)
    expect(reboot.store.getGroup(peer, chatId)?.topicChatTabEnabled).toBe('on')
    expect(reboot.store.getGroup(peer, 'elsewhere')?.topicBoardEnabled).toBe('on')
    expect(await reboot.command(peer, '/tasks pin')).toContain('已加入群 Pin')
    expect(app.pins).toEqual(new Set(['second-2']))
  })

  it('stops queued updates even if unpin fails and retries only the retained ID after restart', async () => {
    const app = prepare()
    await app.command(primary)
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    app.patch.mockImplementationOnce(async () => {
      started.resolve()
      await release.promise
    })
    const previous = app.command(primary)
    await started.promise
    app.rename('queued')
    await vi.advanceTimersByTimeAsync(2_100)
    app.unpin.mockRejectedValueOnce({ code: 230046 })
    const close = app.command(primary, '/tasks unpin')
    release.resolve()
    await previous
    expect(await close).toContain('230046')
    app.rename('remain closed')
    await vi.advanceTimersByTimeAsync(2_100)
    expect(app.patch).toHaveBeenCalledTimes(1)
    expect(app.send).toHaveBeenCalledTimes(1)
    expect(app.unpin).toHaveBeenCalledTimes(1)
    expect(app.pins).toEqual(new Set(['first-1']))
    const reboot = app.restart()
    expect(reboot.store.topicBoardRepo.listPins(chatId)).toEqual([{ botId: primary, messageId: 'first-1' }])
    expect(await reboot.command(peer, '/tasks unpin')).toContain('已关闭本群')
    expect(app.pins.size).toBe(0)
  })

  it('uses the in-chat successor for handoff, both Pin repairs and final cleanup', async () => {
    const app = prepare()
    setCoordinator(app.store, primary)
    await app.command(peer)
    expect(app.pins).toEqual(new Set(['first-1']))
    app.store.mergeDiscoveredChats(primary, [])
    app.store.mergeDiscoveredChats(peer, [{ botId: peer, botName: peer, larkAppId: 'app-second', chatId, name: 'fixture' }])
    expect(app.store.isBotInChat(primary, chatId)).toBe(false)
    app.rename('coordinator departed')
    await vi.advanceTimersByTimeAsync(2_100)
    expect(app.pins).toEqual(new Set(['second-2']))
    expect(app.unpinActors).toEqual([peer])
    app.store.upsertGroup({ botId: primary, chatId, topicBoardEnabled: 'off' })
    for (const cmd of ['/board', '/tasks pin']) {
      app.pins.clear()
      expect(await app.command(peer, cmd)).toContain('已刷新原任务看板')
      expect(app.pins).toEqual(new Set(['second-2']))
      expect(app.store.getGroup(primary, chatId)?.topicBoardEnabled).toBe('off')
    }
    expect(app.patch.mock.calls).toEqual([[peer, 'second-2'], [peer, 'second-2']])
    expect(app.send.mock.calls).toEqual([[primary], [peer]])
    expect(app.pinActors).toEqual([primary, peer, peer, peer])
    expect(await app.command(peer, '/tasks unpin')).toContain('已关闭本群')
    expect(app.unpinActors).toEqual([peer, peer])
    expect(app.pins.size).toBe(0)
    expect(app.store.topicBoardRepo.listPins(chatId)).toEqual([])
  })

  it.each(['success', 'recalled'] as const)('stops using a coordinator that leaves before a %s patch receipt', async (result) => {
    const app = prepare()
    setCoordinator(app.store, primary)
    await app.command(primary)
    app.pins.clear()
    const started = Promise.withResolvers<void>()
    const receipt = Promise.withResolvers<void>()
    app.patch.mockImplementationOnce(async () => {
      started.resolve()
      await receipt.promise
      if (result === 'recalled') throw { code: 230031 }
    })
    const repair = app.command(peer)
    await started.promise
    app.store.mergeDiscoveredChats(primary, [])
    receipt.resolve()
    expect(await repair).toContain('重试')
    expect(app.send.mock.calls).toEqual([[primary]])
    expect(app.pinActors).toEqual([primary])
    expect(await app.command(peer)).toContain('已加入群 Pin')
    expect(app.pins).toEqual(new Set(['second-2']))
    expect(app.unpinActors).toEqual([peer])
  })

  it('uses a present member to close a departed sender’s card before any automatic handoff', async () => {
    const app = prepare()
    setCoordinator(app.store, primary)
    await app.command(primary)
    app.store.mergeDiscoveredChats(primary, [])
    expect(await app.command(peer, '/tasks unpin')).toContain('已关闭本群')
    expect(app.unpinActors).toEqual([peer])
    expect(app.pins.size).toBe(0)
    app.rename('after close')
    await vi.advanceTimersByTimeAsync(2_100)
    expect(app.send).toHaveBeenCalledTimes(1)
  })

  it('hands off when only a single group binding is switched off', async () => {
    const app = prepare()
    await app.command(primary)
    const response = await dispatchLarkApiRequest(app.ctx, {
      store: app.store, topicBoard: app.board, syncGroupWorkspace: vi.fn(),
    } as unknown as LarkBridgeManager, {
      method: 'PUT', path: '/groups/' + primary + '/' + chatId, body: { topicBoardEnabled: 'off' },
      principalKind: 'owner', isCliAuthenticated: false,
    })
    expect(response.status).toBe(200)
    expect(app.pins).toEqual(new Set(['first-1']))
    app.rename('peer still enabled')
    await vi.advanceTimersByTimeAsync(2_100)
    expect(app.pins).toEqual(new Set(['second-2']))
    expect(app.store.getGroup(peer, chatId)?.topicBoardEnabled).toBe('on')
  })

  it('keeps the receiver available after explicitly reopening a shared board', async () => {
    const app = prepare()
    setCoordinator(app.store, primary)
    await app.command(primary)
    await app.command(peer, '/tasks unpin')
    await app.command(peer, '/tasks pin')
    expect(app.pins).toEqual(new Set(['first-2']))
    app.store.mergeDiscoveredChats(primary, [])
    app.rename('take over after reopening')
    await vi.advanceTimersByTimeAsync(2_100)
    expect(app.pins).toEqual(new Set(['second-3']))
    expect(app.unpinActors).toEqual([primary, peer])
  })

  it('does not put a notice or Pin through a bot that left while sending the first card', async () => {
    const app = prepare()
    setCoordinator(app.store, primary)
    const started = Promise.withResolvers<void>()
    const receipt = Promise.withResolvers<{ messageId: string }>()
    app.send.mockImplementationOnce(() => {
      started.resolve()
      return receipt.promise
    })
    const create = app.command(peer)
    await started.promise
    app.store.mergeDiscoveredChats(primary, [])
    receipt.resolve({ messageId: 'first-pending' })
    expect(await create).toContain('重试')
    expect(app.notice).not.toHaveBeenCalled()
    expect(app.pin).not.toHaveBeenCalled()
    expect(await app.command(peer)).toContain('已加入群 Pin')
    expect(app.pinActors).toEqual([peer])
    expect(app.pins).toEqual(new Set(['second-1']))
  })

  it('never creates a binding for a departed coordinator on first enable', async () => {
    const app = prepare()
    setCoordinator(app.store, primary)
    app.store.mergeDiscoveredChats(primary, [])
    app.store.deleteGroup(primary, chatId)
    app.store.deleteGroup(peer, chatId)
    expect(await app.command(peer)).toContain('已加入群 Pin')
    expect(app.store.getGroup(primary, chatId)).toBeUndefined()
    expect(app.store.getGroup(peer, chatId)?.topicBoardEnabled).toBe('on')
    expect(app.send.mock.calls).toEqual([[peer]])
    expect(app.pins).toEqual(new Set(['second-1']))
  })

  it('keeps the old target on permission denial without trying another identity', async () => {
    const app = prepare()
    setCoordinator(app.store, primary)
    await app.command(primary)
    app.store.mergeDiscoveredChats(primary, [])
    app.bind('third')
    app.unpin.mockRejectedValueOnce({ code: 230046 })
    expect(await app.command(peer)).toContain('230046')
    expect(app.unpinActors).toEqual([peer])
    expect(app.pins).toEqual(new Set(['first-1', 'second-2']))
    expect(app.store.topicBoardRepo.listPins(chatId)).toHaveLength(2)
    expect(await app.command(peer)).toContain('已刷新原任务看板')
    expect(app.unpinActors).toEqual([peer, peer])
    expect(app.pins).toEqual(new Set(['second-2']))
    expect(app.send).toHaveBeenCalledTimes(2)
  })

  it('retains the Pin when every connected bot is known to have left', async () => {
    const app = prepare()
    await app.command(primary)
    app.store.mergeDiscoveredChats(primary, [])
    app.store.mergeDiscoveredChats(peer, [])
    expect(await app.command(peer, '/board')).toContain('重试')
    expect(await app.command(peer, '/tasks unpin')).toContain('重试')
    expect(app.unpin).not.toHaveBeenCalled()
    expect(app.patch).not.toHaveBeenCalled()
    expect(app.send).toHaveBeenCalledTimes(1)
    expect(app.pins).toEqual(new Set(['first-1']))
    expect(app.store.topicBoardRepo.listPins(chatId)).toHaveLength(1)
    app.store.mergeDiscoveredChats(peer, [{ botId: peer, botName: peer, larkAppId: 'app-second', chatId, name: 'fixture' }])
    expect(await app.command(peer, '/tasks unpin')).toContain('已关闭本群')
    expect(app.unpinActors).toEqual([peer])
    expect(app.pins.size).toBe(0)
  })

  it.each(['group', 'bot', 'bot with disabled peer'] as const)('selects an enabled successor after removing %s', async (kind) => {
    const app = prepare()
    await app.command(primary)
    if (kind === 'bot with disabled peer') app.bind('disabled-board', 'off')
    if (kind === 'group') {
      app.store.upsertBot({ ...app.store.getBot(primary)!, topicBoardEnabled: true })
    }
    expect((await app.remove(kind === 'group' ? 'group' : 'bot')).status).toBe(200)
    const receipt = Promise.withResolvers<void>()
    app.pin.mockImplementationOnce(async (id) => {
      await receipt.promise
      app.pins.add(id)
    })
    app.rename('after handoff')
    await vi.advanceTimersByTimeAsync(2_100)
    expect(app.send.mock.calls).toEqual([[primary], [peer]])
    expect(app.pin).toHaveBeenLastCalledWith('second-2')
    expect(app.pins).toEqual(new Set(['first-1']))
    expect(app.unpin).not.toHaveBeenCalled()
    receipt.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(app.pins).toEqual(new Set(['second-2']))
    app.rename('same card')
    await vi.advanceTimersByTimeAsync(2_100)
    expect(app.patch.mock.calls).toEqual([[peer, 'second-2']])
    expect(app.send).toHaveBeenCalledTimes(2)
    expect(app.store.topicRepo.getTopic(chatId, 'topic')?.ownerBotId).toBe(
      kind === 'group' ? primary : kind === 'bot' ? peer : 'disabled-board',
    )
  })

  it('reselects the maintainer when a queued refresh outlives its binding settings', async () => {
    const app = prepare()
    await app.command(primary)
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    app.patch.mockImplementationOnce(async () => {
      started.resolve()
      await release.promise
    })
    const previous = app.command(primary)
    await started.promise
    app.rename('queued behind a patch')
    await vi.advanceTimersByTimeAsync(2_100)
    app.store.upsertGroup({ botId: primary, chatId, topicBoardEnabled: 'off' })
    release.resolve()
    await previous
    await vi.advanceTimersByTimeAsync(0)
    expect(app.send.mock.calls).toEqual([[primary], [peer]])
    expect(app.pins).toEqual(new Set(['second-2']))
  })

  it('prefers a valid coordinator and rechecks disabled bindings before a deferred write', async () => {
    const app = prepare()
    setCoordinator(app.store, peer)
    app.rename('prefer coordinator')
    await vi.advanceTimersByTimeAsync(2_100)
    expect(app.send.mock.calls).toEqual([[peer]])
    app.rename('disabled during debounce')
    app.store.upsertGroup({ botId: peer, chatId, topicBoardEnabled: 'off' })
    await vi.advanceTimersByTimeAsync(2_100)
    expect(app.send.mock.calls).toEqual([[peer], [primary]])
    app.rename('no active maintainer')
    app.store.upsertGroup({ botId: primary, chatId, enabled: false })
    await vi.advanceTimersByTimeAsync(2_100)
    app.rename('still disabled')
    await vi.advanceTimersByTimeAsync(2_100)
    expect(app.send).toHaveBeenCalledTimes(2)
    expect(app.patch).not.toHaveBeenCalled()
  })
})

it('preserves a confirmed v35 send after upgrade, even when the first patch is denied', async () => {
  const app = setup({ version: 35, changedApp: false, sentAfterMigration: true })
  app.patch.mockRejectedValueOnce({ code: 230027 })
  expect(await app.command(primary)).toContain('230027')
  expect(app.send).not.toHaveBeenCalled()
  expect(app.pins).toEqual(new Set(['first-legacy']))
})

it('ignores a late legacy patch receipt after the message was replaced', async () => {
  const app = setup({ version: 34, changedApp: false })
  const started = Promise.withResolvers<void>()
  const receipt = Promise.withResolvers<void>()
  app.patch.mockImplementationOnce(async () => {
    started.resolve()
    await receipt.promise
  })
  const pending = app.command(primary)
  await started.promise
  app.store.topicBoardRepo.updateBoardMessage(chatId, {
    botId: primary, boardMessageId: 'replacement', boardCreatedAtMs: Date.now(), pinnedMode: 'none',
  })
  receipt.resolve()
  expect(await pending).toContain('已变更')
  expect(app.pin).not.toHaveBeenCalled()
  expect(app.store.topicBoardRepo.boardSenderStatus(chatId, 'replacement', primary, 'app-first')).toBe('unknown')
})

describe.each([33, 34, 35] as const)('v%i legacy board upgrade', (version) => {
  it('reuses the original message, persists verified identity and never rolls a confirmed permission failure', async () => {
    const app = setup({ version, changedApp: false })
    expect(await app.command(primary)).toContain('已刷新原任务看板')
    const reboot = app.restart()
    app.patch.mockRejectedValueOnce({ code: 230027 })
    expect(await reboot.command(primary, '/tasks pin')).toContain('230027')
    expect(app.send).not.toHaveBeenCalled()
    expect(app.pins).toEqual(new Set(['first-legacy']))
    reboot.store.upsertBot({ ...reboot.store.getBot(primary)!, larkAppId: 'another-app' })
    expect(await reboot.command(primary)).toContain('已加入群 Pin')
    expect(app.patch).toHaveBeenCalledTimes(2)
    expect(app.pins).toEqual(new Set(['first-1']))
  })

  it.each(['/board', '/tasks pin'])('allows one explicit %s replacement after an unverified sender rejection', async (text) => {
    const app = setup({ version, changedApp: true })
    app.patch.mockRejectedValueOnce(new Error('timeout'))
    expect(await app.command(primary, text)).toContain('timeout')
    expect((await app.board.syncBoardNow(chatId, primary)).error).toContain('230027')
    expect(app.send).not.toHaveBeenCalled()
    app.pin.mockRejectedValueOnce({ code: 230046 })
    expect(await app.command(primary, text)).toContain('230046')
    expect(app.pins).toEqual(new Set(['first-legacy']))
    expect(app.unpin).not.toHaveBeenCalled()
    const reboot = app.restart()
    expect(await reboot.command(primary, text)).toContain('已刷新原任务看板')
    expect(app.pins).toEqual(new Set(['first-1']))
    expect(app.events).toEqual(['pin first-1', 'unpin first-legacy'])
    expect(app.send).toHaveBeenCalledTimes(1)
    app.patch.mockRejectedValueOnce({ code: 230027 })
    expect(await reboot.command(primary, text)).toContain('230027')
    expect(app.send).toHaveBeenCalledTimes(1)
  })
})

describe('joined chat discovery and board membership', () => {
  const member = { code: 0, data: { items: [{ chat_id: chatId }], has_more: false } }
  const empty = { code: 0, data: { items: [], has_more: false } }

  function discovery() {
    const app = setup()
    const onChatsSynced = vi.fn()
    const pool = new BotConnectionPool({
      store: app.store, ctx: app.ctx, isDisposed: () => false, onChatsSynced,
    } as unknown as BotConnectionPoolHost)
    function connect(id = primary) {
      const config = app.store.getBot(id)!
      const transport = new LarkBotTransport(config, { onMessage() {} })
      const list = vi.fn()
      Object.defineProperty(transport, 'client', { value: { im: { chat: { list } } } })
      pool.transports.set(id, { config, transport })
      return { list, transport }
    }
    return { ...app, pool, connect, onChatsSynced, ...connect() }
  }

  it('finds a page-six member, refreshes on rename, repairs twice and clears its only Pin', async () => {
    const app = discovery()
    await app.command(primary)
    app.list.mockImplementation(async ({ params }) => {
      const page = Number(params.page_token ?? 0)
      expect(params.page_size).toBe(100)
      if (page === 5) return member
      return { code: 0, data: {
        items: Array.from({ length: 100 }, (_, i) => ({ chat_id: 'fixture-' + page + '-' + i })),
        has_more: true, page_token: String(page + 1),
      } }
    })
    expect(await app.pool.syncJoinedChats(primary)).toHaveLength(501)
    expect(app.list).toHaveBeenCalledTimes(6)
    expect(app.store.isBotInChat(primary, chatId)).toBe(true)
    await renameAndWait(app)
    expect(app.patch.mock.calls).toEqual([[primary, 'first-1']])
    for (const command of ['/board', '/tasks pin']) {
      app.pins.clear()
      expect(await app.command(primary, command)).toContain('已刷新原任务看板')
      expect(app.pins).toEqual(new Set(['first-1']))
    }
    expect(await app.command(primary, '/tasks unpin')).toContain('已关闭本群')
    expect(app.pins.size).toBe(0)
    expect(app.send).toHaveBeenCalledTimes(1)
    expect(app.store.topicBoardRepo.listPins(chatId)).toEqual([])
  })

  const unbound = 'unbound'
  const bothChats = { code: 0, data: { items: [{ chat_id: chatId }, { chat_id: unbound }], has_more: false } }

  it('rolls the board once on rename after switching from an absent app and timing out', async () => {
    const app = discovery()
    await app.command(primary)
    app.list.mockResolvedValueOnce(empty)
    await app.pool.syncJoinedChats(primary)
    expect(app.store.isBotInChat(primary, chatId)).toBe(false)

    const savedGroup = app.store.getGroup(primary, chatId)
    const savedBoard = app.store.topicBoardRepo.getBoard(chatId)
    app.store.upsertBot({ ...app.store.getBot(primary)!, larkAppId: 'replacement' })
    expect(app.store.hasSyncedChatsForBot(primary)).toBe(false)
    const next = app.connect()
    next.list.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce(member)
    await expect(app.pool.syncJoinedChats(primary)).rejects.toThrow(/同步失败/)
    expect(app.store.getGroup(primary, chatId)).toEqual(savedGroup)
    expect(app.store.topicBoardRepo.getBoard(chatId)).toEqual(savedBoard)
    expect(app.store.topicBoardRepo.listPins(chatId)).toEqual([{ botId: primary, messageId: 'first-1' }])
    expect(app.store.isBotInChat(primary, chatId)).toBe(true)

    await renameAndWait(app)
    expect(app.events).toEqual(['pin first-1', 'pin first-2', 'unpin first-1'])
    expect(app.store.topicBoardRepo.boardSenderStatus(chatId, 'first-2', primary, 'replacement')).toBe('verified')
    for (const text of ['/board', '/tasks pin']) {
      app.pins.clear()
      expect(await app.command(primary, text)).toContain('已刷新原任务看板')
      expect(app.pins).toEqual(new Set(['first-2']))
    }
    await app.pool.syncJoinedChats(primary)
    expect(app.store.hasSyncedChatsForBot(primary)).toBe(true)
    expect(await app.command(primary)).toContain('已刷新原任务看板')
    expect(app.send).toHaveBeenCalledTimes(2)
    expect(app.store.topicBoardRepo.listPins(chatId)).toEqual([{ botId: primary, messageId: 'first-2' }])
  })

  it('drops old unbound chats, honors a new empty list and ignores late old-app membership', async () => {
    const app = discovery()
    const late = Promise.withResolvers<unknown>()
    app.list.mockResolvedValueOnce(bothChats).mockReturnValueOnce(late.promise)
    await app.pool.syncJoinedChats(primary)
    expect(app.store.isBotInChat(primary, unbound)).toBe(true)
    expect(app.store.getGroup(primary, unbound)).toBeUndefined()
    const pending = app.pool.syncJoinedChats(primary)
    app.store.upsertBot({ ...app.store.getBot(primary)!, larkAppId: 'replacement' })
    expect(app.store.isBotInChat(primary, unbound)).toBe(false)
    const next = app.connect()
    next.list.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce(empty)
    await expect(app.pool.syncJoinedChats(primary)).rejects.toThrow(/同步失败/)
    expect(app.store.hasSyncedChatsForBot(primary)).toBe(false)
    expect(app.store.isBotInChat(primary, unbound)).toBe(false)
    expect(app.store.isBotInChat(primary, chatId)).toBe(true)
    await app.pool.syncJoinedChats(primary)
    late.resolve(bothChats)
    expect(await pending).toEqual([])
    expect(app.onChatsSynced).toHaveBeenCalledTimes(2)
    expect(app.store.hasSyncedChatsForBot(primary)).toBe(true)
    expect(app.store.isBotInChat(primary, chatId)).toBe(false)
    expect(app.store.isBotInChat(primary, unbound)).toBe(false)
    await renameAndWait(app)
    for (const text of ['/board', '/tasks pin']) {
      expect(await app.command(primary, text)).toContain('重试')
    }
    expect(app.send).not.toHaveBeenCalled()
    expect(app.pin).not.toHaveBeenCalled()
  })

  it.each([true, false])('retains same-app membership (%s) after edits and reconnect timeout', async (present) => {
    const app = discovery()
    app.list.mockResolvedValueOnce(present ? bothChats : empty)
    await app.pool.syncJoinedChats(primary)
    app.store.upsertBot({ ...app.store.getBot(primary)!, name: 'Renamed', larkAppSecret: 'updated-fixture' })
    app.connect().list.mockRejectedValueOnce(new Error('timeout'))
    await expect(app.pool.syncJoinedChats(primary)).rejects.toThrow(/同步失败/)
    expect(app.store.hasSyncedChatsForBot(primary)).toBe(true)
    expect(app.store.isBotInChat(primary, chatId)).toBe(present)
    expect(app.store.isBotInChat(primary, unbound)).toBe(present)
    expect(await app.command(primary)).toContain(present ? '已加入群 Pin' : '重试')
  })

  it('keeps both snapshots on a rejected application save and clears only the changed bot on retry', async () => {
    const app = discovery()
    app.bind(peer, 'off')
    app.connect(peer).list.mockResolvedValueOnce(bothChats)
    app.list.mockResolvedValueOnce(bothChats)
    await app.pool.syncJoinedChats()
    const bot = app.store.getBot(primary)!
    const replacement = { ...bot, larkAppId: 'replacement' }
    app.store.db.exec(`
      CREATE TRIGGER reject_app_change BEFORE UPDATE OF lark_app_id ON bots
      BEGIN SELECT RAISE(ABORT, 'fixture rollback'); END
    `)
    expect(() => app.store.upsertBot(replacement)).toThrow(/fixture rollback/)
    expect(app.store.getBot(primary)?.larkAppId).toBe(bot.larkAppId)
    for (const id of [primary, peer]) {
      expect(app.store.hasSyncedChatsForBot(id)).toBe(true)
      expect(app.store.isBotInChat(id, unbound)).toBe(true)
    }
    app.store.db.exec('DROP TRIGGER reject_app_change')
    app.store.upsertBot(replacement)
    expect(app.store.hasSyncedChatsForBot(primary)).toBe(false)
    expect(app.store.isBotInChat(primary, unbound)).toBe(false)
    expect(app.store.hasSyncedChatsForBot(peer)).toBe(true)
    expect(app.store.isBotInChat(peer, unbound)).toBe(true)
  })

  it('keeps cold-start status and the last complete snapshot when discovery fails', async () => {
    const app = discovery()
    app.list.mockResolvedValueOnce({ code: 230046 })
    await expect(app.pool.syncJoinedChats(primary)).rejects.toThrow()
    expect(app.store.hasSyncedChatsForBot(primary)).toBe(false)
    app.list.mockResolvedValueOnce(member)
    await app.pool.syncJoinedChats(primary)
    app.list.mockResolvedValueOnce({ code: 0, data: { items: [], has_more: true, page_token: 'next' } })
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce({ code: 0, data: { items: [], has_more: true } })
    await expect(app.pool.syncJoinedChats(primary)).rejects.toThrow()
    await expect(app.pool.syncJoinedChats(primary)).rejects.toThrow()
    expect(app.onChatsSynced).toHaveBeenCalledTimes(1)
    expect(app.store.isBotInChat(primary, chatId)).toBe(true)
    expect(await app.command(primary)).toContain('已加入群 Pin')
  })

  it('does not publish membership or mark the first sync complete on database rollback', async () => {
    const app = discovery()
    const changed = { code: 0, data: {
      items: [{ chat_id: 'uncommitted' }, { chat_id: chatId, name: 'Changed' }], has_more: false,
    } }
    app.store.db.exec(`
      CREATE TRIGGER reject_discovery BEFORE UPDATE OF chat_name ON groups
      BEGIN SELECT RAISE(ABORT, 'fixture rollback'); END
    `)
    app.list.mockResolvedValueOnce(changed).mockResolvedValueOnce(empty).mockResolvedValueOnce(changed)
    await expect(app.pool.syncJoinedChats(primary)).rejects.toThrow()
    expect(app.store.hasSyncedChatsForBot(primary)).toBe(false)
    expect(app.store.isBotInChat(primary, 'uncommitted')).toBe(false)
    await app.pool.syncJoinedChats(primary)
    await expect(app.pool.syncJoinedChats(primary)).rejects.toThrow()
    expect(app.store.isBotInChat(primary, chatId)).toBe(false)
    expect(app.store.isBotInChat(primary, 'uncommitted')).toBe(false)
    expect(app.onChatsSynced).toHaveBeenCalledTimes(1)
  })

  it('stops fetching pages after the bot switches applications', async () => {
    const app = discovery()
    const first = Promise.withResolvers<unknown>()
    app.list.mockReturnValueOnce(first.promise)
    const pending = app.pool.syncJoinedChats(primary)
    app.store.upsertBot({ ...app.store.getBot(primary)!, larkAppId: 'replacement' })
    first.resolve({ code: 0, data: { items: [], has_more: true, page_token: 'next' } })
    expect(await pending).toEqual([])
    expect(app.list).toHaveBeenCalledTimes(1)
    expect(app.onChatsSynced).not.toHaveBeenCalled()
    expect(app.store.hasSyncedChatsForBot(primary)).toBe(false)
  })

  it('rejects an interrupted transport query before it fetches another page', async () => {
    const app = discovery()
    const first = Promise.withResolvers<unknown>()
    app.list.mockReturnValueOnce(first.promise)
    const pending = app.transport.listJoinedChats()
    await app.transport.stop()
    first.resolve({ code: 0, data: { items: [], has_more: true, page_token: 'next' } })
    await expect(pending).rejects.toThrow(/失效/)
    expect(app.list).toHaveBeenCalledTimes(1)
  })

  it.each([true, false])('ignores a delayed older result when the latest membership is %s', async (present) => {
    const app = discovery()
    await app.command(primary)
    const late = Promise.withResolvers<unknown>()
    app.list.mockReturnValueOnce(late.promise).mockResolvedValueOnce(present ? member : empty)
    const older = app.pool.syncJoinedChats(primary)
    await app.pool.syncJoinedChats(primary)
    late.resolve(present ? empty : member)
    expect(await older).toEqual([])
    expect(app.onChatsSynced).toHaveBeenCalledTimes(1)
    expect(app.store.hasSyncedChatsForBot(primary)).toBe(true)
    expect(app.store.isBotInChat(primary, chatId)).toBe(present)
    app.pins.clear()
    expect(await app.command(primary, '/tasks pin')).toContain(present ? '已刷新原任务看板' : '重试')
    expect(app.pins.size).toBe(Number(present))
    expect(app.patch).toHaveBeenCalledTimes(Number(present))
    expect(app.send).toHaveBeenCalledTimes(1)
  })

  it('does not publish a superseded result while a newer request is still pending or fails', async () => {
    const app = discovery()
    app.list.mockResolvedValueOnce(member)
    await app.pool.syncJoinedChats(primary)
    const first = Promise.withResolvers<unknown>()
    const second = Promise.withResolvers<unknown>()
    app.list.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const older = app.pool.syncJoinedChats(primary)
    const newer = app.pool.syncJoinedChats(primary)
    first.resolve(empty)
    await older
    expect(app.store.isBotInChat(primary, chatId)).toBe(true)
    second.resolve({ code: 0, data: { items: [], has_more: true } })
    await expect(newer).rejects.toThrow()
    expect(app.store.isBotInChat(primary, chatId)).toBe(true)
    expect(app.onChatsSynced).toHaveBeenCalledTimes(1)
  })

  it.each(['replace', 'disable', 'remove', 'stop', 'drain'] as const)('drops a response after %s without notifying subscribers', async (action) => {
    const app = discovery()
    const late = Promise.withResolvers<unknown>()
    app.list.mockReturnValueOnce(late.promise)
    const pending = app.pool.syncJoinedChats(primary)
    if (action === 'replace') {
      app.connect().list.mockResolvedValueOnce(member)
      await app.pool.syncJoinedChats(primary)
    }
    if (action === 'disable') app.store.upsertBot({ ...app.store.getBot(primary)!, enabled: false })
    if (action === 'remove') app.pool.transports.delete(primary)
    if (action === 'stop') await app.pool.stopAll()
    if (action === 'drain') await app.pool.pauseAllInbound()
    late.resolve(empty)
    expect(await pending).toEqual([])
    expect(app.onChatsSynced).toHaveBeenCalledTimes(action === 'replace' ? 1 : 0)
    expect(app.store.hasSyncedChatsForBot(primary)).toBe(action === 'replace')
    expect(app.store.isBotInChat(primary, chatId)).toBe(true)
  })

  it('keeps bots independent when one directory lookup stalls or fails', async () => {
    const app = discovery()
    app.bind(peer)
    const other = app.connect(peer)
    const first = Promise.withResolvers<unknown>()
    app.list.mockReturnValueOnce(first.promise)
    other.list.mockResolvedValueOnce(empty).mockResolvedValueOnce(member)
    const all = app.pool.syncJoinedChats()
    await app.pool.syncJoinedChats(peer)
    first.resolve({ code: 230046 })
    await expect(all).rejects.toThrow()
    expect(app.store.hasSyncedChatsForBot(primary)).toBe(false)
    expect(app.store.isBotInChat(peer, chatId)).toBe(true)
    expect(app.onChatsSynced.mock.calls.map(([id]) => id)).toEqual([peer])
  })
})

describe('board writes during a connection change', () => {
  function switchApp(app: ReturnType<typeof setup>) {
    app.store.upsertBot({ ...app.store.getBot(primary)!, larkAppId: 'replacement' })
    app.store.mergeDiscoveredChats(primary, [{
      botId: primary, botName: primary, chatId, name: 'fixture', larkAppId: 'replacement',
    }])
  }

  function expectRetry(reply: string) {
    expect(reply).toContain('重试')
    expect(reply).not.toMatch(/已加入群 Pin|已刷新原任务看板|已清理看板消息 Pin/)
  }

  it('blocks rename, both repair commands, first send and unpin while PUT waits for profile sync', async () => {
    const app = setup()
    await app.command(primary)
    const old = app.getTransport(primary)!
    app.getTransport.mockReturnValue(old)
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const manager = {
      store: app.store,
      platform: { syncBotBaseInfo: async () => { entered.resolve(); await resume.promise } },
      syncBot: async () => { app.getTransport.mockReset() },
    } as unknown as LarkBridgeManager
    const updating = dispatchLarkApiRequest(app.ctx, manager, {
      method: 'PUT', path: '/bots/' + primary, principalKind: 'owner', isCliAuthenticated: false,
      body: { ...app.store.getBot(primary)!, name: 'Next', larkAppId: 'replacement' },
    })
    try {
      await entered.promise
      expect(app.store.getBot(primary)?.larkAppId).toBe('replacement')
      await renameAndWait(app)
      for (const text of ['/board', '/tasks pin']) expectRetry(await app.command(primary, text))
      expect((await app.board.syncBoardNow(chatId, primary, { forceNewCard: true })).ok).toBe(false)
      expectRetry(await app.command(primary, '/tasks unpin'))
      expect(app.patch).not.toHaveBeenCalled()
      expect(app.send).toHaveBeenCalledTimes(1)
      expect(app.events).toEqual(['pin first-1'])
      expect(app.store.topicBoardRepo.listPins(chatId)).toEqual([{ botId: primary, messageId: 'first-1' }])
    } finally {
      resume.resolve()
      expect((await updating).status).toBe(200)
    }
    expect(await app.command(primary, '/tasks unpin')).toContain('已清理')
    expect(app.pins.size).toBe(0)
  })

  it('does not use an unidentified connection for a first card', async () => {
    const app = setup()
    const active = app.getTransport(primary)!
    app.getTransport.mockReturnValue({ ...active, state: {} } as LarkBotTransport)
    expectRetry(await app.command(primary))
    expect(app.send).not.toHaveBeenCalled()
    expect(app.pin).not.toHaveBeenCalled()
  })

  it('rechecks the publisher when a different bot is cleaning older Pins', async () => {
    const app = setup()
    app.bind(peer, 'off')
    await app.command(primary)
    for (const id of ['earlier', 'latest']) {
      app.store.topicBoardRepo.trackPin(chatId, id, peer)
      app.pins.add(id)
    }
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    app.unpin.mockImplementationOnce(async (id) => {
      entered.resolve()
      await resume.promise
      app.pins.delete(id)
    })
    const pending = app.command(primary)
    await entered.promise
    switchApp(app)
    resume.resolve()
    expectRetry(await pending)
    expect(app.unpinActors).toEqual([peer])
    expect(app.pins).toEqual(new Set(['first-1', 'earlier']))
    expect(await app.command(primary)).toContain('已加入群 Pin')
    expect(app.pins).toEqual(new Set(['first-2']))
  })

  it('stops a board tab write when the connection changed while listing tabs', async () => {
    const app = setup()
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const old = app.getTransport(primary)!
    const create = vi.spyOn(old, 'createChatTab')
    app.listTabs.mockImplementationOnce(async () => {
      entered.resolve()
      await resume.promise
      return []
    })
    const pending = app.board.syncChatTab(chatId, primary)
    await entered.promise
    switchApp(app)
    resume.resolve()
    expect(await pending).toMatchObject({ ok: false, error: expect.stringContaining('重试') })
    expect(create).not.toHaveBeenCalled()
  })

  it.each(['patch', 'recalled', 'send', 'notice', 'same-app reconnect'] as const)(
    'stops the previous connection after a delayed %s result and retries once',
    async (phase) => {
      const app = setup()
      const entered = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      const hold = async () => { entered.resolve(); await resume.promise }
      if (phase === 'send') {
        app.send.mockImplementationOnce(async () => { await hold(); return { messageId: 'first-old' } })
      } else if (phase === 'notice') {
        app.notice.mockImplementationOnce(hold)
      } else {
        await app.command(primary)
        app.patch.mockImplementationOnce(async () => {
          await hold()
          if (phase === 'recalled') throw { code: 230031 }
        })
      }
      const old = app.getTransport(primary)!
      const pending = app.command(primary, '/tasks pin')
      await entered.promise
      const before = [app.send.mock.calls.length, app.notice.mock.calls.length, app.pin.mock.calls.length]
      if (phase === 'same-app reconnect') app.getTransport.mockReturnValue({ ...old } as LarkBotTransport)
      else switchApp(app)
      resume.resolve()
      expectRetry(await pending)
      expect([app.send.mock.calls.length, app.notice.mock.calls.length, app.pin.mock.calls.length]).toEqual(before)
      expect(app.unpin).not.toHaveBeenCalled()
      expect(await app.command(primary)).toContain('已加入群 Pin')
      const current = app.store.topicBoardRepo.getBoard(chatId)!.boardMessageId!
      expect(app.pins).toEqual(new Set([current]))
      expect(app.store.topicBoardRepo.listPins(chatId)).toEqual([{ botId: primary, messageId: current }])
      expect(app.send).toHaveBeenCalledTimes(phase === 'same-app reconnect' ? 1 : 2)
    },
  )

  it.each(['ack', 'timeout', 'denied'] as const)('accounts for an in-flight Pin %s before cleanup', async (result) => {
    const app = setup()
    await app.command(primary)
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    app.patch.mockRejectedValueOnce({ code: 230031 })
    app.notice.mockRejectedValueOnce({ code: 99991672 })
    app.pin.mockImplementationOnce(async (messageId) => {
      if (result !== 'denied') app.pins.add(messageId)
      entered.resolve()
      await resume.promise
      if (result === 'timeout') throw new Error('timeout')
      if (result === 'denied') throw { code: 230046 }
    })
    const pending = app.command(primary)
    await entered.promise
    switchApp(app)
    resume.resolve()
    expectRetry(await pending)
    expect(app.unpin).not.toHaveBeenCalled()
    const tracked = app.store.topicBoardRepo.listPins(chatId).map((target) => target.messageId)
    expect(tracked).toEqual(result === 'denied' ? ['first-1'] : ['first-2', 'first-1'])
    expect(app.store.topicBoardRepo.getBoard(chatId)?.pinnedMode).toBe(result === 'ack' ? 'pin' : 'none')
    const next = app.restart()
    expect(await next.command(primary)).toContain('已加入群 Pin')
    expect(app.pins).toEqual(new Set(['first-3']))
    expect(next.store.topicBoardRepo.listPins(chatId)).toEqual([{ botId: primary, messageId: 'first-3' }])
  })

  it.each(['ack', 'timeout'] as const)('stops a multi-Pin cleanup after a late unpin %s', async (result) => {
    const app = setup()
    await app.command(primary)
    app.pins.add('earlier')
    app.store.topicBoardRepo.trackPin(chatId, 'earlier', primary)
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    app.unpin.mockImplementationOnce(async (id) => {
      entered.resolve()
      await resume.promise
      if (result === 'timeout') throw new Error('timeout')
      app.pins.delete(id)
    })
    const pending = app.command(primary, '/tasks unpin')
    await entered.promise
    switchApp(app)
    resume.resolve()
    expectRetry(await pending)
    expect(app.unpin.mock.calls).toEqual([['earlier']])
    const remaining = app.store.topicBoardRepo.listPins(chatId).map((target) => target.messageId)
    expect(remaining).toEqual(result === 'ack' ? ['first-1'] : ['earlier', 'first-1'])
    expect(await app.command(primary, '/tasks unpin')).toContain('已清理')
    expect(app.pins.size).toBe(0)
    expect(app.store.topicBoardRepo.listPins(chatId)).toEqual([])
  })
})
