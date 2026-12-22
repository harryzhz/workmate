import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { LarkBotTransport, LarkChatTab } from '@workmate/channel-lark'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { LarkBridgeManager } from '../src/bridge-manager.js'
import { dispatchLarkApiRequest } from '../src/http-api.js'
import { LarkBridgeStore } from '../src/store.js'
import { TopicBoardService } from '../src/topics/topic-board-service.js'
import { TopicBoardViewerService } from '../src/topics/topic-board-viewer.js'
import { TopicService } from '../src/topics/topic-service.js'

const botId = 'primary'
const chatId = 'team'
const origin = 'https://board.example.org'
const operations = ['group', 'bot', 'disable'] as const

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'topic-tab-'))
  const ctx = { logger: { warn: vi.fn() } } as unknown as Context
  const remote = new Map<string, LarkChatTab>()
  const list = vi.fn(async (chat: string) => remote.has(chat) ? [remote.get(chat)!] : [])
  const remove = vi.fn(async (chat: string, ids: readonly string[]) => {
    expect(ids).toEqual([remote.get(chat)?.tabId])
    remote.delete(chat)
  })
  const create = vi.fn(async (chat: string, input: { tabName: string; url: string }) => {
    const tab = { ...input, tabId: 'new', tabType: 'url' }
    remote.set(chat, tab)
    return tab
  })
  const unpin = vi.fn(async (_id: string) => {})
  const transport = {
    state: { botId, larkAppId: 'app-primary' }, listChatTabs: list, createChatTab: create,
    deleteChatTabs: remove, unpinMessage: unpin,
  } as unknown as LarkBotTransport
  const getTransport = vi.fn((): LarkBotTransport | undefined => transport)
  const invalidateAccess = vi.fn()
  const syncBot = vi.fn()
  function start() {
    const store = new LarkBridgeStore(dir)
    const topics = new TopicService({ ctx, store, getTransport })
    const viewer = new TopicBoardViewerService(store)
    const board = new TopicBoardService({
      ctx, store, topics, getTransport, getAdvertisedWebOrigin: () => origin,
      sessionWebUrl: () => '', buildPublicBoardUrl: (base, chat) => viewer.buildBoardUrl(base, chat),
    })
    const manager = {
      store, topicBoard: board as TopicBoardService | undefined, syncBot,
      syncGroupWorkspace: vi.fn(), sessionViewer: { invalidateAccess },
    }
    function request(action: typeof operations[number]) {
      return dispatchLarkApiRequest(ctx, manager as unknown as LarkBridgeManager, {
        method: action === 'disable' ? 'PUT' : 'DELETE',
        path: action === 'bot' ? '/bots/' + botId : '/groups/' + botId + '/' + chatId,
        body: action === 'disable' ? { topicChatTabEnabled: 'off' } : undefined,
        principalKind: 'owner', isCliAuthenticated: false,
      })
    }
    function bind(id: string, chat = chatId, tab = true, pin = false) {
      if (!store.getBot(id)) {
        store.upsertBot({ id, name: id, larkAppId: 'app-' + id, larkAppSecret: 'fixture', defaultWorkingDir: dir })
      }
      store.upsertGroup({
        botId: id, chatId: chat, enabled: true,
        topicChatTabEnabled: tab ? 'on' : 'off', topicBoardEnabled: pin ? 'on' : 'off',
      })
    }
    function mount(chat = chatId, updatedAtMs = 1) {
      const tabId = 'tab-' + chat
      const url = viewer.buildBoardUrl(origin, chat)!
      remote.set(chat, { tabId, tabType: 'url', tabName: '任务看板', url })
      store.topicBoardRepo.updateBoardTab(chat, { botId, chatTabId: tabId, chatTabUrl: url, updatedAtMs })
    }
    function close() {
      board.dispose()
      topics.dispose()
      store.close()
    }
    return { store, board, manager, request, bind, mount, close }
  }
  let app = start()
  app.bind(botId)
  onTestFinished(() => {
    app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const restart = () => {
    app.close()
    app = start()
    return app
  }
  return { ...app, remote, create, list, remove, unpin, getTransport, transport, syncBot, invalidateAccess, restart }
}

describe.each(operations)('persisted Chat Tab cleanup on %s', (action) => {
  it.each(['read', 'delete', 'offline', 'missing service', 'exception'])(
    'retains the target after %s failure and retries after restart',
    async (fault) => {
      const app = fixture()
      app.mount()
      const target = app.remote.get(chatId)!
      if (fault === 'read') app.list.mockRejectedValueOnce({ code: 99991672 })
      if (fault === 'delete') app.remove.mockRejectedValueOnce({ code: 99991672 })
      if (fault === 'offline') app.getTransport.mockReturnValue(undefined)
      if (fault === 'missing service') app.manager.topicBoard = undefined
      if (fault === 'exception') vi.spyOn(app.board, 'removeChatTab').mockRejectedValueOnce(new Error('unexpected'))
      const result = await app.request(action)
      expect(result.status).toBeGreaterThanOrEqual(400)
      expect(result.payload).toMatchObject({ ok: false, error: expect.stringMatching(/标签页.*重试/) })
      if (fault === 'read' || fault === 'delete') expect(result.payload).toMatchObject({ error: expect.stringContaining('99991672') })
      if (action === 'disable') {
        expect(result.payload).toMatchObject({ error: expect.stringContaining('配置已保存') })
        expect(app.invalidateAccess).toHaveBeenCalled()
      }
      expect(app.remote.get(chatId)).toEqual(target)
      expect(app.syncBot).not.toHaveBeenCalled()
      expect(app.board.isRemoving(chatId, botId)).toBe(false)
      app.getTransport.mockReturnValue(app.transport)
      const retry = app.restart()
      expect(retry.store.getBot(botId)).toBeDefined()
      expect(retry.store.getGroup(botId, chatId)?.topicChatTabEnabled).toBe(action === 'disable' ? 'off' : 'on')
      expect(retry.store.topicBoardRepo.getBoard(chatId)).toMatchObject({ chatTabId: target.tabId, chatTabUrl: target.url })
      expect((await retry.request(action)).status).toBe(200)
      expect(app.remote.size).toBe(0)
      expect(retry.store.topicBoardRepo.getBoard(chatId)?.chatTabId).toBeUndefined()
      expect(Boolean(retry.store.getGroup(botId, chatId))).toBe(action === 'disable')
      expect(Boolean(retry.store.getBot(botId))).toBe(action !== 'bot')
    },
  )

  it.each(['no target', 'enabled successor'])('skips remote reads with %s', async (condition) => {
    const app = fixture()
    if (condition === 'enabled successor') {
      app.mount()
      app.bind('peer')
    }
    app.list.mockRejectedValue({ code: 99991672 })
    expect((await app.request(action)).status).toBe(200)
    expect(app.list).not.toHaveBeenCalled()
    if (condition === 'enabled successor') {
      expect(app.store.topicBoardRepo.getBoard(chatId)?.chatTabId).toBe('tab-team')
      expect(app.remote.size).toBe(1)
    }
  })

  it('removes only the Tab when another binding keeps the Pin', async () => {
    const app = fixture()
    app.mount()
    app.bind('peer', chatId, false, true)
    app.store.topicBoardRepo.upsertBoard({ chatId, botId, boardMessageId: 'card', pinnedMode: 'pin' })
    expect((await app.request(action)).status).toBe(200)
    expect(app.remove).toHaveBeenCalledOnce()
    expect(app.unpin).not.toHaveBeenCalled()
    expect(app.store.topicBoardRepo.getBoard(chatId)?.boardMessageId).toBe('card')
  })
})

it('retries only the remaining group after a partial bot deletion, leaving replacement tabs alone', async () => {
  const app = fixture()
  app.bind(botId, 'second')
  app.mount('second', 1)
  app.mount(chatId, 2)
  app.list.mockResolvedValueOnce([app.remote.get(chatId)!]).mockRejectedValueOnce({ code: 99991672 })
  expect((await app.request('bot')).status).toBe(409)
  expect(app.remote.has(chatId)).toBe(false)
  expect(app.store.getGroup(botId, chatId)).toBeDefined()
  app.remote.set(chatId, { tabId: 'other', tabType: 'url', tabName: '任务看板', url: origin })
  const retry = app.restart()
  expect((await retry.request('bot')).status).toBe(200)
  expect(app.list.mock.calls.map(([chat]) => chat)).toEqual([chatId, 'second', 'second'])
  expect(app.remote.get(chatId)?.tabId).toBe('other')
  expect(app.remote.has('second')).toBe(false)
})

it.each(['group', 'bot'] as const)('rolls back %s deletion if a new Tab appears after cleanup', async (action) => {
  const app = fixture()
  app.mount()
  const clear = app.board.removeChatTab.bind(app.board)
  vi.spyOn(app.board, 'removeChatTab').mockImplementationOnce(async (...args) => {
    const result = await clear(...args)
    app.store.topicBoardRepo.upsertBoard({ chatId, botId, chatTabUrl: origin + '/workmate/chat-board?chat=team' })
    return result
  })
  const response = await app.request(action)
  expect(response.status).toBeGreaterThanOrEqual(400)
  expect(response.payload).toMatchObject({ error: expect.stringMatching(/标签页.*重试/) })
  expect(app.store.getBot(botId)).toBeDefined()
  expect(app.store.getGroup(botId, chatId)).toBeDefined()
  expect(app.store.topicBoardRepo.getBoard(chatId)?.chatTabUrl).toBeDefined()
  expect((await app.request(action)).status).toBe(200)
})

it('queues disable behind a first creation even before the Tab ID is available', async () => {
  const app = fixture()
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  app.create.mockImplementationOnce(async (chat, input) => {
    started.resolve()
    await finish.promise
    const tab = { ...input, tabId: 'late', tabType: 'url' }
    app.remote.set(chat, tab)
    return tab
  })
  const publishing = app.board.syncChatTab(chatId, botId)
  await started.promise
  const disable = app.request('disable')
  await vi.waitFor(() => expect(app.invalidateAccess).toHaveBeenCalled())
  finish.resolve()
  expect((await publishing).ok).toBe(false)
  expect((await disable).status).toBe(200)
  expect(app.remove).toHaveBeenCalledWith(chatId, ['late'])
  expect(app.remote.size).toBe(0)
})

it('retains a URL-only cleanup target when the first write succeeds but readback fails', async () => {
  const app = fixture()
  app.list.mockResolvedValueOnce([]).mockRejectedValueOnce({ code: 99991672 })
  expect((await app.board.syncChatTab(chatId, botId)).ok).toBe(false)
  const reboot = app.restart()
  const target = reboot.store.topicBoardRepo.getBoard(chatId)
  expect(target?.chatTabId).toBeUndefined()
  expect(target?.chatTabUrl).toBe(app.remote.get(chatId)?.url)
  expect((await reboot.request('group')).status).toBe(200)
  expect(app.remove).toHaveBeenCalledWith(chatId, ['new'])
  expect(app.remote.size).toBe(0)
})

it('does not invent a cleanup target when initial discovery fails before a write', async () => {
  const app = fixture()
  app.list.mockRejectedValue({ code: 99991672 })
  expect((await app.board.syncChatTab(chatId, botId)).ok).toBe(false)
  expect(app.create).not.toHaveBeenCalled()
  expect((await app.request('group')).status).toBe(200)
  expect(app.list).toHaveBeenCalledOnce()
})
