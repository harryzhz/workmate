import { EventEmitter } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import { LarkBotTransport, type RecalledLarkMessageEvent } from '@workmate/channel-lark'
import { expect, it, onTestFinished, vi } from 'vitest'
import { subscribeAssistantStream } from '../src/assistant-text-stream.js'
import { createTurnExecutionHooks } from '../src/inbound/turn-execution-hooks.js'
import { finishPage } from '../src/live/preview-turn.js'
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
  async function finish() {
    expect(registry.claimActiveTurn(turn)).toBe(true)
    const sendReply = vi.fn(async () => ({ ...h.early, messageId: 'final' }))
    await finishPage({
      msg, session: 'session', service: host.liveAnswers, transport: { ...h.transport, sendReply }, replyMode: mode,
      signal: cancelController.signal, cancelled: () => registry.isTurnRecalled(bot.id, latestItem),
      useCard: true, footer: { bot }, text: h.answer.text, empty: false, record: vi.fn(), warn: vi.fn(),
    }, turn)
    expect(sendReply).toHaveBeenCalledOnce()
    const sent = JSON.stringify(sendReply.mock.calls)
    expect(sent).toContain(h.answer.text)
    expect(sent).not.toMatch(/打开交互页|#preview\./)
    expect(h.transport.patchMessageCard).not.toHaveBeenCalled()
    expect(subscribe()).toBeUndefined()
  }
  return { ...sdk, shutdown: h.shutdown, cleanup, snapshot, reopen, finish, store: h.store, recall: h.recall, turn,
    cardRequests: h.transport.pageCardReceipt }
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

type Retrying = Awaited<ReturnType<typeof retry>>
const faults = ['pending', 'outbound', 'read-only', 'locked'] as const

// Block only the local writes during a successful SDK response. The next
// operation can use the real database without waiting for a retry timer.
function blockWrites({ store: { db } }: Retrying, fault: typeof faults[number]) {
  if (fault === 'locked') {
    const writer = new DatabaseSync(db.dbPath)
    writer.exec('BEGIN IMMEDIATE')
    return () => writer.close()
  }
  if (fault === 'read-only') {
    db.exec('PRAGMA query_only=ON')
    return () => db.exec('PRAGMA query_only=OFF')
  }
  const event = fault === 'pending'
    ? "UPDATE OF inbound_msg_json ON pending_turns WHEN json_extract(NEW.inbound_msg_json, '$.pageDelivery.early')='claimed'"
    : "INSERT ON outbound_card_contents WHEN NEW.message_id='early' AND NEW.text=''"
  // RAISE(FAIL) preserves the counter insert while blocking the actual mutation.
  db.exec(`CREATE TEMP TABLE write_attempts(n);
    CREATE TEMP TRIGGER prevent_write BEFORE ${event} BEGIN
      INSERT INTO write_attempts VALUES (1);
      SELECT RAISE(FAIL, 'local write failed');
    END`)
  return () => db.exec('DROP TRIGGER prevent_write; DROP TABLE write_attempts')
}

async function confirmDuringFault(h: Retrying, fault: typeof faults[number]) {
  const busy = () => h.store.db.prepare('PRAGMA busy_timeout').get()?.timeout
  const configured = busy()
  const release = blockWrites(h, fault)
  const start = performance.now()
  try {
    h.result.resolve({ code: 0, data: { message_id: 'early' } })
    await h.cleanup
  } finally {
    release()
  }
  if (fault === 'locked') {
    // The connection normally waits five seconds, longer than the DELETE budget.
    expect(performance.now() - start).toBeLessThan(3000)
    expect(busy()).toBe(configured)
  }
  h.store.db.exec('CREATE TABLE writable_again(n)')
}

async function deleting(hot = false) {
  const h = await retry(hot ? 'chat' : 'reply', hot)
  h.read.resolve()
  await setImmediate()
  expect(h.remove).toHaveBeenCalledOnce()
  const warnings = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
  onTestFinished(() => { warnings.mockRestore() })
  return { ...h, warnings }
}

const paths = ['active', 'snapshot-before', 'snapshot-after'] as const
it.each(faults.flatMap(fault => paths.flatMap(path => ['early', 'late'].map(echo => ({ fault, path, echo })))))(
  'delivers once after confirmed DELETE despite $fault failure ($path, $echo echo)', async ({ fault, path, echo }) => {
    const h = await deleting(path === 'snapshot-before')
    if (echo === 'early') await h.withdraw()
    if (path === 'snapshot-before') await h.snapshot()
    await confirmDuringFault(h, fault)
    if (echo === 'late') await h.withdraw()
    if (path === 'snapshot-after') await h.snapshot()
    if (path === 'active') await h.finish()
    await h.reopen(path !== 'active')
    expect(h.cardRequests).not.toHaveBeenCalled()
    expect(h.remove).toHaveBeenCalledOnce()
  },
)

it.each(['administrator', 'question'])('keeps an independent %s recall during deferred settlement', async source => {
  const h = await deleting()
  await h.snapshot()
  if (source === 'administrator') await h.withdraw('early', 'group_admin')
  await confirmDuringFault(h, 'pending')
  if (source === 'question') await h.withdraw('question')
  await h.reopen()
  expect(h.cardRequests).not.toHaveBeenCalled()
})

it.each(['claimed', 'version', 'recipient'])('does not rewrite a %s change on deferred settlement', async change => {
  const h = await deleting()
  await h.snapshot()
  const [stored] = h.store.listPendingTurns()
  const msg = stored!.inboundMsg!
  const card = msg.pageDelivery!.early
  if (!card || card === 'claimed') throw Error('missing original receipt')
  await confirmDuringFault(h, 'pending')
  const replacement = change === 'recipient' ? { ...msg, senderOpenId: 'another-author' }
    : { ...msg, pageDelivery: { ...msg.pageDelivery!, early: { ...card, previewHash: 'another-version' } } }
  if (change === 'claimed') expect(h.store.deletePendingTurn(h.turn.id)).toBe(true)
  else h.store.upsertPendingTurn({ ...stored!, inboundMsg: replacement })
  h.shutdown.abort()
  h.store.close()
  const db = new DatabaseSync(h.store.db.dbPath, { readOnly: true })
  try {
    const row = db.prepare('SELECT inbound_msg_json FROM pending_turns WHERE id=?').get(h.turn.id)
    if (change === 'claimed') expect(row).toBeUndefined()
    else expect(JSON.parse(String(row?.inbound_msg_json))).toEqual(replacement)
  } finally {
    db.close()
  }
})

it('bounds background writes, reports the fault without payloads and flushes on shutdown', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  onTestFinished(() => { vi.useRealTimers() })
  const h = await deleting()
  await h.withdraw()
  await h.snapshot()
  const release = blockWrites(h, 'pending')
  try {
    h.result.resolve({ code: 0 })
    await h.cleanup
    const attempts = () => h.store.db.prepare('SELECT COUNT(*) AS n FROM write_attempts').get()?.n
    expect(attempts()).toBe(1)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(attempts()).toBe(4)
    expect(h.store.listPendingTurns()[0]?.inboundMsg?.pageDelivery?.early).toBe('claimed')
    expect(h.warnings).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('重试'))
    expect(JSON.stringify(h.warnings.mock.calls)).not.toMatch(/early|question|room|author|local write failed/)
  } finally {
    release()
  }
  await h.reopen(true)
  expect(h.remove).toHaveBeenCalledOnce()
})

it('receives the author echo under a writer lock without losing the matching DELETE result', async () => {
  const h = await deleting()
  const release = blockWrites(h, 'locked')
  try {
    await h.withdraw()
    h.result.resolve({ code: 0 })
    await h.cleanup
  } finally {
    release()
  }
  await h.finish()
  await h.reopen()
  expect(h.remove).toHaveBeenCalledOnce()
})

it('does not delete a new receipt when a refused DELETE and its matching recall could not be saved', async () => {
  const h = await deleting()
  await h.snapshot()
  const [before] = h.store.listPendingTurns()
  const msg = before!.inboundMsg!
  const early = msg.pageDelivery!.early
  if (!early || early === 'claimed') throw Error('missing original receipt')
  await h.withdraw()
  h.store.db.exec("CREATE TEMP TRIGGER keep_row BEFORE DELETE ON pending_turns BEGIN SELECT RAISE(FAIL, 'busy'); END")
  try {
    h.result.resolve({ code: 230006 })
    await h.cleanup
    expect(h.store.listPendingTurns()).toHaveLength(0)
    expect(h.store.hasPendingTurn(h.turn.id)).toBe(false)
  } finally {
    h.store.db.exec('DROP TRIGGER keep_row')
  }
  const next = { ...msg.pageDelivery!, early: { ...early, messageId: 'next', previewHash: 'next-version' } }
  h.store.upsertPendingTurn({ ...before!, inboundMsg: { ...msg, pageDelivery: next } })
  h.shutdown.abort()
  expect(h.store.listPendingTurns()[0]?.inboundMsg?.pageDelivery).toEqual(next)
  expect(h.remove).toHaveBeenCalledOnce()
})
