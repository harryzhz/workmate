import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { InMemoryOutboundMessageContentStore, LarkBotConfigSchema, LarkBotTransport,
  type InboundLarkMessage } from '@workmate/channel-lark'
import { BridgeDatabase } from '../src/storage/database.js'
import { LiveService } from '../src/live/service.js'
import { deliverLive, retirePreviewCard, sendPreviewCard } from '../src/live/delivery.js'
import { quantityPage } from './live-page-fixture.js'

const entry = { origin: 'https://example.org', id: 'a'.repeat(32) }
const proposal = { seq: 7, program: quantityPage }
const signature = '署名'
const labels = '📌 话题 · 署名 · 模型'
const longText = '正文'.repeat(3800)
const thread = 'omt_demo'
const msg = { botId: 'bot', chatId: 'room', chatType: 'group', messageId: 'source', larkAppId: 'app',
  senderType: 'user', senderOpenId: 'author' } as InboundLarkMessage
const footer = { bot: { replyFooterEnabled: true, replyFooterTopicTitle: true, replyFooterModel: true,
  replyFooterSignature: true, signature, dshSessionLinkInCard: true }, topicTitle: '话题', modelLabel: '模型' }
afterEach(() => { vi.useRealTimers() })

function fixture() {
  const db = new BridgeDatabase(':memory:')
  onTestFinished(() => db.close())
  const bot = LarkBotConfigSchema.parse({ id: 'bot', name: '示例', larkAppId: 'app', larkAppSecret: 'sec_test',
    defaultWorkingDir: '~', enabled: true, experimental: { live: true } })
  const bind = { ...msg, sessionId: 'session' }
  const stop = new AbortController()
  const service = new LiveService({ signal: stop.signal, origin: () => entry.origin, store: { db, getBot: () => bot,
    getEffectiveGroup: () => ({ enabled: true }), getBindingBySessionId: () => bind, getManagedSession: () => bind } as never })
  const store = new InMemoryOutboundMessageContentStore()
  const transport = new LarkBotTransport(bot, { onMessage: () => {} }, { outboundMessageStore: store })
  const scope = {
    parent_id: 'source', root_id: 'source', thread_id: thread, chat_id: 'room', msg_type: 'interactive',
    sender: { sender_type: 'app', id_type: 'app_id', id: 'app' },
  }
  const cards = new Map<string, string>()
  const row = (id: string) => ({ ...scope, message_id: id, body: { content: cards.get(id) } })
  const get = vi.fn(async () => ({ code: 0, data: { items: [row('early')] } }))
  const remove = vi.fn(async () => ({ code: 0 }))
  const list = vi.fn(async () => ({ code: 0, data: { items: [...cards.keys()].map(row) } }))
  const reply = vi.fn(async ({ data }: { data: { content: string } }) => {
    const id = cards.size ? 'part-' + cards.size : 'early'
    cards.set(id, data.content)
    return { code: 0, data: row(id) }
  })
  const patch = vi.fn(async ({ data }: { data: { content: string } }) => {
    cards.set('early', data.content)
    return { code: 0 }
  })
  Object.assign(transport, { client: { im: { message: { get, delete: remove, list, reply, patch } } } })
  const common = { msg, transport, replyMode: 'new-topic' as const, signal: stop.signal, cancelled: () => false }
  const record = vi.fn()
  const onPublished = vi.fn()
  const onPreviewRevoked = vi.fn()
  const request = { ...common, service, session: 'session', proposal, text: '完整正文', useCard: true, empty: false,
    footer, record, onPublished, onPreviewRevoked, warn: vi.fn() }
  const send = () => sendPreviewCard({ ...common, entry })
  const read = () => service.owner(request.session, proposal.seq, { op: 'read' })
  return { service, transport, store, stop, cards, row, get, remove, list, patch, reply, request, send, read }
}

it('updates only the original private card and publishes only after its verified final receipt', async () => {
  const { send, read, request, cards, reply, patch, store, service } = fixture()
  const earlyCard = await send()
  expect(earlyCard.messageId).toBe('early')
  expect(JSON.stringify(earlyCard)).not.toContain(entry.id)
  expect(cards.get('early')).toContain('#preview.' + entry.id)
  expect(store.getMany(['early']).size).toBe(0)
  expect((await service.sidebar({ op: 'read', id: entry.id })).unavailable).toBe(true)
  expect((await read()).unavailable).toBe(true)
  const result = await deliverLive({ ...request, earlyCard })
  expect(result.sent.messageId).toBe('early')
  expect(request.record.mock.calls).toEqual([['early']])
  expect(request.onPublished).toHaveBeenCalledTimes(1)
  expect(request.onPreviewRevoked).not.toHaveBeenCalled()
  expect(reply).toHaveBeenCalledTimes(1)
  expect(patch).toHaveBeenCalledTimes(1)
  expect(patch).toHaveBeenCalledWith(expect.objectContaining({ path: { message_id: 'early' } }))
  const final = cards.get('early')!
  expect(JSON.parse(final).config.enable_forward).toBe(false)
  expect(final).toContain(request.text)
  expect(final).toContain(labels)
  expect(final).not.toMatch(/preview\.|ticket=|接管会话/)
  const id = new URL(JSON.parse(final).body.elements[1].behaviors[0].default_url).hash.slice(1)
  expect(id).not.toBe(entry.id)
  expect((await service.sidebar({ id, op: 'read' })).page?.html).toBe(proposal.program)
  expect((await service.sidebar({ id: entry.id, op: 'read' })).unavailable).toBe(true)
})

it('keeps the confirmed first segment, routes the rest in order and puts the button and footer only on the tail', async () => {
  const { send, read, request, cards, reply, patch } = fixture()
  const earlyCard = await send()
  const result = await deliverLive({ ...request, earlyCard, text: longText })
  expect(patch).toHaveBeenCalledTimes(1)
  expect(result.sent.partMessageIds).toEqual(['early', 'part-1', 'part-2'])
  expect(reply).toHaveBeenCalledTimes(3)
  const parts = [...cards.values()]
  for (const part of parts.slice(0, -1)) expect(part).not.toMatch(/打开交互页|署名|模型|workmate-live/)
  expect(parts.at(-1)).toContain('打开交互页')
  expect(parts.at(-1)).toContain(labels)
  expect(parts.every(c => JSON.parse(c).config.enable_forward === false)).toBe(true)
  expect(parts.map(c => JSON.parse(c).body.elements[0].content).join('')).toBe(longText)
  expect((await read()).page?.html).toBe(proposal.program)
})

it.each(['rejected', 'unknown', 'missing receipt', 'wrong target', 'wrong parent', 'cancelled'])(
  'does not retry an early card after %s', async reason => {
    const { send, read, reply, row, stop } = fixture()
    if (reason === 'rejected') reply.mockResolvedValueOnce({ code: 230099, data: row('wrong') })
    if (reason === 'unknown') reply.mockRejectedValueOnce(new Error('disconnected'))
    if (reason === 'missing receipt') reply.mockResolvedValueOnce({ code: 0, data: row('') })
    if (reason === 'wrong target') reply.mockResolvedValueOnce({ code: 0, data: { ...row('early'), chat_id: 'elsewhere' } })
    if (reason === 'wrong parent') reply.mockResolvedValueOnce({ code: 0, data: { ...row('early'), parent_id: 'other' } })
    if (reason === 'cancelled') stop.abort()
    const outcome = ['rejected', 'cancelled'].includes(reason) ? reason : 'unknown'
    await expect(send()).rejects.toMatchObject({ outcome })
    expect(reply).toHaveBeenCalledTimes(reason === 'cancelled' ? 0 : 1)
    expect((await read()).unavailable).toBe(true)
  })

it.each(['lost ACK', 'wrong ACK', 'numeric socket error', 'placeholder', 'stale', 'unknown', 'explicit rejection'])(
  'settles PATCH once using only the matching platform version (%s)', async reason => {
    const { send, read, request, patch, reply, cards, remove } = fixture()
    const earlyCard = await send()
    patch.mockImplementationOnce(async ({ data }) => {
      if (reason === 'explicit rejection') return { code: 230099 }
      if (reason === 'numeric socket error') throw Object.assign(Error('connection timed out'), { code: 10060 })
      if (reason === 'placeholder') cards.set('early', '请升级至最新版本客户端，以查看内容')
      if (reason === 'lost ACK') cards.set('early', data.content)
      if (reason === 'wrong ACK') return { code: 0, data: { message_id: 'other' } }
      if (reason === 'stale') {
        const body = JSON.parse(data.content)
        body.body.elements[0].element_id = 'other'
        cards.set('early', JSON.stringify(body))
      }
      throw Error('disconnected')
    })
    const run = deliverLive({ ...request, earlyCard })
    if (reason === 'lost ACK' || reason === 'explicit rejection') {
      await run
      expect((await read()).page?.html).toBe(proposal.program)
      expect(request.onPublished).toHaveBeenCalledOnce()
    } else {
      await expect(run).rejects.toThrow('未确认')
      expect((await read()).unavailable).toBe(true)
      expect(request.onPublished).not.toHaveBeenCalled()
    }
    const rejected = reason === 'explicit rejection'
    expect(reply).toHaveBeenCalledTimes(rejected ? 2 : 1)
    expect(remove).toHaveBeenCalledTimes(rejected ? 1 : 0)
    expect(request.onPreviewRevoked).toHaveBeenCalledTimes(rejected ? 1 : 0)
    expect(patch).toHaveBeenCalledTimes(1)
  })

it.each([true, false])('recovers a lost tail receipt only with exact platform evidence (present=%s)', async found => {
  const { send, read, request, patch, reply, cards, list } = fixture()
  const earlyCard = await send()
  reply.mockImplementationOnce(async ({ data }) => {
    if (found) cards.set('missing', data.content)
    throw Error('disconnected')
  })
  const run = deliverLive({ ...request, earlyCard, text: longText })
  if (found) {
    expect((await run).sent.partMessageIds).toEqual(['early', 'missing', 'part-2'])
    expect((await read()).page?.html).toBe(proposal.program)
  } else {
    await expect(run).rejects.toThrow('未确认')
    expect((await read()).unavailable).toBe(true)
  }
  expect(list).toHaveBeenCalledTimes(1)
  expect(reply).toHaveBeenCalledTimes(found ? 3 : 2)
  expect(patch).toHaveBeenCalledTimes(1)
})

it('never patches or deletes a card if the platform no longer proves the original preview', async () => {
  const { send, read, request, cards, reply, patch, remove } = fixture()
  const earlyCard = await send()
  cards.set('early', '请升级至最新版本客户端，以查看内容')
  await deliverLive({ ...request, earlyCard })
  expect(request.onPreviewRevoked).toHaveBeenCalledOnce()
  expect(patch).not.toHaveBeenCalled()
  expect(remove).not.toHaveBeenCalled()
  expect(reply).toHaveBeenCalledTimes(2)
  expect((await read()).page?.html).toBe(proposal.program)
})

it('retires only a verified preview, never the committed card', async () => {
  const { send, request, remove, transport } = fixture()
  const earlyCard = await send()
  await deliverLive({ ...request, earlyCard })
  await expect(retirePreviewCard(transport, earlyCard)).rejects.toThrow('未确认')
  expect(remove).not.toHaveBeenCalled()
})

it.each(['cancel', 'recall', 'timeout'])('never commits a late PATCH after %s', async reason => {
  vi.useFakeTimers()
  const { send, read, request, service, stop, patch, reply, remove, store } = fixture()
  const earlyCard = await send()
  const held = Promise.withResolvers<{ code: number }>()
  const started = Promise.withResolvers<void>()
  patch.mockImplementationOnce(async () => { started.resolve(); return held.promise })
  const run = deliverLive({ ...request, earlyCard }).catch(error => error)
  await started.promise
  if (reason === 'cancel') stop.abort()
  if (reason === 'recall') service.revoke('bot', 'early', 'room')
  if (reason === 'timeout') await vi.advanceTimersByTimeAsync(5000)
  expect(await run).toBeInstanceOf(Error)
  held.resolve({ code: 0 })
  await vi.advanceTimersByTimeAsync(1)
  expect((await read()).unavailable).toBe(true)
  expect(request.onPublished).not.toHaveBeenCalled()
  expect(store.getMany(['early']).size).toBe(0)
  expect(patch).toHaveBeenCalledOnce()
  expect(reply).toHaveBeenCalledOnce()
  expect(remove).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it.each([false, true])('never resends a long first segment after its PATCH loses the ACK (edited=%s)', async edited => {
  const { send, read, request, cards, reply, patch, get, remove } = fixture()
  const earlyCard = await send()
  patch.mockImplementationOnce(async ({ data }) => {
    const { body } = JSON.parse(data.content)
    expect(body.elements).toHaveLength(1)
    if (edited) body.elements[0].content = '其他正文'
    cards.set('early', JSON.stringify({ schema: '2.0', config: { streaming_mode: false }, body }))
    throw Error('connection lost')
  })
  const result = deliverLive({ ...request, earlyCard, text: longText })
  if (edited) {
    await expect(result).rejects.toThrow('未确认')
    expect((await read()).unavailable).toBe(true)
    expect(reply).toHaveBeenCalledOnce()
    expect(request.record).not.toHaveBeenCalled()
  } else {
    expect((await result).sent.partMessageIds).toEqual(['early', 'part-1', 'part-2'])
    expect(request.record.mock.calls.flat()).toEqual(['early', 'part-1', 'part-2'])
    expect(reply).toHaveBeenCalledTimes(3)
    expect((await read()).page?.html).toBe(proposal.program)
  }
  expect(patch).toHaveBeenCalledOnce()
  expect(get).toHaveBeenCalledTimes(2)
  expect(remove).not.toHaveBeenCalled()
})

it('ends delivery if the platform confirms a recall during preflight', async () => {
  const { send, read, request, patch, get, reply, remove } = fixture()
  const earlyCard = await send()
  get.mockResolvedValueOnce({ code: 230006, data: { items: [] } })
  await expect(deliverLive({ ...request, earlyCard })).rejects.toMatchObject({ retired: true })
  expect((await read()).unavailable).toBe(true)
  expect(patch).not.toHaveBeenCalled()
  expect(reply).toHaveBeenCalledOnce()
  expect(remove).not.toHaveBeenCalled()
})

it('checks a missing final ACK against the exact version even when preview creation was uncertain', async () => {
  const { request, reply, list, cards, read, patch } = fixture()
  reply.mockImplementationOnce(async ({ data }) => {
    cards.set('final', data.content)
    throw Error('disconnected')
  })
  const result = await deliverLive({ ...request, previewAttempt: true })
  expect(result.sent.messageId).toBe('final')
  expect(reply).toHaveBeenCalledOnce()
  expect(patch).not.toHaveBeenCalled()
  expect(list).toHaveBeenCalledOnce()
  expect((await read()).page?.html).toBe(proposal.program)
})

it('stops fallback when a peer reports withdrawal while retirement is unconfirmed', async () => {
  const { send, request, service, patch, remove, reply, read } = fixture()
  const earlyCard = await send()
  patch.mockResolvedValueOnce({ code: 230099 })
  remove.mockImplementationOnce(async () => {
    service.revoke('peer', earlyCard.messageId, msg.chatId)
    throw Error('unconfirmed')
  })
  await expect(deliverLive({ ...request, earlyCard })).rejects.toMatchObject({ retired: true })
  expect(reply).toHaveBeenCalledOnce()
  expect((await read()).unavailable).toBe(true)
})
