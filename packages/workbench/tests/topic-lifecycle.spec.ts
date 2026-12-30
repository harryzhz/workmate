import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { InboundLarkMessage, LarkBotTransport } from '@workmate/channel-lark'
import { expect, it, onTestFinished, vi } from 'vitest'
import { LarkBridgeStore } from '../src/store.js'
import { TopicService } from '../src/topics/topic-service.js'
import type { ExecutionOutcome } from '../src/topics/topic-execution.js'

function fixture(reactions = false) {
  const dir = mkdtempSync(join(tmpdir(), 'task-life-'))
  const store = new LarkBridgeStore(dir)
  const ctx = { logger: { warn: vi.fn() } } as unknown as Context
  const transport = { addReaction: vi.fn().mockRejectedValue(new Error('offline')) } as unknown as LarkBotTransport
  let restoring = false
  const topics = new TopicService({ store, ctx, getTransport: () => transport, isRestoring: () => restoring })
  const bot = store.upsertBot({
    id: 'writer', name: 'Writer', larkAppId: 'cli_test', larkAppSecret: 'sec_test',
    defaultWorkingDir: dir, topicStatusReaction: reactions,
  })
  const key = { chatId: 'oc_demo', topicAnchor: 'om_root', botId: bot.id }
  const read = () => store.topicRepo.getTopic(key.chatId, key.topicAnchor)
  const start = (n: number, overrides: Partial<InboundLarkMessage> = {}) => {
    const msg: InboundLarkMessage = {
      botId: bot.id, larkAppId: bot.larkAppId, chatId: key.chatId, chatType: 'group', senderType: 'user',
      senderOpenId: 'ou_test', messageId: 'om_question_' + n, rootId: key.topicAnchor, threadId: 'omt_demo',
      msgType: 'text', text: '核对结果', rawContent: '', imageKeys: [], mentions: [], createTimeMs: 1000 + n,
      ...overrides,
    }
    const execution = topics.beginExecution({ msg, startedAtMs: 1000 + n, sessionMode: 'thread' })!
    const deliver = () => topics.recordReplyDelivery({
      msg, bot, sessionId: 'session-' + n, execution, sent: { messageId: 'om_receipt_' + n, rootId: key.topicAnchor },
    })
    const finish = async (result: ExecutionOutcome) => {
      execution.outcome = result
      await execution.finish()
    }
    return { execution, deliver, finish, msg }
  }
  const reminder = (id: string, anchor: string) => store.upsertReminder({
    id, title: '跟进', prompt: '检查交付', scheduledAt: new Date(Date.now() + 3_600_000).toISOString(),
    status: 'scheduled', createdAtMs: Date.now(), updatedAtMs: Date.now(),
    origin: { botId: bot.id, chatId: key.chatId, chatType: 'group', deliveryMode: 'thread', replyToMessageId: anchor },
  })
  onTestFinished(() => { topics.dispose(); store.close(); rmSync(dir, { recursive: true, force: true }) })
  return { store, bot, read, key, start, topics, transport, reminder, restore: () => { restoring = true } }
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

it('holds a successful handoff until the receiving partner finishes', async () => {
  const f = fixture()
  const sender = f.start(1)
  await sender.deliver()
  await sender.finish('handoff')
  expect(f.read()).toMatchObject({ status: 'active', statusReason: 'handoff' })
  const receiver = f.start(2, { senderType: 'bot', botId: 'peer' })
  await receiver.deliver()
  await receiver.finish('delivered')
  expect(f.read()?.status).toBe('done')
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
])('rejects unrelated or skipped receipts without an execution handle (%j)', async mismatch => {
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

it('reports a failed follow-up even after the last other reminder ends', async () => {
  const f = fixture()
  const first = f.start(1)
  await first.deliver()
  const job = f.reminder('job', f.key.topicAnchor)
  f.reminder('other', f.key.topicAnchor)
  await first.finish('delivered')
  f.store.upsertReminder({ ...job, status: 'archived', resolution: 'error', archivedAtMs: Date.now() })
  expect(f.read()).toMatchObject({ status: 'active', statusReason: 'follow_up_failed' })
  f.store.deleteReminder('other')
  expect(f.read()?.status).toBe('failed')
  const retry = f.start(2)
  await retry.deliver()
  await retry.finish('delivered')
  expect(f.read()?.status).toBe('done')
})
