import { setImmediate } from 'node:timers/promises'
import { LarkBotConfigSchema, LarkBotTransport, type InboundLarkMessage, type RecalledLarkMessageEvent } from '@workmate/channel-lark'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { AppsGenerator } from '../src/apps/jobs.js'
import { AppsService } from '../src/apps/service.js'
import { TurnStateRegistry } from '../src/inbound/turn-state-registry.js'
import { BridgeDatabase } from '../src/storage/database.js'
import { OutboundCardRepo } from '../src/storage/outbound-card-repo.js'
import { quantityApps } from './apps-fixture.js'

async function fixture() {
  const db = new BridgeDatabase(':memory:')
  const outboundMessageStore = new OutboundCardRepo(db)
  const stop = new AbortController()
  onTestFinished(() => { stop.abort(); outboundMessageStore.close(); db.close() })
  const bot = LarkBotConfigSchema.parse({ id: 'owner', name: 'Alpha', defaultWorkingDir: '~',
    larkAppId: 'app', larkAppSecret: 'test', enabled: true, experimental: { apps: true, appsPreview: true },
    useInteractiveCard: true })
  const binding = { botId: bot.id, sessionId: 'session', larkAppId: 'app', chatId: 'room', chatType: 'group' as const }
  const msg = { ...binding, senderType: 'user', senderOpenId: 'requester', messageId: 'question',
    msgType: 'text', text: '/apps 数量试算', imageKeys: [] } as unknown as InboundLarkMessage
  const store = { db, getBot: () => bot, getEffectiveGroup: () => ({ enabled: true }), listPendingTurns: () => [],
    getBindingBySessionId: () => binding, getManagedSession: () => binding }
  const source = Promise.withResolvers<string>()
  const generate = vi.fn<AppsGenerator>(() => source.promise)
  const service = new AppsService({ store: store as never, generate, origin: () => 'https://example.org', signal: stop.signal })
  const registry = new TurnStateRegistry({ store, appsAnswers: service, isDisposed: () => false,
    connections: { isActiveTransport: () => true }, ctx: { logger: { info: vi.fn(), warn: vi.fn() } },
  } as never)
  const onMessageRecalled = vi.fn((event: RecalledLarkMessageEvent) => {
    registry.handleMessageRecalled(event.botId, peer, event, { cancelMessage: () => false } as never)
  })
  const peer = new LarkBotTransport({ ...bot, id: 'peer', larkAppId: 'peer-app' },
    { onMessage: vi.fn(), onMessageRecalled }, { outboundMessageStore })
  const dispatcher = peer['createEventDispatcher'](() => true)
  async function recall(id = 'preview', type: string | null = 'message_owner', chat = 'room') {
    const count = onMessageRecalled.mock.calls.length + 1
    await dispatcher.invoke({ schema: '2.0', header: { event_type: 'im.message.recalled_v1', event_id: 'event-' + count },
      event: { message_id: id, chat_id: chat, recall_type: type, recall_time: String(Date.now()) },
    }, { needCheck: false })
    await setImmediate()
    expect(onMessageRecalled).toHaveReturnedTimes(count)
  }

  // Both transports and the answer repository use the same SQLite cache. Only SDK calls are replaced.
  const transport = new LarkBotTransport(bot, { onMessage: vi.fn() }, { outboundMessageStore })
  const sdk = platform(transport)
  const record = vi.fn()
  const delivery = { msg, service, transport, turnId: 'turn', session: 'session', signal: stop.signal,
    replyMode: 'new-topic' as const, text: '独立正文', useCard: true, empty: false,
    footer: { bot }, cancelled: () => false, record, warn: vi.fn() }
  const target = { userText: msg.text, agentPreset: 'standard', routeKey: 'route' }
  const receipts = [{ messageId: 'body', chatId: 'room', larkAppId: 'app', rootId: 'question', threadId: 'omt_demo' }]
  expect(service.jobs.start({ delivery, target, receipts, seq: 7, preview: true })).toBe(true)
  generate.mock.calls[0]![0].onDelta('<p>试算数量</p>')
  await setImmediate()
  expect(sdk.reply).toHaveBeenCalledOnce()
  const finish = async () => { source.resolve(quantityApps); await setImmediate() }
  async function settled(published: boolean, sends = published ? 2 : 1) {
    await setImmediate()
    expect(service.jobs.sequences('session')).toEqual([])
    expect(sdk.reply).toHaveBeenCalledTimes(sends)
    expect(record.mock.calls).toEqual(published ? [['final']] : [])
    expect(db.prepare('SELECT count(*) AS n FROM apps_answers').get()?.n).toBe(Number(published))
    const read = await service.owner('session', 7, { op: 'read' })
    expect(read.apps?.html).toBe(published ? quantityApps : undefined)
    if (published) {
      const sent = sdk.reply.mock.calls[1]![0].data.content
      expect(sent).toContain('打开 Apps')
      expect(sent).not.toMatch(/独立正文|#preview\./)
    }
  }
  return { ...sdk, service, bot, delivery, recall, finish, settled, outboundMessageStore }
}

function platform(transport: LarkBotTransport) {
  const deleted = Promise.withResolvers<{ code: number; data?: { message_id: string } }>()
  const sent = Promise.withResolvers<void>()
  const row = { message_id: 'preview', chat_id: 'room', parent_id: 'question', root_id: 'question',
    thread_id: 'omt_demo', msg_type: 'interactive', sender: { sender_type: 'app', id_type: 'app_id', id: 'app' },
    body: { content: '' } }
  const reply = vi.fn(async ({ data }: { data: { content: string } }) => {
    if (!row.body.content) {
      row.body.content = data.content
      return { code: 0, data: row }
    }
    await sent.promise
    return { code: 0, data: { ...row, message_id: 'final', body: data } }
  })
  const get = vi.fn(async () => ({ code: 0, data: { items: [row] } }))
  const patch = vi.fn(async () => ({ code: 230099 }))
  const remove = vi.fn(() => deleted.promise)
  Object.assign(transport, { client: { im: { message: { reply, get, patch, delete: remove } } } })
  return { row, get, patch, remove, reply, deleted, sent }
}

it.each(['none', 'early', 'late', 'direct', 'other chat'])('publishes exactly once after confirmed self-delete (%s)', async echo => {
  const h = await fixture()
  await h.finish()
  expect(h.patch).toHaveBeenCalledOnce()
  expect(h.remove).toHaveBeenCalledOnce()
  if (echo === 'early') await h.recall()
  if (echo === 'direct') h.service.revoke('owner', 'preview', 'room')
  if (echo === 'other chat') await h.recall('preview', 'group_admin', 'elsewhere')
  h.service.jobs.recheck()
  expect(h.reply).toHaveBeenCalledOnce()
  h.deleted.resolve({ code: 0 })
  await setImmediate()
  expect(h.reply).toHaveBeenCalledTimes(2)
  if (echo === 'late') await h.recall()
  h.service.jobs.recheck()
  h.sent.resolve()
  await h.settled(true)
  expect(h.outboundMessageStore.isRecalled('preview')).toBe(true)
  await h.recall()
  expect((await h.service.owner('session', 7, { op: 'read' })).apps?.html).toBe(quantityApps)
  await h.recall('body')
  expect((await h.service.owner('session', 7, { op: 'read' })).unavailable).toBe(true)
})

it.each(['admin', 'unknown', 'missing type', 'question', 'body', 'disable', 'turn', 'recipient', 'version', 'cancel'])(
  'never bypasses a competing %s withdrawal or scope change during DELETE', async reason => {
    const h = await fixture()
    const requests = vi.spyOn(h.delivery.transport, 'appsCardReceipt')
    await h.finish()
    expect(h.remove).toHaveBeenCalledOnce()
    await h.recall()
    if (reason === 'admin') await h.recall('preview', 'group_admin')
    if (reason === 'unknown') await h.recall('preview', 'other')
    if (reason === 'missing type') await h.recall('preview', null)
    if (reason === 'question' || reason === 'body') await h.recall(reason)
    if (reason === 'turn') h.delivery.turnId = 'another-turn'
    if (reason === 'recipient') Object.assign(h.delivery.msg, { senderOpenId: 'another-requester' })
    if (reason === 'version') {
      const query = requests.mock.calls.at(-1)![0]
      expect(query.action).toBe('retire')
      Object.assign(query.receipt, { previewHash: 'replacement' })
    }
    if (reason === 'disable') h.bot.experimental.apps = false
    if (reason === 'cancel') h.service.jobs.cancel(() => true)
    h.deleted.resolve({ code: 0 })
    h.sent.resolve()
    await h.settled(false)
  })

it('stops an owner recall during the verification GET before DELETE is submitted', async () => {
  const h = await fixture()
  const read = Promise.withResolvers<void>()
  h.get.mockImplementationOnce(async () => {
    await read.promise
    return { code: 0, data: { items: [h.row] } }
  })
  await h.finish()
  expect(h.get).toHaveBeenCalledOnce()
  await h.recall()
  read.resolve()
  await h.settled(false)
  expect(h.remove).not.toHaveBeenCalled()
  expect(h.patch).not.toHaveBeenCalled()
})

it.each(['missing ACK', 'wrong ACK', 'refused', 'no echo'])('does not replace a preview on %s', async reason => {
  const h = await fixture()
  await h.finish()
  expect(h.remove).toHaveBeenCalledOnce()
  if (reason !== 'no echo') await h.recall()
  if (reason === 'wrong ACK') h.deleted.resolve({ code: 0, data: { message_id: 'other' } })
  else if (reason === 'refused') h.deleted.resolve({ code: 230006 })
  else h.deleted.reject(Error('unconfirmed'))
  h.sent.resolve()
  await h.settled(false)
})

it.each(['version', 'audience', 'uncertain PATCH', 'withdrawn'])('does not delete or resend on %s during verification', async reason => {
  const h = await fixture()
  if (reason === 'version') h.row.body.content = h.row.body.content.replaceAll(/#preview\.[\w-]+/g, '#preview.different')
  if (reason === 'audience') h.row.chat_id = 'another'
  if (reason === 'uncertain PATCH') h.patch.mockRejectedValueOnce(Error('unconfirmed'))
  if (reason === 'withdrawn') await h.recall()
  h.sent.resolve()
  await h.finish()
  await h.settled(false)
  expect(h.remove).not.toHaveBeenCalled()
  expect(h.patch).toHaveBeenCalledTimes(reason === 'uncertain PATCH' ? 1 : 0)
})

it('honors an administrator recall after the DELETE ACK and before final registration', async () => {
  const h = await fixture()
  await h.finish()
  h.deleted.resolve({ code: 0 })
  await setImmediate()
  expect(h.reply).toHaveBeenCalledTimes(2)
  await h.recall()
  await h.recall('preview', 'group_admin')
  h.sent.resolve()
  await h.settled(false, 2)
})
