import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { LarkBotTransport } from '@workmate/channel-lark'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { LarkBridgeStore } from '../src/store.js'
import { TopicBoardService } from '../src/topics/topic-board-service.js'
import { TopicBoardViewerService, WORKMATE_CHAT_TASKS_PATH } from '../src/topics/topic-board-viewer.js'
import { TopicService } from '../src/topics/topic-service.js'

const HOUR = 3_600_000
const origin = 'https://workmate.example.com'

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'workmate-tab-ready-'))
  const store = new LarkBridgeStore(dir)
  const ctx = { logger: { warn: vi.fn() } } as unknown as Context
  const viewer = new TopicBoardViewerService(store)
  const connected = new Map<string, LarkBotTransport>()
  const getTransport = (id: string) => connected.get(id)
  const topics = new TopicService({ ctx, store, getTransport })
  let now = Date.now()
  const service = new TopicBoardService({
    ctx, store, topics, getTransport,
    getAdvertisedWebOrigin: () => origin,
    sessionWebUrl: () => '',
    buildPublicBoardUrl: (base, chat) => viewer.buildBoardUrl(base, chat, { nowMs: now }),
    now: () => now,
  })
  onTestFinished(() => {
    service.dispose()
    topics.dispose()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  // The newest registration is scanned first. Each bot belongs to only its own group.
  function tab(id: string, kind: 'legacy' | 'expiring' = 'legacy') {
    const chatId = 'oc_' + id
    const bot = store.upsertBot({
      id, name: id, larkAppId: 'cli_' + id, larkAppSecret: 'sec_test', defaultWorkingDir: dir,
    })
    store.upsertGroup({ botId: id, chatId, enabled: true, topicBoardEnabled: 'off', topicChatTabEnabled: 'on' })
    const ttlMs = kind === 'expiring' ? HOUR : undefined
    const url = new URL(viewer.buildBoardUrl(origin, chatId, { nowMs: now, ttlMs })!)
    if (kind === 'expiring') url.pathname = WORKMATE_CHAT_TASKS_PATH
    const remote = { tabId: id, tabType: 'url', tabName: 'Task', url: url.href }
    store.topicBoardRepo.updateBoardTab(chatId, {
      botId: id, chatTabId: id, chatTabUrl: remote.url, updatedAtMs: ++now,
    })
    const list = vi.fn(async () => [remote])
    const create = vi.fn()
    const update = vi.fn(async (_chat: string, input: { url: string }) => {
      remote.url = input.url
      return remote
    })
    const transport = {
      state: { botId: id, larkAppId: bot.larkAppId, enabled: true, connected: true },
      listChatTabs: list, updateChatTab: update, createChatTab: create,
    } as unknown as LarkBotTransport
    const connect = () => connected.set(id, transport)
    function expectUpdatedOnce() {
      expect(list).toHaveBeenCalledTimes(1)
      expect(create).not.toHaveBeenCalled()
      expect(update).toHaveBeenCalledTimes(1)
      expect(update).toHaveBeenCalledWith(chatId, { tabId: id, tabName: 'Task', url: remote.url })
      expect(store.topicBoardRepo.getBoard(chatId)?.chatTabUrl).toBe(remote.url)
      const target = new URL(remote.url)
      expect(target.pathname).toBe(WORKMATE_CHAT_TASKS_PATH)
      expect(target.searchParams.get('chat')).toBe(chatId)
      expect(viewer.verifyTicket(chatId, target.searchParams.get('ticket')!, now)).toBe(true)
    }
    return { connect, list, update, create, remote, expectUpdatedOnce }
  }
  return { service, tab, repo: store.topicBoardRepo, advance: (hours: number) => { now += hours * HOUR } }
}

function blockedScan() {
  const f = fixture()
  const slow = f.tab('slow')
  slow.connect()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  slow.list.mockImplementationOnce(async () => {
    entered.resolve()
    await release.promise
    return [slow.remote]
  })
  return { ...f, slow, entered: entered.promise, resume: release.resolve, fail: release.reject }
}

describe('chat tab maintenance during connection recovery', () => {
  it.each(['legacy', 'expiring'] as const)('coalesces ready events and repairs a skipped %s tab before expiry', async kind => {
    const { service, tab, slow, entered, resume, advance } = blockedScan()
    const late = tab('late', kind)
    const missing = tab('missing')
    missing.connect()
    missing.list.mockResolvedValue([])
    const scan = service.maintainChatTabs()
    await entered
    late.connect()
    const signals = Array.from({ length: 8 }, () => service.maintainChatTabs('ready'))
    await setImmediate()
    const earlyReads = late.list.mock.calls.length
    resume()
    await Promise.all([scan, ...signals])
    expect(earlyReads).toBe(0)
    advance(2)
    late.expectUpdatedOnce()
    slow.expectUpdatedOnce()

    // The removed remote tab stays stale, exposing redundant scans even when fresh URLs skip I/O.
    expect(missing.list).toHaveBeenCalledTimes(2)
    expect(missing.update).not.toHaveBeenCalled()
    expect(missing.create).not.toHaveBeenCalled()
  })

  it('consumes a second ready event arriving during the catch-up pass', async () => {
    const { service, tab, slow, entered, resume } = blockedScan()
    const late = tab('late')
    const last = tab('last')
    const signals: Promise<void>[] = []
    late.list.mockImplementationOnce(async () => {
      last.connect()
      signals.push(service.maintainChatTabs('ready'))
      return [late.remote]
    })
    const scan = service.maintainChatTabs()
    await entered
    late.connect()
    signals.push(service.maintainChatTabs('ready'))
    resume()
    await scan
    await Promise.all(signals)
    slow.expectUpdatedOnce()
    late.expectUpdatedOnce()
    last.expectUpdatedOnce()
  })

  it('still handles a queued ready event when a remote read fails', async () => {
    const { service, tab, slow, entered, fail } = blockedScan()
    const late = tab('late')
    const scan = service.maintainChatTabs()
    await entered
    late.connect()
    const signal = service.maintainChatTabs('ready')
    fail(new Error('tab query failed'))
    await Promise.all([scan, signal])
    late.expectUpdatedOnce()
    expect(slow.list).toHaveBeenCalledTimes(2)
    expect(slow.update).toHaveBeenCalledTimes(1)
  })

  it('propagates a failed scan after consuming a ready notification and releases the scanner', async () => {
    const { service, tab, repo } = fixture()
    const late = tab('late')
    const failure = new Error('cannot enumerate tabs')
    vi.spyOn(repo, 'listBoards').mockImplementationOnce(() => {
      late.connect()
      void service.maintainChatTabs('ready')
      throw failure
    })
    await expect(service.maintainChatTabs()).rejects.toBe(failure)
    late.expectUpdatedOnce()
    const next = tab('next')
    next.connect()
    await service.maintainChatTabs('ready')
    next.expectUpdatedOnce()
    late.expectUpdatedOnce()
  })

  it('ignores overlapping periodic ticks without postponing a later ready event', async () => {
    const { service, tab, slow, entered, resume, advance } = blockedScan()
    const late = tab('late')
    const scan = service.maintainChatTabs()
    await entered
    late.connect()
    const tick = service.maintainChatTabs()
    resume()
    await Promise.all([scan, tick])
    advance(2)
    await service.maintainChatTabs()
    expect(late.list).not.toHaveBeenCalled()
    await service.maintainChatTabs('ready')
    late.expectUpdatedOnce()
    slow.expectUpdatedOnce()
  })

  it('discards queued ready events and stops the in-flight write on disposal', async () => {
    const { service, tab, slow, entered, resume } = blockedScan()
    const late = tab('late')
    const scan = service.maintainChatTabs()
    await entered
    late.connect()
    const signal = service.maintainChatTabs('ready')
    service.dispose()
    resume()
    await Promise.all([scan, signal])
    expect(late.list).not.toHaveBeenCalled()
    expect(slow.update).not.toHaveBeenCalled()
    expect(late.update).not.toHaveBeenCalled()
  })
})
