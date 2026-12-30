import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { InboundLarkMessage, LarkBotTransport } from '@workmate/channel-lark'
import { expect, it, onTestFinished, vi } from 'vitest'
import { reconcileTopicHistory } from '../src/storage/topic-evidence.js'
import { queryTasks } from '../src/storage/task-query.js'
import { LarkBridgeStore } from '../src/store.js'
import { TopicService } from '../src/topics/topic-service.js'
import type { ExecutionOutcome } from '../src/topics/topic-execution.js'

function fixture(reactions = false) {
  const dir = mkdtempSync(join(tmpdir(), 'task-life-'))
  let store = new LarkBridgeStore(dir)
  const ctx = { logger: { warn: vi.fn() } } as unknown as Context
  const transport = { addReaction: vi.fn().mockRejectedValue(new Error('offline')) } as unknown as LarkBotTransport
  let restoring = false
  const openTopics = () => new TopicService({ store, ctx, getTransport: () => transport, isRestoring: () => restoring })
  let topics = openTopics()
  const restart = () => {
    topics.dispose()
    store.close()
    store = new LarkBridgeStore(dir)
    topics = openTopics()
    reconcileTopicHistory(store.db)
  }
  const bot = store.upsertBot({
    id: 'writer', name: 'Writer', larkAppId: 'cli_test', larkAppSecret: 'sec_test',
    defaultWorkingDir: dir, topicStatusReaction: reactions,
  })
  const key = { chatId: 'oc_demo', topicAnchor: 'om_root', botId: bot.id }
  const read = () => store.topicRepo.getTopic(key.chatId, key.topicAnchor)
  const message = (n: number, overrides: Partial<InboundLarkMessage> = {}): InboundLarkMessage => ({
    botId: bot.id, larkAppId: bot.larkAppId, chatId: key.chatId, chatType: 'group', senderType: 'user',
    senderOpenId: 'ou_test', messageId: 'om_question_' + n, rootId: key.topicAnchor, threadId: 'omt_demo',
    msgType: 'text', text: '核对结果', rawContent: '', imageKeys: [], mentions: [], createTimeMs: 1000 + n,
    ...overrides,
  })
  const start = (
    n: number, overrides: Partial<InboundLarkMessage> = {},
    options: Partial<Omit<Parameters<TopicService['beginExecution']>[0], 'msg'>> = {},
  ) => {
    const msg = message(n, overrides)
    const execution = topics.beginExecution({ msg, startedAtMs: 1000 + n, sessionMode: 'thread', ...options })!
    const deliver = () => topics.recordReplyDelivery({
      msg, bot, sessionId: 'session-' + n, execution, sent: { messageId: 'om_receipt_' + n, rootId: key.topicAnchor },
    })
    const finish = async (result: ExecutionOutcome) => {
      execution.outcome = result
      await execution.finish()
    }
    return { execution, deliver, finish, msg }
  }
  const reminder = (id: string, anchor: string, kind?: 'delegation') => store.upsertReminder({
    id, title: '跟进', prompt: '检查交付', scheduledAt: new Date(Date.now() + 3_600_000).toISOString(),
    kind, status: kind ? 'running' : 'scheduled', createdAtMs: Date.now(), updatedAtMs: Date.now(),
    origin: { botId: bot.id, chatId: key.chatId, chatType: 'group', deliveryMode: 'thread', replyToMessageId: anchor },
  })
  onTestFinished(() => { topics.dispose(); store.close(); rmSync(dir, { recursive: true, force: true }) })
  return {
    get store() { return store }, get topics() { return topics },
    bot, read, key, start, message, transport, reminder, restart, restore: () => { restoring = true },
  }
}

function expectPersistedStatus(f: ReturnType<typeof fixture>, status: 'active' | 'failed' | 'done', reason: string) {
  const expected = { waiting: 0, active: 0, done: 0, [status]: 1 }
  const verify = () => {
    expect(f.read()).toMatchObject({ status, statusReason: reason })
    expect(f.store.topicRepo.countTopicsByChat(f.key.chatId)).toEqual(expected)
    const page = queryTasks(f.store.db, {
      view: 'list', offset: 0, limit: 10, offsets: { waiting: 0, active: 0, done: 0 },
    }, [], new Map(), new Map())
    expect(page.counts).toEqual(expected)
    expect(page.rows).toMatchObject([{ topic: { status, statusReason: reason } }])
  }
  verify()
  expect(reconcileTopicHistory(f.store.db)).toBe(0)
  verify()
}

it.each([false, true])('finishes only after the last delivery drains, independent of reaction support (%s)', async enabled => {
  const f = fixture(enabled)
  const first = f.start(1)
  expect(f.read()?.status).toBe('active')
  await first.deliver()
  expect(f.read()?.status).toBe('active')
  await first.finish('delivered')
  expect(f.read()).toMatchObject({ status: 'done', statusReason: 'auto_done', turnCount: 1 })
  expect(f.read()?.lastClosedAtMs).toBeUndefined()
  const second = f.start(2, { rootId: 'om_alias' })
  expect(f.read()?.status).toBe('active')
  await second.deliver()
  await second.finish('delivered')
  expect(f.store.topicRepo.listTopicsByChat(f.key.chatId)).toHaveLength(1)
  expect(f.read()).toMatchObject({ status: 'done', turnCount: 2 })
  if (enabled) expect(f.transport.addReaction).toHaveBeenCalledWith(f.key.topicAnchor, 'DONE')
  else expect(f.transport.addReaction).not.toHaveBeenCalled()
})

it('does not let a slow older answer complete a newer failed turn or revive an older session', async () => {
  const f = fixture()
  const older = f.start(1)
  const newer = f.start(2)
  await newer.deliver()
  await newer.finish('failed')
  expect(f.read()?.status).toBe('active')
  await older.deliver()
  await older.finish('delivered')
  expect(f.read()).toMatchObject({ status: 'failed', latestSessionId: 'session-2', turnCount: 2 })
})

it.each([
  ['failed', 1100], ['failed', null], ['delivered', 1100], ['delivered', null],
] as const)('persists the latest %s result before an older turn drains (source time %s)', async (outcome, sourceTime) => {
  const f = fixture()
  // Same admission millisecond, opposite message timestamps. Only the admission order breaks the tie.
  const older = f.start(1, { createTimeMs: 1200 }, { startedAtMs: 2000 })
  const newer = f.start(2, { createTimeMs: 1100, createTimeEstimated: sourceTime === null }, {
    startedAtMs: 2000, sessionId: 'session-2',
  })
  if (outcome === 'delivered') await newer.deliver()
  await newer.finish(outcome)

  const evidence = { outcome, sourceId: newer.msg.messageId, sourceTime }
  const replies = outcome === 'delivered' ? 1 : 0
  expect(f.store.topicRepo.taskEvidence(f.key)).toMatchObject(evidence)
  expect(f.read()).toMatchObject({ status: 'active', latestSessionId: 'session-2', turnCount: replies })
  await older.deliver()
  await older.finish('delivered')
  expect(f.store.topicRepo.taskEvidence(f.key)).toMatchObject(evidence)
  expect(f.read()).toMatchObject({ latestSessionId: 'session-2', turnCount: replies + 1 })
  if (outcome === 'delivered') expectPersistedStatus(f, 'done', 'auto_done')
  else expectPersistedStatus(f, 'failed', 'failed')
})

it('keeps a handoff active when only the sender outcome is known', async () => {
  const f = fixture()
  const sender = f.start(1)
  await sender.deliver()
  await sender.finish('handoff')
  expectPersistedStatus(f, 'active', 'handoff')
})

it.each(['failed', 'interrupted', 'unconfirmed', 'silent'] as const)('keeps a %s result searchable outside normal lanes', async outcome => {
  const f = fixture()
  const turn = f.start(1)
  await turn.finish(outcome)
  expect(f.read()).toMatchObject({ statusReason: outcome })
  expect(['failed', 'unverified']).toContain(f.read()?.status)
  await f.topics.markDone(f.key)
  await f.topics.reopenTopic(f.key)
  expect(f.read()?.status).toBe('active')
  expect(f.read()?.statusReason).toMatch(/reopen/)
})

it('re-evaluates only the linked topic when two follow-ups are cancelled or removed', async () => {
  const f = fixture()
  const turn = f.start(1)
  await turn.deliver()
  const first = f.reminder('first', f.key.topicAnchor)
  f.reminder('second', f.key.topicAnchor)
  f.reminder('other', 'om_unrelated')
  await turn.finish('delivered')
  expect(f.read()).toMatchObject({ status: 'active', statusReason: 'follow_up' })
  f.store.deleteReminder('second')
  expect(f.read()?.status).toBe('active')
  f.store.upsertReminder({ ...first, status: 'archived', archivedAtMs: Date.now() })
  expect(f.read()?.status).toBe('done')
  f.reminder('another', f.key.topicAnchor)
  expect(f.read()?.status).toBe('active')
  f.store.deleteReminder('another')
  expect(f.read()?.status).toBe('done')
})

it('keeps the newest receipt session while both senders are still draining', async () => {
  const f = fixture()
  const older = f.start(1)
  const newer = f.start(2)
  await newer.deliver()
  await older.deliver()
  await older.finish('delivered')
  expect(f.read()).toMatchObject({ status: 'active', latestSessionId: 'session-2' })
  await newer.finish('delivered')
  expect(f.read()).toMatchObject({ status: 'done', turnCount: 2, latestSessionId: 'session-2' })
})

it('restores the decided session after a newer receipt arrives without a final result', async () => {
  const f = fixture()
  const older = f.start(1)
  const newer = f.start(2)
  await newer.deliver()
  await older.deliver()
  await older.finish('delivered')
  expect(f.read()).toMatchObject({ status: 'active', latestSessionId: 'session-2', turnCount: 2 })

  f.restart()
  expect(f.store.topicRepo.taskEvidence(f.key)).toMatchObject({
    outcome: 'delivered', sourceId: older.msg.messageId, sourceTime: older.msg.createTimeMs,
  })
  expect(f.read()).toMatchObject({ latestSessionId: 'session-1', turnCount: 2 })
  expectPersistedStatus(f, 'done', 'auto_done')
})

it.each([
  { messageId: 'question_reply_pending' },
  { messageId: 'local_handoff_test', localBusSynthetic: true },
])('keeps private continuation text out of group titles and footers ($messageId)', async overrides => {
  const f = fixture()
  const turn = f.start(1, { ...overrides, text: '仅供处理者查看' })
  expect(f.topics.resolveFooterTopicTitle({ ...turn.msg, userText: turn.msg.text })).toBeUndefined()
  await turn.deliver()
  await turn.finish('delivered')
  expect(f.read()?.title).not.toContain(turn.msg.text)
})

it.each([
  { chatId: 'oc_other' }, { larkAppId: 'cli_other' }, { threadId: 'omt_other' }, { retrySkipped: true },
] as const)('rejects unrelated or skipped receipts without an execution handle (%j)', async mismatch => {
  const f = fixture()
  const turn = f.start(1)
  await turn.finish('silent')
  const saved = await f.topics.recordReplyDelivery({
    msg: turn.msg, bot: f.bot, sent: { messageId: 'om_receipt', ...mismatch },
  })
  expect(saved).toMatchObject({ status: 'failed', statusReason: 'unconfirmed', threadId: 'omt_demo' })
})

it('updates recovered follow-ups without publishing historical changes', async () => {
  const f = fixture(true)
  const turn = f.start(1)
  await turn.deliver()
  await turn.finish('delivered')
  const publish = vi.fn()
  f.topics.onTopicChanged(publish)
  f.restore()
  vi.mocked(f.transport.addReaction).mockClear()
  f.reminder('recovered', f.key.topicAnchor)
  await Promise.resolve()
  expect(f.read()?.statusReason).toBe('follow_up')
  expect(publish).not.toHaveBeenCalled()
  expect(f.transport.addReaction).not.toHaveBeenCalled()
})

it.each([
  { during: true, other: false, resolution: 'error' },
  { during: false, other: false, resolution: 'error' },
  { during: true, other: 'cancel', resolution: 'error' },
  { during: false, other: 'delete', resolution: 'error' },
  { during: true, other: false, resolution: 'cancelled' },
])('settles a delegation with $resolution (during delivery cleanup: $during, another job: $other)', async scenario => {
  const f = fixture()
  const first = f.start(1)
  const job = f.reminder('job', f.key.topicAnchor, 'delegation')
  const other = scenario.other && f.reminder('other', f.key.topicAnchor)
  await first.deliver()
  if (!scenario.during) await first.finish('delivered')
  f.store.upsertReminder({ ...job, status: 'archived', resolution: scenario.resolution, archivedAtMs: Date.now() })
  if (scenario.during) await first.finish('delivered')
  if (scenario.resolution === 'cancelled') {
    expectPersistedStatus(f, 'done', 'auto_done')
    return
  }
  if (other) {
    expectPersistedStatus(f, 'active', 'follow_up_failed')
    if (scenario.other === 'cancel') {
      f.store.upsertReminder({ ...other, status: 'archived', resolution: 'cancelled', archivedAtMs: Date.now() })
    } else f.store.deleteReminder(other.id)
  }
  expectPersistedStatus(f, 'failed', 'failed')
  const retry = f.start(2)
  await retry.deliver()
  await retry.finish('delivered')
  expect(f.read()).toMatchObject({ turnCount: 2, latestSessionId: 'session-2' })
  expectPersistedStatus(f, 'done', 'auto_done')
})

it('does not let a replay of the delivered source erase a later delegation failure', async () => {
  const f = fixture()
  const turn = f.start(1)
  const job = f.reminder('job', f.key.topicAnchor, 'delegation')
  await turn.deliver()
  await turn.finish('delivered')
  f.store.upsertReminder({ ...job, status: 'archived', resolution: 'error', archivedAtMs: Date.now() })
  expectPersistedStatus(f, 'failed', 'failed')
  const before = f.read()
  const replay = f.start(2, turn.msg, { recovery: true })
  await replay.deliver()
  await replay.finish('delivered')
  expect(f.read()).toEqual(before)
  expectPersistedStatus(f, 'failed', 'failed')
})

it.each(['older turn', 'follow-up'])('rejects a delivered source replay while a separate %s remains active', async work => {
  const f = fixture()
  const older = work === 'older turn' ? f.start(1) : undefined
  const latest = f.start(2)
  if (!older) f.reminder('next', f.key.topicAnchor)
  await latest.deliver()
  await latest.finish('delivered')
  const before = f.read()
  expect(before).toMatchObject({ status: 'active', latestSessionId: 'session-2', turnCount: 1 })

  const replay = f.start(3, latest.msg, { startedAtMs: 1002, recovery: true })
  expect(replay.execution.isLive()).toBe(false)
  await replay.deliver()
  await replay.finish('delivered')
  expect(f.read()).toEqual(before)
  if (older) await older.finish('failed')
  else f.store.deleteReminder('next')
  expectPersistedStatus(f, 'done', 'auto_done')
})

it('rejects recovery of a delivered source and protects a manual close during a real follow-up', async () => {
  const f = fixture()
  const first = f.start(1)
  await first.deliver()
  await first.finish('delivered')
  const done = f.read()
  expect(f.store.listPendingTurns()).toHaveLength(0)
  for (const reservation of [true, false]) {
    const replay = f.start(2, first.msg, { startedAtMs: 1001, recovery: true, reservation })
    expect(replay.execution.isLive()).toBe(false)
    await replay.deliver()
    await replay.finish('failed')
    expect(f.read()).toEqual(done)
  }

  const followUp = f.start(3)
  expect(followUp.execution.isLive()).toBe(true)
  expect(f.read()?.status).toBe('active')
  await f.topics.markDone(f.key)
  const closed = f.read()!
  expect(closed.lastClosedAtMs).toBeGreaterThan(0)
  expect(followUp.execution.isLive()).toBe(false)
  await followUp.deliver()
  await followUp.finish('failed')
  expect(f.read()).toEqual(closed)

  const afterClose = closed.lastClosedAtMs! + 1
  const next = f.start(4, { createTimeMs: afterClose }, { startedAtMs: afterClose })
  expect(next.execution.isLive()).toBe(true)
  await next.deliver()
  await next.finish('delivered')
  expect(f.read()).toMatchObject({ latestSessionId: 'session-4', turnCount: 2 })
  expectPersistedStatus(f, 'done', 'auto_done')
})

it.each(['older-first', 'older-last', 'older-failed'])('keeps the latest source after recovery (%s)', async order => {
  const f = fixture()
  const current = f.start(3)
  const recovered = f.start(1, {}, { recovery: true })
  const finishRecovery = async () => {
    if (order !== 'older-failed') await recovered.deliver()
    await recovered.finish(order === 'older-failed' ? 'failed' : 'delivered')
  }
  if (order === 'older-first') await finishRecovery()
  await current.deliver()
  await current.finish('delivered')
  if (order !== 'older-first') await finishRecovery()
  expectPersistedStatus(f, 'done', 'auto_done')
  expect(f.read()?.latestSessionId).toBe('session-3')
  expect(f.store.topicRepo.taskEvidence(f.key)).toMatchObject({
    outcome: 'delivered', sourceId: current.msg.messageId, sourceTime: current.msg.createTimeMs,
  })

  const before = f.read()
  for (const late of [{ messageId: current.msg.messageId, createTimeMs: 1004 }, { createTimeMs: 1002 }]) {
    const replay = f.start(4, late)
    expect(replay.execution.isLive()).toBe(false)
    await replay.deliver()
    await replay.finish('interrupted')
    expect(f.read()).toEqual(before)
  }
  const fresh = f.start(5)
  expect(fresh.execution.isLive()).toBe(true)
  await fresh.deliver()
  await fresh.finish('delivered')
  expect(f.read()?.latestSessionId).toBe('session-5')
  expectPersistedStatus(f, 'done', 'auto_done')

  await f.topics.markDone(f.key)
  const closed = f.read()!
  expect(closed.lastClosedAtMs).toBeGreaterThan(0)
  const retry = f.start(6, { createTimeMs: closed.lastClosedAtMs! + 1 }, { recovery: true })
  expect(retry.execution.isLive()).toBe(false)
  await retry.finish('failed')
  expect(f.read()).toEqual(closed)
})

it('does not pair an estimated source with the previous turn’s trusted timestamp', async () => {
  const f = fixture()
  const first = f.start(1)
  await first.deliver()
  await first.finish('delivered')
  const next = f.start(2, { createTimeEstimated: true })
  await next.deliver()
  await next.finish('delivered')
  expectPersistedStatus(f, 'done', 'auto_done')
  expect(f.store.topicRepo.taskEvidence(f.key)).toMatchObject({ sourceId: next.msg.messageId, sourceTime: null })
  expect(f.read()?.latestSessionId).toBe('session-2')
})

it('ties a recovered batch to its surviving source when the tail is withdrawn in flight', async () => {
  const f = fixture()
  const head = f.message(1)
  const members = [head, f.message(2)]
  const batch = f.start(2, {}, { recovery: true, recoverySources: () => members })
  members.pop()
  await batch.deliver()
  await batch.finish('delivered')
  expectPersistedStatus(f, 'done', 'auto_done')
  expect(f.store.topicRepo.taskEvidence(f.key)).toMatchObject({ sourceId: head.messageId, sourceTime: head.createTimeMs })
  expect(f.read()?.latestSessionId).toBe('session-2')
})

it('does not credit a delivered batch member again when the fresh tail is withdrawn', async () => {
  const f = fixture()
  const first = f.start(1)
  await first.deliver()
  await first.finish('delivered')
  expect(f.store.listPendingTurns()).toHaveLength(0)
  const members = [first.msg, f.message(2)]
  const batch = f.start(2, {}, { recovery: true, recoverySources: () => members })
  members.pop()
  await batch.deliver()
  await batch.finish('delivered')
  expect(f.read()).toMatchObject({ turnCount: 1, latestSessionId: 'session-1' })
})

it('keeps a new failure that arrives while retrying the previous one', async () => {
  const f = fixture()
  const fail = (id: string) => f.store.upsertReminder({
    ...f.reminder(id, f.key.topicAnchor, 'delegation'), status: 'archived',
    resolution: 'error', archivedAtMs: Date.now(),
  })
  const first = f.start(1)
  await first.deliver()
  await first.finish('delivered')
  fail('first')
  const retry = f.start(2)
  await retry.deliver()
  fail('second')
  await retry.finish('delivered')
  expectPersistedStatus(f, 'failed', 'failed')
  expect(f.read()).toMatchObject({ turnCount: 2, latestSessionId: 'session-2' })
})
