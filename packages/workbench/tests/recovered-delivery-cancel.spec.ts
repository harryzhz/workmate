import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  LarkBotConfigSchema, LarkBotTransport, LarkGroupConfigSchema,
  type InboundLarkMessage, type SendLarkReplyOptions,
} from '@workmate/channel-lark'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { InboundPipeline, type InboundPipelineHost } from '../src/inbound-pipeline.js'
import { InboundPayloadHydrator } from '../src/inbound/payload-hydrator.js'
import { TurnReplyDelivery } from '../src/inbound/reply-delivery.js'
import { TurnStateRegistry } from '../src/inbound/turn-state-registry.js'
import { InboundMediaCache } from '../src/media-intake.js'
import type { AcquiredAgent, AgentDecision } from '../src/session-coordinator.js'
import { reconcileTopicHistory } from '../src/storage/topic-evidence.js'
import { LarkBridgeStore } from '../src/store.js'
import { taskPage } from '../src/topics/task-service.js'
import { TopicBoardViewerService } from '../src/topics/topic-board-viewer.js'
import { TopicService } from '../src/topics/topic-service.js'
import type { LarkPendingTurn } from '../src/types.js'

const bot = LarkBotConfigSchema.parse({
  id: 'alpha', name: 'Alpha', larkAppId: 'cli_alpha', larkAppSecret: 'sec_alpha',
  defaultWorkingDir: '~', topicStatusReaction: true, sendIntermediateMessages: true,
})
const scope = { chatId: 'oc_team', rootId: 'om_root', threadId: 'omt_thread' }
const sessionId = 'session-test'
const msg = (messageId: string) => ({
  ...scope, botId: bot.id, larkAppId: bot.larkAppId, messageId, chatType: 'group', senderOpenId: 'ou_user',
  senderType: 'user', text: '继续', imageKeys: [],
}) as InboundLarkMessage

const handoff = (summary: string) => ({
  targetOpenId: 'ou_peer', targetName: 'Peer', mode: 'local' as const, targetLocalBotId: 'beta', summary,
})
const first = { messageId: 'om_first' }
const survivor = { ...first, pendingHandoff: handoff('有效请求') }

function recoveryHost(
  store: LarkBridgeStore, transport: LarkBotTransport,
  messages: string[] = ['最终答复'], beforeRead?: () => Promise<void>,
) {
  const read = async () => {
    await beforeRead?.()
    return { events: [
      { type: 'turn/start', data: { turn: 1 } },
      ...messages.map(text => ({ type: 'assistant/message', data: {
        turn: 1, message: { role: 'assistant', content: [{ type: 'text', text }] },
      } })),
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ] }
  }
  const ctx = {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    agents: { get: () => undefined }, sessions: { get: () => undefined },
    get: (key: string) => key === 'sessionPersistence'
      ? { open: async () => ({ read, close: async () => {} }) } : undefined,
  } as unknown as InboundPipelineHost['ctx']
  const dispatchStagedHandoff = vi.fn()
  const topics = new TopicService({ ctx, store, getTransport: () => transport })
  const host = {
    ctx, store, topics, isDisposed: () => false, sessionWebUrl: () => undefined,
    connections: { getTransport: () => transport, isActiveTransport: () => true },
    sessions: { reclaimLiveAgent: () => undefined, getActor: () => undefined },
    titleGuard: { ensureCleanSessionTitle: vi.fn() }, shutdownSignal: new AbortController().signal,
    triage: { context: { recordWorkerReply: vi.fn() } }, peerCollab: { dispatchStagedHandoff },
  } as unknown as InboundPipelineHost
  return { host, topics, dispatchStagedHandoff }
}

async function fixture(phase: 'read' | 'send' | 'intermediate', staged: boolean, options: {
  initial?: 'manual' | 'automatic'
  reopened?: { readonly first: number; readonly last: number }
  peers?: readonly (Partial<LarkPendingTurn> & { messageId: string })[]
  receipts?: readonly ('ok' | 'recalled' | 'timeout')[]
  blockAt?: number
  adapter?: LarkBotTransport
  replyMode?: SendLarkReplyOptions['replyMode']
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'workmate-recovery-'))
  const store = new LarkBridgeStore(dir)
  store.upsertBot(bot)
  store.upsertGroup(LarkGroupConfigSchema.parse({
    key: bot.id + ':' + scope.chatId, botId: bot.id, chatId: scope.chatId, enabled: true,
  }))
  const blocked = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const pause = () => { blocked.resolve(); return resume.promise }
  let attempts = 0
  const sendReply = vi.fn(async (input: SendLarkReplyOptions) => {
    const attempt = ++attempts
    if (phase !== 'read' && attempt === (options.blockAt ?? 1)) await pause()
    if (options.adapter) return options.adapter.sendReply(input)
    const receipt = options.receipts?.[attempt - 1]
    if (receipt === 'recalled') throw Object.assign(new Error('recalled'), { code: 230006 })
    if (receipt === 'timeout') throw new Error('timeout')
    return { messageId: 'om_receipt_' + attempt, ...scope }
  })
  const addReaction = vi.fn(async (_root: string, emoji: string) => 'rx_' + emoji)
  const transport = { sendReply, addReaction, removeReaction: vi.fn(async () => {}) } as unknown as LarkBotTransport
  const { topics, host, dispatchStagedHandoff } = recoveryHost(
    store, transport, phase === 'intermediate' ? ['进度一', '进度二', '最终答复'] : undefined,
    phase === 'read' ? pause : undefined,
  )
  await topics.recordReplyDelivery({
    bot, msg: msg(scope.rootId), sessionId, sessionMode: 'thread',
    sent: { messageId: 'om_prior', ...scope },
  })
  const topic = () => store.topicRepo.getTopic(scope.chatId, scope.rootId)!
  expect(topic().statusReactionEmoji).toBe('DONE')
  const cutoff = Date.now() - 10_000
  if (options.reopened) {
    store.topicRepo.updateStatus(scope.chatId, scope.rootId, 'done', { closedAtMs: cutoff })
    await topics.reopenTopic({ chatId: scope.chatId, topicAnchor: scope.rootId })
  }
  if (options.initial === 'manual') {
    await topics.markDone({ chatId: scope.chatId, botId: bot.id, topicAnchor: scope.rootId })
  }
  const changes: string[] = []
  topics.onTopicChanged(({ topic }) => changes.push(topic.status))
  addReaction.mockClear()
  const members = [...(options.peers ?? []), {
    messageId: 'om_next', ...(staged ? { pendingHandoff: handoff('最新请求') } : {}),
  }]
  members.forEach(({ messageId, ...overrides }, i) => store.upsertPendingTurn({
    id: 'pending-' + messageId, botId: bot.id, chatId: scope.chatId, messageId,
    routeKey: [bot.larkAppId, scope.chatId, scope.rootId].join(':'),
    trigger: 'mention', replyMode: options.replyMode ?? 'new-topic', allowSilentEmptyReply: false,
    sessionId, startedAtMs: Date.now() - 5000 + i, status: options.initial ? 'running' : 'interrupted',
    inboundMsg: options.reopened
      ? { ...msg(messageId), createTimeMs: cutoff + (i ? options.reopened.last : options.reopened.first) }
      : options.initial ? { ...msg(messageId), createTimeMs: Date.now() + i + 1 } : msg(messageId),
    targetTurn: 1, traceId: 'trace_' + messageId, ...overrides,
  }))
  const pipeline = new InboundPipeline(host)
  const recovery = pipeline.recoverStalePendingTurns(bot.id)
  await Promise.race([blocked.promise, recovery.then(() => { throw Error('recovery missed barrier') })])
  return {
    store, topics, topic, changes, sendReply, addReaction, dispatchStagedHandoff,
    recall: (messageId = 'om_next') => pipeline.handleMessageRecalled(bot.id, transport, { chatId: scope.chatId, messageId }),
    stop: () => pipeline.cancelThreadForBot({ botId: bot.id, ...scope }),
    resume: () => resume.resolve(),
    finish: async () => {
      resume.resolve()
      await recovery
      expect(pipeline.getActiveCount()).toBe(0)
      expect(store.listPendingTurns()).toEqual([])
      expect(await new InboundPipeline(host).recoverStalePendingTurns(bot.id)).toBe(0)
    },
    close: () => { topics.dispose(); store.close(); rmSync(dir, { recursive: true, force: true }) },
  }
}

it.each(['manual', 'automatic'] as const)('keeps the %s close boundary while claiming a completed pending turn', async initial => {
  const f = await fixture('send', false, { initial })
  try {
    const manual = initial === 'manual'
    const before = { status: f.topic().status, changes: [...f.changes] }
    await f.finish()
    expect(before.status).toBe(manual ? 'done' : 'active')
    expect(before.changes).not.toContain('failed')
    expect(before.changes).not.toContain('done')
    expect(f.topic()).toMatchObject({
      status: 'done', statusReason: manual ? 'manual_done' : 'auto_done', turnCount: manual ? 1 : 2,
    })
  } finally { f.close() }
})

it.each([
  { first: 1, last: -1 }, { first: -1, last: 1 }, { first: -2, last: -1 },
  { first: 1, last: -1, recall: 'om_first' }, { first: -1, last: 1, recall: 'om_next' },
  { first: 1, last: 2, recall: 'om_next' },
])('rechecks live topic members during a recovered send ($first, $last, $recall)', async test => {
  const f = await fixture('send', false, { peers: [first], reopened: test })
  try {
    if (test.recall) f.recall(test.recall)
    await f.finish()
    expect(f.sendReply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ replyToMessageId: 'om_next' }))
    const current = (test.first > 0 && test.recall !== 'om_first') || (test.last > 0 && test.recall !== 'om_next')
    expect(f.topic().turnCount).toBe(current ? 2 : 1)
    expect(f.topic().statusReactionEmoji).toBe(current ? 'DONE' : undefined)
    if (test.first < 0 && test.last < 0) expect(f.addReaction).not.toHaveBeenCalled()
  } finally { f.close() }
})

describe.each([false, true])('completed recovery with staged handoff = %s', staged => {
  it.each([
    ['read', 'stop'], ['read', 'recall'], ['send', 'stop'], ['send', 'recall'],
    ['intermediate', 'stop'], ['intermediate', 'recall'],
  ] as const)('during %s honours %s', async (phase, action) => {
    const f = await fixture(phase, staged)
    try {
      const matched = action === 'stop' ? await f.stop() : f.recall()
      await f.finish()
      if (action === 'stop') expect(matched).toBe(1)
      expect(f.sendReply).toHaveBeenCalledTimes(phase === 'read' ? 0 : 1)
      expect(f.dispatchStagedHandoff).not.toHaveBeenCalled()
      expect(f.store.listEvents(10).filter(e => e.kind === 'reply')).toEqual([])
      expect(f.store.telemetryRepo.listBotMetricsMap().get(bot.id)?.repliedTotal ?? 0).toBe(0)
      expect(f.topic().turnCount).toBe(1)
      expect(f.addReaction.mock.calls.map(([, emoji]) => emoji)).not.toContain('DONE')
      expect(f.topic().statusReactionEmoji).toBe(phase === 'read' ? 'DONE' : undefined)
      expect(await f.stop()).toBe(0)
    } finally { f.close() }
  })

  it('settles exactly once without cancellation', async () => {
    const f = await fixture('send', staged)
    try {
      await f.finish()
      expect(f.sendReply).toHaveBeenCalledTimes(1)
      expect(f.store.telemetryRepo.listBotMetricsMap().get(bot.id)?.repliedTotal).toBe(1)
      expect(f.dispatchStagedHandoff).toHaveBeenCalledTimes(staged ? 1 : 0)
      expect(f.store.listEvents(10).filter(e => e.kind === 'reply')).toHaveLength(1)
      expect(f.topic()).toMatchObject({
        turnCount: 2, status: staged ? 'active' : 'done', statusReason: staged ? 'handoff' : 'auto_done',
        statusReactionEmoji: staged ? 'OnIt' : 'DONE',
      })
    } finally { f.close() }
  })
})

it.each(['om_next', 'om_first'])('keeps the other batch member after recalling %s during inspection', async recalled => {
  const f = await fixture('read', true, { peers: [first] })
  try {
    f.recall(recalled)
    await f.finish()
    expect(f.sendReply).toHaveBeenCalledTimes(1)
    expect(f.sendReply.mock.calls[0]?.[0].replyToMessageId).toBe(recalled === 'om_next' ? 'om_first' : 'om_next')
    expect(f.dispatchStagedHandoff).toHaveBeenCalledTimes(recalled === 'om_next' ? 0 : 1)
    expect(f.topic().turnCount).toBe(2)
  } finally { f.close() }
})

it.each(['om_next', 'om_first'])('keeps only the surviving handoff after recalling %s during delivery', async recalled => {
  const f = await fixture('send', true, { peers: [first] })
  try {
    f.recall(recalled)
    await f.finish()
    expect(f.sendReply).toHaveBeenCalledTimes(1)
    expect(f.dispatchStagedHandoff).toHaveBeenCalledTimes(recalled === 'om_next' ? 0 : 1)
    expect(f.topic()).toMatchObject({ turnCount: 2, statusReactionEmoji: recalled === 'om_next' ? 'DONE' : 'OnIt' })
  } finally { f.close() }
})

it('does not let a cancelled late receipt finish a newer request', async () => {
  const f = await fixture('send', true)
  try {
    f.recall()
    const next = f.topics.beginExecution({ msg: msg('om_new'), startedAtMs: Date.now(), sessionMode: 'thread' })!
    await f.finish()
    expect(f.topic()).toMatchObject({ turnCount: 1, statusReactionEmoji: 'OnIt' })
    expect(f.dispatchStagedHandoff).not.toHaveBeenCalled()
    await next.finish()
    expect(f.topic().statusReactionId).toBeUndefined()
  } finally { f.close() }
})

describe('completed batch recovery after a platform rejection', () => {
  it.each([
    { part: 'final', at: 1, localRecall: true, staged: false, peer: first },
    { part: 'final', at: 1, localRecall: true, staged: true, peer: first },
    { part: 'final', at: 1, localRecall: false, staged: true, peer: survivor },
    { part: 'progress', at: 1, localRecall: true, staged: true, peer: survivor },
    { part: 'progress', at: 2, localRecall: true, staged: true, peer: survivor },
    { part: 'progress', at: 2, localRecall: false, staged: true, peer: first },
  ])('retries only the rejected part ($part #$at, local recall $localRecall, staged $staged)', async test => {
    const { part, at, localRecall, staged, peer } = test
    const f = await fixture(part === 'progress' ? 'intermediate' : 'send', staged, {
      peers: [peer], blockAt: at, receipts: at === 1 ? ['recalled'] : ['ok', 'recalled'],
    })
    try {
      if (localRecall) f.recall()
      await f.finish()
      const parts = part === 'progress' ? ['进度一', '进度二', '最终答复'] : ['最终答复']
      const expected = [...parts.slice(0, at), ...parts.slice(at - 1)]
      expect(f.sendReply).toHaveBeenCalledTimes(expected.length)
      f.sendReply.mock.calls.forEach(([payload], i) => {
        expect(payload).toMatchObject({ chatId: scope.chatId, replyMode: 'new-topic',
          replyToMessageId: i < at ? 'om_next' : 'om_first' })
        expect(JSON.stringify(payload)).toContain(expected[i])
      })
      const events = f.store.listEvents(20)
      expect(events.filter(e => e.summary.includes('230006')).map(e => e.traceId)).toEqual(['trace_om_next'])
      expect(events.filter(e => e.kind === 'reply').map(e => e.traceId)).toEqual(['trace_om_first'])
      expect(events.some(e => e.kind === 'error')).toBe(false)
      expect(f.store.telemetryRepo.listBotMetricsMap().get(bot.id)?.repliedTotal).toBe(1)
      expect(f.topic()).toMatchObject({ turnCount: 2, statusReactionEmoji: peer === survivor ? 'OnIt' : 'DONE' })
      expect(f.dispatchStagedHandoff).toHaveBeenCalledTimes(peer === survivor ? 1 : 0)
      if (peer === survivor) expect(f.dispatchStagedHandoff.mock.calls[0][0]).toMatchObject({
        msg: { messageId: first.messageId }, pending: { summary: '有效请求' },
        sentReply: { messageId: 'om_receipt_' + expected.length }, traceId: 'trace_om_first',
      })
    } finally { f.close() }
  })

  it.each([1, 3])('does not retry an ambiguous receipt for part %i after a local recall', async at => {
    const f = await fixture('intermediate', true, {
      peers: [survivor], blockAt: at, receipts: at === 1 ? ['timeout'] : ['ok', 'ok', 'timeout'],
    })
    try {
      f.recall()
      await f.finish()
      const calls = f.sendReply.mock.calls
      expect(calls.map(([p]) => p.replyToMessageId)).toEqual(
        at === 1 ? ['om_next', 'om_first', 'om_first'] : ['om_next', 'om_next', 'om_next'],
      )
      const parts = ['进度一', '进度二', '最终答复']
      parts.forEach((part, i) => expect(JSON.stringify(calls[i])).toContain(part))
      expect(f.dispatchStagedHandoff).toHaveBeenCalledTimes(at === 1 ? 1 : 0)
      expect(f.topic().turnCount).toBe(at === 1 ? 2 : 1)
      expect(f.store.listEvents(20).filter(e => e.kind === 'error')).toHaveLength(at === 1 ? 0 : 1)
    } finally { f.close() }
  })

  it.each(['success', 'timeout', 'exhausted', 'stop', 'recall'] as const)(
    'bounds consecutive rejections and respects %s during fallback', async outcome => {
      const third = outcome === 'exhausted' ? 'recalled' : outcome === 'timeout' ? 'timeout' : 'ok'
      const f = await fixture('send', true, {
        peers: [survivor, { messageId: 'om_middle', pendingHandoff: handoff('中间请求') }],
        receipts: ['recalled', 'recalled', third], blockAt: 2,
      })
      try {
        if (outcome === 'stop') await f.stop()
        if (outcome === 'recall') f.recall(first.messageId)
        await f.finish()
        const cancelled = outcome === 'stop' || outcome === 'recall'
        expect(f.sendReply.mock.calls.map(([p]) => p.replyToMessageId)).toEqual(
          cancelled ? ['om_next', 'om_middle'] : ['om_next', 'om_middle', 'om_first'],
        )
        const ok = outcome === 'success'
        expect(f.topic().turnCount).toBe(ok ? 2 : 1)
        expect(f.topic().statusReactionEmoji).toBe(ok ? 'OnIt' : undefined)
        expect(f.dispatchStagedHandoff).toHaveBeenCalledTimes(ok ? 1 : 0)
        const events = f.store.listEvents(20)
        expect(events.filter(e => e.kind === 'reply')).toHaveLength(ok ? 1 : 0)
        expect(events.filter(e => e.kind === 'error')).toHaveLength(outcome === 'timeout' ? 1 : 0)
      } finally { f.close() }
    },
  )

  it.each([
    { chatId: 'oc_elsewhere' }, { replyMode: 'chat' as const },
    { inboundMsg: { ...msg(first.messageId), rootId: 'om_other', threadId: 'omt_other' } },
  ])('does not redirect to another reply scope %j', async override => {
    const f = await fixture('send', true, { peers: [{ ...survivor, ...override }], receipts: ['recalled'] })
    try {
      await f.finish()
      expect(f.sendReply).toHaveBeenCalledTimes(1)
      expect(f.dispatchStagedHandoff).not.toHaveBeenCalled()
      expect(f.topic().turnCount).toBe(1)
      expect(f.store.listEvents(20).some(e => e.kind === 'reply')).toBe(false)
    } finally { f.close() }
  })
})

type SdkResult = 'ok' | 'limited' | 'http429' | 'timeout' | 'recalled'

function createRateLimitedAdapter(results: readonly SdkResult[]) {
  const adapter = new LarkBotTransport(bot, { onMessage() {} })
  const requests: string[] = []
  const send = async ({ path, data }: { path?: { message_id: string }; data: { content: string; receive_id?: string } }) => {
    const part = ['进度一', '进度二', '最终答复'].find(text => data.content.includes(text))
    requests.push([path?.message_id ?? data.receive_id, part].join('/'))
    switch (results[requests.length - 1]) {
      case 'limited': return { code: 99991400, msg: 'limited' }
      case 'http429': throw Object.assign(new Error('limited'), { response: { status: 429 } })
      case 'timeout': throw new Error('timeout')
      case 'recalled': return { code: 230006, msg: 'recalled' }
      default: return { code: 0, data: {
        message_id: 'om_sdk_' + requests.length, root_id: scope.rootId, thread_id: scope.threadId,
      } }
    }
  }
  Object.assign(adapter, { client: { im: { message: { reply: send, create: send } } } })
  return { adapter, requests }
}

describe('completed recovery during Lark SDK rate-limit backoff', () => {
  const final = 'om_next/最终答复'
  const progress1 = 'om_next/进度一'
  const progress2 = 'om_next/进度二'
  const retry = 'om_first/最终答复'
  // The first wait is 500–749 ms. At 800 ms the second wait is still pending.
  const duringWait = (results: readonly SdkResult[]) =>
    results.filter(r => r === 'limited' || r === 'http429').length === 2 ? 800 : 25

  it.each([
    { action: 'stop', results: ['limited'], before: [final] },
    { action: 'stop', results: ['http429'], before: [final] },
    { action: 'stop', results: ['limited', 'http429'], before: [final, final] },
    { action: 'all', results: ['limited'], before: [final] },
    { action: 'stop', results: ['limited'], before: [progress1] },
    { action: 'all', results: ['ok', 'limited'], before: [progress1, progress2] },
    { action: 'all', results: ['ok', 'limited', 'limited'], before: [progress1, progress2, progress2] },
    { action: 'stop', results: ['limited'], before: ['oc_team/最终答复'] },
  ] as const)('sends nothing after $action during $results for $before', async ({ action, results, before }) => {
    const { adapter, requests } = createRateLimitedAdapter(results)
    const f = await fixture(before[0] === progress1 ? 'intermediate' : 'send', true, {
      peers: [survivor], adapter, replyMode: before[0].startsWith('oc_') ? 'chat' : 'new-topic',
    })
    try {
      vi.useFakeTimers()
      f.resume()
      await vi.advanceTimersByTimeAsync(duringWait(results))
      expect(requests).toEqual(before)
      if (action === 'stop') expect(await f.stop()).toBe(2)
      else {
        f.recall()
        f.recall(first.messageId)
      }
      await vi.advanceTimersByTimeAsync(5000)
      await f.finish()
      expect(requests).toEqual(before)
      expect(f.store.listEvents(20).filter(e => e.kind === 'reply' || e.kind === 'error')).toEqual([])
      expect(f.store.telemetryRepo.listBotMetricsMap().get(bot.id)?.repliedTotal ?? 0).toBe(0)
      expect(f.topic()).toMatchObject({ turnCount: 1, status: 'failed', statusReason: 'interrupted' })
      expect(f.topic().statusReactionEmoji).toBeUndefined()
      expect(f.dispatchStagedHandoff).not.toHaveBeenCalled()
    } finally { vi.useRealTimers(); f.close() }
  })

  it.each([
    { recall: 'om_next', results: ['limited'], expected: [final, retry] },
    { recall: 'om_next', results: ['limited', 'limited'], expected: [final, final, retry] },
    { recall: 'om_next', results: ['ok', 'limited'], expected: [progress1, progress2, 'om_first/进度二', retry] },
    { recall: 'om_first', results: ['http429'], expected: [final, final] },
    { recall: '', results: ['limited', 'limited'], expected: [final, final, final] },
    { recall: '', results: ['limited', 'recalled'], expected: [final, final, retry] },
  ] as const)('delivers once to the live target after $results and recall "$recall"', async ({ recall, results, expected }) => {
    const { adapter, requests } = createRateLimitedAdapter(results)
    const f = await fixture(expected[0] === progress1 ? 'intermediate' : 'send', true, { adapter, peers: [survivor] })
    try {
      vi.useFakeTimers()
      f.resume()
      await vi.advanceTimersByTimeAsync(duringWait(results))
      const limitedAt = results.findLastIndex(r => r === 'limited' || r === 'http429')
      expect(requests).toEqual(expected.slice(0, limitedAt + 1))
      if (recall) f.recall(recall)
      await vi.advanceTimersByTimeAsync(5000)
      await f.finish()
      expect(requests).toEqual(expected)
      const recipient = expected.at(-1) === retry ? 'om_first' : 'om_next'
      const events = f.store.listEvents(20)
      expect(events.filter(e => e.kind === 'reply').map(e => e.traceId)).toEqual(['trace_' + recipient])
      expect(events.filter(e => e.summary.includes('230006'))).toHaveLength(results[1] === 'recalled' ? 1 : 0)
      expect(f.topic()).toMatchObject({ turnCount: 2, statusReactionEmoji: 'OnIt' })
      expect(f.dispatchStagedHandoff).toHaveBeenCalledTimes(1)
      expect(f.dispatchStagedHandoff.mock.calls[0][0]).toMatchObject({
        msg: { messageId: recipient }, traceId: 'trace_' + recipient,
        pending: { summary: recipient === 'om_first' ? '有效请求' : '最新请求' },
        sentReply: { messageId: 'om_sdk_' + expected.length },
      })
    } finally { vi.useRealTimers(); f.close() }
  })

  it('attributes a subsequent 230006 to the actual retry target and excludes its handoff', async () => {
    const { adapter, requests } = createRateLimitedAdapter(['limited', 'recalled'])
    const f = await fixture('send', true, {
      adapter, peers: [first, { messageId: 'om_middle', pendingHandoff: handoff('已撤回') }],
    })
    try {
      vi.useFakeTimers()
      f.resume()
      await vi.advanceTimersByTimeAsync(25)
      f.recall()
      await vi.advanceTimersByTimeAsync(5000)
      await f.finish()
      expect(requests).toEqual([final, 'om_middle/最终答复', retry])
      const events = f.store.listEvents(20)
      expect(events.filter(e => e.summary.includes('230006')).map(e => e.traceId)).toEqual(['trace_om_middle'])
      expect(events.filter(e => e.kind === 'reply').map(e => e.traceId)).toEqual(['trace_om_first'])
      expect(f.topic()).toMatchObject({ turnCount: 2, statusReactionEmoji: 'DONE' })
      expect(f.dispatchStagedHandoff).not.toHaveBeenCalled()
    } finally { vi.useRealTimers(); f.close() }
  })

  it.each(['timeout', 'limited'] as const)('does not reset the retry limit or replay a %s after retargeting', async last => {
    const { adapter, requests } = createRateLimitedAdapter(['limited', 'limited', last])
    const f = await fixture('send', true, { adapter, peers: [survivor, { messageId: 'om_middle' }] })
    try {
      vi.useFakeTimers()
      f.resume()
      await vi.advanceTimersByTimeAsync(25)
      f.recall()
      await vi.advanceTimersByTimeAsync(800)
      f.recall('om_middle')
      await vi.advanceTimersByTimeAsync(5000)
      await f.finish()
      expect(requests).toEqual([final, 'om_middle/最终答复', retry])
      expect(f.store.listEvents(20).filter(e => e.kind === 'reply')).toHaveLength(0)
      expect(f.store.listEvents(20).filter(e => e.kind === 'error')).toHaveLength(1)
      expect(f.topic().turnCount).toBe(1)
      expect(f.dispatchStagedHandoff).not.toHaveBeenCalled()
    } finally { vi.useRealTimers(); f.close() }
  })
})

const taskKey = { chatId: scope.chatId, topicAnchor: scope.rootId }
type DeliveryMode = 'live' | 'running' | 'interrupted'

// Only the channel and the completed SDK turn are simulated. Both partners register
// real pending rows and settle through the same claim path as a live delivery.
function restartScenario() {
  const dir = mkdtempSync(join(tmpdir(), 'workmate-topic-restart-'))
  const sendReply = vi.fn(async (input: SendLarkReplyOptions) => ({
    ...scope, messageId: 'om_receipt_' + input.replyToMessageId,
  }))
  const transport = { sendReply, getCachedUserName: () => 'Demo', removeReaction: vi.fn() } as unknown as LarkBotTransport

  function open() {
    const store = new LarkBridgeStore(dir)
    const { topics, host } = recoveryHost(store, transport)
    const registry = new TurnStateRegistry(host)
    const delivery = new TurnReplyDelivery(host, registry, new InboundPayloadHydrator(host))
    return { store, topics, host, registry, delivery, close: () => { topics.dispose(); store.close() } }
  }

  let live = open()
  onTestFinished(() => { live.close(); rmSync(dir, { recursive: true, force: true }) })
  for (const id of ['alpha', 'beta']) {
    live.store.upsertBot({
      ...bot, id, name: id, larkAppId: 'cli_' + id, defaultWorkingDir: dir, topicChatTabEnabled: true,
      topicStatusReaction: false, replyFooterEnabled: false, sendIntermediateMessages: false,
    })
    live.store.upsertGroup({ botId: id, chatId: scope.chatId, enabled: true })
  }

  function admit(id: 'alpha' | 'beta', startedAtMs: number, createTimeMs = startedAtMs) {
    const { store, topics, registry, delivery } = live
    const actor = store.getBot(id)!
    const message = {
      ...msg('om_turn_' + id), botId: id, larkAppId: actor.larkAppId, createTimeMs,
      rawContent: '{}', mentions: [], msgType: 'text' as const,
    }
    const routeKey = [actor.larkAppId, scope.chatId, scope.rootId].join(':')
    const sessionId = 'session-' + id
    const traceId = 'trace-' + id
    const execution = topics.beginExecution({
      msg: message, startedAtMs, routeKey, sessionMode: 'thread', replyMode: 'new-topic',
    })!
    expect(execution.isLive()).toBe(true)
    const cancelController = new AbortController()
    const activeTurn = registry.registerActiveTurn({
      traceId, botId: id, chatId: scope.chatId, messageId: message.messageId, routeKey, trigger: 'mention',
      allowSilentEmptyReply: false, startedAtMs, transport, inboundMsg: message, replyMode: 'new-topic',
      cancelController, intermediateSentCount: 0, recoveryAttempts: 0, gracefulRecoveryAttempts: 0,
    })
    activeTurn.topicExecution = execution
    activeTurn.sessionId = execution.sessionId = sessionId
    activeTurn.targetTurn = 1
    registry.persistActiveTurn(activeTurn)
    const pending = store.listPendingTurns().find(row => row.id === activeTurn.id)!
    expect(pending).toMatchObject({ sessionId, targetTurn: 1 })

    async function reply(rejected = false) {
      if (rejected) sendReply.mockImplementationOnce(async input => {
        input.onAttemptState?.('rejected')
        throw new Error('delivery rejected')
      })
      const decision: AgentDecision = {
        action: 'agent', trigger: 'mention', routeKey, workingDir: dir, workspaceName: 'test', agentPreset: 'standard',
        sessionMode: 'thread', replyMode: 'new-topic', useCard: false, cotEnabled: false, cotToolResultEnabled: true,
        sendIntermediateMessages: false, allowSilentEmptyReply: false, autoCloseAfterCompletion: false,
        turnReminders: [], userText: message.text, promptText: message.text,
      }
      const acquired = { sessionId, isNew: true, disposeAfter: false, agent: { session: { id: sessionId } } }
      await delivery.settleBatchReply({
        bot: actor, transport, groupConfig: undefined, acquired: acquired as unknown as AcquiredAgent,
        effectiveDecision: decision, startedMs: startedAtMs, replyText: '已处理',
        batchItems: [{ msg: message, decision, activeTurn, cancelController, mediaCache: new InboundMediaCache(), traceId }],
      })
      expect(execution.outcome).toBe(rejected ? 'failed' : 'delivered')
      await execution.finish()
      expect(store.hasPendingTurn(activeTurn.id)).toBe(false)
      expect(deliveryEvents(sessionId)).toEqual([rejected ? 'error' : 'reply'])
    }
    return { message, sessionId, activeTurn, pending, reply }
  }

  function deliveryEvents(id: string) {
    return live.store.listEvents(20)
      .filter(event => event.sessionId === id && (event.kind === 'reply' || event.kind === 'error'))
      .map(event => event.kind)
  }

  function failDelegation(id: string) {
    const now = Date.now()
    const job = live.store.upsertReminder({
      id, title: '待跟进', prompt: '核查', scheduledAt: new Date(now + 60_000).toISOString(),
      status: 'running', kind: 'delegation', createdAtMs: now, updatedAtMs: now,
      origin: { botId: bot.id, chatId: scope.chatId, chatType: 'group', deliveryMode: 'thread', replyToMessageId: scope.rootId },
    })
    live.store.upsertReminder({ ...job, status: 'archived', resolution: 'error', archivedAtMs: now })
    const marker = live.store.topicRepo.taskEvidence(taskKey)!.followUpError
    expect(marker).toBeTruthy()
    return marker!
  }

  function reopen() {
    live.close()
    live = open()
    reconcileTopicHistory(live.store.db)
  }

  async function replay(pending: LarkPendingTurn) {
    live.store.upsertPendingTurn(pending)
    reopen()
    const { store, host } = live
    await new InboundPipeline(host).recoverStalePendingTurns(pending.botId)
    expect(store.listPendingTurns()).toEqual([])
    sendReply.mockClear()
    expect(await new InboundPipeline(host).recoverStalePendingTurns(pending.botId)).toBe(0)
    expect(sendReply).not.toHaveBeenCalled()
  }

  async function complete(turn: ReturnType<typeof admit>, mode: DeliveryMode, options: {
    onSend?: () => void
    reject?: boolean
  } = {}) {
    if (mode === 'interrupted') {
      const decided = live.store.topicRepo.taskEvidence(taskKey)
      live.registry.suspendSingleTurnForRestart(turn.activeTurn, Date.now(), { preserveLiveAgents: true })
      const execution = turn.activeTurn.topicExecution!
      execution.outcome = 'interrupted'
      await execution.finish()
      expect(live.store.topicRepo.taskEvidence(taskKey)).toEqual(decided)
    }
    if (mode !== 'live') {
      reopen()
      expect(live.store.listPendingTurns()).toMatchObject([{ id: turn.activeTurn.id, status: mode }])
    }
    const { store, host } = live
    sendReply.mockClear()
    const blocked = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    sendReply.mockImplementationOnce(async () => {
      blocked.resolve()
      await resume.promise
      if (options.reject) throw Object.assign(new Error('delivery rejected'), { code: 230001 })
      return { ...scope, messageId: 'om_recovered' }
    })
    const pipeline = new InboundPipeline(host)
    const completion = mode === 'live' ? turn.reply() : pipeline.recoverStalePendingTurns(turn.message.botId)
    await Promise.race([blocked.promise, completion.then(() => { throw Error('delivery missed barrier') })])
    try {
      expect(store.listPendingTurns()).toEqual([])
      options.onSend?.()
    } finally {
      resume.resolve()
      await completion
    }
    expect(pipeline.getActiveCount()).toBe(0)
    expect(store.listPendingTurns()).toEqual([])
    expect(store.getStorageStats().tableCounts.topic_admissions).toBe(0)
    expect(await new InboundPipeline(host).recoverStalePendingTurns(turn.message.botId)).toBe(0)
    expect(sendReply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ replyToMessageId: turn.message.messageId }))
    expect(deliveryEvents(turn.sessionId)).toEqual([options.reject ? 'error' : 'reply'])
  }

  function verify(
    winner: ReturnType<typeof admit>, status: 'failed' | 'done', turnCount: number, followUpError: string | null = null,
  ) {
    const { store, topics } = live
    const pending = { listPending: () => [] }
    const expected = { status, turnCount }
    function check() {
      expect(store.topicRepo.getTopic(scope.chatId, scope.rootId)).toMatchObject({
        ...expected, latestSessionId: winner.sessionId, statusReason: status === 'done' ? 'auto_done' : 'failed',
      })
      expect(store.topicRepo.taskEvidence(taskKey)).toMatchObject({
        sourceId: winner.message.messageId, sourceTime: winner.message.createTimeMs, followUpError,
      })
      const host = { store, topics, questions: pending, approvals: pending } as unknown as Parameters<typeof taskPage>[0]
      const owner = taskPage(host, {
        view: 'list', limit: 30, offset: 0, offsets: { waiting: 0, active: 0, done: 0 },
      })
      const board = new TopicBoardViewerService(store).buildPublicPayload(scope.chatId, 'https://example.com')
      expect(owner.tasks).toMatchObject([{ ...expected, topic: { latestSessionId: winner.sessionId } }])
      expect(board.items).toMatchObject([expected])
      expect(owner.counts).toEqual(board.counts)
      expect(owner.counts).toEqual({ waiting: 0, active: 0, done: 0, [status]: 1 })
    }
    check()
    expect(reconcileTopicHistory(store.db)).toBe(0)
    check()
  }
  return {
    admit, failDelegation, complete, replay, verify,
    topic: () => live.store.topicRepo.getTopic(scope.chatId, scope.rootId),
    markDone: () => live.topics.markDone({ ...taskKey, botId: bot.id }),
  }
}

describe.each(['live', 'running', 'interrupted'] as const)('topic delivery across restart (%s)', mode => {
  it.each([
    { outcome: 'delivered', delta: 1 },
    { outcome: 'rejected', delta: 1 },
    { outcome: 'rejected', delta: 0 },
  ])('counts the older receipt but keeps the newer $outcome result ($delta ms apart)', async ({ outcome, delta }) => {
    const f = restartScenario()
    const start = Date.now() - 10_000
    const older = f.admit('alpha', start, start - 1000)
    // The older input has a later message timestamp. Admission order must win even within a millisecond.
    const newer = f.admit('beta', start + delta, start - 2000)
    const rejected = outcome === 'rejected'
    await newer.reply(rejected)
    await f.complete(older, mode)
    f.verify(newer, rejected ? 'failed' : 'done', rejected ? 1 : 2)
  })

  it.each(['none', 'after admission', 'while sending'] as const)('only clears the matching error (later failure %s)', async when => {
    const f = restartScenario()
    await f.admit('beta', Date.now() - 10_000).reply()
    const first = f.failDelegation('first')
    const retry = f.admit('alpha', Date.now())
    let subsequent: string | null = null
    if (when === 'after admission') subsequent = f.failDelegation('next')
    await f.complete(retry, mode, {
      onSend: () => { if (when === 'while sending') subsequent = f.failDelegation('next') },
    })
    if (when !== 'none') {
      expect(subsequent).toBeTruthy()
      expect(subsequent).not.toBe(first)
    }
    f.verify(retry, when === 'none' ? 'done' : 'failed', 2, subsequent)
  })
})

it('keeps the original delegation failure when the recovered retry is rejected', async () => {
  const f = restartScenario()
  await f.admit('beta', Date.now() - 10_000).reply()
  const failure = f.failDelegation('first')
  const retry = f.admit('alpha', Date.now())
  await f.complete(retry, 'running', { reject: true })
  f.verify(retry, 'failed', 1, failure)
})

it('does not credit a consumed retry again when its original pending row reappears', async () => {
  const f = restartScenario()
  await f.admit('beta', Date.now() - 10_000).reply()
  f.failDelegation('first')
  const retry = f.admit('alpha', Date.now())
  await retry.reply()
  f.verify(retry, 'done', 2)
  const later = f.failDelegation('later')
  await f.replay(retry.pending)
  f.verify(retry, 'failed', 2, later)
})

it('honors a manual close after registration across restart and accepts a later user turn', async () => {
  const f = restartScenario()
  const pending = f.admit('alpha', Date.now() - 10_000)
  const closed = (await f.markDone())!
  expect(closed).toMatchObject({ status: 'done', statusReason: 'manual_done', turnCount: 0 })
  await f.complete(pending, 'interrupted')
  expect(f.topic()).toEqual(closed)
  const next = f.admit('beta', closed.lastClosedAtMs! + 1)
  await next.reply()
  f.verify(next, 'done', 1)
})
