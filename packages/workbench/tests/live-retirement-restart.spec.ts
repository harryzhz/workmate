import { EventEmitter } from 'node:events'
import { setImmediate } from 'node:timers/promises'
import { LarkBotTransport, type RecalledLarkMessageEvent } from '@workmate/channel-lark'
import { expect, it, onTestFinished, vi } from 'vitest'
import { subscribeAssistantStream } from '../src/assistant-text-stream.js'
import { createTurnExecutionHooks } from '../src/inbound/turn-execution-hooks.js'
import { deferred, pendingPageFixture } from './live-pending-fixture.js'

const page = '\n```workmate-page\n<p>独立终稿</p>\n```'

function platform(h: ReturnType<typeof pendingPageFixture>) {
  const { bot, turn, store } = h
  const transport = new LarkBotTransport(bot, { onMessage: vi.fn() }, { outboundMessageStore: store.outboundCardRepo })
  const read = deferred<void>()
  const result = deferred<{ code: number; data?: { message_id: string } }>()
  const row = {
    message_id: 'early', chat_id: 'room', msg_type: 'interactive', body: { content: '' }, deleted: false,
    ...(turn.replyMode === 'chat' ? {} : { parent_id: 'question', root_id: 'question' }),
    sender: { sender_type: 'app', id_type: 'app_id', id: 'app' },
  }
  const create = vi.fn(async ({ data }: { data: { content: string } }) => {
    row.body.content = data.content
    return { code: 0, data: row }
  })
  const get = vi.fn(async () => {
    await read.promise
    return { code: 0, data: { items: [row] } }
  })
  const remove = vi.fn(() => result.promise)
  Object.assign(transport, { client: { im: { message: { create, reply: create, get, delete: remove } } } })
  const onMessageRecalled = vi.fn((event: RecalledLarkMessageEvent) => h.recall(event.messageId, event.chatId, event.recallType))
  const peer = new LarkBotTransport({ ...bot, id: 'peer', larkAppId: 'peer-app' },
    { onMessage: vi.fn(), onMessageRecalled }, { outboundMessageStore: store.outboundCardRepo })
  const dispatcher = peer['createEventDispatcher'](() => true)
  async function withdraw(id = 'early', recallType = 'message_owner') {
    if (id === 'early') row.deleted = true
    await dispatcher.invoke({
      schema: '2.0', header: { event_type: 'im.message.recalled_v1', event_id: 'event-' + id },
      event: { message_id: id, chat_id: row.chat_id, recall_type: recallType, recall_time: String(Date.now()) },
    }, { needCheck: false })
    await setImmediate()
    expect(onMessageRecalled).toHaveBeenLastCalledWith(expect.objectContaining({ messageId: id, chatId: 'room' }))
  }
  return { transport, row, read, result, create, get, remove, withdraw }
}

async function retry(mode: 'chat' | 'reply', natural: boolean) {
  const h = pendingPageFixture(mode === 'chat' ? 'chat' : 'group')
  const { registry, turn, host, bot } = h
  const sdk = platform(h)
  const msg = turn.inboundMsg!
  Object.assign(msg, { replyAnchorMessageId: undefined, text: natural ? '怎样调整距离？' : '/page 数量' })
  turn.pageDelivery = natural ? undefined : { mode: 'explicit', agentPreset: bot.agentPreset }
  turn.previewInput = true
  registry.persistActiveTurn(turn)
  const cancelController = turn.cancelController!
  const latestItem = { activeTurn: turn, cancelController, msg }
  const release = registry.trackInflightController(bot.id, msg.chatId, msg.chatType, msg.messageId,
    cancelController, { pageTurn: turn })
  const hooks = createTurnExecutionHooks({
    bot, host, registry, transport: sdk.transport, latestItem, batchItems: [latestItem], sessionId: 'session',
    decision: { trigger: 'mention', userText: msg.text, replyMode: mode, useCard: true, agentPreset: bot.agentPreset },
    executingTurnCtx: { ...msg, batchAllHuman: true, activeTurnIds: [turn.id] },
    cancelSignal: cancelController.signal, isSilenced: () => false, isBatchCancelled: () => cancelController.signal.aborted,
  } as never)
  const bus = new EventEmitter()
  const listener = subscribeAssistantStream({
    on(name: string, handler: () => void) { bus.on(name, handler); return () => bus.off(name, handler) },
  } as never, 'session', () => 1, hooks)!
  onTestFinished(() => { listener.dispose(); release() })
  const emit = (frame: object) => bus.emit('agent/assistant-stream', {
    agent: { session: { id: 'session' } }, frame: { turn: 1, step: 1, attemptId: 'initial', revision: 1, ...frame },
  })
  hooks.onPreviewInput!(1, 'user')
  emit({ type: 'start' })
  emit({ type: 'chunk', index: 0, chunk: { type: 'text-delta', index: 0, text: '说明\n```workmate-page\n<p>草稿</p>' } })
  await setImmediate()
  expect(sdk.create).toHaveBeenCalledOnce()
  const id = sdk.row.body.content.match(/#preview\.([\w-]{32})/)![1]!
  const subscribe = () => host.liveAnswers!.previews.subscribe(id, host.shutdownSignal, vi.fn())
  expect(subscribe()).toBeDefined()
  emit({ type: 'start', revision: 2, attemptId: 'retry' })
  await setImmediate()
  expect(subscribe()).toBeUndefined()
  expect(sdk.get).toHaveBeenCalledOnce()
  expect(sdk.remove).not.toHaveBeenCalled()
  const cleanup = turn.preview!.stop()
  async function snapshot() {
    Object.assign(host, { isDisposed: () => true })
    await h.recovery.suspendActiveTurnsForShutdown({ preserveLiveAgents: natural })
  }
  async function reopen(sent = false) {
    await cleanup
    expect(subscribe()).toBeUndefined()
    h.answer.text += page
    h.transport.sendReply.mockResolvedValue({ ...h.early, messageId: 'final' })
    await h.reopen(sent ? 'ordinary' : 'nothing', ({ db }) => {
      const count = (kind: string) => db.prepare('SELECT COUNT(*) AS n FROM audit_events WHERE kind = ?').get(kind)?.n
      expect(count('reply')).toBe(sent ? 1 : 0)
      expect(count('error')).toBe(0)
      expect(db.prepare('SELECT 1 FROM live_answers').get()).toBeUndefined()
      expect(JSON.stringify(h.transport.sendReply.mock.calls)).not.toMatch(/打开交互页|独立终稿|workmate-page|#preview\./)
    })
  }
  return { ...sdk, shutdown: h.shutdown, cleanup, snapshot, reopen, store: h.store, recall: h.recall, turn }
}

const modes = [{ mode: 'reply', natural: false }, { mode: 'chat', natural: true }] as const
it.each(modes)('keeps external withdrawal during GET across $mode shutdown', async ({ mode, natural }) => {
  const h = await retry(mode, natural)
  if (natural) await h.snapshot()
  await h.withdraw('early', 'group_admin')
  if (!natural) await h.snapshot()
  if (!natural) h.shutdown.abort()
  h.read.resolve()
  await h.reopen()
  expect(h.remove).not.toHaveBeenCalled()
})

// A matching event before the result can be external or an echo of this DELETE.
const outcomes = ['refused', 'cancelled', 'wrong-receipt', 'success', 'question'] as const
it.each(modes.flatMap(input => outcomes.map(outcome => ({ ...input, outcome }))))(
  'keeps the original scope while DELETE is unresolved, $mode $outcome', async ({ mode, natural, outcome }) => {
    const h = await retry(mode, natural)
    h.read.resolve()
    await setImmediate()
    expect(h.remove).toHaveBeenCalledOnce()
    await h.withdraw()
    if (outcome === 'question') await h.withdraw('question')
    if (natural) await h.snapshot()
    if (outcome !== 'question') {
      expect(h.store.listPendingTurns()[0]?.inboundMsg?.pageDelivery?.early).toMatchObject({ messageId: 'early' })
    }
    if (outcome === 'cancelled') h.shutdown.abort()
    h.result.resolve(outcome === 'wrong-receipt'
      ? { code: 0, data: { message_id: 'different' } }
      : { code: outcome === 'refused' ? 230006 : 0 })
    await h.cleanup
    if (!natural) await h.snapshot()
    await h.reopen(outcome === 'success')
    expect(h.remove).toHaveBeenCalledOnce()
  },
)

it('accepts a confirmed self-deletion when both the echo and result arrive after the snapshot', async () => {
  const h = await retry('reply', false)
  h.read.resolve()
  await setImmediate()
  expect(h.remove).toHaveBeenCalledOnce()
  await h.snapshot()
  await h.withdraw()
  h.result.resolve({ code: 0 })
  await h.reopen(true)
  expect(h.remove).toHaveBeenCalledOnce()
})

it('does not treat a group administrator recall as a self-echo even on a late success', async () => {
  const h = await retry('reply', false)
  h.read.resolve()
  await setImmediate()
  await h.snapshot()
  await h.withdraw('early', 'group_admin')
  h.result.resolve({ code: 0 })
  await h.reopen()
})

it('stops a recalled turn even if the store closes in the same tick as the abort', async () => {
  const h = await retry('chat', true)
  h.read.resolve()
  await setImmediate()
  expect(h.remove).toHaveBeenCalledOnce()
  // A local callback without a durable cache row, followed by synchronous shutdown.
  h.recall('early')
  await h.snapshot()
  h.shutdown.abort()
  h.store.close()
  h.result.resolve({ code: 0 })
  await h.reopen()
})

it('does not overwrite another receipt stored before a late DELETE result', async () => {
  const h = await retry('reply', false)
  h.read.resolve()
  await setImmediate()
  await h.snapshot()
  const [stored] = h.store.listPendingTurns()
  const page = stored!.inboundMsg!.pageDelivery!
  const card = page.early
  if (!card || card === 'claimed') throw Error('missing original receipt')
  const next = { ...page, early: { ...card, messageId: 'replacement', previewHash: 'new-version' } }
  h.store.upsertPendingTurn({ ...stored!, inboundMsg: { ...stored!.inboundMsg!, pageDelivery: next } })
  h.turn.pageDelivery = next
  h.result.resolve({ code: 0 })
  await h.cleanup
  expect(h.store.listPendingTurns()[0]?.inboundMsg?.pageDelivery).toEqual(next)
  expect(h.turn.pageDelivery).toEqual(next)
})
