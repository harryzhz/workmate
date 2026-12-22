import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { LarkBotTransport, LarkChatTab } from '@workmate/channel-lark'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { handleGroupCommand } from '../../cli/bin/commands/group-command.mjs'
import type { LarkBridgeManager } from '../src/bridge-manager.js'
import { dispatchLarkApiRequest } from '../src/http-api.js'
import { handleSlashCommand, type SlashCommandHost } from '../src/slash-commands.js'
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
  const update = vi.fn(async (chat: string, input: { tabId: string; url: string; tabName: string; isBuiltIn: boolean }) => {
    const tab = { ...input, tabType: 'url' }
    remote.set(chat, tab)
    return tab
  })
  const unpin = vi.fn(async (_id: string) => {})
  const transport = {
    state: { botId, larkAppId: 'app-primary' }, listChatTabs: list, createChatTab: create,
    updateChatTab: update, deleteChatTabs: remove, unpinMessage: unpin,
  } as unknown as LarkBotTransport
  const getTransport = vi.fn((): LarkBotTransport | undefined => transport)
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
    function request(action: typeof operations[number]) {
      return dispatchLarkApiRequest(ctx, manager as unknown as LarkBridgeManager, {
        method: action === 'disable' ? 'PUT' : 'DELETE',
        path: action === 'bot' ? '/bots/' + botId : '/groups/' + botId + '/' + chatId,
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
    function verify(code?: string, chat = chatId, cli = false) {
      return dispatchLarkApiRequest(ctx, manager as unknown as LarkBridgeManager, {
        method: 'POST', path: '/groups/' + botId + '/' + chat + '/topic-tab/verify',
        body: { confirmAbsent: code }, principalKind: cli ? 'cli' : 'owner', isCliAuthenticated: cli,
      })
    }
    async function command(args: string) {
      let message = ''
      await handleSlashCommand({ ...manager, ctx, topics } as unknown as SlashCommandHost, {
        bot: store.getBot(botId)!, chatId, chatType: 'group', command: { name: 'tasks', args },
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
    return { store, board, manager, request, enable, verify, putGroup, changeBot, command, bind, mount, close }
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
  function moveOrigin() { currentOrigin = 'https://next.example.org' }
  return {
    ...app, remote, create, update, list, remove, unpin, getTransport, transport, syncBot, invalidateAccess,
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
    const response = await app.verify(body.confirmAbsent)
    expect(response.status).toBe(200)
    return response.payload
  })
  const printJson = vi.fn()
  const run = (flags: Record<string, unknown>) => handleGroupCommand({
    endpoint: origin, positionals: ['group', 'verify-tab', botId, chatId],
    flags, apiRequest, adminHeaders: () => headers, printJson, readPipedStdin: async () => '',
  })
  await expect(run({ 'confirm-absent': true })).rejects.toThrow('用法')
  expect(apiRequest).not.toHaveBeenCalled()
  await run({})
  const { confirmationCode } = printJson.mock.calls[0]![0]
  expect(confirmationCode).toBeTruthy()
  await run({ 'confirm-absent': confirmationCode })
  expect(app.store.topicBoardRepo.getBoard(chatId)?.chatTabUrl).toBeUndefined()
  expect(app.create).toHaveBeenCalledOnce()
  expect(app.remove).not.toHaveBeenCalled()
  expect((await app.board.syncChatTab(chatId, botId)).ok).toBe(true)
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
    const saved = repo.pendingTabCreation(chatId)!
    expect(saved.receiptId).toBe('new')
    const stale = { code: 'stale', botId, appId: 'app-primary', expiresAtMs: Date.now() + 600_000 }
    app.list.mockResolvedValue([])
    for (const code of [undefined, stale.code]) {
      repo.savePendingTab(chatId, { ...saved, verification: stale })
      const response = await reboot.verify(code)
      expect(response.status).toBe(409)
      expect(response.payload).toMatchObject({ ok: false, error: expect.stringContaining('回执') })
      expect(response.payload).not.toHaveProperty('confirmationCode')
      expect(repo.pendingTabCreation(chatId)).toMatchObject({ receiptId: 'new' })
      expect(repo.pendingTabCreation(chatId)?.verification).toBeUndefined()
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
    expect(repo.pendingTabCreation(chatId)).toBeUndefined()
  })

  it('treats a legacy receipt ID alone as proof even with a previously issued confirmation', async () => {
    const app = await hiddenReceipt()
    const verification = { code: 'old', botId, appId: 'app-primary', expiresAtMs: Date.now() + 600_000 }
    const url = app.remote.get(chatId)!.url!
    app.store.topicBoardRepo.savePendingTab(chatId, { receiptId: 'new', url, verification })
    app.list.mockResolvedValue([])
    const reboot = app.restart()
    expect((await reboot.verify('old')).status).toBe(409)
    expect((await reboot.verify()).payload).not.toHaveProperty('confirmationCode')
    expect((await reboot.board.syncChatTab(chatId, botId)).ok).toBe(false)
    expect(app.create).toHaveBeenCalledOnce()
    expect(reboot.store.topicBoardRepo.pendingTabCreation(chatId)?.receiptId).toBe('new')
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
      expect(reboot.store.topicBoardRepo.pendingTabCreation(chatId)).toBeUndefined()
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
