import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { normalizeReplyText } from '@workmate/channel-lark'
import type {
  InboundLarkMessage,
  LarkBotConfig,
  LarkBotTransport,
} from '@workmate/channel-lark'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { publicReply, readProgram } from '@workmate/live'
import { BridgeDatabase } from '../src/storage/database.js'
import { LiveService } from '../src/live/service.js'
import { LiveStream } from '../src/live/stream.js'
import { deliverRecoveredCompletedTurn } from '../src/inbound/recovery-live-reattach.js'
import { inspectPersistedTurnCompletion } from '../src/turn-recovery.js'
import { TurnFinalReplyTracker } from '../src/turn-stream-collector.js'
import { InboundPayloadHydrator } from '../src/inbound/payload-hydrator.js'
import {
  TurnReplyDelivery,
  UNEXPECTED_SILENT_SENTINEL_FALLBACK,
} from '../src/inbound/reply-delivery.js'
import {
  TurnStateRegistry,
  type InboundPipelineHost,
  type QueuedWorkerTurnItem,
} from '../src/inbound/turn-state-registry.js'
import { InboundMediaCache } from '../src/media-intake.js'
import type { AcquiredAgent, AgentDecision } from '../src/session-coordinator.js'
import { TurnAbortedError } from '../src/turn-runner.js'
import type { LarkSessionBinding } from '../src/types.js'

function makeBot(overrides: Partial<LarkBotConfig> = {}): LarkBotConfig {
  return {
    id: 'bot_1',
    name: 'Demo Bot',
    enabled: true,
    larkAppId: 'cli_test',
    larkAppSecret: 'sec_test',
    workingDir: '/Users/demo/project',
    groupAccessMode: 'all_joined',
    ...overrides,
  } as LarkBotConfig
}

function makeMsg(overrides: Partial<InboundLarkMessage> = {}): InboundLarkMessage {
  return {
    messageId: 'om_msg_1',
    chatId: 'oc_team',
    chatType: 'group',
    senderType: 'user',
    senderOpenId: 'ou_user_1',
    msgType: 'text',
    text: '请检查接口状态',
    mentions: [],
    imageKeys: [],
    createTimeMs: 1_700_000_000_000,
    ...overrides,
  } as InboundLarkMessage
}

function makeDecision(overrides: Partial<AgentDecision> = {}): AgentDecision {
  return {
    action: 'agent',
    trigger: 'mention',
    routeKey: 'cli_test:oc_team:om_msg_1',
    workingDir: '/Users/demo/project',
    workspaceName: 'Demo',
    agentPreset: 'codex',
    sessionMode: 'thread',
    replyMode: 'new-topic',
    useCard: false,
    cotEnabled: false,
    cotToolResultEnabled: true,
    sendIntermediateMessages: false,
    allowSilentEmptyReply: false,
    autoCloseAfterCompletion: false,
    turnReminders: [],
    userText: '请检查接口状态',
    promptText: '请检查接口状态',
    ...overrides,
  }
}

function makeAcquired(overrides: Partial<AcquiredAgent> = {}): AcquiredAgent {
  return {
    sessionId: 'sess_1',
    isNew: true,
    disposeAfter: false,
    agent: { session: { id: 'sess_1' } },
    ...overrides,
  } as unknown as AcquiredAgent
}

function createHarness(options: {
  readonly bot?: LarkBotConfig
  readonly binding?: LarkSessionBinding
  readonly sendReply?: ReturnType<typeof vi.fn>
  readonly removeReaction?: ReturnType<typeof vi.fn>
  readonly dispatchStagedHandoff?: ReturnType<typeof vi.fn>
} = {}) {
  let activeBot: LarkBotConfig | undefined = options.bot ?? makeBot()
  let activeBinding: LarkSessionBinding | undefined = options.binding
  const recordEvent = vi.fn()
  const recordMetric = vi.fn()
  const markBindingReplied = vi.fn()
  const touchBinding = vi.fn()
  const touchManagedSession = vi.fn()
  const recordWorkerReply = vi.fn()
  const dispatchStagedHandoff = options.dispatchStagedHandoff ?? vi.fn(async () => undefined)
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }

  const host: InboundPipelineHost = {
    ctx: { logger } as unknown as InboundPipelineHost['ctx'],
    store: {
      getBot: vi.fn(() => activeBot),
      getGroup: vi.fn(() => undefined),
      getBinding: vi.fn(() => activeBinding),
      getBindingBySessionId: vi.fn(() => activeBinding),
      promoteBindingRoute: vi.fn(() => undefined),
      bindRouteAlias: vi.fn(),
      markBindingReplied,
      touchBinding,
      touchManagedSession,
      upsertPendingTurn: vi.fn(),
      deletePendingTurn: vi.fn(),
      listPendingTurns: vi.fn(() => []),
      recordEvent,
      recordMetric,
    } as unknown as InboundPipelineHost['store'],
    runtimes: {
      list: vi.fn(async () => []),
    } as unknown as InboundPipelineHost['runtimes'],
    connections: {
      getTransport: vi.fn(() => undefined),
      isActiveTransport: vi.fn(() => true),
      listBotStatuses: vi.fn(() => []),
    } as unknown as InboundPipelineHost['connections'],
    sessions: {} as unknown as InboundPipelineHost['sessions'],
    triage: {
      context: { recordWorkerReply },
    } as unknown as InboundPipelineHost['triage'],
    peerCollab: {
      dispatchStagedHandoff,
    } as unknown as InboundPipelineHost['peerCollab'],
    titleGuard: { ensureCleanSessionTitle: vi.fn() } as unknown as InboundPipelineHost['titleGuard'],
    shutdownSignal: new AbortController().signal,
    isDisposed: () => false,
    sessionWebUrl: (sid) => `http://127.0.0.1/sessions/${sid}`,
  }

  const registry = new TurnStateRegistry(host)
  const hydrator = new InboundPayloadHydrator(host)
  const delivery = new TurnReplyDelivery(host, registry, hydrator)
  const transport = {
    sendReply:
      options.sendReply ??
      vi.fn(async () => ({
        messageId: 'om_reply_1',
        rootId: 'om_msg_1',
        threadId: 'omt_thread_1',
      })),
    removeReaction: options.removeReaction ?? vi.fn(async () => undefined),
    getCachedUserName: vi.fn(() => '林晓'),
  } as unknown as LarkBotTransport

  function makeItem(
    overrides: {
      readonly messageId?: string
      readonly traceId?: string
      readonly trigger?: AgentDecision['trigger']
      readonly allowSilentEmptyReply?: boolean
      readonly reactionId?: string
      readonly startedAtMs?: number
      readonly recoveryAttempts?: number
      readonly originHuman?: QueuedWorkerTurnItem['originHuman']
    } = {},
  ): QueuedWorkerTurnItem {
    const messageId = overrides.messageId ?? 'om_msg_1'
    const traceId = overrides.traceId ?? `tr_${messageId}`
    const trigger = overrides.trigger ?? 'mention'
    const allowSilentEmptyReply = overrides.allowSilentEmptyReply ?? false
    const cancelController = new AbortController()
    const msg = makeMsg({ messageId })
    const decision = makeDecision({
      trigger,
      allowSilentEmptyReply,
      routeKey: `cli_test:oc_team:${messageId}`,
    })
    const activeTurn = registry.registerActiveTurn({
      traceId,
      botId: 'bot_1',
      chatId: 'oc_team',
      messageId,
      routeKey: decision.routeKey,
      replyMode: decision.replyMode,
      trigger,
      allowSilentEmptyReply,
      ...(overrides.reactionId ? { reactionId: overrides.reactionId } : {}),
      startedAtMs: overrides.startedAtMs ?? Date.now() - 50,
      transport,
      inboundMsg: msg,
      senderName: '林晓',
      cancelController,
      intermediateSentCount: 0,
      recoveryAttempts: overrides.recoveryAttempts ?? 0,
      gracefulRecoveryAttempts: 0,
      ...(overrides.originHuman ? { originHuman: overrides.originHuman } : {}),
    })
    return {
      msg,
      decision,
      activeTurn,
      cancelController,
      mediaCache: new InboundMediaCache(),
      traceId,
      senderName: '林晓',
      ...(overrides.originHuman ? { originHuman: overrides.originHuman } : {}),
    }
  }

  return {
    host,
    registry,
    hydrator,
    delivery,
    transport,
    makeItem,
    mocks: {
      recordEvent,
      recordMetric,
      markBindingReplied,
      recordWorkerReply,
      dispatchStagedHandoff,
      logger,
    },
    setBot: (next: LarkBotConfig | undefined) => {
      activeBot = next
    },
    setBinding: (next: LarkSessionBinding | undefined) => {
      activeBinding = next
    },
  }
}

// A valid preview close to the card limit. The public explanation alone fits
// one post, but adding it to the unabridged card exceeds the byte budget.
async function startedPreview(inseparable = false) {
  const bot = makeBot({ experimental: { live: true } })
  const h = createHarness({ bot })
  const item = h.makeItem()
  const { msg, activeTurn, cancelController, decision } = item
  Object.assign(msg, { botId: bot.id, larkAppId: bot.larkAppId })
  Object.assign(decision, { userText: '/live 估算用时', useCard: true })
  const acquired = makeAcquired()
  const db = new BridgeDatabase(':memory:')
  onTestFinished(() => db.close())
  const send = vi.mocked(h.transport.sendReply)
  send.mockResolvedValueOnce({ messageId: 'preview' }).mockResolvedValue({ messageId: 'followup' })
  const patch = vi.fn<LarkBotTransport['patchMessageCard']>().mockResolvedValue(undefined)
  Object.assign(h.transport, { patchMessageCard: patch })
  const store = { ...h.host.store, db, getEffectiveGroup: () => ({ enabled: true }),
    getBindingBySessionId: () => ({ sessionId: acquired.sessionId, botId: bot.id, chatId: msg.chatId }),
    getManagedSession: () => undefined }
  const host = { store: store as never, signal: h.host.shutdownSignal, origin: () => 'https://example.org',
    transport: () => h.transport }
  const service = new LiveService(host)
  Object.assign(h.host, { liveAnswers: service })
  const stream = new LiveStream({
    service, session: acquired.sessionId, signal: cancelController.signal, bot, msg,
    transport: h.transport, replyMode: decision.replyMode, suppressed: () => activeTurn.cancelledByRecall, warn: vi.fn(),
  })
  activeTurn.liveStream = stream
  const source = `// live:publish
function view(s) {
  s.rate ??= 3
  return <section><h3>需要 {12 / s.rate} 小时</h3>
    <row><button id="faster" onClick={()=>s.rate++}>速度加一</button>
      {${inseparable} ? <p>{'排'.repeat(5600)}</p> : null}</row>
    {${inseparable} ? null : Array.from({length:60}, () => <p>{'排'.repeat(79)}</p>)}
    {Array.from({length:${inseparable ? 8 : 10}}, (_,i) => <input id={'box'+i} type="number" label={'箱'+i}
      min={1} max={6} step={1} value={s['box'+i]??3} onChange={v=>s['box'+i]=v}/>)}
  </section>
}`
  const prefix = ['```workmate-live-jsx', source, '```', ''].join('\n')
  const raw = prefix + '每箱重量按估计计算。'.repeat(210)
  const summary = publicReply(raw)
  const seq = 25
  expect(summary).toHaveLength(2000)
  stream.observe({ type: 'start', attemptId: 'attempt' } as never, 9)
  stream.observe({ type: 'chunk', attemptId: 'attempt', chunk: { type: 'text-delta', text: prefix } } as never, 9)
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1), { timeout: 3000 })
  const preview = JSON.stringify(send.mock.calls[0]![0].card)
  expect(Buffer.byteLength(preview)).toBeGreaterThan(24000)
  expect(preview).toContain('展开交互')
  expect(preview).not.toMatch(/正在补充|function view|live:publish/)
  const id = /"id":"([\w-]{32})"/.exec(preview)![1]!
  const click = (revision: number) => service.onCard({
    botId: bot.id, larkAppId: bot.larkAppId, chatId: msg.chatId, messageId: 'preview',
    operatorOpenId: msg.senderOpenId, actionValue: { kind: 'live_answer', id, action: 'faster', revision },
  })
  expect((await click(0))?.toastType).toBe('success')
  expect(JSON.stringify(patch.mock.calls[0]![1])).toContain('需要 3 小时')
  stream.observe({ type: 'end', attemptId: 'attempt',
    outcome: { kind: 'committed', eventType: 'assistant/message', seq } } as never, 9)
  activeTurn.live = { program: readProgram(raw)!, seq }
  const settle = () => h.delivery.settleBatchReply({
    bot, transport: h.transport, groupConfig: undefined, acquired, batchItems: [item], effectiveDecision: decision,
    replyText: raw, startedMs: Date.now(),
  })
  const audit = (kind: string) => {
    expect(h.mocks.recordEvent).toHaveBeenCalledTimes(1)
    expect(h.mocks.recordEvent).toHaveBeenCalledWith(expect.objectContaining({ kind, traceId: item.traceId }))
    expect(h.mocks.recordMetric.mock.calls.map(([m]) => m.kind))
      .toEqual(kind === 'lifecycle' ? [] : [kind === 'reply' ? 'replied' : 'error'])
    expect(JSON.stringify([send.mock.calls, patch.mock.calls, h.mocks.recordEvent.mock.calls]))
      .not.toMatch(/function view|workmate-live-jsx|live:publish|launchToken/)
  }
  const read = async () => (await service.sidebar({ id, op: 'read' })).snapshot
  const checkSaved = async (locked: boolean) => {
    const snapshot = await read()
    expect(snapshot).toMatchObject({ revision: 1, summary, locked })
    expect(JSON.stringify(snapshot!.tree)).toContain('"3"')
    const reopened = new LiveService(host)
    expect((await reopened.owner(acquired.sessionId, seq, { op: 'read' })).snapshot).toEqual(snapshot)
  }
  return { settle, send, patch, click, read, checkSaved, audit, summary, item, service, bot, mocks: h.mocks }
}

describe('settlement of a published Live reply', () => {
  it('fits the complete explanation and current controls onto the same card once', async () => {
    const h = await startedPreview()
    await h.settle()
    await h.settle()
    expect(h.send).toHaveBeenCalledTimes(1)
    expect(h.patch).toHaveBeenCalledTimes(2)
    const [message, card] = h.patch.mock.calls[1]!
    expect(message).toBe('preview')
    const visible = JSON.stringify(card)
    expect(Buffer.byteLength(visible)).toBeLessThanOrEqual(28000)
    expect(visible.split(h.summary)).toHaveLength(2)
    expect(visible).toContain('需要 3 小时')
    expect(visible).toContain('已折叠')
    expect(visible.match(/"revision":1/g)).toHaveLength(22)
    await h.checkSaved(false)
    h.audit('reply')
    expect((await h.click(1))?.toastType).toBe('success')
    expect(JSON.stringify(h.patch.mock.calls[2]![1])).toContain(h.summary)
  })

  it('sends one public post on definite rejection and never duplicates it on later edits', async () => {
    const h = await startedPreview()
    h.patch.mockRejectedValueOnce({ code: 230025 })
    await h.settle()
    expect(h.send).toHaveBeenCalledTimes(2)
    expect(h.send.mock.calls[1]![0]).toMatchObject({ text: h.summary, replyToMessageId: 'preview' })
    expect(h.send.mock.calls[1]![0].card).toBeUndefined()
    await h.checkSaved(false)
    h.audit('reply')
    expect((await h.click(1))?.toastType).toBe('success')
    expect(JSON.stringify(h.patch.mock.calls[2]![1])).not.toContain(h.summary)
  })

  it('falls back once without a remote edit if the mandatory rows alone overflow', async () => {
    const h = await startedPreview(true)
    await h.settle()
    expect(h.patch).toHaveBeenCalledTimes(1)
    expect(h.send).toHaveBeenCalledTimes(2)
    expect(h.send.mock.calls[1]![0].text).toBe(h.summary)
    await h.checkSaved(false)
    h.audit('reply')
  })

  it.each(['missing receipt', 'network failure'])('audits an unconfirmed fallback without retrying (%s)', async mode => {
    const h = await startedPreview()
    h.patch.mockRejectedValueOnce({ response: { status: 400, data: { code: 230099 } } })
    if (mode === 'missing receipt') h.send.mockResolvedValueOnce({})
    else h.send.mockRejectedValueOnce(Error('socket closed'))
    await h.settle()
    expect(h.send).toHaveBeenCalledTimes(2)
    await h.checkSaved(false)
    h.audit('error')
    expect(h.mocks.markBindingReplied).not.toHaveBeenCalled()
  })

  it.each(['timeout', 'ambiguous'])('preserves a durable lock and sends only a pointer on %s', async mode => {
    const h = await startedPreview()
    const late = Promise.withResolvers<void>()
    if (mode === 'timeout') h.patch.mockReturnValueOnce(late.promise)
    else h.patch.mockRejectedValueOnce(Error('card update failed'))
    const settlement = await h.settle()
    expect(settlement.archive).toBe(false)
    late.resolve()
    expect(h.send).toHaveBeenCalledTimes(2)
    const notice = h.send.mock.calls[1]![0]
    expect(notice.replyToMessageId).toBe('preview')
    expect(notice.text).toContain('展开交互')
    expect(notice.text).not.toContain('每箱重量')
    expect(notice.card).toBeUndefined()
    await h.checkSaved(true)
    expect((await h.click(1))?.toastType).toBe('warning')
    expect(h.patch).toHaveBeenCalledTimes(2)
    h.audit('error')
    expect(h.mocks.recordEvent.mock.calls[0]![0].summary).toContain('回执未确认')
    expect(h.mocks.markBindingReplied).not.toHaveBeenCalled()
  })

  it('keeps earlier unknown actions locked while delivering the previously unsent explanation', async () => {
    const h = await startedPreview()
    h.patch.mockRejectedValueOnce(Error('timeout'))
    expect((await h.click(1))?.toastType).toBe('warning')
    await h.settle()
    expect(h.patch).toHaveBeenCalledTimes(2)
    expect(h.send).toHaveBeenCalledTimes(2)
    expect(h.send.mock.calls[1]![0].text).toBe(h.summary)
    await h.checkSaved(true)
    h.audit('reply')
  })

  describe.each(['text', 'pointer'])('Live %s follow-up', mode => {
    async function pendingFollowUp() {
      const h = await startedPreview()
      h.patch.mockRejectedValueOnce(mode === 'text' ? { code: 230025 } : Error('connection lost'))
      const started = Promise.withResolvers<AbortSignal>()
      const receipt = Promise.withResolvers<{ messageId: string }>()
      h.send.mockImplementationOnce(options => {
        expect(options.text).toEqual(mode === 'text' ? h.summary : expect.stringContaining('展开交互'))
        started.resolve(options.signal!)
        return receipt.promise
      })
      return { ...h, receipt, started }
    }

    it.each(['stop', 'question recall', 'card recall', 'suppressed'])('ignores success after %s', async reason => {
      const h = await pendingFollowUp()
      const settling = h.settle()
      const signal = await h.started.promise
      if (reason === 'stop') h.item.cancelController.abort(new TurnAbortedError('user', '停止'))
      if (reason === 'question recall') h.service.revoke(h.bot.id, h.item.msg.messageId)
      if (reason === 'card recall') h.service.revoke(h.bot.id, 'preview')
      if (reason === 'suppressed') h.item.activeTurn.cancelledByRecall = true
      else {
        expect(signal.aborted).toBe(true)
        await settling
      }
      h.receipt.resolve({ messageId: 'late' })
      await settling
      expect(await h.read()).toBeUndefined()
      expect((await h.click(1))?.toastType).toBe('warning')
      expect(h.send).toHaveBeenCalledTimes(2)
      expect(h.patch).toHaveBeenCalledTimes(2)
      expect(h.mocks.markBindingReplied).not.toHaveBeenCalled()
      expect(h.mocks.dispatchStagedHandoff).not.toHaveBeenCalled()
      h.audit('lifecycle')
    })

    it('bounds a stalled send even when a transport ignores abort, without changing the action lock', async () => {
      const h = await pendingFollowUp()
      vi.useFakeTimers()
      try {
        const settling = h.settle()
        const signal = await h.started.promise
        await vi.advanceTimersByTimeAsync(5000)
        await settling
        expect(signal.aborted).toBe(true)
        h.receipt.resolve({ messageId: 'late' })
        await h.checkSaved(mode === 'pointer')
        expect(h.send).toHaveBeenCalledTimes(2)
        expect(h.mocks.markBindingReplied).not.toHaveBeenCalled()
        expect(h.mocks.dispatchStagedHandoff).not.toHaveBeenCalled()
        expect(vi.getTimerCount()).toBe(0)
        h.audit('error')
      } finally {
        vi.useRealTimers()
      }
    })
  })

  it.each(['stop', 'recall', 'revoked', 'remote recall', 'in-flight recall'])('does not resurrect a preview on %s', async mode => {
    const h = await startedPreview()
    if (mode === 'stop') h.item.cancelController.abort(new TurnAbortedError('user', '停止'))
    if (mode === 'recall') h.item.activeTurn.cancelledByRecall = true
    if (mode === 'revoked') h.service.revoke(h.bot.id, 'preview')
    if (mode === 'remote recall') h.patch.mockRejectedValueOnce({ code: 230006 })
    if (mode === 'in-flight recall') h.patch.mockImplementationOnce(async () => {
      h.service.revoke(h.bot.id, h.item.msg.messageId)
      throw Error('connection lost')
    })
    await h.settle()
    expect(h.send).toHaveBeenCalledTimes(1)
    expect(await h.read()).toBeUndefined()
    h.audit('lifecycle')
  })
})

describe('TurnReplyDelivery batch settlement and failure handling contracts', () => {
  it.each(['live', 'recall', 'cancel', 'other-topic', 'other-chat', 'recall-tail', 'stop-tail'])('checks the live topic source after sending to a stale tail (%s)', async mode => {
    const h = createHarness()
    const recordReplyDelivery = vi.fn(async (_input: unknown) => undefined)
    Object.assign(h.host, { topics: { recordReplyDelivery, resolveFooterTopicTitle: () => undefined } })
    const first = h.makeItem({ messageId: 'om_first' })
    const last = h.makeItem({ messageId: 'om_last' })
    const topic = { chatId: 'oc_team', topicAnchor: 'om_root' }
    last.activeTurn.topicExecution = { topic, isLive: () => false, outcome: 'stopped', finish: async () => {} }
    first.activeTurn.topicExecution = {
      ...last.activeTurn.topicExecution, isLive: () => true,
      topic: {
        chatId: mode === 'other-chat' ? 'oc_other' : topic.chatId,
        topicAnchor: mode === 'other-topic' ? 'om_other' : topic.topicAnchor,
      },
    }
    const receipt = Promise.withResolvers<{ messageId: string }>()
    vi.mocked(h.transport.sendReply).mockReturnValueOnce(receipt.promise)
    const sending = h.delivery.settleBatchReply({
      bot: makeBot(), transport: h.transport, groupConfig: undefined, acquired: makeAcquired(),
      batchItems: [first, last], effectiveDecision: makeDecision(), replyText: '合批结果', startedMs: Date.now(),
    })
    await vi.waitFor(() => expect(h.transport.sendReply).toHaveBeenCalledWith(
      expect.objectContaining({ replyToMessageId: last.msg.messageId }),
    ))
    if (mode === 'recall-tail') last.cancelController.abort()
    if (mode === 'stop-tail') last.cancelController.abort(new TurnAbortedError('user', '停止'))
    if (mode === 'recall') first.cancelController.abort()
    if (mode === 'cancel') first.cancelController.abort(new TurnAbortedError('user', '停止'))
    receipt.resolve({ messageId: 'om_sent' })
    await sending
    const eligible = mode === 'live' || mode === 'recall-tail'
    expect(recordReplyDelivery).toHaveBeenCalledTimes(eligible ? 1 : 0)
    expect(first.activeTurn.topicExecution.outcome).toBe(eligible ? 'delivered' : 'stopped')
    if (eligible) expect(recordReplyDelivery.mock.calls[0]?.[0]).toMatchObject({ msg: first.msg })
  })

  it('delivers reply to surviving batch item when another batch item is recalled, and cancels when all are recalled', async () => {
    const binding: LarkSessionBinding = {
      routeKey: 'cli_test:oc_team:om_1',
      botId: 'bot_1',
      chatId: 'oc_team',
      chatType: 'group',
      sessionId: 'sess_1',
      workingDir: '/Users/demo/project',
      agentPreset: 'codex',
      trigger: 'mention',
      hasReplied: false,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    }
    const partialHarness = createHarness({ binding })
    const item1 = partialHarness.makeItem({ messageId: 'om_1', traceId: 'tr_1' })
    const item2 = partialHarness.makeItem({ messageId: 'om_2', traceId: 'tr_2' })
    item1.activeTurn.cancelledByRecall = true

    const partialRes = await partialHarness.delivery.settleBatchReply({
      bot: makeBot(),
      transport: partialHarness.transport,
      groupConfig: undefined,
      resolvedChatName: '研发群',
      acquired: makeAcquired({ isNew: true }),
      batchItems: [item1, item2],
      effectiveDecision: makeDecision({ routeKey: 'cli_test:oc_team:om_1' }),
      replyText: '已完成检查',
      startedMs: Date.now() - 100,
    })

    expect(partialRes).toEqual({ dispose: false, archive: false })
    expect(item1.activeTurn.reactionRemoved).toBe(true)
    expect(partialHarness.transport.sendReply).toHaveBeenCalledWith(
      expect.objectContaining({ replyToMessageId: 'om_2' }),
    )
    expect(partialHarness.mocks.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'lifecycle',
        summary: '批次中 1 条消息已撤回，继续向其余 1 条正常消息投递回复',
      }),
    )
    expect(partialHarness.mocks.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'reply',
        summary: '已回复 5 字（合并 2 条消息）',
      }),
    )

    // All items recalled -> cancels delivery and disposes/archives unreplied new binding
    const allRecalledHarness = createHarness({ binding })
    const r1 = allRecalledHarness.makeItem({ messageId: 'om_r1', traceId: 'tr_r1' })
    const r2 = allRecalledHarness.makeItem({ messageId: 'om_r2', traceId: 'tr_r2' })
    r1.activeTurn.cancelledByRecall = true
    r2.activeTurn.cancelledByRecall = true
    r2.activeTurn.pendingHandoff = {
      targetPeer: { botId: 'bot_2', name: 'Peer B', openId: 'ou_bot_2' },
      summary: 'should be cleared',
    } as never

    const allRecalledRes = await allRecalledHarness.delivery.settleBatchReply({
      bot: makeBot(),
      transport: allRecalledHarness.transport,
      groupConfig: undefined,
      acquired: makeAcquired({ isNew: true }),
      batchItems: [r1, r2],
      effectiveDecision: makeDecision({ routeKey: 'cli_test:oc_team:om_1' }),
      replyText: '不应发出',
      startedMs: Date.now() - 30,
    })

    expect(allRecalledRes).toEqual({ dispose: true, archive: true })
    expect(r2.activeTurn.pendingHandoff).toBeUndefined()
    expect(allRecalledHarness.transport.sendReply).not.toHaveBeenCalled()
    expect(allRecalledHarness.mocks.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'lifecycle',
        summary: '批次中全部消息已撤回，已取消当前轮次并跳过回复',
      }),
    )
  })

  it('aborts delivery cleanly on 230006 recall error and clears pendingHandoff without dispatching handoff', async () => {
    const binding: LarkSessionBinding = {
      routeKey: 'cli_test:oc_team:om_230006',
      botId: 'bot_1',
      chatId: 'oc_team',
      chatType: 'group',
      sessionId: 'sess_1',
      workingDir: '/Users/demo/project',
      agentPreset: 'codex',
      trigger: 'mention',
      hasReplied: false,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    }
    const recalledErr = Object.assign(new Error('message withdrawn'), { code: 230006 })
    const harness = createHarness({
      binding,
      sendReply: vi.fn(async () => {
        throw recalledErr
      }),
    })
    const item = harness.makeItem({ messageId: 'om_230006', traceId: 'tr_230006' })
    item.activeTurn.pendingHandoff = {
      targetPeer: { botId: 'bot_2', name: 'Peer B', openId: 'ou_bot_2' },
      summary: 'handoff',
    } as never

    const res = await harness.delivery.settleBatchReply({
      bot: makeBot(),
      transport: harness.transport,
      groupConfig: undefined,
      resolvedChatName: '测试群',
      acquired: makeAcquired({ isNew: true }),
      batchItems: [item],
      effectiveDecision: makeDecision({ routeKey: 'cli_test:oc_team:om_230006' }),
      replyText: '回复正文',
      startedMs: Date.now() - 40,
    })

    expect(res).toEqual({ dispose: true, archive: true })
    expect(item.activeTurn.reactionRemoved).toBe(true)
    expect(item.activeTurn.pendingHandoff).toBeUndefined()
    expect(harness.mocks.dispatchStagedHandoff).not.toHaveBeenCalled()
    expect(harness.mocks.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'lifecycle',
        summary: '目标消息已撤回（230006），已取消回复投递',
      }),
    )
  })

  it('intercepts unexpected silent sentinel on mention turns and dispatches turn-end staged handoff with resolved originHuman', async () => {
    const dispatchStagedHandoff = vi.fn(async () => undefined)
    const harness = createHarness({ dispatchStagedHandoff })
    const item1 = harness.makeItem({
      messageId: 'om_h1',
      traceId: 'tr_h1',
      originHuman: { openId: 'ou_human_1', name: '林晓' },
    })
    const item2 = harness.makeItem({
      messageId: 'om_h2',
      traceId: 'tr_h2',
      originHuman: { openId: 'ou_human_1', name: '林晓' },
    })
    item1.activeTurn.pendingHandoff = {
      targetPeer: { botId: 'bot_2', name: 'Peer B', openId: 'ou_bot_2' },
      summary: '请继续核查',
    } as never
    item1.activeTurn.peerCollabHopIndex = 2

    const res = await harness.delivery.settleBatchReply({
      bot: makeBot(),
      transport: harness.transport,
      groupConfig: undefined,
      acquired: makeAcquired({ isNew: false }),
      batchItems: [item1, item2],
      effectiveDecision: makeDecision({ trigger: 'mention', allowSilentEmptyReply: false }),
      replyText: '<no_reply/>',
      startedMs: Date.now() - 80,
    })

    expect(res).toEqual({ dispose: false, archive: false })
    expect(item1.activeTurn.pendingHandoff).toBeUndefined()
    expect(harness.mocks.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('intercepted silent sentinel on non-silent turn'),
    )
    expect(harness.mocks.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'reply',
        summary: `已拦截非静默轮次的 <no_reply/> 并回退兜底回复（${UNEXPECTED_SILENT_SENTINEL_FALLBACK.length} 字）（合并 2 条消息）`,
      }),
    )
    expect(dispatchStagedHandoff).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'sess_1',
        hopIndex: 2,
        originHuman: { openId: 'ou_human_1', name: '林晓' },
        pending: expect.objectContaining({ summary: '请继续核查' }),
      }),
    )

    // Control-silenced never-replied listener disposes & archives cleanly without sending reply
    const silentHarness = createHarness()
    const silentItem = silentHarness.makeItem({
      messageId: 'om_silent_1',
      trigger: 'listener',
      allowSilentEmptyReply: true,
    })
    silentItem.activeTurn.silencedByControl = true
    silentItem.activeTurn.silenceReason = '纯播报消息无需介入'

    const silentRes = await silentHarness.delivery.settleBatchReply({
      bot: makeBot(),
      transport: silentHarness.transport,
      groupConfig: undefined,
      acquired: makeAcquired({ isNew: true }),
      batchItems: [silentItem],
      effectiveDecision: makeDecision({ trigger: 'listener', allowSilentEmptyReply: true }),
      replyText: 'ignored text',
      startedMs: Date.now() - 25,
    })

    expect(silentRes).toEqual({ dispose: true, archive: true })
    expect(silentHarness.transport.sendReply).not.toHaveBeenCalled()
    expect(silentHarness.mocks.recordMetric).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'silent_skip', silenceSource: 'control' }),
    )
    expect(silentHarness.mocks.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'silent_skip',
        summary: '工具显式静默：纯播报消息无需介入',
      }),
    )
  })

  it('handles all five failure branches in handleBatchFailure with consistent CoT, audit, notification, and disposal semantics', async () => {
    // 1. Restart abort (disposed) with recoverable item -> suspends turn and keeps session alive
    const restartHarness = createHarness()
    const recoverable = restartHarness.makeItem({
      messageId: 'om_restart',
      startedAtMs: Date.now() - 1_000,
      recoveryAttempts: 0,
    })
    const cotFinish = vi.fn(async () => undefined)
    recoverable.activeTurn.cotController = {
      isSettled: true,
      isRemotelyClosed: true,
      finish: cotFinish,
    } as never

    const restartRes = await restartHarness.delivery.handleBatchFailure({
      bot: makeBot(),
      transport: restartHarness.transport,
      msg: recoverable.msg,
      decision: recoverable.decision,
      activeTurn: recoverable.activeTurn,
      batchItems: [recoverable],
      acquiredRef: makeAcquired({ isNew: true }),
      trackedSessionId: 'sess_1',
      err: new TurnAbortedError('disposed', '服务正在重启'),
    })

    expect(restartRes).toEqual({ dispose: false, archive: false })
    expect(recoverable.activeTurn.status).toBe('interrupted')
    expect(cotFinish).toHaveBeenCalledWith('done', {
      notice: '服务重启中，将自动恢复执行',
      timeoutMs: 1_500,
    })

    // 2. Disabled abort -> closes CoT, records lifecycle summary, disposes/archives new unreplied session
    const disabledHarness = createHarness({ bot: makeBot({ enabled: false }) })
    const disabledItem = disabledHarness.makeItem({ messageId: 'om_disabled' })
    const disabledRes = await disabledHarness.delivery.handleBatchFailure({
      bot: makeBot(),
      transport: disabledHarness.transport,
      msg: disabledItem.msg,
      decision: disabledItem.decision,
      activeTurn: disabledItem.activeTurn,
      batchItems: [disabledItem],
      acquiredRef: makeAcquired({ isNew: true }),
      trackedSessionId: 'sess_disabled',
      err: new TurnAbortedError('disabled', 'disabled'),
    })

    expect(disabledRes).toEqual({ dispose: true, archive: true })
    expect(disabledHarness.mocks.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'lifecycle',
        sessionId: 'sess_disabled',
        summary: '智能体已停用，已取消当前轮次并停止执行',
      }),
    )

    // 3. Recalled abort -> marks reactionRemoved and records recalled lifecycle audit
    const recalledHarness = createHarness()
    const recalledItem = recalledHarness.makeItem({ messageId: 'om_recalled_fail' })
    recalledItem.activeTurn.cancelledByRecall = true
    const recalledRes = await recalledHarness.delivery.handleBatchFailure({
      bot: makeBot(),
      transport: recalledHarness.transport,
      msg: recalledItem.msg,
      decision: recalledItem.decision,
      activeTurn: recalledItem.activeTurn,
      batchItems: [recalledItem],
      acquiredRef: makeAcquired({ isNew: true }),
      trackedSessionId: 'sess_recalled',
      err: new TurnAbortedError('recalled', 'recalled'),
    })

    expect(recalledRes).toEqual({ dispose: true, archive: true })
    expect(recalledItem.activeTurn.reactionRemoved).toBe(true)
    expect(recalledHarness.mocks.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'lifecycle',
        summary: '原消息已撤回，已取消当前轮次并停止执行',
      }),
    )

    // 4. External user abort (!isUserCancelledByCommand) -> sends manual stop notice reply
    const userAbortHarness = createHarness()
    const userItem = userAbortHarness.makeItem({ messageId: 'om_user_abort' })
    const userAbortRes = await userAbortHarness.delivery.handleBatchFailure({
      bot: makeBot(),
      transport: userAbortHarness.transport,
      msg: userItem.msg,
      decision: userItem.decision,
      activeTurn: userItem.activeTurn,
      batchItems: [userItem],
      acquiredRef: makeAcquired({ isNew: false }),
      trackedSessionId: 'sess_user',
      err: new TurnAbortedError('user', 'external stop'),
    })

    expect(userAbortRes).toEqual({ dispose: false, archive: false })
    expect(userAbortHarness.transport.sendReply).toHaveBeenCalledWith(
      expect.objectContaining({
        text: '本轮执行已被手动停止，可重新回复继续。',
      }),
    )

    // 4b. Command-initiated user cancel (cancelledByUser=true) -> skips redundant manual stop notice
    const cmdUserHarness = createHarness()
    const cmdUserItem = cmdUserHarness.makeItem({ messageId: 'om_cmd_stop' })
    cmdUserItem.activeTurn.cancelledByUser = true
    const cmdUserRes = await cmdUserHarness.delivery.handleBatchFailure({
      bot: makeBot(),
      transport: cmdUserHarness.transport,
      msg: cmdUserItem.msg,
      decision: cmdUserItem.decision,
      activeTurn: cmdUserItem.activeTurn,
      batchItems: [cmdUserItem],
      acquiredRef: makeAcquired({ isNew: false }),
      trackedSessionId: 'sess_cmd_user',
      err: new TurnAbortedError('user', 'command stop'),
    })
    expect(cmdUserRes).toEqual({ dispose: false, archive: false })
    expect(cmdUserHarness.transport.sendReply).not.toHaveBeenCalled()

    // 5a. General TurnAbortedError (timeout) -> cleans up non-target reactions and notifies interrupted turn
    const timeoutHarness = createHarness()
    const t1 = timeoutHarness.makeItem({ messageId: 'om_to_1', reactionId: 'react_1' })
    const t2 = timeoutHarness.makeItem({ messageId: 'om_to_2', reactionId: 'react_2' })
    const timeoutRes = await timeoutHarness.delivery.handleBatchFailure({
      bot: makeBot(),
      transport: timeoutHarness.transport,
      msg: t2.msg,
      decision: t2.decision,
      activeTurn: t2.activeTurn,
      batchItems: [t1, t2],
      acquiredRef: makeAcquired({ isNew: false }),
      trackedSessionId: 'sess_timeout',
      err: new TurnAbortedError('timeout', '本轮执行超时'),
    })
    expect(timeoutRes).toEqual({ dispose: false, archive: false })
    expect(timeoutHarness.transport.removeReaction).toHaveBeenCalledWith('om_to_1', 'react_1')
    expect(timeoutHarness.transport.removeReaction).toHaveBeenCalledWith('om_to_2', 'react_2')
    expect(timeoutHarness.transport.sendReply).toHaveBeenCalledWith(
      expect.objectContaining({ text: '本轮执行超时，可重新回复继续。' }),
    )

    // 5b. Unknown runtime error -> records error metric/event and sends fallback error notice
    const errorHarness = createHarness()
    const errItem = errorHarness.makeItem({ messageId: 'om_err' })
    const errRes = await errorHarness.delivery.handleBatchFailure({
      bot: makeBot(),
      transport: errorHarness.transport,
      msg: errItem.msg,
      decision: errItem.decision,
      resolvedChatName: '研发群',
      activeTurn: errItem.activeTurn,
      batchItems: [errItem],
      acquiredRef: makeAcquired({ isNew: false }),
      trackedSessionId: 'sess_err',
      err: new Error('upstream 503'),
    })

    expect(errRes).toEqual({ dispose: false, archive: false })
    expect(errorHarness.mocks.recordMetric).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'error', sessionId: 'sess_err' }),
    )
    expect(errorHarness.mocks.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'error', summary: 'upstream 503', chatName: '研发群' }),
    )
    expect(errorHarness.transport.sendReply).toHaveBeenCalledWith(
      expect.objectContaining({ text: '执行异常：upstream 503' }),
    )
  })
})

describe('Live Feishu delivery', () => {
  const raw = ['可按时清空。', '```workmate-live', '{"v":1}', '```'].join('\n')
  const bot = makeBot({ dshSessionLinkInCard: true })
  it('publishes only the readable answer and the existing session footer on explicit card rejection', async () => {
    const sendReply = vi.fn().mockRejectedValueOnce(Object.assign(new Error('invalid card'), { code: 230099 }))
      .mockResolvedValueOnce({ messageId: 'om_reply' })
    const { delivery, transport } = createHarness({ sendReply })
    await delivery.deliverReply(bot, transport, makeMsg(), makeDecision({ useCard: true }), 'test-session', raw)
    expect(sendReply).toHaveBeenCalledTimes(2)
    const [card, post] = sendReply.mock.calls.map(([input]) => JSON.stringify(input))
    for (const body of [card, post]) {
      expect(body).toContain('可按时清空')
      expect(body).toContain('/sessions/test-session')
      expect(body).not.toContain('workmate-live')
    }
    expect(sendReply.mock.calls[1]![0].post).toBeDefined()
  })
  const example = (indent: string, name: string) => [
    indent + '```workmate-' + name, indent + '普通占位', indent + '```', '', '后续结论',
  ].join('\n')
  const message = (parts: string[]) => ({ type: 'assistant/message', data: { turn: 1, message: {
    content: parts.map(text => ({ type: 'text', text })),
  } } } as unknown as SessionEvent)
  const privateBlock = ['```workmate-history', 'internal-data', '```'].join('\n')

  it.each([
    { live: false, mode: 'post', indent: '    ', name: 'live', split: false },
    { live: true, mode: 'card', indent: '\t', name: 'history', split: true },
    { live: false, mode: 'fallback', indent: '\t', name: 'live', split: false },
    { live: true, mode: 'fallback', indent: '    ', name: 'history', split: true },
    { live: true, mode: 'timeout', indent: '    ', name: 'live', split: true },
  ])('collects and delivers a leading $name example via $mode with Live $live', async ({ live, mode, indent, name, split }) => {
    const bot = makeBot({ experimental: { ...makeBot().experimental, live } })
    const sendReply = vi.fn().mockResolvedValue({ messageId: 'reply' })
    if (mode === 'fallback') sendReply.mockRejectedValueOnce(Object.assign(new Error('invalid card'), { code: 230099 }))
    if (mode === 'timeout') sendReply.mockRejectedValueOnce(new Error('network timeout'))
    const h = createHarness({ bot, sendReply })
    const ordinary = example(indent, name)
    const raw = mode === 'card' || mode === 'post' ? ordinary
      : '\n\n' + ordinary + '\n' + privateBlock + '\n```workmate-live\nprivate-tail'
    const tracker = new TurnFinalReplyTracker({})
    tracker.onEvent(message(split ? raw.split('\n') : [raw]))
    await tracker.flush()
    const text = tracker.result()
    expect(text).toBe(split ? ordinary.replace('\n\n', '\n') : ordinary)
    expect(normalizeReplyText(normalizeReplyText(text))).toBe(text)
    const result = h.delivery.settleBatchReply({
      bot, transport: h.transport, groupConfig: undefined, acquired: makeAcquired(),
      batchItems: [h.makeItem()], effectiveDecision: makeDecision({ useCard: mode !== 'post' }),
      replyText: text, startedMs: Date.now(),
    })
    if (mode === 'timeout') await expect(result).rejects.toThrow('network timeout')
    else await result
    expect(sendReply).toHaveBeenCalledTimes(mode === 'fallback' ? 2 : 1)
    for (const [i, [payload]] of sendReply.mock.calls.entries()) {
      const body = JSON.stringify(i === 0 && mode !== 'post' ? payload.card : payload.post)
      expect(body).toContain('workmate-' + name)
      expect(body).toContain('普通占位')
      expect(body).toContain('后续结论')
      expect(body).not.toMatch(/internal-data|private-tail|推演数据不完整/)
    }
  })

  it.each([true, false])('preserves examples through completed turn recovery (card %s)', async useInteractiveCard => {
    const bot = makeBot({ useInteractiveCard, receivedReactionEmoji: 'NONE' })
    const h = createHarness({ bot })
    const events = [
      { type: 'turn/start', data: { turn: 1 } },
      message([privateBlock, example('\t', 'history'), '```workmate-live', 'private-tail']),
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    const ctx = { sessions: { get: () => ({ snapshotEvents: () => events }) } } as unknown as InboundPipelineHost['ctx']
    const recovered = await inspectPersistedTurnCompletion(ctx, 'session', 'message', { targetTurn: 1 })
    if (recovered.state !== 'completed') throw new Error('expected completed turn')
    const { msg, decision } = h.makeItem()
    await deliverRecoveredCompletedTurn(h.host, h.hydrator, {
      bot, transport: h.transport, groupConfig: undefined, replyText: recovered.replyText,
      missedIntermediates: recovered.missedIntermediates, silencedByTool: recovered.silencedByTool,
      turn: { id: 'pending', botId: bot.id, sessionId: 'session', chatId: msg.chatId, messageId: msg.messageId,
        routeKey: decision.routeKey, replyMode: decision.replyMode, trigger: decision.trigger,
        allowSilentEmptyReply: false, startedAtMs: Date.now(), inboundMsg: msg },
    })
    expect(h.transport.sendReply).toHaveBeenCalledTimes(1)
    const payload = vi.mocked(h.transport.sendReply).mock.calls[0]![0]
    const body = JSON.stringify(useInteractiveCard ? payload.card : payload.post)
    expect(body).toContain('普通占位')
    expect(body).toContain('后续结论')
    expect(body).not.toMatch(/private-tail|internal-data|推演数据不完整/)
  })

  it('does not replay uncertain sends or add links when disabled', async () => {
    const sendReply = vi.fn().mockRejectedValue(new Error('network timeout'))
    const { delivery, transport } = createHarness({ sendReply })
    await expect(delivery.deliverReply(makeBot({ dshSessionLinkInCard: false }), transport, makeMsg(),
      makeDecision({ useCard: true }), 'test-session', raw)).rejects.toThrow('network timeout')
    expect(sendReply).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(sendReply.mock.calls)).not.toMatch(/workmate-live|test-session/)
  })
})
