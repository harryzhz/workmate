import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { InboundLarkMessage, LarkBotTransport, TopicStatus } from '@workmate/channel-lark'
import { expect, it, onTestFinished, vi } from 'vitest'
import { InboundPipeline, type InboundPipelineHost } from '../src/inbound-pipeline.js'
import { InboundPayloadHydrator } from '../src/inbound/payload-hydrator.js'
import { TurnReplyDelivery } from '../src/inbound/reply-delivery.js'
import { beginImmediateHandoff, settleTopicTurn } from '../src/inbound/topic-settlement.js'
import { TurnStateRegistry, type ActiveTurnRecord } from '../src/inbound/turn-state-registry.js'
import { InboundMediaCache } from '../src/media-intake.js'
import {
  dispatchStagedHandoff, stageOrDispatchHandoff, type PeerHandoffDispatcherDeps,
} from '../src/peer/collab-handoff-dispatcher.js'
import type { AcquiredAgent, AgentDecision } from '../src/session-coordinator.js'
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
        topicStatusReaction: false, topicChatTabEnabled: true, replyFooterEnabled: false,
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

  stamp() { return ++this.sourceTime }

  get topic() { return this.store.topicRepo.getTopic(chatId, rootId)! }

  get failure() { return this.store.topicRepo.taskEvidence({ chatId, topicAnchor: rootId })?.followUpError }

  get waiting() {
    return this.store.db.prepare(
      'SELECT trigger_id FROM topic_handoffs WHERE chat_id = ? AND topic_anchor = ? AND received = 0 ORDER BY trigger_id',
    ).all(chatId, rootId).map(row => row.trigger_id)
  }

  failDelegation() {
    const now = Date.now()
    this.sourceTime = Math.max(now, this.sourceTime)
    const job = this.store.upsertReminder({
      id: 'delegation-' + ++this.sequence, status: 'running', kind: 'delegation', title: '核对', prompt: '核对记录',
      scheduledAt: new Date(now + 60_000).toISOString(), createdAtMs: now, updatedAtMs: now,
      origin: { botId: 'writer', chatType: 'group', chatId, deliveryMode: 'thread', replyToMessageId: rootId },
    })
    this.store.upsertReminder({ ...job, status: 'archived', resolution: 'error', archivedAtMs: now })
    expect(this.failure).toBeTruthy()
    return this.failure!
  }

  start(botId: string, trigger?: string, options: {
    recovery?: boolean; reservation?: boolean; thread?: string; chat?: string; appId?: string; created?: number
    local?: boolean
  } = {}) {
    const { topics, store } = this
    const thread = options.thread ?? threadId
    const bot = store.getBot(botId)!
    const id = ++this.sequence
    const sessionId = 'session-' + id
    const room = options.chat ?? chatId
    const larkAppId = options.appId ?? bot.larkAppId
    const routeKey = [larkAppId, room, thread].join(':')
    const startedAtMs = this.stamp()
    const msg: InboundLarkMessage = {
      botId, larkAppId, botOpenId: 'ou_' + botId, chatId: room, rootId, threadId: thread, chatType: 'group',
      senderType: trigger ? 'bot' : 'user', senderOpenId: trigger ? 'ou_writer' : 'ou_requester',
      messageId: trigger ?? 'om_request_' + id, msgType: 'text', text: '请核对', rawContent: '{}',
      createTimeMs: options.created ?? startedAtMs, imageKeys: [], mentions: [],
      ...(options.local ? { localBusSynthetic: true } : {}),
    }
    const execution = topics.beginExecution({
      msg, sessionId, startedAtMs, sessionMode: 'thread', routeKey, recovery: options.recovery, reservation: options.reservation,
    })!
    if (trigger && !options.reservation) store.backfillPeerCollabTargetSession({
      chatId: room, toBotId: botId, triggerMessageId: trigger, toSessionId: sessionId, threadId: thread,
    })
    const turn = { topicExecution: execution } as ActiveTurnRecord
    const sent = { chatId: room, rootId, threadId: thread, larkAppId: bot.larkAppId, messageId: 'om_answer_' + id }
    const answer = () => topics.recordReplyDelivery({ bot, msg, sessionId, execution, sent, routeKey })
    async function finish(outcome: 'delivered' | 'handoff' | 'failed') {
      settleTopicTurn(turn, outcome)
      await execution.finish()
    }
    return {
      bot, msg, sessionId, routeKey, turn, sent, answer, finish, execution, startedAtMs, isLive: execution.isLive,
      async reply() { await answer(); await finish('delivered') },
    }
  }

  async deliver(receiver: ReturnType<HandoffScenario['start']>, onSend?: () => void) {
    const { bot, msg, sessionId, routeKey, execution, startedAtMs, sent } = receiver
    const sendReply = vi.fn(async () => { onSend?.(); return sent })
    const transport = { sendReply, getCachedUserName: () => 'Demo' } as unknown as LarkBotTransport
    const host = {
      ctx: this.ctx, store: this.store, topics: this.topics, isDisposed: () => false, sessionWebUrl: () => undefined,
      connections: { getTransport: () => transport, isActiveTransport: () => true },
      shutdownSignal: new AbortController().signal, titleGuard: { ensureCleanSessionTitle: vi.fn() },
      triage: { context: { recordWorkerReply: vi.fn() } }, peerCollab: { dispatchStagedHandoff: vi.fn() },
    } as unknown as InboundPipelineHost
    const registry = new TurnStateRegistry(host)
    const delivery = new TurnReplyDelivery(host, registry, new InboundPayloadHydrator(host))
    const decision: AgentDecision = {
      action: 'agent', trigger: 'peer-collab', routeKey, workingDir: this.dir, workspaceName: 'test', agentPreset: 'standard',
      sessionMode: 'thread', replyMode: 'new-topic', useCard: false, cotEnabled: false, cotToolResultEnabled: true,
      sendIntermediateMessages: false, allowSilentEmptyReply: false, autoCloseAfterCompletion: false,
      turnReminders: [], userText: msg.text, promptText: msg.text,
    }
    const traceId = 'trace-' + sessionId
    const cancelController = new AbortController()
    const activeTurn = registry.registerActiveTurn({
      botId: bot.id, chatId: msg.chatId, messageId: msg.messageId, traceId, routeKey, trigger: decision.trigger,
      allowSilentEmptyReply: false, startedAtMs, transport, inboundMsg: msg, replyMode: 'new-topic',
      cancelController, intermediateSentCount: 0, recoveryAttempts: 0, gracefulRecoveryAttempts: 0,
    })
    activeTurn.topicExecution = execution
    activeTurn.sessionId = sessionId
    registry.persistActiveTurn(activeTurn)
    expect(this.store.hasPendingTurn(activeTurn.id)).toBe(true)
    const acquired = { sessionId, isNew: true, disposeAfter: false, agent: { session: { id: sessionId } } }
    await delivery.settleBatchReply({
      bot, transport, groupConfig: undefined, acquired: acquired as unknown as AcquiredAgent,
      effectiveDecision: decision, startedMs: startedAtMs, replyText: '已核对',
      batchItems: [{ msg, decision, activeTurn, cancelController, mediaCache: new InboundMediaCache(), traceId }],
    })
    await execution.finish()
    expect(sendReply).toHaveBeenCalledOnce()
    expect(this.store.listPendingTurns()).toHaveLength(0)
    expect(this.store.listEvents(40).filter(event =>
      event.sessionId === sessionId && (event.kind === 'reply' || event.kind === 'error'),
    ).map(event => event.kind)).toEqual(['reply'])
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

  check(status: TopicStatus, turnCount?: number) {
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
    if (turnCount != null) {
      expect(owner.tasks[0]!.turnCount).toBe(turnCount)
      expect(group.items[0]!.turnCount).toBe(turnCount)
    }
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

async function delayedHandoff(
  f: HandoffScenario, mode: 'staged' | 'immediate' | 'app', prior: 'newer' | 'same trigger' | 'same time' = 'newer',
) {
  const writer = f.start('writer')
  if (mode !== 'immediate') await writer.answer()
  const trigger = await f.send(writer, 'reviewer', mode)
  const created = f.stamp()
  if (mode === 'immediate') await writer.answer()
  await writer.finish(mode === 'immediate' ? 'delivered' : 'handoff')
  const other = f.start('editor', prior === 'same trigger' ? trigger : undefined, {
    created: prior === 'newer' ? undefined : created,
  })
  await other.reply()
  f.check('active', 2)
  expect(f.waiting).toEqual([trigger])
  return { trigger, created }
}

it.each([
  ['staged', 'newer', false], ['immediate', 'newer', true], ['app', 'same trigger', true],
  ['staged', 'same trigger', false], ['app', 'same time', false],
] as const)('credits the first %s recipient after a %s reply (recovered=%s)', async (mode, prior, recovery) => {
  const f = new HandoffScenario()
  const { trigger, created } = await delayedHandoff(f, mode, prior)
  const failure = f.failDelegation()
  if (recovery) f.restart()
  const recipient = f.start('reviewer', trigger, { created, recovery })
  await f.deliver(recipient)
  expect(f.waiting).toEqual([])
  expect(f.failure).toBe(failure)
  f.check('failed', 3)
  f.restart()
  const replay = f.start('reviewer', trigger, { created, recovery: true })
  expect(replay.isLive()).toBe(false)
  await replay.reply()
  expect(f.topic.latestSessionId).toBe(recipient.sessionId)
  expect(f.failure).toBe(failure)
  f.check('failed', 3)
})

it('blocks a repeat from the first recipient while the intended peer can still complete the task', async () => {
  const f = new HandoffScenario()
  const { trigger, created } = await delayedHandoff(f, 'app', 'same trigger')
  const duplicate = f.start('editor', trigger, { created })
  expect(duplicate.isLive()).toBe(false)
  await duplicate.reply()
  expect(f.waiting).toEqual([trigger])
  f.check('active', 2)
  f.restart()
  await f.deliver(f.start('reviewer', trigger, { created, recovery: true }))
  expect(f.waiting).toEqual([])
  f.check('done', 3)
  f.restart()
  f.check('done', 3)
})

it.each([false, true])('reserves without consuming or clearing a later failure (restart=%s)', async restart => {
  const f = new HandoffScenario()
  const { trigger, created } = await delayedHandoff(f, 'app')
  const previous = f.failDelegation()
  if (restart) f.restart()
  const slot = f.start('reviewer', trigger, { created, recovery: true, reservation: true })
  expect(slot.isLive()).toBe(true)
  expect(f.waiting).toEqual([trigger])
  const receiver = f.start('reviewer', trigger, { created, recovery: restart })
  expect(slot.execution.hasSuccessor?.()).toBe(true)
  await slot.execution.finish()
  expect(f.waiting).toEqual([])
  let failure: string | undefined
  await f.deliver(receiver, () => { failure = f.failDelegation() })
  expect(failure).toBeTruthy()
  expect(failure).not.toBe(previous)
  expect(f.failure).toBe(failure)
  f.check('failed', 3)
  f.restart()
  expect(f.failure).toBe(failure)
  f.check('failed', 3)
})

it.each(['target', 'trigger', 'thread', 'chat', 'app', 'app owner'] as const)('rejects a delayed claim with the wrong %s', async kind => {
  const f = new HandoffScenario()
  const { trigger, created } = await delayedHandoff(f, 'app')
  const failure = f.failDelegation()
  const botId = kind === 'target' || kind === 'app owner' ? 'editor' : 'reviewer'
  const wrong = f.start(botId, kind === 'trigger' ? 'om_other' : trigger, {
    created, recovery: true, chat: kind === 'chat' ? 'oc_elsewhere' : undefined,
    thread: kind === 'thread' ? 'omt_other' : undefined,
    appId: kind === 'app' ? 'cli_editor' : kind === 'app owner' ? 'cli_reviewer' : undefined,
  })
  if (kind !== 'chat') expect(wrong.isLive()).toBe(false)
  await wrong.finish('failed')
  f.restart()
  expect(f.waiting).toEqual([trigger])
  expect(f.topic).toMatchObject({ statusReason: 'handoff', turnCount: 2 })
  expect(f.failure).toBe(failure)
})

it('respects manual close even for the exact delayed target with an independent failure', async () => {
  const f = new HandoffScenario()
  const { trigger, created } = await delayedHandoff(f, 'staged')
  f.failDelegation()
  await f.markDone()
  f.restart()
  const closed = f.start('reviewer', trigger, { created, recovery: true })
  expect(closed.isLive()).toBe(false)
  await closed.reply()
  expect(f.waiting).toEqual([])
  expect(f.topic.statusReason).toBe('manual_done')
  f.check('done', 2)
})

it('consumes each delayed target once without retiring the other handoff', async () => {
  const f = new HandoffScenario()
  const writer = f.start('writer')
  const first = await f.send(writer, 'editor', 'immediate')
  await writer.answer()
  const second = await f.send(writer, 'reviewer', 'app')
  const created = f.stamp()
  await writer.finish('handoff')
  await f.start('writer').reply()
  const failure = f.failDelegation()
  await f.start('editor', first, { created }).reply()
  f.check('active', 3)
  f.restart()
  const duplicate = f.start('editor', first, { created, recovery: true })
  expect(duplicate.isLive()).toBe(false)
  await duplicate.reply()
  expect(f.waiting).toEqual([second])
  f.check('active', 3)
  await f.start('reviewer', second, { created, recovery: true }).reply()
  expect(f.waiting).toEqual([])
  expect(f.failure).toBe(failure)
  f.check('failed', 4)
})

it('does not let another receiver claim a local reservation with the same trigger', async () => {
  const f = new HandoffScenario()
  const writer = f.start('writer')
  await writer.answer()
  const trigger = await f.send(writer, 'reviewer', 'local')
  await writer.finish('handoff')
  const slot = f.start('reviewer', trigger, { reservation: true, local: true })
  await f.start('editor', trigger).reply()
  expect(slot.execution.hasSuccessor?.()).toBe(false)
  expect(f.waiting).toEqual([trigger])
  slot.execution.outcome = 'failed'
  await slot.execution.finish()
  expect(f.waiting).toEqual([])
  f.check('done', 2)
})

it.each([false, true])('counts concurrent delivery of a trigger only once per recipient (failure=%s)', async failed => {
  const f = new HandoffScenario()
  const { trigger, created } = await delayedHandoff(f, 'staged', 'same time')
  const failure = failed ? f.failDelegation() : null
  const first = f.start('reviewer', trigger, { created })
  const duplicate = f.start('reviewer', trigger, { created, recovery: true })
  expect(first.isLive()).toBe(true)
  expect(duplicate.isLive()).toBe(false)
  await first.reply()
  await duplicate.reply()
  f.check(failed ? 'failed' : 'done', 3)
  expect(f.failure).toBe(failure)
  expect(f.waiting).toEqual([])
})

it('releases a failed claim and keeps simultaneous receivers independent', async () => {
  const f = new HandoffScenario()
  const writer = f.start('writer')
  await writer.answer()
  const trigger = await f.send(writer, 'reviewer')
  await writer.finish('handoff')
  await f.start('reviewer', trigger).finish('failed')
  const second = f.start('reviewer', trigger)
  const other = f.start('editor', trigger)
  expect(second.isLive()).toBe(true)
  expect(other.isLive()).toBe(true)
  await other.reply()
  await second.reply()
  f.check('done', 3)
})
