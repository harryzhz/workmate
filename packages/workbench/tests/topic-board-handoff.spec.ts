import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { LarkBotTransport } from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LarkBridgeManager } from '../src/bridge-manager.js'
import { dispatchLarkApiRequest } from '../src/http-api.js'
import { handleSlashCommand } from '../src/slash-commands.js'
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

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'board-handoff-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const ctx = { logger: { warn: vi.fn(), info: vi.fn() } } as unknown as Context
  const pins = new Set<string>()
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
    if (!messageId.startsWith(id + '-')) throw { code: 230027 }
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
    async function command(id: string) {
      const reply = vi.fn(async (_text: string) => {})
      await handleSlashCommand(manager, {
        bot: store.getBot(id)!, chatId, chatType: 'group', command: { name: 'board', args: '' },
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
    return { board, store, bind, remove, command }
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
