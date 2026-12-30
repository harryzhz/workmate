import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  LarkBotConfigSchema, LarkBotTransport, LarkGroupConfigSchema,
  type InboundLarkMessage, type SendLarkReplyOptions,
} from '@workmate/channel-lark'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { directApps } from '../src/apps.js'
import { PreviewRetirements } from '../src/apps/preview-retirement.js'
import { AppsService } from '../src/apps/service.js'
import { appsTurn } from '../src/apps/turn.js'
import { InboundPipeline, type InboundPipelineHost } from '../src/inbound-pipeline.js'
import { InboundPayloadHydrator } from '../src/inbound/payload-hydrator.js'
import { TurnRecoveryCoordinator, type ReplayTurnRunner } from '../src/inbound/recovery-coordinator.js'
import { TurnReplyDelivery } from '../src/inbound/reply-delivery.js'
import { TurnStateRegistry, type QueuedWorkerTurnItem, type RecoveryRunContext } from '../src/inbound/turn-state-registry.js'
import { InboundMediaCache } from '../src/media-intake.js'
import type { AcquiredAgent, AgentDecision } from '../src/session-coordinator.js'
import { previewReceiptKey } from '../src/storage/preview-receipts.js'
import { readTopicWork, reconcileTopicHistory } from '../src/storage/topic-evidence.js'
import { LarkBridgeStore } from '../src/store.js'
import { taskPage } from '../src/topics/task-service.js'
import { TopicBoardViewerService } from '../src/topics/topic-board-viewer.js'
import { TopicService } from '../src/topics/topic-service.js'
import {
  MAX_AUTO_RESUME_AGE_MS, MAX_AUTO_RESUME_ATTEMPTS, MAX_AUTO_RESUME_TOTAL_AGE_MS, MAX_GRACEFUL_AUTO_RESUME_ATTEMPTS,
} from '../src/turn-recovery.js'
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
  messages: string[] | null = ['最终答复'], beforeRead?: () => Promise<void>,
) {
  const read = async () => {
    await beforeRead?.()
    if (messages === null) return { events: [{ type: 'turn/start', data: { turn: 1 } }] }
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

  function open(finished = true, beforeRead?: () => Promise<void>) {
    const store = new LarkBridgeStore(dir)
    const { topics, host } = recoveryHost(store, transport, finished ? undefined : null, beforeRead)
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

  // Registration waits for the initial reaction, so two admissions can register in reverse.
  function prepare(
    id: 'alpha' | 'beta', startedAtMs: number, overrides: Partial<InboundLarkMessage> = {}, recovery?: RecoveryRunContext,
  ) {
    const { store, topics, registry, delivery } = live
    const actor = store.getBot(id)!
    const message = {
      ...msg('om_turn_' + id), botId: id, larkAppId: actor.larkAppId, createTimeMs: startedAtMs,
      rawContent: '{}', mentions: [], msgType: 'text' as const, ...overrides,
    }
    const routeKey = [actor.larkAppId, message.chatId, message.rootId].join(':')
    const sessionId = 'session-' + id
    const traceId = 'trace-' + id + '-' + message.messageId
    const sources = recovery?.batchSourceMsgs
    const execution = topics.beginExecution({
      msg: message, startedAtMs, routeKey, sessionMode: 'thread', replyMode: 'new-topic',
      recovery: !!recovery, admissions: recovery?.admissions,
      recoverySources: sources && (() => sources),
    })!
    expect(execution.isLive()).toBe(true)
    const decision: AgentDecision = {
      action: 'agent', trigger: 'mention', routeKey, workingDir: dir, workspaceName: 'test', agentPreset: 'standard',
      sessionMode: 'thread', replyMode: 'new-topic', useCard: false, cotEnabled: false, cotToolResultEnabled: true,
      sendIntermediateMessages: false, allowSilentEmptyReply: false, autoCloseAfterCompletion: false,
      turnReminders: [], userText: message.text, promptText: message.text,
    }
    const mode = directApps(actor, message, decision, store)
    return function register() {
      const cancelController = new AbortController()
      const activeTurn = registry.registerActiveTurn({
        ...(mode === 'explicit' ? { appsDelivery: appsTurn(mode, decision) } : {}),
        id: recovery?.pendingTurnId, traceId, botId: id, chatId: scope.chatId, messageId: message.messageId, routeKey, trigger: 'mention',
        allowSilentEmptyReply: false, startedAtMs, transport, inboundMsg: message, replyMode: 'new-topic',
        cancelController, intermediateSentCount: 0, recoveryAttempts: 0, gracefulRecoveryAttempts: 0,
      })
      activeTurn.topicExecution = execution
      activeTurn.sessionId = execution.sessionId = sessionId
      activeTurn.targetTurn = 1
      registry.persistActiveTurn(activeTurn)
      const pending = store.listPendingTurns().find(row => row.id === activeTurn.id)!
      expect(pending).toMatchObject({ sessionId, targetTurn: 1 })
      const item = { msg: message, decision, activeTurn, cancelController, mediaCache: new InboundMediaCache(), traceId }

      async function reply(rejected = false, peers: QueuedWorkerTurnItem[] = []) {
        if (rejected) sendReply.mockImplementationOnce(async input => {
          input.onAttemptState?.('rejected')
          throw new Error('delivery rejected')
        })
        const acquired = { sessionId, isNew: true, disposeAfter: false, agent: { session: { id: sessionId } } }
        const batchItems = [...peers, item]
        await delivery.settleBatchReply({
          bot: actor, transport, groupConfig: undefined, acquired: acquired as unknown as AcquiredAgent,
          effectiveDecision: decision, startedMs: startedAtMs, replyText: '已处理', batchItems,
        })
        for (const { activeTurn: member } of batchItems) {
          expect(member.topicExecution!.outcome).toBe(rejected ? 'failed' : 'delivered')
          await member.topicExecution!.finish()
          expect(store.hasPendingTurn(member.id)).toBe(false)
        }
        expect(deliveryEvents(sessionId)).toEqual([rejected ? 'error' : 'reply'])
      }
      return { message, sessionId, activeTurn, pending, reply, item }
    }
  }

  function admit(id: 'alpha' | 'beta', startedAtMs: number, createTimeMs = startedAtMs) {
    return prepare(id, startedAtMs, { createTimeMs })()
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

  function reopen(finished = true, beforeRead?: () => Promise<void>) {
    live.close()
    live = open(finished, beforeRead)
    reconcileTopicHistory(live.store.db)
  }

  async function replay(pending: LarkPendingTurn) {
    live.store.upsertPendingTurn(pending)
    reopen()
    const { store, host, topics } = live
    expect(topics.captureAdmissions(store.listPendingTurns())).toEqual([])
    sendReply.mockClear()
    await new InboundPipeline(host).recoverStalePendingTurns(pending.botId)
    expect(sendReply).toHaveBeenCalledOnce()
    expect(store.listPendingTurns()).toEqual([])
    expect(store.getStorageStats().tableCounts.topic_admissions).toBe(0)
    sendReply.mockClear()
    expect(await new InboundPipeline(host).recoverStalePendingTurns(pending.botId)).toBe(0)
    expect(sendReply).not.toHaveBeenCalled()
  }

  async function complete(turn: ReturnType<typeof admit>, mode: DeliveryMode, options: {
    onSend?: (pipeline: InboundPipeline) => void | Promise<void>
    peer?: QueuedWorkerTurnItem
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
      const pending = live.store.listPendingTurns()
      expect(pending).toHaveLength(options.peer ? 2 : 1)
      expect(pending.at(-1)).toMatchObject({ id: turn.activeTurn.id, status: mode })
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
    const completion = mode === 'live'
      ? turn.reply(false, options.peer ? [options.peer] : [])
      : pipeline.recoverStalePendingTurns(turn.message.botId)
    await Promise.race([blocked.promise, completion.then(() => { throw Error('delivery missed barrier') })])
    try {
      expect(store.listPendingTurns()).toEqual([])
      await options.onSend?.(pipeline)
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

  function checkPages(status: 'failed' | 'done', turnCount: number, latestSessionId?: string) {
    const { store, topics } = live
    const pending = { listPending: () => [] }
    const expected = { status, turnCount }
    const host = { store, topics, questions: pending, approvals: pending } as unknown as Parameters<typeof taskPage>[0]
    const owner = taskPage(host, {
      view: 'list', limit: 30, offset: 0, offsets: { waiting: 0, active: 0, done: 0 },
    })
    const board = new TopicBoardViewerService(store).buildPublicPayload(scope.chatId, 'https://example.com')
    expect(owner.tasks).toMatchObject([{ ...expected, ...(latestSessionId && { topic: { latestSessionId } }) }])
    expect(board.items).toMatchObject([expected])
    expect(owner.counts).toEqual(board.counts)
    expect(owner.counts).toEqual({ waiting: 0, active: 0, done: 0, [status]: 1 })
  }

  function verify(
    winner: ReturnType<typeof admit>, reason: 'failed' | 'done' | 'interrupted', turnCount: number, followUpError: string | null = null,
  ) {
    const { store } = live
    const status = reason === 'done' ? 'done' : 'failed'
    const expected = { status, turnCount }
    function check() {
      expect(store.topicRepo.getTopic(scope.chatId, scope.rootId)).toMatchObject({
        ...expected, latestSessionId: winner.sessionId, statusReason: reason === 'done' ? 'auto_done' : reason,
      })
      expect(store.topicRepo.taskEvidence(taskKey)).toMatchObject({
        sourceId: winner.message.messageId, sourceTime: winner.message.createTimeMs, followUpError,
      })
      checkPages(status, turnCount, winner.sessionId)
    }
    check()
    expect(reconcileTopicHistory(store.db)).toBe(0)
    check()
  }
  return {
    get live() { return live },
    admit, prepare, failDelegation, complete, replay, verify, reopen, transport, deliveryEvents, sendReply, checkPages,
    evidence: () => live.store.topicRepo.taskEvidence(taskKey)!,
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

type RestartFixture = ReturnType<typeof restartScenario>
type RegisteredTurn = ReturnType<RestartFixture['admit']>

function admission(f: RestartFixture, turn: RegisteredTurn) {
  const [original] = f.live.topics.captureAdmissions([turn.pending])
  expect(original).toBeDefined()
  return original!
}

// Reproduce the old writer: admission had no route, but the pending turn already
// carried the peer-collab decision. Only the erroneous retry link must be ignored.
function legacyPeer(f: RestartFixture, at: number, failure: string) {
  const peer = f.prepare('alpha', at, {
    messageId: 'om_handoff', senderType: 'bot', senderOpenId: 'ou_beta',
  })()
  const before = admission(f, peer)
  expect(before.retryOf).toBe(failure)
  const { store } = f.live
  store.upsertPendingTurn({ ...peer.pending, trigger: 'peer-collab' })
  store.recordPeerCollabEvent({
    kind: 'handoff', mode: 'feishu', status: 'ok', ...scope, fromBotId: 'beta', toBotId: 'alpha',
    triggerMessageId: peer.message.messageId, summary: '请核对',
  })
  expect(admission(f, peer)).toEqual({ ...before, retryOf: null })
  return peer
}

it.each(['prior', 'during delivery', 'rejected'] as const)('preserves independent failures on legacy peer recovery (%s)', async when => {
  const f = restartScenario()
  await f.admit('beta', Date.now() - 10_000).reply()
  let failure = f.failDelegation('prior')
  const peer = legacyPeer(f, Date.now(), failure)
  await f.complete(peer, 'running', {
    reject: when === 'rejected',
    onSend: () => { if (when === 'during delivery') failure = f.failDelegation('another') },
  })
  f.verify(peer, 'failed', when === 'rejected' ? 1 : 2, failure)
  f.reopen()
  f.verify(peer, 'failed', when === 'rejected' ? 1 : 2, failure)
})

it.each(['peer', 'user'] as const)('keeps retry ownership per recovered member when the latest member is a %s', async last => {
  const f = restartScenario()
  const t = Date.now() - 1000
  await f.admit('beta', t - 1000).reply()
  const failure = f.failDelegation('prior')
  const user = () => f.prepare('alpha', t, { messageId: 'om_retry' })()
  const peer = () => legacyPeer(f, t, failure)
  const [first, latest] = last === 'peer' ? [user(), peer()] : [peer(), user()]
  expect(admission(f, last === 'peer' ? first : latest).retryOf).toBe(failure)
  await f.complete(latest, 'running', { peer: first.item })
  f.verify(latest, last === 'peer' ? 'failed' : 'done', 2, last === 'peer' ? failure : null)
})

async function abandon(f: RestartFixture, turn: RegisteredTurn, reason: 'expired' | 'offline' | 'disabled' | 'exhausted') {
  f.reopen(false)
  const { host, store } = f.live
  const { botId, chatId, traceId } = turn.pending
  if (reason === 'offline') Object.assign(host.connections, { getTransport: () => undefined })
  if (reason === 'disabled') store.upsertGroup({ botId, chatId, enabled: false })
  const delay = reason === 'offline' ? 25 * 60 * 60_000 : reason === 'expired' ? MAX_AUTO_RESUME_AGE_MS + 1000 : 0
  const pipeline = new InboundPipeline(host)
  await pipeline.recoverStalePendingTurns(botId, Date.now() + delay)
  expect(store.hasPendingTurn(turn.pending.id)).toBe(false)
  expect(await pipeline.recoverStalePendingTurns(botId)).toBe(0)
  const events = store.listEvents(40).filter(e => e.traceId === traceId).map(e => e.kind)
  expect(events).toContain(reason === 'disabled' ? 'lifecycle' : 'error')
  expect(events).not.toContain('reply')
}

async function shutdown(f: RestartFixture) {
  const { host, registry, delivery } = f.live
  const recovery = new TurnRecoveryCoordinator(
    host, registry, new InboundPayloadHydrator(host), delivery, {} as never, vi.fn(),
  )
  // Bridge shutdown sets disposed before suspension. No subscriber can repair the result here.
  Object.assign(host, { isDisposed: () => true })
  f.live.topics.dispose()
  await recovery.suspendActiveTurnsForShutdown()
  f.reopen()
}

async function discard(f: RestartFixture, turn: RegisteredTurn, phase: 'shutdown' | 'restart') {
  if (phase === 'restart') return abandon(f, turn, 'expired')
  turn.activeTurn.recoveryAttempts = MAX_AUTO_RESUME_ATTEMPTS
  await shutdown(f)
}

describe('ending a pending request without a final answer', () => {
  it.each([
    ['expired', 'running'], ['expired', 'suspended'], ['exhausted', 'running'],
    ['exhausted', 'suspended'], ['disabled', 'running'], ['offline', 'running'],
  ] as const)('retires a newer %s follow-up (%s) without crediting the interruption notice', async (reason, mode) => {
    const f = restartScenario()
    const start = Date.now() - 10_000
    await f.admit('beta', start).reply()
    const next = f.admit('alpha', start)
    const original = admission(f, next)
    if (mode === 'suspended') {
      if (reason === 'exhausted') next.activeTurn.gracefulRecoveryAttempts = MAX_GRACEFUL_AUTO_RESUME_ATTEMPTS
      f.live.registry.suspendSingleTurnForRestart(next.activeTurn, Date.now(), { preserveLiveAgents: true })
    } else if (reason === 'exhausted') {
      next.activeTurn.recoveryAttempts = MAX_AUTO_RESUME_ATTEMPTS
      f.live.registry.persistActiveTurn(next.activeTurn)
    }

    await abandon(f, next, reason)
    f.verify(next, 'interrupted', 1)
    expect(f.evidence().position).toEqual({ order: original.order, startedAtMs: start })
    expect(f.live.store.getStorageStats().tableCounts.topic_admissions).toBe(0)
  })

  it.each(['age', 'crash attempts', 'graceful attempts'] as const)('settles shutdown abandonment by %s before restart', async reason => {
    const f = restartScenario()
    const start = Date.now() - (reason === 'age' ? MAX_AUTO_RESUME_TOTAL_AGE_MS + 1000 : 10_000)
    await f.admit('beta', start - 1).reply()
    const next = f.admit('alpha', start)
    const original = admission(f, next)
    if (reason === 'crash attempts') next.activeTurn.recoveryAttempts = MAX_AUTO_RESUME_ATTEMPTS
    if (reason === 'graceful attempts') next.activeTurn.gracefulRecoveryAttempts = MAX_GRACEFUL_AUTO_RESUME_ATTEMPTS
    f.live.registry.persistActiveTurn(next.activeTurn)
    await shutdown(f)

    expect(f.live.store.listPendingTurns()).toEqual([])
    expect(f.deliveryEvents(next.sessionId)).toEqual(['error'])
    f.verify(next, 'interrupted', 1)
    expect(f.evidence().position).toEqual({ order: original.order, startedAtMs: start })
  })

  it.each(['shutdown', 'restart'] as const)('retains the first interruption without a previous answer at %s', async phase => {
    const f = restartScenario()
    const turn = f.admit('alpha', Date.now() - 10_000)
    await discard(f, turn, phase)
    f.verify(turn, 'interrupted', 0)
  })

  it.each(['shutdown', 'restart'] as const)('keeps a newer final result if an older pending turn is abandoned on %s', async phase => {
    const f = restartScenario()
    const start = Date.now() - 10_000
    const older = f.admit('alpha', start)
    const winner = f.admit('beta', start)
    await winner.reply()
    await discard(f, older, phase)
    expect(f.live.store.listPendingTurns()).toEqual([])
    f.verify(winner, 'done', 1)
  })

  it('keeps queued work visible until it drains without losing the newer interruption', async () => {
    const f = restartScenario()
    const start = Date.now() - 10_000
    const earlier = f.admit('beta', start)
    const latest = f.admit('alpha', start)
    await abandon(f, latest, 'expired')
    expect(f.topic()).toMatchObject({ status: 'active', statusReason: 'queued', turnCount: 0 })
    await f.complete(earlier, 'running')
    f.verify(latest, 'interrupted', 1)
  })

  it.each(['shutdown', 'restart'] as const)('preserves manual closure when pending work is discarded at %s', async phase => {
    const f = restartScenario()
    const turn = f.admit('alpha', Date.now() - 10_000)
    const closed = (await f.markDone())!
    await discard(f, turn, phase)
    expect(f.topic()).toEqual(closed)
    const fresh = f.admit('beta', closed.lastClosedAtMs! + 1)
    await fresh.reply()
    f.verify(fresh, 'done', 1)
  })

  it('preserves a recoverable turn on graceful shutdown and credits its actual delivery once', async () => {
    const f = restartScenario()
    const start = Date.now() - 10_000
    await f.admit('beta', start - 1).reply()
    const next = f.admit('alpha', start)
    await shutdown(f)
    expect(f.topic()).toMatchObject({ status: 'active', turnCount: 1 })
    expect(f.live.store.listPendingTurns()).toMatchObject([{ id: next.pending.id, status: 'interrupted' }])
    await new InboundPipeline(f.live.host).recoverStalePendingTurns('alpha')
    f.verify(next, 'done', 2)
  })
})

describe('same-millisecond batch admission order', () => {
  it.each(['live', 'running'] as const)('keeps the original recipient but credits the latest batch member (%s)', async mode => {
    const f = restartScenario()
    const t = Date.now() - 10_000
    const first = f.prepare('alpha', t, { messageId: 'om_first', createTimeMs: t - 100 })
    const other = f.admit('beta', t)
    const newest = f.prepare('alpha', t, { messageId: 'om_latest', createTimeMs: t - 200 })()
    const recipient = first()
    const position = admission(f, newest)
    expect(position.order).toBeGreaterThan(admission(f, other).order)
    await other.reply(true)
    await f.complete(recipient, mode, { peer: newest.item })
    f.verify(newest, 'done', 1)
    expect(f.evidence().position).toEqual({ order: position.order, startedAtMs: t })
    // The non-winning member belongs to the same delivered batch.
    await f.replay(recipient.pending)
    f.verify(newest, 'done', 1)
  })

  it('retains admission order and retry ownership when a partially executed batch is replayed', async () => {
    const f = restartScenario()
    const t = Date.now() - 10_000
    await f.admit('beta', t - 2000).reply()
    const first = f.prepare('alpha', t, { messageId: 'om_first', createTimeMs: t - 100 })
    f.failDelegation('before-latest')
    const latest = f.prepare('alpha', t, { messageId: 'om_latest', createTimeMs: t - 200 })()
    const recipient = first()
    const position = admission(f, latest)
    f.reopen(false)
    const { host, registry, delivery } = f.live
    const replay = vi.fn<ReplayTurnRunner>(async (_bot, _transport, message, _decision, _group, _trace, recovery) => {
      const turn = f.prepare('alpha', recovery.startedAtMs, message, recovery)()
      recovery.onTurnSlotAcquired?.()
      await turn.reply()
    })
    const coordinator = new TurnRecoveryCoordinator(
      host, registry, new InboundPayloadHydrator(host), delivery,
      { resolveDecisionForMessage: () => recipient.item.decision } as never, replay,
    )
    await coordinator.recoverStalePendingTurns('alpha')
    await coordinator.waitForRecoveries()
    expect(replay).toHaveBeenCalledOnce()
    expect(replay.mock.calls[0]![2].messageId).toBe(recipient.message.messageId)
    expect(f.live.store.listPendingTurns()).toEqual([])
    expect(f.deliveryEvents(latest.sessionId)).toEqual(['reply'])
    f.verify(latest, 'done', 2)
    expect(f.evidence().position).toEqual({ order: position.order, startedAtMs: t })
  })

  it.each(['none', 'first', 'last', 'another failure'] as const)('attributes a batch retry after an in-flight change (%s)', async change => {
    const f = restartScenario()
    const t = Date.now() - 10_000
    await f.admit('beta', t - 2000).reply()
    const first = f.prepare('alpha', t, { messageId: 'om_first', createTimeMs: t - 100 })
    const before = f.failDelegation('first')
    const latest = f.prepare('alpha', t, { messageId: 'om_latest', createTimeMs: t - 200 })()
    const recipient = first()
    const winner = change === 'last' ? recipient : latest
    const position = admission(f, winner)
    let retained = change === 'last' ? before : null
    await f.complete(recipient, 'running', {
      peer: latest.item,
      onSend: async pipeline => {
        if (change === 'another failure') retained = f.failDelegation('next')
        if (change !== 'first' && change !== 'last') return
        const { botId, larkAppId, chatId, messageId } = (change === 'first' ? recipient : latest).message
        await pipeline.handleMessageRecalled(botId, f.transport, { botId, larkAppId, chatId, messageId })
      },
    })
    f.verify(winner, retained ? 'failed' : 'done', 2, retained)
    expect(f.evidence().position).toEqual({ order: position.order, startedAtMs: t })
  })
})

describe('consumed recovery sources', () => {
  it.each(['rejected', 'same time', 'estimated'] as const)('does not count a restored snapshot after a later result (%s)', async mode => {
    const f = restartScenario()
    const t = Date.now() - 10_000
    const consumed = f.prepare('alpha', t, { createTimeEstimated: mode === 'estimated' })()
    const latest = f.admit('beta', t + 1, mode === 'same time' ? t : t + 1)
    await consumed.reply()
    await latest.reply(mode === 'rejected')
    const before = f.evidence()
    await f.replay(consumed.pending)
    expect(f.evidence()).toEqual(before)
    if (mode === 'rejected') f.verify(latest, 'failed', 1)
    else f.verify(latest, 'done', 2)
  })

  it('counts two admitted recipients of the same trigger independently', async () => {
    const f = restartScenario()
    const t = Date.now() - 10_000
    const trigger = { messageId: 'om_shared', senderType: 'bot' as const }
    const first = f.prepare('alpha', t, trigger)()
    const second = f.prepare('beta', t, trigger)()
    await first.reply()
    await f.complete(second, 'running')
    f.verify(second, 'done', 2)
    await f.replay(first.pending)
    f.verify(second, 'done', 2)
  })
})

describe('Apps recall after restart', () => {
  function admitApps(f: ReturnType<typeof restartScenario>, id: 'alpha' | 'beta', at: number, topic = scope) {
    const { store } = f.live
    store.upsertBot({ ...store.getBot(id)!, experimental: { apps: true, appsPreview: true } })
    const turn = f.prepare(id, at, { ...topic, text: '/apps 查看趋势', replyAnchorMessageId: 'om_target' })()
    expect(turn.pending.inboundMsg?.appsDelivery?.mode).toBe('explicit')
    return turn
  }

  function restore(f: ReturnType<typeof restartScenario>, beforeRead?: () => Promise<void>) {
    f.reopen(true, beforeRead)
    const { host, store, topics } = f.live
    const stop = new AbortController()
    onTestFinished(() => stop.abort())
    const apps = new AppsService({ store, origin: () => 'https://example.org', signal: stop.signal })
    Object.assign(host, { appsAnswers: apps })
    const pipeline = new InboundPipeline(host)
    f.sendReply.mockClear()
    const changes: string[] = []
    topics.onTopicChanged(e => changes.push(e.topic.status))
    // A synchronous queue read during notification must not repeat the same write.
    const reread = vi.fn(() => store.listPendingTurns().length)
    store.onTopicWorkChanged(reread)
    function recall(messageId: string, id = 'alpha', chatId = scope.chatId) {
      pipeline.handleMessageRecalled(id, f.transport, { botId: id, larkAppId: 'cli_' + id, messageId, chatId })
    }
    async function checkRetired(previous: 'none' | 'answered' | 'closed' = 'none') {
      expect(store.countPendingTurns()).toBe(0)
      expect(store.getStorageStats().tableCounts.topic_admissions).toBe(0)
      expect(readTopicWork(store.db)).toEqual([])
      const status = previous === 'none' ? 'failed' : 'done'
      expect(changes).toEqual(previous === 'closed' ? [] : [status])
      expect(f.topic()?.statusReason).toBe({ none: 'interrupted', answered: 'auto_done', closed: 'manual_done' }[previous])
      f.checkPages(status, previous === 'answered' ? 1 : 0)
      expect(reconcileTopicHistory(store.db)).toBe(0)
      expect(await pipeline.recoverStalePendingTurns('alpha')).toBe(0)
      expect(f.sendReply).not.toHaveBeenCalled()
    }
    return { store, pipeline, apps, changes, recall, checkRetired, reread }
  }

  it.each(['suspended', 'marked', 'reading', 'batch'] as const)('refreshes the affected topic once (%s)', async path => {
    const f = restartScenario()
    const t = Date.now() - 10_000
    const { message, activeTurn } = admitApps(f, 'alpha', t)
    if (path === 'suspended') f.live.registry.suspendSingleTurnForRestart(activeTurn, Date.now(), { preserveLiveAgents: true })
    if (path === 'batch') admitApps(f, 'beta', t + 1)
    const r = restore(f, path === 'reading' ? async (): Promise<void> => r.recall(message.messageId) : undefined)
    expect(f.topic()?.statusReason).toBe('queued')
    if (path === 'marked') r.apps.revokeSource('alpha', message.messageId, scope.chatId)
    if (path === 'marked' || path === 'reading') await r.pipeline.recoverStalePendingTurns('alpha')
    else r.recall(path === 'batch' ? 'om_target' : message.messageId, 'beta')
    await r.checkRetired()
    r.recall(message.messageId)
    expect(r.reread).toHaveBeenCalledOnce()
    expect(r.reread).toHaveReturnedWith(0)
  })

  it('updates each canonical topic in a batch and skips missing rows', () => {
    const f = restartScenario()
    const t = Date.now() - 10_000
    const first = admitApps(f, 'alpha', t)
    const second = admitApps(f, 'beta', t + 1, { ...scope, rootId: 'om_other', threadId: 'omt_other' })
    const r = restore(f)
    expect(readTopicWork(r.store.db)).toHaveLength(2)
    const ids = [first.activeTurn.id, second.activeTurn.id, 'missing']
    r.store.recallPendingApps(ids, [])
    r.store.recallPendingApps(ids, [])
    expect(r.reread).toHaveBeenCalledTimes(2)
    expect(r.changes).toEqual(['failed', 'failed'])
    expect(reconcileTopicHistory(r.store.db)).toBe(0)
  })

  it('isolates groups and keeps independent work queued until its own delivery', async () => {
    const f = restartScenario()
    const t = Date.now() - 10_000
    const { message } = admitApps(f, 'alpha', t)
    const other = f.admit('beta', t + 1)
    const r = restore(f)
    r.recall(message.messageId, 'beta', 'oc_else')
    expect(r.store.countPendingTurns()).toBe(2)
    r.recall(message.messageId)
    expect(r.store.listPendingTurns()).toMatchObject([{ id: other.activeTurn.id }])
    expect(f.topic()?.statusReason).toBe('queued')
    expect(r.changes).toEqual([])
    await r.pipeline.recoverStalePendingTurns('beta')
    f.verify(other, 'done', 1)
  })

  describe.each(['source', 'preview'] as const)('%s withdrawal', kind => {
    function prepareWithdrawal(f: ReturnType<typeof restartScenario>, turn: ReturnType<typeof admitApps>) {
      const key = kind === 'preview' ? attachPreview(f, turn) : undefined
      const r = restore(f)
      const withdraw = () => key
        ? new PreviewRetirements(r.store.db).settle(turn.activeTurn.id, key, 'withdrawn')
        : r.recall(turn.message.messageId)
      return { ...r, withdraw }
    }

    it('notifies only the replacement subscriber once a skipped DELETE actually succeeds', () => {
      const f = restartScenario()
      const r = prepareWithdrawal(f, admitApps(f, 'alpha', Date.now() - 10_000))
      const { store } = r
      store.db.exec('CREATE TEMP TRIGGER skip_delete BEFORE DELETE ON pending_turns BEGIN SELECT RAISE(IGNORE); END')
      r.withdraw()
      expect(store.countPendingTurns()).toBe(1)
      expect(r.reread).not.toHaveBeenCalled()
      expect(f.topic()?.statusReason).toBe('queued')
      const replacement = new TopicService({ ctx: f.live.host.ctx, store, getTransport: () => f.transport })
      onTestFinished(() => replacement.dispose())
      const notify = vi.fn()
      replacement.onTopicChanged(notify)
      f.live.topics.dispose()
      store.db.exec('DROP TRIGGER skip_delete')
      expect(store.listPendingTurns()).toEqual([])
      expect(r.changes).toEqual([])
      expect(notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        topic: expect.objectContaining({ statusReason: 'interrupted' }),
      }))
      expect(r.reread).toHaveBeenCalledOnce()
      expect(r.reread).toHaveReturnedWith(0)
    })

    it.each(['none', 'answered', 'closed', 'read', 'timer'] as const)('projects surviving evidence after commit (%s)', async path => {
      const f = restartScenario()
      const t = Date.now() - 10_000
      if (path === 'answered') await f.admit('beta', t - 1).reply()
      const turn = admitApps(f, 'alpha', t)
      if (path === 'closed') await f.markDone()
      const r = prepareWithdrawal(f, turn)
      const { store, withdraw } = r
      if (path !== 'timer' && path !== 'read') {
        withdraw()
        return r.checkRetired(path)
      }
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        store.db.exec('PRAGMA query_only=ON')
        try {
          withdraw()
          expect(store.hasPendingTurn(turn.activeTurn.id)).toBe(false)
          expect(store.countPendingTurns()).toBe(1)
          expect(r.changes).toEqual([])
        } finally {
          store.db.exec('PRAGMA query_only=OFF')
        }
        if (path === 'read') store.listPendingTurns()
        else await vi.advanceTimersByTimeAsync(500)
        expect(store.countPendingTurns()).toBe(0)
      } finally {
        vi.useRealTimers()
      }
      await r.checkRetired()
      expect(r.reread).toHaveBeenCalledOnce()
      expect(r.reread).toHaveReturnedWith(0)
    })
  })

  function attachPreview(f: ReturnType<typeof restartScenario>, { activeTurn, message }: ReturnType<typeof admitApps>, stale = false) {
    const card = {
      ...scope, larkAppId: message.larkAppId, parentId: message.replyAnchorMessageId, messageId: 'early', previewHash: 'current',
    }
    activeTurn.appsDelivery = { ...activeTurn.appsDelivery!, early: card }
    f.live.registry.persistActiveTurn(activeTurn)
    return previewReceiptKey(message, activeTurn.replyMode, stale ? { ...card, previewHash: 'prior' } : card)
  }

  it.each(['removed', 'stale'] as const)('leaves the turn queued for a %s preview receipt', path => {
    const f = restartScenario()
    const turn = admitApps(f, 'alpha', Date.now() - 10_000)
    const key = attachPreview(f, turn, path === 'stale')
    const r = restore(f)
    new PreviewRetirements(r.store.db).settle(turn.activeTurn.id, key, path === 'stale' ? 'withdrawn' : 'removed')
    const early = r.store.listPendingTurns()[0]?.inboundMsg?.appsDelivery?.early
    expect(early).toEqual(path === 'removed' ? 'claimed' : turn.activeTurn.appsDelivery!.early)
    expect(r.reread).not.toHaveBeenCalled()
    expect(f.topic()?.statusReason).toBe('queued')
    expect(r.changes).toEqual([])
  })
})
