import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LarkBotConfigSchema, LarkGroupConfigSchema, type InboundLarkMessage } from '@workmate/channel-lark'
import { expect, it, onTestFinished, vi } from 'vitest'
import { AnswerRepository } from '../src/live/repository.js'
import { LiveService } from '../src/live/service.js'
import { BridgeDatabase } from '../src/storage/database.js'
import { OutboundCardRepo } from '../src/storage/outbound-card-repo.js'
import { legacyAnswer } from './legacy-live-fixture.js'
import { quantityPage as page } from './live-page-fixture.js'

const targets = ['question', 'anchor', 'root', 'first', 'middle', 'last']
const denied = { owner: false, sidebar: false, check: false }
const visible = { owner: true, sidebar: true, check: true }

function fixture(chatType: 'group' | 'p2p' = 'group', path = ':memory:') {
  const db = new BridgeDatabase(path)
  const cards = new OutboundCardRepo(db)
  const stop = new AbortController()
  const replacement = new AbortController()
  const warnings = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
  onTestFinished(() => {
    stop.abort()
    replacement.abort()
    warnings.mockRestore()
    vi.useRealTimers()
    db.close()
  })
  const bot = LarkBotConfigSchema.parse({ id: 'author-bot', name: '示例', larkAppId: 'app', larkAppSecret: 'sec_test',
    defaultWorkingDir: '~', enabled: true, p2pEnabled: true, useInteractiveCard: true,
    experimental: { live: true, livePreview: true } })
  const session = 'session'
  const binding = { sessionId: session, botId: bot.id, chatType, chatId: 'room', larkAppId: bot.larkAppId, userOpenId: 'author',
    routeKey: 'route', trigger: 'mention', workingDir: '~', workspaceName: 'test', agentPreset: bot.agentPreset,
    createdAtMs: Date.now(), lastActivityMs: Date.now() }
  const group = LarkGroupConfigSchema.parse({ key: 'group', chatId: binding.chatId, botId: bot.id, enabled: true })
  const topic = chatType === 'group' ? { rootId: 'root', threadId: 'omt_demo' } : {}
  const msg: InboundLarkMessage = { ...binding, ...topic, messageId: 'question', replyAnchorMessageId: 'anchor',
    senderType: 'user', senderOpenId: binding.userOpenId, msgType: 'text', text: '演示', rawContent: '{}',
    mentions: [], imageKeys: [], createTimeMs: Date.now() }
  const mode = chatType === 'group' ? 'new-topic' : 'reply'
  const secret = randomBytes(32).toString('hex')
  const create = (signal = replacement.signal) => new LiveService({ signal, origin: () => 'https://example.org',
    store: { db, getBot: () => bot, getEffectiveGroup: () => group,
      getBindingBySessionId: () => binding, getManagedSession: () => binding },
    follow: { secret: () => secret, canView: id => id === session } })
  const service = create(stop.signal)
  const receipts = ['first', 'middle', 'last'].map(messageId =>
    ({ ...topic, messageId, chatId: binding.chatId, larkAppId: binding.larkAppId }))
  const prepare = (sender = service) => sender.prepare(msg, session, 1, page, mode)
  async function publish() {
    const ready = await prepare()
    expect(ready?.delivered(receipts)).toBe(true)
    return ready!.entry.id
  }
  const read = async (id: string, reader = service) => {
    const owner = await reader.owner(session, 1, { op: 'read' })
    const sidebar = await reader.sidebar({ op: 'read', id })
    const check = await reader.sidebar({ op: 'check', id })
    return { owner: !!(owner.page || owner.snapshot), sidebar: !!(sidebar.page || sidebar.snapshot), check: !!check.expires }
  }
  const stored = (id: string) => !!db.prepare('SELECT id FROM live_answers WHERE id = ?').get(id)
  async function assertDeleted(id: string, reader = service) {
    expect(await read(id, reader)).toEqual(denied)
    expect(stored(id)).toBe(false)
    // Neither a short-lived memory entry nor the outbound cache may mask a surviving answer.
    cards.prune(Date.now() + 31 * 86_400_000)
    expect(await read(id, create())).toEqual(denied)
  }
  async function readOnly<T>(run: () => T | Promise<T>) {
    db.exec('PRAGMA query_only=ON')
    try {
      return await run()
    } finally {
      db.exec('PRAGMA query_only=OFF')
    }
  }
  return { db, cards, service, session, msg, receipts, prepare, publish, read, assertDeleted, readOnly,
    create, stop, stored, warnings, signal: stop.signal }
}

it.each(targets)('blocks published access while read-only and removes the answer on recovery after recalling %s', async target => {
  const h = fixture()
  const id = await h.publish()
  expect(await h.read(id)).toEqual(visible)
  await h.readOnly(async () => {
    expect(() => h.cards.recall(target, 'peer', 'room')).toThrow(/readonly/i)
    expect(h.service.revoke('peer', target, 'room')).toBe(true)
    expect(await h.read(id)).toEqual(denied)
    expect(h.service.revoke('peer', target, 'room')).toBe(false)
  })
  await h.assertDeleted(id)
})

it.each(['marker first', 'event first'])('denies access when cleanup is blocked with %s', async order => {
  const h = fixture()
  const id = await h.publish()
  if (order === 'marker first') h.cards.recall('middle', 'peer', 'room')
  await h.readOnly(async () => {
    if (order === 'event first') h.service.revoke('peer', 'middle', 'room')
    expect(await h.read(id)).toEqual(denied)
  })
  if (order === 'event first') h.cards.recall('middle', 'peer', 'room')
  else h.service.revoke('peer', 'middle')
  await h.assertDeleted(id)
})

it('removes the published record using the trusted event even if only the marker write failed', async () => {
  const h = fixture()
  const id = await h.publish()
  await h.readOnly(() => {
    expect(() => h.cards.recall('anchor', 'peer', 'room')).toThrow(/readonly/i)
  })
  h.service.revoke('peer', 'anchor', 'room')
  expect(h.stored(id)).toBe(false)
  await h.assertDeleted(id)
})

it('invalidates an open historical subscription and denies re-opening while writes are blocked', async () => {
  const h = fixture()
  const id = await h.publish()
  legacyAnswer(h.db, id)
  const saved = new AnswerRepository(h.db).read(id)!
  const offer = h.service.follow.offer(h.msg, saved, { replyMode: 'new-topic', sessionMode: 'thread' })!
  offer.publish(h.receipts)
  const open = () => h.service.sidebar({ op: 'follow', id, ticket: offer.ticket })
  const { watch } = await open()
  expect((await h.service.sidebar({ op: 'read', watch })).snapshot).toBeDefined()
  await h.readOnly(async () => {
    h.service.revoke('peer', 'last', 'room')
    expect((await h.service.sidebar({ op: 'share', watch })).share).toBeUndefined()
    expect((await h.service.sidebar({ op: 'read', watch })).ended).toBe(true)
    expect((await open()).watch).toBeUndefined()
  })
  await h.assertDeleted(id)
})

it.each(['question', 'anchor', 'first'])('cancels a registered send and closes all active previews before writable recovery (%s)', async target => {
  const h = fixture()
  const preview = h.service.previews.open(h.msg, h.session, 'new-topic', h.signal, () => true)!
  expect(preview.confirm(h.receipts[0]!)).toBe(true)
  const events = vi.fn()
  expect(h.service.previews.subscribe(preview.entry.id, h.signal, events)).toBeDefined()
  const flight = h.service.publications.begin(h.session, 1, h.msg, new Set(targets), Date.now() + 60_000, h.signal)
  if (!flight || flight === 'duplicate') throw Error('Expected an active delivery')
  onTestFinished(() => flight.finish())
  await h.readOnly(() => {
    h.service.revoke('peer', target, 'room')
    expect(flight.signal.aborted).toBe(true)
    expect(events.mock.calls.at(-1)?.[0].type).toMatch(/^(revoke|abort)$/)
    expect(preview.frame('说明\n```workmate-page\n' + page)).toBe(false)
  })
  expect(h.service.previews.subscribe(preview.entry.id, h.signal, events)).toBeUndefined()
})

it.each(['root', 'first', 'middle', 'last'])('rejects a late %s receipt even while writes remain blocked', async target => {
  const h = fixture()
  const ready = await h.prepare()
  await h.readOnly(() => {
    h.service.revoke('peer', target, 'room')
    expect(ready?.delivered(h.receipts)).toBe(false)
  })
  expect(ready?.delivered(h.receipts)).toBe(false)
  expect(h.db.prepare('SELECT 1 FROM live_answers').get()).toBeUndefined()
})

it.each(['question', 'anchor', 'first'])('preserves a pre-publication recall of %s across a hot swap without sharing inbound deduplication', async target => {
  const h = fixture()
  await h.readOnly(() => {
    expect(() => h.cards.recall(target, 'peer', 'room')).toThrow(/readonly/i)
    expect(h.service.revoke('peer', target, 'room')).toBe(true)
    h.stop.abort()
  })
  const replacement = h.create()
  const signal = new AbortController().signal
  const ready = await h.prepare(replacement)
  if (target === 'first') {
    const preview = replacement.previews.open(h.msg, h.session, 'new-topic', signal, () => true)!
    expect(preview.confirm(h.receipts[0]!)).toBe(false)
    expect(ready?.delivered(h.receipts)).toBe(false)
  } else {
    expect(ready).toBeUndefined()
    expect(replacement.previews.open(h.msg, h.session, 'new-topic', signal, () => true)).toBeUndefined()
  }
  expect(replacement.revoke('peer', target, 'room')).toBe(true)
  expect(replacement.revoke('peer', target, 'room')).toBe(false)
})

it.each([
  ['group', 'peer', 'elsewhere', 'question'],
  ['group', 'author-bot', 'elsewhere', 'last'],
  ['group', 'peer', undefined, 'question'],
  ['group', 'peer', 'room', 'unrelated'],
  ['p2p', 'peer', 'room', 'question'],
] as const)('keeps %s accessible on unrelated event from %s in %s for %s', async (chatType, bot, chat, target) => {
  const h = fixture(chatType)
  const id = await h.publish()
  h.service.revoke(bot, target, chat)
  expect(await h.read(id)).toEqual(visible)
})

it('retains the denial across a service replacement on the same database and reports only a safe warning', async () => {
  const h = fixture()
  const id = await h.publish()
  const next = await h.readOnly(async () => {
    h.service.revoke('peer', 'question', 'room')
    h.stop.abort()
    const replacement = h.create()
    expect(await h.read(id, replacement)).toEqual(denied)
    return replacement
  })
  expect(h.warnings).toHaveBeenCalledWith(expect.stringContaining('撤回'))
  expect(JSON.stringify(h.warnings.mock.calls)).not.toMatch(/question|room|peer|author-bot|readonly|database/i)
  await h.assertDeleted(id, next)
})

it.each([250, 1250, 6250])('purges without another read when the database recovers before the %d ms deadline', async deadline => {
  vi.useFakeTimers()
  const h = fixture()
  const id = await h.publish()
  await h.readOnly(async () => {
    h.service.revoke('peer', 'question', 'room')
    await vi.advanceTimersByTimeAsync(deadline - 1)
    expect(h.stored(id)).toBe(true)
  })
  await vi.advanceTimersByTimeAsync(1)
  expect(h.stored(id)).toBe(false)
  expect(vi.getTimerCount()).toBe(0)
})

it('bounds retries but preserves the denial beyond the inbound deduplication window until cleanup succeeds', async () => {
  vi.useFakeTimers()
  const h = fixture()
  const id = await h.publish()
  await h.readOnly(async () => {
    h.service.revoke('peer', 'middle', 'room')
    await vi.advanceTimersByTimeAsync(6250)
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(11 * 60_000)
    expect(h.stored(id)).toBe(true)
    expect(await h.read(id)).toEqual(denied)
  })
  await h.assertDeleted(id)
})

it.each(['room', undefined])('cancels before lookup even if storage closes during a recall in %s', chat => {
  const h = fixture()
  const preview = h.service.previews.open(h.msg, h.session, 'new-topic', h.signal, () => true)!
  expect(preview.confirm(h.receipts[0]!)).toBe(true)
  const events = vi.fn()
  h.service.previews.subscribe(preview.entry.id, h.signal, events)
  const flight = h.service.publications.begin(h.session, 1, h.msg, new Set(targets), Date.now() + 60_000, h.signal)
  if (!flight || flight === 'duplicate') throw Error('Expected an active delivery')
  h.db.close()
  expect(h.service.revoke(h.msg.botId, 'question', chat)).toBe(true)
  expect(flight.signal.aborted).toBe(true)
  expect(events).toHaveBeenLastCalledWith({ type: 'revoke' })
  expect(h.warnings).toHaveBeenCalledWith(expect.stringContaining('撤回'))
  expect(h.service.previews.subscribe(preview.entry.id, h.signal, events)).toBeUndefined()
})

it('persists a withdrawal when writes recover just before shutdown with no further reads', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'page-restart-'))
  const path = join(dir, 'test.db')
  const h = fixture('group', path)
  try {
    const id = await h.publish()
    await h.readOnly(() => { h.service.revoke('peer', 'question', 'room') })
    h.stop.abort()
    h.db.close()
    const reopened = new BridgeDatabase(path)
    try {
      expect(reopened.prepare('SELECT 1 FROM live_answers WHERE id = ?').get(id)).toBeUndefined()
    } finally {
      reopened.close()
    }
  } finally {
    h.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
