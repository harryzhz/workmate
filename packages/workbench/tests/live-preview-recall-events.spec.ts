import { mkdtempSync, rmSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { PassThrough } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import { LarkBotTransport, type InboundLarkMessage, type PageCardCheck, type RecalledLarkMessageEvent } from '@workmate/channel-lark'
import { expect, it, onTestFinished, vi } from 'vitest'
import { TurnStateRegistry, type ActiveTurnRecord } from '../src/inbound/turn-state-registry.js'
import { reconcilePageSend, sendPreviewCard, type PreviewCardReceipt } from '../src/live/preview-card.js'
import { discardPreview, finishPage } from '../src/live/preview-turn.js'
import { LiveService } from '../src/live/service.js'
import { servePreview } from '../src/routes/live-stream.js'
import { LarkBridgeStore } from '../src/store.js'
import { quantityPage as program } from './live-page-fixture.js'

const fence = '说明\n```workmate-page\n'
const receipt = { messageId: 'early', chatId: 'room', larkAppId: 'app', parentId: 'anchor', previewHash: 'fixture' }

function fixture(chatType: 'group' | 'p2p' = 'group') {
  const dir = mkdtempSync(join(tmpdir(), 'page-recalls-'))
  const store = new LarkBridgeStore(dir)
  const shutdown = new AbortController()
  onTestFinished(() => { shutdown.abort(); store.close(); rmSync(dir, { recursive: true, force: true }) })
  const bot = store.upsertBot({ id: 'owner', name: 'Alpha', larkAppId: 'app', larkAppSecret: 'sec_test',
    defaultWorkingDir: dir, useInteractiveCard: true, p2pEnabled: true, experimental: { live: true, livePreview: true } })
  const peer = store.upsertBot({ ...bot, id: 'peer', name: 'Beta', larkAppId: 'peer-app' })
  const origin = { botId: bot.id, chatId: 'room', chatType, larkAppId: bot.larkAppId }
  const msg: InboundLarkMessage = { ...origin, senderType: 'user', senderOpenId: 'author', messageId: 'question',
    replyAnchorMessageId: 'anchor', msgType: 'text', text: '/page 数量', imageKeys: [], rawContent: '{}',
    mentions: [], createTimeMs: Date.now() }
  if (chatType === 'group') store.upsertGroup({ botId: bot.id, chatId: msg.chatId, enabled: true })
  store.upsertBinding({ ...origin, sessionId: 'session', routeKey: 'route', workspaceName: 'demo',
    userOpenId: chatType === 'p2p' ? 'author' : undefined, trigger: chatType === 'p2p' ? 'p2p' : 'mention',
    agentPreset: bot.agentPreset, workingDir: dir, createdAtMs: Date.now(), lastActivityMs: Date.now() })
  const service = new LiveService({ store, origin: () => 'https://example.org', signal: shutdown.signal })
  const preview = service.previews.open(msg, 'session', 'reply', shutdown.signal, () => true)!
  expect(preview.frame(fence + '<p>第一帧</p>')).toBe(true)
  const connect = () => {
    const stream = Object.assign(new PassThrough(), { writeHead: vi.fn((_status: number) => {}) })
    const chunks: string[] = []
    stream.on('data', chunk => chunks.push(chunk.toString()))
    servePreview(stream as unknown as ServerResponse, service.previews, preview.entry.id)
    return { stream, status: stream.writeHead.mock.calls[0]?.[0], body: () => chunks.join('') }
  }
  const patch = vi.fn(async () => {})
  const send = vi.fn(async () => ({ ...receipt, messageId: 'fallback' }))
  const read = vi.fn(async (_request: PageCardCheck) => receipt)
  const transport = { sendReply: send, patchMessageCard: patch, pageCardReceipt: read }
  const deliver = (early: PreviewCardReceipt = receipt) => finishPage({
    service, msg, session: 'session', signal: shutdown.signal, useCard: true,
    text: '说明', replyMode: 'reply', proposal: { seq: 7, program }, empty: false, footer: { bot },
    transport, record: vi.fn(), warn: vi.fn(), cancelled: () => false,
  }, { pageDelivery: { mode: 'explicit', agentPreset: bot.agentPreset, early } })
  return { store, bot, peer, service, msg, preview, connect, patch, send, deliver, read, transport, signal: shutdown.signal }
}

// Dispatch through the SDK without starting a connection. Only the platform sends are mocked.
function recalls({ service, store, peer }: ReturnType<typeof fixture>) {
  const logger = vi.fn()
  const cancelMessage = vi.fn(() => false)
  const registry = new TurnStateRegistry({ store, liveAnswers: service, isDisposed: () => false,
    connections: { isActiveTransport: () => true }, ctx: { logger: { info: logger, warn: logger, error: logger } },
  } as never)
  const onMessageRecalled = vi.fn((event: RecalledLarkMessageEvent) => {
    registry.handleMessageRecalled(event.botId, transport, event, { cancelMessage } as never)
  })
  const transport = new LarkBotTransport(peer, { onMessage: vi.fn(), onMessageRecalled, logger },
    { outboundMessageStore: store.outboundCardRepo })
  const dispatcher = transport['createEventDispatcher'](() => true)
  let count = 0
  async function dispatch(messageId: string, chatId = 'room') {
    await dispatcher.invoke({ schema: '2.0', header: { event_type: 'im.message.recalled_v1', event_id: 'event-' + ++count },
      event: { message_id: messageId, chat_id: chatId, recall_type: 'message_owner', recall_time: String(Date.now()) },
    }, { needCheck: false })
    await setImmediate()
    expect(onMessageRecalled).toHaveReturnedTimes(count)
    expect(onMessageRecalled).toHaveBeenLastCalledWith(expect.objectContaining({ botId: peer.id, messageId, chatId }))
  }
  return { dispatch, cancelMessage, logger }
}

function preventWrite(store: LarkBridgeStore, fault: 'locked' | 'marker') {
  if (fault === 'marker') {
    store.db.exec(`CREATE TEMP TRIGGER deny_marker BEFORE INSERT ON outbound_card_contents
      WHEN NEW.text = '' BEGIN SELECT RAISE(FAIL, 'test marker failed'); END`)
    return () => store.db.exec('DROP TRIGGER deny_marker')
  }
  store.db.exec('PRAGMA busy_timeout = 0')
  const writer = new DatabaseSync(store.db.dbPath)
  writer.exec('BEGIN IMMEDIATE')
  return () => writer.close()
}

const faults = (['locked', 'marker'] as const).flatMap(fault =>
  ['question', 'anchor', 'early'].flatMap(target => [true, false].map(beforeAck => ({ fault, target, beforeAck }))))

it.each(faults)('stops cross-partner $target recall with $fault beforeAck=$beforeAck', async ({ fault, target, beforeAck }) => {
  const h = fixture()
  const { dispatch, logger } = recalls(h)
  const ready = await h.service.prepare(h.msg, 'session', 7, program, 'reply')
  expect(ready).toBeDefined()
  if (!beforeAck) expect(h.preview.confirm(receipt)).toBe(true)
  const original = h.connect()
  expect(original.status).toBe(beforeAck ? 403 : 200)

  const release = preventWrite(h.store, fault)
  try {
    await dispatch(target)
    expect(logger).toHaveBeenCalledWith('error', expect.any(String))
    if (!beforeAck) {
      expect(original.stream.writableEnded).toBe(true)
      expect(original.body()).toMatch(/"type":"(?:abort|revoke)"/)
    }
  } finally {
    release()
  }
  if (beforeAck) expect(h.preview.confirm(receipt)).toBe(false)
  expect(h.preview.frame(fence + '<p>迟到画面</p>')).toBe(false)
  expect(original.body()).not.toContain('迟到画面')
  expect(h.connect().status).toBe(403)
  expect(ready!.delivered([receipt])).toBe(false)
  await expect(h.deliver()).rejects.toMatchObject({ retired: true })
  expect(h.patch).not.toHaveBeenCalled()
  expect(h.send).not.toHaveBeenCalled()
  expect(h.store.db.prepare('SELECT 1 FROM live_answers LIMIT 1').get()).toBeUndefined()
  expect((await h.service.owner('session', 7, { op: 'read' })).unavailable).toBe(true)
})

it.each([
  ['group', 'elsewhere', 'question'], ['group', 'room', 'unrelated'], ['p2p', 'room', 'question'],
] as const)('preserves the %s preview on an unrelated peer recall in %s of %s', async (chatType, chat, message) => {
  const h = fixture(chatType)
  const { dispatch } = recalls(h)
  const release = preventWrite(h.store, 'marker')
  try {
    await dispatch(message, chat)
  } finally {
    release()
  }
  expect(h.preview.confirm(receipt)).toBe(true)
  expect(h.connect().status).toBe(200)
  await h.deliver()
  expect(h.patch).toHaveBeenCalledOnce()
  expect(h.send).not.toHaveBeenCalled()
  expect((await h.service.owner('session', 7, { op: 'read' })).page?.html).toBe(program)
})

it('deduplicates ordinary inbound cancellation per partner while sharing group revocation', async () => {
  const h = fixture()
  const peer = recalls(h)
  const author = recalls({ ...h, peer: h.bot })
  expect(h.preview.confirm(receipt)).toBe(true)
  await peer.dispatch('question')
  expect(h.connect().status).toBe(403)
  await peer.dispatch('question')
  await author.dispatch('question')
  expect(peer.cancelMessage).toHaveBeenCalledOnce()
  expect(author.cancelMessage).toHaveBeenCalledOnce()
})


it.each(['group', 'p2p'] as const)('derives %s readback scope from the input for new and restored cards', async chatType => {
  const h = fixture(chatType)
  const input = { msg: h.msg, transport: h.transport, signal: h.signal, replyMode: 'reply' as const }
  const expected = chatType === 'p2p' ? h.bot.id : undefined
  const early = await sendPreviewCard({ ...input, entry: h.preview.entry, cancelled: () => false })
  expect(early.privateBotId).toBe(expected)
  await reconcilePageSend(input, 'anchor', {}, Date.now() + 3000)
  // Test an old private receipt without scope and a group receipt with a stale private owner.
  const saved = chatType === 'p2p' ? receipt : { ...receipt, privateBotId: 'peer' }
  await h.deliver(saved)
  await discardPreview({ inboundMsg: h.msg, pageDelivery: { early: saved }, transport: h.transport } as unknown as ActiveTurnRecord, vi.fn())
  expect(h.read.mock.calls.map(([query]) => query.action)).toEqual(['send', 'verify', 'retire'])
  for (const [query] of h.read.mock.calls) expect(query.receipt.privateBotId).toBe(expected)
})
