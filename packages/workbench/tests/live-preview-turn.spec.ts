import { EventEmitter } from 'node:events'
import { LarkBotConfigSchema } from '@workmate/channel-lark'
import { expect, it, onTestFinished, vi } from 'vitest'
import { InboundPayloadHydrator } from '../src/inbound/payload-hydrator.js'
import { assembleBatchExecutionEnvelope } from '../src/inbound/turn-execution-envelope.js'
import { createTurnExecutionHooks } from '../src/inbound/turn-execution-hooks.js'
import { TurnStateRegistry, type ActiveTurnRecord, type QueuedWorkerTurnItem } from '../src/inbound/turn-state-registry.js'
import { finishPage } from '../src/live/preview-turn.js'
import { LiveService } from '../src/live/service.js'
import { BridgeDatabase } from '../src/storage/database.js'
import { runTurnAndCollectReply } from '../src/turn-runner.js'

const program = '<label>数量<input value="2"></label><script>const limit = 3</script>'
const head = '说明\n```workmate-page\n'
const full = head + program + '\n```'
const receipt = { messageId: 'early', rootId: 'question', chatId: 'room', larkAppId: 'app' }

async function setup(options: {
  externalOrder?: boolean; text?: string; disabled?: boolean; old?: boolean; privateMemory?: boolean; pending?: boolean
  silenced?: boolean; merged?: boolean; unknown?: boolean; delayed?: Promise<typeof receipt>
  message?: object; decision?: object; saved?: ActiveTurnRecord['pageDelivery']
} = {}) {
  const db = new BridgeDatabase(':memory:')
  const stop = new AbortController()
  const cancel = new AbortController()
  onTestFinished(() => { stop.abort(); db.close() })
  const bot = LarkBotConfigSchema.parse({ id: 'bot', name: '伙伴', larkAppId: 'app', larkAppSecret: 'sec_test',
    defaultWorkingDir: '~', enabled: true, useInteractiveCard: true, experimental: { live: true, livePreview: !options.disabled } })
  const binding = { botId: bot.id, sessionId: 'session', chatId: 'room', chatType: 'group', larkAppId: 'app' }
  const store = { db, getBot: () => bot, getEffectiveGroup: () => ({ enabled: true }),
    getBindingBySessionId: () => binding, getManagedSession: () => binding }
  const service = new LiveService({ store: store as never, origin: () => 'https://example.org', signal: stop.signal })
  const msg = { ...binding, senderOpenId: 'author', senderType: 'user', messageId: 'question', msgType: 'text',
    text: options.text ?? '/page 数量', imageKeys: [], mentions: [], ...options.message }
  const decision = { agentPreset: 'standard', trigger: 'mention', userText: msg.text, replyMode: 'reply', useCard: true,
    workingDir: '~', turnReminders: [], ...options.decision }
  const send = vi.fn(async (_input: unknown) => {
    if (options.unknown) throw Error('unknown')
    return options.delayed ?? receipt
  })
  const verify = vi.fn(async (_input: { action: string }) => receipt)
  const patch = vi.fn(async () => {})
  const transport = { sendReply: send, patchMessageCard: patch, pageCardReceipt: verify }
  const turn = { ...binding, id: 'turn', messageId: msg.messageId, inboundMsg: msg, transport,
    replyMode: decision.replyMode, pageDelivery: options.saved } as unknown as ActiveTurnRecord
  const item = { msg, decision, activeTurn: turn, cancelController: cancel, triageNote: options.externalOrder ? '路由记录' : undefined } as unknown as QueuedWorkerTurnItem
  const runtime = new EventEmitter()
  const info = vi.fn()
  const ctx = { logger: { info }, on: (name: string, fn: () => void) => {
    runtime.on(name, fn)
    return () => runtime.off(name, fn)
  } }
  const host = { store, liveAnswers: service, shutdownSignal: stop.signal, isDisposed: () => false, ctx,
    pendingQuestionForTurn: () => options.pending, memory: { composeFirstTurnReminder: () =>
      options.privateMemory ? '<memory active="1">私人内容</memory>' : undefined } }
  const snapshots: string[] = []
  const registry = { touchActiveTurnActivity: vi.fn(), clearSessionTurnSilent: vi.fn(),
    persistActiveTurn: () => snapshots.push(JSON.stringify(turn.pageDelivery ?? null)) }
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
  const subscribe = (fn = vi.fn()) => {
    const id = JSON.stringify(send.mock.calls[0])?.match(/#preview\.([\w-]{32})/)?.[1]
    expect(id).toBeTruthy()
    expect(snapshots.join('')).not.toContain(id)
    return service.previews.subscribe(id!, stop.signal, fn)
  }
  const deliver = () => finishPage({ service, msg: item.msg, session: session.id, transport: transport as never,
    replyMode: 'reply', useCard: true, signal: cancel.signal, warn: info, record: vi.fn(), cancelled: () => false,
    text: '说明', empty: false, proposal: turn.live, footer: { bot } }, turn)
  return { run, service, active, push, snapshots, send, verify, patch, turn, event, stream, delta, end, cancel, subscribe, deliver, info }
}

it.each(['/page 数量', '数量变化'])('binds %s to the admitted submission and commits on the original card only once', async text => {
  const h = await setup({ text })
  const result = h.run()
  expect(h.send).toHaveBeenCalledTimes(text.startsWith('/') ? 1 : 0)
  h.delta(0, head)
  expect(h.send).toHaveBeenCalledTimes(text.startsWith('/') ? 1 : 0)
  h.delta(1, program)
  await vi.waitFor(() => expect(h.turn.pageDelivery?.early).toMatchObject(receipt))
  const events = vi.fn()
  expect(h.subscribe(events)).toBeDefined()
  expect(JSON.stringify(events.mock.calls)).toContain('数量')
  expect(JSON.stringify(events.mock.calls)).not.toContain('limit')
  h.delta(2, '\n```')
  h.end()
  expect(await result).toBe('说明')
  expect(h.subscribe()).toBeDefined()
  await h.deliver()
  expect(h.patch).toHaveBeenCalledOnce()
  expect(h.send).toHaveBeenCalledOnce()
  expect(events).toHaveBeenLastCalledWith({ type: 'commit' })
  expect(h.subscribe()).toBeUndefined()
  expect(h.snapshots.join('')).not.toMatch(/数量|preview\.|<script>/)
})

it.each([{ text: '/page' }, { disabled: true }, { pending: true }, { merged: true }, { silenced: true },
  { old: true }, { privateMemory: true }, { message: { senderType: 'bot' } }, { message: { senderOpenId: '' } },
  { message: { parentId: 'quote' } }, { decision: { useCard: false } }, { decision: { turnReminders: ['private'] } },
])('does not share ineligible turns %j', async options => {
  const h = await setup(options)
  const result = h.run()
  h.delta(0, full)
  h.end()
  await result
  expect(h.send).not.toHaveBeenCalled()
})

it('never sends an empty placeholder for natural plain text', async () => {
  const h = await setup({ text: '你好' })
  const result = h.run()
  h.delta(0, '你好')
  h.end('你好')
  expect(await result).toBe('你好')
  expect(h.send).not.toHaveBeenCalled()
})

it('withholds the first frame until the creation receipt and never persists the grant', async () => {
  let resolve!: (value: typeof receipt) => void
  const h = await setup({ delayed: new Promise(done => { resolve = done }) })
  const result = h.run()
  h.delta(0, full)
  expect(h.subscribe()).toBeUndefined()
  resolve(receipt)
  await vi.waitFor(() => expect(h.subscribe()).toBeDefined())
  h.end()
  await result
})

it('does not repeat an uncertain creation on later deltas or restart', async () => {
  const h = await setup({ unknown: true })
  const result = h.run()
  h.delta(0, head)
  h.delta(1, program)
  h.end()
  await result
  expect(h.send).toHaveBeenCalledOnce()
  expect(h.turn.pageDelivery?.early).toBe('claimed')
  expect(h.subscribe()).toBeUndefined()
  const resumed = await setup({ saved: h.turn.pageDelivery })
  const second = resumed.run()
  resumed.delta(0, full)
  resumed.end()
  await second
  expect(resumed.send).not.toHaveBeenCalled()
})

it.each(['gap', 'retry', 'tool', 'steer', 'abort', 'recall'])('ends the grant on %s and ignores late frames', async reason => {
  const h = await setup()
  const result = h.run()
  h.delta(0, head + program)
  await vi.waitFor(() => expect(h.turn.pageDelivery?.early).toMatchObject(receipt))
  const events = vi.fn()
  expect(h.subscribe(events)).toBeDefined()
  if (reason === 'gap') h.delta(2, 'gap')
  if (reason === 'retry') h.stream({ type: 'start', attemptId: 'second' })
  if (reason === 'tool') h.event('tool/call')
  if (reason === 'steer') h.event('user/message', { id: 'different' })
  if (reason === 'abort') h.cancel.abort()
  if (reason === 'recall') h.service.revoke('bot', 'early', 'room')
  h.delta(1, 'stale')
  h.end()
  await result.catch(error => { if (reason !== 'abort') throw error })
  expect(h.subscribe()).toBeUndefined()
  expect(events.mock.calls.at(-1)?.[0].type).toMatch(/revoke|abort/)
  expect(h.send).toHaveBeenCalledOnce()
  if (reason === 'recall') {
    await expect(h.deliver()).rejects.toMatchObject({ retired: true })
    expect(h.send).toHaveBeenCalledOnce()
  }
})

it('keeps the card slot through reasoning before the first valid natural frame', async () => {
  const h = await setup({ text: '演示数量的变化', externalOrder: true })
  const result = h.run()
  h.stream({ type: 'chunk', index: 0, chunk: { type: 'reasoning-delta', index: 0, text: 'private' } })
  h.stream({ type: 'chunk', index: 1, chunk: { type: 'block-end', index: 0, block: { type: 'reasoning' } } })
  expect(h.send).not.toHaveBeenCalled()
  h.stream({ type: 'chunk', index: 2, chunk: { type: 'text-delta', index: 1, text: full } })
  h.end()
  await result
  await h.deliver()
  expect(h.send).toHaveBeenCalledOnce()
  expect(h.patch).toHaveBeenCalledOnce()
  expect(h.push).not.toHaveBeenCalled()
  expect(JSON.stringify(h.send.mock.calls)).not.toContain('private')
})

it('revokes before asynchronous steer acknowledgement and cannot resume on rollback', async () => {
  const h = await setup()
  const result = h.run()
  h.delta(0, head + program)
  await vi.waitFor(() => expect(h.turn.pageDelivery?.early).toMatchObject(receipt))
  const events = vi.fn()
  expect(h.subscribe(events)).toBeDefined()
  const rollback = h.active.taintExecutingTurnForSteer('session', { senderType: 'user', senderOpenId: 'author' })
  expect(events).toHaveBeenLastCalledWith({ type: 'revoke' })
  h.delta(1, '<p>other input</p>')
  rollback()
  expect(h.subscribe()).toBeUndefined()
  expect(JSON.stringify(events.mock.calls)).not.toContain('other input')
  h.end()
  await result
})

it('uses the verified original after reload without reissuing a draft capability', async () => {
  const first = await setup()
  const running = first.run()
  first.delta(0, full)
  first.end()
  await running
  await vi.waitFor(() => expect(first.turn.pageDelivery?.early).toMatchObject(receipt))
  const resumed = await setup({ saved: JSON.parse(first.snapshots.at(-1)!) })
  const next = resumed.run()
  resumed.delta(0, full)
  resumed.end()
  await next
  await resumed.deliver()
  expect(resumed.send).not.toHaveBeenCalled()
  expect(resumed.verify).toHaveBeenCalledWith(expect.objectContaining({ action: 'verify' }))
  expect(resumed.patch).toHaveBeenCalledOnce()
})
