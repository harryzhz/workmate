import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { InboundLarkMessage, LarkBotTransport, TopicStatus } from '@workmate/channel-lark'
import { expect, it, onTestFinished, vi } from 'vitest'
import { InboundPipeline, type InboundPipelineHost } from '../src/inbound-pipeline.js'
import { beginImmediateHandoff, settleTopicTurn } from '../src/inbound/topic-settlement.js'
import type { ActiveTurnRecord, TurnStateRegistry } from '../src/inbound/turn-state-registry.js'
import {
  dispatchStagedHandoff, stageOrDispatchHandoff, type PeerHandoffDispatcherDeps,
} from '../src/peer/collab-handoff-dispatcher.js'
import { reconcileTopicHistory } from '../src/storage/topic-evidence.js'
import { LarkBridgeStore } from '../src/store.js'
import { taskPage } from '../src/topics/task-service.js'
import { TopicBoardViewerService } from '../src/topics/topic-board-viewer.js'
import { TopicService } from '../src/topics/topic-service.js'

const chatId = 'oc_demo'
const rootId = 'om_root'
const threadId = 'omt_review'

class HandoffScenario {
  private readonly dir = mkdtempSync(join(tmpdir(), 'task-handoff-'))
  private readonly ctx = { logger: { warn: vi.fn(), error: vi.fn() } } as unknown as Context
  private store = new LarkBridgeStore(this.dir)
  private topics = this.openTopics()
  private sequence = 0
  private sourceTime = Date.now() - 1_000

  constructor() {
    onTestFinished(() => {
      this.close()
      rmSync(this.dir, { recursive: true, force: true })
    })
    for (const id of ['writer', 'reviewer', 'editor']) {
      this.store.upsertBot({
        id, name: id, larkAppId: 'cli_' + id, larkAppSecret: 'sec_test', defaultWorkingDir: this.dir,
        topicStatusReaction: false, topicChatTabEnabled: true,
      })
      this.store.upsertGroup({ botId: id, chatId, enabled: true })
    }
  }

  private openTopics() {
    return new TopicService({ ctx: this.ctx, store: this.store, getTransport: () => undefined })
  }

  private close() {
    this.topics.dispose()
    this.store.close()
  }

  restart() {
    this.close()
    this.store = new LarkBridgeStore(this.dir)
    reconcileTopicHistory(this.store.db)
    this.topics = this.openTopics()
  }

  async markDone() {
    const closed = await this.topics.markDone({ chatId, topicAnchor: rootId, botId: 'writer' })
    expect(closed?.closedAtMs).toBeDefined()
    this.sourceTime = closed!.closedAtMs!
  }

  start(botId: string, trigger?: string, options: { recovery?: boolean; thread?: string } = {}) {
    const { topics, store } = this
    const thread = options.thread ?? threadId
    const bot = store.getBot(botId)!
    const id = ++this.sequence
    const sessionId = 'session-' + id
    const routeKey = [bot.larkAppId, chatId, thread].join(':')
    const msg: InboundLarkMessage = {
      botId, larkAppId: bot.larkAppId, botOpenId: 'ou_' + botId, chatId, rootId, threadId: thread, chatType: 'group',
      senderType: trigger ? 'bot' : 'user', senderOpenId: trigger ? 'ou_writer' : 'ou_requester',
      messageId: trigger ?? 'om_request_' + id, msgType: 'text', text: '请核对', rawContent: '{}',
      createTimeMs: ++this.sourceTime, imageKeys: [], mentions: [],
    }
    const execution = topics.beginExecution({
      msg, sessionId, startedAtMs: msg.createTimeMs, sessionMode: 'thread', routeKey, recovery: options.recovery,
    })!
    if (trigger) store.backfillPeerCollabTargetSession({
      chatId, toBotId: botId, triggerMessageId: trigger, toSessionId: sessionId, threadId: thread,
    })
    const turn = { topicExecution: execution } as ActiveTurnRecord
    const sent = { chatId, rootId, threadId: thread, larkAppId: bot.larkAppId, messageId: 'om_answer_' + id }
    const answer = () => topics.recordReplyDelivery({ bot, msg, sessionId, execution, sent, routeKey })
    async function finish(outcome: 'delivered' | 'handoff' | 'failed') {
      settleTopicTurn(turn, outcome)
      await execution.finish()
    }
    return {
      bot, msg, sessionId, routeKey, turn, sent, answer, finish, isLive: execution.isLive,
      async reply() { await answer(); await finish('delivered') },
    }
  }

  async send(
    sender: ReturnType<HandoffScenario['start']>, target: string, mode: 'staged' | 'immediate' | 'local' | 'app' = 'staged',
    beforeReceipt?: (trigger: string) => Promise<void>,
  ) {
    const { bot, msg, sessionId, routeKey, sent, turn } = sender
    const { ctx, store } = this
    const trigger = (mode === 'local' ? 'local_handoff_' : 'om_relay_') + ++this.sequence
    const openId = 'ou_' + target
    const sendProactiveMessage = vi.fn(async () => {
      await beforeReceipt?.(trigger)
      return { ...sent, messageId: trigger }
    })
    const transport = { sendProactiveMessage, state: { botOpenId: msg.botOpenId } } as unknown as LarkBotTransport
    const registry = {
      resolveExecutingActiveTurns: () => [turn], persistActiveTurn: vi.fn(),
    } as unknown as TurnStateRegistry
    const deps = {
      ctx, store, getLocalHandoffHandler: () => mode === 'local'
        ? async () => ({ delivered: true, messageId: trigger }) : undefined,
      connections: { transportFor: () => transport, listBotStatuses: () => [] },
      resolveScopedTarget: () => ({
        botId: bot.id, chatId, canonicalSessionId: sessionId, threadId, replyToMessageId: rootId, routeKey,
      }),
      listGroupPeers: () => ({ enabled: true, peers: [{
        name: target, localBotId: target, openId, mode: 'feishu', allowHandoff: true,
      }] }),
      getInbound: () => ({
        isSessionInFinalCollabRound: () => false,
        beginImmediateHandoff: (sid: string) => beginImmediateHandoff(registry, sid),
      }),
    } as unknown as PeerHandoffDispatcherDeps
    const summary = '请接手核验'
    if (mode === 'immediate') {
      await stageOrDispatchHandoff(deps, { sessionId, to: target, summary, immediate: true })
    } else {
      await dispatchStagedHandoff(deps, {
        bot, transport, msg, sessionId, decision: { replyMode: 'new-topic' },
        traceId: 'trace-' + trigger, deliveredRouteKey: routeKey, sentReply: sent, replyText: '已提交', hopIndex: 0,
        pending: {
          targetOpenId: openId, targetName: target,
          ...(mode === 'app' ? { targetAppId: store.getBot(target)!.larkAppId } : { targetLocalBotId: target }),
          mode: mode === 'local' ? 'local' : 'feishu', summary, artifacts: [], files: [], stagedAtMs: Date.now(),
        },
      })
    }
    expect(sendProactiveMessage).toHaveBeenCalledTimes(mode === 'local' ? 0 : 1)
    expect(store.listPeerCollabEvents({ chatId, kind: 'handoff' })).toContainEqual(expect.objectContaining({
      triggerMessageId: trigger, fromSessionId: sessionId, threadId, status: 'ok',
      ...(mode === 'app' ? { toOpenId: openId } : { toBotId: target }),
    }))
    return trigger
  }

  async rejectLocal(trigger: string) {
    const { ctx, store, topics } = this
    const bot = store.getBot('reviewer')!
    const isActiveTransport = vi.fn(() => false)
    const pipeline = new InboundPipeline({
      ctx, store, topics, isDisposed: () => false, connections: { isActiveTransport },
      shutdownSignal: new AbortController().signal,
    } as unknown as InboundPipelineHost)
    await pipeline.handleInbound(bot.id, {} as LarkBotTransport, {
      chatId, rootId, threadId, chatType: 'group', botId: bot.id, larkAppId: bot.larkAppId,
      senderType: 'bot', senderOpenId: 'ou_writer', localBusSynthetic: true, messageId: trigger,
      createTimeMs: ++this.sourceTime, msgType: 'text', text: '请核对', rawContent: '{}', mentions: [], imageKeys: [],
    })
    expect(isActiveTransport).toHaveBeenCalledOnce()
    expect(store.getStorageStats().tableCounts.topic_handoffs).toBe(0)
  }

  check(status: TopicStatus) {
    const { topics, store } = this
    const empty = { listPending: () => [] }
    const owner = taskPage({ topics, store, questions: empty, approvals: empty } as unknown as Parameters<typeof taskPage>[0], {
      view: 'list', offset: 0, limit: 30, offsets: { active: 0, waiting: 0, done: 0 },
    })
    const group = new TopicBoardViewerService(store).buildPublicPayload(chatId, 'https://example.com')
    expect(owner.tasks.map(item => item.status)).toEqual([status])
    expect(group.items.map(item => item.status)).toEqual([status])
    expect(group.counts).toEqual(owner.counts)
    expect(group.counts[status]).toBe(1)
    if (status === 'active') expect(owner.tasks[0]!.topic?.statusReason).toBe('handoff')
  }
}

it.each(['staged', 'immediate'] as const)('retains the %s handoff across overlapping replies, restart and recovery', async mode => {
  const f = new HandoffScenario()
  const writer = f.start('writer')
  const overlapping = f.start('editor')
  await overlapping.reply()
  if (mode === 'staged') await writer.answer()
  const trigger = await f.send(writer, 'reviewer', mode)
  if (mode === 'immediate') await writer.answer()
  await writer.finish(mode === 'immediate' ? 'delivered' : 'handoff')
  f.check('active')
  f.restart()
  f.check('active')
  await f.start('reviewer', trigger, { recovery: true }).reply()
  f.check('done')
  f.restart()
  f.check('done')
})

it.each(['other user request', 'wrong target', 'wrong trigger', 'wrong thread'] as const)('ignores %s after the sender has exited', async kind => {
  const f = new HandoffScenario()
  const writer = f.start('writer')
  await writer.answer()
  const trigger = await f.send(writer, 'reviewer')
  await writer.finish('handoff')
  if (kind === 'other user request') await f.start('reviewer').reply()
  if (kind === 'wrong target') await f.start('editor', trigger).reply()
  if (kind === 'wrong trigger') await f.start('reviewer', 'om_unrelated').reply()
  if (kind === 'wrong thread') await f.start('reviewer', trigger, { thread: 'omt_other' }).finish('failed')
  f.check('active')
  f.restart()
  f.check('active')
  await f.start('reviewer', trigger).reply()
  f.check('done')
})

it('matches a remote application and trigger without relying on a local target ID', async () => {
  const f = new HandoffScenario()
  const writer = f.start('writer')
  await writer.answer()
  const trigger = await f.send(writer, 'reviewer', 'app')
  await writer.finish('handoff')
  await f.start('editor', trigger).reply()
  f.check('active')
  f.restart()
  await f.start('reviewer', trigger).reply()
  f.check('done')
})

it.each(['reviewer', 'editor'])('tracks two trigger IDs independently when the second target is %s', async target => {
  const f = new HandoffScenario()
  const writer = f.start('writer')
  const first = await f.send(writer, 'editor', 'immediate')
  await writer.answer()
  const second = await f.send(writer, target)
  await writer.finish('handoff')
  await f.start(target, second).reply()
  f.check('active')
  f.restart()
  f.check('active')
  await f.start('editor', first).finish('failed')
  f.check('failed')
  f.restart()
  f.check('failed')
})

it.each(['done', 'failed'] as const)('keeps an early receiver result of %s when the send receipt arrives later', async status => {
  const f = new HandoffScenario()
  const writer = f.start('writer')
  await writer.answer()
  await f.send(writer, 'reviewer', 'staged', async trigger => {
    const receiver = f.start('reviewer', trigger)
    if (status === 'done') await receiver.reply()
    else await receiver.finish('failed')
  })
  await writer.finish('handoff')
  f.check(status)
  f.restart()
  f.check(status)
})

it('retires pending handoffs on manual close, including after a subsequent user question', async () => {
  const f = new HandoffScenario()
  const writer = f.start('writer')
  await writer.answer()
  const trigger = await f.send(writer, 'reviewer')
  await writer.finish('handoff')
  await f.markDone()
  f.check('done')
  f.restart()
  const stale = f.start('reviewer', trigger, { recovery: true })
  expect(stale.isLive()).toBe(false)
  await stale.finish('failed')
  f.check('done')
  const next = f.start('editor')
  expect(next.isLive()).toBe(true)
  await next.reply()
  f.check('done')
  f.restart()
  f.check('done')
})

it('ignores a dispatch receipt that arrives after manual close and a new question', async () => {
  const f = new HandoffScenario()
  const writer = f.start('writer')
  await writer.answer()
  await f.send(writer, 'reviewer', 'staged', async () => {
    await f.markDone()
    await f.start('editor').reply()
  })
  await writer.finish('handoff')
  f.check('done')
  f.restart()
  f.check('done')
})

it('reports a rejected local handoff as failed even if delivery to the bus was acknowledged', async () => {
  const f = new HandoffScenario()
  const writer = f.start('writer')
  await writer.answer()
  const trigger = await f.send(writer, 'reviewer', 'local')
  await f.rejectLocal(trigger)
  await writer.finish('handoff')
  f.check('failed')
  f.restart()
  f.check('failed')
})

it('does not invent a receipt or a task when a local input has no managed topic', async () => {
  const f = new HandoffScenario()
  await f.rejectLocal('local_handoff_untracked')
  f.restart()
  await f.rejectLocal('local_handoff_untracked')
})
