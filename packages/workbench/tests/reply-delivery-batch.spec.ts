import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { LarkBotConfigSchema, LarkBotTransport, normalizeReplyText } from '@workmate/channel-lark'
import type {
  InboundLarkMessage,
  LarkBotConfig,
} from '@workmate/channel-lark'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { TurnRecoveryCoordinator, type ReplayTurnRunner } from '../src/inbound/recovery-coordinator.js'
import { AppsService } from '../src/apps/service.js'
import * as appsSandbox from '@workmate/apps/sandbox'
import { SessionCoordinator } from '../src/session-coordinator.js'
import { cancelTurnsByUserRequest } from '../src/inbound/turn-cancel.js'
import { InboundTurnExecutor } from '../src/inbound/turn-executor.js'
import { FeishuAskUserService } from '../src/ask-user-service.js'
import { createTurnExecutionHooks } from '../src/inbound/turn-execution-hooks.js'
import { assembleBatchExecutionEnvelope, buildEffectiveBatchDecision } from '../src/inbound/turn-execution-envelope.js'
import { LarkBridgeStore } from '../src/store.js'
import { createRecoveredReplyTargets, deliverRecoveredCompletedTurn, runLiveTurnReattach } from '../src/inbound/recovery-live-reattach.js'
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
import { reattachTurnAndCollectReply, runTurnAndCollectReply, TurnAbortedError } from '../src/turn-runner.js'
import { beginImmediateHandoff } from '../src/inbound/topic-settlement.js'
import { InboundPipeline } from '../src/inbound-pipeline.js'
import { TopicService } from '../src/topics/topic-service.js'
import type { TopicExecution } from '../src/topics/topic-execution.js'
import type { LarkPendingTurn, LarkSessionBinding } from '../src/types.js'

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
        threadId: 'omt_thread',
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

function appsMessage(seq: number, text: string, interrupted = false) {
  return { type: 'assistant/message', seq, data: {
    turn: 1, interrupted, message: { content: [{ type: 'text', text }] },
  } } as unknown as SessionEvent
}

const appsConclusion = appsMessage(2, [
  '公开结论', '```workmate-page',
  '<button>点我</button><script>document.querySelector("button").addEventListener("click", e => { e.target.textContent = "已点" })</script>', '```',
].join('\n'))

function appsEventStream(events: SessionEvent[] = []) {
  const listeners = new Set<(s: Session, event: SessionEvent) => void>()
  const session = { id: 'sess_1', snapshotEvents: () => events.slice() } as unknown as Session
  const ctx = {
    sessions: { get: () => session },
    on(_: string, listener: (s: Session, event: SessionEvent) => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  } as unknown as InboundPipelineHost['ctx']
  const emit = (event: SessionEvent) => {
    events.push(event)
    for (const listener of listeners) listener(session, event)
  }
  return { ctx, session, listeners, emit }
}

function answerSession(tail?: SessionEvent, end = 'completed', answer = appsConclusion) {
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    answer, ...(tail ? [tail] : []),
    { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: end } } },
  ] as SessionEvent[]
  const { ctx, session, listeners } = appsEventStream(events)
  const agent = { session, followup() {
    for (const event of events) for (const listener of listeners) listener(session, event)
  } } as unknown as AcquiredAgent['agent']
  return { ctx, agent, listeners }
}

const replyPaths = ['submit', 'reattach', 'recover'] as const

function automaticReply(useCard: boolean, questions: string[]) {
  const bot = makeBot({
    experimental: { apps: true }, dshSessionLinkInCard: true, useInteractiveCard: useCard,
    replyFooterEnabled: true, replyFooterSignature: true, signature: '合成署名', receivedReactionEmoji: 'NONE',
  })
  const h = createHarness({ bot })
  const acquired = makeAcquired()
  const startedAtMs = Date.now() - questions.length
  const batchItems = questions.map((text, index) => {
    const item = h.makeItem({ messageId: `question-${index}`, startedAtMs: startedAtMs + index })
    const routeKey = 'app:room:topic'
    Object.assign(item.msg, { text, botId: bot.id, larkAppId: bot.larkAppId, rootId: 'root', threadId: 'omt_demo' })
    Object.assign(item.decision, { userText: text, promptText: text, routeKey, useCard })
    Object.assign(item.activeTurn, { sessionId: acquired.sessionId, routeKey })
    return item
  })
  const latestItem = batchItems.at(-1)!
  const effectiveDecision = buildEffectiveBatchDecision(batchItems, latestItem)
  const batch = { bot, latestItem, batchItems, effectiveDecision }
  const url = vi.spyOn(h.host, 'sessionWebUrl')
  const send = vi.mocked(h.transport.sendReply)
  send.mockResolvedValue({ messageId: 'delivered', rootId: 'root', threadId: 'omt_demo',
    chatId: latestItem.msg.chatId, larkAppId: bot.larkAppId })
  const prepare = vi.fn(async () => undefined)
  Object.assign(h.host, { appsAnswers: { prepare, hasRecalled: () => false } })
  return { ...h, ...batch, acquired, url, send, prepare }
}

async function collectAutomaticReply(
  h: ReturnType<typeof automaticReply>,
  path: 'submit' | 'reattach',
  { agent, ctx, listeners }: ReturnType<typeof answerSession>,
) {
  const { bot, latestItem, batchItems, effectiveDecision, transport } = h
  const { sessionId } = h.acquired
  const hooks = createTurnExecutionHooks({
    ...h, sessionId, decision: effectiveDecision,
    executingTurnCtx: assembleBatchExecutionEnvelope(h).executingTurnCtx,
    cancelSignal: latestItem.cancelController.signal, isSilenced: () => false,
    isBatchCancelled: () => false, onRoutePromoted: () => {},
  })
  const content = await h.hydrator.buildBatchPrompt(bot, transport, batchItems, effectiveDecision, false, undefined, sessionId)
  const prompt = JSON.stringify(content)
  expect(prompt).not.toContain('workmate-page')
  expect(prompt.includes('<workmate_apps>')).toBe(batchItems.length === 1 &&
    latestItem.activeTurn.appsDelivery?.mode === 'explicit')
  for (const item of batchItems) expect(prompt).toContain(item.decision.userText)
  const replyText = path === 'submit'
    ? await runTurnAndCollectReply(ctx, agent, content, hooks)
    : (await reattachTurnAndCollectReply(ctx, agent, { ...hooks, targetTurn: 1 })).replyText
  expect(listeners.size).toBe(0)
  return replyText
}

async function deliverAutomaticReply(
  h: ReturnType<typeof automaticReply>,
  path: typeof replyPaths[number],
  runtime: ReturnType<typeof answerSession>,
  beforeSettle?: () => void,
) {
  const { acquired, bot, latestItem, batchItems, effectiveDecision, transport } = h
  const { sessionId } = acquired
  if (path === 'recover') {
    const result = await inspectPersistedTurnCompletion(runtime.ctx, sessionId, latestItem.msg.messageId,
      { targetTurn: 1, includeIntermediate: false })
    if (result.state !== 'completed') throw Error('expected completed turn')
    const turns = batchItems.map(item => {
      h.registry.persistActiveTurn(item.activeTurn)
      return vi.mocked(h.host.store.upsertPendingTurn).mock.calls.at(-1)![0]
    })
    await deliverRecoveredCompletedTurn(h.host, h.hydrator, {
      bot, transport, groupConfig: undefined, ...result, turn: turns.at(-1)!, peerTurns: turns.slice(0, -1),
    })
    return
  }
  const replyText = await collectAutomaticReply(h, path, runtime)
  beforeSettle?.()
  await h.delivery.settleBatchReply({
    bot, batchItems, effectiveDecision, transport, groupConfig: undefined, acquired, replyText, startedMs: Date.now(),
  })
}

describe.each(replyPaths)('historical private answer via %s', path => {
  it.each([
    { name: 'no trailer', tail: undefined },
    { name: 'blank', tail: appsMessage(3, '  ') },
    { name: 'interrupted', tail: appsMessage(3, '中断', true) },
    { name: 'sentinel', tail: appsMessage(3, '<no_reply/>') },
    { name: 'new ordinary answer', tail: appsMessage(3, '新结论') },
  ])('preserves the access policy of the delivered text after $name', async ({ name, tail }) => {
    const ordinary = name === 'new ordinary answer'
    const useCard = name !== 'interrupted'
    const h = automaticReply(useCard, ['估算'])
    const { prepare, send, url } = h
    await deliverAutomaticReply(h, path, answerSession(tail))
    expect(prepare).not.toHaveBeenCalled()
    expect(send).toHaveBeenCalledOnce()
    expect(url).toHaveBeenCalledTimes(ordinary ? 1 : 0)
    const sent = JSON.stringify(send.mock.calls)
    expect(sent).toContain(ordinary ? '新结论' : '公开结论')
    expect(sent.includes('接管会话')).toBe(ordinary)
    expect(sent).not.toMatch(/workmate-page|<script>|<button>|打开 Apps/)
  })
})

function mergedQuestions(useCard: boolean) {
  return automaticReply(useCard, ['估算变化趋势', '再比较两个方案'])
}

function expectProtectedBatch(h: ReturnType<typeof mergedQuestions>, useCard: boolean, target = h.latestItem) {
  expect(h.prepare).not.toHaveBeenCalled()
  expect(h.url).not.toHaveBeenCalled()
  expect(JSON.stringify(h.send.mock.calls)).not.toMatch(/接管会话|sessions\/|ticket=|workmate-page|<script>|<button>|打开 Apps/)
  const payload = h.send.mock.calls.at(-1)![0]
  expect(payload).toMatchObject({ chatId: target.msg.chatId, replyToMessageId: target.msg.messageId,
    replyMode: target.decision.replyMode })
  const body = JSON.stringify(useCard ? payload.card : payload.post)
  expect(body).toContain('公开结论')
  expect(body).toContain('合成署名')
  return body
}

describe.each(replyPaths)('merged natural questions via %s', path => {
  it.each([true, false])('delivers only the redacted public answer to the original audience (card %s)', async useCard => {
    const h = mergedQuestions(useCard)
    await deliverAutomaticReply(h, path, answerSession())
    expect(h.send).toHaveBeenCalledOnce()
    expectProtectedBatch(h, useCard)
  })

  it.each([true, false])('keeps the configured session link on an ordinary answer (card %s)', async useCard => {
    const h = mergedQuestions(useCard)
    await deliverAutomaticReply(h, path, answerSession(undefined, 'completed', appsMessage(2, '普通结论')))
    expect(h.send).toHaveBeenCalledOnce()
    expect(h.prepare).not.toHaveBeenCalled()
    expect(h.url).toHaveBeenCalledExactlyOnceWith(h.acquired.sessionId)
    const sent = JSON.stringify(h.send.mock.calls)
    expect(sent).toContain('普通结论')
    expect(sent).toContain('接管会话')
  })
})

async function persistedMergedApps(h: ReturnType<typeof mergedQuestions>) {
  await collectAutomaticReply(h, 'submit', answerSession())
  const saved = new Map(vi.mocked(h.host.store.upsertPendingTurn).mock.calls.map(([turn]) => [turn.id, turn]))
  const turns = h.batchItems.map(item => saved.get(item.activeTurn.id)!)
  expect(JSON.stringify(turns)).not.toMatch(/workmate-page|<script>|<button>/)
  return turns
}

it.each(['complete', 'interrupted'] as const)(
  'recovers the public merged reply from saved turns alone after %s persistence', async state => {
    const h = mergedQuestions(true)
    const turns = await persistedMergedApps(h)
    const lead = turns.at(-1)!
    // A restart between the two writes can leave the original inbound envelope on the final row.
    const turn = state === 'interrupted' ? { ...lead, inboundMsg: h.latestItem.msg } : lead
    await deliverRecoveredCompletedTurn(h.host, h.hydrator, {
      bot: h.bot, transport: h.transport, groupConfig: undefined, turn, peerTurns: turns.slice(0, -1),
      replyText: '公开结论 https://example.org/sessions/private-link', silencedByTool: false,
    })
    expect(h.send).toHaveBeenCalledOnce()
    const body = expectProtectedBatch(h, true)
    expect(body).not.toContain('private-link')
  })

it('keeps the combined input text-only when only one record remains by submission', async () => {
  const h = { ...automaticReply(true, ['估算变化趋势，再比较两个方案']), mergedInput: true }
  await deliverAutomaticReply(h, 'submit', answerSession())
  expect(h.send).toHaveBeenCalledOnce()
  expectProtectedBatch(h, true)
})

it.each([0, 1])('keeps a merged reply text-only when just member %i reattaches and emits a program', async index => {
  const h = mergedQuestions(false)
  const lead = (await persistedMergedApps(h))[index]!
  const { agent, ctx, listeners } = answerSession()
  Object.assign(h.host.ctx, ctx)
  Object.assign(h.host.sessions, {
    markTurnRegistered: vi.fn(), markTurnFinished: vi.fn(), acquireTurnSlot: async () => vi.fn(),
  })
  await runLiveTurnReattach({ ...h, onReattachNotFoundReplay: () => false }, {
    bot: h.bot, transport: h.transport, liveAgent: agent, sessionId: h.acquired.sessionId,
    lead, members: [lead], decision: h.effectiveDecision, groupConfig: undefined,
    skipFirstIntermediates: 0, nowMs: Date.now(),
  })
  expect(listeners.size).toBe(0)
  expect(h.send).toHaveBeenCalledOnce()
  expectProtectedBatch(h, false, h.batchItems[index]!)
})

function reloadFixture(h: ReturnType<typeof automaticReply>, generate?: import('../src/apps/jobs.js').AppsGenerator) {
  const { host, acquired, effectiveDecision, latestItem, bot, transport } = h
  const dir = mkdtempSync(join(tmpdir(), 'wm-apps-reload-'))
  const store = new LarkBridgeStore(dir)
  const validate = vi.spyOn(appsSandbox, 'checkApps')
  onTestFinished(() => {
    validate.mockRestore()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  store.upsertBot({ ...bot, defaultWorkingDir: dir, replyFooterModel: false })
  store.upsertBinding({
    botId: bot.id, larkAppId: bot.larkAppId, chatId: latestItem.msg.chatId, chatType: 'group',
    sessionId: acquired.sessionId, routeKey: effectiveDecision.routeKey, workspaceName: 'Demo',
    workingDir: dir, agentPreset: effectiveDecision.agentPreset, trigger: effectiveDecision.trigger,
    createdAtMs: Date.now(), lastActivityMs: Date.now(),
  })
  const appsAnswers = new AppsService({ store, generate, origin: () => 'https://example.org', signal: host.shutdownSignal })
  const prepareApps = vi.spyOn(appsAnswers, 'prepare')
  const { ctx, session, listeners, emit } = appsEventStream()
  const started = Promise.withResolvers<{ id: string; pending: ReturnType<typeof store.listPendingTurns> }>()
  const followup = vi.fn((user: { id: string; content: unknown }) => {
    started.resolve({ id: user.id, pending: store.listPendingTurns() })
    emit({ type: 'turn/start', seq: 1, data: { turn: 1 } } as SessionEvent)
    emit({ type: 'user/message', seq: 2, data: { turn: 1, ...user } } as SessionEvent)
  })
  const agent = { session, status: 'running', followup } as unknown as AcquiredAgent['agent']
  Object.assign(host, { store, appsAnswers })
  for (const item of h.batchItems) h.registry.persistActiveTurn(item.activeTurn)
  Object.assign(host.ctx, ctx)
  Object.assign(host.triage!.context, { removeMessage: vi.fn() })
  Object.assign(host.connections, { getTransport: () => transport })
  Object.assign(host.sessions, {
    reclaimLiveAgent: () => agent, getActor: () => undefined,
    markTurnRegistered: vi.fn(), markTurnFinished: vi.fn(), acquireTurnSlot: async () => vi.fn(),
  })
  const routing = { resolveDecisionForMessage: () => effectiveDecision }
  const recover = new TurnRecoveryCoordinator(host, h.registry, h.hydrator, h.delivery, routing as never, vi.fn())
  return { ...h, store, recover, appsAnswers, validate, prepareApps, started, emit, runtime: { agent, ctx, listeners } }
}

type ReloadFixture = ReturnType<typeof reloadFixture>

async function suspendBeforeReply(h: ReloadFixture) {
  const shutdown = new AbortController()
  Object.assign(h.host, { shutdownSignal: shutdown.signal })
  const input = { ...h, mergedInput: h.batchItems.length > 1 }
  const running = collectAutomaticReply(input, 'submit', h.runtime)
  const { id, pending: submitted } = await Promise.race([h.started.promise, running.then(() => {
    throw Error('turn completed before user submission')
  })])
  await h.recover.suspendActiveTurnsForShutdown({ preserveLiveAgents: true })
  shutdown.abort()
  await expect(running).rejects.toMatchObject({ kind: 'disposed' })
  expect(h.runtime.listeners.size).toBe(0)
  expect(id).toBeTruthy()
  expect(submitted).toHaveLength(h.batchItems.length)
  for (const row of submitted) {
    expect(row.userMessageId).toBe(id)
    expect(row.inboundMsg?.mergedInput).toBe(input.mergedInput || undefined)
    expect(row.inboundMsg?.appsDelivery).toBeUndefined()
  }
  const pending = h.store.listPendingTurns()
  expect(pending).toHaveLength(h.batchItems.length)
  for (const row of pending) expect(row).toMatchObject({ userMessageId: id, targetTurn: 1, interruptKind: 'hot_reload' })
  expect(h.prepareApps).not.toHaveBeenCalled()
}

function recallDuringReload(h: ReloadFixture, index: number, actor: string) {
  const { messageId, chatId } = h.batchItems[index]!.msg
  h.store.outboundCardRepo.recall(messageId, actor, chatId)
  h.registry.handleMessageRecalled(actor, h.transport, {
    messageId, chatId, botId: actor, larkAppId: h.bot.larkAppId,
  }, { cancelMessage: () => false } as never)
  expect(h.store.listPendingTurns()).toHaveLength(actor === h.bot.id ? 1 : 2)
}

async function reattachBeforeReply(h: ReloadFixture) {
  const shutdown = new AbortController()
  Object.assign(h.host, { shutdownSignal: shutdown.signal })
  await h.recover.recoverStalePendingTurns()
  await vi.waitFor(() => expect(h.runtime.listeners.size).toBe(1))
  return shutdown
}

function interruptSecondWrite(h: ReloadFixture) {
  const write = h.store.upsertPendingTurn.bind(h.store)
  return vi.spyOn(h.store, 'upsertPendingTurn')
    .mockImplementationOnce(write)
    .mockImplementationOnce(() => { throw Error('interrupted pending write') })
}

it('stops before runtime submission if a batch member cannot persist its input binding', async () => {
  const h = reloadFixture(mergedQuestions(true))
  const write = interruptSecondWrite(h)
  await expect(collectAutomaticReply(h, 'submit', h.runtime)).rejects.toThrow('interrupted pending write')
  expect(write).toHaveBeenCalledTimes(2)
  expect(h.runtime.agent.followup).not.toHaveBeenCalled()
  expect(h.runtime.listeners.size).toBe(0)
  expect(h.send).not.toHaveBeenCalled()
})

async function interruptReattach(h: ReloadFixture) {
  const members = h.store.listPendingTurns()
  const write = interruptSecondWrite(h)
  // Discard this process's in-memory state and recover from the partially rewritten SQLite rows.
  await expect(runLiveTurnReattach({
    ...h, registry: new TurnStateRegistry(h.host), onReattachNotFoundReplay: () => false,
  }, {
    bot: h.bot, transport: h.transport, liveAgent: h.runtime.agent, sessionId: h.acquired.sessionId,
    lead: members.at(-1)!, members, decision: h.effectiveDecision, groupConfig: undefined,
    skipFirstIntermediates: 0, nowMs: Date.now(),
  })).rejects.toThrow('interrupted pending write')
  write.mockRestore()
  const rows = h.store.listPendingTurns()
  expect(rows.map(row => row.status)).toEqual(['running', 'interrupted'])
  expect(rows.every(row => row.inboundMsg?.mergedInput && !row.inboundMsg.appsDelivery)).toBe(true)
}

it.each([true, false])('restores a partially persisted handoff only inside its replay topic (same = %s)', async same => {
  const h = reloadFixture(mergedQuestions(false))
  await suspendBeforeReply(h)
  const [first] = h.store.listPendingTurns()
  h.store.upsertPendingTurn({
    ...first!, inboundMsg: {
      ...first!.inboundMsg!, immediateHandoff: 'handoff',
      ...(!same && { rootId: 'other', threadId: 'omt_other' }),
    },
  })
  Object.assign(h.host.sessions, { reclaimLiveAgent: () => undefined })
  const replay = vi.fn<ReplayTurnRunner>(async (...args) => { args[6].onTurnSlotAcquired?.() })
  const coordinator = new TurnRecoveryCoordinator(h.host, h.registry, h.hydrator, h.delivery,
    { resolveDecisionForMessage: () => h.effectiveDecision } as never, replay)
  await coordinator.recoverStalePendingTurns()
  await coordinator.waitForRecoveries()
  expect(replay).toHaveBeenCalledOnce()
  const [row] = h.store.listPendingTurns()
  expect(row?.inboundMsg?.immediateHandoff).toBe(same ? 'handoff' : undefined)
  expect((replay.mock.calls[0]![2] as LarkPendingTurn['inboundMsg'])?.immediateHandoff).toBe(same ? 'handoff' : undefined)
  expect(h.mocks.dispatchStagedHandoff).not.toHaveBeenCalled()
})

it('preserves a merged survivor on replay without marking separate queued follow-ups', async () => {
  const h = reloadFixture(mergedQuestions(false))
  await suspendBeforeReply(h)
  recallDuringReload(h, 0, h.bot.id)
  const [lead] = h.store.listPendingTurns()
  for (const [index, id] of ['queued-first', 'queued-last'].entries()) {
    h.store.upsertPendingTurn({
      ...lead!, id, messageId: id, startedAtMs: lead!.startedAtMs + index + 1,
      targetTurn: undefined, userMessageId: undefined, inboundMsg: { ...h.latestItem.msg, messageId: id },
    })
  }
  Object.assign(h.host.sessions, { reclaimLiveAgent: () => undefined })
  const replay = vi.fn<ReplayTurnRunner>(async (...args) => { args[6].onTurnSlotAcquired?.() })
  const coordinator = new TurnRecoveryCoordinator(h.host, h.registry, h.hydrator, h.delivery,
    { resolveDecisionForMessage: () => h.effectiveDecision } as never, replay)
  await coordinator.recoverStalePendingTurns()
  await vi.waitFor(() => expect(replay).toHaveBeenCalledTimes(3))
  await coordinator.waitForRecoveries()
  expect(replay.mock.calls.map(([, , msg, , , , recovery]) => [msg.messageId, recovery.mergedInput]))
    .toEqual([[lead!.messageId, true], ['queued-first', undefined], ['queued-last', undefined]])
  expect(h.store.listPendingTurns().map(row => row.inboundMsg?.mergedInput)).toEqual([true, undefined, undefined])
})

describe.each([true, false])('hot reload before historical redaction (card %s)', useCard => {
  it.each([
    'single', 'both', 'ordinary', 'local-first', 'local-last', 'peer-first', 'peer-last', 'twice',
    'interrupted-first', 'interrupted-last',
  ] as const)(
    'preserves the submitted audience and reply format (%s)', async mode => {
      const single = mode === 'single'
      const ordinary = mode === 'ordinary'
      const h = reloadFixture(single ? automaticReply(useCard, ['估算变化趋势']) : mergedQuestions(useCard))
      await suspendBeforeReply(h)
      if (mode.startsWith('interrupted')) await interruptReattach(h)
      const recalled = mode.endsWith('last') ? 1 : 0
      if (!single && mode !== 'both') {
        recallDuringReload(h, recalled, mode.startsWith('peer') || mode === 'ordinary' || mode === 'twice' ? 'peer' : h.bot.id)
      }
      if (mode === 'twice') {
        const shutdown = await reattachBeforeReply(h)
        await h.recover.suspendActiveTurnsForShutdown({ preserveLiveAgents: true })
        shutdown.abort()
        await h.recover.waitForRecoveries()
        expect(h.runtime.listeners.size).toBe(0)
        expect(h.store.listPendingTurns()).toHaveLength(1)
      }
      await reattachBeforeReply(h)
      h.emit(ordinary ? appsMessage(3, '普通结论') : { ...appsConclusion, seq: 3 })
      h.emit({ type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } } as SessionEvent)
      await h.recover.waitForRecoveries()
      expect(h.runtime.listeners.size).toBe(0)
      expect(h.store.listPendingTurns()).toHaveLength(0)
      expect(h.runtime.agent.followup).toHaveBeenCalledOnce()
      expect(h.send).toHaveBeenCalledOnce()
      const payload = h.send.mock.calls[0]![0]
      expect(payload.replyToMessageId).toBe((recalled === 1 ? h.batchItems[0]! : h.latestItem).msg.messageId)
      const body = JSON.stringify(useCard ? payload.card : payload.post)
      expect(body).toContain(ordinary ? '普通结论' : '公开结论')
      expect(body).toContain('合成署名')
      expect(body).not.toMatch(/workmate-page|<script>|<button>/)
      expect(h.url).toHaveBeenCalledTimes(ordinary ? 1 : 0)
      expect(body.includes('接管会话')).toBe(ordinary)
      if (!ordinary) expect(JSON.stringify(payload)).not.toMatch(/sessions\/|ticket=/)
      expect(h.prepareApps).not.toHaveBeenCalled()
      expect(h.validate).not.toHaveBeenCalled()
      expect(body).not.toContain('打开 Apps')
      expect(h.appsAnswers.answers(h.acquired.sessionId)).toEqual([])
      expect(h.store.db.prepare('SELECT id FROM apps_answers').all()).toHaveLength(0)
    })
})

describe.each(['submit', 'reattach'] as const)('merged redacted answer delivery via %s', path => {
  it.each(['question', 'fallback', 'recall-first', 'recall-last', 'recall-all', 'mixed', 'app-changed'] as const)(
    'keeps the original access boundary after %s', async mode => {
      const h = mergedQuestions(true)
      const first = h.batchItems[0]!
      if (mode === 'mixed') {
        first.activeTurn.appsDelivery = { mode: 'explicit', agentPreset: 'standard' }
      }
      if (mode === 'question') Object.assign(h.host, {
        pendingQuestionForTurn: () => ({ executionId: 'current', delivered: false, notice: UNCONFIRMED_NOTICE }),
      })
      if (mode === 'fallback') h.send.mockImplementationOnce(async options => {
        options.onAttemptState?.('rejected')
        throw CARD_REJECTED()
      })
      await deliverAutomaticReply(h, path, answerSession(), () => {
        if (mode === 'app-changed') h.setBot({ ...h.bot, larkAppId: 'another-app' })
        if (mode === 'recall-first' || mode === 'recall-all') first.activeTurn.cancelledByRecall = true
        if (mode === 'recall-last' || mode === 'recall-all') h.latestItem.activeTurn.cancelledByRecall = true
      })
      if (mode === 'mixed' || mode === 'recall-all' || mode === 'app-changed') {
        expect(h.send).not.toHaveBeenCalled()
        expect(h.prepare).not.toHaveBeenCalled()
        expect(h.url).not.toHaveBeenCalled()
        return
      }
      expect(h.send).toHaveBeenCalledTimes(mode === 'fallback' ? 2 : 1)
      if (mode === 'fallback') expect(h.send.mock.calls[0]![0].card).toBeDefined()
      const body = expectProtectedBatch(h, mode !== 'fallback', mode === 'recall-last' ? first : h.latestItem)
      if (mode === 'question') expect(body.split(UNCONFIRMED_NOTICE)).toHaveLength(2)
    })
})

it.each([0, 1])('protects a recovered answer only while its intermediate reply is still owed (sent %i)', async count => {
  const { ctx } = answerSession(appsMessage(3, '<no_reply/>'))
  const result = await inspectPersistedTurnCompletion(ctx, 'sess_1', 'om_source', {
    targetTurn: 1, includeIntermediate: true, skipFirstIntermediates: count,
  })
  if (result.state !== 'completed') throw Error('expected completed turn')
  expect(result.missedIntermediates).toEqual(count ? [] : ['公开结论'])
  expect(!!result.appsDetected).toBe(!count)
})

it('keeps session access out of a failed private prefix retried with a later ordinary reply', async () => {
  const tracker = new TurnFinalReplyTracker({ onStandaloneReply: async () => { throw Error('send failed') } })
  tracker.onEvent(appsConclusion)
  tracker.onEvent(appsMessage(3, '新结论'))
  await tracker.flush()
  expect(tracker.result()).toBe('公开结论\n\n新结论')
  expect(tracker.answerRef()).toEqual({ seq: undefined, redacted: true })
})

it('withholds an answer sequence but keeps redaction at the token limit', async () => {
  const { agent, ctx } = answerSession(undefined, 'max-tokens')
  const onAnswer = vi.fn()
  expect(await runTurnAndCollectReply(ctx, agent, [{ type: 'text', text: '估算' }], { onAnswer })).toBe('公开结论')
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith({ redacted: true })
})

describe('single Apps delivery', () => {
  it.each([true, false])('only publishes after separate body and entry receipts (card %s)', async useCard => {
    const result = Promise.withResolvers<string>()
    const generate = vi.fn(() => result.promise)
    const h = reloadFixture(automaticReply(useCard, ['先设计一个任务页让我确认']), generate)
    h.latestItem.activeTurn.appsDelivery = { mode: 'explicit', agentPreset: h.effectiveDecision.agentPreset }
    Object.assign(h.effectiveDecision, { model: 'stale-default', runtimeProfileId: 'selected' })
    Object.assign(h.acquired.agent, { model: { current: () => ({ provider: 'selected-provider', model: 'active-model' }) } })
    const receipt = { rootId: 'root', threadId: 'omt_demo', chatId: h.latestItem.msg.chatId, larkAppId: h.bot.larkAppId }
    const entry = Promise.withResolvers<typeof receipt & { messageId: string }>()
    h.send.mockResolvedValueOnce({ ...receipt, messageId: 'answer' })
    h.send.mockImplementationOnce(() => entry.promise)
    await deliverAutomaticReply(h, 'submit', answerSession(undefined, 'completed', appsMessage(2, '完整的设计说明')))
    expect(h.send).toHaveBeenCalledOnce()
    expect(JSON.stringify(h.send.mock.calls)).toContain('完整的设计说明')
    expect(JSON.stringify(h.send.mock.calls)).not.toMatch(/打开 Apps|接管会话|<script>/)
    expect(generate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      agentPreset: h.effectiveDecision.agentPreset, runtimeProfileId: 'selected',
      model: 'active-model', provider: 'selected-provider',
    }))
    const source = '<button>原型</button><script>document.querySelector("button").addEventListener("click", e => { e.target.textContent = "已点" })</script>'
    result.resolve(source)
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(2))
    const body = JSON.stringify(h.send.mock.calls[1])
    expect(body).toContain('打开 Apps')
    expect(body).not.toMatch(/完整的设计说明|<button>|<script>|接管会话/)
    expect(h.store.db.prepare('SELECT id FROM apps_answers').all()).toHaveLength(0)
    entry.resolve({ ...receipt, messageId: 'entry' })
    await vi.waitFor(() => expect(h.store.db.prepare('SELECT id FROM apps_answers').all()).toHaveLength(1))
    const { id } = h.store.db.prepare('SELECT id FROM apps_answers').get()!
    expect(body).toContain(String(id))
    expect((await h.appsAnswers.sidebar({ op: 'read', id })).apps?.html).toContain('<button>原型</button>')
    h.appsAnswers.revoke(h.bot.id, 'answer', receipt.chatId)
    expect((await h.appsAnswers.sidebar({ op: 'read', id })).unavailable).toBe(true)
    expect(h.url).not.toHaveBeenCalled()
  })

  it.each(['explicit', 'natural', 'empty', 'redacted', 'question', 'stopped', 'unknown', 'rejected', 'disabled', 'unbound'])(
    'starts an independent job only after acknowledged public text (%s)', async mode => {
      const bot = makeBot({ experimental: { apps: true }, dshSessionLinkInCard: true })
      const h = createHarness({ bot })
      const sessionUrl = vi.spyOn(h.host, 'sessionWebUrl')
      const item = h.makeItem()
      const userText = mode === 'natural' ? '设计任务页给我确认' : mode === 'empty' ? '/apps' : '/apps 估算'
      Object.assign(item.msg, { botId: bot.id, larkAppId: bot.larkAppId, text: userText })
      Object.assign(item.decision, { userText, useCard: true })
      if (mode !== 'unbound') item.activeTurn.appsDelivery = {
        mode: mode === 'empty' ? 'empty' : 'explicit', agentPreset: item.decision.agentPreset,
      }
      item.activeTurn.answer = { seq: 9, redacted: mode === 'redacted' }
      if (mode === 'disabled') h.setBot({ ...bot, experimental: { apps: false } })
      const start = vi.fn(() => true)
      const prepare = vi.fn()
      Object.assign(h.host, {
        appsAnswers: { prepare, jobs: { start }, hasRecalled: () => false },
        pendingQuestionForTurn: () => mode === 'question'
          ? { executionId: 'current', delivered: false, notice: UNCONFIRMED_NOTICE } : undefined,
      })
      const send = vi.mocked(h.transport.sendReply)
      if (mode === 'rejected') send.mockImplementationOnce(async options => {
        options.onAttemptState?.('rejected')
        throw Object.assign(Error('rejected'), { code: 230099 })
      })
      const receipt = { messageId: 'delivered', rootId: item.msg.messageId, threadId: 'omt_demo',
        chatId: item.msg.chatId, larkAppId: bot.larkAppId }
      send.mockImplementation(async () => {
        expect(start).not.toHaveBeenCalled()
        if (mode === 'stopped') item.cancelController.abort()
        return mode === 'unknown' ? {} : receipt
      })
      const settle = () => h.delivery.settleBatchReply({
        bot, transport: h.transport, groupConfig: undefined, acquired: makeAcquired(), batchItems: [item],
        effectiveDecision: item.decision, replyText: '公开说明', startedMs: Date.now(),
      })
      await settle()
      await settle()
      expect(send).toHaveBeenCalledTimes(mode === 'rejected' ? 2 : 1)
      expect(sessionUrl).not.toHaveBeenCalled()
      expect(prepare).not.toHaveBeenCalled()
      expect(JSON.stringify(send.mock.calls)).not.toMatch(/打开 Apps|接管会话|ticket=|<script>|<button>/)
      const payload = send.mock.calls.at(-1)![0]
      const body = JSON.stringify(mode === 'rejected' ? payload.post : payload.card)
      expect(body).toContain(mode === 'empty' ? '请在 /apps 后写下想试用的内容。' : '公开说明')
      if (mode === 'question') expect(body.split(UNCONFIRMED_NOTICE)).toHaveLength(2)
      if (mode === 'redacted') expect(body).toContain('未能确认')
      if (['explicit', 'natural', 'rejected'].includes(mode)) {
        expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          seq: 9, target: expect.objectContaining({ userText }), receipts: [receipt], preview: false,
        }))
      } else {
        expect(start).not.toHaveBeenCalled()
      }
      if (mode === 'stopped' || mode === 'unknown' || mode === 'question') {
        expect(h.mocks.recordEvent).toHaveBeenCalledWith(expect.objectContaining({
          kind: mode === 'unknown' ? 'error' : 'lifecycle',
        }))
        return
      }
      expect(h.mocks.recordEvent).toHaveBeenCalledWith(expect.objectContaining({ kind: 'reply' }))
    })

  it.each(['explicit', 'empty', 'auto', 'detected'] as const)('pins recovered %s replies to the original recipient without a session URL', async mode => {
    const bot = makeBot({ dshSessionLinkInCard: true, replyFooterEnabled: true, replyFooterSignature: true,
      signature: '署名', replyFooterModel: true, useInteractiveCard: true, receivedReactionEmoji: 'NONE', experimental: { apps: false } })
    const h = createHarness({ bot })
    Object.assign(h.host.runtimes, { resolveAgentLaunch: async () => ({ model: 'test-model', provider: 'test' }) })
    const url = vi.spyOn(h.host, 'sessionWebUrl')
    const item = h.makeItem()
    Object.assign(item.msg, { botId: bot.id, larkAppId: bot.larkAppId })
    item.activeTurn.sessionId = 'session'
    Object.assign(item.activeTurn, { trigger: 'active-thread' })
    if (mode !== 'detected') item.activeTurn.appsDelivery = { mode, agentPreset: 'standard', model: 'test-model' }
    h.registry.persistActiveTurn(item.activeTurn)
    const turn = vi.mocked(h.host.store.upsertPendingTurn).mock.calls.at(-1)![0]
    expect(JSON.stringify(turn)).not.toContain('program')
    const peer = { ...turn, id: 'peer', messageId: 'other', inboundMsg: { ...item.msg, messageId: 'other' } }
    const targets = createRecoveredReplyTargets(turn, [{ member: peer }, { member: turn }], () => false, mode === 'detected')
    const send = vi.mocked(h.transport.sendReply)
    send.mockImplementation(async options => {
      expect(options.replyToMessageId).toBe(item.msg.messageId)
      return { messageId: 'result', chatId: item.msg.chatId, larkAppId: bot.larkAppId, rootId: item.msg.messageId,
        threadId: 'omt_demo' }
    })
    const recover = () => deliverRecoveredCompletedTurn(h.host, h.hydrator, {
      bot, transport: h.transport, groupConfig: undefined, turn, targets, appsDetected: mode === 'detected',
      replyText: mode === 'empty' ? '' : '完整正文 https://example.org/workmate-apps#private',
      silencedByTool: mode === 'empty',
    })
    await recover()
    const content = JSON.stringify(send.mock.calls)
    expect(content).toContain(mode === 'empty' ? '请在 /apps 后写下想试用的内容。' : '完整正文')
    expect(content).toContain('署名')
    if (mode !== 'detected') expect(content).toContain('test-model')
    expect(content).not.toMatch(/接管会话|private|ticket=|打开 Apps/)
    targets.reject(turn)
    await recover()
    expect(send).toHaveBeenCalledOnce()
    expect(url).not.toHaveBeenCalled()
    targets.dispose()
  })
})

async function startQuestionTurn(
  delivery: 'failed' | 'unconfirmed' | 'delivered',
  trigger: 'mention' | 'active-thread' | 'listener',
  size: 1 | 2,
) {
  vi.useFakeTimers()
  const h = createHarness()
  const acquired = makeAcquired()
  const bot = makeBot()
  const { sessionId } = acquired
  const batchItems = Array.from({ length: size }, (_, i) => {
    const item = h.makeItem({ messageId: `om_input_${i}`, trigger })
    Object.assign(item.msg, { rootId: 'om_root', threadId: 'omt_thread' })
    Object.assign(item.decision, { routeKey: 'cli_test:oc_team:omt_thread' })
    item.activeTurn.sessionId = sessionId
    return item
  })
  const latestItem = batchItems.at(-1)!
  const effectiveDecision = latestItem.decision
  const envelope = assembleBatchExecutionEnvelope({ bot, batchItems, latestItem, effectiveDecision })
  const unregister = h.registry.registerExecutingTurnContext(sessionId, envelope.executingTurnCtx)
  const dir = mkdtempSync(join(tmpdir(), 'wm-question-delivery-'))
  const store = new LarkBridgeStore(dir)
  store.upsertBot({ ...bot, defaultWorkingDir: dir })
  const receipt = Promise.withResolvers<{ messageId: string }>()
  const service = new FeishuAskUserService({
    ctx: h.host.ctx, store, sessionWebUrl: () => undefined,
    getExecutingTurnContext: sid => h.registry.getExecutingTurnContext(sid),
    sendOriginCard: async () => {
      if (delivery === 'failed') throw new Error('delivery failed')
      return delivery === 'unconfirmed' ? receipt.promise : { messageId: 'om_card' }
    },
    patchOriginCard: async () => {},
  })
  onTestFinished(() => {
    unregister()
    service.dispose()
    store.close()
    rmSync(dir, { recursive: true, force: true })
    vi.useRealTimers()
  })
  Object.assign(h.host, { pendingQuestionForTurn: service.pendingQuestionForTurn.bind(service) })
  const result = service.requestForSession({
    sessionId, questions: [{ id: 'color', question: '选择颜色' }], timeoutMs: 5000,
  })
  await vi.advanceTimersByTimeAsync(5000)
  const expired = await result
  expect(expired.status).toBe('pending')
  const finish = vi.fn(async () => {})
  latestItem.activeTurn.cotController = { finish, isSettled: true, isRemotelyClosed: true } as never
  let settlement: Awaited<ReturnType<TurnReplyDelivery['settleBatchReply']>> | undefined
  const settle = async (replyText: string) => {
    await h.delivery.closeBatchCot(batchItems, envelope.resolveCotCloseStatus(false, replyText))
    settlement = await h.delivery.settleBatchReply({
      bot, transport: h.transport, groupConfig: undefined, acquired, batchItems,
      effectiveDecision, replyText, startedMs: Date.now() - 5000,
    })
    return vi.mocked(h.transport.sendReply).mock.calls.map(([message]) => message.text)
  }
  return {
    ...h, bot, batchItems, sessionId, latestItem, envelope, finish, settle, receipt, expired,
    service, store, dir, acquired, getSettlement: () => settlement,
  }
}

const DELIVERED_CARD = {
  executionId: 'current', delivered: true, canSkipEmptyReply: true, unconfirmedAtTimeout: false,
} as const
const FAILED_NOTICE = '提问卡片发送失败，请在 WorkMate 控制台回复。'
const UNCONFIRMED_NOTICE = '提问卡片未确认送达，请在 WorkMate 控制台回复。'
const PROGRESS = '检查已完成，仍有风险。'
const CONCLUSION = '已保留变更清单。'

function questionStream(h: Awaited<ReturnType<typeof startQuestionTurn>>, isSilenced = () => false) {
  const hooks = createTurnExecutionHooks({
    ...h, decision: { ...h.latestItem.decision, sendIntermediateMessages: true },
    executingTurnCtx: h.envelope.executingTurnCtx, cancelSignal: h.latestItem.cancelController.signal,
    isSilenced, isBatchCancelled: () => false, onRoutePromoted: () => {},
  })
  const tracker = new TurnFinalReplyTracker(hooks)
  const emit = (text: string, kind: 'intermediate' | 'standalone' | 'final') => {
    const block = { type: 'text', text }
    const content = kind === 'intermediate' ? [block, { type: 'tool-call', callId: 'step' }] : [block]
    tracker.onEvent({ type: 'assistant/message', data: { message: { content } } } as SessionEvent)
    if (kind === 'standalone') {
      tracker.onEvent({ type: 'tool/call', data: { callId: 'step' } } as SessionEvent)
      tracker.onEvent({ type: 'tool/result', data: { message: { toolCallId: 'step' } } } as SessionEvent)
    }
    return tracker.flush()
  }
  return { emit, settle: () => h.settle(tracker.result()) }
}

const CARD_REJECTED = () => Object.assign(new Error('invalid card'), { code: 230099 })
const PROGRESS_PARTS = ['甲', '乙', '丙'].map(value => value.repeat(3999))
const LONG_PROGRESS = PROGRESS_PARTS.join('\n\n')

async function startStoppableQuestion(trigger: 'listener' | 'mention') {
  const h = await startQuestionTurn('failed', trigger, 1)
  const { store, service, latestItem, bot, sessionId } = h
  const { msg, decision, cancelController, activeTurn } = latestItem
  Object.assign(decision, { useCard: true })
  const archiveSession = vi.fn(async () => true)
  const sessions = new SessionCoordinator({
    store, hasPendingQuestion: (id: string) => service.hasPending(id), workspaces: { archiveSession },
    disposeReminderHandle: async () => {}, cancelQuestions: (id: string) => service.cancelMatching({ sessionId: id }),
  } as never)
  const binding = sessions['createBinding'](bot, msg, decision, sessionId, h.dir)
  expect(binding.hasReplied).toBe(trigger === 'mention')
  store.upsertBinding(binding)
  const { routeKey } = decision
  for (const key of ['getBinding', 'getBindingBySessionId', 'touchBinding', 'bindRouteAlias', 'promoteBindingRoute'] as const) {
    Object.assign(h.host.store, { [key]: store[key].bind(store) })
  }
  h.mocks.markBindingReplied.mockImplementation(store.markBindingReplied.bind(store))
  Object.assign(h.host, { sessions, cancelQuestions: service.cancelMatching.bind(service) })
  Object.assign(h.host.ctx, { agents: { get: () => ({ status: 'idle', cancel: vi.fn() }) } })
  sessions.markTurnRegistered(sessionId)
  activeTurn.pendingHandoff = { summary: '不应交棒' } as never
  onTestFinished(h.registry.trackInflightController(bot.id, msg.chatId, msg.chatType, msg.messageId,
    cancelController, { sessionId, routeKey }))
  const stop = async () => {
    const result = await cancelTurnsByUserRequest(h.host, h.registry, h.delivery, {
      botId: bot.id, chatId: msg.chatId, chatType: msg.chatType, routeKey, sessionId,
    })
    expect(result.cancelledTurns).toBe(1)
    expect(service.listPending()).toHaveLength(0)
  }
  const cleanup = async () => {
    const settlement = h.getSettlement()!
    const executor = new InboundTurnExecutor(h.host, h.registry, h.hydrator, h.delivery, {} as never)
    await executor['cleanupBatchTurnResources']({
      transport: h.transport, batchItems: h.batchItems, trackedSessionId: sessionId, slotSessionId: sessionId,
      trackedRouteKey: routeKey, leaderRegistered: true,
      shouldDisposeEphemeral: settlement.dispose, shouldArchiveEphemeral: settlement.archive,
    })
    expect(h.mocks.dispatchStagedHandoff).not.toHaveBeenCalled()
    expect(activeTurn.pendingHandoff).toBeUndefined()
    return settlement
  }
  const replies = () => h.mocks.recordEvent.mock.calls.map(([event]) => event).filter(event => event.kind === 'reply')
  return { ...h, stop, cleanup, archiveSession, replies, send: vi.mocked(h.transport.sendReply) }
}

type WireRequest = { data: { msg_type: string; content: string }; path?: { message_id: string } }
const LIMITED = { code: 99991400, msg: 'frequency limit exceeded' }
const INVALID_CARD = { code: 230099, msg: 'invalid card' }
const ACCEPTED = { code: 0, data: { message_id: 'om_confirmed', root_id: 'om_part_root' } }

function useRateLimitedTransport(
  h: Awaited<ReturnType<typeof startQuestionTurn>>,
  respond: (request: WireRequest) => unknown,
) {
  const transport = new LarkBotTransport(
    LarkBotConfigSchema.parse({ ...h.bot, defaultWorkingDir: h.dir }),
    { onMessage: () => {}, logger: () => {} },
  )
  const wire = vi.fn(async (request: WireRequest) => respond(request))
  const sdk = transport as unknown as { client: { im: { message: { reply: typeof wire; create: typeof wire } } } }
  Object.assign(sdk.client.im.message, { reply: wire, create: wire })
  vi.mocked(h.transport.sendReply).mockImplementation(transport.sendReply.bind(transport))
  return wire
}

describe.each(['standalone', 'intermediate'] as const)('%s question progress receipts', phase => {
  it.each([
    ['card', 'unknown', 0, 'failed'],
    ['post', 'unknown', 0, 'arrived'],
    ['card', 'unknown', 2, 'pending'],
    ['post', 'missing', 1, 'pending'],
    ['card', 'rejected', 0, 'arrived'],
    ['post', 'rejected', 0, 'failed'],
    ['card', 'rejected', 1, 'pending'],
    ['post', 'rejected', 2, 'arrived'],
  ] as const)('settles %s with %s result after %i limits and original card %s', async (mode, result, limits, status) => {
    const h = await startQuestionTurn('unconfirmed', 'active-thread', 2)
    Object.assign(h.latestItem.decision, { useCard: mode === 'card', replyMode: mode === 'card' ? 'chat' : 'new-topic' })
    let count = 0
    const wire = useRateLimitedTransport(h, () => {
      if (++count <= limits) return LIMITED
      if (count > limits + 1) return ACCEPTED
      if (result === 'rejected') return { code: 230001, msg: 'invalid parameters' }
      if (result === 'missing') return { code: 0, data: {} }
      throw new Error('offline')
    })
    const stream = questionStream(h)
    const pending = stream.emit([PROGRESS, UNCONFIRMED_NOTICE].join('\n\n'), phase)
    await vi.advanceTimersByTimeAsync(3000)
    await pending
    expect(wire).toHaveBeenCalledTimes(limits + 1)
    const request = wire.mock.calls.at(-1)![0]
    expect(!!request.path).toBe(mode === 'post')
    expect(request.data.content).toContain(PROGRESS)
    expect(request.data.content).toContain(UNCONFIRMED_NOTICE)
    expect(h.latestItem.activeTurn.questionNoticeExecutionId).toBeUndefined()
    expect(h.latestItem.activeTurn.intermediateSentCount).toBe(0)
    expect(h.mocks.markBindingReplied).not.toHaveBeenCalled()
    if (status === 'arrived') h.receipt.resolve({ messageId: 'om_question' })
    if (status === 'failed') h.receipt.reject(new Error('origin failed'))
    await vi.advanceTimersByTimeAsync(0)
    await stream.emit(CONCLUSION, 'final')
    await stream.settle()
    expect(wire).toHaveBeenCalledTimes(limits + 2)
    const final = wire.mock.calls.at(-1)![0].data.content
    const notice = status === 'failed' ? FAILED_NOTICE : status === 'pending' ? UNCONFIRMED_NOTICE : ''
    const expected = [result === 'rejected' ? PROGRESS : '', CONCLUSION, notice].filter(Boolean)
    for (const text of [PROGRESS, CONCLUSION, FAILED_NOTICE, UNCONFIRMED_NOTICE]) {
      expect(final.split(text)).toHaveLength(expected.includes(text) ? 2 : 1)
    }
    expect(h.mocks.recordWorkerReply.mock.calls.map(([, text]) => text)).toEqual([expected.join('\n\n')])
  })

  it('does not fall back or repeat ambiguous card errors when there is no conclusion', async () => {
    const h = await startQuestionTurn('failed', 'mention', 1)
    Object.assign(h.latestItem.decision, { useCard: true })
    let count = 0
    const wire = useRateLimitedTransport(h, () => {
      if (++count === 1) throw new Error('card request failed without a receipt')
      return ACCEPTED
    })
    const stream = questionStream(h)
    await stream.emit([PROGRESS, FAILED_NOTICE].join('\n\n'), phase)
    expect(wire).toHaveBeenCalledOnce()
    await stream.settle()
    expect(wire).toHaveBeenCalledTimes(2)
    expect(h.mocks.recordWorkerReply.mock.calls.map(([, text]) => text)).toEqual([FAILED_NOTICE])
    expect(wire.mock.calls[1]![0].data.content).not.toContain(PROGRESS)
  })

  it('preserves the ordinary dispatch policy when progress has no system notice', async () => {
    const h = await startQuestionTurn('failed', 'mention', 1)
    let count = 0
    const wire = useRateLimitedTransport(h, () => {
      if (++count === 1) throw new Error('offline')
      return ACCEPTED
    })
    const stream = questionStream(h)
    await stream.emit(PROGRESS, phase)
    await stream.emit(CONCLUSION, 'final')
    await stream.settle()
    expect(wire).toHaveBeenCalledTimes(2)
    const final = wire.mock.calls[1]![0].data.content
    expect(final.includes(PROGRESS)).toBe(phase === 'standalone')
    expect(final).toContain(CONCLUSION)
    expect(final).toContain(FAILED_NOTICE)
  })
})

describe.each([1, 2])('question delivery during rate limit wait %i', attempts => {
  // First retry is after 500–749ms. A second delay adds at least 1500ms.
  const enterWait = () => vi.advanceTimersByTimeAsync(attempts === 1 ? 0 : 850)

  it.each(['card', 'post', 'chat', 'fallback'] as const)('does not retry %s after stop', async mode => {
    const h = await startStoppableQuestion('listener')
    Object.assign(h.latestItem.decision, { useCard: mode === 'card' || mode === 'fallback' })
    if (mode === 'chat') Object.assign(h.latestItem.decision, { replyMode: 'chat' })
    let count = 0
    const wire = useRateLimitedTransport(h, ({ data }) => {
      if (mode === 'fallback' && data.msg_type === 'interactive') return INVALID_CARD
      return ++count <= attempts ? LIMITED : ACCEPTED
    })
    const pending = h.settle(PROGRESS)
    await enterWait()
    expect(count).toBe(attempts)
    expect(wire.mock.calls[0]![0].data.content).toContain(FAILED_NOTICE)
    await h.stop()
    await vi.advanceTimersByTimeAsync(3000)
    await pending
    expect(count).toBe(attempts)
    expect(h.replies()).toEqual([])
    expect(h.mocks.markBindingReplied).not.toHaveBeenCalled()
    expect(await h.cleanup()).toEqual({ dispose: true, archive: true })
  })

  it.each(['recall', 'other-execution'] as const)('aborts the pending card on %s', async reason => {
    const h = await startStoppableQuestion('mention')
    let count = 0
    const wire = useRateLimitedTransport(h, () => ++count <= attempts ? LIMITED : ACCEPTED)
    const pending = h.settle(PROGRESS)
    await enterWait()
    if (reason === 'recall') h.latestItem.activeTurn.cancelledByRecall = true
    else onTestFinished(h.registry.registerExecutingTurnContext(h.sessionId, {
      ...h.envelope.executingTurnCtx, executionId: 'replacement',
    }))
    await vi.advanceTimersByTimeAsync(3000)
    await pending
    expect(wire).toHaveBeenCalledTimes(attempts)
    expect(h.replies()).toEqual([])
    await h.cleanup()
  })

  describe.each(['card', 'post', 'chat', 'fallback'] as const)('%s', mode => {
    it.each(['arrived', 'failed', 'unchanged'] as const)('sends and records the latest mixed body (%s)', async status => {
      const h = await startQuestionTurn('unconfirmed', 'mention', 1)
      Object.assign(h.bot, { dshSessionLinkInCard: true })
      Object.assign(h.latestItem.decision, { useCard: mode === 'card' || mode === 'fallback' })
      if (mode === 'chat') Object.assign(h.latestItem.decision, { replyMode: 'chat' })
      let count = 0
      const wire = useRateLimitedTransport(h, ({ data }) => {
        if (mode === 'fallback' && data.msg_type === 'interactive') return INVALID_CARD
        return ++count <= attempts ? LIMITED : ACCEPTED
      })
      const pending = h.settle(PROGRESS)
      await enterWait()
      expect(count).toBe(attempts)
      expect(wire.mock.calls.at(-1)![0].data.content).toContain(UNCONFIRMED_NOTICE)
      if (status === 'arrived') h.receipt.resolve({ messageId: 'om_question' })
      if (status === 'failed') h.receipt.reject(new Error('offline'))
      await vi.advanceTimersByTimeAsync(3000)
      await pending
      const request = wire.mock.calls.at(-1)![0]
      expect(count).toBe(attempts + 1)
      expect(!!request.path).toBe(mode !== 'chat')
      expect(request.data.content).toContain(PROGRESS)
      expect(request.data.content).toContain('/sessions/sess_1')
      expect(request.data.content.split(UNCONFIRMED_NOTICE)).toHaveLength(status === 'unchanged' ? 2 : 1)
      expect(request.data.content.split(FAILED_NOTICE)).toHaveLength(status === 'failed' ? 2 : 1)
      const notice = status === 'failed' ? FAILED_NOTICE : status === 'unchanged' ? UNCONFIRMED_NOTICE : ''
      const text = notice ? `${PROGRESS}\n\n${notice}` : PROGRESS
      expect(h.mocks.recordWorkerReply.mock.calls[0]?.[1]).toBe(text)
      expect(h.mocks.recordEvent).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'reply', summary: expect.stringContaining(`已回复 ${text.length} 字`),
      }))
    })
  })

  it.each(['card', 'post', 'fallback', 'prefix'] as const)('skips the stale notice-only %s request', async mode => {
    const h = await startQuestionTurn('unconfirmed', 'mention', 1)
    Object.assign(h.latestItem.decision, { useCard: mode !== 'post' })
    let count = 0
    const wire = useRateLimitedTransport(h, ({ data }) => {
      if (data.msg_type === 'interactive' && (mode === 'fallback' || mode === 'prefix')) return INVALID_CARD
      if (mode === 'prefix' && data.content.includes('甲甲甲')) return ACCEPTED
      return ++count <= attempts ? LIMITED : ACCEPTED
    })
    const pending = h.settle(mode === 'prefix' ? PROGRESS_PARTS[0]! : '')
    await enterWait()
    expect(count).toBe(attempts)
    const before = wire.mock.calls.length
    h.receipt.resolve({ messageId: 'om_question' })
    await vi.advanceTimersByTimeAsync(3000)
    await pending
    expect(wire).toHaveBeenCalledTimes(before)
    expect(h.mocks.recordWorkerReply.mock.calls[0]?.[1]).toBe(mode === 'prefix' ? PROGRESS_PARTS[0] : undefined)
    expect(h.mocks.recordEvent).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'reply', summary: expect.stringContaining(mode === 'prefix' ? '3999 字' : '提问卡片已送达'),
    }))
  })

  it('retains acknowledged progress but stops all further posts and handoff', async () => {
    const h = await startStoppableQuestion('listener')
    let count = 0
    const wire = useRateLimitedTransport(h, ({ data }) => {
      if (data.msg_type === 'interactive') return INVALID_CARD
      if (data.content.includes('甲甲甲')) return ACCEPTED
      return ++count <= attempts ? LIMITED : ACCEPTED
    })
    const pending = h.settle(LONG_PROGRESS)
    await enterWait()
    expect(count).toBe(attempts)
    await h.stop()
    await vi.advanceTimersByTimeAsync(3000)
    await pending
    expect(wire).toHaveBeenCalledTimes(2 + attempts)
    expect(h.mocks.recordWorkerReply.mock.calls[0]?.[1]).toBe(PROGRESS_PARTS[0])
    expect(h.replies()).toHaveLength(1)
    expect(await h.cleanup()).toEqual({ dispose: false, archive: false })
  })

  it.each(['standalone', 'intermediate'] as const)('deduplicates the updated %s notice by its actual receipt', async phase => {
    const h = await startQuestionTurn('unconfirmed', 'mention', 1)
    Object.assign(h.latestItem.decision, { useCard: true })
    let count = 0
    const wire = useRateLimitedTransport(h, () => ++count <= attempts ? LIMITED : ACCEPTED)
    const stream = questionStream(h)
    const pending = stream.emit(`${PROGRESS}\n\n${UNCONFIRMED_NOTICE}`, phase)
    await enterWait()
    expect(count).toBe(attempts)
    h.receipt.reject(new Error('offline'))
    await vi.advanceTimersByTimeAsync(3000)
    await pending
    await stream.emit(CONCLUSION, 'final')
    await stream.settle()
    const sent = wire.mock.calls.slice(attempts).map(([request]) => request.data.content)
    expect(sent).toHaveLength(2)
    expect(sent[0]).toContain(PROGRESS)
    expect(sent[0]).toContain(FAILED_NOTICE)
    expect(sent[1]).toContain(CONCLUSION)
    expect(sent[1]).not.toContain(FAILED_NOTICE)
    expect(sent.join('')).not.toContain(UNCONFIRMED_NOTICE)
  })
})

describe('settling a retried question message', () => {
  it.each([true, false])('settles only a confirmed in-flight retry if stopped after dispatch (receipt %s)', async ack => {
    const h = await startStoppableQuestion('listener')
    const response = Promise.withResolvers<unknown>()
    let count = 0
    const wire = useRateLimitedTransport(h, () => ++count === 1 ? LIMITED : response.promise)
    const pending = h.settle(PROGRESS)
    await vi.advanceTimersByTimeAsync(850)
    expect(wire).toHaveBeenCalledTimes(2)
    await h.stop()
    response.resolve(ack ? ACCEPTED : { code: 0, data: {} })
    await pending
    expect(wire).toHaveBeenCalledTimes(2)
    expect(h.replies()).toHaveLength(ack ? 1 : 0)
    if (ack) expect(h.replies()[0].summary).toContain('停止')
    expect(await h.cleanup()).toEqual({ dispose: !ack, archive: !ack })
  })

  it('refreshes the fallback post even after a retried card is rejected', async () => {
    const h = await startQuestionTurn('unconfirmed', 'mention', 1)
    Object.assign(h.bot, { dshSessionLinkInCard: true })
    Object.assign(h.latestItem.decision, { useCard: true })
    let count = 0
    const wire = useRateLimitedTransport(h, () => [LIMITED, INVALID_CARD, LIMITED, ACCEPTED][count++])
    const pending = h.settle(PROGRESS)
    await vi.advanceTimersByTimeAsync(800)
    expect(wire).toHaveBeenCalledTimes(3)
    h.receipt.resolve({ messageId: 'om_arrived' })
    await vi.advanceTimersByTimeAsync(3000)
    await pending
    const requests = wire.mock.calls.map(([request]) => request.data)
    expect(requests.map(req => req.msg_type)).toEqual(['interactive', 'interactive', 'post', 'post'])
    expect(requests[2]!.content).toContain(UNCONFIRMED_NOTICE)
    expect(requests[3]!.content).not.toContain(UNCONFIRMED_NOTICE)
    expect(requests[3]!.content).toContain(PROGRESS)
    expect(requests[3]!.content).toContain('/sessions/sess_1')
    expect(h.mocks.recordWorkerReply.mock.calls[0]?.[1]).toBe(PROGRESS)
  })

  it.each(['intermediate', 'standalone'] as const)('does not replay %s progress after a retry times out', async phase => {
    const h = await startQuestionTurn('unconfirmed', 'mention', 1)
    Object.assign(h.latestItem.decision, { useCard: true })
    let count = 0
    const wire = useRateLimitedTransport(h, () => {
      if (++count === 1) return LIMITED
      if (count === 2) throw Object.assign(new Error('network timeout'), { code: 'ETIMEDOUT' })
      return ACCEPTED
    })
    const stream = questionStream(h)
    const pending = stream.emit(`${PROGRESS}\n\n${UNCONFIRMED_NOTICE}`, phase)
    await vi.advanceTimersByTimeAsync(3000)
    await pending
    expect(wire).toHaveBeenCalledTimes(2)
    await stream.emit(CONCLUSION, 'final')
    await stream.settle()
    expect(wire).toHaveBeenCalledTimes(3)
    const final = wire.mock.calls[2]![0].data.content
    expect(final).toContain(CONCLUSION)
    expect(final).not.toContain(PROGRESS)
    expect(final.split(UNCONFIRMED_NOTICE)).toHaveLength(2)
  })

  it('keeps the original receipt semantics when the retry succeeds without a message id', async () => {
    const h = await startQuestionTurn('unconfirmed', 'mention', 1)
    Object.assign(h.latestItem.decision, { useCard: true })
    let count = 0
    const wire = useRateLimitedTransport(h, () => [LIMITED, { code: 0, data: {} }, ACCEPTED][count++])
    const stream = questionStream(h)
    const pending = stream.emit(`${PROGRESS}\n\n${UNCONFIRMED_NOTICE}`, 'intermediate')
    await vi.advanceTimersByTimeAsync(0)
    h.receipt.reject(new Error('offline'))
    await vi.advanceTimersByTimeAsync(3000)
    await pending
    expect(h.latestItem.activeTurn.questionNoticeExecutionId).toBeUndefined()
    await stream.settle()
    expect(wire).toHaveBeenCalledTimes(3)
    expect(wire.mock.calls[2]![0].data.content).toContain(FAILED_NOTICE)
    expect(wire.mock.calls[2]![0].data.content).not.toContain(PROGRESS)
  })
})

describe('settling interrupted question fallback posts', () => {
  it.each(['listener', 'mention'] as const)('keeps the actual %s binding after a confirmed prefix and stop', async trigger => {
    const h = await startStoppableQuestion(trigger)
    h.send.mockRejectedValueOnce(CARD_REJECTED()).mockImplementationOnce(async () => {
      await h.stop()
      return { messageId: 'om_first', rootId: 'om_first_root', threadId: 'omt_thread' }
    })
    await h.settle([PROGRESS_PARTS[0], PROGRESS, FAILED_NOTICE].join('\n\n'))
    expect(h.send).toHaveBeenCalledTimes(2)
    expect(await h.cleanup()).toEqual({ dispose: false, archive: false })
    expect(h.store.getBindingBySessionId(h.sessionId)?.hasReplied).toBe(true)
    expect(h.store.getBinding('cli_test:oc_team:om_first_root')?.sessionId).toBe(h.sessionId)
    expect(h.archiveSession).not.toHaveBeenCalled()
    expect(h.mocks.markBindingReplied).toHaveBeenCalledOnce()
    expect(h.replies()).toEqual([expect.objectContaining({
      routeKey: h.latestItem.decision.routeKey, summary: expect.stringContaining('3999 字'),
    })])
    expect(h.replies()[0].summary).toContain('停止')
    expect(h.mocks.recordWorkerReply).toHaveBeenCalledExactlyOnceWith(
      h.latestItem.decision.routeKey, PROGRESS_PARTS[0], expect.any(Number),
      { chatScopeKey: `chat:${h.bot.id}:${h.latestItem.msg.chatId}`, messageId: 'om_first' },
    )
  })

  it.each(['before', 'missing', 'blank', 'existing', 'ephemeral'] as const)(
    'retains the original cleanup decision when stopped without a receipt (%s)', async mode => {
      const h = await startStoppableQuestion('listener')
      Object.assign(h.acquired, { isNew: mode !== 'existing', disposeAfter: mode === 'ephemeral' })
      h.send.mockImplementationOnce(async () => {
        if (mode === 'before') await h.stop()
        throw CARD_REJECTED()
      }).mockImplementationOnce(async () => {
        await h.stop()
        return mode === 'blank' ? { messageId: '  ' } : {}
      })
      await h.settle(`${LONG_PROGRESS}\n\n${FAILED_NOTICE}`)
      expect(h.send).toHaveBeenCalledTimes(mode === 'before' ? 1 : 2)
      const disposable = mode !== 'existing'
      expect(await h.cleanup()).toEqual({ dispose: disposable, archive: disposable })
      expect(h.archiveSession).toHaveBeenCalledTimes(disposable ? 1 : 0)
      expect(h.mocks.markBindingReplied).not.toHaveBeenCalled()
      expect(h.replies()).toEqual([])
      expect(h.mocks.recordWorkerReply).not.toHaveBeenCalled()
    },
  )

  it.each(['refused', 'timeout', 'rate-limit'] as const)(
    'keeps the confirmed prefix when stop interrupts the next attempted post (%s)', async mode => {
      const h = await startStoppableQuestion('listener')
      h.send.mockRejectedValueOnce(CARD_REJECTED())
        .mockResolvedValueOnce({ messageId: 'om_first', rootId: 'om_first_root' })
        .mockImplementationOnce(async payload => {
          await h.stop()
          if (mode === 'rate-limit') {
            expect(payload.resolveRetryTarget?.()).toBeUndefined()
            throw new DOMException('Reply target cancelled', 'AbortError')
          }
          throw mode === 'timeout' ? new Error('network timeout') : CARD_REJECTED()
        })
      await h.settle(`${LONG_PROGRESS}\n\n${FAILED_NOTICE}`)
      expect(h.send).toHaveBeenCalledTimes(3)
      expect(await h.cleanup()).toEqual({ dispose: false, archive: false })
      expect(h.replies()).toHaveLength(1)
      expect(h.mocks.recordWorkerReply.mock.calls[0]?.[1]).toBe(PROGRESS_PARTS[0])
      expect(h.store.getBindingBySessionId(h.sessionId)?.hasReplied).toBe(true)
    },
  )

  it.each(['ephemeral', 'auto-close'] as const)('keeps the original %s cancellation policy after a receipt', async mode => {
    const h = await startStoppableQuestion('listener')
    const ephemeral = mode === 'ephemeral'
    Object.assign(h.acquired, { disposeAfter: ephemeral })
    Object.assign(h.latestItem.decision, { autoCloseAfterCompletion: !ephemeral })
    h.send.mockRejectedValueOnce(CARD_REJECTED()).mockImplementationOnce(async () => {
      await h.stop()
      return { messageId: 'om_progress' }
    })
    await h.settle(`${LONG_PROGRESS}\n\n${FAILED_NOTICE}`)
    expect(await h.cleanup()).toEqual({ dispose: ephemeral, archive: ephemeral })
    expect(h.archiveSession).toHaveBeenCalledTimes(ephemeral ? 1 : 0)
    expect(h.replies()).toHaveLength(1)
  })

  it.each([0, 1, 2])('accounts only confirmed posts when missing receipt %i before stop', async missing => {
    const h = await startStoppableQuestion('listener')
    let index = 0
    h.send.mockRejectedValueOnce(CARD_REJECTED()).mockImplementation(async () => {
      const part = index++
      if (part === 2) await h.stop()
      return part === missing ? {} : { messageId: `om_chunk_${part}`, rootId: 'om_progress_root' }
    })
    await h.settle(`${LONG_PROGRESS}\n\n${FAILED_NOTICE}`)
    expect(h.send).toHaveBeenCalledTimes(4)
    expect(await h.cleanup()).toEqual({ dispose: false, archive: false })
    expect(h.archiveSession).not.toHaveBeenCalled()
    expect(h.replies()).toHaveLength(1)
    expect(h.mocks.recordWorkerReply.mock.calls[0]?.[1]).toBe(PROGRESS_PARTS.filter((_, i) => i !== missing).join('\n\n'))
    expect(h.store.getBinding('cli_test:oc_team:om_progress_root')?.sessionId).toBe(h.sessionId)
  })

  it.each(['intermediate', 'standalone'] as const)('accounts for a stopped %s without a later reply', async phase => {
    const h = await startStoppableQuestion('listener')
    h.send.mockRejectedValueOnce(CARD_REJECTED()).mockImplementationOnce(async () => {
      await h.stop()
      return { messageId: 'om_first', rootId: 'om_first_root' }
    })
    const stream = questionStream(h)
    await stream.emit(`${LONG_PROGRESS}\n\n${FAILED_NOTICE}`, phase)
    await stream.settle()
    expect(h.send).toHaveBeenCalledTimes(2)
    expect(await h.cleanup()).toEqual({ dispose: false, archive: false })
    expect(h.archiveSession).not.toHaveBeenCalled()
    expect(h.replies()).toHaveLength(1)
    expect(h.mocks.recordWorkerReply.mock.calls[0]?.[1]).toBe(PROGRESS_PARTS[0])
    expect(h.latestItem.activeTurn.questionNoticeExecutionId).toBeUndefined()
  })
})

describe.each(['intermediate', 'standalone'] as const)('%s question post failures', phase => {
  it.each(['first', 'later'] as const)('retains only the unsent text after explicit refusal of the %s post', async when => {
    const h = await startQuestionTurn('failed', 'mention', 1)
    Object.assign(h.latestItem.decision, { useCard: true })
    const send = vi.mocked(h.transport.sendReply).mockRejectedValueOnce(CARD_REJECTED())
    if (when === 'later') send.mockResolvedValueOnce({ messageId: 'om_first' })
    send.mockRejectedValueOnce(Object.assign(new Error('invalid post'), { code: 230099 }))
    const stream = questionStream(h)
    await stream.emit([PROGRESS_PARTS[0], PROGRESS, FAILED_NOTICE].join('\n\n'), phase)
    expect(send).toHaveBeenCalledTimes(when === 'first' ? 2 : 3)
    await stream.emit(CONCLUSION, 'final')
    await stream.settle()
    const final = JSON.stringify(send.mock.calls.at(-1)![0].card)
    expect(final.includes('甲甲甲')).toBe(when === 'first')
    expect(final).toContain(PROGRESS)
    expect(final).toContain(CONCLUSION)
    expect(final.split(FAILED_NOTICE)).toHaveLength(2)
    expect(h.mocks.logger.warn).toHaveBeenCalledWith(expect.stringContaining('invalid post'))
  })

  it.each(['timeout', 'unknown', 'missing'] as const)('does not replay a post with uncertain delivery (%s)', async mode => {
    const h = await startQuestionTurn('failed', 'mention', 1)
    Object.assign(h.latestItem.decision, { useCard: true })
    let count = 0
    const wire = useRateLimitedTransport(h, () => {
      if (++count === 1) return INVALID_CARD
      if (count > 2) return ACCEPTED
      if (mode === 'timeout') throw Object.assign(new Error('network timeout'), { code: 'ETIMEDOUT' })
      if (mode === 'unknown') throw new Error('notice post unavailable')
      return { code: 0, data: {} }
    })
    const stream = questionStream(h)
    await stream.emit([PROGRESS_PARTS[0], PROGRESS, FAILED_NOTICE].join('\n\n'), phase)
    await stream.emit(CONCLUSION, 'final')
    await stream.settle()
    expect(wire.mock.calls[1]![0].data.msg_type).toBe('post')
    const final = wire.mock.calls.at(-1)![0].data.content
    expect(final).not.toContain('甲甲甲')
    expect(final.includes(PROGRESS)).toBe(mode !== 'missing')
    expect(final).toContain(CONCLUSION)
    expect(final.split(FAILED_NOTICE)).toHaveLength(mode !== 'missing' ? 2 : 1)
  })
})

it('does not retry ordinary tool progress when its first post is rejected', async () => {
  const h = await startQuestionTurn('delivered', 'mention', 1)
  Object.assign(h.latestItem.decision, { useCard: true })
  const send = vi.mocked(h.transport.sendReply).mockRejectedValueOnce(CARD_REJECTED()).mockRejectedValueOnce(CARD_REJECTED())
  const stream = questionStream(h)
  await stream.emit(PROGRESS, 'intermediate')
  await stream.emit(CONCLUSION, 'final')
  await stream.settle()
  const final = JSON.stringify(send.mock.calls.at(-1)![0].card)
  expect(final).toContain(CONCLUSION)
  expect(final).not.toContain(PROGRESS)
})

describe('question notices on rich-text fallback', () => {
  describe.each(['intermediate', 'standalone'] as const)('%s receipts', phase => {
    it.each(['first', 'middle', 'notice', 'all', 'none'] as const)(
      'uses only the notice receipt when missing %s acknowledgements', async missing => {
        const h = await startQuestionTurn('failed', 'mention', 1)
        Object.assign(h.latestItem.decision, { useCard: true })
        const send = vi.mocked(h.transport.sendReply)
        let index = 0
        send.mockRejectedValueOnce(CARD_REJECTED()).mockImplementation(async () => {
          const part = ['first', 'middle', 'last', 'notice'][index++]
          if (missing === 'all' || missing === part) return {}
          return { messageId: `om_part_${index}`, rootId: 'om_fallback_root' }
        })
        const stream = questionStream(h)
        await stream.emit(`${LONG_PROGRESS}\n\n${FAILED_NOTICE}`, phase)
        const posts = send.mock.calls.slice(1).map(([payload]) => payload)
        expect(posts.map(p => p.text)).toEqual([...PROGRESS_PARTS, FAILED_NOTICE])
        expect(JSON.stringify(posts.at(-1)?.post)).toContain(FAILED_NOTICE)
        const root = missing === 'all' || missing === 'first' ? h.latestItem.msg.messageId : 'om_fallback_root'
        expect(posts.slice(1).every(p => p.replyToMessageId === root)).toBe(true)
        await stream.emit(CONCLUSION, 'final')
        await stream.settle()
        expect(send).toHaveBeenCalledTimes(6)
        const final = JSON.stringify(send.mock.calls[5]![0].card)
        expect(final).toContain(CONCLUSION)
        expect(final.includes(FAILED_NOTICE)).toBe(missing === 'notice' || missing === 'all')
      },
    )
  })

  describe.each(['intermediate', 'standalone', 'final'] as const)('%s delivery', phase => {
    it.each([
      ['card', 'arrived'], ['card', 'failed'], ['post', 'arrived'], ['post', 'failed'],
    ] as const)('updates only the unsent notice during the %s request (%s)', async (when, status) => {
      const h = await startQuestionTurn('unconfirmed', 'mention', 2)
      Object.assign(h.latestItem.decision, { useCard: true })
      Object.assign(h.bot, { dshSessionLinkInCard: true })
      const progress = when === 'card' ? [PROGRESS, `> ${UNCONFIRMED_NOTICE}`].join('\n') : LONG_PROGRESS
      const send = vi.mocked(h.transport.sendReply)
      let changed = false
      send.mockImplementation(async payload => {
        if (!changed && (when === 'card' ? payload.card : payload.post)) {
          changed = true
          if (status === 'failed') h.receipt.reject(new Error('offline'))
          else h.receipt.resolve({ messageId: 'om_delayed' })
          await vi.advanceTimersByTimeAsync(0)
        }
        if (payload.card) throw CARD_REJECTED()
        return { messageId: 'om_progress', rootId: 'om_first_root' }
      })
      const stream = questionStream(h)
      await stream.emit(`${progress}\n\n${UNCONFIRMED_NOTICE}`, phase)
      await stream.settle()
      const posts = send.mock.calls.slice(1).map(([payload]) => payload)
      const expected = status === 'failed' ? `${progress}\n\n${FAILED_NOTICE}` : progress
      expect(posts.map(p => p.text).join('\n\n')).toBe(expected)
      expect(posts.every(p => p.post && p.text?.trim())).toBe(true)
      const wire = JSON.stringify(posts.map(p => p.post))
      expect(wire.split(UNCONFIRMED_NOTICE)).toHaveLength(when === 'card' ? 2 : 1)
      expect(wire.split(FAILED_NOTICE)).toHaveLength(status === 'failed' ? 2 : 1)
      if (phase === 'final') {
        expect(wire.split('/sessions/sess_1')).toHaveLength(2)
        expect(h.mocks.recordWorkerReply).toHaveBeenCalledWith(expect.any(String), expected, expect.any(Number), expect.anything())
        expect(h.mocks.recordEvent).toHaveBeenCalledWith(expect.objectContaining({
          kind: 'reply', summary: expect.stringContaining(`已回复 ${expected.length} 字`),
        }))
      }
    })
  })

  it.each([
    ['mixed', 'standalone'], ['separate', 'standalone'],
    ['mixed', 'intermediate'], ['separate', 'intermediate'],
  ] as const)('only retries the unsent suffix when the %s %s notice post throws', async (mode, phase) => {
    const h = await startQuestionTurn('failed', 'mention', 1)
    Object.assign(h.latestItem.decision, { useCard: true })
    const send = vi.mocked(h.transport.sendReply)
    send.mockRejectedValueOnce(CARD_REJECTED())
      .mockResolvedValueOnce({ messageId: 'om_progress', rootId: 'om_first_root' })
      .mockRejectedValueOnce(Object.assign(new Error('notice post unavailable'), { code: 230099 }))
    const stream = questionStream(h)
    const tail = mode === 'mixed' ? [PROGRESS, FAILED_NOTICE] : [FAILED_NOTICE]
    await stream.emit([PROGRESS_PARTS[0], ...tail].join('\n\n'), phase)
    await stream.emit(CONCLUSION, 'final')
    await stream.settle()
    expect(send).toHaveBeenCalledTimes(4)
    const final = JSON.stringify(send.mock.calls[3]![0].card)
    expect(final).not.toContain('甲甲甲')
    expect(final).toContain(CONCLUSION)
    expect(final).toContain(FAILED_NOTICE)
    if (mode === 'mixed') expect(final).toContain(PROGRESS)
  })

  it('keeps a quoted notice when a delayed receipt arrives before a mixed final chunk', async () => {
    const h = await startQuestionTurn('unconfirmed', 'mention', 2)
    Object.assign(h.latestItem.decision, { useCard: true })
    const send = vi.mocked(h.transport.sendReply)
    send.mockRejectedValueOnce(CARD_REJECTED()).mockImplementationOnce(async () => {
      h.receipt.resolve({ messageId: 'om_delayed' })
      await vi.advanceTimersByTimeAsync(0)
      return { messageId: 'om_progress', rootId: 'om_first_root' }
    })
    const tail = [PROGRESS, '~~~', UNCONFIRMED_NOTICE, '~~~', CONCLUSION].join('\n')
    await h.settle([PROGRESS_PARTS[0], tail, UNCONFIRMED_NOTICE].join('\n\n'))
    expect(send).toHaveBeenCalledTimes(3)
    expect(send.mock.calls[2]![0]).toMatchObject({ text: tail, replyToMessageId: 'om_first_root' })
    expect(JSON.stringify(send.mock.calls[2]![0].post).split(UNCONFIRMED_NOTICE)).toHaveLength(2)
  })

  it.each(['intermediate', 'final'] as const)('skips a stale notice-only %s without a phantom delivery', async phase => {
    const h = await startQuestionTurn('unconfirmed', 'mention', 1)
    Object.assign(h.latestItem.decision, { useCard: true })
    const send = vi.mocked(h.transport.sendReply)
    send.mockImplementationOnce(async () => {
      h.receipt.resolve({ messageId: 'om_delayed' })
      await vi.advanceTimersByTimeAsync(0)
      throw CARD_REJECTED()
    })
    const stream = questionStream(h)
    await stream.emit(UNCONFIRMED_NOTICE, phase)
    await stream.settle()
    expect(send).toHaveBeenCalledTimes(1)
    expect(h.latestItem.activeTurn.intermediateSentCount).toBe(0)
    expect(h.mocks.recordWorkerReply).not.toHaveBeenCalled()
    expect(h.mocks.recordEvent).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'reply', summary: expect.stringContaining('提问卡片已送达，等待回答'),
    }))
  })

  it.each(['recall', 'stop', 'next-execution'])('does not replay the notice after %s during card rejection', async mode => {
    const h = await startQuestionTurn('failed', 'mention', 1)
    Object.assign(h.latestItem.decision, { useCard: true })
    const send = vi.mocked(h.transport.sendReply)
    send.mockImplementationOnce(async () => {
      if (mode === 'recall') h.latestItem.activeTurn.cancelledByRecall = true
      else if (mode === 'stop') h.latestItem.activeTurn.cancelledByUser = true
      else onTestFinished(h.registry.registerExecutingTurnContext(h.sessionId, {
        ...h.envelope.executingTurnCtx, executionId: 'next',
      }))
      throw CARD_REJECTED()
    })
    await h.settle('')
    expect(send).toHaveBeenCalledTimes(1)
    expect(h.mocks.recordWorkerReply).not.toHaveBeenCalled()
    expect(h.mocks.recordEvent).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'reply' }))
  })
})

describe('question guidance across process messages and final settlement', () => {
  it.each(['single', 'batch', 'steer', 'error'] as const)('uses the receipt at bubble closure (%s)', async mode => {
    const h = await startQuestionTurn('unconfirmed', 'mention', mode === 'batch' ? 2 : 1)
    if (mode === 'steer') h.registry.taintExecutingTurnForSteer(h.sessionId, h.latestItem.msg)
    const stream = questionStream(h)
    expect(h.expired.message).toContain(UNCONFIRMED_NOTICE)
    await stream.emit(`${PROGRESS}\n\n${UNCONFIRMED_NOTICE}`, 'final')
    h.finish.mockImplementationOnce(async () => {
      if (mode === 'error') h.receipt.reject(new Error('offline'))
      else h.receipt.resolve({ messageId: 'om_delayed' })
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(await stream.settle()).toEqual([mode === 'error' ? `${PROGRESS}\n\n${FAILED_NOTICE}` : PROGRESS])
  })

  it.each(['arrived', 'failed', 'stopped'])('rechecks the card after resolving the model footer (%s)', async mode => {
    const h = await startQuestionTurn('unconfirmed', 'mention', 1)
    Object.assign(h.bot, { replyFooterEnabled: true, replyFooterModel: true })
    const resolveAgentLaunch = vi.fn(async () => {
      if (mode === 'stopped') h.latestItem.activeTurn.cancelledByUser = true
      else if (mode === 'failed') h.receipt.reject(new Error('offline'))
      else h.receipt.resolve({ messageId: 'om_delayed' })
      await vi.advanceTimersByTimeAsync(0)
      return { model: 'test-model', provider: 'test' }
    })
    Object.assign(h.host.runtimes, { resolveAgentLaunch })
    const sent = await h.settle(`${PROGRESS}\n\n${UNCONFIRMED_NOTICE}`)
    expect(resolveAgentLaunch).toHaveBeenCalledOnce()
    expect(sent).toEqual(mode === 'stopped' ? [] : [mode === 'failed' ? `${PROGRESS}\n\n${FAILED_NOTICE}` : PROGRESS])
  })

  it.each([true, false])('requires a receipt on the last notice chunk before suppressing the final notice (%s)', async ack => {
    const h = await startQuestionTurn('failed', 'mention', 1)
    Object.assign(h.latestItem.decision, { useCard: true })
    const send = vi.mocked(h.transport.sendReply)
    send.mockRejectedValueOnce(CARD_REJECTED())
      .mockResolvedValueOnce({ messageId: 'om_first' })
      .mockResolvedValueOnce(ack ? { messageId: 'om_last' } : {})
    const stream = questionStream(h)
    await stream.emit(`${'x'.repeat(11999)}\n\n${FAILED_NOTICE}`, 'intermediate')
    expect(send).toHaveBeenCalledTimes(3)
    expect(send.mock.calls[2]![0].text).toBe(FAILED_NOTICE)
    await stream.settle()
    expect(send).toHaveBeenCalledTimes(ack ? 3 : 4)
    if (!ack) expect(JSON.stringify(send.mock.calls.at(-1)![0].card)).toContain(FAILED_NOTICE)
  })

  it('counts the late card alone when the whole reply was its stale notice', async () => {
    const h = await startQuestionTurn('unconfirmed', 'mention', 1)
    h.receipt.resolve({ messageId: 'om_delayed' })
    await vi.advanceTimersByTimeAsync(0)
    expect(await h.settle(UNCONFIRMED_NOTICE)).toEqual([])
  })

  it.each(['standalone', 'intermediate'] as const)('keeps only the acknowledged %s notice across later text', async kind => {
    const h = await startQuestionTurn('failed', 'active-thread', 2)
    const stream = questionStream(h)
    await stream.emit(`${PROGRESS}\n\n${FAILED_NOTICE}`, kind)
    await stream.emit(FAILED_NOTICE, 'intermediate')
    await stream.emit(`${CONCLUSION}\n\n${FAILED_NOTICE}`, 'final')
    expect(await stream.settle()).toEqual([`${PROGRESS}\n\n${FAILED_NOTICE}`, CONCLUSION])
  })

  it('does not repeat an acknowledged notice when the card later fails and the final reply is empty', async () => {
    const h = await startQuestionTurn('unconfirmed', 'mention', 1)
    const stream = questionStream(h)
    await stream.emit(UNCONFIRMED_NOTICE, 'standalone')
    h.receipt.reject(new Error('offline'))
    await vi.advanceTimersByTimeAsync(0)
    expect(await stream.settle()).toEqual([UNCONFIRMED_NOTICE])
  })

  it('keeps explicit silence and cancels staged handoff after an acknowledged notice', async () => {
    const h = await startQuestionTurn('failed', 'active-thread', 2)
    const stream = questionStream(h)
    await stream.emit(FAILED_NOTICE, 'intermediate')
    h.latestItem.activeTurn.pendingHandoff = { summary: '无需续接' } as never
    expect(h.registry.markSessionTurnSilent(h.sessionId).allowSilent).toBe(true)
    expect(await h.settle('不应发送的正文')).toEqual([FAILED_NOTICE])
    expect(h.mocks.dispatchStagedHandoff).not.toHaveBeenCalled()
    expect(h.latestItem.activeTurn.pendingHandoff).toBeUndefined()
  })

  it('does not consume a notice from a card whose tool never reported uncertainty', async () => {
    const h = await startQuestionTurn('delivered', 'mention', 1)
    const example = `故障复盘中的原始提示如下。\n${UNCONFIRMED_NOTICE}`
    expect(await h.settle(example)).toEqual([example])
  })

  it('updates duplicated stale guidance before process delivery and keeps the other text', async () => {
    const h = await startQuestionTurn('unconfirmed', 'mention', 1)
    const stream = questionStream(h)
    h.receipt.reject(new Error('offline'))
    await vi.advanceTimersByTimeAsync(0)
    await stream.emit([PROGRESS, UNCONFIRMED_NOTICE, FAILED_NOTICE].join('\n\n'), 'intermediate')
    await stream.emit(CONCLUSION, 'final')
    expect(await stream.settle()).toEqual([`${PROGRESS}\n\n${FAILED_NOTICE}`, CONCLUSION])
  })

  it.each(['unrelated', 'suppressed', 'error', 'standalone-error', 'missing', 'blank'] as const)(
    'retains the final notice after an unacknowledged or unrelated step (%s)', async mode => {
      const h = await startQuestionTurn('failed', 'active-thread', 2)
      const send = vi.mocked(h.transport.sendReply)
      if (mode === 'error' || mode === 'standalone-error') send.mockRejectedValueOnce(new Error('offline'))
      if (mode === 'missing') send.mockResolvedValueOnce({})
      if (mode === 'blank') send.mockResolvedValueOnce({ messageId: '  ' })
      const stream = questionStream(h, () => mode === 'suppressed')
      const text = mode === 'unrelated' ? PROGRESS : `${PROGRESS}\n\n${FAILED_NOTICE}`
      await stream.emit(text, mode === 'standalone-error' ? 'standalone' : 'intermediate')
      const messages = await stream.settle()
      // Both errors are raised before the transport invokes the SDK.
      expect(messages.at(-1)).toBe(mode === 'error' || mode === 'standalone-error' ? text : FAILED_NOTICE)
      expect(messages).toHaveLength(mode === 'suppressed' ? 1 : 2)
      if (mode === 'unrelated') expect(messages[0]).toBe(PROGRESS)
    },
  )

  it('preserves quoted text, examples and explanations without treating them as delivered guidance', async () => {
    const h = await startQuestionTurn('failed', 'mention', 1)
    const stream = questionStream(h)
    const quote = [`> ${FAILED_NOTICE}`, '~~~', FAILED_NOTICE, '~~~', `旧版提示为「${FAILED_NOTICE}」`].join('\n')
    await stream.emit(quote, 'intermediate')
    await stream.emit(`${CONCLUSION}\n\n${quote}`, 'final')
    expect(await stream.settle()).toEqual([quote, `${CONCLUSION}\n\n${quote}\n\n${FAILED_NOTICE}`])
  })

  it('leaves identical text untouched when the pending card belongs to a previous execution', async () => {
    const h = await startQuestionTurn('unconfirmed', 'mention', 1)
    h.receipt.resolve({ messageId: 'om_delayed' })
    await vi.advanceTimersByTimeAsync(0)
    const next = { ...h.envelope.executingTurnCtx, executionId: 'next' }
    onTestFinished(h.registry.registerExecutingTurnContext(h.sessionId, next))
    expect(await h.settle(UNCONFIRMED_NOTICE)).toEqual([UNCONFIRMED_NOTICE])
  })
})

describe.each([
  ['failed', FAILED_NOTICE],
  ['unconfirmed', UNCONFIRMED_NOTICE],
] as const)('pending question with %s delivery', (delivery, notice) => {
  it.each([
    ['mention', 2, ''],
    ['active-thread', 2, '<no_reply/>'],
    ['mention', 1, '检查已完成，仍有风险。'],
    ['active-thread', 2, '检查已完成，仍有风险。'],
  ] as const)('includes the console path once on %s with %i inputs and "%s"', async (trigger, size, body) => {
    const h = await startQuestionTurn(delivery, trigger, size)
    const visible = normalizeReplyText(body, { allowSilentSentinel: true })
    expect(await h.settle(body)).toEqual([visible ? `${visible}\n\n${notice}` : notice])
    expect(h.finish).toHaveBeenCalledExactlyOnceWith('done', {})
    expect(h.mocks.recordEvent).toHaveBeenCalledWith(expect.objectContaining({ kind: 'reply' }))
  })

  it.each(['', '已经核对配置。'])('retains guidance after a mid-turn supplement with "%s"', async body => {
    const h = await startQuestionTurn(delivery, 'mention', 1)
    h.registry.taintExecutingTurnForSteer(h.sessionId, h.latestItem.msg)
    expect(await h.settle(body)).toEqual([body ? `${body}\n\n${notice}` : notice])
  })

  it('does not repeat an existing notice alongside progress', async () => {
    const h = await startQuestionTurn(delivery, 'mention', 1)
    const body = `检查已完成。\n\n${notice}`
    expect(await h.settle(body)).toEqual([body])
  })

  it('does not attach a stale notice or prevent ordinary silence in a later execution', async () => {
    const h = await startQuestionTurn(delivery, 'active-thread', 2)
    const next = { ...h.envelope.executingTurnCtx, executionId: 'next' }
    const unregister = h.registry.registerExecutingTurnContext(h.sessionId, next)
    onTestFinished(unregister)
    expect(await h.settle('')).toEqual([])
    expect(h.finish).toHaveBeenCalledWith('silent', { notice: '已核查，无需回复' })
  })

  it('only sends the required notice when the model explicitly silences its own text', async () => {
    const h = await startQuestionTurn(delivery, 'active-thread', 2)
    h.latestItem.activeTurn.pendingHandoff = { summary: '无需续接' } as never
    expect(h.registry.markSessionTurnSilent(h.sessionId).allowSilent).toBe(true)
    expect(await h.settle('不应发送的正文')).toEqual([notice])
    expect(h.finish).toHaveBeenCalledExactlyOnceWith('done', {})
    expect(h.mocks.dispatchStagedHandoff).not.toHaveBeenCalled()
    expect(h.latestItem.activeTurn.pendingHandoff).toBeUndefined()
  })

  it('does not redirect a recalled question to a surviving input', async () => {
    const h = await startQuestionTurn(delivery, 'mention', 2)
    h.latestItem.activeTurn.cancelledByRecall = true
    expect(await h.settle('其他任务的结果')).toEqual(['其他任务的结果'])
  })

  it('does not deliver the notice after an explicit stop', async () => {
    const h = await startQuestionTurn(delivery, 'mention', 2)
    h.latestItem.activeTurn.cancelledByUser = true
    expect(await h.settle('')).toEqual([])
  })
})

it('uses a receipt arriving during bubble closure before deciding whether to append guidance', async () => {
  const h = await startQuestionTurn('unconfirmed', 'active-thread', 2)
  h.finish.mockImplementationOnce(async () => {
    h.receipt.resolve({ messageId: 'om_delayed' })
    await vi.advanceTimersByTimeAsync(0)
  })
  expect(await h.settle('保留实际进展')).toEqual(['保留实际进展'])
})

it.each(['batch', 'steer'])('does not suppress the normal mention fallback on a delivered %s', async mode => {
  const h = await startQuestionTurn('delivered', 'mention', mode === 'batch' ? 2 : 1)
  if (mode === 'steer') h.registry.taintExecutingTurnForSteer(h.sessionId, h.latestItem.msg)
  expect(await h.settle('<no_reply/>')).toEqual([UNEXPECTED_SILENT_SENTINEL_FALLBACK])
})

describe('task outcomes after reply and handoff settlement', () => {
  function turn(trigger: AgentDecision['trigger'] = 'mention') {
    const h = createHarness()
    const item = h.makeItem({ trigger, allowSilentEmptyReply: trigger === 'listener' })
    const execution: TopicExecution = {
      topic: { chatId: item.msg.chatId, topicAnchor: item.msg.messageId },
      isLive: () => true, outcome: 'stopped', finish: vi.fn(async () => {}),
    }
    item.activeTurn.topicExecution = execution
    item.activeTurn.sessionId = 'sess_1'
    const envelope = assembleBatchExecutionEnvelope({
      bot: makeBot(), latestItem: item, batchItems: [item], effectiveDecision: item.decision,
    })
    const unregister = h.registry.registerExecutingTurnContext('sess_1', { ...envelope.executingTurnCtx, executionId: 'current' })
    onTestFinished(unregister)
    const recordReplyDelivery = vi.fn(async () => undefined)
    Object.assign(h.host, { topics: { beginExecution: () => execution, recordReplyDelivery, resolveFooterTopicTitle: () => undefined } })
    const settle = (replyText = '最终结论') => h.delivery.settleBatchReply({
      bot: makeBot(), transport: h.transport, groupConfig: undefined, acquired: makeAcquired(),
      batchItems: [item], effectiveDecision: item.decision, startedMs: Date.now(), replyText,
    })
    const recover = (replyText = '最终结论', missedIntermediates?: string[]) =>
      deliverRecoveredCompletedTurn(h.host, h.hydrator, {
        bot: makeBot({ receivedReactionEmoji: 'NONE' }), transport: h.transport, turn: item.activeTurn, replyText, missedIntermediates,
        groupConfig: undefined, silencedByTool: false, fromHotReload: true,
      })
    return { ...h, item, execution, settle, recover, recordReplyDelivery, send: vi.mocked(h.transport.sendReply) }
  }

  const staged = { targetOpenId: 'ou_peer', targetName: 'Peer', summary: '复核', mode: 'feishu', stagedAtMs: Date.now() } as const
  describe.each(['settle', 'recover'] as const)('%s', path => {
    it.each(['mention', 'listener'] as const)('counts a confirmed %s answer as delivered', async trigger => {
      const t = turn(trigger)
      await t[path]()
      expect(t.execution.outcome).toBe('delivered')
    })
    it.each(['silent', 'fallback', 'progress'] as const)('does not complete a %s turn', async kind => {
      const t = turn(kind === 'silent' ? 'listener' : 'mention')
      if (kind === 'progress') t.item.activeTurn.intermediateSentCount = 1
      await t[path](kind === 'progress' ? '' : '<no_reply/>')
      expect(t.execution.outcome).toBe('silent')
    })
    it.each(['missing', 'wrong group', 'timeout'] as const)('rejects a %s receipt', async kind => {
      const t = turn()
      if (kind === 'timeout') t.send.mockRejectedValueOnce(new Error('timeout'))
      else t.send.mockResolvedValueOnce(kind === 'missing' ? {} : { chatId: 'oc_other', messageId: 'om_elsewhere' })
      await t[path]()
      expect(t.execution.outcome).toBe('unconfirmed')
      expect(t.recordReplyDelivery).not.toHaveBeenCalled()
    })
    it.each([true, false])('waits for staged handoff (accepted = %s)', async accepted => {
      const t = turn()
      t.item.activeTurn.pendingHandoff = { ...staged, files: [], artifacts: [] }
      const request = Promise.withResolvers<void>()
      const started = Promise.withResolvers<void>()
      t.mocks.dispatchStagedHandoff.mockImplementationOnce(() => { started.resolve(); return request.promise })
      const sending = t[path]()
      await Promise.race([started.promise, sending])
      expect(t.mocks.dispatchStagedHandoff).toHaveBeenCalledOnce()
      expect(t.execution.outcome).not.toBe('delivered')
      if (accepted) request.resolve()
      else request.reject(new Error('rejected'))
      await sending
      expect(t.execution.outcome).toBe(accepted ? 'handoff' : 'failed')
    })
    it.each(['handoff', 'failed', 'unconfirmed'] as const)('preserves %s for an immediate dispatch across restart', async state => {
      const t = turn()
      Object.assign(t.item.msg, { immediateHandoff: state })
      await t[path]()
      expect(t.execution.outcome).toBe(state)
      expect(t.mocks.dispatchStagedHandoff).not.toHaveBeenCalled()
    })
  })

  it.each(['handoff', 'failed'] as const)('binds late immediate %s to the sending turn only', async result => {
    const t = turn()
    const finish = beginImmediateHandoff(t.registry, 'sess_1')
    const snapshot = () => vi.mocked(t.host.store.upsertPendingTurn).mock.calls.at(-1)?.[0].inboundMsg
    expect(snapshot()?.immediateHandoff).toBe('unconfirmed')
    const answering = t.settle()
    await vi.waitFor(() => expect(t.send).toHaveBeenCalledOnce())
    expect(t.execution.outcome).not.toBe('delivered')

    const queued = t.makeItem({ messageId: 'om_queued' })
    queued.activeTurn.topicExecution = { ...t.execution, outcome: 'stopped' }
    const next = assembleBatchExecutionEnvelope({
      bot: makeBot(), latestItem: queued, batchItems: [queued], effectiveDecision: queued.decision,
    })
    const leave = t.registry.registerExecutingTurnContext('sess_1', next.executingTurnCtx)
    onTestFinished(leave)
    finish(result)
    await answering
    expect(t.execution.outcome).toBe(result)
    expect(queued.activeTurn.topicExecution.outcome).toBe('stopped')
    expect(snapshot()?.messageId).toBe(queued.msg.messageId)
    expect(snapshot()?.immediateHandoff).toBeUndefined()
  })

  it('retains a successful immediate handoff if the same turn also has a failed dispatch', async () => {
    const t = turn()
    const first = beginImmediateHandoff(t.registry, 'sess_1')
    const second = beginImmediateHandoff(t.registry, 'sess_1')
    first('handoff')
    second('failed')
    const snapshots = vi.mocked(t.host.store.upsertPendingTurn).mock.calls
    expect(snapshots.at(-1)![0].inboundMsg?.immediateHandoff).toBe('handoff')
    await t.settle()
    expect(t.execution.outcome).toBe('handoff')
  })

  it.each(['shutdown', 'timeout'] as const)('bounds the immediate receipt wait on %s', async reason => {
    vi.useFakeTimers()
    onTestFinished(() => vi.useRealTimers())
    const t = turn()
    const controller = new AbortController()
    Object.assign(t.host, { shutdownSignal: controller.signal })
    const finish = beginImmediateHandoff(t.registry, 'sess_1')
    const answering = t.settle()
    await vi.advanceTimersByTimeAsync(1)
    expect(t.send).toHaveBeenCalledOnce()
    if (reason === 'shutdown') controller.abort()
    else await vi.advanceTimersByTimeAsync(10_000)
    await answering
    expect(t.execution.outcome).toBe('unconfirmed')
    expect(vi.getTimerCount()).toBe(0)
    finish('handoff')
    expect(t.execution.outcome).toBe('unconfirmed')
  })

  it.each(['rejected', 'accepted', 'new question'] as const)('settles local admission on %s', async successor => {
    const dir = mkdtempSync(join(tmpdir(), 'wm-local-admission-'))
    const store = new LarkBridgeStore(dir)
    const { host, transport } = createHarness()
    const bot = store.upsertBot({ ...makeBot(), defaultWorkingDir: dir })
    const topics = new TopicService({ ctx: host.ctx, store, getTransport: () => undefined })
    onTestFinished(() => { topics.dispose(); store.close(); rmSync(dir, { recursive: true, force: true }) })
    Object.assign(host, { topics, store })
    vi.mocked(host.connections.isActiveTransport).mockReturnValue(false)
    const pipeline = new InboundPipeline(host)
    const now = Date.now()
    const source = makeMsg({ botId: bot.id, larkAppId: bot.larkAppId, rootId: 'om_root', threadId: 'omt_thread', createTimeMs: now })
    const sending = topics.beginExecution({ msg: source, startedAtMs: now, sessionMode: 'thread' })!
    sending.outcome = 'handoff'
    const handoff = {
      ...source, messageId: 'local_handoff', botId: 'peer', larkAppId: 'cli_peer', senderType: 'bot' as const,
      createTimeMs: now + 1, localBusSynthetic: true,
    }
    const receiving = pipeline.handleInbound('peer', transport, handoff)
    const next = successor !== 'rejected' && topics.beginExecution({
      msg: successor === 'accepted' ? handoff : { ...source, messageId: 'om_followup', createTimeMs: now + 2 },
      startedAtMs: successor === 'accepted' ? now : now + 2, sessionMode: 'thread',
    })
    await sending.finish()
    await receiving
    if (next) {
      next.outcome = 'delivered'
      await next.finish()
    }
    expect(store.topicRepo.getTopic(source.chatId, 'om_root')).toMatchObject(successor !== 'rejected'
      ? { status: 'done', statusReason: 'auto_done' }
      : { status: 'failed', statusReason: 'failed' })
  })

  it.each(['user', 'disabled', 'error'] as const)('retains the actual %s outcome after a failure notice', async kind => {
    const t = turn()
    await t.delivery.handleBatchFailure({
      bot: makeBot(), transport: t.transport, msg: t.item.msg, decision: t.item.decision,
      activeTurn: t.item.activeTurn, batchItems: [t.item], acquiredRef: makeAcquired(), trackedSessionId: 'sess_1',
      err: kind === 'error' ? new Error('failed') : new TurnAbortedError(kind, kind),
    })
    expect(t.execution.outcome).toBe(kind === 'error' ? 'failed' : 'interrupted')
  })
  it('rejects incomplete recovery even when the last post is acknowledged', async () => {
    const t = turn()
    t.send.mockResolvedValueOnce({}).mockResolvedValueOnce({ messageId: 'om_final' })
    await t.recover('最终答复', ['阶段输出'])
    expect(t.execution.outcome).toBe('unconfirmed')
  })
  it('does not count a pending question or its fallback guidance as the final answer', async () => {
    const t = turn()
    Object.assign(t.host, { pendingQuestionForTurn: () => ({
      delivered: false, executionId: 'current', notice: '请在工作台回答', canSkipEmptyReply: false,
    }) })
    await t.settle('')
    expect(t.execution.outcome).toBe('stopped')
  })
})

describe('ordinary final reply receipts', () => {
  function batch() {
    const h = createHarness()
    const recipient = h.makeItem({ messageId: 'source', traceId: 'trace_source' })
    recipient.activeTurn.topicExecution = {
      topic: { chatId: recipient.msg.chatId, topicAnchor: recipient.msg.messageId },
      isLive: () => true, outcome: 'stopped', finish: vi.fn(async () => {}),
    }
    const tail = h.makeItem({ messageId: 'withdrawn', traceId: 'trace_tail' })
    Object.assign(tail.msg, { senderOpenId: 'other' })
    tail.activeTurn.cancelledByRecall = true
    const batchItems = [recipient, tail]
    for (const item of batchItems) {
      item.activeTurn.pendingHandoff = { targetPeer: { botId: 'peer' }, summary: 'next' } as never
    }
    const settle = () => h.delivery.settleBatchReply({
      bot: makeBot(), transport: h.transport, groupConfig: undefined, acquired: makeAcquired(),
      batchItems, effectiveDecision: makeDecision({ useCard: true, model: 'demo-model' }),
      replyText: LONG_PROGRESS, startedMs: Date.now() - 500, queueWaitMs: 20, execMs: 325,
    })
    return { ...h, recipient, batchItems, settle, send: vi.mocked(h.transport.sendReply) }
  }

  it.each(['rejected', 'timeout', 'missing'] as const)(
    'settles concurrent calls once after an acknowledged post and a %s post', async mode => {
      const h = batch()
      h.send.mockRejectedValueOnce(CARD_REJECTED()).mockResolvedValueOnce({ messageId: 'first' })
        .mockImplementationOnce(async () => {
          // A second settler arrives while the next part is still in flight.
          await h.settle()
          if (mode === 'missing') return {}
          throw mode === 'rejected' ? CARD_REJECTED() : Error('private-diagnostic')
        })
      await h.settle()
      expect(h.send).toHaveBeenCalledTimes(3)
      expect(h.recipient.activeTurn.topicExecution?.outcome).toBe(mode === 'rejected' ? 'failed' : 'unconfirmed')
      expect(h.send.mock.calls[0]![0].replyToMessageId).toBe('source')
      expect(h.send.mock.calls[2]![0].replyToMessageId).toBe('first')
      const events = h.mocks.recordEvent.mock.calls.map(([event]) => event)
      expect(events.map(e => e.kind)).toEqual(['lifecycle', 'error'])
      expect(events[1]).toMatchObject({
        traceId: 'trace_source', sessionId: 'sess_1', summary: expect.stringContaining('部分送达，已确认 1 段'),
      })
      expect(events[1].summary).toContain(mode === 'rejected' ? '发送失败' : '回执未知')
      expect(events[1].durationMs).toBeGreaterThanOrEqual(500)
      expect(h.mocks.recordMetric).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        kind: 'error', errorCode: 'delivery_error', errorSummary: events[1].summary, model: 'demo-model',
        latencyMs: events[1].durationMs, queueWaitMs: 20, execMs: 325, senderId: h.recipient.msg.senderOpenId,
      }))
      expect(h.mocks.markBindingReplied).not.toHaveBeenCalled()
      expect(h.mocks.recordWorkerReply).not.toHaveBeenCalled()
      expect(h.mocks.dispatchStagedHandoff).not.toHaveBeenCalled()
      for (const item of h.batchItems) expect(item.activeTurn.pendingHandoff).toBeUndefined()
      expect(h.registry.countActiveUnsettled()).toBe(0)
      expect(h.host.store.deletePendingTurn).toHaveBeenCalledTimes(2)
    },
  )

  it.each(['stop', 'recall', 'disable'])('does not fall back after %s while the card is in flight', async mode => {
    const h = batch()
    let retryTarget: string | undefined = 'sentinel'
    h.send.mockImplementationOnce(async options => {
      if (mode === 'disable') h.setBot(undefined)
      else h.recipient.cancelController.abort(mode === 'stop' ? new TurnAbortedError('user', 'stop') : undefined)
      retryTarget = options.resolveRetryTarget!()
      throw CARD_REJECTED()
    })
    await h.settle()
    expect(retryTarget).toBeUndefined()
    expect(h.send).toHaveBeenCalledOnce()
    expect(h.mocks.recordEvent.mock.calls.map(([e]) => e.kind)).toEqual(['lifecycle', 'lifecycle'])
    expect(h.mocks.recordMetric).not.toHaveBeenCalled()
    expect(h.mocks.markBindingReplied).not.toHaveBeenCalled()
    expect(h.mocks.dispatchStagedHandoff).not.toHaveBeenCalled()
    expect(h.registry.countActiveUnsettled()).toBe(0)
  })

  it('checks cancellation again between claiming the batch and sending the first card', async () => {
    const h = batch()
    vi.spyOn(h.host, 'sessionWebUrl').mockImplementationOnce(() => {
      h.recipient.cancelController.abort(new TurnAbortedError('user', 'stop'))
      return 'https://example.org/session'
    })
    await h.settle()
    expect(h.send).not.toHaveBeenCalled()
    expect(h.mocks.recordMetric).not.toHaveBeenCalled()
    expect(h.mocks.dispatchStagedHandoff).not.toHaveBeenCalled()
    expect(h.mocks.recordEvent.mock.calls.map(([event]) => event.kind)).toEqual(['lifecycle', 'lifecycle'])
  })

  it('never treats a local retry target lookup failure as a rejected card', async () => {
    const h = batch()
    const storage = Object.assign(Error('lookup failed'), { code: 230099 })
    h.send.mockImplementationOnce(async options => {
      options.onAttemptState?.('attempted')
      options.onAttemptState?.('rejected')
      vi.mocked(h.host.store.getBot).mockImplementationOnce(() => { throw storage })
      options.resolveRetryTarget!()
      throw Error('expected the lookup to fail')
    })
    await expect(h.settle()).rejects.toBe(storage)
    expect(h.send).toHaveBeenCalledOnce()
    expect(h.mocks.recordMetric).not.toHaveBeenCalled()
    expect(h.mocks.dispatchStagedHandoff).not.toHaveBeenCalled()
  })

  it.each(['before', 'after', 'audit'])('propagates a storage error %s delivery without relabelling it', async phase => {
    const h = createHarness()
    const err = Object.assign(new Error('store unavailable'), { code: 230006 })
    const fail = () => { throw err }
    if (phase === 'before') vi.mocked(h.host.store.touchBinding).mockImplementationOnce(fail)
    if (phase === 'after') vi.mocked(h.host.store.bindRouteAlias).mockImplementationOnce(fail)
    if (phase === 'audit') {
      vi.mocked(h.transport.sendReply).mockRejectedValueOnce(Error('timeout'))
      h.mocks.recordEvent.mockImplementationOnce(fail)
    }
    await expect(h.delivery.settleBatchReply({
      bot: makeBot(), transport: h.transport, groupConfig: undefined, acquired: makeAcquired(),
      batchItems: [h.makeItem()], effectiveDecision: makeDecision(), replyText: 'done', startedMs: Date.now(),
    })).rejects.toBe(err)
    expect(h.transport.sendReply).toHaveBeenCalledTimes(phase === 'before' ? 0 : 1)
    expect(h.mocks.recordEvent).toHaveBeenCalledTimes(phase === 'audit' ? 1 : 0)
    expect(h.mocks.recordMetric).not.toHaveBeenCalled()
  })

  it('records an unconfirmed final reply once after hot reload and releases the live turn', async () => {
    const h = createHarness()
    const { agent, ctx, listeners } = answerSession(undefined, 'completed', appsMessage(2, 'answer'))
    const release = vi.fn()
    Object.assign(h.host.ctx, ctx)
    Object.assign(h.host.sessions, {
      markTurnRegistered: vi.fn(), markTurnFinished: vi.fn(), acquireTurnSlot: async () => release,
    })
    const decision = makeDecision()
    const msg = makeMsg()
    const lead = {
      id: 'pending', botId: 'bot_1', chatId: msg.chatId, sessionId: 'sess_1', messageId: msg.messageId,
      routeKey: decision.routeKey, replyMode: decision.replyMode, trigger: decision.trigger, traceId: 'trace_resume',
      allowSilentEmptyReply: false, startedAtMs: Date.now(), inboundMsg: msg, targetTurn: 1,
    }
    vi.mocked(h.transport.sendReply).mockRejectedValueOnce(Error('timeout'))
    await runLiveTurnReattach({ ...h, onReattachNotFoundReplay: () => false }, {
      bot: makeBot(), transport: h.transport, liveAgent: agent, sessionId: lead.sessionId,
      lead, members: [lead], decision, groupConfig: undefined, skipFirstIntermediates: 0, nowMs: Date.now(),
    })
    expect(h.transport.sendReply).toHaveBeenCalledOnce()
    expect(h.mocks.recordEvent.mock.calls.map(([e]) => e.kind)).toEqual(['lifecycle', 'error'])
    expect(h.mocks.recordEvent.mock.calls.at(-1)![0]).toMatchObject({ traceId: lead.traceId, summary: expect.stringContaining('回执未知') })
    expect(h.mocks.recordMetric).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'error' }))
    expect(h.mocks.dispatchStagedHandoff).not.toHaveBeenCalled()
    expect(h.registry.listInflightCancels()).toHaveLength(0)
    expect(h.registry.getExecutingTurnContext(lead.sessionId)).toBeUndefined()
    expect(h.registry.countActiveUnsettled()).toBe(0)
    expect(listeners.size).toBe(0)
    expect(release).toHaveBeenCalledOnce()
  })
})

describe('TurnReplyDelivery batch settlement and failure handling contracts', () => {
  it('closes a pending question’s activity bubble without a misleading silent notice', async () => {
    const h = createHarness()
    const item = h.makeItem({ trigger: 'active-thread' })
    const finish = vi.fn(async () => {})
    item.activeTurn.sessionId = 'sess_1'
    item.activeTurn.cotController = { finish } as never
    Object.assign(h.host, { pendingQuestionForTurn: () => DELIVERED_CARD })
    await h.delivery.closeBatchCot([item], 'silent')
    expect(finish).toHaveBeenCalledExactlyOnceWith('done', {})
  })

  it.each([
    ['mention', ''], ['p2p', '<no_reply/>'], ['active-thread', ''], ['mention', '<no_reply/>'],
  ] as const)('counts the question card itself as the reply without a fallback (%s, %s)', async (trigger, replyText) => {
    const h = createHarness()
    const item = h.makeItem({ trigger })
    const pending = vi.fn(() => DELIVERED_CARD)
    Object.assign(h.host, { pendingQuestionForTurn: pending })
    const result = await h.delivery.settleBatchReply({
      bot: makeBot(), transport: h.transport, groupConfig: undefined, acquired: makeAcquired(),
      batchItems: [item], effectiveDecision: item.decision, replyText, startedMs: Date.now(),
    })
    expect(pending).toHaveBeenCalledWith('sess_1', item.activeTurn.id)
    expect(h.transport.sendReply).not.toHaveBeenCalled()
    expect(h.mocks.markBindingReplied).toHaveBeenCalledOnce()
    expect(h.mocks.recordEvent).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'reply', summary: expect.stringContaining('提问卡片已送达，等待回答'),
    }))
    expect(h.mocks.recordMetric).toHaveBeenCalledWith(expect.objectContaining({ kind: 'replied' }))
    expect(h.mocks.logger.warn).not.toHaveBeenCalled()
    expect(result).toEqual({ dispose: false, archive: false })
  })

  it.each([
    ['progress', '已完成检查，请在原卡回答。风险仍存在。'],
    ['final', '已收到回答，已完成验证。'],
    ['batch', UNEXPECTED_SILENT_SENTINEL_FALLBACK],
    ['unconfirmed', '提问卡片未确认送达，请在控制台回复。'],
  ])('preserves useful content, unrelated messages and delivery guidance (%s)', async (mode, expected) => {
    const h = createHarness()
    const item = h.makeItem()
    const batchItems = mode === 'batch' ? [h.makeItem({ messageId: 'om_other' }), item] : [item]
    Object.assign(h.host, { pendingQuestionForTurn: () =>
      mode === 'unconfirmed' ? { executionId: 'current', delivered: false, notice: expected } : DELIVERED_CARD })
    await h.delivery.settleBatchReply({
      bot: makeBot(), transport: h.transport, groupConfig: undefined, acquired: makeAcquired(),
      batchItems, effectiveDecision: item.decision, startedMs: Date.now(),
      replyText: mode === 'batch' || mode === 'unconfirmed' ? '<no_reply/>' : expected!,
    })
    expect(h.transport.sendReply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: expected }))
  })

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
    const unrelated = mode === 'other-topic' || mode === 'other-chat'
    expect(first.activeTurn.topicExecution.outcome).toBe(eligible ? 'delivered' : unrelated ? 'stopped' : 'interrupted')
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

describe('Apps Feishu delivery', () => {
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
    { apps: false, mode: 'post', indent: '    ', name: 'live', split: false },
    { apps: true, mode: 'card', indent: '\t', name: 'history', split: true },
    { apps: false, mode: 'fallback', indent: '\t', name: 'live', split: false },
    { apps: true, mode: 'fallback', indent: '    ', name: 'history', split: true },
    { apps: true, mode: 'timeout', indent: '    ', name: 'live', split: true },
  ])('collects and delivers a leading $name example via $mode with Apps $apps', async ({ apps, mode, indent, name, split }) => {
    const bot = makeBot({ experimental: { ...makeBot().experimental, apps } })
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
    await h.delivery.settleBatchReply({
      bot, transport: h.transport, groupConfig: undefined, acquired: makeAcquired(),
      batchItems: [h.makeItem()], effectiveDecision: makeDecision({ useCard: mode !== 'post' }),
      replyText: text, startedMs: Date.now(),
    })
    if (mode === 'timeout') {
      expect(h.mocks.recordEvent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        kind: 'error', summary: expect.stringContaining('回执未知'),
      }))
    }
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
    expect(JSON.stringify(sendReply.mock.calls)).not.toMatch(/workmate-apps|test-session/)
  })
})
