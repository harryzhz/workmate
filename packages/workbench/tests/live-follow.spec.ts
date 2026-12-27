import { randomBytes } from 'node:crypto'
import { legacyAnswer } from './legacy-live-fixture.js'
import { expect, it, onTestFinished, vi } from 'vitest'
import { type InboundLarkMessage, type SendLarkReplyOptions, type SendLarkReplyResult } from '@workmate/channel-lark'
import { BridgeDatabase } from '../src/storage/database.js'
import { OutboundCardRepo } from '../src/storage/outbound-card-repo.js'
import { AnswerRepository } from '../src/live/repository.js'
import { LiveService } from '../src/live/service.js'
import { deliverLive } from '../src/live/delivery.js'
import { verifyScopedViewerTicketV2 } from '../src/session-viewer.js'

const threadId = 'omt_demo'
const rootId = 'root'
const code = (seq: number) => `<button>第${seq}题</button><script>
  const go = document.querySelector("button"); go.addEventListener("click", () => { go.textContent = "下一题" })
</script>`

const footer = {
  bot: { replyFooterEnabled: true, replyFooterSignature: true, replyFooterModel: true,
    signature: '测试署名', dshSessionLinkInCard: true },
  topicTitle: '测试话题', modelLabel: '测试模型',
}

function fixture(legacy = false) {
  const db = new BridgeDatabase(':memory:')
  onTestFinished(() => { vi.restoreAllMocks(); db.close() })
  const bot = { id: 'partner', larkAppId: 'app', enabled: true, experimental: { live: true } }
  const binding = { botId: bot.id, sessionId: 'session', chatType: 'group', chatId: 'room', larkAppId: bot.larkAppId }
  const config = { origin: 'https://example.org', guest: true, secret: randomBytes(32).toString('hex') }
  const shutdown = new AbortController()
  const host = {
    store: { db, getBot: () => bot, getEffectiveGroup: () => ({ enabled: true }),
      getBindingBySessionId: () => binding, getManagedSession: () => binding } as never,
    signal: shutdown.signal, origin: () => config.origin,
    follow: { secret: () => config.secret, canView: (id: string) => config.guest && id === binding.sessionId },
  }
  const service = new LiveService(host)
  async function publish(seq: number, options: {
    source?: Partial<InboundLarkMessage>; receipt?: SendLarkReplyResult; mode?: string
    text?: string; send?: (args: SendLarkReplyOptions, index: number) => Promise<SendLarkReplyResult>
    useCard?: boolean; cancel?: AbortController; record?: (id: string) => void
  } = {}) {
    const msg = { ...binding, messageId: seq === 1 ? rootId : 'source-' + seq, senderType: 'user',
      senderOpenId: 'author', ...(seq !== 1 && { threadId, rootId }), ...options.source } as InboundLarkMessage
    const calls: SendLarkReplyOptions[] = []
    const transport = { sendReply: async (args: SendLarkReplyOptions) => {
      const index = calls.push(args) - 1
      const scope = { larkAppId: binding.larkAppId, chatId: binding.chatId }
      if (options.send) return { ...scope, ...await options.send(args, index) }
      return { ...scope, messageId: 'result-' + seq + '-' + index, rootId, threadId, ...options.receipt }
    } }
    const delivery = await deliverLive({ service, transport, msg, text: options.text ?? '仅在原聊天显示的说明 ' + seq,
      session: binding.sessionId, proposal: { seq, program: code(seq) }, empty: false,
      useCard: !!options.useCard, footer, replyMode: seq === 1 ? 'new-topic' : 'reply',
      signal: (options.cancel ?? new AbortController()).signal, cancelled: () => false,
      record: options.record ?? vi.fn(), warn: vi.fn() })
    const tail = calls.at(-1)!
    const rows = (tail.post as { zh_cn: { content: { tag: string; href: string }[][] } } | undefined)?.zh_cn.content
    const link = rows?.flat().find(node => node.tag === 'a')
    const card = tail.card as { body: { elements: { tag: string; behaviors?: { default_url: string }[] }[] } } | undefined
    const url = card?.body.elements.find(e => e.tag === 'button')?.behaviors?.[0]?.default_url ??
      (link && new URL(link.href).searchParams.get('url'))
    const [id, ticket] = url ? new URL(url).hash.slice(1).split('~') : []
    expect(ticket).toBeUndefined()
    // Exercise existing in-process subscriptions separately from the new delivery policy.
    if (legacy && id) {
      legacyAnswer(db, id)
      const answer = new AnswerRepository(db).read(id)!
      const offer = service.follow.offer(msg, answer, { replyMode: seq === 1 ? 'new-topic' : 'reply', sessionMode: 'thread' })
      offer?.publish([delivery.sent])
      return { id, ticket: offer?.ticket, delivery, calls }
    }
    return { id, ticket, delivery, calls }
  }
  const open = async ({ id, ticket }: { id?: string; ticket?: string }) =>
    service.sidebar({ op: 'follow', id, ticket })
  return { service, publish, open, bot, binding, config, db, host, shutdown }
}

it.each([rootId, 'result-1-0'])('honors a partner recall of %s for every page reader and after restart', async id => {
  const { service, publish, open, db, host } = fixture(true)
  const first = await publish(1)
  const other = await publish(2)
  const request = { id: first.id, op: 'read' }
  const { watch } = await open(first)
  expect(watch).toBeTruthy()
  expect((await service.sidebar({ id: first.id, op: 'check' })).expires).toBeGreaterThan(Date.now())
  const cards = new OutboundCardRepo(db)
  cards.recall(id, 'second-partner', 'room')
  service.revoke('second-partner', id)
  expect((await service.sidebar({ ...request, op: 'check' })).unavailable).toBe(true)
  expect((await service.sidebar({ op: 'read', watch })).ended).toBe(true)
  expect((await service.sidebar({ op: 'share', watch })).share).toBeUndefined()
  expect((await open(first)).watch).toBeUndefined()
  const fresh = new LiveService(host)
  expect((await fresh.sidebar(request)).unavailable).toBe(true)
  expect((await fresh.owner('session', 1, { op: 'read' })).unavailable).toBe(true)
  expect((await fresh.sidebar({ id: other.id, op: 'read' })).snapshot).toBeDefined()
  cards.prune(Date.now() + 31 * 86400000)
  expect(cards.isRecalled(id)).toBe(false)
  expect((await fresh.sidebar(request)).unavailable).toBe(true)
})

it.each(['anchor', rootId, 'result-1-1'])('rechecks %s on a heartbeat even without a recall callback', async id => {
  const { service, publish, db, host } = fixture()
  const page = await publish(1, { text: '正文'.repeat(3800),
    source: { messageId: 'question', replyAnchorMessageId: 'anchor', threadId, rootId } })
  expect(page.calls.map(part => part.replyToMessageId)).toEqual(['anchor', rootId, rootId])
  const check = () => service.sidebar({ id: page.id, op: 'check' })
  expect(await check()).toEqual({ expires: expect.any(Number) })
  new OutboundCardRepo(db).recall(id, 'second-partner', 'room')
  expect((await check()).unavailable).toBe(true)
  expect((await new LiveService(host).owner('session', 1, { op: 'read' })).unavailable).toBe(true)
  expect((await service.sidebar({ id: page.id, op: 'read' })).page).toBeUndefined()
})

it.each(['anchor', 'question', 'result-1-0', 'result-1-1', 'result-1-2'])(
  'invalidates a legacy watch when another partner records a recall of %s before the callback', async id => {
    const { service, publish, db, host, open } = fixture(true)
    const page = await publish(1, { text: '正文'.repeat(3800),
      source: { messageId: 'question', replyAnchorMessageId: 'anchor', threadId, rootId } })
    expect(page.delivery.sent.partMessageIds).toEqual(['result-1-0', 'result-1-1', 'result-1-2'])
    const { watch } = await open(page)
    expect(watch).toBeTruthy()
    new OutboundCardRepo(db).recall(id, 'second-partner', 'room')
    expect((await service.sidebar({ op: 'read', watch })).ended).toBe(true)
    expect((await new LiveService(host).owner('session', 1, { op: 'read' })).unavailable).toBe(true)
    expect((await service.sidebar({ id: page.id, op: 'read' })).unavailable).toBe(true)
    expect(db.prepare('SELECT count(*) AS n FROM live_answers').get()?.n).toBe(0)
  })

it.each(['ack', 'retry', 'fallback'])('stops the unsent suffix on a shared recall during %s', async phase => {
  const { service, publish, db } = fixture()
  const cards = new OutboundCardRepo(db)
  const retryTargets: Array<string | undefined> = []
  const send = vi.fn(async (args: SendLarkReplyOptions, index: number) => {
    if (phase === 'retry') retryTargets.push(args.resolveRetryTarget?.())
    const id = phase === 'ack' ? 'part-0' : rootId
    cards.recall(id, 'second-partner', 'room')
    if (phase === 'ack') service.revoke('second-partner', id)
    if (phase === 'retry') {
      retryTargets.push(args.resolveRetryTarget?.())
      throw Error('retry stopped')
    }
    if (phase === 'fallback') {
      args.onAttemptState?.('rejected')
      throw Object.assign(Error('card rejected'), { code: 230099 })
    }
    return { messageId: 'part-' + index, rootId, threadId }
  })
  await expect(publish(1, { useCard: phase === 'fallback', text: '内容。'.repeat(17000), send }))
    .rejects.toMatchObject({ retired: true })
  expect(send).toHaveBeenCalledTimes(1)
  if (phase === 'retry') expect(retryTargets).toEqual([rootId, undefined])
  expect(db.prepare('SELECT count(*) AS n FROM live_answers').get()?.n).toBe(0)
})

it.each(['other group', 'other private partner'])('ignores a recall from another scope (%s)', async scope => {
  const { service, publish, binding, db } = fixture()
  const privateChat = scope === 'other private partner'
  if (privateChat) binding.chatType = 'p2p'
  const chat = privateChat ? binding.chatId : 'elsewhere'
  const partner = privateChat ? 'second-partner' : binding.botId
  const cards = new OutboundCardRepo(db)
  cards.recall('source-2', partner, chat)
  service.revoke(partner, 'source-2', chat)
  const direct = { threadId: undefined, rootId: undefined }
  const page = await publish(2, privateChat ? { source: direct, receipt: direct } : {})
  cards.record({ messageId: 'result-2-0', chatId: binding.chatId, botId: binding.botId,
    text: '已送达', updatedAtMs: Date.now() })
  cards.recall('result-2-0', partner, chat)
  service.revoke(partner, 'result-2-0', chat)
  expect((await service.sidebar({ id: page.id, op: 'read' })).page).toBeDefined()
})

it('follows only future confirmed demos in the original conversation, never prior text or credentials', async () => {
  const { service, publish, open, config } = fixture(true)
  const first = await publish(1)
  expect(first.ticket).toMatch(/^v2\./)
  expect(verifyScopedViewerTicketV2(config.secret, 'lark-viewer:v1:', 'session', first.ticket)).toBe(false)
  expect((await open({ id: first.id })).watch).toBeUndefined()
  expect((await open({ ...first, ticket: first.ticket + 'a' })).watch).toBeUndefined()
  const old = await publish(2)
  expect((await open({ ...first, ticket: old.ticket })).watch).toBeUndefined()
  const { watch, expires } = await open(first)
  expect(watch).toBeTruthy()
  expect(expires! - Date.now()).toBeLessThanOrEqual(30 * 60000)
  const poll = (view?: string) => service.sidebar({ op: 'read', watch, view })
  expect((await poll()).next).toBeUndefined()
  await publish(3, { source: { senderOpenId: 'other' } })
  await publish(4, { source: { threadId: 'omt_else' }, receipt: { threadId: 'omt_else' } })
  await publish(5, { source: { rootId: 'other' }, receipt: { rootId: 'other' } })
  await expect(publish(6, { receipt: { threadId: undefined } })).rejects.toThrow()
  await expect(publish(7, { receipt: { rootId: 'other' } })).rejects.toThrow()
  await expect(publish(8, { source: { rootId: undefined, threadId: undefined } })).rejects.toThrow()
  expect((await poll()).next).toBeUndefined()
  const next = await publish(10)
  await publish(9)
  const preview = await poll()
  expect(preview.next).toBeTruthy()
  expect(JSON.stringify(preview)).not.toContain(next.id)
  expect((await service.sidebar({ op: 'read', id: first.id })).next).toBeUndefined()
  expect((await service.sidebar({ op: 'read', id: preview.next })).unavailable).toBe(true)
  const active = await poll(preview.next)
  expect(active.snapshot?.summary).toBe('')
  expect(JSON.stringify(active)).toContain('第10题')
  for (const field of ['author', 'partner', 'room', 'session', threadId, next.id!, next.ticket!]) {
    expect(JSON.stringify(active)).not.toContain(field)
  }
  const shared = await service.sidebar({ op: 'share', watch, view: preview.next })
  expect(shared).toEqual({ share: next.id })
  expect((await open({ id: shared.share })).watch).toBeUndefined()
  const act = await service.sidebar({ op: 'act', action: 'go', watch, view: preview.next })
  expect(act.error).toBeTruthy()
  expect(act.snapshot).toBeUndefined()
  expect((await poll(preview.next)).snapshot).toEqual(active.snapshot)
  expect(JSON.stringify(await service.owner('session', 10, { op: 'read' }))).toContain('第10题')
  const reopen = await open(first)
  expect((await service.sidebar({ op: 'read', watch: reopen.watch })).next).toBeUndefined()
  service.revoke('partner', 'result-10-0')
  expect((await poll(preview.next)).ended).toBe(true)
}, 15000)

it.each(['disabled', 'guest', 'rotation', 'rebound', 'app', 'expired', 'revoked', 'restart'])(
  'denies a stale subscription and heartbeats after %s', async reason => {
    const { service, publish, open, bot, binding, config, host } = fixture(true)
    const first = await publish(1)
    const { watch, expires } = await open(first)
    expect(watch).toBeTruthy()
    const read = () => service.sidebar({ watch, op: 'read' })
    await publish(2)
    const view = (await read()).next
    expect(view).toBeTruthy()
    await service.sidebar({ op: 'read', watch, view })
    const heartbeat = () => service.sidebar({ op: 'check', watch, view })
    expect(await heartbeat()).toEqual({ expires })
    if (reason === 'disabled') bot.experimental.live = false
    if (reason === 'guest') config.guest = false
    if (reason === 'rotation') config.secret = randomBytes(32).toString('hex')
    if (reason === 'rebound') binding.chatId = 'another'
    if (reason === 'app') bot.larkAppId = 'another'
    if (reason === 'expired') vi.spyOn(Date, 'now').mockReturnValue(expires!)
    if (reason === 'revoked') service.revoke(bot.id, rootId)
    if (reason === 'restart') {
      const fresh = new LiveService(host)
      expect((await fresh.sidebar({ op: 'follow', id: first.id, ticket: first.ticket })).watch).toBeUndefined()
      expect((await fresh.sidebar({ op: 'read', watch })).ended).toBe(true)
      service.follow.invalidate(true)
    }
    expect(await heartbeat()).toMatchObject({ unavailable: true, ended: true })
    expect((await read()).ended).toBe(true)
    expect((await service.sidebar({ op: 'share', watch, view })).share).toBeUndefined()
    config.guest = bot.experimental.live = true
    expect((await open(first)).watch).toBeUndefined()
  })

it('does not sign a private, chat-wide, loopback or guest-disabled post', async () => {
  const { binding, config, publish } = fixture()
  expect((await publish(1, { mode: 'chat' })).ticket).toBeUndefined()
  config.guest = false
  expect((await publish(2)).ticket).toBeUndefined()
  config.origin = 'http://127.0.0.1:9000'
  config.guest = true
  expect((await publish(3)).ticket).toBeUndefined()
  config.origin = 'https://example.org'
  binding.chatType = 'p2p'
  expect((await publish(4, { source: { rootId: undefined, threadId: undefined }, receipt: { rootId: undefined, threadId: undefined } })).ticket).toBeUndefined()
})

it('delivers complete Markdown in bounded posts, with one styled final link and no long public copy', async () => {
  const { publish, service } = fixture()
  const record = vi.fn()
  const text = ['**首段** [依据](https://example.org/guide)', '- 条目一\n- 条目二', '```js\nconst n = 1\n```',
    '中🌕'.repeat(5000), '最后一段', 'https://example.org/api/workmate/open?session=private&ticket=private',
    'https://example.org/?launchToken=private', '```workmate-live-jsx\nsecret-body\n```'].join('\n\n')
  const { id, calls } = await publish(1, { text, record })
  expect(calls.length).toBeGreaterThan(1)
  expect(record).toHaveBeenCalledTimes(calls.length)
  const posts = calls.map(c => JSON.stringify(c.post))
  expect(posts.every(p => Buffer.byteLength(p) <= 12000)).toBe(true)
  expect(posts.slice(0, -1).join('')).not.toContain('打开交互页')
  expect(posts.at(-1)).toContain('打开交互页')
  expect(posts.at(-1)).toContain('📌 测试话题 · 测试署名 · 测试模型')
  expect(posts.slice(0, -1).join('')).not.toContain('测试署名')
  expect(posts.at(-1)).toContain('最后一段')
  expect(posts.at(-1)).not.toMatch(/仅本题|跟随|接管会话|ticket/)
  expect(posts.join('')).toContain('**首段**')
  expect(posts.join('')).toContain('https://example.org/guide')
  expect(posts.join('')).toContain('const n = 1')
  expect(posts.join('').match(/🌕/gu)).toHaveLength(5000)
  expect(posts.join('')).not.toMatch(/private|secret-body|launchToken|workmate-live-jsx|�/)
  expect((await service.sidebar({ id, op: 'read' })).page?.html).toBe(code(1))
  service.revoke('partner', 'result-1-0')
  expect((await service.sidebar({ id, op: 'read' })).unavailable).toBe(true)
})

it.each(['rejected', 'unknown', 'cancel', 'recall'])(
  'never replays delivered paragraphs when the linked tail is %s', async mode => {
    const { publish, service } = fixture()
    const cancel = new AbortController()
    const record = vi.fn()
    const sent: string[] = []
    const text = '一次性正文' + 'x'.repeat(8000) + '\n\n最后一段' + 'y'.repeat(5000)
    const delivery = publish(1, { text, cancel, record, send: async (args, index) => {
      sent.push(JSON.stringify(args.post))
      if (!index) return { messageId: 'first', rootId, threadId }
      if (mode === 'unknown') return {}
      if (mode === 'cancel') cancel.abort()
      if (mode === 'recall') service.revoke('partner', 'first')
      if (mode === 'rejected' && index === 1) {
        args.onAttemptState?.('rejected')
        throw Error('rejected')
      }
      return { messageId: 'last', rootId, threadId }
    } })
    if (mode === 'rejected') {
      expect((await delivery).delivery.text).toContain('交互页链接发送失败')
      expect(sent[2]).toContain('最后一段')
      expect(sent[2]).not.toContain('打开交互页')
    } else await expect(delivery).rejects.toMatchObject({ retired: mode === 'cancel' || mode === 'recall' })
    expect(sent.join('').match(/一次性正文/g)).toHaveLength(1)
    expect(sent).toHaveLength(mode === 'rejected' ? 3 : 2)
    expect(record).toHaveBeenCalledTimes(mode === 'rejected' ? 2 : 1)
    expect((await service.owner('session', 1, { op: 'read' })).unavailable).toBe(true)
  }, 10000)

it('retains the current snapshot when a pending suggestion is replaced or recalled before viewing', async () => {
  const { service, publish, open } = fixture(true)
  const first = await publish(1)
  const { watch } = await open(first)
  const other = await open(first)
  await publish(6)
  const view = (await service.sidebar({ op: 'read', watch })).next
  const read = () => service.sidebar({ op: 'read', watch, view })
  const { snapshot } = await read()
  expect(snapshot).toBeDefined()
  const preview = (candidate?: string) => service.sidebar({ op: 'preview', watch, view, candidate })
  await publish(7)
  const seventh = (await read()).next
  await publish(8)
  const stale = await preview(seventh)
  expect(stale.snapshot).toBeUndefined()
  expect(stale.ended).toBeUndefined()
  expect(stale.next).toBeTruthy()
  expect(stale.next).not.toBe(seventh)
  expect((await read()).snapshot).toEqual(snapshot)
  service.revoke('partner', 'source-8')
  expect(await preview(stale.next)).toEqual({})
  expect((await read()).snapshot).toEqual(snapshot)
  await publish(9)
  const ninth = (await read()).next
  expect(JSON.stringify((await preview(ninth)).snapshot)).toContain('第9题')
  expect((await read()).snapshot).toEqual(snapshot)
  await publish(10)
  const selected = await service.sidebar({ op: 'read', watch, view: ninth })
  expect(JSON.stringify(selected.snapshot)).toContain('第9题')
  expect(selected.next).toBeTruthy()
  const independent = await service.sidebar({ op: 'read', watch: other.watch })
  expect(independent.next).not.toBe(selected.next)
  await service.sidebar({ op: 'leave', watch })
  expect((await read()).ended).toBe(true)
  expect((await service.sidebar({ op: 'read', watch: other.watch })).snapshot).toBeDefined()
}, 12000)

it('rechecks an in-flight preview without consuming the current view on a lost reply', async () => {
  const { service, publish, open } = fixture(true)
  const { watch } = await open(await publish(1))
  await publish(2)
  const view = (await service.sidebar({ op: 'read', watch })).next
  const read = () => service.sidebar({ op: 'read', watch, view })
  const { snapshot } = await read()
  expect(snapshot).toBeDefined()
  const preview = (candidate?: string) => service.sidebar({ op: 'preview', watch, view, candidate })
  const select = (candidate?: string) => service.sidebar({ op: 'read', watch, view, candidate })

  await publish(3)
  const third = (await read()).next
  expect((await select(third)).watch).toBeUndefined()
  expect((await preview(third)).snapshot).toBeDefined()
  service.revoke('partner', 'source-3')
  expect(await select(third)).toEqual({})
  expect((await read()).snapshot).toEqual(snapshot)

  await publish(4)
  const fourth = (await read()).next
  await preview(fourth)
  await publish(5)
  const fifth = (await read()).next
  expect(fifth).toBeTruthy()
  expect(await select(fourth)).toEqual({ next: fifth })
  await preview(fifth)
  const selected = await select(fifth)
  expect(selected.watch).toBeTruthy()
  expect(selected.watch).not.toBe(watch)
  // No new view mounted yet. Retrying a lost confirmation leaves the source intact.
  expect((await read()).snapshot).toEqual(snapshot)
  expect((await select(fifth)).watch).toBe(selected.watch)
  expect((await read()).snapshot).toEqual(snapshot)
  await service.sidebar({ op: 'leave', watch })
  expect((await read()).ended).toBe(true)
  const active = () => service.sidebar({ op: 'read', watch: selected.watch, view: fifth })
  expect((await active()).snapshot).toEqual(selected.snapshot)
  await publish(6)
  expect((await active()).next).toBeTruthy()
  service.revoke('partner', 'source-5')
  expect((await active()).ended).toBe(true)
  expect(JSON.stringify(selected.snapshot)).toContain('第5题')
  expect(selected.next).toBeUndefined()
})

it.each(['withdrawn', 'replaced'])('keeps the source intact if a preview is %s before first read',
  async reason => {
    const { service, publish, open } = fixture(true)
    const { watch } = await open(await publish(1))
    const read = () => service.sidebar({ op: 'read', watch })
    const { snapshot } = await read()
    expect(snapshot).toBeDefined()
    await publish(2)
    const candidate = (await read()).next
    await service.sidebar({ op: 'preview', watch, candidate })
    if (reason === 'withdrawn') service.revoke('partner', 'source-2')
    else await publish(3)
    const stale = await service.sidebar({ op: 'read', watch, candidate })
    expect(stale.snapshot).toBeUndefined()
    expect(stale.watch).toBeUndefined()
    expect(stale.ended).toBeUndefined()
    expect(stale.next).toBe((await read()).next)
    expect((await read()).snapshot).toEqual(snapshot)
    await publish(4)
    expect((await read()).next).toBeTruthy()
  })

it.each(['anchor', 'current', 'permission', 'key', 'leave'])(
  'ends a pending switch when its %s is revoked', async reason => {
    const { service, publish, open, config } = fixture(true)
    const { watch } = await open(await publish(1))
    await publish(2)
    const view = (await service.sidebar({ op: 'read', watch })).next
    await service.sidebar({ op: 'read', watch, view })
    await publish(3)
    const candidate = (await service.sidebar({ op: 'read', watch, view })).next
    const target = { watch, view, candidate }
    expect((await service.sidebar({ ...target, op: 'preview' })).snapshot).toBeDefined()
    if (reason === 'anchor') service.revoke('partner', rootId)
    if (reason === 'current') service.revoke('partner', 'source-2')
    if (reason === 'permission') config.guest = false
    if (reason === 'key') config.secret = randomBytes(32).toString('hex')
    if (reason === 'leave') await service.sidebar({ op: 'leave', watch })
    expect(await service.sidebar({ ...target, op: 'read' })).toMatchObject({ ended: true, unavailable: true })
    expect((await service.sidebar({ op: 'read', watch, view })).snapshot).toBeUndefined()
  })

const awaitPage = { op: 'read', awaitPublication: true }

function timedDelivery() {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  onTestFinished(() => { vi.useRealTimers() })
  return fixture()
}

it.each(['success', 'rejected', 'offline', 'stop', 'recall', 'overall'])(
  'gives each Live post its own bounded SDK deadline including the replacement tail (%s)', async mode => {
    const { publish, service } = timedDelivery()
    const text = '起点' + 'x'.repeat(mode === 'overall' ? 180000 : 8000) + '\n\n末段' + 'y'.repeat(5000)
    const record = vi.fn()
    const cancel = new AbortController()
    const deadlines: number[] = []
    const calls: SendLarkReplyOptions[] = []
    const started = Promise.withResolvers<void>()
    const read = vi.fn()
    void service.owner('session', 1, awaitPage).then(read)
    const run = publish(1, { text, cancel, record, send: async (args, i) => {
      calls.push(args)
      deadlines.push(args.httpDeadlineMs! - Date.now())
      started.resolve()
      if (i && mode === 'offline') return new Promise(() => {})
      await new Promise(resolve => setTimeout(resolve, mode === 'overall' ? 4100 : 4000))
      if (i === 1 && mode === 'rejected') {
        args.onAttemptState?.('rejected')
        throw Error('rejected')
      }
      if (i === 1 && mode === 'recall') service.revoke('partner', 'part-0')
      return { messageId: 'part-' + i, rootId, threadId }
    } })
    const outcome = run.then(() => 'ok', e => e.retired ? 'stopped' : 'unknown')
    await started.promise
    await vi.advanceTimersByTimeAsync(6000)
    expect(read).not.toHaveBeenCalled()
    if (mode === 'stop') cancel.abort()
    if (mode === 'overall') {
      await vi.advanceTimersByTimeAsync(53_999)
      expect(read).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(read).toHaveBeenCalledWith(expect.objectContaining({ unavailable: true }))
      expect(await outcome).toBe('unknown')
      expect(calls).toHaveLength(15)
      expect(record).toHaveBeenCalledTimes(14)
      expect(deadlines.at(-1)).toBe(2600)
      expect(calls.at(-1)!.signal?.aborted).toBe(true)
      return
    }
    await vi.advanceTimersByTimeAsync(6000)
    expect(read).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledWith(expect.objectContaining(
      mode === 'success' ? { page: expect.objectContaining({ html: code(1) }) } : { unavailable: true }))
    expect(deadlines).toEqual(mode === 'rejected' ? [5000, 5000, 5000] : [5000, 5000])
    expect(calls[0]!.signal).not.toBe(calls[1]!.signal)
    const delivered = mode === 'success' || mode === 'rejected'
    expect(await outcome).toBe(delivered ? 'ok' : mode === 'offline' ? 'unknown' : 'stopped')
    expect(record).toHaveBeenCalledTimes(delivered ? 2 : 1)
    if (mode === 'stop' || mode === 'offline') expect(calls[1]!.signal?.aborted).toBe(true)
    if (mode === 'rejected') expect(JSON.stringify(calls[2]!.post)).toContain('交互页链接发送失败')
    const saved = await service.owner('session', 1, { op: 'read' })
    expect(!!saved.page).toBe(mode === 'success')
  })

it('strips nested application links, local paths and loose viewer credentials before any part is sent', async () => {
  const { publish, service } = fixture()
  const hidden = 'https://example.org/workmate-live#private'
  const wrapped = 'https://example.org/open?url=' + encodeURIComponent(encodeURIComponent(hidden))
  const loose = ['v2', '1234567890', 'a'.repeat(43)].join('.')
  const path = ['', 'home', 'private', 'file'].join('/')
  const text = ['普通说明', 'x'.repeat(11990), wrapped, loose, path, '公开 https://example.org/guide'].join('\n\n')
  const { id, calls } = await publish(1, { text })
  const visible = calls.map(c => JSON.stringify(c.post)).join('')
  expect(visible).not.toContain(loose)
  expect(visible).not.toContain('private')
  expect(visible).toContain('https://example.org/guide')
  expect((await service.sidebar({ id, op: 'read' })).page?.html).toBe(code(1))
})

it('keeps new answers off existing watches and never issues a follow ticket for them', async () => {
  const { service, publish, open, db } = fixture()
  const answer = await publish(1)
  expect(answer.id).toMatch(/^[\w-]{32}$/)
  expect(answer.ticket).toBeUndefined()
  expect((await open(answer)).watch).toBeUndefined()
  const repo = new AnswerRepository(db)
  const offer = (id: string) => {
    const scope = repo.read(id)!
    return service.follow.offer({ ...scope, messageId: rootId, senderOpenId: 'author' } as never,
      scope, { sessionMode: 'thread', replyMode: 'new-topic' })
  }
  expect(offer(answer.id!)).toBeUndefined()
  legacyAnswer(db, answer.id!)
  const legacy = offer(answer.id!)!
  legacy.publish([answer.delivery.sent])
  const { watch } = await open({ id: answer.id, ticket: legacy.ticket })
  expect(watch).toBeTruthy()
  const next = await publish(2)
  expect(next.ticket).toBeUndefined()
  expect((await service.sidebar({ op: 'read', watch })).next).toBeUndefined()
  expect((await service.sidebar({ op: 'read', id: next.id })).page?.html).toBe(code(2))
  expect((await service.sidebar({ op: 'preview', id: next.id })).page).toBeUndefined()
})

it.each([
  { name: 'application', change: { larkAppId: 'other' } },
  { name: 'chat', change: { chatId: 'elsewhere' } },
  { name: 'root', change: { rootId: 'other' } },
  { name: 'thread', change: { threadId: 'omt_other' } },
  { name: 'missing root', change: { rootId: undefined } },
  { name: 'missing thread', change: { threadId: undefined } },
  { name: 'missing message', change: { messageId: undefined } },
  { name: 'missing chat', change: { chatId: undefined } },
  { name: 'duplicate message', change: { messageId: 'part-0' } },
])('stops before the next part and refuses publication on a conflicting $name receipt', async ({ change }) => {
  const { publish, service, db } = fixture()
  const send = vi.fn(async (_args: SendLarkReplyOptions, i: number) =>
    ({ rootId, threadId, messageId: 'part-' + i, ...(i === 1 && change) }))
  await expect(publish(1, { text: '正文'.repeat(9000), send })).rejects.toThrow()
  expect(send).toHaveBeenCalledTimes(2)
  expect(db.prepare('SELECT count(*) AS n FROM live_answers').get()?.n).toBe(0)
  expect((await service.owner('session', 1, { op: 'read' })).unavailable).toBe(true)
})

it('does not accept a partial or contradictory receipt set even at the final publication boundary', async () => {
  const { service, binding } = fixture()
  const msg = { ...binding, senderType: 'user', senderOpenId: 'author', rootId, threadId,
    messageId: 'source' } as InboundLarkMessage
  const ready = (await service.prepare(msg, 'session', 2, code(2), 'new-topic'))!
  const first = { chatId: msg.chatId, larkAppId: msg.larkAppId, rootId, threadId, messageId: 'first' }
  const last = { ...first, messageId: 'last' }
  for (const receipts of [[], [first, first], [{ ...first, larkAppId: undefined }, last],
    [{ ...first, threadId: 'omt_other' }, last], [{ ...first, rootId: undefined }, last]]) {
    expect(ready.delivered(receipts)).toBe(false)
  }
  service.revoke('partner', first.messageId)
  expect(ready.delivered([first, last])).toBe(false)
  expect((await service.sidebar({ op: 'read', id: ready.entry.id })).unavailable).toBe(true)
})

it('anchors a new topic at the main-stream quote, with one native button before the last footer', async () => {
  const { publish, service } = fixture()
  const { calls, id } = await publish(1, { useCard: true, source: { rootId: 'quoted' },
    text: '首段' + '段'.repeat(9000) + '终段' })
  expect(calls.length).toBeGreaterThan(1)
  for (const call of calls) {
    expect(call.replyToMessageId).toBe(rootId)
    expect(call.card?.schema).toBe('2.0')
    expect(JSON.stringify(call.card)).not.toMatch(/接管会话|ticket|跟随|仅本题/)
  }
  expect(JSON.stringify(calls.slice(0, -1))).not.toMatch(/打开交互页|测试署名/)
  const body = calls.at(-1)!.card!.body as { elements: Array<{ tag: string; content?: string; behaviors?: object[] }> }
  expect(body.elements.map(e => e.tag)).toEqual(['markdown', 'button', 'hr', 'markdown'])
  expect(body.elements[0]!.content).toContain('终段')
  const url = 'https://example.org/workmate-live#' + id
  const button = body.elements[1]!
  expect(button).toMatchObject({ text: { content: '打开交互页' }, behaviors: [
    { type: 'open_url', default_url: url, ios_url: url, android_url: url },
  ] })
  const sidebar = new URL((button.behaviors![0] as { pc_url: string }).pc_url)
  expect(sidebar.searchParams.get('mode')).toBe('sidebar-semi')
  expect(sidebar.searchParams.get('url')).toBe(url)
  expect(body.elements[3]!.content).toContain('📌 测试话题 · 测试署名 · 测试模型')
  expect((await service.sidebar({ id, op: 'read' })).page?.html).toBe(code(1))
  service.revoke('partner', 'result-1-1')
  expect((await service.sidebar({ id, op: 'read' })).unavailable).toBe(true)
})

it('replaces only a definitively rejected card suffix, retaining the page and footer once', async () => {
  const { publish } = fixture()
  const result = await publish(1, { useCard: true, text: '首段' + 'x'.repeat(8000) + '\n\n' + '末段' + 'y'.repeat(5000),
    send: async (options, i) => {
      if (i === 1) {
        options.onAttemptState?.('rejected')
        throw Object.assign(Error('card rejected'), { code: 230099 })
      }
      return { messageId: 'part-' + i, rootId, threadId }
    } })
  expect(result.calls).toHaveLength(3)
  expect(result.delivery.sent.partMessageIds).toEqual(['part-0', 'part-2'])
  expect(JSON.stringify(result.calls[0]!.card)).toContain('首段')
  const tail = JSON.stringify(result.calls[2]!.post)
  expect(tail).not.toContain('首段')
  expect(tail).toContain('末段')
  expect(tail).toContain('打开交互页')
  expect(tail).toContain('测试署名')
})

it.each(['root', 'first', 'last'])('checks durable %s recall markers atomically before publishing', async withdrawn => {
  const { service, binding, db } = fixture()
  const msg = { ...binding, senderType: 'user', senderOpenId: 'author', messageId: rootId } as InboundLarkMessage
  const ready = (await service.prepare(msg, 'session', 1, code(1), 'new-topic'))!
  db.prepare("INSERT INTO outbound_card_contents(message_id, bot_id, chat_id, text, updated_at_ms) VALUES (?,?,?,'',?)")
    .run(withdrawn, binding.botId, msg.chatId, Date.now())
  const receipts = ['first', 'last'].map(messageId => ({ messageId, chatId: msg.chatId,
    larkAppId: msg.larkAppId, rootId, threadId }))
  expect(ready.delivered(receipts)).toBe(false)
  expect((await service.owner('session', 1, { op: 'read' })).unavailable).toBe(true)
})

it.each([
  { name: 'valid', part: undefined, change: {} },
  { name: 'wrong root', part: 2, change: { rootId: 'other' } },
  { name: 'earlier receipt ID', part: 2, change: { messageId: 'part-0' } },
  ...[1, 2, 3].flatMap(part => [
    { name: 'missing root', part, change: { rootId: undefined } },
    { name: 'ancestor ID', part, change: { messageId: 'ancestor' } },
    { name: 'question ID', part, change: { messageId: 'question' } },
    { name: 'reply anchor ID', part, change: { messageId: 'anchor' } },
  ]),
])('requires the original quote root on every non-thread reply receipt ($name, part $part)', async ({ part, change }) => {
  const { publish, service, db } = fixture()
  const source = { rootId: 'ancestor', threadId: undefined, messageId: 'question', replyAnchorMessageId: 'anchor' }
  const send = vi.fn(async (_args: SendLarkReplyOptions, index: number) => ({
    messageId: 'part-' + index, rootId: source.rootId, ...(index + 1 === part && change),
  }))
  const pending = publish(2, { source, text: '正文'.repeat(3800), send })
  if (part === undefined) {
    const { id } = await pending
    expect(send).toHaveBeenCalledTimes(3)
    expect((await service.sidebar({ id, op: 'read' })).page?.html).toBe(code(2))
  } else {
    await expect(pending).rejects.toThrow()
    expect(send).toHaveBeenCalledTimes(part)
    expect(db.prepare('SELECT count(*) AS n FROM live_answers').get()?.n).toBe(0)
    expect((await service.owner('session', 2, { op: 'read' })).unavailable).toBe(true)
  }
})

it.each(['group', 'p2p'])('allows unthreaded %s direct sends without a root receipt', async chatType => {
  const { service, binding } = fixture()
  binding.chatType = chatType
  const msg = { ...binding, senderType: 'user', senderOpenId: 'author', messageId: 'source',
    rootId: 'quoted' } as InboundLarkMessage
  const ready = (await service.prepare(msg, 'session', 2, code(2), 'chat'))!
  const receipt = { chatId: msg.chatId, larkAppId: msg.larkAppId, messageId: 'reply' }
  expect(ready.delivered([{ ...receipt, rootId: 'quoted' }])).toBe(false)
  expect(ready.delivered([receipt])).toBe(true)
  expect((await service.sidebar({ id: ready.entry.id, op: 'read' })).page).toBeDefined()
})

it.each(['html-sandbox-v1', 'future-format'])(
  'does not let a legacy watch cross a persisted format change to %s', async format => {
    const { service, publish, open, db } = fixture(true)
    const first = await publish(1)
    const { watch } = await open(first)
    const next = await publish(2)
    const { next: candidate } = await service.sidebar({ watch, op: 'check' })
    const preview = await service.sidebar({ watch, candidate, op: 'preview' })
    expect(preview.snapshot).toBeDefined()
    expect(preview.expires).toBeGreaterThan(Date.now())
    const replace = (id: string) => db.prepare(
      "UPDATE live_answers SET payload=json_set(payload, '$.format', ?, '$.html', ?) WHERE id=?",
    ).run(format, code(2), id)
    replace(next.id!)
    expect(await service.sidebar({ watch, candidate, op: 'read' })).toEqual({})
    expect(await service.sidebar({ watch, op: 'check' })).toEqual({ expires: expect.any(Number) })
    expect((await open(next)).watch).toBeUndefined()
    replace(first.id!)
    expect((await service.sidebar({ watch, op: 'check' })).ended).toBe(true)
    expect((await service.sidebar({ watch, op: 'share' })).share).toBeUndefined()
    expect((await open(first)).watch).toBeUndefined()
  })

it('caps a legacy lease at the answer expiry and refuses a later heartbeat', async () => {
  const { service, publish, open, db } = fixture()
  const page = await publish(1)
  const expires = Date.now() + 60_000
  legacyAnswer(db, page.id!, { expires })
  db.prepare('UPDATE live_answers SET expires=? WHERE id=?').run(expires, page.id!)
  const scope = new AnswerRepository(db).read(page.id!)!
  const offer = service.follow.offer({ ...scope, messageId: rootId, senderOpenId: 'author' } as never,
    scope, { sessionMode: 'thread', replyMode: 'new-topic' })!
  offer.publish([page.delivery.sent])
  const grant = await open({ id: page.id, ticket: offer.ticket })
  expect(grant).toEqual({ watch: expect.any(String), expires })
  const check = () => service.sidebar({ watch: grant.watch, op: 'check' })
  expect(await check()).toEqual({ expires })
  vi.spyOn(Date, 'now').mockReturnValue(expires)
  expect(await check()).toMatchObject({ ended: true, unavailable: true })
})

it('hands a pending Owner preview only the exact published answer after the final receipt', async () => {
  const { service, publish } = fixture()
  const delivered = vi.fn()
  const pending = service.owner('session', 2, awaitPage).then(delivered)
  expect((await service.owner('session', 2, { op: 'read' })).unavailable).toBe(true)
  expect((await service.owner('session', 2, { ...awaitPage, op: 'check' })).unavailable).toBe(true)
  await publish(1)
  expect(delivered).not.toHaveBeenCalled()
  await publish(2)
  await pending
  expect(delivered).toHaveBeenCalledWith(expect.objectContaining({ page: expect.objectContaining({ html: code(2) }) }))
})

it('cancels publication waits on disconnect and rechecks permission at handoff', async () => {
  const { service, publish, bot } = fixture()
  const controller = new AbortController()
  const aborted = service.owner('session', 1, awaitPage, controller.signal)
  controller.abort()
  expect((await aborted).unavailable).toBe(true)
  const revoked = service.owner('session', 2, awaitPage)
  await publish(2, { record: () => { bot.enabled = false } })
  expect((await revoked).unavailable).toBe(true)
})

it('bounds concurrent Owner waits and never extends missing publications', async () => {
  const { service } = timedDelivery()
  const read = vi.fn()
  const disconnect = new AbortController()
  const first = service.owner('session', 1, awaitPage, disconnect.signal)
  for (let seq = 2; seq <= 32; seq++) void service.owner('session', seq, awaitPage).then(read)
  expect((await service.owner('session', 33, awaitPage)).unavailable).toBe(true)
  disconnect.abort()
  expect((await first).unavailable).toBe(true)
  void service.owner('session', 33, awaitPage).then(read)
  await vi.advanceTimersByTimeAsync(4999)
  expect(read).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(read).toHaveBeenCalledTimes(32)
  expect(read.mock.calls.every(([reply]) => reply.unavailable && reply.unpublished)).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
})

it.each(['before registration', 'during delivery'])(
  'resolves the Owner read started %s exactly once at the end of a three-part delivery', async phase => {
    const { service, publish } = timedDelivery()
    const read = vi.fn()
    const record = vi.fn()
    const wait = () => service.owner('session', 1, awaitPage).then(read)
    const partDelay = 2920
    if (phase === 'before registration') {
      void wait()
      await vi.advanceTimersByTimeAsync(4900)
    }
    const run = publish(1, { record, text: '正文'.repeat(3800), send: async (_, i) => {
      await new Promise(resolve => setTimeout(resolve, partDelay))
      return { messageId: 'part-' + i, rootId, threadId }
    } })
    await vi.advanceTimersByTimeAsync(0)
    if (phase === 'during delivery') void wait()
    const disconnect = new AbortController()
    const otherTab = service.owner('session', 1, awaitPage, disconnect.signal)
    disconnect.abort()
    expect((await otherTab).unavailable).toBe(true)
    const unrelated = vi.fn()
    void service.owner('other', 1, awaitPage).then(unrelated)
    void service.owner('session', 2, awaitPage).then(unrelated)
    await vi.advanceTimersByTimeAsync(5001)
    expect(unrelated).toHaveBeenCalledTimes(2)
    expect(unrelated.mock.calls.every(([reply]) => reply.unavailable)).toBe(true)
    expect(read).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(3 * partDelay - 5001 - 1)
    expect(read).not.toHaveBeenCalled()
    expect(record.mock.calls).toEqual([['part-0'], ['part-1']])
    expect((await service.owner('session', 1, { op: 'read' })).unavailable).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(read).toHaveBeenCalledTimes(1)
    expect(read.mock.calls[0]![0].page?.html).toBe(code(1))
    expect((await run).calls).toHaveLength(3)
    expect(record.mock.calls).toEqual([['part-0'], ['part-1'], ['part-2']])
    expect(vi.getTimerCount()).toBe(0)
  })

it.each(['cancel', 'shutdown', 'recall question', 'recall prefix', 'partner recall', 'denied', 'failed', 'wrong receipt'])(
  'retires the pending Owner read on %s without waiting for timeout or repeating a send', async reason => {
    const { service, publish, bot, shutdown, db } = timedDelivery()
    const cancel = new AbortController()
    const read = vi.fn()
    void service.owner('session', 1, awaitPage).then(read)
    const second = Promise.withResolvers<void>()
    const send = vi.fn(async (_: SendLarkReplyOptions, i: number) => {
      if (i === 1) await second.promise
      const messageId = i === 1 && reason === 'wrong receipt' ? 'part-0' : 'part-' + i
      return { messageId, rootId, threadId }
    })
    const run = publish(1, { text: '正文'.repeat(3800), cancel, send })
    const outcome = run.then(() => 'sent', error => error)
    await vi.advanceTimersByTimeAsync(0)
    expect(send).toHaveBeenCalledTimes(2)
    if (reason === 'cancel') cancel.abort()
    if (reason === 'shutdown') shutdown.abort()
    if (reason === 'recall question') service.revoke('partner', rootId, 'room')
    if (reason === 'recall prefix') service.revoke('partner', 'part-0', 'room')
    if (reason === 'partner recall') {
      new OutboundCardRepo(db).recall('part-0', 'other-bot', 'room')
      service.revoke('other-bot', 'part-0')
    }
    if (reason === 'denied') bot.enabled = false
    if (reason === 'failed') second.reject(Error('offline'))
    if (reason === 'denied' || reason === 'wrong receipt') second.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(read).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ unavailable: true }))
    second.resolve()
    expect(await outcome).toBeInstanceOf(Error)
    const late = vi.fn()
    void service.owner('session', 1, awaitPage).then(late)
    await vi.advanceTimersByTimeAsync(0)
    expect(late).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ unavailable: true }))
    expect(late.mock.calls[0]![0].unpublished).not.toBe(true)
    expect(send).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

it('rejects a duplicate delivery while the first waits for its receipt without disrupting its reader', async () => {
  const { service, publish } = timedDelivery()
  const release = Promise.withResolvers<void>()
  const send = vi.fn(async () => {
    await release.promise
    return { messageId: 'final', rootId, threadId }
  })
  const read = vi.fn()
  void service.owner('session', 1, awaitPage).then(read)
  const first = publish(1, { send })
  await vi.advanceTimersByTimeAsync(0)
  expect(send).toHaveBeenCalledTimes(1)
  const duplicate = vi.fn(async () => ({ messageId: 'duplicate', rootId, threadId }))
  await expect(publish(1, { send: duplicate })).rejects.toMatchObject({ retired: true })
  expect(duplicate).not.toHaveBeenCalled()
  expect(read).not.toHaveBeenCalled()
  release.resolve()
  await first
  expect(send).toHaveBeenCalledTimes(1)
  expect(read).toHaveBeenCalledTimes(1)
  expect(read.mock.calls[0]![0].page?.html).toBe(code(1))
  expect(vi.getTimerCount()).toBe(0)
})

it.each(['other group', 'other private partner'])('keeps an active delivery on an unrelated recall from %s', async scope => {
  const { service, publish, binding, db } = timedDelivery()
  const privateChat = scope === 'other private partner'
  if (privateChat) binding.chatType = 'p2p'
  const release = Promise.withResolvers<void>()
  const read = vi.fn()
  void service.owner('session', 2, awaitPage).then(read)
  const run = publish(2, {
    source: privateChat ? { threadId: undefined, rootId: undefined } : undefined,
    send: async () => {
      await release.promise
      return { messageId: 'final', ...(!privateChat && { threadId, rootId }) }
    },
  })
  await vi.advanceTimersByTimeAsync(0)
  new OutboundCardRepo(db).recall('source-2', 'other-bot', privateChat ? binding.chatId : 'elsewhere')
  service.revoke('other-bot', 'source-2')
  await vi.advanceTimersByTimeAsync(0)
  expect(read).not.toHaveBeenCalled()
  release.resolve()
  await run
  expect(read).toHaveBeenCalledTimes(1)
  expect(read.mock.calls[0]![0].page?.html).toBe(code(2))
  expect(vi.getTimerCount()).toBe(0)
})
