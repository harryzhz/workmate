import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { LarkBotConfigSchema, parseSlashCommand, type LarkBotTransport } from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LarkBridgeManager } from '../src/bridge-manager.js'
import { dispatchLarkApiRequest } from '../src/http-api.js'
import { handleSlashCommand } from '../src/slash-commands.js'
import { ALL_MIGRATIONS } from '../src/storage/migrations/index.js'
import { BridgeDatabase, DB_FILENAME } from '../src/storage/database.js'
import { LarkBridgeStore } from '../src/store.js'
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
  let seq = 0
  const send = vi.fn(async (id: string) => ({ messageId: id + '-' + ++seq }))
  const listTabs = vi.fn(async () => [])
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
    const getTransport = (id: string) => store.getBot(id) && ({
      sendProactiveMessage: () => send(id),
      putChatTopNotice: notice,
      pinMessage: pin,
      unpinMessage: unpin,
      patchMessageCard: (messageId: string) => patch(id, messageId),
      listChatTabs: listTabs,
      createChatTab: async () => ({ tabId: 'board-tab' }),
    } as unknown as LarkBotTransport)
    const topics = new TopicService({ ctx, store, getTransport })
    const board = new TopicBoardService({
      ctx, store, topics, getTransport, sessionWebUrl: () => '',
      getAdvertisedWebOrigin: () => 'https://fixture.example.org',
      buildPublicBoardUrl: () => 'https://fixture.example.org/board',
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
    return { board, store, topics, bind, remove, command }
  }
  function restart() {
    closeCurrent?.()
    return start()
  }
  const service = start()
  service.bind(primary)
  return { ...service, restart, send, listTabs, notice, patch, pin, unpin, pins, events }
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
      expect((await app.board.syncChatTab(chatId, peer)).ok).toBe(true)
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
    app.store.collabTeamRepo.upsertTeam({
      id: 'team', name: 'Test', coordinatorMemberId: peer,
      members: [primary, peer].map((botId) => ({ memberId: botId, botId, roleName: botId, roleSummary: 'test' })),
    })
    app.store.collabTeamRepo.upsertBinding({ chatId, teamId: 'team', enabled: true, coordinatorMemberId: peer })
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
