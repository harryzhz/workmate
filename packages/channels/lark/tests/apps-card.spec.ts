import { expect, it, vi } from 'vitest'
import {
  buildAppsPreviewCard, InMemoryOutboundMessageContentStore, LarkBotConfigSchema, LarkBotTransport,
  appsReplyParts, appsLinks, previewCardHash, stripCapabilityLinks,
} from '../src/index.js'
import { recallCard } from '../src/card-update.js'
import { publicMessageBody } from '../src/capability-links.js'

const entry = { origin: 'https://example.org', id: 'a'.repeat(32) }
const bot = LarkBotConfigSchema.parse({
  id: 'bot', name: '示例', larkAppId: 'app', larkAppSecret: 'sec_test', defaultWorkingDir: '~',
})
const preview = buildAppsPreviewCard(entry)
const receipt = {
  messageId: 'early', parentId: 'source', chatId: 'room', rootId: 'root', threadId: 'omt_demo',
  larkAppId: bot.larkAppId, previewHash: previewCardHash(entry),
}
const platform = (card: unknown) => ({
  message_id: 'early', parent_id: 'source', root_id: 'root', thread_id: 'omt_demo', chat_id: 'room',
  msg_type: 'interactive', sender: { id: bot.larkAppId, id_type: 'app_id', sender_type: 'app' },
  body: { content: JSON.stringify(card) },
})

function deferredAck() {
  let resolve!: (result: { code: number }) => void
  const promise = new Promise<{ code: number }>(done => { resolve = done })
  return { promise, resolve }
}

function fixture() {
  const store = new InMemoryOutboundMessageContentStore()
  const logger = vi.fn()
  const transport = new LarkBotTransport(bot, { onMessage: () => {}, logger }, { outboundMessageStore: store })
  const get = vi.fn().mockResolvedValue({ code: 0, data: { items: [platform(preview)] } })
  const remove = vi.fn().mockResolvedValue({ code: 0 })
  const patch = vi.fn().mockResolvedValue({ code: 0 })
  const list = vi.fn()
  Object.assign(transport, { client: { im: { message: { get, delete: remove, patch, list } } } })
  const budget = { signal: new AbortController().signal, deadlineMs: Date.now() + 3000 }
  const verify = () => transport.appsCardReceipt({ action: 'verify', receipt, ...budget })
  return { store, transport, get, remove, patch, list, budget, verify, logger }
}

it('restricts the preview card to a single non-forwardable button and never exposes its grant through public history', () => {
  expect(preview.config.enable_forward).toBe(false)
  expect(preview.body.elements).toHaveLength(1)
  const button = preview.body.elements[0]!
  expect(button.text.content).toBe('打开 Apps')
  const urls = button.behaviors[0]!
  const target = 'https://example.org/workmate-apps#preview.' + entry.id
  expect(urls.default_url).toBe(target)
  expect(urls.ios_url).toBe(target)
  expect(urls.android_url).toBe(target)
  expect(new URL(urls.pc_url).searchParams.get('url')).toBe(target)
  expect(appsLinks(entry).apps).not.toBe(target)
  const raw = publicMessageBody(JSON.stringify(preview))
  expect(() => JSON.parse(raw)).not.toThrow()
  expect(raw).not.toContain(entry.id)
  for (const secret of [target, urls.pc_url, encodeURIComponent(urls.pc_url), '#preview.' + entry.id, 'preview%2E' + entry.id]) {
    expect(stripCapabilityLinks(secret)).not.toContain(entry.id)
  }
})

it.each(['workmate-apps', 'workmate-live'])('keeps %s capabilities out of history even inside encoded AppLinks', route => {
  const target = 'https://example.org/' + route + '#' + entry.id
  const appLink = 'https://applink.feishu.cn/client/web_url/open?url=' + encodeURIComponent(target)
  for (const value of [target, appLink, encodeURIComponent(appLink), encodeURIComponent(encodeURIComponent(appLink))]) {
    expect(stripCapabilityLinks(value)).not.toContain(entry.id)
    expect(publicMessageBody(JSON.stringify({ href: value }))).not.toContain(entry.id)
  }
  expect(stripCapabilityLinks('https://example.org/help/apps')).toBe('https://example.org/help/apps')
})

it('checks the platform multi-url representation, including every client destination', async () => {
  const { get, verify } = fixture()
  const source = preview.body.elements[0]!.behaviors[0]!
  const multi = { url: source.default_url, pc_url: source.pc_url, ios_url: source.ios_url, android_url: source.android_url }
  async function check(links: Record<string, unknown>) {
    const card = { schema: '2.0', config: { streaming_mode: false },
      body: { elements: [{ tag: 'button', text: preview.body.elements[0]!.text, multi_url: links }] } }
    get.mockResolvedValueOnce({ code: 0, data: { items: [platform(card)] } })
    return verify()
  }
  expect(await check(multi)).toMatchObject({ messageId: 'early', chatId: 'room' })
  expect(get).toHaveBeenCalledWith({ params: { card_msg_content_type: 'user_card_content' }, path: { message_id: 'early' } })
  for (const key of Object.keys(multi)) {
    expect(await check({ ...multi, [key]: 'https://example.org/other' })).toBeUndefined()
  }
  expect(await check({ ...multi, pc_url: multi.pc_url + '&url=other' })).toBeUndefined()
})

it.each(['id', 'app', 'chat', 'thread', 'parent', 'root', 'forwardable', 'deleted', 'wrong version', 'placeholder', 'code'])(
  'never deletes a preview on uncertain or conflicting platform evidence (%s)', async reason => {
    const { transport, get, remove, store, budget } = fixture()
    store.record({ messageId: 'early', botId: 'bot', chatId: 'room', text: '公开正文', updatedAtMs: Date.now() })
    const row = { ...platform(preview), update_time: String(Date.now()), deleted: false }
    if (reason === 'id') row.message_id = 'other'
    if (reason === 'app') row.sender.id = 'other'
    if (reason === 'chat') row.chat_id = 'other'
    if (reason === 'thread') row.thread_id = 'omt_other'
    if (reason === 'parent') row.parent_id = 'other'
    if (reason === 'root') row.root_id = 'other'
    if (reason === 'deleted') row.deleted = true
    if (reason === 'wrong version') row.body = platform(buildAppsPreviewCard({ ...entry, id: 'b'.repeat(32) })).body
    if (reason === 'forwardable') row.body = platform({ ...preview, config: { enable_forward: true } }).body
    if (reason === 'placeholder') row.body.content = '请升级至最新版本客户端，以查看内容'
    get.mockResolvedValueOnce({ code: reason === 'code' ? 400 : 0, data: { items: [row] } })
    const onDeleteStart = vi.fn()
    const check = transport.appsCardReceipt({ action: 'retire', receipt, onDeleteStart, ...budget })
    if (reason === 'deleted') await expect(check).rejects.toMatchObject({ code: 230006 })
    else if (reason === 'code') await expect(check).rejects.toMatchObject({ code: 400 })
    else expect(await check).toBeUndefined()
    expect(onDeleteStart).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
  })

it('opens the self-recall window only after GET and accepts an early echo only with a successful DELETE', async () => {
  const { store, get, remove, transport, budget } = fixture()
  const order: string[] = []
  get.mockImplementationOnce(async () => {
    order.push('get')
    return { code: 0, data: { items: [platform(preview)] } }
  })
  const onDeleteStart = () => { order.push('ready') }
  remove.mockImplementationOnce(async () => {
    order.push('delete')
    recallCard(store, receipt.messageId, 'peer', receipt.chatId)
    return { code: 0, data: {} }
  })
  const result = transport.appsCardReceipt({ action: 'retire', receipt, onDeleteStart, ...budget })
  expect(order).toEqual(['get'])
  await expect(result).resolves.toMatchObject({ messageId: receipt.messageId })
  expect(order).toEqual(['get', 'ready', 'delete'])
  expect(remove).toHaveBeenCalledOnce()
  expect(remove).toHaveBeenCalledWith({ path: { message_id: receipt.messageId } })
})

it('keeps a verified DELETE and cancels a matching pending PATCH when the local cache throws', async () => {
  const { store, transport, remove, budget, logger, patch } = fixture()
  const ack = deferredAck()
  patch.mockImplementationOnce(() => ack.promise)
  const update = transport.patchMessageCard(receipt.messageId, preview, { appsReceipt: receipt, throwOnError: true })
  const cancelled = expect(update).rejects.toThrow('撤回')
  vi.spyOn(store, 'recall').mockImplementationOnce(() => {
    throw Object.assign(Error('sensitive cache failure'), { code: 230006 })
  })
  const result = await transport.appsCardReceipt({ action: 'retire', receipt, ...budget })
  expect(result).toMatchObject({ messageId: receipt.messageId, chatId: receipt.chatId, larkAppId: bot.larkAppId })
  expect(remove).toHaveBeenCalledOnce()
  expect(logger).toHaveBeenCalledWith('error', expect.stringContaining('缓存'))
  expect(JSON.stringify(logger.mock.calls)).not.toMatch(/sensitive|early|room/)
  ack.resolve({ code: 0 })
  await cancelled
  expect(store.getMany([receipt.messageId]).size).toBe(0)
})

it.each(['withdraw during read', 'throw', 'abort', 'recall'])('does not submit DELETE after %s', async reason => {
  const { transport, store, get, remove, budget } = fixture()
  const cancel = new AbortController()
  const recall = () => recallCard(store, receipt.messageId, 'peer', receipt.chatId)
  const onDeleteStart = vi.fn(() => {
    if (reason === 'throw') throw Error('cancelled by owner')
    if (reason === 'abort') cancel.abort()
    if (reason === 'recall') recall()
  })
  const result = transport.appsCardReceipt({ ...budget, action: 'retire', receipt, signal: cancel.signal, onDeleteStart })
  expect(get).toHaveBeenCalledOnce()
  if (reason === 'withdraw during read') recall()
  await expect(result).rejects.toThrow()
  expect(onDeleteStart).toHaveBeenCalledTimes(reason === 'withdraw during read' ? 0 : 1)
  expect(remove).not.toHaveBeenCalled()
})

it('does not accept a late DELETE acknowledgement after cancellation', async () => {
  const { transport, remove, store, budget } = fixture()
  const cancel = new AbortController()
  const ack = deferredAck()
  remove.mockImplementationOnce(() => {
    cancel.abort()
    return ack.promise
  })
  const result = transport.appsCardReceipt({ ...budget, action: 'retire', receipt, signal: cancel.signal })
  await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce())
  ack.resolve({ code: 0 })
  await expect(result).rejects.toThrow()
  expect(store.isRecalled(receipt.messageId)).toBe(false)
})

it.each([
  ['missing code', {}], ['rejection', { code: 400 }], ['string code', { code: '0' }],
  ['invalid data', { code: 0, data: [] }], ['wrong id', { code: 0, data: { message_id: 'other' } }],
  ['wrong chat', { code: 0, data: { chat_id: 'elsewhere' } }], ['not deleted', { code: 0, data: { deleted: false } }],
] as const)('does not mark an uncertain DELETE as successful (%s)', async (_, response) => {
  const { transport, remove, store, budget } = fixture()
  remove.mockResolvedValueOnce(response)
  const onDeleteStart = vi.fn()
  await expect(transport.appsCardReceipt({ action: 'retire', receipt, onDeleteStart, ...budget })).rejects.toThrow()
  expect(onDeleteStart).toHaveBeenCalledOnce()
  expect(remove).toHaveBeenCalledOnce()
  expect(store.isRecalled(receipt.messageId)).toBe(false)
})

it('requires the exact message id on a PATCH response and scopes its cache to the original chat', async () => {
  const { patch, transport, store, budget } = fixture()
  const card = { schema: '2.0', body: { elements: [{ tag: 'markdown', content: '公开正文' }] } }
  const options = { appsReceipt: receipt, signal: budget.signal, httpDeadlineMs: budget.deadlineMs, throwOnError: true }
  patch.mockResolvedValueOnce({ code: 0, data: { message_id: 'other' } })
  await expect(transport.patchMessageCard('early', card, options)).rejects.toThrow()
  expect(store.getMany(['early']).size).toBe(0)
  await transport.patchMessageCard('early', card, options)
  expect(store.getMany(['early'], 'room').get('early')).toBe('公开正文')
  expect(store.getMany(['early'], 'other').size).toBe(0)
})

it('does not certify matching text, a duplicate version or a cache entry when recovering a send', async () => {
  const { store, transport, list, budget } = fixture()
  const body = { bot: { ...bot, replyFooterEnabled: false } }
  const card = () => appsReplyParts('同一段文字', body, true, entry, 'preview')[0]!.card!
  const expected = card()
  store.record({ messageId: 'early', text: '同一段文字', updatedAtMs: Date.now() })
  const resolve = (items: unknown[]) => {
    list.mockResolvedValueOnce({ code: 0, data: { items } })
    return transport.appsCardReceipt({ action: 'send', receipt, card: expected, ...budget })
  }
  expect(await resolve([])).toBeUndefined()
  expect(await resolve([platform(card())])).toBeUndefined()
  expect(await resolve([platform(expected), { ...platform(expected), message_id: 'other' }])).toBeUndefined()
  expect(await resolve([platform(card()), platform(expected)])).toMatchObject({ messageId: 'early' })
})

it.each(['short', 'long'])('confirms the exact PATCH version after user_card_content normalization (%s)', async size => {
  const { transport, get, budget } = fixture()
  const text = size === 'short' ? '完整正文' : '正文'.repeat(3800)
  const footer = { bot: { ...bot, replyFooterEnabled: true, replyFooterSignature: true, signature: '署名' } }
  const parts = appsReplyParts(text, footer, true, entry, 'preview')
  const expected = parts[0]!.card!
  const { elements } = JSON.parse(JSON.stringify(expected)).body
  const first = elements[0]
  expect(first.element_id).toBeTruthy()
  expect(elements.length).toBe(size === 'short' ? 4 : 1)
  for (const [index, item] of elements.entries()) {
    // The platform assigns missing IDs and serializes appsButton as multi_url.
    item.element_id ??= 'assigned_' + index
    if (item.tag !== 'button') continue
    const { default_url, pc_url, ios_url, android_url } = item.behaviors[0]
    item.multi_url = { url: default_url, pc_url, ios_url, android_url }
    delete item.behaviors
  }
  async function verify(firstElement: unknown, rest = elements.slice(1)) {
    const card = { schema: '2.0', config: { streaming_mode: false }, body: { elements: [firstElement, ...rest] } }
    get.mockResolvedValueOnce({ code: 0, data: { items: [platform(card)] } })
    return transport.appsCardReceipt({ ...budget, action: 'patch', receipt, card: expected })
  }
  expect(await verify(first)).toMatchObject({ messageId: 'early' })
  expect(await verify({ ...first, element_id: undefined })).toBeUndefined()
  expect(await verify({ ...first, element_id: 'assigned_0' })).toBeUndefined()
  expect(await verify({ ...first, content: first.content + ' 其他回答' })).toBeUndefined()
  if (size === 'short') {
    const [, button, rule, footerRow] = elements
    expect(await verify(first, [button, rule, { ...footerRow, content: '其他署名' }])).toBeUndefined()
    button.multi_url.pc_url += '&mode=other'
    expect(await verify(first)).toBeUndefined()
  }
})


const recalls = [
  { scope: 'group', by: 'peer', chat: 'room', revoked: true },
  { scope: 'group', by: 'peer', chat: 'elsewhere', revoked: false },
  { scope: 'group', by: 'bot', chat: 'elsewhere', revoked: false },
  { scope: 'p2p', by: 'peer', chat: 'room', revoked: false },
  { scope: 'p2p', by: 'bot', chat: 'room', revoked: true },
]
it.each(recalls)('checks $scope readback and PATCH against recalls by $by in $chat', async ({ scope, by, chat, revoked }) => {
  const { store, transport, patch, list, budget } = fixture()
  const appsReceipt = scope === 'p2p' ? { ...receipt, privateBotId: bot.id } : receipt
  const card = appsReplyParts('公开正文', { bot }, true, entry, 'preview')[0]!.card!
  list.mockResolvedValue({ code: 0, data: { items: [platform(card)] } })
  store.recall('early', by, chat)
  const check = transport.appsCardReceipt({ action: 'verify', receipt: appsReceipt, ...budget })
  if (revoked) await expect(check).rejects.toMatchObject({ code: 230006 })
  else expect(await check).toMatchObject({ messageId: 'early' })
  const sent = await transport.appsCardReceipt({ action: 'send', receipt: appsReceipt, card, ...budget })
  expect(sent?.messageId).toBe(revoked ? undefined : 'early')
  const update = transport.patchMessageCard('early', card, { appsReceipt, throwOnError: true })
  if (revoked) await expect(update).rejects.toMatchObject({ code: 230006 })
  else await expect(update).resolves.toBeUndefined()
  expect(patch).toHaveBeenCalledTimes(revoked ? 0 : 1)
})

it.each(recalls)('scopes in-flight $scope PATCH cancellation by $by in $chat', async ({ scope, by, chat, revoked }) => {
  const { store, transport, patch } = fixture()
  const appsReceipt = scope === 'p2p' ? { ...receipt, privateBotId: bot.id } : receipt
  const ack = deferredAck()
  patch.mockReturnValueOnce(ack.promise)
  const pending = transport.patchMessageCard('early', preview, { appsReceipt, throwOnError: true })
  expect(patch).toHaveBeenCalledOnce()
  recallCard(store, 'early', by, chat)
  if (revoked) await expect(pending).rejects.toThrow('撤回')
  ack.resolve({ code: 0 })
  if (!revoked) await expect(pending).resolves.toBeUndefined()
})

it('does not accept a private receipt attributed to a different partner', async () => {
  const { transport, patch, get, budget } = fixture()
  const appsReceipt = { ...receipt, privateBotId: 'peer' }
  expect(await transport.appsCardReceipt({ action: 'verify', receipt: appsReceipt, ...budget })).toBeUndefined()
  await expect(transport.patchMessageCard('early', preview, { appsReceipt, throwOnError: true })).rejects.toThrow()
  expect(get).not.toHaveBeenCalled()
  expect(patch).not.toHaveBeenCalled()
})
