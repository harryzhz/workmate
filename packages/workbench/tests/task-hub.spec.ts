import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PendingToolApprovalView } from '../src/approval-policy.js'
import type { PendingUserQuestionView } from '../src/ask-user-model.js'
import type { LarkBridgeManager } from '../src/bridge-manager.js'
import { createLarkConnectionRpcHandler, createLarkHttpHandler, dispatchLarkApiRequest } from '../src/http-api.js'
import { LarkBridgeStore } from '../src/store.js'
import { TopicService } from '../src/topics/topic-service.js'
import type { taskPage } from '../src/topics/task-service.js'

const ctx = {} as Context
const cleanups: (() => void)[] = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'workmate-tasks-'))
  const store = new LarkBridgeStore(dir)
  const topics = new TopicService({ ctx, store, getTransport: () => undefined })
  cleanups.push(() => { topics.dispose(); store.close(); rmSync(dir, { recursive: true, force: true }) })
  const bot = store.upsertBot({
    id: 'editor', name: '编辑助手', larkAppId: 'cli_example', larkAppSecret: 'sec_example',
    defaultWorkingDir: '/Users/demo/project',
  })
  const chatId = 'oc_group'
  store.upsertGroup({ botId: bot.id, chatId, chatName: '文档维护' })
  const questions: PendingUserQuestionView[] = []
  const approvals: PendingToolApprovalView[] = []
  const sessionWebUrl = vi.fn((sessionId: string) => '/#session=' + sessionId)
  const manager = {
    store, topics, sessionWebUrl,
    questions: { listPending: () => questions },
    approvals: { listPending: () => approvals },
  } as unknown as LarkBridgeManager
  const request = async (path: string) => {
    const result = await dispatchLarkApiRequest(ctx, manager, {
      method: 'GET', path, principalKind: 'owner', isCliAuthenticated: false,
    })
    expect(result.status, JSON.stringify(result.payload)).toBe(200)
    return result.payload
  }
  const page = (query = '') => request('/tasks?' + query) as Promise<ReturnType<typeof taskPage>>
  const now = Date.now()
  const question: PendingUserQuestionView = {
    id: 'q1', botId: bot.id, botName: bot.name, chatId, chatType: 'group', sessionId: 'first',
    mode: 'continued', expiresAtMs: now - 1, createdAtMs: now - 10_000,
    questions: [{ id: 'choice', question: '请选择范围' }],
  }
  const approval: PendingToolApprovalView = {
    id: 'a1', botId: bot.id, botName: bot.name, chatId, chatType: 'group', sessionId: 'second',
    toolName: 'publish', allowSessionGrant: false, reason: '公开发布', cardDeliveryError: '发送失败',
    expiresAtMs: now + 60_000, createdAtMs: now,
  }
  const target = { ownerBotId: bot.id, chatId, topicAnchor: 'om_root', threadId: 'omt_thread' }
  return { store, topics, question, approval, questions, approvals, page, request, manager, sessionWebUrl, target, now }
}

describe('Owner task hub', () => {
  it('groups restored questions and approvals by their original topic, even across sessions and latest responder changes', async () => {
    const f = fixture()
    f.store.topicRepo.upsertTopic({ ...f.target, title: '调整文档' })
    f.questions.push(f.question)
    f.approvals.push(f.approval)
    const ask = { ...f.question, interactionId: f.question.id, reason: 'ask_user' as const }
    const approve = { ...f.approval, interactionId: f.approval.id, reason: 'approval' as const }
    await f.topics.markWaitingBySession({
      ...ask, restoredTarget: { rootId: f.target.topicAnchor, threadId: f.target.threadId, replyMode: 'reply' },
    })
    await f.topics.markWaitingBySession({ ...approve, replyToMessageId: f.target.topicAnchor })
    f.store.topicRepo.upsertTopic({ ...f.target, latestSessionId: 'latest' })
    f.store.topicRepo.upsertTopic({ ...f.target, chatId: 'oc_other', title: '调整文档', latestSessionId: 'first' })

    const page = await f.page()
    expect(page.counts).toEqual({ waiting: 1, active: 1, done: 0 })
    expect(await f.request('/tasks/badge')).toEqual({ ok: true, waiting: 1 })
    const waiting = page.tasks.find(t => t.status === 'waiting')!
    expect(waiting).toMatchObject({
      chatName: '文档维护', botName: '编辑助手', title: '调整文档',
      topic: { latestSessionId: 'latest', threadUrl: expect.stringContaining('omt_thread') },
      questions: [f.question], approvals: [f.approval],
    })
    expect(f.sessionWebUrl).not.toHaveBeenCalled()
    expect(page.tasks.find(t => t.status === 'active')).toMatchObject({ questions: [], approvals: [] })

    const selection = 'view=list&status=waiting&selectedId=' + encodeURIComponent(waiting.id)
    f.questions.pop()
    await f.topics.markActiveAfterInteractionBySession(ask)
    expect((await f.page(selection)).selectedTask).toMatchObject({ status: 'waiting', questions: [], approvals: [f.approval] })
    f.approvals.pop()
    await f.topics.markActiveAfterInteractionBySession(approve)
    expect(await f.page(selection)).toMatchObject({
      tasks: [], counts: { waiting: 0, active: 1, done: 0, unverified: 1 }, waitingTotal: 0,
      selectedTask: { id: waiting.id, status: 'unverified', questions: [], approvals: [] },
    })
  })

  it('moves queued answers out of the badge and restores a rejected submission on the same task', async () => {
    const f = fixture()
    const ask = { ...f.question, interactionId: f.question.id, reason: 'ask_user' as const, replyToMessageId: f.target.topicAnchor }
    f.store.topicRepo.upsertTopic(f.target)
    for (const queued of [false, true, false]) {
      f.questions.splice(0, f.questions.length, { ...f.question, queued }, { ...f.question, chatType: 'p2p', id: 'private', queued })
      await f.topics.markWaitingBySession({ ...ask, queued })
      const page = await f.page()
      expect(page.tasks).toHaveLength(2)
      expect(page.tasks.every(row => row.status === (queued ? 'active' : 'waiting'))).toBe(true)
      expect(page.waitingTotal).toBe(queued ? 0 : 2)
      expect(await f.request('/tasks/badge')).toEqual({ ok: true, waiting: page.waitingTotal })
    }
  })

  it('preserves exceptions and missing history in list counts, paging and selection without an extra board lane', async () => {
    const f = fixture()
    for (const status of ['failed', 'unverified', 'done', 'waiting', 'active'] as const) {
      for (let index = 0; index < 4; ++index) f.store.topicRepo.upsertTopic({
        ...f.target, topicAnchor: status + index, threadId: undefined, status, title: status + index,
        nowMs: f.now + index,
      })
    }
    const board = await f.page()
    expect(board.tasks).toHaveLength(12)
    expect(board.counts).toEqual({ active: 4, done: 4, waiting: 4, unverified: 4, failed: 4 })
    for (const status of ['failed', 'unverified']) {
      const first = await f.page('view=list&limit=2&status=' + status)
      const id = first.tasks[0]!.id
      const second = await f.page('view=list&limit=2&offset=2&status=' + status + '&selectedId=' + encodeURIComponent(id))
      expect(second.selectedTask).toMatchObject({ id, status })
      expect(second.counts).toEqual(board.counts)
      const rows = [...first.tasks, ...second.tasks]
      expect(new Set(rows.map(t => t.id))).toHaveLength(4)
      expect(rows.every(t => t.status === status)).toBe(true)
    }
  })

  it('never infers links from titles or sessions and preserves private, orphaned and missing-topic requests', async () => {
    const f = fixture()
    f.store.topicRepo.upsertTopic({ ...f.target, title: '请选择范围', latestSessionId: 'first' })
    f.questions.push(f.question, {
      ...f.question, id: 'private', chatType: 'p2p', chatId: 'oc_private', chatName: '私聊成员',
    })
    f.approvals.push(f.approval)
    await f.topics.markWaitingBySession({
      ...f.approval, interactionId: f.approval.id, reason: 'approval', replyToMessageId: 'om_expired',
    })
    f.store.db.prepare('DELETE FROM chat_topics WHERE topic_anchor = ?').run('om_expired')
    const result = await f.page()
    expect(result.counts).toEqual({ waiting: 3, active: 1, done: 0 })
    expect(result.tasks.filter(t => !t.topic)).toHaveLength(3)
    expect(new Set(result.tasks.map(t => t.id))).toHaveLength(4)
    expect(result.tasks.find(t => t.topic)).toMatchObject({ questions: [], approvals: [] })
    expect(result.sources).toContainEqual({ value: 'p2p', label: '私聊' })
    expect(await f.page('source=p2p')).toMatchObject({
      counts: { waiting: 1, active: 0, done: 0 }, waitingTotal: 3,
      tasks: [{ chatName: '私聊', questions: [{ id: 'private' }] }],
    })
    expect(await f.request('/tasks/badge')).toEqual({ ok: true, waiting: 3 })
    const selectedId = result.tasks.find(t => t.approvals.length)!.id
    f.approvals.pop()
    expect((await f.page('selectedId=' + encodeURIComponent(selectedId))).selectedTask).toBeUndefined()
  })

  it('keeps an ambiguous shared session independent and never falls back from an explicit root to the last session', async () => {
    const f = fixture()
    const shared = { ...f.target, latestSessionId: f.question.sessionId }
    f.store.topicRepo.upsertTopic(shared)
    f.store.topicRepo.upsertTopic({ ...shared, topicAnchor: 'om_second', threadId: 'omt_second' })
    f.questions.push(f.question)
    const unresolved = await f.topics.markWaitingBySession({
      ...f.question, interactionId: f.question.id, reason: 'ask_user',
    })
    expect(unresolved).toBeUndefined()
    const snapshot = await f.page()
    expect(snapshot.counts).toEqual({ waiting: 1, active: 2, done: 0 })
    expect(snapshot.tasks.find(task => task.questions.length)?.topic).toBeUndefined()

    const next = { ...f.question, id: 'new', queued: false }
    f.questions.push(next)
    await f.topics.markWaitingBySession({
      ...next, interactionId: next.id, reason: 'ask_user', replyToMessageId: 'om_new',
    })
    const updated = await f.page()
    expect(updated.counts).toEqual({ waiting: 2, active: 2, done: 0 })
    expect(updated.tasks.find(task => task.questions[0]?.id === next.id)).toMatchObject({
      topic: { topicAnchor: 'om_new' }, title: '请选择范围',
    })
    expect(updated.tasks.filter(t => t.status === 'active').every(t => !t.questions.length)).toBe(true)
  })

  it('keeps manually closed topics closed until reopened and exposes no capability links from pending cards', async () => {
    const f = fixture()
    f.store.topicRepo.upsertTopic({ ...f.target, title: '文档校对', status: 'done' })
    const item = { ...f.question, sessionUrl: 'https://example.com/temporary', requesterName: 'ou_person' }
    f.questions.push(item)
    await f.topics.markWaitingBySession({
      ...item, interactionId: item.id, reason: 'ask_user', replyToMessageId: f.target.topicAnchor,
    })
    const closed = await f.page()
    expect(closed.tasks[0]?.questions).toHaveLength(1)
    expect(closed.tasks[0]?.status).toBe('done')
    expect(closed.waitingTotal).toBe(0)
    expect(JSON.stringify(closed)).not.toMatch(/temporary|ou_person/)
    await f.topics.reopenTopic(f.target)
    expect(await f.page()).toMatchObject({ tasks: [{ status: 'waiting', questions: [{ id: item.id }] }], waitingTotal: 1 })
  })

  it('slices each status independently beyond 100 rows, with stable ties, and sorts the list across statuses', async () => {
    const f = fixture()
    for (let i = 0; i < 104; i++) {
      for (const status of ['waiting', 'active'] as const) {
        const key = status + String(i).padStart(3, '0')
        f.store.topicRepo.upsertTopic({
          ...f.target, topicAnchor: key, threadId: undefined, title: key, status, nowMs: f.now + (status === 'waiting' ? 0 : i + 2),
        })
      }
    }
    f.store.topicRepo.upsertTopic({ ...f.target, title: '收尾', nowMs: f.now + 1000, status: 'done' })
    const result = await f.page('limit=2&waitingOffset=102&activeOffset=1')
    expect(result.counts).toEqual({ waiting: 104, active: 104, done: 1 })
    expect(result.tasks.map(t => t.title)).toEqual(['收尾', 'active102', 'active101', 'waiting102', 'waiting103'])
    expect(await f.request('/tasks/badge')).toMatchObject({ waiting: 104 })
    const list = await f.page('view=list&offset=1&limit=3')
    expect(list.tasks.map(t => t.title)).toEqual(['active103', 'active102', 'active101'])
    const tail = await f.page('view=list&status=waiting&offset=103')
    expect(tail.tasks.map(t => t.title)).toEqual(['waiting103'])
    expect(tail.counts).toEqual(result.counts)
  })

  it('searches visible names and titles and applies scope before totals, independently of the page and status', async () => {
    const f = fixture()
    f.store.topicRepo.upsertTopic({ ...f.target, title: '完成 10%_ABC' })
    f.store.topicRepo.upsertTopic({ ...f.target, chatId: 'oc_other', title: '排序', status: 'done' })
    f.questions.push({ ...f.question, chatType: 'p2p' })
    expect((await f.page('q=编辑助手')).tasks).toHaveLength(3)
    expect((await f.page('q=私聊')).tasks.map(t => t.chatName)).toEqual(['私聊'])
    expect((await f.page('q=%25_abc')).tasks.map(t => t.title)).toEqual(['完成 10%_ABC'])
    expect((await f.page('source=group:oc_group&botId=editor&q=文档')).counts).toEqual({ active: 1, done: 0, waiting: 0 })
    expect(await f.page('view=list&status=done&q=文档')).toMatchObject({
      tasks: [], counts: { active: 1, waiting: 0, done: 0 }, waitingTotal: 1,
    })
    expect((await f.page('botId=missing')).tasks).toEqual([])
    expect((await f.page('source=group:oc_other')).tasks[0]?.chatName).toBe('未命名群聊')
  })

  it('rejects non-owner callers before reading pending data, and serves owner RPC requests', async () => {
    const f = fixture()
    const pending = vi.spyOn(f.manager.questions, 'listPending')
    for (const path of ['/tasks', '/tasks/badge']) {
      for (const kind of ['guest', 'operator', 'cli']) {
        const result = await dispatchLarkApiRequest(ctx, f.manager, {
          method: 'GET', path, principalKind: kind, isCliAuthenticated: kind === 'cli', isOperatorAuthenticated: kind === 'operator',
        })
        expect(result.status).toBe(403)
      }
    }
    const http = createLarkHttpHandler(ctx, { admit: () => ({ peer: { principal: { kind: 'guest' } } }) }, f.manager)
    const server = createServer(http)
    try {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('missing listener address')
      const response = await fetch('http://127.0.0.1:' + address.port + '/api/workmate/tasks')
      expect(response.status).toBe(403)
      expect(pending).not.toHaveBeenCalled()
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
    const rpc = createLarkConnectionRpcHandler(ctx, f.manager)
    const response = await rpc(new Request('https://example.com/api/workmate-rpc', {
      method: 'POST',
      body: JSON.stringify({ type: 'client-request', rpcId: 'tasks', method: 'workmate-rpc', payload: { path: '/tasks' } }),
    }))
    expect(await response.json()).toMatchObject({
      result: { ok: true, value: { tasks: [], waitingTotal: 0, counts: { waiting: 0, active: 0, done: 0 } } },
    })
  })
})
