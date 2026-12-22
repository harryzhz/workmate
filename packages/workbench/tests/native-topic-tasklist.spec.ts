import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import {
  buildFeishuThreadAppLink, LarkBotTransport, parseSlashCommand,
  type NativeTask, type NativeTaskList, type TopicStatus,
} from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { handleSlashCommand, type SlashCommandHost } from '../src/slash-commands.js'
import { LarkBridgeStore } from '../src/store.js'
import { BridgeDatabase, DB_FILENAME } from '../src/storage/database.js'
import { ALL_MIGRATIONS } from '../src/storage/migrations/index.js'
import { NativeTopicService } from '../src/topics/native-topic-service.js'
import { TopicService } from '../src/topics/topic-service.js'

const chatId = 'oc_fixture'
const anchor = 'om_fixture'
const manager = 'maintainer'
const peer = 'peer'
const cleanups: (() => void)[] = []

afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
  vi.useRealTimers()
})

interface Request {
  url: string
  method: string
  data?: Record<string, unknown>
  params?: Record<string, string>
}

// Only replace the SDK boundary. Use real commands, connection identity, events and SQLite.
function remoteTasks() {
  const tasks = new Map<string, NativeTask>()
  const staleMembers = new Map<string, NonNullable<NativeTask['members']>>()
  const delayed = new Map<string, () => void>()
  const lists: NativeTaskList[] = []
  const sections = [{ guid: 'default', name: '默认', is_default: true }]
  const events: string[] = []
  const faults = new Map<string, number | 'lost' | 'timeout' | 'delayed' | Error>()
  const after = vi.fn(async (_key: string) => {})
  const request = vi.fn(async ({ url, method, data, params }: Request) => {
    const path = url.replace(/^\/open-apis\/task\/v2\//, '')
    const key = method + ' ' + path
    events.push(key)
    const fault = faults.get(key)
    faults.delete(key)
    if (fault instanceof Error) throw fault
    if (fault === 'timeout') throw new Error('timeout without a receipt')
    if (typeof fault === 'number') {
      await after(key)
      return { code: fault, msg: 'secret upstream details' }
    }
    const page = (items: unknown[]) => params?.page_token
      ? { items, has_more: false } : { items: [], has_more: true, page_token: 'last' }
    const [, id, op] = path.split('/')
    let result: object
    if (key === 'POST tasklists') {
      const guid = 'list-' + lists.length
      const list = {
        ...data, guid, owner: { type: 'app', id: 'app-' + manager },
        url: 'https://applink.feishu.cn/client/todo/task_list?guid=' + guid,
      }
      lists.push(list)
      result = { tasklist: list }
    } else if (key === 'GET tasklists') result = page(lists)
    else if (key === 'GET tasklists/list-0') result = { tasklist: lists[0] }
    else if (key === 'GET tasklists/list-0/tasks') result = page([...tasks.values()].map(({ guid }) => ({ guid })))
    else if (key === 'GET sections') {
      if (params?.resource_id !== 'list-0' || params.resource_type !== 'tasklist') throw new Error('wrong list')
      result = page(sections)
    } else if (key === 'POST sections') {
      const section = { guid: 'section-' + sections.length, name: String(data!.name), is_default: false }
      sections.push(section)
      result = { section }
    } else if (key.startsWith('PATCH sections/')) {
      const section = sections.find((item) => item.guid === id)!
      Object.assign(section, data!.section)
      result = { section }
    } else if (key === 'POST tasks') {
      const guid = 'task-' + tasks.size
      const task = { ...data, guid }
      tasks.set(guid, task)
      result = { task }
    } else {
      const original = tasks.get(id!)!
      if (!original) throw new Error('unexpected request ' + key)
      let task = original
      if (method === 'PATCH') task = { ...task, ...data!.task as NativeTask }
      else if (op === 'add_tasklist') task = { ...task, tasklists: [data!] }
      else if (op === 'remove_members' || op === 'add_members') {
        const apply = () => {
          const latest = tasks.get(id!)!
          const members = [...latest.members!]
          for (const member of (data as NativeTask).members!) {
            const index = members.findIndex((m) => m.type === member.type && m.id === member.id && m.role === member.role)
            if (op === 'add_members' && index < 0) members.push(member)
            if (op === 'remove_members' && index >= 0) members.splice(index, 1)
          }
          tasks.set(id!, { ...latest, members })
        }
        if (fault === 'delayed') {
          delayed.set(key, apply)
          throw new Error('timeout before the change is visible')
        }
        apply()
        task = tasks.get(id!)!
      } else if (method !== 'GET') throw new Error('unexpected operation')
      if (method !== 'GET') tasks.set(id!, task)
      const stale = method === 'GET' && staleMembers.get(id!)
      result = { task: stale ? { ...task, members: stale } : task }
    }
    await after(key)
    if (fault === 'lost') throw new Error('request timed out')
    return { code: 0, data: structuredClone(result) }
  })
  return { request, tasks, lists, sections, events, faults, after, staleMembers, delayed }
}

function setup(legacy?: 37 | 39) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const dir = mkdtempSync(join(tmpdir(), 'native-tasks-'))
  if (legacy) {
    const db = new BridgeDatabase(join(dir, DB_FILENAME), {
      migrations: ALL_MIGRATIONS.filter((m) => m.version <= legacy),
    })
    db.prepare(`INSERT INTO native_topic_lists (chat_id, bot_id, app_id, list_name, list_guid)
      VALUES (?, ?, ?, 'legacy', 'list-0')`).run(chatId, manager, 'app-' + manager)
    db.prepare(`INSERT INTO native_topic_tasks (chat_id, topic_anchor, create_token, creating)
      VALUES (?, ?, 'legacy-marker', 1)`).run(chatId, anchor)
    if (legacy === 39) {
      db.exec("UPDATE native_topic_tasks SET creating = 0, task_guid = 'task-0'")
      db.prepare(`INSERT INTO native_topic_assignee_changes
        (create_token, change_id, task_guid, list_guid, bot_id, app_id, operation, target_app)
        VALUES ('legacy-marker', 'legacy-change', 'task-0', 'list-0', ?, ?, 'add', ?)`)
        .run(manager, 'app-' + manager, 'app-' + manager)
    }
    db.close()
  }
  const remote = remoteTasks()
  let close: (() => void) | undefined
  cleanups.push(() => { close?.(); rmSync(dir, { recursive: true, force: true }) })
  function start() {
    close?.()
    const store = new LarkBridgeStore(dir)
    const ctx = { logger: { warn: vi.fn() } } as unknown as Context
    const transports = new Map<string, LarkBotTransport>()
    function connect(id: string) {
      const bot = store.getBot(id)!
      store.mergeDiscoveredChats(id, [{ chatId, name: 'fixture', botId: id, botName: id, larkAppId: bot.larkAppId }])
      const transport = new LarkBotTransport(bot, { onMessage: async () => {} })
      Object.defineProperty(transport, 'client', { value: { request: remote.request } })
      transports.set(id, transport)
    }
    for (const id of [manager, peer, 'successor']) {
      if (!store.getBot(id)) {
        store.upsertBot({
          id, name: id, larkAppId: 'app-' + id, larkAppSecret: 'fixture',
          defaultWorkingDir: dir, topicStatusReaction: false, adminUsers: ['admin'],
        })
        store.upsertGroup({ chatId, botId: id, enabled: true, topicBoardEnabled: 'off' })
      }
      connect(id)
    }
    const getTransport = (id: string) => transports.get(id)
    const topics = new TopicService({ ctx, store, getTransport: () => undefined })
    const nativeTopics = new NativeTopicService({ store, topics, getTransport, warn: vi.fn() })
    const host = { store, topics, nativeTopics, ctx } as unknown as SlashCommandHost
    const command = async (args = 'native', botId = manager, sender = 'admin', type: 'user' | 'bot' = 'user') => {
      const reply = vi.fn(async (_text: string) => {})
      await handleSlashCommand(host, {
        bot: store.getBot(botId)!, chatId, chatType: 'group', senderOpenId: sender, senderType: type,
        messageId: 'command', command: parseSlashCommand('/tasks ' + args)!,
        routeKey: 'fixture:thread', workingDir: dir, workspaceName: 'fixture', reply,
      })
      return reply.mock.calls[0]![0]
    }
    const seed = (topicAnchor = anchor, status: TopicStatus = 'active', threadId = 'omt_' + topicAnchor) =>
      store.topicRepo.upsertTopic({
        chatId, topicAnchor, rootMessageId: topicAnchor, ownerBotId: peer, title: '交付 ' + topicAnchor,
        status, threadId, latestSessionId: 'private-session', creatorName: 'private-name',
      })
    const rename = (rawTitle: string) => topics.renameTopic({ chatId, topicAnchor: anchor, botId: peer, rawTitle })
    close = () => { nativeTopics.dispose(); topics.dispose(); store.close() }
    return { ...remote, nativeTopics, store, topics, seed, command, connect, rename, restart: start }
  }
  return start()
}

const flush = () => vi.advanceTimersByTimeAsync(600)
const target = { chatId, topicAnchor: anchor, botId: peer }

function shareElsewhere(app: ReturnType<typeof setup>) {
  const list = app.lists[0]!
  app.lists[0] = { ...list, members: [...list.members!, { id: 'elsewhere', type: 'chat', role: 'viewer' }] }
}

function retryCommand(message: string) {
  const command = message.match(/native retry [a-f0-9]{12}/)?.[0]
  expect(command).toBeDefined()
  return command!
}

function taskCreates(app: ReturnType<typeof setup>) {
  return app.request.mock.calls.filter(([req]) => req.method === 'POST' && req.url.endsWith('/v2/tasks'))
    .map(([req]) => req.data!)
}

describe('native Feishu task lists', () => {
  it('requires explicit human admin opt-in and leaves other groups out of the initial import', async () => {
    const app = setup()
    app.seed()
    app.store.topicRepo.upsertTopic({ chatId: 'another', topicAnchor: anchor, ownerBotId: peer, title: 'private-title' })
    app.rename('新标题 https://example.invalid/?ticket=hidden')
    expect(await app.command('native', manager, 'visitor')).toContain('管理员')
    expect(await app.command('native', manager, 'admin', 'bot')).toContain('人类管理员')
    await flush()
    expect(app.request).not.toHaveBeenCalled()
    const messages = await Promise.all([app.command(), app.command('native', peer)])
    expect(messages[0]).toContain('群顶')
    expect(messages[0]).toContain('https://applink.feishu.cn/client/todo/task_list?guid=list-0')
    expect(messages[1]).toBe(messages[0])
    expect(app.lists).toHaveLength(1)
    expect(app.lists[0]?.members).toEqual([{ type: 'chat', id: chatId, role: 'viewer' }])
    expect(app.sections.map((s) => s.name)).toEqual(['进行中', '待确认', '已完成'])
    expect(app.tasks.size).toBe(1)
    expect(app.tasks.get('task-0')).toMatchObject({
      summary: '新标题 [链接已隐藏]', completed_at: '0',
      members: [{ type: 'app', id: 'app-peer', role: 'assignee' }],
      origin: { href: { url: buildFeishuThreadAppLink(chatId, 'omt_' + anchor) } },
      tasklists: [{ tasklist_guid: 'list-0', section_guid: 'default' }],
    })
    expect(JSON.stringify(app.request.mock.calls)).not.toMatch(/hidden|private-|ticket=/)
    expect(await app.restart().command('native', peer)).toBe(messages[0])
    expect(app.lists).toHaveLength(1)
    expect(app.tasks.size).toBe(1)
  })

  it('updates title, waiting, completion and reopen on the same task, then stops across restarts', async () => {
    const app = setup()
    app.seed()
    await app.command()
    const wait = { chatId, chatType: 'group', sessionId: 'private-session', interactionId: 'question', replyToMessageId: anchor }
    app.rename('修订标题')
    await app.topics.markWaitingBySession({ ...wait, reason: 'ask_user' })
    await flush()
    expect(app.tasks.get('task-0')).toMatchObject({
      summary: '修订标题', tasklists: [{ section_guid: 'section-1' }], completed_at: '0',
    })
    const done = await app.topics.markDone(target)
    await app.topics.markActiveAfterInteractionBySession(wait)
    await flush()
    expect(app.tasks.get('task-0')).toMatchObject({
      completed_at: String(done!.closedAtMs), tasklists: [{ section_guid: 'section-2' }],
    })
    await app.topics.reopenTopic(target)
    await flush()
    expect(app.tasks.get('task-0')).toMatchObject({ completed_at: '0', tasklists: [{ section_guid: 'default' }] })
    expect(await app.command('native off', peer)).toContain('保留')
    const before = app.events.length
    app.rename('停用后')
    await app.topics.markDone(target)
    const reloaded = app.restart()
    reloaded.nativeTopics.resume(manager, [chatId])
    reloaded.rename('重启后')
    await flush()
    expect(app.events).toHaveLength(before)
    await reloaded.command()
    expect(app.tasks.get('task-0')?.summary).toBe('重启后')
    expect(app.tasks.size).toBe(1)
  })

  it('resumes bounded batches past the card limit and omits unavailable thread links', async () => {
    const app = setup()
    for (let i = 0; i < 24; i++) app.seed('item-' + i, i === 0 ? 'done' : 'active', '')
    expect(await app.command()).toContain('待同步')
    expect(app.tasks.size).toBe(10)
    const reloaded = app.restart()
    reloaded.nativeTopics.resume(manager, [chatId])
    await vi.advanceTimersByTimeAsync(1500)
    expect(app.tasks.size).toBe(24)
    expect([...app.tasks.values()].every((t) => !t.origin)).toBe(true)
    expect([...app.tasks.values()].filter((t) => t.completed_at !== '0')).toHaveLength(1)
  })

  it.each(['POST tasklists', 'POST tasks', 'POST sections'])('recovers a lost %s receipt after restart without duplication', async (key) => {
    const app = setup()
    app.seed()
    app.faults.set(key, 'lost')
    expect(await app.command()).toContain('未完成')
    expect(await app.restart().command()).toContain('已同步')
    expect(app.lists).toHaveLength(1)
    expect(app.tasks.size).toBe(1)
    expect(app.sections).toHaveLength(3)
  })

  it('does not replace an inaccessible list or write to a list shared with another group', async () => {
    const app = setup()
    app.seed()
    app.faults.set('POST tasklists', 99991672)
    expect(await app.command()).toContain('task:tasklist:write')
    expect(await app.command()).toContain('已同步')
    app.faults.set('GET tasklists/list-0', 1470403)
    expect(await app.command()).toContain('恢复访问权限')
    app.lists[0] = { ...app.lists[0], members: [{ id: 'elsewhere', type: 'chat', role: 'viewer' }] }
    app.rename('不得外发')
    const count = app.events.length
    await flush()
    expect(app.events).toHaveLength(count)
    expect(await app.command()).toContain('只读权限')
    expect(app.events.slice(count)).toEqual(['GET tasklists/list-0'])
    expect(app.lists).toHaveLength(1)
  })

  it.each(['list_guid', 'enabled', 'task_guid'])('surfaces SQLite %s failure and reuses the remote object on retry', async (column) => {
    const app = setup()
    app.seed()
    const table = column === 'task_guid' ? 'native_topic_tasks' : 'native_topic_lists'
    app.store.db.exec('CREATE TRIGGER deny_write BEFORE UPDATE OF ' + column + ' ON ' + table +
      " BEGIN SELECT RAISE(ABORT, 'fixture'); END")
    expect(await app.command()).toContain('本地保存')
    app.store.db.exec('DROP TRIGGER deny_write')
    expect(await app.command()).toContain('已同步')
    expect(app.lists).toHaveLength(1)
    expect(app.tasks.size).toBe(1)
  })

  it.each(['off', 'left', 'switch', 'reconnect'])('prevents the next write after %s during an in-flight read', async (action) => {
    const app = setup()
    app.seed()
    await app.command()
    app.rename('过期更新')
    app.after.mockImplementation(async (key) => {
      if (key !== 'GET tasks/task-0') return
      if (action === 'off') await app.command('native off')
      if (action === 'left') app.store.mergeDiscoveredChats(manager, [])
      if (action === 'switch') app.store.upsertBot({ ...app.store.getBot(manager), larkAppId: 'switched' })
      if (action === 'reconnect') app.connect(manager)
    })
    expect(await app.command()).not.toContain('已同步')
    expect(app.tasks.get('task-0')?.summary).not.toBe('过期更新')
    expect(app.events.at(-1)).toBe('GET tasks/task-0')
    if (action === 'switch' || action === 'off') expect(app.store.nativeTopicRepo.get(chatId)?.enabled).toBe(0)
  })

  it('keeps a new revision arriving during a patch and retries a partial failure in place', async () => {
    const app = setup()
    app.seed()
    await app.command()
    app.rename('首次更新')
    app.after.mockImplementation(async (key) => {
      if (key === 'PATCH tasks/task-0') app.rename('最新更新')
    })
    await flush()
    app.after.mockReset()
    await flush()
    expect(app.tasks.get('task-0')?.summary).toBe('最新更新')
    await app.topics.markDone(target)
    app.faults.set('POST tasks/task-0/add_tasklist', 1470403)
    expect(await app.command()).toContain('未完成')
    expect(await app.command()).toContain('已同步')
    expect(app.tasks.get('task-0')?.tasklists?.[0]?.section_guid).toBe('section-2')
    expect(app.tasks.size).toBe(1)
  })

  it('retains a delayed create receipt when stopped and never starts a second list', async () => {
    const app = setup()
    app.seed()
    app.after.mockImplementationOnce(async () => { await app.command('native off') })
    expect(await app.command()).toContain('已停止')
    expect(app.events).toEqual(['POST tasklists'])
    expect(app.store.nativeTopicRepo.get(chatId)).toMatchObject({ enabled: 0, list_guid: 'list-0' })
    expect(await app.restart().command()).toContain('已同步')
    expect(app.lists).toHaveLength(1)
  })

  it('updates the real owner and a late thread link and stops on unexpected recipients', async () => {
    const app = setup()
    app.seed(anchor, 'active', '')
    await app.command()
    app.store.topicRepo.updateOwnerBotId(chatId, anchor, manager)
    app.store.topicRepo.upsertTopic({ ...target, ownerBotId: manager, threadId: 'omt_late' })
    expect(await app.command()).toContain('已同步')
    expect(app.tasks.get('task-0')).toMatchObject({
      members: [{ type: 'app', role: 'assignee', id: 'app-' + manager }],
      description: buildFeishuThreadAppLink(chatId, 'omt_late'),
    })
    app.tasks.set('task-0', { ...app.tasks.get('task-0'), members: [{ type: 'user', role: 'follower', id: 'unexpected' }] })
    app.rename('不可分享')
    expect(await app.command()).toContain('额外成员')
    expect(app.tasks.get('task-0')?.summary).not.toBe('不可分享')
  })

  it('keeps a failed task pending across restart until membership and access are restored', async () => {
    const app = setup()
    app.seed()
    app.faults.set('POST tasks', 1470403)
    expect(await app.command()).toContain('未完成')
    const reloaded = app.restart()
    reloaded.store.mergeDiscoveredChats(manager, [])
    reloaded.nativeTopics.resume(peer, [chatId])
    await flush()
    expect(app.tasks.size).toBe(0)
    reloaded.connect(manager)
    reloaded.nativeTopics.resume(manager, [chatId])
    await flush()
    expect(app.tasks.size).toBe(1)
    expect(app.lists).toHaveLength(1)
  })
  it.each(['changed', 'unreadable'] as const)('halts the entire batch on %s sharing after a task read', async (fault) => {
    const app = setup()
    for (let i = 0; i < 14; i++) app.seed('item-' + i)
    app.after.mockImplementation(async (key) => {
      if (key !== 'GET tasks/task-0') return
      if (fault === 'changed') shareElsewhere(app)
      else app.faults.set('GET tasklists/list-0', 1470403)
    })
    expect(await app.command()).toContain('未完成')
    expect(app.tasks.size).toBe(1)
    expect(app.store.nativeTopicRepo.outstanding(chatId)).toBeGreaterThanOrEqual(13)
    const count = app.events.length
    await vi.advanceTimersByTimeAsync(2500)
    expect(app.events).toHaveLength(count)
    app.after.mockReset()
    app.lists[0] = { ...app.lists[0], members: [{ type: 'chat', id: chatId, role: 'viewer' }] }
    const resumed = app.restart()
    await resumed.command()
    await vi.advanceTimersByTimeAsync(2000)
    expect(app.lists).toHaveLength(1)
    expect(app.tasks.size).toBe(14)
    expect(resumed.store.nativeTopicRepo.outstanding(chatId)).toBe(0)
  })

  it.each(['title', 'owner', 'link', 'move'] as const)('checks sharing after detail before changing %s', async (change) => {
    const app = setup()
    app.seed(anchor, 'active', '')
    await app.command()
    if (change === 'title') app.rename('新内容')
    if (change === 'owner') app.store.topicRepo.updateOwnerBotId(chatId, anchor, manager)
    if (change === 'link') app.store.topicRepo.upsertTopic({ ...target, ownerBotId: peer, threadId: 'omt_late' })
    if (change === 'move') await app.topics.markDone(target)
    const count = app.events.length
    app.after.mockImplementation(async (key) => {
      if (key === 'GET tasks/task-0') shareElsewhere(app)
    })
    expect(await app.command()).toContain('只读权限')
    expect(app.events.slice(count).every((key) => key.startsWith('GET '))).toBe(true)
    expect(app.store.nativeTopicRepo.outstanding(chatId)).toBe(1)
  })

  it.each(['list', 'task'])('rechecks %s sharing between PATCH and a move', async (kind) => {
    const app = setup()
    app.seed()
    await app.command()
    await app.topics.markDone(target)
    app.after.mockImplementation(async (key) => {
      if (key !== 'PATCH tasks/task-0') return
      if (kind === 'list') shareElsewhere(app)
      else app.tasks.set('task-0', {
        ...app.tasks.get('task-0'), members: [{ type: 'app', id: 'foreign', role: 'assignee' }],
      })
    })
    expect(await app.command()).toContain('未完成')
    expect(app.events).not.toContain('POST tasks/task-0/add_tasklist')
    expect(app.store.nativeTopicRepo.outstanding(chatId)).toBe(1)
  })

  it('rechecks list membership before modifying each section', async () => {
    const app = setup()
    app.seed()
    app.after.mockImplementation(async (key) => {
      if (key === 'PATCH sections/default') shareElsewhere(app)
    })
    expect(await app.command()).toContain('只读权限')
    expect(app.sections).toHaveLength(1)
    expect(app.tasks.size).toBe(0)
  })

  it('fully scans then requires a scoped admin confirmation to recreate an undelivered list', async () => {
    const app = setup()
    app.seed()
    app.faults.set('POST tasklists', 'timeout')
    expect(await app.command()).toContain('未完成')
    const resumed = app.restart()
    const retry = retryCommand(await resumed.command())
    expect(await resumed.command(retry, peer, 'visitor')).toContain('管理员')
    expect(await resumed.command('native retry 000000000000')).toContain('无效')
    expect(app.events.filter((key) => key === 'POST tasklists')).toHaveLength(1)
    const responses = await Promise.all([resumed.command(retry), resumed.command(retry)])
    expect(responses.every((response) => response.includes('已同步'))).toBe(true)
    expect(app.events.filter((key) => key === 'GET tasklists')).toHaveLength(4)
    expect(app.lists).toHaveLength(1)
    expect(app.tasks.size).toBe(1)
    expect(await resumed.command(retry)).toContain('无效')
  })

  it('recovers a late remote list instead of replaying a confirmed create', async () => {
    const app = setup()
    app.faults.set('POST tasklists', 'lost')
    await app.command()
    const delayed = app.lists.pop()!
    const retry = retryCommand(await app.command())
    app.lists.push(delayed)
    expect(await app.restart().command(retry)).toContain('已同步')
    expect(app.events.filter((key) => key === 'POST tasklists')).toHaveLength(1)
  })

  it('replays an unchanged task within the window only with the original request and identity', async () => {
    const app = setup()
    app.seed()
    app.faults.set('POST tasks', 'timeout')
    expect(await app.command()).toContain('未完成')
    const resumed = app.restart()
    expect(await resumed.command('native', peer)).toContain('已同步')
    const creates = taskCreates(app)
    expect(creates).toHaveLength(2)
    expect(creates[1]).toEqual(creates[0])
    expect(app.tasks.size).toBe(1)
  })

  it.each(['rename', 'expired'] as const)('requires confirmation and rotates the attempt token after %s', async (reason) => {
    const app = setup()
    app.seed()
    app.faults.set('POST tasks', 'timeout')
    await app.command()
    const resumed = app.restart()
    if (reason === 'rename') resumed.rename('新标题')
    else resumed.store.db.exec('UPDATE native_topic_tasks SET attempted_at_ms = 1')
    const retry = retryCommand(await resumed.command())
    expect(taskCreates(app)).toHaveLength(1)
    expect(await resumed.command(retry)).toContain('已同步')
    const creates = taskCreates(app)
    expect(creates).toHaveLength(2)
    expect(creates[0]!.client_token).not.toBe(creates[1]!.client_token)
    expect(creates[0]!.extra).toBe(creates[1]!.extra)
    if (reason === 'rename') expect(app.tasks.get('task-0')?.summary).toBe('新标题')
    expect(await resumed.command(retry)).toContain('无效')
  })

  it.each(['list', 'task'])('does not infer absence from incomplete pages or conflicting %s candidates', async (kind) => {
    const app = setup()
    app.seed()
    const create = kind === 'list' ? 'POST tasklists' : 'POST tasks'
    const scan = kind === 'list' ? 'GET tasklists' : 'GET tasklists/list-0/tasks'
    app.faults.set(create, 'lost')
    await app.command()
    app.after.mockImplementation(async (key) => {
      if (key === scan) app.faults.set(scan, 'timeout')
    })
    const partial = await app.command()
    expect(partial).toContain('未完成')
    expect(partial).not.toContain('native retry')
    app.after.mockReset()
    if (kind === 'list') app.lists.push({ ...app.lists[0], guid: 'another' })
    else app.tasks.set('another', { ...app.tasks.get('task-0'), guid: 'another' })
    expect(await app.command()).toContain('未完成')
    expect(app.events.filter((key) => key === create)).toHaveLength(1)
  })

  it('does not grant v37 intents a new replay window on upgrade', async () => {
    const app = setup(37)
    app.lists.push({
      guid: 'list-0', owner: { type: 'app', id: 'app-' + manager },
      members: [{ type: 'chat', id: chatId, role: 'viewer' }],
      url: 'https://applink.feishu.cn/client/todo/task_list?guid=list-0',
    })
    app.seed()
    const retry = retryCommand(await app.command())
    expect(taskCreates(app)).toHaveLength(0)
    expect(await app.command(retry)).toContain('已同步')
    expect(app.tasks.get('task-0')?.extra).toBe('legacy-marker')
  })

  it('recovers a renamed task by marker after a rejected replay', async () => {
    const app = setup()
    app.seed()
    app.faults.set('POST tasks', 'lost')
    await app.command()
    const original = app.tasks.get('task-0')!
    app.tasks.delete('task-0')
    app.faults.set('POST tasks', 1470403)
    expect(await app.command()).toContain('未完成')
    app.rename('重命名后')
    app.tasks.set('task-0', { ...original, summary: '远端标题' })
    expect(await app.restart().command()).toContain('已同步')
    expect(taskCreates(app)).toHaveLength(2)
    expect(app.tasks.size).toBe(1)
    expect(app.tasks.get('task-0')?.summary).toBe('重命名后')
  })

  it('consumes confirmation only after a fresh complete scan and invalidates it on off', async () => {
    const app = setup()
    app.faults.set('POST tasklists', 'timeout')
    await app.command()
    const retry = retryCommand(await app.command())
    app.faults.set('GET tasklists', 'timeout')
    expect(await app.command(retry)).toContain('未完成')
    await app.command('native off')
    expect(await app.command(retry)).toContain('无效')
    expect(app.events.filter((key) => key === 'POST tasklists')).toHaveLength(1)
    const next = retryCommand(await app.command())
    expect(next).not.toBe(retry)
    expect(await app.command(next)).toContain('已同步')
  })

  it('does not record a dispatched create when the pre-write check fails', async () => {
    const app = setup()
    app.seed()
    app.after.mockImplementation(async (key) => {
      if (key === 'GET sections' && app.sections.length === 3) shareElsewhere(app)
    })
    expect(await app.command()).toContain('只读权限')
    expect(taskCreates(app)).toHaveLength(0)
    expect(app.store.nativeTopicRepo.pending(chatId, 1)[0]?.creating).toBe(0)
    app.after.mockReset()
    app.lists[0] = { ...app.lists[0], members: [{ id: chatId, type: 'chat', role: 'viewer' }] }
    expect(await app.command()).toContain('已同步')
    expect(app.tasks.size).toBe(1)
  })
})

describe('native task assignee handoff', () => {
  const add = 'POST tasks/task-0/add_members'
  const remove = 'POST tasks/task-0/remove_members'
  const member = (id: string) => ({ type: 'app', role: 'assignee', id: 'app-' + id })
  const next = 'successor'

  async function handoff() {
    const app = setup()
    app.seed()
    expect(await app.command()).toContain('已同步')
    expect(app.tasks.get('task-0')?.members).toEqual([member(peer)])
    app.store.topicRepo.updateOwnerBotId(chatId, anchor, manager)
    return app
  }

  function reassign(app: ReturnType<typeof setup>) {
    const restarted = app.restart()
    restarted.store.topicRepo.updateOwnerBotId(chatId, anchor, next)
    restarted.seed('second')
    return restarted
  }

  async function expectRecovered(app: ReturnType<typeof setup>, owner = next) {
    expect(await app.command()).toContain('已同步')
    expect(app.store.nativeTopicRepo.get(chatId)?.blocked).toBe(0)
    expect(app.store.nativeTopicRepo.outstanding(chatId)).toBe(0)
    expect(app.tasks.size).toBe(2)
    expect(app.tasks.get('task-0')?.members).toEqual([member(owner)])
    expect(app.tasks.get('task-1')?.members).toEqual([member(peer)])
    const writes = app.events.filter((event) => !event.startsWith('GET '))
    expect(await app.command()).toContain('已同步')
    expect(app.events.filter((event) => !event.startsWith('GET '))).toEqual(writes)
  }

  it.each([add, remove])('recovers %s with a lost receipt after restart and targets only the newest owner', async (key) => {
    const app = await handoff()
    app.faults.set(key, 'lost')
    expect(await app.command()).toContain('未完成')
    expect(app.tasks.get('task-0')?.members).toEqual(key === add ? [member(manager)] : [])
    const before = app.events.length
    await expectRecovered(reassign(app))
    expect(app.events.slice(before).filter((event) => event === remove)).toHaveLength(key === add ? 1 : 0)
  })

  it.each([add, remove])('retires %s only when the request was definitely not sent', async (key) => {
    const app = await handoff()
    app.faults.set(key, Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }))
    expect(await app.command()).toContain('未完成')
    expect(app.tasks.get('task-0')?.members).toEqual(key === add ? [] : [member(peer)])
    const restarted = reassign(app)
    await expectRecovered(restarted)
    app.tasks.set('task-0', { ...app.tasks.get('task-0'), members: [member(key === add ? manager : peer)] })
    const before = app.events.length
    expect(await restarted.command()).toContain('额外成员')
    expect(app.events.slice(before).every((event) => event.startsWith('GET '))).toBe(true)
  })

  function pending(app: ReturnType<typeof setup>) {
    return app.store.db.prepare('SELECT change_id, operation, acknowledged FROM native_topic_assignee_changes').get()
  }

  it('preserves an unknown v39 operation through upgrade without assuming a receipt', async () => {
    const app = setup(39)
    app.lists.push({
      guid: 'list-0', owner: { type: 'app', id: 'app-' + manager },
      members: [{ type: 'chat', id: chatId, role: 'viewer' }],
      url: 'https://applink.feishu.cn/client/todo/task_list?guid=list-0',
    })
    app.tasks.set('task-0', {
      guid: 'task-0', extra: 'legacy-marker', members: [], tasklists: [{ tasklist_guid: 'list-0', section_guid: 'default' }],
    })
    app.seed()
    expect(await app.command()).toContain('升级前')
    expect(pending(app)).toMatchObject({ change_id: 'legacy-change', acknowledged: 0 })
    expect(app.events).not.toContain(add)
    app.tasks.set('task-0', { ...app.tasks.get('task-0'), members: [member(manager)] })
    await expectRecovered(reassign(app))
  })

  it('keeps the intent if saving the successful acknowledgement fails', async () => {
    const app = await handoff()
    app.store.db.exec(`CREATE TRIGGER deny_ack BEFORE UPDATE OF acknowledged ON native_topic_assignee_changes
      WHEN NEW.operation = 'add' BEGIN SELECT RAISE(ABORT, 'ack failed'); END`)
    expect(await app.command()).toContain('本地保存')
    app.store.db.exec('DROP TRIGGER deny_ack')
    expect(pending(app)).toMatchObject({ operation: 'add', acknowledged: 0 })
    app.staleMembers.set('task-0', [])
    const restarted = reassign(app)
    expect(await restarted.command()).toContain('结果未知')
    expect(app.events.filter((key) => key === add)).toHaveLength(1)
    app.staleMembers.clear()
    await expectRecovered(restarted)
  })

  describe.each([false, true])('delayed visibility with restart=%s', (restart) => {
    it.each(['late add', 'accepted add', 'late removal'])('waits for the original %s before changing owners', async (scenario) => {
      let app = await handoff()
      const removing = scenario === 'late removal'
      const accepted = scenario === 'accepted add'
      const operation = removing ? remove : add
      if (accepted) {
        app.after.mockImplementation(async (key) => {
          if (key === add) app.staleMembers.set('task-0', [])
        })
      } else app.faults.set(operation, 'delayed')
      expect(await app.command()).toContain('未完成')
      app.after.mockReset()
      const original = pending(app)
      expect(original).toMatchObject({ operation: removing ? 'remove' : 'add', acknowledged: Number(accepted) })
      const before = app.events.length
      if (restart) app = app.restart()
      const owner = removing ? peer : next
      app.store.topicRepo.updateOwnerBotId(chatId, anchor, owner)
      app.seed('second')
      for (let i = 0; i < 3; i++) {
        const result = await app.command()
        expect(result).toContain('未完成')
        expect(result).not.toContain('已同步')
        expect(result).toContain(accepted ? '已获飞书回执' : '结果未知')
        if (accepted) expect(result).not.toContain('not-applied')
        expect(pending(app)).toEqual(original)
        expect(app.store.nativeTopicRepo.outstanding(chatId)).toBe(1)
        expect(app.store.nativeTopicRepo.get(chatId)?.blocked).toBe(0)
        expect(app.tasks.get('task-1')?.members).toEqual([member(peer)])
      }
      expect(app.events.slice(before).filter((key) => key.includes('task-0') && !key.startsWith('GET '))).toEqual([])
      if (accepted) app.staleMembers.clear()
      else app.delayed.get(operation)!()
      expect(app.tasks.get('task-0')?.members).toEqual(removing ? [] : [member(manager)])
      await expectRecovered(app, owner)
      expect(pending(app)).toBeUndefined()
    })
  })

  async function unknownChange(key: string) {
    const app = await handoff()
    app.faults.set(key, 'timeout')
    expect(await app.command()).toContain('未完成')
    const restarted = reassign(app)
    const result = await restarted.command()
    expect(result).toContain('请求日志')
    const command = result.match(/native not-applied [a-f0-9]{12}/)?.[0]
    expect(command).toBeDefined()
    return { app: restarted, command: command! }
  }

  it.each([add, remove])('accepts logged non-execution for one %s only from the original admin', async (key) => {
    const { app, command } = await unknownChange(key)
    const original = pending(app)
    const before = app.events.length
    expect(await app.command(command, manager, 'visitor')).toContain('管理员')
    expect(await app.command(command, manager, 'admin', 'bot')).toContain('人类管理员')
    expect(await app.command(command, peer)).toContain('原清单')
    expect(await app.command(command.replace('not-applied', 'retry'))).toContain('确认码无效')
    expect(await app.command(command + 'x')).toContain('确认码无效')
    expect(await app.nativeTopics.command('another', manager, false, {
      kind: 'not-applied', code: command.split(' ')[2]!,
    })).not.toContain('已同步')
    expect(app.events).toHaveLength(before)
    expect(pending(app)).toEqual(original)
    const restarted = app.restart()
    expect(await restarted.command(command)).toContain('已同步')
    expect(pending(restarted)).toBeUndefined()
    expect(await restarted.command(command)).toContain('确认码无效')
    await expectRecovered(restarted)
  })

  it('surfaces a background recovery prompt on the next command even past the first batch', async () => {
    const app = await handoff()
    app.faults.set(add, 'timeout')
    await app.command()
    for (let i = 0; i < 12; i++) app.seed('earlier-' + i)
    expect(await app.command()).toContain('待同步')
    await flush()
    expect(app.tasks.size).toBe(13)
    expect(await app.command()).toContain('native not-applied')
    expect(app.events.filter((event) => event === add)).toHaveLength(1)
  })

  it('does not apply a previous confirmation to a new operation on the same task', async () => {
    const { app, command } = await unknownChange(add)
    app.faults.set(add, 'timeout')
    expect(await app.command(command)).toContain('未完成')
    const newer = pending(app)
    expect(await app.command()).toContain('native not-applied')
    expect(await app.command(command)).toContain('确认码无效')
    expect(pending(app)).toEqual(newer)
    expect(app.events.filter((event) => event === add)).toHaveLength(2)
  })

  it('revokes the recovery code on disable but preserves the original operation', async () => {
    const { app, command } = await unknownChange(add)
    const original = pending(app)
    await app.command('native off')
    expect(await app.command(command)).toContain('确认码无效')
    const again = await app.command()
    expect(again).toContain('not-applied')
    expect(again).not.toContain(command)
    expect(await app.command(command)).toContain('确认码无效')
    expect(pending(app)).toEqual(original)
  })

  it('refuses negative confirmation if the previous addition has become visible', async () => {
    const { app, command } = await unknownChange(add)
    const original = pending(app)
    app.tasks.set('task-0', { ...app.tasks.get('task-0'), members: [member(manager)] })
    const before = app.events.length
    expect(await app.command(command)).toContain('已变化')
    expect(app.events.slice(before).every((key) => key.startsWith('GET '))).toBe(true)
    expect(pending(app)).toEqual(original)
    await expectRecovered(app)
  })

  function denySharingDuringConfirmation(app: ReturnType<typeof setup>, concurrent: () => void) {
    app.after.mockImplementation(async (key) => {
      if (key !== 'GET tasks/task-0') return
      app.faults.set('GET tasklists/list-0', 1470403)
      app.after.mockImplementationOnce(async () => concurrent())
    })
  }

  it.each(['alone', 'leave', 'reconnect'])('persists the sharing rejection with %s and rechecks after restart', async (race) => {
    const { app, command } = await unknownChange(add)
    const original = pending(app)
    const before = app.events.length
    denySharingDuringConfirmation(app, () => {
      if (race === 'leave') app.store.mergeDiscoveredChats(manager, [])
      if (race === 'reconnect') app.connect(manager)
    })
    expect(await app.command(command)).toContain('恢复访问权限')
    expect(app.store.isBotInChat(manager, chatId)).toBe(race !== 'leave')
    expect(app.events.slice(before)).toEqual(['GET tasklists/list-0', 'GET tasks/task-0', 'GET tasklists/list-0'])
    expect(app.store.nativeTopicRepo.get(chatId)).toMatchObject({ enabled: 1, blocked: 1, list_guid: 'list-0' })
    expect(app.store.db.prepare('SELECT recovery_code FROM native_topic_assignee_changes').get()).toEqual({ recovery_code: null })
    expect(pending(app)).toEqual(original)
    app.after.mockReset()

    const restarted = app.restart()
    const count = app.events.length
    restarted.nativeTopics.resume(manager, [chatId])
    await flush()
    expect(await restarted.command(command)).toContain('确认码无效')
    expect(app.events).toHaveLength(count)
    expect(restarted.store.nativeTopicRepo.outstanding(chatId)).toBe(1)
    if (race === 'reconnect') {
      app.tasks.set('task-0', { ...app.tasks.get('task-0'), members: [member(manager)] })
      await expectRecovered(restarted)
      expect(pending(restarted)).toBeUndefined()
      return
    }
    const result = await restarted.command()
    const fresh = result.match(/native not-applied [a-f0-9]{12}/)?.[0]
    expect(fresh).toBeDefined()
    expect(fresh).not.toBe(command)
    expect(pending(restarted)).toEqual(original)
    expect(await restarted.command(command)).toContain('确认码无效')
    expect(app.events.slice(count).every((key) => key.startsWith('GET '))).toBe(true)
    expect(await restarted.command(fresh!)).toContain('已同步')
    await expectRecovered(restarted)
  })

  it.each(['cancel', 'off', 'reconnect'])('preserves %s semantics when interrupted before a sharing request', async (action) => {
    const { app, command } = await unknownChange(remove)
    const original = pending(app)
    app.after.mockImplementation(async (key) => {
      if (key !== 'GET tasks/task-0') return
      if (action === 'cancel') app.nativeTopics.dispose()
      if (action === 'off') await app.command('native off')
      if (action === 'reconnect') app.connect(manager)
    })
    const before = app.events.length
    expect(await app.command(command)).toContain(action === 'reconnect' ? '连接' : '已停止')
    expect(app.events.slice(before)).toEqual(['GET tasklists/list-0', 'GET tasks/task-0'])
    expect(app.store.nativeTopicRepo.get(chatId)).toMatchObject({ enabled: Number(action !== 'off'), blocked: 0 })
    expect(pending(app)).toEqual(original)
    app.after.mockReset()
    expect(await app.restart().command(command)).toContain(action === 'off' ? '确认码无效' : '已同步')
  })

  it('keeps a normal task failure local and continues the batch without revoking a pending code', async () => {
    const { app, command } = await unknownChange(add)
    app.tasks.set('task-1', { ...app.tasks.get('task-1'), summary: 'old' })
    app.faults.set('PATCH tasks/task-1', 1470403)
    app.seed('third')
    expect(await app.command()).toContain('恢复访问权限')
    expect(app.store.nativeTopicRepo.get(chatId)?.blocked).toBe(0)
    expect(app.tasks.size).toBe(3)
    expect(app.store.nativeTopicRepo.outstanding(chatId)).toBe(2)
    expect(await app.command(command)).toContain('待同步')
    expect(app.tasks.get('task-0')?.members).toEqual([member(next)])
  })

  it('revokes only the code for the affected group when sharing and membership fail together', async () => {
    const { app, command } = await unknownChange(add)
    const repo = app.store.nativeTopicRepo
    const other = 'another'
    app.store.topicRepo.upsertTopic({ chatId: other, topicAnchor: anchor, ownerBotId: peer, title: 'other' })
    const list = repo.reserve(other, manager, 'app-' + manager)
    repo.saveList(other, 'other-list')
    repo.enable(other, { active: 'active', waiting: 'waiting', done: 'done' })
    const task = repo.pending(other, 1)[0]!
    repo.saveTask(task, 'other-task')
    const changeId = repo.beginAssigneeChange(task, {
      task_guid: 'other-task', list_guid: 'other-list', bot_id: list.bot_id, app_id: list.app_id,
      operation: 'add', target_app: 'app-' + peer,
    })
    const code = repo.assigneeRecoveryCode(task, changeId)
    denySharingDuringConfirmation(app, () => app.store.mergeDiscoveredChats(manager, []))
    expect(await app.command(command)).toContain('恢复访问权限')
    expect(repo.get(chatId)?.blocked).toBe(1)
    expect(repo.get(other)).toMatchObject({ enabled: 1, blocked: 0 })
    expect(repo.taskForRetry(other, { kind: 'not-applied', code })?.task_guid).toBe('other-task')
  })

  it('rechecks sharing after the task read even with an admin confirmation', async () => {
    const { app, command } = await unknownChange(remove)
    const original = pending(app)
    app.after.mockImplementation(async (key) => {
      if (key === 'GET tasks/task-0') shareElsewhere(app)
    })
    const before = app.events.length
    const list = app.lists[0]!
    expect(await app.command(command)).toContain('只读权限')
    expect(app.store.nativeTopicRepo.get(chatId)?.blocked).toBe(1)
    expect(await app.command(command)).toContain('确认码无效')
    expect(app.events.slice(before).every((key) => key.startsWith('GET '))).toBe(true)
    expect(pending(app)).toEqual(original)
    app.after.mockReset()
    app.lists[0] = list
    expect(await app.command()).not.toContain(command)
    expect(await app.command(command)).toContain('确认码无效')
  })

  it.each([add, remove])('retains a landed %s if SQLite rejects the receipt', async (key) => {
    const app = await handoff()
    const condition = key === add ? "NEW.assignee_app = 'app-maintainer'" : 'NEW.assignee_app IS NULL'
    app.store.db.exec(`CREATE TRIGGER deny_receipt BEFORE UPDATE OF assignee_app ON native_topic_tasks
      WHEN ${condition} BEGIN SELECT RAISE(ABORT, 'receipt failed'); END`)
    expect(await app.command()).toContain('本地保存')
    expect(app.tasks.get('task-0')?.members).toEqual(key === add ? [member(manager)] : [])
    app.store.db.exec('DROP TRIGGER deny_receipt')
    await expectRecovered(reassign(app))
  })

  it.each([add, remove])('skips the obsolete %s after an explicit rejection', async (key) => {
    const app = await handoff()
    app.faults.set(key, 1470403)
    expect(await app.command()).toContain('恢复访问权限')
    expect(app.tasks.get('task-0')?.members).toEqual(key === add ? [] : [member(peer)])
    await expectRecovered(reassign(app))
  })

  it.each([
    1470403, 1470610, 99991672, 99991400,
    Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }),
    Object.assign(new Error('forbidden'), { response: { status: 403 } }),
  ])('does not trust a separately added app after rejection %s', async (code) => {
    const app = await handoff()
    app.faults.set(add, code)
    expect(await app.command()).toContain('未完成')
    app.tasks.set('task-0', { ...app.tasks.get('task-0'), members: [member(manager)] })
    const before = app.events.length
    expect(await reassign(app).command()).toContain('额外成员')
    expect(app.events.slice(before).every((event) => event.startsWith('GET '))).toBe(true)
  })

  it.each(['multiple', 'role', 'foreign', 'list', 'marker', 'identity'])('does not widen sharing on %s while an addition is unresolved', async (kind) => {
    const app = await handoff()
    app.faults.set(add, 'lost')
    expect(await app.command()).toContain('未完成')
    const restarted = reassign(app)
    const task = app.tasks.get('task-0')!
    if (kind === 'multiple') app.tasks.set('task-0', { ...task, members: [member(manager), member(peer)] })
    if (kind === 'role') app.tasks.set('task-0', { ...task, members: [{ ...member(manager), role: 'follower' }] })
    if (kind === 'foreign') app.tasks.set('task-0', { ...task, members: [member(peer)] })
    if (kind === 'list') app.tasks.set('task-0', { ...task, tasklists: [{ tasklist_guid: 'other' }] })
    if (kind === 'marker') app.tasks.set('task-0', { ...task, extra: 'other-task' })
    if (kind === 'identity') {
      restarted.store.db.exec("UPDATE native_topic_lists SET bot_id = 'peer', app_id = 'app-peer'")
      app.lists[0] = { ...app.lists[0], owner: { type: 'app', id: 'app-peer' } }
    }
    const before = app.events.length
    expect(await restarted.command()).toContain('未完成')
    expect(restarted.store.nativeTopicRepo.get(chatId)?.blocked).toBe(1)
    expect(app.events.slice(before).every((event) => event.startsWith('GET '))).toBe(true)
    expect(app.tasks.size).toBe(1)
  })

  it('keeps an in-flight addition scoped to its own task', async () => {
    const app = setup()
    app.seed()
    app.seed('earlier')
    await app.command()
    app.store.topicRepo.updateOwnerBotId(chatId, anchor, manager)
    app.faults.set('POST tasks/task-1/add_members', 'lost')
    expect(await app.command()).toContain('未完成')
    app.tasks.set('task-0', { ...app.tasks.get('task-0'), members: [member(manager)] })
    const before = app.events.length
    expect(await reassign(app).command()).toContain('额外成员')
    expect(app.events.slice(before).every((event) => event.startsWith('GET '))).toBe(true)
  })

  it('reads back an accepted addition instead of repeating it when the owner did not change', async () => {
    const app = await handoff()
    app.faults.set(add, 'lost')
    expect(await app.command()).toContain('未完成')
    expect(await app.restart().command()).toContain('已同步')
    expect(app.events.filter((event) => event === add)).toHaveLength(1)
  })

  it.each(['add', 'remove'])('never dispatches %s when SQLite cannot persist the intent', async (operation) => {
    const app = await handoff()
    app.store.db.exec(`CREATE TRIGGER deny_intent BEFORE INSERT ON native_topic_assignee_changes
      WHEN NEW.operation = '${operation}' BEGIN SELECT RAISE(ABORT, 'failed'); END`)
    expect(await app.command()).toContain('本地保存')
    expect(app.events).not.toContain(operation === 'add' ? add : remove)
    app.store.db.exec('DROP TRIGGER deny_intent')
    app.tasks.set('task-0', { ...app.tasks.get('task-0'), members: [member(manager)] })
    expect(await reassign(app).command()).toContain('额外成员')
  })

  it('retains an acknowledged addition through a stale read and revoked list access', async () => {
    const app = await handoff()
    app.after.mockImplementation(async (key) => {
      if (key === add) app.staleMembers.set('task-0', [])
    })
    expect(await app.command()).toContain('未完成')
    expect(app.events.filter((event) => event === add)).toHaveLength(1)
    app.after.mockReset()
    app.staleMembers.clear()
    const list = app.lists[0]!
    shareElsewhere(app)
    const restarted = reassign(app)
    const before = app.events.length
    expect(await restarted.command()).toContain('只读权限')
    expect(app.events.slice(before).every((event) => event.startsWith('GET '))).toBe(true)
    app.lists[0] = list
    await expectRecovered(restarted)
  })

  it('does not transfer a pending assignment to a replacement task with the same marker', async () => {
    const app = await handoff()
    app.faults.set(add, 'lost')
    await app.command()
    const restarted = reassign(app)
    restarted.store.db.exec("UPDATE native_topic_tasks SET task_guid = 'replacement' WHERE task_guid = 'task-0'")
    app.tasks.set('replacement', { ...app.tasks.get('task-0'), guid: 'replacement' })
    const before = app.events.length
    expect(await restarted.command()).toContain('变更记录')
    expect(restarted.store.nativeTopicRepo.get(chatId)?.blocked).toBe(1)
    expect(app.events.slice(before).every((event) => event.startsWith('GET '))).toBe(true)
  })

  it('does not grant a skipped addition if the owner changes while removing the previous assignee', async () => {
    const app = await handoff()
    app.after.mockImplementation(async (key) => {
      if (key === remove) app.store.topicRepo.updateOwnerBotId(chatId, anchor, next)
    })
    expect(await app.command()).toContain('已变化')
    expect(app.events).not.toContain(add)
    app.tasks.set('task-0', { ...app.tasks.get('task-0'), members: [member(manager)] })
    expect(await reassign(app).command()).toContain('额外成员')
  })
})
