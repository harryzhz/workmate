import { setImmediate } from 'node:timers/promises'
import { LarkBotConfigSchema, type InboundLarkMessage, type PageCardCheck } from '@workmate/channel-lark'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { ActiveTurnRecord } from '../src/inbound/turn-state-registry.js'
import { createPreviewTurn, discardPreview, finishPage } from '../src/live/preview-turn.js'
import { LiveService } from '../src/live/service.js'
import { BridgeDatabase } from '../src/storage/database.js'
import { deferred, pendingPageFixture } from './live-pending-fixture.js'
import { quantityPage } from './live-page-fixture.js'

const card = { messageId: 'early', chatId: 'room', rootId: 'question', larkAppId: 'app' }
const proposal = { seq: 7, program: quantityPage }

function fixture(withdrawnInput = false) {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const db = new BridgeDatabase(':memory:')
  const shutdown = new AbortController()
  onTestFinished(() => { shutdown.abort(); db.close(); vi.useRealTimers() })
  const bot = LarkBotConfigSchema.parse({ id: 'bot', name: 'Alpha', defaultWorkingDir: '~', enabled: true,
    larkAppId: 'app', larkAppSecret: 'sec_test', experimental: { live: true, livePreview: true }, useInteractiveCard: true })
  const binding = { botId: bot.id, chatId: 'room', chatType: 'group' as const, sessionId: 'session', larkAppId: 'app' }
  const msg: InboundLarkMessage = { ...binding, messageId: 'question', senderType: 'user', senderOpenId: 'author',
    msgType: 'text', text: '/page 数量', rawContent: '{}', mentions: [], imageKeys: [], createTimeMs: Date.now() }
  const store = { db, getBot: () => bot, getEffectiveGroup: () => ({ enabled: true }),
    getBindingBySessionId: () => binding, getManagedSession: () => binding }
  const service = new LiveService({ store: store as never, origin: () => 'https://example.org', signal: shutdown.signal })
  const ack = deferred<typeof card>()
  const send = vi.fn(async () => ({ ...card, messageId: 'final' })).mockImplementationOnce(() => ack.promise)
  const verify = vi.fn(async (_request: PageCardCheck) => card)
  const patch = vi.fn(async () => {})
  const transport = { sendReply: send, pageCardReceipt: verify, patchMessageCard: patch }
  const turn = { ...binding, id: 'turn', targetTurn: 1, userMessageId: 'input', previewInput: true,
    messageId: msg.messageId, inboundMsg: withdrawnInput ? { ...msg, pageSourceRecalled: true } : msg, transport, replyMode: 'reply' } as unknown as ActiveTurnRecord
  const latestItem = { msg, activeTurn: turn, cancelController: new AbortController() }
  const host = { liveAnswers: service, store, isDisposed: () => false, shutdownSignal: shutdown.signal,
    ctx: { logger: { info: vi.fn() } } }
  turn.preview = createPreviewTurn({ bot, sessionId: binding.sessionId, host, transport, batchItems: [latestItem], latestItem,
    executingTurnCtx: { ...msg, batchAllHuman: true, activeTurnIds: [turn.id] },
    decision: { trigger: 'mention', userText: withdrawnInput ? '数量变化' : msg.text, replyMode: 'reply', useCard: true, agentPreset: bot.agentPreset },
    registry: { persistActiveTurn: vi.fn() }, cancelSignal: shutdown.signal, isSilenced: () => false,
    isBatchCancelled: () => false } as never)
  turn.preview?.input(1, 'input')
  const subscribe = () => {
    const id = JSON.stringify(send.mock.calls[0]).match(/#preview\.([\w-]{32})/)![1]!
    return service.previews.subscribe(id, shutdown.signal, vi.fn())
  }
  const deliver = () => finishPage({ msg, transport, service, proposal, session: binding.sessionId,
    replyMode: 'reply', signal: shutdown.signal, cancelled: () => false, footer: { bot }, useCard: true,
    text: '结果', empty: false, record: vi.fn(), warn: vi.fn() }, turn)
  const read = () => service.owner(binding.sessionId, proposal.seq, { op: 'read' })
  return { service, turn, ack, send, verify, patch, subscribe, deliver, read }
}

it.each(['question', 'early'])('keeps a withdrawn %s terminal through generation after the preview expires', async target => {
  const h = fixture()
  h.ack.resolve(card)
  await setImmediate()
  expect(h.subscribe()).toBeDefined()
  h.service.revoke('peer', target, 'room')
  expect(h.subscribe()).toBeUndefined()
  await vi.advanceTimersByTimeAsync(601_000)
  await expect(h.deliver()).rejects.toMatchObject({ retired: true })
  expect(h.send).toHaveBeenCalledOnce()
  expect(h.patch).not.toHaveBeenCalled()
  expect((await h.read()).unavailable).toBe(true)
})

it.each(['room', 'other'])('checks a late preview ACK despite unrelated recall churn, audience %s', async chat => {
  const h = fixture()
  h.service.revoke('peer', card.messageId, chat)
  for (let i = 0; i < 1_010; i++) h.service.revoke('peer', 'unrelated-' + i, 'elsewhere')
  h.ack.resolve(card)
  await setImmediate()
  if (chat === 'other') {
    expect(h.subscribe()).toBeDefined()
    await h.deliver()
    expect(h.patch).toHaveBeenCalledOnce()
    expect((await h.read()).page?.html).toBe(proposal.program)
  } else {
    expect(h.subscribe()).toBeUndefined()
    await expect(h.deliver()).rejects.toMatchObject({ retired: true })
    expect(h.patch).not.toHaveBeenCalled()
    expect((await h.read()).unavailable).toBe(true)
  }
  expect(h.send).toHaveBeenCalledOnce()
})

it.each(['expiry', 'stop', 'fallback'])('allows delivery after confirmed system retirement on %s', async reason => {
  const h = fixture()
  h.ack.resolve(card)
  await setImmediate()
  h.verify.mockImplementation(async request => {
    if (request.action === 'retire') {
      request.onDeleteStart?.()
      h.service.revoke('peer', card.messageId, 'room')
    }
    return card
  })
  if (reason === 'expiry') await vi.advanceTimersByTimeAsync(601_000)
  if (reason === 'stop') await h.turn.preview!.stop()
  if (reason === 'fallback') h.verify.mockRejectedValueOnce(Error('unavailable'))
  await h.deliver()
  expect(h.subscribe()).toBeUndefined()
  expect(h.patch).not.toHaveBeenCalled()
  expect(h.send).toHaveBeenCalledTimes(2)
  expect((await h.read()).page?.html).toBe(proposal.program)
})

it('does not publish a late fallback ACK after its own withdrawal has left the ordinary caches', async () => {
  const h = fixture()
  h.ack.resolve(card)
  await setImmediate()
  await h.turn.preview!.stop()
  const ack = deferred<typeof card>()
  h.send.mockImplementationOnce(() => ack.promise)
  const result = h.deliver()
  await setImmediate()
  expect(h.send).toHaveBeenCalledTimes(2)
  h.service.revoke('peer', 'final', 'room')
  for (let i = 0; i < 1_010; i++) h.service.revoke('peer', 'unrelated-' + i, 'elsewhere')
  ack.resolve({ ...card, messageId: 'final' })
  await expect(result).rejects.toMatchObject({ retired: true })
  expect((await h.read()).unavailable).toBe(true)
  expect(h.send).toHaveBeenCalledTimes(2)
})

it('keeps the original question recoverable after the platform echoes our own delete before ACK', async () => {
  const h = pendingPageFixture()
  h.transport.pageCardReceipt.mockImplementationOnce(async request => {
    if (request.action === 'retire') request.onDeleteStart?.()
    h.recall(h.early.messageId)
    return h.early
  })
  await discardPreview(h.turn, vi.fn(), h.host.liveAnswers)
  expect(h.turn.cancelController!.signal.aborted).toBe(false)
  await h.suspend()
  await h.reopen('ordinary')
})

it('does not mistake an unconfirmed delete for a successful system retirement', async () => {
  const h = fixture()
  h.ack.resolve(card)
  await setImmediate()
  h.verify.mockImplementationOnce(async () => {
    h.service.revoke('peer', card.messageId, 'room')
    for (let i = 0; i < 1_010; i++) h.service.revoke('peer', 'unrelated-' + i, 'elsewhere')
    throw Error('unconfirmed')
  })
  await h.turn.preview!.stop()
  await expect(h.deliver()).rejects.toMatchObject({ retired: true })
  expect(h.send).toHaveBeenCalledOnce()
  expect(h.patch).not.toHaveBeenCalled()
  expect((await h.read()).unavailable).toBe(true)
})

it('does not reopen a preview from a recalled natural input on reload', () => {
  const h = fixture(true)
  expect(h.turn.preview).toBeUndefined()
  expect(h.send).not.toHaveBeenCalled()
})
