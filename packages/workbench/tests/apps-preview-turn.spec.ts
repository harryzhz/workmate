import { EventEmitter } from 'node:events'
import { LarkBotConfigSchema } from '@workmate/channel-lark'
import { expect, it, onTestFinished, vi } from 'vitest'
import { InboundPayloadHydrator } from '../src/inbound/payload-hydrator.js'
import { assembleBatchExecutionEnvelope } from '../src/inbound/turn-execution-envelope.js'
import { createTurnExecutionHooks } from '../src/inbound/turn-execution-hooks.js'
import { TurnStateRegistry, type ActiveTurnRecord, type QueuedWorkerTurnItem } from '../src/inbound/turn-state-registry.js'
import { AppsService } from '../src/apps/service.js'
import { BridgeDatabase } from '../src/storage/database.js'
import { runTurnAndCollectReply } from '../src/turn-runner.js'
import { quantityApps as program } from './apps-fixture.js'

const head = '说明\n```workmate-page\n'
const full = head + program + '\n```'
const receipt = { messageId: 'early', rootId: 'question', chatId: 'room', larkAppId: 'app' }

async function setup(options: {
  externalOrder?: boolean; text?: string; disabled?: boolean; old?: boolean; privateMemory?: boolean; pending?: boolean
  silenced?: boolean; merged?: boolean; unknown?: boolean; delayed?: Promise<typeof receipt>
  message?: object; decision?: object; saved?: ActiveTurnRecord['appsDelivery']
} = {}) {
  const db = new BridgeDatabase(':memory:')
  const stop = new AbortController()
  const cancel = new AbortController()
  onTestFinished(() => { stop.abort(); db.close() })
  const bot = LarkBotConfigSchema.parse({ id: 'bot', name: '伙伴', larkAppId: 'app', larkAppSecret: 'sec_test',
    defaultWorkingDir: '~', enabled: true, useInteractiveCard: true, experimental: { apps: true, appsPreview: !options.disabled } })
  const binding = { botId: bot.id, sessionId: 'session', chatId: 'room', chatType: 'group', larkAppId: 'app' }
  const store = { db, getBot: () => bot, getEffectiveGroup: () => ({ enabled: true }),
    getBindingBySessionId: () => binding, getManagedSession: () => binding }
  const service = new AppsService({ store: store as never, origin: () => 'https://example.org', signal: stop.signal })
  const msg = { ...binding, senderOpenId: 'author', senderType: 'user', messageId: 'question', msgType: 'text',
    text: options.text ?? '/apps 数量', imageKeys: [], mentions: [], ...options.message }
  const decision = { agentPreset: 'standard', trigger: 'mention', userText: msg.text, replyMode: 'reply', useCard: true,
    workingDir: '~', turnReminders: [], ...options.decision }
  const send = vi.fn(async (_input: unknown) => {
    if (options.unknown) throw Error('unknown')
    return options.delayed ?? receipt
  })
  const verify = vi.fn(async (_input: { action: string }) => receipt)
  const patch = vi.fn(async () => {})
  const transport = { sendReply: send, patchMessageCard: patch, appsCardReceipt: verify }
  const turn = { ...binding, id: 'turn', messageId: msg.messageId, inboundMsg: msg, transport,
    replyMode: decision.replyMode, appsDelivery: options.saved ?? { mode: 'explicit', agentPreset: 'standard' } } as unknown as ActiveTurnRecord
  const item = { msg, decision, activeTurn: turn, cancelController: cancel, triageNote: options.externalOrder ? '路由记录' : undefined } as unknown as QueuedWorkerTurnItem
  const runtime = new EventEmitter()
  const info = vi.fn()
  const ctx = { logger: { info }, on: (name: string, fn: () => void) => {
    runtime.on(name, fn)
    return () => runtime.off(name, fn)
  } }
  const host = { store, appsAnswers: service, shutdownSignal: stop.signal, isDisposed: () => false, ctx,
    pendingQuestionForTurn: () => options.pending, memory: { composeFirstTurnReminder: () =>
      options.privateMemory ? '<memory active="1">私人内容</memory>' : undefined } }
  const snapshots: string[] = []
  const registry = { touchActiveTurnActivity: vi.fn(), clearSessionTurnSilent: vi.fn(),
    persistActiveTurn: () => snapshots.push(JSON.stringify(turn.appsDelivery ?? null)) }
  const batch = { bot, batchItems: [item], latestItem: item, effectiveDecision: item.decision }
  const envelope = assembleBatchExecutionEnvelope(batch)
  const active = new TurnStateRegistry(host as never)
  active.activeTurns.set(turn.id, turn)
  active.registerExecutingTurnContext(binding.sessionId, envelope.executingTurnCtx)
  const push = vi.fn()
  const hooks = createTurnExecutionHooks({ ...batch, ...envelope, host, registry, cotController: { push },
    transport, decision, sessionId: binding.sessionId, cancelSignal: cancel.signal, isBatchCancelled: () => cancel.signal.aborted,
    isSilenced: () => !!options.silenced, mergedInput: options.merged } as never)
  const content = await new InboundPayloadHydrator(host as never).buildBatchPrompt(
    bot, transport as never, [item], item.decision, !options.old, undefined, binding.sessionId)
  const session = { id: binding.sessionId, snapshotEvents: () => [] }
  let seq = 0
  const event = (type: string, data: object = {}) => runtime.emit('session/event', session,
    { type, seq: ++seq, data: { turn: 1, step: 1, ...data } })
  const agent = { session, status: 'running', cancel: vi.fn(), followup(user: object) {
    event('turn/start')
    if (options.externalOrder) event('step/start')
    event('user/message', user)
    if (!options.externalOrder) event('step/start')
  } }
  let revision = 0
  const stream = (frame: object) => runtime.emit('agent/assistant-stream',
    { agent, frame: { turn: 1, step: 1, revision: ++revision, attemptId: 'first', ...frame } })
  const run = () => {
    const result = runTurnAndCollectReply(ctx as never, agent as never, content, hooks)
    stream({ type: 'start' })
    return result
  }
  const delta = (index: number, text: string) => stream({ type: 'chunk', index, chunk: { type: 'text-delta', index: 0, text } })
  const end = (text = full) => {
    const finish = () => stream({ type: 'end', outcome: { kind: 'committed', eventType: 'assistant/message' } })
    if (!options.externalOrder) finish()
    event('assistant/message', { message: { content: [{ type: 'text', text }] } })
    if (options.externalOrder) finish()
    event('turn/end', { reason: { kind: 'completed' } })
  }
  return { run, service, active, push, snapshots, send, verify, patch, turn, event, stream, delta, end, cancel, info }
}

it.each(['/apps 数量', '先给我设计一个任务页，确认后再开发'])('attests only the exact submission for %s without forwarding its text stream', async text => {
  const h = await setup({ text })
  const result = h.run()
  h.delta(0, full)
  h.end('独立正文')
  expect(await result).toBe('独立正文')
  expect(h.turn.answer).toEqual({ seq: 4, redacted: false })
  expect(h.turn.preview?.allowed()).toBe(true)
  expect(h.send).not.toHaveBeenCalled()
  expect(h.snapshots.join('')).not.toMatch(/preview\.|<script>/)
})

it.each([{ text: '/apps' }, { disabled: true }, { merged: true }, { old: true }, { privateMemory: true },
  { message: { senderType: 'bot' } }, { message: { senderOpenId: '' } }, { message: { parentId: 'quote' } },
  { decision: { useCard: false } }, { text: '纯讨论' }])('does not share ineligible turns %j', async options => {
  const h = await setup(options)
  const result = h.run()
  h.delta(0, full)
  h.end('独立正文')
  await result
  expect(h.turn.preview?.allowed()).not.toBe(true)
  expect(h.send).not.toHaveBeenCalled()
})

it.each(['tool', 'retry', 'steer'])('prevents sharing after %s, even after the original request resumes', async reason => {
  const h = await setup()
  const result = h.run()
  if (reason === 'steer') h.active.taintExecutingTurnForSteer('session', { senderType: 'user', senderOpenId: 'author' })()
  if (reason === 'tool') h.event('tool/call', { id: 'tool' })
  if (reason === 'retry') h.stream({ type: 'start', attemptId: 'retry' })
  h.end('独立正文')
  await result
  expect(h.turn.preview?.allowed()).toBe(false)
  expect(h.send).not.toHaveBeenCalled()
})
