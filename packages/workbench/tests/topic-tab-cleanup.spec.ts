import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { LarkBotTransport, type LarkChatTab } from '@workmate/channel-lark'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { handleGroupCommand } from '../../cli/bin/commands/group-command.mjs'
import type { LarkBridgeManager } from '../src/bridge-manager.js'
import { dispatchLarkApiRequest } from '../src/http-api.js'
import { handleSlashCommand, type SlashCommandHost } from '../src/slash-commands.js'
import { MAX_OUTSTANDING_TAB_UPDATES } from '../src/storage/topic-board-repo.js'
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
  let currentOrigin = origin
  const remote = new Map<string, LarkChatTab>()
  const list = vi.fn(async (chat: string) => remote.has(chat) ? [remote.get(chat)!] : [])
  const remove = vi.fn(async (chat: string, ids: readonly string[]) => {
    expect(ids).toEqual([remote.get(chat)?.tabId])
    remote.delete(chat)
  })
  const create = vi.fn(async (chat: string, input: { tabName: string; url: string }): Promise<LarkChatTab | undefined> => {
    const tab = { ...input, tabId: 'new', tabType: 'url' }
    remote.set(chat, tab)
    return tab
  })
  const update = vi.fn(async (chat: string, input: { tabId: string; url: string; tabName: string; isBuiltIn: boolean }): Promise<LarkChatTab | undefined> => {
    const tab = { ...input, tabType: 'url' }
    remote.set(chat, tab)
    return tab
  })
  const pin = vi.fn(async () => {})
  const patch = vi.fn(async () => {})
  const send = vi.fn()
  const unpin = vi.fn(async (_id: string) => {})
  const transport = {
    patchMessageCard: patch, pinMessage: pin, sendProactiveMessage: send,
    state: { botId, larkAppId: 'app-primary' }, listChatTabs: list, createChatTab: create,
    updateChatTab: update, deleteChatTabs: remove, unpinMessage: unpin,
  } as unknown as LarkBotTransport
  const peer = { ...transport, state: { botId: 'peer', larkAppId: 'app-peer' } } as LarkBotTransport
  const getTransport = vi.fn((id: string): LarkBotTransport | undefined => id === 'peer' ? peer : transport)
  const invalidateAccess = vi.fn()
  const syncBot = vi.fn()
  function start() {
    const store = new LarkBridgeStore(dir)
    const topics = new TopicService({ ctx, store, getTransport })
    const viewer = new TopicBoardViewerService(store)
    const board = new TopicBoardService({
      ctx, store, topics, getTransport, getAdvertisedWebOrigin: () => currentOrigin,
      sessionWebUrl: () => '', buildPublicBoardUrl: (base, chat) => viewer.buildBoardUrl(base, chat),
    })
    const manager = {
      store, topicBoard: board as TopicBoardService | undefined, syncBot,
      syncGroupWorkspace: vi.fn(), sessionViewer: { invalidateAccess },
    }
    function request(action: typeof operations[number], id = botId, chat = chatId) {
      return dispatchLarkApiRequest(ctx, manager as unknown as LarkBridgeManager, {
        method: action === 'disable' ? 'PUT' : 'DELETE',
        path: action === 'bot' ? '/bots/' + id : '/groups/' + id + '/' + chat,
        body: action === 'disable' ? { topicChatTabEnabled: 'off' } : undefined,
        principalKind: 'owner', isCliAuthenticated: false,
      })
    }
    function putGroup(id: string, chat: string, body: Record<string, unknown>) {
      return dispatchLarkApiRequest(ctx, manager as unknown as LarkBridgeManager, {
        method: 'PUT', path: '/groups/' + id + '/' + chat, body,
        principalKind: 'owner', isCliAuthenticated: false,
      })
    }
    function enable(id = botId, chat = chatId) {
      return putGroup(id, chat, { topicChatTabEnabled: 'on' })
    }
    function changeBot(id: string, patch?: Record<string, unknown>) {
      return dispatchLarkApiRequest(ctx, manager as unknown as LarkBridgeManager, {
        method: patch ? 'PUT' : 'POST',
        path: '/bots/' + id + (patch ? '' : '/toggle'),
        body: patch ? { ...store.getBot(id), ...patch } : undefined,
        principalKind: 'owner', isCliAuthenticated: false,
      })
    }
    function verifyRequest(body: { confirmAbsent?: string; confirmDeleted?: string }, chat = chatId, cli = false, id = botId) {
      return dispatchLarkApiRequest(ctx, manager as unknown as LarkBridgeManager, {
        method: 'POST', path: '/groups/' + id + '/' + chat + '/topic-tab/verify',
        body, principalKind: cli ? 'cli' : 'owner', isCliAuthenticated: cli,
      })
    }
    const verify = (confirmAbsent?: string, chat = chatId, cli = false) => verifyRequest({ confirmAbsent }, chat, cli)
    const verifyDeleted = (confirmDeleted: string) => verifyRequest({ confirmDeleted })
    async function command(args: string, id = botId) {
      let message = ''
      await handleSlashCommand({ ...manager, ctx, topics } as unknown as SlashCommandHost, {
        bot: store.getBot(id)!, chatId, chatType: 'group', command: { name: 'tasks', args },
        messageId: 'test', routeKey: 'test:thread', workingDir: dir, workspaceName: 'fixture',
        reply: async text => { message = text },
      })
      return message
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
    return { store, board, manager, topics, viewer, request, enable, verify, verifyDeleted, verifyRequest, putGroup, changeBot, command, bind, mount, close }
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
  function moveOrigin(next = 'https://next.example.org') { currentOrigin = next }
  return {
    ...app, remote, create, update, list, remove, unpin, pin, patch, send, getTransport, transport, syncBot, invalidateAccess,
    restart, moveOrigin,
  }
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
  const url = app.store.topicBoardRepo.getBoard(chatId)?.chatTabUrl
  expect(url).toBeDefined()
  expect((await app.request(action)).status).toBe(409)
  app.remote.set(chatId, { tabId: 'late', tabName: '任务看板', tabType: 'url', url })
  expect((await app.request(action)).status).toBe(200)
  expect(app.remove).toHaveBeenLastCalledWith(chatId, ['late'])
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

describe('Chat Tab close and re-enable', () => {
  it.each(['list', 'delete'] as const)('rejects conflicting enables before saving during %s', async phase => {
    const app = fixture()
    app.mount()
    app.bind('peer', chatId, false)
    app.bind(botId, 'other', false)
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const pause = () => { entered.resolve(); return resume.promise }
    if (phase === 'list') app.list.mockImplementationOnce(async () => { await pause(); return [app.remote.get(chatId)!] })
    else app.remove.mockImplementationOnce(async () => { await pause(); app.remote.delete(chatId) })
    const closing = app.request('disable')
    await entered.promise
    try {
      for (const id of [botId, 'peer']) {
        const result = await app.enable(id)
        expect(result.status).toBe(409)
        expect(result.payload).toMatchObject({ error: expect.stringContaining('重试') })
        expect(app.store.getGroup(id, chatId)?.topicChatTabEnabled).toBe('off')
      }
      expect(await app.command('tab')).toContain('重试')
      expect(app.store.getGroup(botId, chatId)?.topicChatTabEnabled).toBe('off')
      expect((await app.enable(botId, 'other')).status).toBe(200)
    } finally {
      resume.resolve()
      await closing
    }
    expect((await closing).status).toBe(200)
    expect(app.remote.size).toBe(0)
    expect((await app.enable()).status).toBe(200)
    expect(await app.command('tab')).toContain('已确认')
    expect(app.remote.size).toBe(1)
  })

  it('blocks PUT during /tasks untab, then releases on failure', async () => {
    const app = fixture()
    app.mount()
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    app.remove.mockImplementationOnce(async () => { entered.resolve(); await resume.promise; throw { code: 99991672 } })
    const closing = app.command('untab')
    await entered.promise
    try {
      expect((await app.enable()).status).toBe(409)
    } finally {
      resume.resolve()
      await closing
    }
    expect(await closing).toContain('失败')
    expect((await app.enable()).status).toBe(200)
    expect(app.remote.size).toBe(1)
  })

  it('keeps an enabled peer when the original bot receives /tasks untab', async () => {
    const app = fixture()
    app.mount()
    app.bind('peer')
    expect(await app.command('untab')).toContain('保留')
    expect(app.remove).not.toHaveBeenCalled()
    expect(app.remote.size).toBe(1)
  })

  it('rechecks the effective successor just before deletion', async () => {
    const app = fixture()
    app.mount()
    app.list.mockImplementationOnce(async () => {
      app.bind('peer')
      return [app.remote.get(chatId)!]
    })
    await app.request('disable')
    expect(app.remove).not.toHaveBeenCalled()
    expect(app.store.topicBoardRepo.getBoard(chatId)?.chatTabId).toBe('tab-team')
  })
})

const timeout = Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })

describe('uncertain Chat Tab creation', () => {
  it.each([...operations, 'sync'] as const)('reconciles late creation across restart for %s', async action => {
    const app = fixture()
    app.create.mockRejectedValueOnce(timeout)
    expect((await app.board.syncChatTab(chatId, botId)).ok).toBe(false)
    const url = app.create.mock.calls[0]![1].url
    const retry = app.restart()
    const run = (current: typeof retry) => action === 'sync'
      ? current.board.syncChatTab(chatId, botId).then(r => r.ok)
      : current.request(action).then(r => r.status === 200)
    expect(await run(retry)).toBe(false)
    expect(retry.store.getGroup(botId, chatId)).toBeDefined()
    expect(retry.store.topicBoardRepo.getBoard(chatId)?.chatTabUrl).toBe(url)
    expect(app.create).toHaveBeenCalledOnce()
    app.remote.set(chatId, { tabId: 'late', tabType: 'url', tabName: '任务看板', url, isBuiltIn: true })
    const reboot = app.restart()
    expect(await run(reboot)).toBe(true)
    expect(app.create).toHaveBeenCalledOnce()
    if (action === 'sync') {
      expect(app.remote.size).toBe(1)
      expect(reboot.store.topicBoardRepo.getBoard(chatId)?.chatTabId).toBe('late')
    } else {
      expect(app.remove).toHaveBeenCalledWith(chatId, ['late'])
      expect(app.remote.size).toBe(0)
    }
  })

  it('keeps an empty first list pending when disable was queued before the timeout', async () => {
    const app = fixture()
    const entered = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    app.create.mockImplementationOnce(async () => { entered.resolve(); await finish.promise; throw timeout })
    const first = app.board.syncChatTab(chatId, botId)
    await entered.promise
    const closing = app.request('disable')
    await vi.waitFor(() => expect(app.invalidateAccess).toHaveBeenCalled())
    finish.resolve()
    expect((await first).ok).toBe(false)
    expect((await closing).status).toBe(409)
    expect(app.store.getGroup(botId, chatId)?.topicChatTabEnabled).toBe('off')
    expect(app.store.topicBoardRepo.getBoard(chatId)?.chatTabUrl).toBe(app.create.mock.calls[0]![1].url)
  })

  it.each([99991672, 232055, 232048])('does not lock out a retry after explicit rejection %s', async code => {
    const app = fixture()
    app.create.mockRejectedValueOnce({ code })
    expect((await app.board.syncChatTab(chatId, botId)).ok).toBe(false)
    expect(app.store.topicBoardRepo.getBoard(chatId)?.chatTabUrl).toBeUndefined()
    expect((await app.board.syncChatTab(chatId, botId)).ok).toBe(true)
    expect(app.create).toHaveBeenCalledTimes(2)
  })

  it('requires an admin, a fresh check and an operation-specific confirmation to release a missing target', async () => {
    const app = fixture()
    app.create.mockRejectedValueOnce(timeout)
    await app.board.syncChatTab(chatId, botId)
    expect((await app.verify(undefined, chatId, true)).status).toBe(403)
    const check = await app.verify()
    expect(check.status).toBe(200)
    const { confirmationCode } = check.payload as { confirmationCode: string }
    expect(confirmationCode).toBeTruthy()
    expect((await app.verify(confirmationCode, 'other')).status).toBe(409)
    expect((await app.verify('wrong')).status).toBe(409)
    const fresh = (await app.verify()).payload as { confirmationCode: string }
    expect(fresh.confirmationCode).not.toBe(confirmationCode)
    expect((await app.verify(fresh.confirmationCode)).status).toBe(200)
    expect(app.store.topicBoardRepo.getBoard(chatId)?.chatTabUrl).toBeUndefined()
    expect(app.create).toHaveBeenCalledOnce()
    expect(app.remove).not.toHaveBeenCalled()
    app.create.mockRejectedValueOnce(timeout)
    await app.board.syncChatTab(chatId, botId)
    expect((await app.verify(fresh.confirmationCode)).status).toBe(409)
    expect((await app.board.syncChatTab(chatId, botId)).ok).toBe(false)
    expect(app.create).toHaveBeenCalledTimes(2)
  })

  it.each(['visible', 'denied', 'expired'])('never discards the pending target when confirmation is %s', async fault => {
    const app = fixture()
    app.create.mockRejectedValueOnce(timeout)
    await app.board.syncChatTab(chatId, botId)
    const { confirmationCode } = (await app.verify()).payload as { confirmationCode: string }
    const url = app.create.mock.calls[0]![1].url
    if (fault === 'visible') app.remote.set(chatId, { tabId: 'late', tabType: 'url', tabName: '任务看板', url })
    if (fault === 'denied') app.list.mockRejectedValueOnce({ code: 99991672 })
    if (fault === 'expired') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3_600_000)
    try {
      expect((await app.verify(confirmationCode)).status).toBe(409)
      expect(app.store.topicBoardRepo.getBoard(chatId)?.chatTabUrl).toBe(url)
      expect(app.remove).not.toHaveBeenCalled()
    } finally {
      vi.restoreAllMocks()
    }
  })
})

it.each(['sync', 'disable', 'app change'])('invalidates a previous check after %s', async action => {
  const app = fixture()
  app.create.mockRejectedValueOnce(timeout)
  await app.board.syncChatTab(chatId, botId)
  const { confirmationCode } = (await app.verify()).payload as { confirmationCode: string }
  if (action === 'app change') {
    app.store.upsertBot({ ...app.store.getBot(botId)!, larkAppId: 'replacement' })
    const updated = { ...app.transport, state: { ...app.transport.state, larkAppId: 'replacement' } }
    app.getTransport.mockReturnValue(updated as LarkBotTransport)
  } else {
    app.list.mockRejectedValueOnce({ code: 99991672 })
    if (action === 'sync') await app.board.syncChatTab(chatId, botId)
    else await app.request('disable')
  }
  expect((await app.verify(confirmationCode)).status).toBe(409)
  expect(app.store.topicBoardRepo.getBoard(chatId)?.chatTabUrl).toBeTruthy()
  expect(app.create).toHaveBeenCalledOnce()
  expect(app.remove).not.toHaveBeenCalled()
})

it('routes CLI absence checks through the admin endpoint without replay or remote writes', async () => {
  const app = fixture()
  app.create.mockRejectedValueOnce(timeout)
  await app.board.syncChatTab(chatId, botId)
  const headers = { scope: 'fixture' }
  const apiRequest = vi.fn(async (_endpoint, method, path, body, auth, opts) => {
    expect(method).toBe('POST')
    expect(path).toBe('/groups/primary/team/topic-tab/verify')
    expect(auth).toBe(headers)
    expect(opts.retryOnReload).toBe(false)
    const response = await app.verifyRequest(body)
    expect(response.status).toBe(200)
    return response.payload
  })
  const printJson = vi.fn()
  const run = (flags: Record<string, unknown>) => handleGroupCommand({
    endpoint: origin, positionals: ['group', 'verify-tab', botId, chatId],
    flags, apiRequest, adminHeaders: () => headers, printJson, readPipedStdin: async () => '',
  })
  await expect(run({ 'confirm-absent': true })).rejects.toThrow('用法')
  await expect(run({ 'confirm-deleted': true })).rejects.toThrow('用法')
  await expect(run({ 'confirm-deleted': 'a', 'confirm-absent': 'b' })).rejects.toThrow('用法')
  expect(apiRequest).not.toHaveBeenCalled()
  await run({})
  const { confirmationCode } = printJson.mock.calls[0]![0]
  expect(confirmationCode).toBeTruthy()
  await run({ 'confirm-absent': confirmationCode })
  expect(app.store.topicBoardRepo.getBoard(chatId)?.chatTabUrl).toBeUndefined()
  expect(app.create).toHaveBeenCalledOnce()
  expect(app.remove).not.toHaveBeenCalled()
  expect((await app.board.syncChatTab(chatId, botId)).ok).toBe(true)
  app.remove.mockImplementationOnce(async () => { app.remote.clear(); throw timeout })
  expect((await app.request('disable')).status).toBe(409)
  await run({})
  const deletion = printJson.mock.calls.at(-1)![0]
  expect(deletion).toMatchObject({ operation: 'delete', message: expect.stringContaining('--confirm-deleted') })
  await run({ 'confirm-deleted': deletion.confirmationCode })
  expect(app.store.topicBoardRepo.getBoard(chatId)?.chatTabUrl).toBeUndefined()
  expect(app.remove).toHaveBeenCalledOnce()
})

describe('inherited Tab settings while closing', () => {
  it.each(['default', 'toggle', 'enable via PUT', 'explicit on'])('protects the in-flight delete from %s', async mode => {
    const app = fixture()
    app.mount()
    app.bind('peer', 'other', false)
    app.bind('peer')
    app.store.upsertBot({
      ...app.store.getBot('peer')!, enabled: mode === 'default', topicChatTabEnabled: mode !== 'default',
    })
    app.store.upsertGroup({ botId: 'peer', chatId, topicChatTabEnabled: mode === 'explicit on' ? 'on' : 'inherit' })
    const previous = app.store.getBot('peer')
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    app.remove.mockImplementationOnce(async () => { entered.resolve(); await resume.promise; throw { code: 99991672 } })
    const change = () => app.changeBot('peer', mode === 'default' ? { topicChatTabEnabled: true }
      : mode === 'enable via PUT' ? { enabled: true } : undefined)
    const closing = app.request('disable')
    await entered.promise
    try {
      const conflict = await change()
      expect(conflict.status).toBe(409)
      expect(conflict.payload).toMatchObject({ error: expect.stringMatching(/标签页.*重试/) })
      expect(app.store.getBot('peer')).toEqual(previous)
      expect(app.syncBot).not.toHaveBeenCalled()
    } finally {
      resume.resolve()
      await closing
    }
    expect((await change()).status).toBe(200)
    expect(app.remote.size).toBe(1)
  })

  it.each(['default', 'toggle'])('honors %s enabled before the delete is issued', async mode => {
    const app = fixture()
    app.mount()
    app.bind('peer')
    app.store.upsertBot({ ...app.store.getBot('peer')!, enabled: mode === 'default', topicChatTabEnabled: mode === 'toggle' })
    app.store.upsertGroup({ botId: 'peer', chatId, topicChatTabEnabled: 'inherit' })
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    app.list.mockImplementationOnce(async () => { entered.resolve(); await resume.promise; return [app.remote.get(chatId)!] })
    const closing = app.request('disable')
    await entered.promise
    try {
      expect((await app.changeBot('peer', mode === 'default' ? { topicChatTabEnabled: true } : undefined)).status).toBe(200)
    } finally {
      resume.resolve()
      await closing
    }
    expect(app.remove).not.toHaveBeenCalled()
    expect(app.store.topicBoardRepo.getBoard(chatId)?.chatTabId).toBe('tab-team')
  })

  it('allows unrelated edits, separate chats, explicit overrides and inactive bindings', async () => {
    const app = fixture()
    app.mount()
    app.bind('peer', chatId, false)
    app.bind('elsewhere', 'other', false)
    app.bind('disabled')
    app.store.upsertGroup({ botId: 'disabled', chatId, enabled: false, topicChatTabEnabled: 'inherit' })
    app.bind('inherited', chatId)
    app.store.upsertGroup({ botId: 'inherited', chatId, topicChatTabEnabled: 'inherit' })
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    app.remove.mockImplementationOnce(async () => { entered.resolve(); await resume.promise; app.remote.clear() })
    const closing = app.request('disable')
    await entered.promise
    try {
      for (const id of ['peer', 'elsewhere', 'disabled']) {
        expect((await app.changeBot(id, { topicChatTabEnabled: true })).status).toBe(200)
      }
      expect((await app.putGroup('peer', chatId, { description: 'new', topicChatTabEnabled: 'off' })).status).toBe(200)
      expect(app.store.getGroup('peer', chatId)?.description).toBe('new')
      expect((await app.changeBot('inherited', { topicBoardEnabled: true })).status).toBe(200)
      expect((await app.changeBot('inherited', { topicChatTabEnabled: true })).status).toBe(409)
    } finally {
      resume.resolve()
      await closing
    }
    expect((await app.changeBot('inherited', { topicChatTabEnabled: true })).status).toBe(200)
  })
})

async function hiddenReceipt() {
  const app = fixture()
  app.list.mockResolvedValueOnce([]).mockResolvedValueOnce([])
  expect((await app.board.syncChatTab(chatId, botId)).ok).toBe(false)
  return app
}

describe('confirmed creation and pending update recovery', () => {
  it.each(['sync', ...operations] as const)('rejects absence checks and resumes the same ID on %s', async action => {
    const app = await hiddenReceipt()
    const reboot = app.restart()
    const repo = reboot.store.topicBoardRepo
    const saved = repo.pendingTabOperation(chatId)!
    expect(saved.receiptId).toBe('new')
    const stale = { code: 'stale', operation: 'create' as const, botId, appId: 'app-primary', expiresAtMs: Date.now() + 600_000 }
    app.list.mockResolvedValue([])
    for (const code of [undefined, stale.code]) {
      const legacy = { ...saved, verification: stale }
      repo.savePendingTab(chatId, legacy)
      const response = await reboot.verify(code)
      expect(response.status).toBe(409)
      expect(response.payload).toMatchObject({ ok: false, error: expect.stringContaining('回执') })
      expect(response.payload).not.toHaveProperty('confirmationCode')
      expect(repo.pendingTabOperation(chatId)).toMatchObject({ receiptId: 'new' })
      expect(repo.pendingTabOperation(chatId)).not.toHaveProperty('verification')
    }
    expect((await reboot.board.syncChatTab(chatId, botId)).error).toContain('回执')
    expect(app.create).toHaveBeenCalledOnce()
    app.list.mockResolvedValue([app.remote.get(chatId)!])
    if (action === 'sync') {
      expect(await reboot.board.syncChatTab(chatId, botId)).toMatchObject({ ok: true, tabId: 'new' })
    } else {
      expect((await reboot.request(action)).status).toBe(200)
      expect(app.remove).toHaveBeenCalledWith(chatId, ['new'])
    }
    expect(app.create).toHaveBeenCalledOnce()
    expect(repo.pendingTabOperation(chatId)).toBeUndefined()
  })

  it('treats a legacy receipt ID alone as proof even with a previously issued confirmation', async () => {
    const app = await hiddenReceipt()
    const verification = { code: 'old', operation: 'create' as const, botId, appId: 'app-primary', expiresAtMs: Date.now() + 600_000 }
    const url = app.remote.get(chatId)!.url!
    const legacy = { receiptId: 'new', url, verification }
    app.store.topicBoardRepo.savePendingTab(chatId, legacy)
    app.list.mockResolvedValue([])
    const reboot = app.restart()
    expect((await reboot.verify('old')).status).toBe(409)
    expect((await reboot.verify()).payload).not.toHaveProperty('confirmationCode')
    expect((await reboot.board.syncChatTab(chatId, botId)).ok).toBe(false)
    expect(app.create).toHaveBeenCalledOnce()
    expect(reboot.store.topicBoardRepo.pendingTabOperation(chatId)?.receiptId).toBe('new')
  })

  it('keeps positive creation evidence when the API accepted a write but omitted its ID', async () => {
    const app = fixture()
    app.create.mockResolvedValueOnce(undefined)
    expect((await app.board.syncChatTab(chatId, botId)).ok).toBe(false)
    const reboot = app.restart()
    expect((await reboot.verify()).status).toBe(409)
    expect((await reboot.board.syncChatTab(chatId, botId)).ok).toBe(false)
    expect(app.create).toHaveBeenCalledOnce()
  })

  it('keeps a target seen by an admin even when the original creation timed out', async () => {
    const app = fixture()
    app.create.mockRejectedValueOnce(timeout)
    await app.board.syncChatTab(chatId, botId)
    const { confirmationCode } = (await app.verify()).payload as { confirmationCode: string }
    app.list.mockResolvedValueOnce([{ ...app.create.mock.calls[0]![1], tabId: 'late', tabType: 'url' }])
    expect((await app.verify(confirmationCode)).status).toBe(409)
    expect((await app.restart().verify()).status).toBe(409)
    expect(app.create).toHaveBeenCalledOnce()
  })

  it.each(['readback', 'timeout after update', 'timeout before update', 'renewal'])(
    'reconciles the original ID after %s across restart', async mode => {
      const app = await hiddenReceipt()
      const previous = app.remote.get(chatId)!
      if (mode === 'renewal') app.store.rotateViewerTicketSecret()
      else app.moveOrigin()
      app.update.mockImplementationOnce(async (chat, input) => {
        if (mode === 'timeout before update') throw timeout
        const next = { ...input, tabType: 'url' }
        app.remote.set(chat, next)
        if (mode === 'readback') { app.list.mockRejectedValueOnce({ code: 99991672 }); return next }
        throw timeout
      })
      expect((await app.board.syncChatTab(chatId, botId)).ok).toBe(false)
      expect(app.update).toHaveBeenCalledOnce()
      const next = app.update.mock.calls[0]![1]
      expect(next.url).not.toBe(previous.url)
      const reboot = app.restart()
      app.list.mockResolvedValueOnce([])
      expect((await reboot.verify()).status).toBe(409)
      expect(await reboot.board.syncChatTab(chatId, botId)).toMatchObject({ ok: true, tabId: previous.tabId })
      expect(app.create).toHaveBeenCalledOnce()
      expect(app.update).toHaveBeenCalledTimes(mode === 'timeout before update' ? 2 : 1)
      expect(app.remote.get(chatId)?.url).toBe(next.url)
      expect(reboot.store.topicBoardRepo.pendingTabOperation(chatId)).toBeUndefined()
    },
  )

  it.each(operations)('can clean up the renewed URL on %s after a lost acknowledgement', async action => {
    const app = await hiddenReceipt()
    app.moveOrigin()
    app.update.mockImplementationOnce(async (chat, input) => {
      app.remote.set(chat, { ...input, tabType: 'url' })
      throw timeout
    })
    expect((await app.board.syncChatTab(chatId, botId)).ok).toBe(false)
    const reboot = app.restart()
    app.list.mockResolvedValueOnce([])
    expect((await reboot.request(action)).status).toBe(409)
    expect(reboot.store.getGroup(botId, chatId)).toBeDefined()
    expect((await reboot.request(action)).status).toBe(200)
    expect(app.remove).toHaveBeenCalledWith(chatId, ['new'])
    expect(app.create).toHaveBeenCalledOnce()
  })

  it.each(['id', 'foreign origin', 'other chat', 'unrecorded token', 'duplicate'])(
    'rejects an unverified %s after a lost update', async fault => {
      const app = await hiddenReceipt()
      app.moveOrigin()
      app.update.mockRejectedValueOnce(timeout)
      expect((await app.board.syncChatTab(chatId, botId)).ok).toBe(false)
      const target = { ...app.update.mock.calls[0]![1], tabType: 'url' }
      const invalid = { ...target }
      if (fault === 'id') invalid.tabId = 'wrong'
      if (fault === 'foreign origin') invalid.url = invalid.url.replace('next.example.org', 'other.example.org')
      if (fault === 'other chat') invalid.url = invalid.url.replace('chat=team', 'chat=other')
      if (fault === 'unrecorded token') invalid.url += '-other'
      app.list.mockResolvedValue(fault === 'duplicate' ? [target, { ...target, tabId: 'other' }] : [invalid])
      const reboot = app.restart()
      expect((await reboot.board.syncChatTab(chatId, botId)).ok).toBe(false)
      expect((await reboot.verify()).status).toBe(409)
      expect((await reboot.request('disable')).status).toBe(409)
      expect(app.update).toHaveBeenCalledOnce()
      expect(app.create).toHaveBeenCalledOnce()
      expect(app.remove).not.toHaveBeenCalled()
    },
  )
})

describe('accepted but unreadable Tab creation', () => {
  it.each(['multiple', 'malformed', 'bad ID'])('never treats a successful %s receipt as a lost request', async mode => {
    const app = fixture()
    app.create.mockImplementationOnce(async (chat, input) => {
      const tab = { ...input, tabType: 'url', tabId: 'original' }
      app.remote.set(chat, tab)
      const raw = { tab_id: tab.tabId, tab_type: 'url', tab_content: { url: tab.url } }
      const items = mode === 'multiple' ? [raw, { ...raw, tab_id: 'other' }]
        : mode === 'malformed' ? [null] : [{ ...raw, tab_id: 42 }]
      const create = async () => ({ code: 0, data: { chat_tabs: items } })
      return LarkBotTransport.prototype.createChatTab.call(
        { client: { im: { chatTab: { create } } } } as unknown as LarkBotTransport, chat, input,
      )
    })
    const first = await app.board.syncChatTab(chatId, botId)
    expect(first).toMatchObject({ ok: false, error: expect.stringContaining('创建成功') })
    const reboot = app.restart()
    app.list.mockResolvedValue([])
    for (const code of [undefined, 'old']) {
      expect((await reboot.verify(code)).status).toBe(409)
      expect((await reboot.verifyDeleted(code ?? 'invalid')).status).toBe(409)
      expect((await reboot.board.syncChatTab(chatId, botId)).ok).toBe(false)
    }
    expect((await reboot.request('group')).status).toBe(409)
    const original = app.remote.get(chatId)!
    app.list.mockResolvedValueOnce([original, { ...original, tabId: 'other' }])
    expect((await reboot.board.syncChatTab(chatId, botId)).ok).toBe(false)
    app.list.mockResolvedValue([original])
    expect(await app.restart().board.syncChatTab(chatId, botId)).toMatchObject({ ok: true, tabId: original.tabId })
    expect(app.create).toHaveBeenCalledOnce()
    expect(app.remove).not.toHaveBeenCalled()
  })
})

async function lostDelete(source: 'creation' | 'update' | 'synced', landed: boolean) {
  const app = source === 'creation' ? await hiddenReceipt() : fixture()
  if (source !== 'creation') expect((await app.board.syncChatTab(chatId, botId)).ok).toBe(true)
  if (source === 'update') {
    app.moveOrigin()
    app.update.mockImplementationOnce(async (chat, input) => {
      app.remote.set(chat, { ...input, tabType: 'url' })
      throw timeout
    })
    expect((await app.board.syncChatTab(chatId, botId)).ok).toBe(false)
  }
  const target = app.remote.get(chatId)!
  app.remove.mockImplementationOnce(async chat => {
    if (landed) app.remote.delete(chat)
    throw timeout
  })
  const close = await app.request('disable')
  expect(close.status).toBe(409)
  expect(close.payload).toMatchObject({ error: expect.stringContaining('verify-tab') })
  expect(app.remove).toHaveBeenCalledWith(chatId, [target.tabId])
  return { app, target }
}

describe.each(['creation', 'update', 'synced'] as const)('lost DELETE for %s', source => {
  it.each(operations)('keeps the original target across an empty read and retries only that ID on %s', async action => {
    const { app, target } = await lostDelete(source, false)
    app.list.mockResolvedValueOnce([])
    const reboot = app.restart()
    expect((await reboot.request(action)).status).toBe(409)
    expect(reboot.store.getGroup(botId, chatId)).toBeDefined()
    expect(app.remote.get(chatId)).toEqual(target)
    expect(app.remove).toHaveBeenCalledOnce()
    expect((await reboot.verify()).status).toBe(409)
    expect((await app.restart().request(action)).status).toBe(200)
    expect(app.remove).toHaveBeenCalledTimes(2)
    expect(app.remove).toHaveBeenLastCalledWith(chatId, [target.tabId])
    expect(app.remote.size).toBe(0)
  })

  it.each(operations)('recovers an applied delete after two admin reads, then allows %s', async action => {
    const { app } = await lostDelete(source, true)
    const reboot = app.restart()
    expect((await reboot.request(action)).status).toBe(409)
    expect((await reboot.enable()).status).toBe(200)
    expect((await reboot.board.syncChatTab(chatId, botId)).ok).toBe(false)
    expect(app.create).toHaveBeenCalledOnce()
    expect((await reboot.verify(undefined, chatId, true)).status).toBe(403)
    const check = await reboot.verify()
    expect(check.payload).toMatchObject({ operation: 'delete', message: expect.stringContaining('--confirm-deleted') })
    const { confirmationCode } = check.payload as { confirmationCode: string }
    expect((await reboot.verify(confirmationCode)).status).toBe(409)
    expect((await reboot.verifyDeleted(confirmationCode)).status).toBe(409)
    const next = (await reboot.verify()).payload as { confirmationCode: string }
    expect(next.confirmationCode).not.toBe(confirmationCode)
    const after = app.restart()
    expect((await after.verifyDeleted(next.confirmationCode)).status).toBe(200)
    expect((await after.verifyDeleted(next.confirmationCode)).status).toBe(409)
    expect((await after.request(action)).status).toBe(200)
    expect(app.remove).toHaveBeenCalledOnce()
    expect(app.remote.size).toBe(0)
    if (action === 'disable') {
      expect((await after.enable()).status).toBe(200)
      expect((await after.board.syncChatTab(chatId, botId)).ok).toBe(true)
      expect(app.remote.size).toBe(1)
    } else {
      expect(after.store.getGroup(botId, chatId)).toBeUndefined()
    }
  })
})

describe('Tab deletion target and verification boundaries', () => {
  it.each(['same URL other ID', 'changed URL', 'foreign origin', 'other chat', 'non-url', 'duplicate', 'app'])(
    'blocks a conflicting %s before initial deletion and after a lost reply', async fault => {
      const app = fixture()
      expect((await app.board.syncChatTab(chatId, botId)).ok).toBe(true)
      const target = app.remote.get(chatId)!
      const different = { ...target }
      if (fault === 'same URL other ID') different.tabId = 'replacement'
      if (fault === 'changed URL') different.url += '-changed'
      if (fault === 'foreign origin') different.url = 'https://other.example.org'
      if (fault === 'other chat') different.url = target.url!.replace('chat=team', 'chat=other')
      if (fault === 'non-url') different.tabType = 'doc'
      const visible = fault === 'duplicate' ? [target, { ...target, tabId: 'second' }] : [different]
      const changeApp = (current: ReturnType<typeof app.restart>, appId: string) => {
        current.store.upsertBot({ ...current.store.getBot(botId)!, larkAppId: appId })
        app.getTransport.mockReturnValue({
          ...app.transport, state: { ...app.transport.state, larkAppId: appId },
        } as LarkBotTransport)
      }
      if (fault === 'app') changeApp(app, 'replacement')
      app.list.mockResolvedValue(visible)
      expect((await app.request('disable')).status).toBe(409)
      expect(app.remove).not.toHaveBeenCalled()
      changeApp(app, 'app-primary')
      app.list.mockResolvedValueOnce([target])
      app.remove.mockRejectedValueOnce(timeout)
      expect((await app.request('disable')).status).toBe(409)
      const reboot = app.restart()
      app.list.mockResolvedValueOnce([])
      const { confirmationCode } = (await reboot.verify()).payload as { confirmationCode: string }
      expect(confirmationCode).toBeTruthy()
      if (fault === 'app') changeApp(reboot, 'replacement')
      expect((await reboot.verifyDeleted(confirmationCode)).status).toBe(409)
      expect((await reboot.verify()).status).toBe(409)
      expect((await reboot.request('group')).status).toBe(409)
      expect(app.remove).toHaveBeenCalledOnce()
      expect(app.remote.get(chatId)).toEqual(target)
    },
  )

  it.each(['denied', 'visible', 'expired', 'retry', 'new check'])('invalidates a delete check after %s', async fault => {
    const { app, target } = await lostDelete('synced', true)
    const { confirmationCode } = (await app.verify()).payload as { confirmationCode: string }
    expect(confirmationCode).toBeTruthy()
    if (fault === 'visible') app.list.mockResolvedValueOnce([target])
    if (fault === 'denied') app.list.mockRejectedValueOnce({ code: 99991672 })
    if (fault === 'retry') expect((await app.request('disable')).status).toBe(409)
    if (fault === 'new check') expect((await app.verify()).status).toBe(200)
    const clock = fault === 'expired' ? vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_001) : undefined
    try {
      expect((await app.verifyDeleted(confirmationCode)).status).toBe(409)
    } finally {
      clock?.mockRestore()
    }
    expect((await app.restart().verifyDeleted(confirmationCode)).status).toBe(409)
    expect(app.remove).toHaveBeenCalledOnce()
  })

  it('rejects mixed confirmations, cross-chat codes and codes issued for a different operation', async () => {
    const { app } = await lostDelete('synced', true)
    const { confirmationCode } = (await app.verify()).payload as { confirmationCode: string }
    expect((await app.verifyRequest({ confirmAbsent: confirmationCode, confirmDeleted: confirmationCode })).status).toBe(400)
    expect((await app.verifyRequest({ confirmDeleted: confirmationCode }, 'other')).status).toBe(409)
    expect((await app.verifyDeleted(confirmationCode)).status).toBe(200)
    await app.enable()
    app.create.mockRejectedValueOnce(timeout)
    expect((await app.board.syncChatTab(chatId, botId)).ok).toBe(false)
    const check = (await app.verify()).payload as { confirmationCode: string }
    expect((await app.verifyDeleted(check.confirmationCode)).status).toBe(409)
    expect((await app.verify(confirmationCode)).status).toBe(409)
    expect((await app.request('group')).status).toBe(409)
    expect(app.remove).toHaveBeenCalledOnce()
  })

  it('does not issue DELETE if the target cannot be persisted', async () => {
    const app = fixture()
    app.mount()
    vi.spyOn(app.store.topicBoardRepo, 'savePendingTab').mockImplementationOnce(() => { throw new Error('storage failure') })
    expect((await app.request('disable')).status).toBe(409)
    expect(app.remove).not.toHaveBeenCalled()
    expect(app.remote.size).toBe(1)
    expect((await app.restart().request('disable')).status).toBe(200)
    expect(app.remove).toHaveBeenCalledOnce()
  })

  it('does not mistake one empty list for deletion of a synced Tab when it reappears during verification', async () => {
    const app = fixture()
    expect((await app.board.syncChatTab(chatId, botId)).ok).toBe(true)
    app.list.mockResolvedValueOnce([])
    expect((await app.request('disable')).status).toBe(409)
    expect((await app.restart().verify()).status).toBe(409)
    expect(app.remove).not.toHaveBeenCalled()
    expect((await app.restart().request('disable')).status).toBe(200)
    expect(app.remove).toHaveBeenCalledOnce()
  })

  it('keeps the Tab and Pin if a successor enables the Tab before a retry', async () => {
    const { app, target } = await lostDelete('update', false)
    const reboot = app.restart()
    reboot.bind('peer', chatId, true, true)
    reboot.store.topicBoardRepo.upsertBoard({ chatId, botId, boardMessageId: 'kept', pinnedMode: 'pin' })
    expect((await reboot.request('disable')).status).toBe(200)
    for (const action of ['group', 'bot'] as const) {
      expect((await reboot.request(action)).status).toBe(409)
      expect(reboot.store.getGroup(botId, chatId)).toBeDefined()
    }
    expect(app.remote.get(chatId)).toEqual(target)
    expect(app.remove).toHaveBeenCalledOnce()
    expect(app.unpin).not.toHaveBeenCalled()
    expect(reboot.store.topicBoardRepo.getBoard(chatId)?.boardMessageId).toBe('kept')
  })
})

async function confirmedTab() {
  const app = fixture()
  expect((await app.board.syncChatTab(chatId, botId)).ok).toBe(true)
  return { app, target: app.remote.get(chatId)! }
}

describe('confirmed Tab ownership', () => {
  it.each(['same URL', 'new origin', 'one empty read', 'replaced ID', 'changed URL', 'other chat', 'duplicate'])(
    'cannot replace or discard a confirmed Tab on sync after %s', async fault => {
      const { app, target } = await confirmedTab()
      if (fault === 'same URL' || fault === 'new origin') {
        expect((await app.changeBot(botId, { larkAppId: 'replacement' })).status).toBe(200)
        app.getTransport.mockReturnValue({
          ...app.transport, state: { botId, larkAppId: 'replacement' },
        } as LarkBotTransport)
        if (fault === 'new origin') app.moveOrigin()
      }
      if (fault === 'replaced ID') app.remote.set(chatId, { ...target, tabId: 'other' })
      if (fault === 'changed URL') app.remote.set(chatId, { ...target, url: 'https://other.example.org/reassigned' })
      if (fault === 'other chat') app.remote.set(chatId, { ...target, url: target.url!.replace('chat=team', 'chat=other') })
      if (fault === 'duplicate') app.list.mockResolvedValue([target, { ...target, tabId: 'other' }])
      if (fault === 'one empty read') app.list.mockResolvedValueOnce([])
      const next = app.restart()
      expect((await next.board.syncChatTab(chatId, botId)).ok).toBe(false)
      expect(next.store.topicBoardRepo.getBoard(chatId)).toMatchObject({ chatTabId: target.tabId, chatTabUrl: target.url })
      expect(next.store.topicBoardRepo.tabActor(chatId)).toEqual({ chatId, botId, appId: 'app-primary' })
      const reboot = app.restart()
      if (fault === 'one empty read') {
        expect(await reboot.board.syncChatTab(chatId, botId)).toMatchObject({ action: 'unchanged', tabId: target.tabId })
      } else {
        expect((await reboot.verify()).status).toBe(409)
        expect((await reboot.request('disable')).status).toBe(409)
      }
      expect(app.create).toHaveBeenCalledOnce()
      expect(app.remove).not.toHaveBeenCalled()
      expect(app.update).not.toHaveBeenCalled()
    },
  )

  it('keeps ownership when the original app renews a ticket and changes origin', async () => {
    const { app, target } = await confirmedTab()
    app.store.rotateViewerTicketSecret()
    expect(await app.board.syncChatTab(chatId, botId)).toMatchObject({ action: 'updated', tabId: target.tabId })
    const renewed = app.remote.get(chatId)!
    expect(renewed.url).not.toBe(target.url)
    app.moveOrigin()
    const next = app.restart()
    expect(await next.board.syncChatTab(chatId, botId)).toMatchObject({ action: 'updated', tabId: target.tabId })
    expect(app.remote.get(chatId)?.url).toContain('next.example.org')
    expect(app.create).toHaveBeenCalledOnce()
    expect((await next.request('disable')).status).toBe(200)
    expect(app.remove).toHaveBeenCalledWith(chatId, [target.tabId])
  })

  it.each(['bot', 'group'] as const)('protects a Tab maintained by another Pin publisher during %s removal', async action => {
    const { app, target } = await confirmedTab()
    app.bind('peer', chatId, true, true)
    app.store.topicBoardRepo.upsertBoard({ chatId, botId: 'peer', boardMessageId: 'card', pinnedMode: 'pin' })
    expect((await app.request(action)).status).toBe(409)
    const next = app.restart()
    expect(next.store.getGroup(botId, chatId)).toBeDefined()
    expect(next.store.getBot(botId)).toBeDefined()
    expect((await next.board.syncChatTab(chatId, 'peer')).ok).toBe(false)
    expect(next.store.topicBoardRepo.getBoard(chatId)).toMatchObject({ botId: 'peer', boardMessageId: 'card' })
    expect((await next.request('disable', 'peer')).status).toBe(200)
    expect(app.remote.get(chatId)).toEqual(target)
    expect((await next.request(action)).status).toBe(200)
    expect(app.remove).toHaveBeenCalledWith(chatId, [target.tabId])
    expect(app.unpin).not.toHaveBeenCalled()
    expect((await next.enable('peer')).status).toBe(200)
    expect((await next.board.syncChatTab(chatId, 'peer')).ok).toBe(true)
    expect((await app.restart().request('disable', 'peer')).status).toBe(200)
    expect(app.remote.size).toBe(0)
  })

  it.each(['bot', 'group'] as const)('keeps an unrelated %s removal independent of the Tab owner', async action => {
    const { app, target } = await confirmedTab()
    app.bind('peer')
    expect((await app.request(action, 'peer')).status).toBe(200)
    expect(app.store.getGroup('peer', chatId)).toBeUndefined()
    expect(app.remote.get(chatId)).toEqual(target)
    expect((await app.restart().request('disable')).status).toBe(200)
  })

  it.each(['bot', 'group'] as const)('does not lose the original %s if a successor appears during the list read', async action => {
    const { app, target } = await confirmedTab()
    app.bind('peer', chatId, false)
    app.list.mockImplementationOnce(async () => {
      app.store.upsertGroup({ botId: 'peer', chatId, topicChatTabEnabled: 'on' })
      return [target]
    })
    expect((await app.request(action)).status).toBe(409)
    expect(app.remove).not.toHaveBeenCalled()
    expect(app.restart().store.getGroup(botId, chatId)).toBeDefined()
  })

  it('includes a Tab owned outside the current Pin and group indexes in bot removal', async () => {
    const app = fixture()
    app.bind('peer', chatId, true, true)
    app.store.deleteGroup(botId, chatId)
    app.store.topicBoardRepo.upsertBoard({ chatId, botId: 'peer', boardMessageId: 'kept', pinnedMode: 'pin' })
    expect((await app.board.syncChatTab(chatId, botId)).ok).toBe(true)
    expect((await app.request('bot')).status).toBe(409)
    expect(app.store.getBot(botId)).toBeDefined()
    expect(app.remove).not.toHaveBeenCalled()
    expect(app.unpin).not.toHaveBeenCalled()
    app.store.upsertGroup({ botId: 'peer', chatId, topicChatTabEnabled: 'off' })
    expect((await app.request('bot')).status).toBe(200)
    expect(app.remove).toHaveBeenCalledOnce()
    expect(app.unpin).not.toHaveBeenCalled()
  })

  it('checks every affected chat before starting a multi-chat bot removal', async () => {
    const { app } = await confirmedTab()
    app.bind('peer')
    app.bind(botId, 'second')
    app.mount('second', Date.now() + 1_000)
    const blocked = await app.request('bot')
    expect(blocked.status).toBe(409)
    expect(blocked.payload).toMatchObject({ error: expect.stringMatching(/先关闭.*原伙伴.*新伙伴/) })
    expect(app.remove).not.toHaveBeenCalled()
    expect(app.remote.size).toBe(2)
  })

  it.each(['bot', 'group'] as const)('guards the final %s commit if an owned Tab is saved after cleanup', async action => {
    const app = fixture()
    app.mount()
    app.bind('peer', chatId, false)
    const target = app.remote.get(chatId)!
    const clear = app.board.removeChatTab.bind(app.board)
    vi.spyOn(app.board, 'removeChatTab').mockImplementationOnce(async (...args) => {
      const result = await clear(...args)
      app.store.topicBoardRepo.updateBoardTab(chatId, {
        botId, appId: 'app-primary', chatTabId: 'late', chatTabUrl: target.url!,
      })
      return result
    })
    expect((await app.request(action)).status).toBe(409)
    expect(app.restart().store.getGroup(botId, chatId)).toBeDefined()
  })
})

describe('externally removed confirmed Tab', () => {
  it.each([...operations, 'reopen'] as const)('requires two scoped admin reads across restart before %s', async action => {
    const { app } = await confirmedTab()
    app.remote.clear()
    expect((await app.request('disable')).status).toBe(409)
    expect((await app.verify(undefined, chatId, true)).status).toBe(403)
    const first = await app.verify()
    expect(first.payload).toMatchObject({ operation: 'external-delete', message: expect.stringContaining('手动删除') })
    const { confirmationCode } = first.payload as { confirmationCode: string }
    expect(confirmationCode).toBeTruthy()
    expect((await app.verify(confirmationCode)).status).toBe(409)
    expect((await app.verifyDeleted(confirmationCode)).status).toBe(409)
    const code = (await app.verify()).payload as { confirmationCode: string }
    const reboot = app.restart()
    expect((await reboot.verifyDeleted(code.confirmationCode)).status).toBe(200)
    expect((await reboot.verifyDeleted(code.confirmationCode)).status).toBe(409)
    expect(app.remove).not.toHaveBeenCalled()
    expect(app.create).toHaveBeenCalledOnce()
    expect(app.update).not.toHaveBeenCalled()
    if (action === 'reopen') {
      expect((await reboot.enable()).status).toBe(200)
      expect((await reboot.board.syncChatTab(chatId, botId)).ok).toBe(true)
      expect(app.create).toHaveBeenCalledTimes(2)
    } else {
      expect((await reboot.request(action)).status).toBe(200)
    }
  })

  it.each(['returned', 'denied', 'expired', 'other ID', 'changed URL', 'duplicate', 'app', 'peer', 'sync', 'new check', 'in-flight change'])(
    'keeps the target and rejects a stale confirmation after %s', async fault => {
      const { app, target } = await confirmedTab()
      app.remote.clear()
      const { confirmationCode } = (await app.verify()).payload as { confirmationCode: string }
      expect(confirmationCode).toBeTruthy()
      const next = app.restart()
      if (fault === 'returned') app.list.mockResolvedValueOnce([target])
      if (fault === 'denied') app.list.mockRejectedValueOnce({ code: 99991672 })
      if (fault === 'other ID') app.list.mockResolvedValueOnce([{ ...target, tabId: 'other' }])
      if (fault === 'changed URL') app.list.mockResolvedValueOnce([{ ...target, url: target.url + '-changed' }])
      if (fault === 'duplicate') app.list.mockResolvedValueOnce([target, { ...target, tabId: 'second' }])
      if (fault === 'sync') expect((await next.board.syncChatTab(chatId, botId)).ok).toBe(false)
      if (fault === 'new check') expect((await next.verify()).status).toBe(200)
      if (fault === 'peer') {
        next.bind('peer')
        expect((await next.verifyRequest({ confirmDeleted: confirmationCode }, chatId, false, 'peer')).status).toBe(409)
      }
      if (fault === 'app') {
        next.store.upsertBot({ ...next.store.getBot(botId)!, larkAppId: 'replacement' })
        app.getTransport.mockReturnValue({ ...app.transport, state: { botId, larkAppId: 'replacement' } } as LarkBotTransport)
      }
      if (fault === 'in-flight change') app.list.mockImplementationOnce(async () => {
        next.store.topicBoardRepo.updateBoardTab(chatId, {
          botId, appId: 'app-primary', chatTabId: 'replacement', chatTabUrl: target.url!,
        })
        return []
      })
      const clock = fault === 'expired' ? vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_001) : undefined
      try {
        expect((await next.verifyDeleted(confirmationCode)).status).toBe(409)
      } finally {
        clock?.mockRestore()
      }
      const reboot = app.restart()
      expect((await reboot.verifyDeleted(confirmationCode)).status).toBe(409)
      expect(reboot.store.topicBoardRepo.getBoard(chatId)?.chatTabId).toBe(fault === 'in-flight change' ? 'replacement' : target.tabId)
      expect(app.remove).not.toHaveBeenCalled()
      expect(app.create).toHaveBeenCalledOnce()
    },
  )

  it('cannot confirm an external removal for a legacy address without an ID', async () => {
    const app = fixture()
    app.mount()
    app.store.topicBoardRepo.upsertBoard({ botId, chatId, chatTabId: null })
    app.remote.clear()
    expect((await app.verify()).status).toBe(409)
    expect((await app.board.syncChatTab(chatId, botId)).ok).toBe(false)
    expect(app.create).not.toHaveBeenCalled()
    expect(app.remove).not.toHaveBeenCalled()
  })
})

async function splitOwnership(peerTab: boolean, card = true) {
  const { app, target } = await confirmedTab()
  app.bind('peer', chatId, peerTab, card)
  const { collabTeamRepo, topicBoardRepo } = app.store
  collabTeamRepo.upsertTeam({
    id: 'team', name: 'Test', coordinatorMemberId: 'peer',
    members: [botId, 'peer'].map(id => ({ memberId: id, botId: id, roleName: id, roleSummary: 'test' })),
  })
  collabTeamRepo.upsertBinding({ chatId, teamId: 'team', enabled: true, coordinatorMemberId: 'peer' })
  if (card) topicBoardRepo.upsertBoard({
    chatId, botId: 'peer', senderAppId: 'app-peer', boardMessageId: 'kept', boardCreatedAtMs: Date.now(), pinnedMode: 'pin',
  })
  app.list.mockClear()
  app.store.rotateViewerTicketSecret()
  return { app, target }
}

async function refreshByRename(app: Pick<ReturnType<typeof fixture>, 'store' | 'topics'>) {
  const topic = { chatId, topicAnchor: 'topic' }
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    app.store.topicRepo.upsertTopic({ ...topic, ownerBotId: 'peer', title: 'before' })
    expect(app.topics.renameTopic({ ...topic, botId: 'peer', rawTitle: 'after' }).ok).toBe(true)
    await vi.advanceTimersByTimeAsync(2200)
  } finally {
    vi.useRealTimers()
  }
}

describe('Tab renewal after a coordinator and Pin handoff', () => {
  it.each([true, false])('uses only the original app on rename, sync and /tasks tab with peer switch %s', async enabled => {
    const { app, target } = await splitOwnership(enabled)
    const currentTicket = () => new URL(app.remote.get(chatId)!.url!).searchParams.get('ticket')!
    expect(app.viewer.verifyTicket(chatId, currentTicket())).toBe(false)
    await refreshByRename(app)
    expect(app.patch).toHaveBeenCalledOnce()
    expect(app.patch.mock.contexts[0]).toBe(app.getTransport('peer'))
    expect(app.viewer.verifyTicket(chatId, currentTicket())).toBe(true)
    expect(app.update).toHaveBeenCalledOnce()
    app.store.rotateViewerTicketSecret()
    expect((await app.board.syncChatTab(chatId, 'peer')).ok).toBe(false)
    expect(await app.command('tab', 'peer')).toContain('原群绑定')
    expect(await app.board.syncChatTab(chatId, botId)).toMatchObject({ action: 'updated', tabId: target.tabId })
    expect(app.viewer.verifyTicket(chatId, currentTicket())).toBe(true)
    app.store.rotateViewerTicketSecret()
    expect(await app.command('tab')).toContain('已更新')
    expect(app.viewer.verifyTicket(chatId, currentTicket())).toBe(true)
    expect(app.store.getGroup('peer', chatId)?.topicChatTabEnabled).toBe(enabled ? 'on' : 'off')
    expect(app.update).toHaveBeenCalledTimes(3)
    expect(app.list).toHaveBeenCalledTimes(6)
    for (const caller of [...app.list.mock.contexts, ...app.update.mock.contexts]) expect(caller).toBe(app.transport)
    expect(app.create).toHaveBeenCalledOnce()
    expect(app.send).not.toHaveBeenCalled()
    expect(app.store.topicBoardRepo.getBoard(chatId)).toMatchObject({
      chatTabId: target.tabId, boardMessageId: 'kept', botId: 'peer', pinnedMode: 'pin',
    })
    expect(app.store.topicBoardRepo.boardSenderStatus(chatId, 'kept', 'peer', 'app-peer')).toBe('verified')
  })

  it.each([true, false])('recovers an interrupted renewal across restart, applied=%s', async landed => {
    const { app, target } = await splitOwnership(false)
    app.update.mockImplementationOnce(async (chat, input) => {
      if (landed) app.remote.set(chat, { ...input, tabType: 'url' })
      throw timeout
    })
    expect((await app.board.syncChatTab(chatId, botId)).ok).toBe(false)
    const next = app.restart()
    await refreshByRename(next)
    expect(app.update).toHaveBeenCalledTimes(landed ? 1 : 2)
    expect(app.remote.get(chatId)).toMatchObject({ tabId: target.tabId, url: app.update.mock.calls[0]![1].url })
    expect(next.store.topicBoardRepo.pendingTabOperation(chatId)).toBeUndefined()
    expect(next.store.topicBoardRepo.tabActor(chatId)).toEqual({ botId, chatId, appId: 'app-primary' })
    expect(app.patch).toHaveBeenCalledOnce()
    expect(app.send).not.toHaveBeenCalled()
  })

  it.each(['off', 'inherited off', 'disabled', 'unbound', 'departed', 'changed app', 'reconnected', 'disabled during list'])(
    'never borrows the publisher connection when the original app is %s', async fault => {
      const { app, target } = await splitOwnership(true)
      const { store } = app
      if (fault === 'off') app.bind(botId, chatId, false)
      if (fault === 'inherited off') store.upsertGroup({ botId, chatId, topicChatTabEnabled: 'inherit' })
      if (fault === 'disabled') store.upsertBot({ ...store.getBot(botId)!, enabled: false })
      if (fault === 'departed') store.mergeDiscoveredChats(botId, [])
      if (fault === 'unbound') {
        const get = store.getGroup.bind(store)
        vi.spyOn(store, 'getGroup').mockImplementation((id, chat) => id === botId ? undefined : get(id, chat))
        expect(await app.command('tab')).toContain('原群绑定')
      }
      if (fault === 'changed app') {
        store.upsertBot({ ...store.getBot(botId)!, larkAppId: 'replacement' })
        Object.assign(app.transport.state, { larkAppId: 'replacement' })
      }
      if (fault === 'reconnected' || fault === 'disabled during list') {
        app.list.mockImplementation(async () => {
          if (fault === 'disabled during list') store.upsertGroup({ botId, chatId, enabled: false })
          else {
            const peer = app.getTransport('peer')
            const replacement = { ...app.transport } as LarkBotTransport
            app.getTransport.mockImplementation(id => id === botId ? replacement : peer)
          }
          return [target]
        })
      }
      await refreshByRename(app)
      expect(app.patch).toHaveBeenCalledOnce()
      expect((await app.board.syncChatTab(chatId, botId)).ok).toBe(false)
      expect(app.remote.get(chatId)).toEqual(target)
      expect(app.update).not.toHaveBeenCalled()
      expect(app.create).toHaveBeenCalledOnce()
      expect(app.send).not.toHaveBeenCalled()
      expect(store.topicBoardRepo.tabActor(chatId)?.botId).toBe(botId)
    },
  )
})

type MissingTab = 'legacy' | 'before update' | 'after update'

async function externallyRemoved(mode: MissingTab) {
  const app = fixture()
  if (mode === 'legacy') app.mount()
  else expect((await app.board.syncChatTab(chatId, botId)).ok).toBe(true)
  const original = app.remote.get(chatId)!
  if (mode !== 'legacy') {
    app.moveOrigin()
    app.update.mockImplementationOnce(async (chat, input) => {
      if (mode === 'after update') app.remote.set(chat, { ...input, tabType: 'url' })
      throw timeout
    })
    expect((await app.board.syncChatTab(chatId, botId)).ok).toBe(false)
    expect(app.remote.get(chatId)?.url === original.url).toBe(mode === 'before update')
  }
  app.remote.clear()
  app.list.mockClear()
  app.create.mockClear()
  app.update.mockClear()
  return { app, original }
}

describe.each(['legacy', 'before update', 'after update'] as const)('external removal, %s', mode => {
  it.each(['unbind', 'reopen'])('requires two successful admin reads before %s and preserves the Pin', async action => {
    const { app, original } = await externallyRemoved(mode)
    app.bind('peer', chatId, false, true)
    app.store.topicBoardRepo.upsertBoard({ chatId, botId: 'peer', boardMessageId: 'kept', pinnedMode: 'pin' })
    const first = app.restart()
    expect((await first.request('disable')).status).toBe(409)
    app.list.mockClear()
    expect((await first.verify(undefined, chatId, true)).status).toBe(403)
    expect(app.list).not.toHaveBeenCalled()
    const check = await first.verify()
    expect(check.status).toBe(200)
    expect(check.payload).toMatchObject({
      operation: mode === 'legacy' ? 'legacy-external-delete' : 'update-external-delete',
      message: expect.stringMatching(mode === 'legacy' ? /无法核实历史应用.*--confirm-deleted/ : /更新前后.*--confirm-deleted/),
    })
    const { confirmationCode } = check.payload as { confirmationCode: string }
    expect(confirmationCode).toBeTruthy()
    expect(app.list).toHaveBeenCalledOnce()
    const next = app.restart()
    expect(next.store.topicBoardRepo.getBoard(chatId)).toMatchObject({ chatTabId: original.tabId, chatTabUrl: original.url })
    if (mode === 'legacy') expect(next.store.topicBoardRepo.tabActor(chatId)).toBeUndefined()
    expect((await next.verifyDeleted(confirmationCode)).status).toBe(200)
    expect(app.list).toHaveBeenCalledTimes(2)
    expect((await next.verifyDeleted(confirmationCode)).status).toBe(409)
    expect(next.store.topicBoardRepo.getBoard(chatId)).toMatchObject({ botId: 'peer', boardMessageId: 'kept', pinnedMode: 'pin' })
    expect(next.store.topicBoardRepo.getBoard(chatId)?.chatTabId).toBeUndefined()
    expect(next.store.topicBoardRepo.pendingTabOperation(chatId)).toBeUndefined()
    expect(next.store.topicBoardRepo.tabActor(chatId)).toBeUndefined()
    expect(app.remove).not.toHaveBeenCalled()
    expect(app.create).not.toHaveBeenCalled()
    expect(app.update).not.toHaveBeenCalled()
    if (action === 'unbind') expect((await next.request('group')).status).toBe(200)
    else {
      expect((await next.enable()).status).toBe(200)
      expect(await next.board.syncChatTab(chatId, botId)).toMatchObject({ ok: true, action: 'created' })
      expect(app.create).toHaveBeenCalledOnce()
    }
  })

  it.each(['visible', 'different ID', 'reused ID', 'denied', 'peer', 'changed app', 'disabled during read', 'wrong operation'])(
    'retains the target and consumes the code on %s', async fault => {
      const { app, original } = await externallyRemoved(mode)
      const { confirmationCode } = (await app.verify()).payload as { confirmationCode: string }
      expect(confirmationCode).toBeTruthy()
      const next = app.restart()
      if (fault === 'visible') app.list.mockResolvedValueOnce([original])
      if (fault === 'different ID') app.list.mockResolvedValueOnce([{ ...original, tabId: 'different' }])
      if (fault === 'reused ID') app.list.mockResolvedValueOnce([{ ...original, url: 'https://example.org/other' }])
      if (fault === 'denied') app.list.mockRejectedValueOnce({ code: 99991672 })
      if (fault === 'peer') next.bind('peer')
      if (fault === 'changed app') {
        next.store.upsertBot({ ...next.store.getBot(botId)!, larkAppId: 'replacement' })
        Object.assign(app.transport.state, { larkAppId: 'replacement' })
      }
      if (fault === 'disabled during read') app.list.mockImplementationOnce(async () => {
        next.store.upsertGroup({ botId, chatId, enabled: false })
        return []
      })
      const response = fault === 'wrong operation' ? await next.verify(confirmationCode)
        : await next.verifyRequest({ confirmDeleted: confirmationCode }, chatId, false, fault === 'peer' ? 'peer' : botId)
      expect(response.status).toBe(409)
      const reboot = app.restart()
      expect((await reboot.verifyDeleted(confirmationCode)).status).toBe(409)
      expect(reboot.store.topicBoardRepo.getBoard(chatId)).toMatchObject({ chatTabId: original.tabId, chatTabUrl: original.url })
      expect(app.create).not.toHaveBeenCalled()
      expect(app.remove).not.toHaveBeenCalled()
      expect(app.update).not.toHaveBeenCalled()
    },
  )
})

describe('external deletion evidence', () => {
  it.each(['other chat', 'wrong path', 'extra chat', 'no ID'])('rejects a legacy record with %s before reading', async fault => {
    const { app, original } = await externallyRemoved('legacy')
    let url = original.url!
    if (fault === 'other chat') url = url.replace('chat=team', 'chat=other')
    if (fault === 'wrong path') url = url.replace('/workmate/chat-board', '/unrelated')
    if (fault === 'extra chat') url += '&chat=team'
    app.store.topicBoardRepo.upsertBoard({ botId, chatId, chatTabUrl: url, chatTabId: fault === 'no ID' ? null : original.tabId })
    expect((await app.verify()).status).toBe(409)
    expect(app.list).not.toHaveBeenCalled()
    expect(app.store.topicBoardRepo.getBoard(chatId)?.chatTabUrl).toBe(url)
  })

  it.each(['new URL visible', 'new URL changed', 'original ID changed', 'missing actor', 'invalid update URL', 'different operation'])(
    'refuses to clear a previously confirmed update after %s', async fault => {
      const { app, original } = await externallyRemoved('after update')
      const { confirmationCode } = (await app.verify()).payload as { confirmationCode: string }
      expect(confirmationCode).toBeTruthy()
      const next = app.restart()
      const repo = next.store.topicBoardRepo
      const pending = repo.pendingTabOperation(chatId)!
      if (pending.operation !== 'update' || !pending.updateUrl || !pending.actor) throw new Error('Missing pending update')
      if (fault === 'new URL visible') app.list.mockResolvedValueOnce([{ ...original, url: pending.updateUrl }])
      if (fault === 'new URL changed') repo.savePendingTab(chatId, { ...pending, updateUrl: pending.updateUrl + '-changed' })
      if (fault === 'invalid update URL') repo.savePendingTab(chatId, { ...pending, updateUrl: 'https://example.org/other' })
      if (fault === 'original ID changed') repo.upsertBoard({ botId, chatId, chatTabId: 'other' })
      if (fault === 'missing actor') repo.savePendingTab(chatId, { ...pending, actor: undefined })
      if (fault === 'different operation') repo.savePendingTab(chatId, {
        operation: 'delete', actor: pending.actor, receiptId: original.tabId, url: original.url!,
      })
      expect((await next.verifyDeleted(confirmationCode)).status).toBe(409)
      if (['invalid update URL', 'missing actor', 'original ID changed'].includes(fault)) {
        expect((await next.verify()).status).toBe(409)
      }
      if (fault === 'original ID changed') {
        app.remote.set(chatId, original)
        expect((await next.board.syncChatTab(chatId, botId)).ok).toBe(false)
        expect((await next.request('disable')).status).toBe(409)
      }
      expect(repo.pendingTabOperation(chatId)).toBeDefined()
      expect(repo.getBoard(chatId)?.chatTabUrl).toBe(original.url)
      expect(app.remove).not.toHaveBeenCalled()
      expect(app.create).not.toHaveBeenCalled()
      expect(app.update).not.toHaveBeenCalled()
    },
  )
})

describe('independent card and Tab refresh', () => {
  it.each(['card updated', 'patch denied', 'Tab only', 'no card connection', 'fresh link', 'Tab off'])(
    'renews a five-day ticket at most once on rename with %s', async mode => {
      const { app, target } = await splitOwnership(false, mode !== 'Tab only')
      const { store, viewer } = app
      const days = mode === 'fresh link' ? 9 : 5
      const url = viewer.buildBoardUrl(origin, chatId, { ttlMs: days * 86_400_000 })!
      app.remote.set(chatId, { ...target, url })
      store.topicBoardRepo.updateBoardTab(chatId, { botId, appId: 'app-primary', chatTabId: target.tabId, chatTabUrl: url })
      if (mode === 'Tab off') app.bind(botId, chatId, false)
      if (mode === 'patch denied') app.patch.mockRejectedValueOnce({ code: 99991672 })
      if (mode === 'no card connection') app.getTransport.mockImplementation(id => id === botId ? app.transport : undefined)
      await refreshByRename(app)
      const renewed = mode !== 'fresh link' && mode !== 'Tab off'
      const current = app.remote.get(chatId)!
      expect(app.list).toHaveBeenCalledTimes(renewed ? 2 : 0)
      expect(app.update).toHaveBeenCalledTimes(renewed ? 1 : 0)
      expect(app.create).toHaveBeenCalledOnce()
      expect(app.send).not.toHaveBeenCalled()
      expect(app.patch).toHaveBeenCalledTimes(mode === 'Tab only' || mode === 'no card connection' ? 0 : 1)
      expect(current.tabId).toBe(target.tabId)
      const ticket = (link: string) => new URL(link).searchParams.get('ticket')!
      expect(viewer.verifyTicket(chatId, ticket(current.url!))).toBe(true)
      expect(viewer.parseTicketExpiryMs(ticket(current.url!))! > viewer.parseTicketExpiryMs(ticket(url))!).toBe(renewed)
      const board = store.topicBoardRepo.getBoard(chatId)!
      expect(board.chatTabUrl).toBe(current.url)
      if (mode === 'Tab only') expect(board.boardMessageId).toBeUndefined()
      else expect(board).toMatchObject({ boardMessageId: 'kept', botId: 'peer', pinnedMode: 'pin' })
      if (mode === 'patch denied') expect(board.lastError).toContain('99991672')
      if (mode === 'no card connection') expect(board.lastError).toContain('未连接')
    },
  )

  it.each(['card', 'Tab', 'both'])('keeps separate failure and recovery results across restart for %s', async failed => {
    const { app, target } = await splitOwnership(false)
    if (failed !== 'Tab') app.patch.mockRejectedValueOnce({ code: 230027 })
    if (failed !== 'card') app.list.mockRejectedValueOnce({ code: 99991672 })
    const result = await app.board.syncBoardNow(chatId, 'peer')
    expect(result.ok).toBe(failed === 'Tab')
    expect(app.update).toHaveBeenCalledTimes(failed === 'card' ? 1 : 0)
    expect(app.send).not.toHaveBeenCalled()
    const next = app.restart()
    const repo = next.store.topicBoardRepo
    const saved = repo.getBoard(chatId)!
    expect(saved.lastError).toContain(failed === 'Tab' ? '99991672' : '230027')
    if (failed !== 'card') {
      expect(saved.chatTabLastError).toContain('99991672')
      expect(saved.chatTabUrl).toBe(target.url)
    }
    expect((await next.board.syncChatTab(chatId, botId)).ok).toBe(true)
    const recovered = repo.getBoard(chatId)!
    expect(recovered.chatTabLastError).toBeUndefined()
    if (failed === 'Tab') expect(recovered.lastError).toBeUndefined()
    else expect(recovered.lastError).toContain('230027')
    expect(recovered.boardMessageId).toBe('kept')
    expect(recovered.chatTabId).toBe(target.tabId)
    expect(app.update).toHaveBeenCalledOnce()
  })

  it.each(['disable', 'dispose', 'close', 'unbind'])('does not revive the Tab on %s during renewal', async mode => {
    const { app, target } = await splitOwnership(false, false)
    const release = Promise.withResolvers<LarkChatTab[]>()
    app.list.mockImplementationOnce(() => release.promise)
    await refreshByRename(app)
    expect(app.list).toHaveBeenCalledOnce()
    if (mode === 'disable') app.bind(botId, chatId, false)
    if (mode === 'dispose') app.board.dispose()
    if (mode === 'unbind') expect((await app.request('group')).status).toBe(409)
    const close = mode === 'close' ? app.board.removeChatTab(chatId, botId) : undefined
    release.resolve([target])
    if (close) expect((await close).ok).toBe(true)
    await new Promise(resolve => setImmediate(resolve))
    if (mode === 'unbind') {
      // The active queue prevents deletion until the in-flight renewal has finished.
      expect((await app.request('group')).status).toBe(200)
    } else {
      expect(app.update).not.toHaveBeenCalled()
    }
    if (mode === 'close' || mode === 'unbind') {
      expect(app.remote.size).toBe(0)
      expect(app.store.topicBoardRepo.getBoard(chatId)?.chatTabId).toBeUndefined()
    }
    expect(app.create).toHaveBeenCalledOnce()
    expect(app.send).not.toHaveBeenCalled()
  })

  it.each(['callback', 'unpin'])('keeps one renewal when %s suppresses the pending card update', async mode => {
    const { app } = await splitOwnership(false)
    const topic = { chatId, topicAnchor: 'topic', ownerBotId: 'peer', creatorOpenId: 'creator', title: 'before' }
    app.store.topicRepo.upsertTopic(topic)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      for (const rawTitle of ['first', 'second']) {
        expect(app.topics.renameTopic({ ...topic, botId: 'peer', rawTitle }).ok).toBe(true)
      }
      if (mode === 'callback') {
        const result = await app.board.handleCardAction({
          botId: 'peer', larkAppId: 'app-peer', operatorOpenId: 'creator', chatId,
          actionValue: { kind: 'topic_board', op: 'mark_done', chatId, topicAnchor: 'topic' },
        })
        expect(result?.card).toBeDefined()
      } else expect(await app.command('unpin', 'peer')).toContain('已关闭')
      await vi.advanceTimersByTimeAsync(4500)
    } finally {
      vi.useRealTimers()
    }
    expect(app.patch).not.toHaveBeenCalled()
    expect(app.send).not.toHaveBeenCalled()
    expect(app.update).toHaveBeenCalledOnce()
  })

  it('keeps the pending Tab renewal when a manual card refresh has no eligible publisher', async () => {
    const { app } = await splitOwnership(false, false)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      app.board.scheduleRefresh(chatId, botId)
      expect((await app.board.syncBoardNow(chatId, botId)).ok).toBe(false)
      await vi.advanceTimersByTimeAsync(2200)
    } finally {
      vi.useRealTimers()
    }
    expect(app.update).toHaveBeenCalledOnce()
    expect(app.send).not.toHaveBeenCalled()
  })

  it('does not create either surface for a Tab-enabled group without a target', async () => {
    const app = fixture()
    app.bind('peer', chatId, false)
    await refreshByRename(app)
    expect(app.list).not.toHaveBeenCalled()
    expect(app.create).not.toHaveBeenCalled()
    expect(app.send).not.toHaveBeenCalled()
  })
})

async function moveWithLostReceipts(steps: string, confirmed = true) {
  const app = confirmed ? (await confirmedTab()).app : await hiddenReceipt()
  const original = app.remote.get(chatId)!
  let current = app.restart()
  const lastSynced = current.store.topicBoardRepo.getBoard(chatId)?.lastSyncedAtMs
  const attempts: LarkChatTab[] = []
  for (const step of steps.split('-')) {
    app.moveOrigin('https://move-' + attempts.length + '.example.org')
    app.update.mockImplementationOnce(async (chat, input) => {
      const requested = { ...input, tabType: 'url' }
      attempts.push(requested)
      if (step === 'after') app.remote.set(chat, requested)
      throw timeout
    })
    expect((await current.board.syncChatTab(chatId, botId)).ok).toBe(false)
    current = app.restart()
    const board = current.store.topicBoardRepo.getBoard(chatId)!
    expect(board.chatTabUrl).toBe(original.url)
    expect(board.chatTabId).toBe(confirmed ? original.tabId : undefined)
    expect(board.lastSyncedAtMs).toBe(lastSynced)
    expect(board.chatTabLastError).toContain('同步')
  }
  expect(attempts).toHaveLength(steps.split('-').length)
  expect(app.create).toHaveBeenCalledOnce()
  return { app, current, original, attempts }
}

describe('successive Tab moves with lost acknowledgements', () => {
  it.each(['before-after', 'after-before', 'after-after', 'after-after-after', 'after-before-after'])(
    'keeps the original proof through %s and clears only after two admin reads', async steps => {
      const { app, current, original, attempts } = await moveWithLostReceipts(steps)
      const before = current.store.topicBoardRepo.pendingTabOperation(chatId)!
      expect(before).toMatchObject({
        operation: 'update', receiptId: original.tabId, confirmedUrl: original.url, updateUrl: attempts.at(-1)?.url,
      })
      app.remote.clear()
      app.list.mockClear()
      const first = await current.verify()
      expect(first.payload).toMatchObject({ operation: 'update-external-delete' })
      const { confirmationCode } = first.payload as { confirmationCode: string }
      expect(confirmationCode).toBeTruthy()
      const next = app.restart()
      expect(next.store.topicBoardRepo.pendingTabOperation(chatId)).toEqual(before)
      expect((await next.verifyDeleted(confirmationCode)).status).toBe(200)
      expect(app.list).toHaveBeenCalledTimes(2)
      expect((await next.verifyDeleted(confirmationCode)).status).toBe(409)
      expect(next.store.topicBoardRepo.getBoard(chatId)?.chatTabId).toBeUndefined()
      expect(next.store.topicBoardRepo.pendingTabOperation(chatId)).toBeUndefined()
      expect((await app.restart().request('group')).status).toBe(200)
      expect(app.update).toHaveBeenCalledTimes(attempts.length)
      expect(app.remove).not.toHaveBeenCalled()
      expect(app.create).toHaveBeenCalledOnce()
    },
  )

  it.each(['after-before', 'after-after', 'after-after-after'])('resumes the last authorized move after %s', async steps => {
    const { app, current, original, attempts } = await moveWithLostReceipts(steps)
    app.list.mockResolvedValueOnce([])
    const { confirmationCode } = (await current.verify()).payload as { confirmationCode: string }
    expect(confirmationCode).toBeTruthy()
    const next = app.restart()
    expect((await next.verifyDeleted(confirmationCode)).status).toBe(409)
    const restored = await next.board.syncChatTab(chatId, botId)
    expect(restored).toMatchObject({ ok: true, tabId: original.tabId, url: attempts.at(-1)?.url })
    expect(next.store.topicBoardRepo.pendingTabOperation(chatId)).toBeUndefined()
    expect(next.store.topicBoardRepo.getBoard(chatId)?.chatTabLastError).toBeUndefined()
    expect(app.update).toHaveBeenCalledTimes(attempts.length + (steps.endsWith('before') ? 1 : 0))
    app.remote.clear()
    expect((await next.verifyDeleted(confirmationCode)).status).toBe(409)
    expect((await next.verify()).payload).toMatchObject({ operation: 'external-delete' })
    expect(app.create).toHaveBeenCalledOnce()
    expect(app.remove).not.toHaveBeenCalled()
  })

  it.each(['previous', 'requested', 'oldest', 'another ID', 'another address', 'different app', 'denied', 'changed proof', 'new code'])(
    'consumes the code but keeps both targets on %s', async fault => {
      const { app, current, original, attempts } = await moveWithLostReceipts('after-after-after')
      app.remote.clear()
      const { confirmationCode } = (await current.verify()).payload as { confirmationCode: string }
      expect(confirmationCode).toBeTruthy()
      const next = app.restart()
      if (fault === 'previous') app.remote.set(chatId, attempts[1]!)
      if (fault === 'requested') app.remote.set(chatId, attempts[2]!)
      if (fault === 'oldest') app.remote.set(chatId, original)
      if (fault === 'another ID') app.remote.set(chatId, { ...attempts[2]!, tabId: 'other' })
      if (fault === 'another address') app.remote.set(chatId, { ...original, url: origin + '/other' })
      if (fault === 'different app') {
        next.store.upsertBot({ ...next.store.getBot(botId)!, larkAppId: 'changed' })
        Object.assign(app.transport.state, { larkAppId: 'changed' })
      }
      if (fault === 'denied') app.list.mockRejectedValueOnce({ code: 99991672 })
      if (fault === 'changed proof') next.store.topicBoardRepo.upsertBoard({ botId, chatId, chatTabUrl: attempts[1]!.url })
      if (fault === 'new code') expect((await next.verify()).status).toBe(200)
      expect((await next.verifyDeleted(confirmationCode)).status).toBe(409)
      app.remote.clear()
      expect((await next.verifyDeleted(confirmationCode)).status).toBe(409)
      expect(next.store.topicBoardRepo.getBoard(chatId)?.chatTabId).toBe(original.tabId)
      expect(next.store.topicBoardRepo.pendingTabOperation(chatId)).toMatchObject({
        url: attempts[1]!.url, updateUrl: attempts[2]!.url,
      })
      expect(app.update).toHaveBeenCalledTimes(3)
      expect(app.remove).not.toHaveBeenCalled()
    },
  )

  it.each(['wrong app', 'duplicate', 'wrong ID', 'wrong address', 'changed while reading'])(
    'does not carry evidence to a new move with %s', async fault => {
      const { app, current, attempts } = await moveWithLostReceipts('after-after')
      const previous = current.store.topicBoardRepo.pendingTabOperation(chatId)
      const live = attempts[1]!
      app.moveOrigin('https://next.example.org')
      if (fault === 'wrong app') {
        current.store.upsertBot({ ...current.store.getBot(botId)!, larkAppId: 'other' })
        Object.assign(app.transport.state, { larkAppId: 'other' })
      }
      if (fault === 'wrong ID') app.remote.set(chatId, { ...live, tabId: 'other' })
      if (fault === 'wrong address') app.remote.set(chatId, { ...live, url: live.url + '-unrelated' })
      if (fault === 'duplicate') app.list.mockResolvedValueOnce([live, { ...live, tabId: 'other' }])
      if (fault === 'changed while reading') app.list.mockImplementationOnce(async () => {
        current.store.topicBoardRepo.upsertBoard({ botId, chatId, chatTabId: 'changed' })
        return [live]
      })
      expect((await current.board.syncChatTab(chatId, botId)).ok).toBe(false)
      expect(current.store.topicBoardRepo.pendingTabOperation(chatId)).toEqual(previous)
      expect(app.update).toHaveBeenCalledTimes(2)
      expect(app.remove).not.toHaveBeenCalled()
    },
  )

  it.each(['after', 'after-after'])('reconciles a pre-upgrade %s write only with sufficient evidence', async steps => {
    const { app, current, original } = await moveWithLostReceipts(steps)
    const repo = current.store.topicBoardRepo
    const pending = repo.pendingTabOperation(chatId)!
    if (pending.operation !== 'update') throw new Error('Missing pending update')
    const { confirmedUrl: _base, ...old } = pending
    repo.savePendingTab(chatId, old)
    const next = app.restart()
    app.list.mockResolvedValueOnce([])
    expect((await next.verify()).status).toBe(steps === 'after' ? 200 : 409)
    expect(await next.board.syncChatTab(chatId, botId)).toMatchObject({ ok: true, action: 'unchanged', tabId: original.tabId })
    expect(next.store.topicBoardRepo.pendingTabOperation(chatId)).toBeUndefined()
    expect(app.remove).not.toHaveBeenCalled()
  })

  it('does not grant external deletion to a chain that never had a confirmed target', async () => {
    const { app, current } = await moveWithLostReceipts('after-after-after', false)
    app.remote.clear()
    expect((await current.verify()).status).toBe(409)
    expect((await app.restart().request('group')).status).toBe(409)
    expect(app.remove).not.toHaveBeenCalled()
    expect(app.create).toHaveBeenCalledOnce()
  })
})

async function delayedUpdate(mode = 'after readback') {
  const { app, target } = await confirmedTab()
  const shift = (store: LarkBridgeStore, n: number) => {
    if (mode === 'same origin') store.rotateViewerTicketSecret()
    else app.moveOrigin('https://late-' + n + '.example.org')
  }
  shift(app.store, 1)
  app.update.mockRejectedValueOnce(timeout)
  expect((await app.board.syncChatTab(chatId, botId)).ok).toBe(false)
  const late = { ...app.update.mock.calls[0]![1], tabType: 'url' }
  const land = () => app.remote.set(chatId, late)
  const second = app.restart()
  shift(second.store, 2)
  if (mode === 'early') land()
  if (mode === 'before readback') {
    app.list.mockResolvedValueOnce([target]).mockImplementationOnce(async () => {
      land()
      return [late]
    })
  }
  if (mode === 'second timeout') app.update.mockImplementationOnce(async (chat, input) => {
    app.remote.set(chat, { ...input, tabType: 'url' })
    throw timeout
  })
  const moved = await second.board.syncChatTab(chatId, botId)
  expect(moved.ok).toBe(!['before readback', 'second timeout'].includes(mode))
  if (mode === 'fourth confirmed') {
    for (const n of [3, 4]) {
      shift(second.store, n)
      expect((await second.board.syncChatTab(chatId, botId)).ok).toBe(true)
    }
  }
  const latest = app.update.mock.calls.at(-1)![1]
  if (!['early', 'no late write', 'before readback'].includes(mode)) land()
  app.list.mockClear()
  app.update.mockClear()
  return { app, current: app.restart(), late, latest, target }
}

describe('delayed Tab writes after a newer destination', () => {
  it.each(['early', 'no late write', 'before readback', 'after readback', 'second timeout', 'fourth confirmed', 'same origin'])(
    'reconciles only the original ID after restart, %s', async mode => {
      const { app, current, latest, target, late } = await delayedUpdate(mode)
      const repair = !['early', 'no late write'].includes(mode)
      if (mode === 'same origin') {
        expect(current.viewer.verifyTicket(chatId, new URL(late.url).searchParams.get('ticket')!)).toBe(false)
      }
      expect((await current.verify()).status).toBe(409)
      expect(app.update).not.toHaveBeenCalled()
      app.list.mockClear()
      const result = await current.board.syncChatTab(chatId, botId)
      expect(result).toMatchObject({ ok: true, action: repair ? 'updated' : 'unchanged', tabId: target.tabId })
      expect(new URL(result.url!).origin).toBe(new URL(latest.url).origin)
      expect(current.viewer.verifyTicket(chatId, new URL(result.url!).searchParams.get('ticket')!)).toBe(true)
      expect(result.url).not.toBe(late.url)
      expect(app.remote.get(chatId)).toMatchObject({ tabId: target.tabId, url: result.url, isBuiltIn: true })
      expect(app.update).toHaveBeenCalledTimes(repair ? 1 : 0)
      expect(app.list).toHaveBeenCalledTimes(repair ? 2 : 1)
      expect(app.create).toHaveBeenCalledOnce()
      const reboot = app.restart()
      expect(await reboot.board.syncChatTab(chatId, botId)).toMatchObject({ action: 'unchanged', tabId: target.tabId })
      expect((await reboot.request('disable')).status).toBe(200)
      expect((await reboot.request('group')).status).toBe(200)
      expect(app.remove).toHaveBeenCalledWith(chatId, [target.tabId])
    },
  )

  it.each(['wrong ID', 'changed app', 'wrong bot', 'unsent query', 'normal history', 'duplicate', 'wrong chat', 'read denied'])(
    'never accepts %s as the delayed target', async fault => {
      const { app, current, late, latest, target } = await delayedUpdate()
      if (fault === 'wrong ID') app.remote.set(chatId, { ...late, tabId: 'other' })
      if (fault === 'changed app') {
        current.store.upsertBot({ ...current.store.getBot(botId)!, larkAppId: 'changed' })
        Object.assign(app.transport.state, { larkAppId: 'changed' })
      }
      if (fault === 'wrong bot') current.bind('peer')
      if (fault === 'unsent query') app.remote.set(chatId, { ...late, url: late.url + '&manual=true' })
      if (fault === 'normal history') app.remote.set(chatId, target)
      if (fault === 'duplicate') app.list.mockResolvedValue([late, { ...late, tabId: 'other' }])
      if (fault === 'wrong chat') app.remote.set(chatId, { ...late, url: late.url.replace('chat=team', 'chat=other') })
      if (fault === 'read denied') app.list.mockRejectedValue({ code: 99991672 })
      const id = fault === 'wrong bot' ? 'peer' : botId
      expect((await current.board.syncChatTab(chatId, id)).ok).toBe(false)
      expect((await current.verifyRequest({}, chatId, false, id)).status).toBe(409)
      if (fault !== 'wrong bot') {
        expect((await current.request('disable')).status).toBe(409)
        expect((await current.request('group')).status).toBe(409)
      }
      expect(current.store.topicBoardRepo.getBoard(chatId)).toMatchObject({ chatTabId: target.tabId, chatTabUrl: latest.url })
      expect(app.create).toHaveBeenCalledOnce()
      expect(app.remove).not.toHaveBeenCalled()
      expect(app.update).not.toHaveBeenCalled()
    },
  )

  it.each(['disable', 'group', 'bot'] as const)('permits direct %s of the unique original Tab without renewing it', async action => {
    const { app, current, target } = await delayedUpdate()
    expect((await current.request(action)).status).toBe(200)
    expect(app.remove).toHaveBeenCalledWith(chatId, [target.tabId])
    expect(app.update).not.toHaveBeenCalled()
    expect(app.remote.size).toBe(0)
  })

  it.each(['before readback', 'after readback'])('checks a late delivery %s on rename, then stops reading', async mode => {
    const { app, current, latest } = await delayedUpdate(mode)
    current.bind('peer', chatId, false)
    await refreshByRename(current)
    expect(app.update).toHaveBeenCalledOnce()
    expect(app.list).toHaveBeenCalledTimes(2)
    expect(new URL(app.remote.get(chatId)!.url!).origin).toBe(new URL(latest.url).origin)
    await refreshByRename(app.restart())
    expect(app.list).toHaveBeenCalledTimes(2)
    expect(app.send).not.toHaveBeenCalled()
  })

  it.each(['disable', 'external deletion'] as const)('forgets old evidence on %s even if remount reuses the ID', async mode => {
    const { app, current, late, target } = await delayedUpdate('no late write')
    if (mode === 'disable') {
      expect((await current.request('disable')).status).toBe(200)
      expect((await current.enable()).status).toBe(200)
    } else {
      app.remote.clear()
      const { confirmationCode } = (await current.verify()).payload as { confirmationCode: string }
      expect((await current.verifyDeleted(confirmationCode)).status).toBe(200)
    }
    const next = app.restart()
    expect(await next.board.syncChatTab(chatId, botId)).toMatchObject({ action: 'created', tabId: target.tabId })
    app.remote.set(chatId, late)
    expect((await app.restart().board.syncChatTab(chatId, botId)).ok).toBe(false)
    expect(app.create).toHaveBeenCalledTimes(2)
    expect(app.update).not.toHaveBeenCalled()
  })
})

describe('bounded evidence for dispatched Tab updates', () => {
  it.each(['different targets', 'repeated target'])('stops before dropping unresolved attempts for %s', async mode => {
    const { app, target } = await confirmedTab()
    app.moveOrigin()
    for (let n = 0; n < MAX_OUTSTANDING_TAB_UPDATES; n++) {
      if (mode === 'different targets') app.moveOrigin('https://moving-' + n + '.example.org')
      app.update.mockRejectedValueOnce(timeout)
      expect((await app.board.syncChatTab(chatId, botId)).ok).toBe(false)
    }
    const first = app.update.mock.calls[0]![1]
    const next = app.restart()
    app.moveOrigin('https://last.example.org')
    for (let n = 0; n < 3; n++) {
      expect(await next.board.syncChatTab(chatId, botId)).toMatchObject({ ok: false, error: expect.stringContaining('上限') })
    }
    expect(app.update).toHaveBeenCalledTimes(MAX_OUTSTANDING_TAB_UPDATES)
    expect(next.store.topicBoardRepo.getBoard(chatId)?.chatTabUrl).toBe(target.url)
    app.remote.set(chatId, { ...first, tabType: 'url' })
    const result = await app.restart().board.syncChatTab(chatId, botId)
    expect(result).toMatchObject({ ok: true, tabId: target.tabId, action: 'updated' })
    expect(new URL(result.url!).origin).toBe('https://last.example.org')
    expect(app.update).toHaveBeenCalledTimes(MAX_OUTSTANDING_TAB_UPDATES + 1)
    expect(app.create).toHaveBeenCalledOnce()
    expect(app.remove).not.toHaveBeenCalled()
  })

  it('keeps every unresolved destination across newer successes and retires each exact late delivery', async () => {
    const { app, target } = await confirmedTab()
    const late: LarkChatTab[] = []
    for (let n = 0; n < 3; n++) {
      app.moveOrigin('https://pending-' + n + '.example.org')
      app.update.mockRejectedValueOnce(timeout)
      expect((await app.board.syncChatTab(chatId, botId)).ok).toBe(false)
      late.push({ ...app.update.mock.calls.at(-1)![1], tabType: 'url' })
      app.moveOrigin('https://confirmed-' + n + '.example.org')
      expect((await app.board.syncChatTab(chatId, botId)).ok).toBe(true)
    }
    for (const tab of [late[1]!, late[0]!, late[2]!]) {
      app.remote.set(chatId, tab)
      const next = app.restart()
      const restored = await next.board.syncChatTab(chatId, botId)
      expect(restored).toMatchObject({ action: 'updated', tabId: target.tabId })
      expect(new URL(restored.url!).origin).toBe('https://confirmed-2.example.org')
      expect(await next.board.syncChatTab(chatId, botId)).toMatchObject({ action: 'unchanged' })
    }
    app.remote.set(chatId, late[0]!)
    expect((await app.restart().board.syncChatTab(chatId, botId)).ok).toBe(false)
    expect(app.update).toHaveBeenCalledTimes(9)
    expect(app.create).toHaveBeenCalledOnce()
  })

  it('does not accumulate confirmed moves or authorize replay of an ordinary historical URL', async () => {
    const { app, target } = await confirmedTab()
    for (let n = 0; n < MAX_OUTSTANDING_TAB_UPDATES + 2; n++) {
      app.moveOrigin('https://success-' + n + '.example.org')
      expect(await app.board.syncChatTab(chatId, botId)).toMatchObject({ action: 'updated', tabId: target.tabId })
      expect(await app.board.syncChatTab(chatId, botId)).toMatchObject({ action: 'unchanged' })
    }
    app.remote.set(chatId, { ...app.update.mock.calls[0]![1], tabType: 'url' })
    expect((await app.restart().board.syncChatTab(chatId, botId)).ok).toBe(false)
    expect(app.update).toHaveBeenCalledTimes(MAX_OUTSTANDING_TAB_UPDATES + 2)
  })

  it('does not trust a rejected destination or discard a previous timeout', async () => {
    const { app, current, late } = await delayedUpdate('no late write')
    app.moveOrigin('https://rejected.example.org')
    app.update.mockRejectedValueOnce({ code: 99991672 })
    expect((await current.board.syncChatTab(chatId, botId)).ok).toBe(false)
    app.remote.set(chatId, { ...app.update.mock.calls[0]![1], tabType: 'url' })
    app.moveOrigin('https://last.example.org')
    const reboot = app.restart()
    expect((await reboot.board.syncChatTab(chatId, botId)).ok).toBe(false)
    app.remote.set(chatId, late)
    expect((await reboot.board.syncChatTab(chatId, botId)).ok).toBe(true)
    expect(app.update).toHaveBeenCalledTimes(2)
  })

  it('invalidates an absence code if a late address returns, with no verification writes', async () => {
    const { app, current, late, target } = await delayedUpdate('no late write')
    app.list.mockResolvedValueOnce([])
    const { confirmationCode } = (await current.verify()).payload as { confirmationCode: string }
    expect(confirmationCode).toBeTruthy()
    app.remote.set(chatId, late)
    const next = app.restart()
    expect((await next.verifyDeleted(confirmationCode)).status).toBe(409)
    app.remote.clear()
    expect((await next.verifyDeleted(confirmationCode)).status).toBe(409)
    expect(next.store.topicBoardRepo.getBoard(chatId)?.chatTabId).toBe(target.tabId)
    expect(app.update).not.toHaveBeenCalled()
    expect(app.remove).not.toHaveBeenCalled()
  })

  it('requires a successful readback before confirming a repair and retries after restart', async () => {
    const { app, current, late, latest } = await delayedUpdate()
    app.list.mockResolvedValueOnce([late]).mockRejectedValueOnce({ code: 99991672 })
    expect((await current.board.syncChatTab(chatId, botId)).ok).toBe(false)
    expect(current.store.topicBoardRepo.getBoard(chatId)?.chatTabUrl).toBe(latest.url)
    const next = app.restart()
    expect(await next.board.syncChatTab(chatId, botId)).toMatchObject({ ok: true, action: 'unchanged', tabId: late.tabId })
    expect(app.update).toHaveBeenCalledOnce()
  })
})

describe('card patch error ownership', () => {
  it.each([true, false])('clears only the same-card error after recovery with pending Pin=%s', async failedPin => {
    const { app } = await splitOwnership(false)
    if (failedPin) {
      app.pin.mockRejectedValueOnce({ code: 230046 })
      expect((await app.board.syncBoardNow(chatId, 'peer', { ensurePin: true })).ok).toBe(false)
    }
    app.patch.mockRejectedValueOnce({ code: 99991672 })
    expect((await app.board.syncBoardNow(chatId, 'peer')).ok).toBe(false)
    expect(app.store.topicBoardRepo.getBoard(chatId)?.lastError).toContain('99991672')
    const next = app.restart()
    expect(await next.board.syncBoardNow(chatId, 'peer')).toMatchObject({ ok: true, action: 'patched', messageId: 'kept' })
    const record = next.store.topicBoardRepo.getBoard(chatId)!
    if (failedPin) expect(record.lastError).toContain('230046')
    else expect(record.lastError).toBeUndefined()
    expect(record.chatTabLastError).toBeUndefined()
    expect(app.send).not.toHaveBeenCalled()
  })
})

async function pendingUpgrade(
  initial: Pick<LarkChatTab, 'tabName' | 'isBuiltIn'>, count = MAX_OUTSTANDING_TAB_UPDATES, confirmed = false,
) {
  const app = fixture()
  app.mount()
  const tab = { ...app.remote.get(chatId)!, ...initial }
  app.remote.set(chatId, tab)
  if (confirmed) app.store.topicBoardRepo.updateBoardTab(chatId, {
    botId, appId: app.transport.state.larkAppId, chatTabId: tab.tabId, chatTabUrl: tab.url!,
  })
  for (let i = 0; i < count; i++) {
    app.update.mockRejectedValueOnce(timeout)
    expect((await app.board.syncChatTab(chatId, botId)).ok).toBe(false)
  }
  expect(app.update).toHaveBeenCalledTimes(count)
  const upgraded = { ...app.update.mock.calls.at(-1)![1], tabType: 'url' }
  expect(upgraded).toMatchObject({ tabId: tab.tabId, url: tab.url, tabName: '任务看板', isBuiltIn: true })
  return { app, tab, upgraded }
}

describe('same-address Tab upgrade readback across restarts', () => {
  const cap = MAX_OUTSTANDING_TAB_UPDATES
  const old = { tabName: '旧看板', isBuiltIn: false }

  it.each([
    ['name only', { ...old, isBuiltIn: true }, cap],
    ['embed only', { ...old, tabName: '任务看板' }, cap],
    ['both', old, cap],
    ['below cap', old, cap - 1],
    ['single', old, 1],
    ['confirmed', old, cap],
  ] as const)('settles one observed upgrade for %s, then renews the original ID', async (mode, initial, count) => {
    const { app, upgraded } = await pendingUpgrade(initial, count, mode === 'confirmed')
    app.remote.set(chatId, upgraded)
    for (let i = 0; i < 3; i++) {
      const next = app.restart()
      expect(await next.board.syncChatTab(chatId, botId)).toMatchObject({ action: 'unchanged', tabId: upgraded.tabId })
      expect(next.store.topicBoardRepo.outstandingTabUpdates(chatId)).toHaveLength(count - 1)
      expect((await next.verify()).status).toBe(409)
    }
    expect(app.update).toHaveBeenCalledTimes(count)
    const current = app.restart()
    current.store.rotateViewerTicketSecret()
    const renewed = await current.board.syncChatTab(chatId, botId)
    expect(renewed).toMatchObject({ ok: true, action: 'updated', tabId: upgraded.tabId })
    expect(current.viewer.verifyTicket(chatId, new URL(renewed.url!).searchParams.get('ticket')!)).toBe(true)
    expect(current.store.topicBoardRepo.outstandingTabUpdates(chatId)).toHaveLength(count - 1)
    expect(app.update).toHaveBeenCalledTimes(count + 1)
    expect(app.create).not.toHaveBeenCalled()
    expect(app.remove).not.toHaveBeenCalled()
  })

  it.each(['domain', 'key', 'automatic', 'confirmed'])('settles before checking capacity on a direct %s change', async mode => {
    const { app, upgraded } = await pendingUpgrade(old, cap, mode === 'confirmed')
    app.remote.set(chatId, upgraded)
    const current = app.restart()
    if (mode === 'domain') app.moveOrigin()
    else current.store.rotateViewerTicketSecret()
    expect((await current.verify()).status).toBe(409)
    expect(app.update).toHaveBeenCalledTimes(cap)
    expect(current.store.topicBoardRepo.outstandingTabUpdates(chatId)).toHaveLength(cap)
    if (mode === 'automatic') await refreshByRename(current)
    else expect((await current.board.syncChatTab(chatId, botId)).action).toBe('updated')
    const live = app.remote.get(chatId)!
    expect(live.tabId).toBe(upgraded.tabId)
    expect(live.url).not.toBe(upgraded.url)
    expect(new URL(live.url!).origin).toBe(mode === 'domain' ? 'https://next.example.org' : origin)
    expect(current.viewer.verifyTicket(chatId, new URL(live.url!).searchParams.get('ticket')!)).toBe(true)
    const next = app.restart()
    expect((await next.board.syncChatTab(chatId, botId)).action).toBe('unchanged')
    expect(next.store.topicBoardRepo.outstandingTabUpdates(chatId)).toHaveLength(cap - 1)
    expect(app.update).toHaveBeenCalledTimes(cap + 1)
    expect(app.create).not.toHaveBeenCalled()
  })

  it.each(['no change', 'name only', 'embed only', 'missing mode', 'wrong ID', 'wrong app', 'wrong URL', 'duplicate', 'denied'])(
    'keeps the cap and original target on %s', async fault => {
      const { app, tab, upgraded } = await pendingUpgrade(old)
      const live: Omit<typeof upgraded, 'isBuiltIn'> & { isBuiltIn?: boolean } = { ...upgraded }
      if (fault === 'name only') live.isBuiltIn = false
      if (fault === 'embed only') live.tabName = old.tabName
      if (fault === 'missing mode') delete live.isBuiltIn
      if (fault === 'wrong ID') live.tabId = 'replacement'
      if (fault === 'wrong URL') live.url += '&manual=true'
      if (fault === 'duplicate') app.list.mockResolvedValue([live, { ...live, tabId: 'copy' }])
      if (fault === 'denied') app.list.mockRejectedValue({ code: 99991672 })
      if (fault === 'wrong app') {
        app.store.upsertBot({ ...app.store.getBot(botId)!, larkAppId: 'replacement' })
        Object.assign(app.transport.state, { larkAppId: 'replacement' })
      }
      if (fault !== 'no change') app.remote.set(chatId, live)
      app.moveOrigin()
      const next = app.restart()
      expect((await next.board.syncChatTab(chatId, botId)).ok).toBe(false)
      expect(next.store.topicBoardRepo.getBoard(chatId)?.chatTabId).toBe(tab.tabId)
      expect(next.store.topicBoardRepo.outstandingTabUpdates(chatId)).toHaveLength(cap)
      expect(app.update).toHaveBeenCalledTimes(cap)
      expect(app.create).not.toHaveBeenCalled()
      expect(app.remove).not.toHaveBeenCalled()
    },
  )

  it.each(['rejected', 'timeout', 'acknowledged but unreadable'])('does not reuse the observation after the next write is %s', async mode => {
    const { app, upgraded } = await pendingUpgrade(old)
    app.remote.set(chatId, upgraded)
    app.moveOrigin()
    if (mode === 'rejected') app.update.mockRejectedValueOnce({ code: 99991672 })
    if (mode === 'timeout') app.update.mockRejectedValueOnce(timeout)
    if (mode === 'acknowledged but unreadable') app.list.mockResolvedValueOnce([upgraded]).mockRejectedValueOnce({ code: 99991672 })
    const next = app.restart()
    expect((await next.board.syncChatTab(chatId, botId)).ok).toBe(false)
    expect(app.update).toHaveBeenCalledTimes(cap + 1)
    expect(next.store.topicBoardRepo.outstandingTabUpdates(chatId)).toHaveLength(mode === 'timeout' ? cap : cap - 1)
    if (mode === 'timeout') {
      expect((await app.restart().board.syncChatTab(chatId, botId)).ok).toBe(false)
      expect(app.update).toHaveBeenCalledTimes(cap + 1)
      app.remote.set(chatId, { ...app.update.mock.calls.at(-1)![1], tabType: 'url' })
    }
    for (let i = 0; i < 2; i++) {
      const retry = app.restart()
      expect((await retry.board.syncChatTab(chatId, botId)).ok).toBe(true)
      expect(retry.store.topicBoardRepo.outstandingTabUpdates(chatId)).toHaveLength(cap - 1)
    }
    expect(app.update).toHaveBeenCalledTimes(mode === 'rejected' ? cap + 2 : cap + 1)
    app.remote.set(chatId, upgraded)
    const late = app.restart()
    expect(await late.board.syncChatTab(chatId, botId)).toMatchObject({ action: 'updated', tabId: upgraded.tabId })
    expect(late.store.topicBoardRepo.outstandingTabUpdates(chatId)).toHaveLength(cap - 2)
    expect(app.create).not.toHaveBeenCalled()
  })

  it.each(['legacy snapshot', 'missing old mode', 'missing old name'])(
    'requires positive evidence of a pre-write difference for %s', async mode => {
      const initial = mode === 'missing old mode' ? { tabName: '任务看板' } :
        mode === 'missing old name' ? { tabName: '', isBuiltIn: true } : old
      const { app, upgraded } = await pendingUpgrade(initial)
      if (mode === 'legacy snapshot') {
        const repo = app.store.topicBoardRepo
        const pending = repo.pendingTabOperation(chatId)!
        if (pending.operation !== 'update') throw new Error('Expected pending upgrade')
        const { inlineUpgradeName: _proof, ...legacy } = pending
        repo.savePendingTab(chatId, legacy)
      }
      app.remote.set(chatId, upgraded)
      const next = app.restart()
      expect((await next.board.syncChatTab(chatId, botId)).action).toBe('unchanged')
      expect(next.store.topicBoardRepo.outstandingTabUpdates(chatId)).toHaveLength(cap)
      next.store.rotateViewerTicketSecret()
      expect(await app.restart().board.syncChatTab(chatId, botId)).toMatchObject({
        ok: false, error: expect.stringContaining('上限'),
      })
      expect(app.update).toHaveBeenCalledTimes(cap)
    },
  )

  it.each(['name', 'mode'])('keeps a receipt with wrong %s pending until the full target appears', async field => {
    const { app, upgraded } = await pendingUpgrade(old, cap - 1)
    const partial = field === 'name' ? { ...upgraded, tabName: old.tabName } : { ...upgraded, isBuiltIn: false }
    app.update.mockImplementationOnce(async () => {
      app.remote.set(chatId, partial)
      return partial
    })
    expect((await app.board.syncChatTab(chatId, botId)).ok).toBe(false)
    const next = app.restart()
    expect((await next.board.syncChatTab(chatId, botId)).ok).toBe(false)
    expect(next.store.topicBoardRepo.outstandingTabUpdates(chatId)).toHaveLength(cap)
    app.remote.set(chatId, upgraded)
    const complete = app.restart()
    expect((await complete.board.syncChatTab(chatId, botId)).action).toBe('unchanged')
    expect(complete.store.topicBoardRepo.outstandingTabUpdates(chatId)).toHaveLength(cap - 1)
    expect(app.update).toHaveBeenCalledTimes(cap)
  })

  it.each(['sync', 'confirm'])('rejects a change in the upgrade evidence during %s', async mode => {
    const { app, upgraded } = await pendingUpgrade(old, 2, true)
    const repo = app.store.topicBoardRepo
    const pending = repo.pendingTabOperation(chatId)!
    if (pending.operation !== 'update') throw new Error('Expected pending upgrade')
    const change = () => repo.savePendingTab(chatId, { ...pending, inlineUpgradeName: '另一名称' })
    if (mode === 'sync') {
      app.list.mockImplementationOnce(async () => {
        change()
        return [upgraded]
      })
      expect((await app.board.syncChatTab(chatId, botId)).ok).toBe(false)
    } else {
      app.remote.clear()
      const first = await app.verify()
      expect(first.status).toBe(200)
      const { confirmationCode } = first.payload as { confirmationCode: string }
      change()
      expect((await app.restart().verifyDeleted(confirmationCode)).status).toBe(409)
    }
    const restored = app.restart().store.topicBoardRepo
    expect(restored.getBoard(chatId)?.chatTabId).toBe(upgraded.tabId)
    expect(restored.outstandingTabUpdates(chatId)).toHaveLength(2)
    expect(app.update).toHaveBeenCalledTimes(2)
    expect(app.remove).not.toHaveBeenCalled()
  })

  it.each(['domain', 'key', 'two moves', 'rejection', 'timeout'])(
    'settles an upgrade that outlives a later move, %s', async mode => {
      const changes = mode === 'two moves' ? 2 : 1
      const { app, upgraded } = await pendingUpgrade(old, cap - changes)
      for (let i = 0; i < changes; i++) {
        const next = app.restart()
        if (mode === 'key') next.store.rotateViewerTicketSecret()
        else app.moveOrigin('https://next-' + i + '.example.org')
        app.update.mockRejectedValueOnce(timeout)
        expect((await next.board.syncChatTab(chatId, botId)).ok).toBe(false)
      }
      expect(app.update).toHaveBeenCalledTimes(cap)
      app.remote.set(chatId, upgraded)
      if (mode === 'rejection') app.update.mockRejectedValueOnce({ code: 99991672 })
      if (mode === 'timeout') app.update.mockRejectedValueOnce(timeout)
      const first = app.restart()
      const sync = await first.board.syncChatTab(chatId, botId)
      expect(app.update).toHaveBeenCalledTimes(cap + 1)
      expect(sync.ok).toBe(!['rejection', 'timeout'].includes(mode))
      expect(first.store.topicBoardRepo.outstandingTabUpdates(chatId)).toHaveLength(mode === 'timeout' ? cap : cap - 1)
      if (mode === 'timeout') {
        expect((await app.restart().board.syncChatTab(chatId, botId)).ok).toBe(false)
        expect(app.update).toHaveBeenCalledTimes(cap + 1)
        app.remote.set(chatId, { ...app.update.mock.calls.at(-1)![1], tabType: 'url' })
      }
      const next = app.restart()
      const result = await next.board.syncChatTab(chatId, botId)
      expect(result).toMatchObject({ ok: true, tabId: upgraded.tabId })
      expect(next.viewer.verifyTicket(chatId, new URL(result.url!).searchParams.get('ticket')!)).toBe(true)
      expect(next.store.topicBoardRepo.outstandingTabUpdates(chatId)).toHaveLength(cap - 1)
      expect(app.create).not.toHaveBeenCalled()
    },
  )

  it('does not infer an upgrade from a partial starting configuration when only a move was requested', async () => {
    const app = fixture()
    app.mount()
    const tab = app.remote.get(chatId)!
    app.remote.set(chatId, { ...tab, ...old })
    app.moveOrigin()
    for (let i = 0; i < cap; i++) {
      app.update.mockRejectedValueOnce(timeout)
      expect((await app.board.syncChatTab(chatId, botId)).ok).toBe(false)
    }
    app.remote.set(chatId, { ...tab, isBuiltIn: true })
    expect(await app.restart().board.syncChatTab(chatId, botId)).toMatchObject({
      ok: false, error: expect.stringContaining('上限'),
    })
    expect(app.update).toHaveBeenCalledTimes(cap)
  })

  it('does not count an exact same-address receipt twice after a failed list read', async () => {
    const { app, tab } = await pendingUpgrade(old, cap - 1)
    app.list.mockResolvedValueOnce([tab]).mockRejectedValueOnce({ code: 99991672 })
    expect((await app.board.syncChatTab(chatId, botId)).ok).toBe(false)
    expect(app.update).toHaveBeenCalledTimes(cap)
    const next = app.restart()
    expect((await next.board.syncChatTab(chatId, botId)).action).toBe('unchanged')
    expect(next.store.topicBoardRepo.outstandingTabUpdates(chatId)).toHaveLength(cap - 1)
  })
})

describe('different-address Tab arrival and configuration readback', () => {
  const cap = MAX_OUTSTANDING_TAB_UPDATES
  const destination = 'https://current.example.org'

  async function pendingMoves(count = cap, repeated = false) {
    const { app, target } = await confirmedTab()
    for (let i = 0; i < count; i++) {
      app.moveOrigin('https://stage-' + (repeated ? 0 : i) + '.example.org')
      app.update.mockRejectedValueOnce(timeout)
      expect((await app.board.syncChatTab(chatId, botId)).ok).toBe(false)
    }
    expect(app.update).toHaveBeenCalledTimes(count)
    const moves = app.update.mock.calls.map(([, input]) => ({ ...input, tabType: 'url' }))
    if (repeated) expect(new Set(moves.map(tab => tab.url)).size).toBe(1)
    app.moveOrigin(destination)
    const sync = () => app.restart().board.syncChatTab(chatId, botId)
    return { app, target, moves, sync }
  }

  it.each([
    ['first renamed', 0], ['middle renamed', 7], ['last external', cap - 1], ['missing mode', 0],
    ['one missing read', 0], ['below cap', 0], ['repeated URL', 0], ['rotate key', 0],
  ] as const)('settles one exact move before repairing the original ID, %s', async (mode, index) => {
    const count = mode === 'below cap' ? cap - 1 : cap
    const { app, target, moves, sync } = await pendingMoves(count, mode === 'repeated URL')
    const landed = moves[index]!
    const missing = { ...landed, isBuiltIn: undefined }
    const current = mode === 'last external' ? { ...landed, isBuiltIn: false } :
      mode === 'missing mode' ? missing : { ...landed, tabName: '外部改名' }
    app.remote.set(chatId, current)
    const sameOrigin = mode === 'rotate key'
    if (sameOrigin) {
      app.moveOrigin(new URL(landed.url).origin)
      app.store.rotateViewerTicketSecret()
      expect(app.viewer.verifyTicket(chatId, new URL(landed.url).searchParams.get('ticket')!)).toBe(false)
    }
    expect((await app.verify()).status).toBe(409)
    expect(app.store.topicBoardRepo.outstandingTabUpdates(chatId)).toHaveLength(count)
    expect(app.update).toHaveBeenCalledTimes(count)
    if (mode === 'one missing read') app.list.mockResolvedValueOnce([missing])
    const result = await sync()
    expect(result).toMatchObject({ ok: true, tabId: target.tabId, action: 'updated' })
    expect(new URL(result.url!).origin).toBe(sameOrigin ? new URL(landed.url).origin : destination)
    const next = app.restart()
    expect(next.viewer.verifyTicket(chatId, new URL(result.url!).searchParams.get('ticket')!)).toBe(true)
    expect(next.store.topicBoardRepo.outstandingTabUpdates(chatId)).toHaveLength(count - 1)
    expect(app.remote.get(chatId)).toMatchObject({ ...target, url: result.url })
    expect((await sync()).action).toBe('unchanged')
    expect(app.restart().store.topicBoardRepo.outstandingTabUpdates(chatId)).toHaveLength(count - 1)
    expect(app.update).toHaveBeenCalledTimes(count + 1)
    expect(app.create).toHaveBeenCalledOnce()
    expect(app.remove).not.toHaveBeenCalled()
  })

  it.each(['renamed', 'external', 'missing', 'denied'])('does not report success when the final read is %s', async mode => {
    const { app, target, moves, sync } = await pendingMoves()
    app.remote.set(chatId, { ...moves[0]!, tabName: '外部改名' })
    app.list.mockResolvedValueOnce([app.remote.get(chatId)!]).mockImplementationOnce(async () => {
      if (mode === 'denied') throw { code: 99991672 }
      const live = app.remote.get(chatId)!
      if (mode === 'renamed') return [{ ...live, tabName: '外部改名' }]
      return [{ ...live, isBuiltIn: mode === 'external' ? false : undefined }]
    })
    expect((await sync()).ok).toBe(false)
    expect(app.update).toHaveBeenCalledTimes(cap + 1)
    const repo = app.restart().store.topicBoardRepo
    expect(repo.getBoard(chatId)?.chatTabUrl).toBe(target.url)
    expect(repo.outstandingTabUpdates(chatId)).toHaveLength(cap - 1)
    expect(await sync()).toMatchObject({ ok: true, tabId: target.tabId, action: 'unchanged' })
    expect(app.update).toHaveBeenCalledTimes(cap + 1)
  })

  it.each(['earliest', 'latest', 'same destination', 'after confirmation'])(
    'retains exactly one observation through a refused repair for %s', async mode => {
      const confirmed = mode === 'after confirmation'
      const count = confirmed ? cap - 1 : cap
      const { app, moves, sync } = await pendingMoves(count, mode === 'same destination')
      if (confirmed) {
        expect((await sync()).ok).toBe(true)
        app.moveOrigin('https://another.example.org')
      }
      const landed = moves[mode === 'latest' ? count - 1 : 0]!
      app.remote.set(chatId, { ...landed, isBuiltIn: false })
      for (let i = 0; i < 2; i++) {
        app.update.mockRejectedValueOnce({ code: 99991672 })
        expect(await sync()).toMatchObject({ ok: false, error: expect.stringContaining('99991672') })
        expect(app.restart().store.topicBoardRepo.outstandingTabUpdates(chatId)).toHaveLength(count - 1)
      }
      expect(await sync()).toMatchObject({ ok: true, tabId: landed.tabId, action: 'updated' })
      expect(app.restart().store.topicBoardRepo.outstandingTabUpdates(chatId)).toHaveLength(count - 1)
      app.remote.set(chatId, moves[1]!)
      expect(await sync()).toMatchObject({ ok: true, tabId: landed.tabId, action: 'updated' })
      expect(app.restart().store.topicBoardRepo.outstandingTabUpdates(chatId)).toHaveLength(count - 2)
      expect(app.create).toHaveBeenCalledOnce()
    },
  )

  it.each([false, true])('never consumes the same read again after a repair timeout, applied=%s', async applied => {
    const { app, moves, sync } = await pendingMoves(cap, true)
    app.remote.set(chatId, { ...moves[0]!, isBuiltIn: false })
    app.update.mockImplementationOnce(async (chat, input) => {
      if (applied) app.remote.set(chat, { ...input, tabType: 'url' })
      throw timeout
    })
    expect((await sync()).ok).toBe(false)
    expect(app.update).toHaveBeenCalledTimes(cap + 1)
    expect(app.restart().store.topicBoardRepo.outstandingTabUpdates(chatId)).toHaveLength(cap)
    if (!applied) {
      expect(await sync()).toMatchObject({ ok: false, error: expect.stringContaining('上限') })
      app.remote.set(chatId, { ...app.update.mock.calls.at(-1)![1], tabType: 'url' })
    }
    expect((await sync()).action).toBe('unchanged')
    expect(app.restart().store.topicBoardRepo.outstandingTabUpdates(chatId)).toHaveLength(cap - 1)
    expect(app.update).toHaveBeenCalledTimes(cap + 1)
  })

  it.each(['success', 'denied', 'timeout'])('separates arrival from a same-URL repair with %s', async mode => {
    const { app, moves, sync } = await pendingMoves(cap, true)
    const arrived = moves[0]!
    app.remote.set(chatId, { ...arrived, tabName: '外部改名' })
    app.moveOrigin(new URL(arrived.url).origin)
    if (mode === 'denied') app.update.mockRejectedValueOnce({ code: 99991672 })
    if (mode === 'timeout') app.update.mockRejectedValueOnce(timeout)
    expect((await sync()).ok).toBe(mode === 'success')
    expect(app.update).toHaveBeenCalledTimes(cap + 1)
    expect(app.update.mock.calls.at(-1)![1].url).toBe(arrived.url)
    expect(app.restart().store.topicBoardRepo.outstandingTabUpdates(chatId)).toHaveLength(mode === 'timeout' ? cap : cap - 1)
    if (mode === 'timeout') {
      expect(await sync()).toMatchObject({ ok: false, error: expect.stringContaining('上限') })
      app.remote.set(chatId, arrived)
    }
    expect(await sync()).toMatchObject({ ok: true, tabId: arrived.tabId, url: arrived.url })
    expect((await sync()).action).toBe('unchanged')
    expect(app.restart().store.topicBoardRepo.outstandingTabUpdates(chatId)).toHaveLength(cap - 1)
    expect(app.update).toHaveBeenCalledTimes(mode === 'denied' ? cap + 2 : cap + 1)
  })

  it('does not debit an identical earlier attempt after an exact but incomplete move receipt', async () => {
    const { app, moves, sync } = await pendingMoves(cap - 1, true)
    app.moveOrigin(new URL(moves[0]!.url).origin)
    app.update.mockImplementationOnce(async (chat, input) => {
      const landed = { ...input, tabType: 'url', isBuiltIn: false }
      app.remote.set(chat, landed)
      return landed
    })
    expect((await sync()).ok).toBe(false)
    expect(app.remote.get(chatId)?.url).toBe(moves[0]!.url)
    app.moveOrigin(destination)
    expect((await sync()).action).toBe('updated')
    expect(app.restart().store.topicBoardRepo.outstandingTabUpdates(chatId)).toHaveLength(cap - 1)
    expect(app.update).toHaveBeenCalledTimes(cap + 1)
  })

  it.each(['missing mode', 'changed name', 'external'])('counts an observed move without a receipt on %s readback', async mode => {
    const { app, target, moves, sync } = await pendingMoves(cap - 1)
    app.update.mockImplementationOnce(async (chat, input) => {
      app.remote.set(chat, { ...input, tabType: 'url' })
      return undefined
    })
    app.list.mockResolvedValueOnce([target]).mockImplementationOnce(async () => {
      const live = app.remote.get(chatId)!
      if (mode === 'changed name') return [{ ...live, tabName: '外部改名' }]
      return [{ ...live, isBuiltIn: mode === 'external' ? false : undefined }]
    })
    expect(await sync()).toMatchObject({ ok: false, error: expect.stringContaining('内嵌') })
    const repo = app.restart().store.topicBoardRepo
    expect(repo.outstandingTabUpdates(chatId)).toHaveLength(cap - 1)
    expect(repo.getBoard(chatId)?.chatTabUrl).toBe(target.url)
    expect((await sync()).action).toBe('unchanged')
    expect(app.update).toHaveBeenCalledTimes(cap)
    app.remote.set(chatId, moves[0]!)
    expect((await sync()).action).toBe('updated')
    expect(app.restart().store.topicBoardRepo.outstandingTabUpdates(chatId)).toHaveLength(cap - 2)
  })

  it('requires complete configuration even if the list consistently omits the opening mode', async () => {
    const { app, target, moves, sync } = await pendingMoves()
    app.remote.set(chatId, moves[0]!)
    const list = app.list.getMockImplementation()!
    app.list.mockImplementation(async () => [{ ...app.remote.get(chatId)!, isBuiltIn: undefined }])
    for (let i = 0; i < 2; i++) {
      expect(await sync()).toMatchObject({ ok: false, error: expect.stringContaining('内嵌') })
      const repo = app.restart().store.topicBoardRepo
      expect(repo.getBoard(chatId)?.chatTabUrl).toBe(target.url)
      expect(repo.outstandingTabUpdates(chatId)).toHaveLength(cap - 1)
    }
    app.list.mockImplementation(list)
    expect(await sync()).toMatchObject({ ok: true, action: 'unchanged', tabId: target.tabId })
    expect(app.update).toHaveBeenCalledTimes(cap + 2)
  })

  it('retains the observed earlier address but never trusts the refused destination', async () => {
    const { app, target, moves, sync } = await pendingMoves()
    const arrived = { ...moves[0]!, isBuiltIn: false }
    app.remote.set(chatId, arrived)
    app.update.mockRejectedValueOnce({ code: 99991672 })
    expect(await sync()).toMatchObject({ ok: false, error: expect.stringContaining('99991672') })
    app.remote.set(chatId, { ...app.update.mock.calls.at(-1)![1], tabType: 'url' })
    expect((await sync()).ok).toBe(false)
    expect(app.update).toHaveBeenCalledTimes(cap + 1)
    app.remote.set(chatId, arrived)
    expect(await sync()).toMatchObject({ ok: true, action: 'updated', tabId: target.tabId })
    expect(app.restart().store.topicBoardRepo.outstandingTabUpdates(chatId)).toHaveLength(cap - 1)
  })

  it.each(['wrong ID', 'other app', 'wrong URL', 'wrong type', 'duplicate', 'not applied', 'read denied'])(
    'cannot release a slot or recreate the Tab on %s', async fault => {
      const { app, target, moves, sync } = await pendingMoves()
      const live = { ...moves[0]!, tabName: '外部改名' }
      if (fault === 'wrong ID') live.tabId = 'other'
      if (fault === 'wrong URL') live.url += '&extra=1'
      if (fault === 'wrong type') live.tabType = 'doc'
      if (fault === 'duplicate') app.list.mockResolvedValue([live, { ...live, tabId: 'copy' }])
      if (fault === 'not applied') live.url = target.url!
      if (fault === 'read denied') app.list.mockRejectedValue({ code: 99991672 })
      if (fault === 'other app') {
        app.store.upsertBot({ ...app.store.getBot(botId)!, larkAppId: 'other' })
        Object.assign(app.transport.state, { larkAppId: 'other' })
      }
      app.remote.set(chatId, live)
      expect((await sync()).ok).toBe(false)
      const current = app.restart()
      expect((await current.verify()).status).toBe(409)
      expect(current.store.topicBoardRepo.outstandingTabUpdates(chatId)).toHaveLength(cap)
      expect(current.store.topicBoardRepo.getBoard(chatId)?.chatTabUrl).toBe(target.url)
      expect(app.update).toHaveBeenCalledTimes(cap)
      expect(app.create).toHaveBeenCalledOnce()
      expect(app.remove).not.toHaveBeenCalled()
    },
  )
})
