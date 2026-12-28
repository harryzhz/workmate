import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import type { InboundLarkMessage } from '@workmate/channel-lark'
import { PAGE_PREVIEW_TTL_MS } from '@workmate/live'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { createLarkHttpHandler } from '../src/http-api.js'
import { LiveService } from '../src/live/service.js'
import { LIVE_PAGE } from '../src/routes/live-page.js'
import { BridgeDatabase } from '../src/storage/database.js'
import { OutboundCardRepo } from '../src/storage/outbound-card-repo.js'

const receipt = { messageId: 'early', chatId: 'room', larkAppId: 'app' }
const origin = 'https://example.org'
const header = '非预览正文\n```workmate-page\n'
const program = '<button>步骤一</button><script>const privateScript = document.querySelector("button"); privateScript.addEventListener("click", () => privateScript.textContent = "步骤二")</script>'

// Exercise the real request parser and streaming handler without opening a socket.
class Sink extends EventEmitter {
  status = 0
  headers: Record<string, string> = {}
  chunks: string[] = []
  writableEnded = false
  destroyed = false
  blocked = false
  get headersSent() { return this.status !== 0 }
  get events() {
    return this.chunks.filter(v => v.startsWith('data: ')).map(v => JSON.parse(v.slice(6)))
  }
  writeHead(status: number, headers: Record<string, string>) {
    this.status = status
    this.headers = headers
  }
  write(chunk: string) {
    this.chunks.push(chunk)
    return !this.blocked
  }
  end(chunk?: string) {
    if (chunk) this.chunks.push(chunk)
    this.writableEnded = true
  }
  destroy() {
    this.destroyed = true
    this.emit('close')
  }
}

function fixture(confirm = true) {
  vi.useFakeTimers()
  const db = new BridgeDatabase(':memory:')
  const shutdown = new AbortController()
  onTestFinished(() => { shutdown.abort(); db.close(); vi.useRealTimers() })
  const bot = { id: 'bot', larkAppId: 'app', enabled: true, groupAccessMode: 'configured_only',
    useInteractiveCard: true, experimental: { live: true, livePreview: true } }
  const group = { botId: bot.id, chatId: 'room', enabled: true, livePreviewEnabled: 'inherit' }
  const binding = { botId: bot.id, sessionId: 'session', chatId: 'room', larkAppId: 'app', chatType: 'group' }
  const managed = { ...binding, archivedAtMs: 0 }
  const msg: InboundLarkMessage = { ...binding, messageId: 'question', senderType: 'user', senderOpenId: 'author',
    replyAnchorMessageId: 'anchor', msgType: 'text', text: '/page 过程', rawContent: '{}',
    mentions: [], imageKeys: [], createTimeMs: Date.now() }
  const store = { db, getBot: () => bot, getEffectiveGroup: () => group,
    getBindingBySessionId: () => binding, getManagedSession: () => managed }
  const service = new LiveService({ store: store as never, origin: () => origin, signal: shutdown.signal })
  const handler = createLarkHttpHandler({} as never, {} as never, {
    getLiveWebOrigin: () => origin, getAdvertisedWebOrigin: () => 'https://other.example.org', liveAnswers: service,
  } as never)
  const turn = new AbortController()
  const current = vi.fn(() => true)
  const preview = service.previews.open(msg, 'session', 'reply', turn.signal, current)!
  if (confirm) expect(preview.confirm(receipt)).toBe(true)
  const id = preview.entry.id
  async function request(options: {
    method?: string; url?: string; headers?: IncomingMessage['headers']; body?: string; res?: Sink
  } = {}) {
    const { method = 'POST', url = LIVE_PAGE, body = JSON.stringify({ op: 'stream', id }), res = new Sink() } = options
    const headers = { host: 'example.org', origin, 'content-type': 'application/json', ...options.headers }
    const data = Buffer.from(body)
    const req = Object.assign(Readable.from([data.subarray(0, 8), data.subarray(8)]), { method, url, headers })
    await handler(req as IncomingMessage, res as unknown as ServerResponse)
    return res
  }
  return { db, service, group, binding, managed, msg, preview, current, request, id, turn, shutdown }
}

describe('same-origin, attempt-scoped page previews', () => {
  it('requires an audience-confirmed receipt even when a first frame already exists', async () => {
    const { preview, request } = fixture(false)
    expect(preview.frame(header + program)).toBe(true)
    expect((await request()).status).toBe(403)
    for (const patch of [{ chatId: 'other' }, { larkAppId: 'other' }, { messageId: 'question' },
      { messageId: 'anchor' }, { retrySkipped: true as const }, { threadId: 'unexpected' }]) {
      expect(preview.confirm({ ...receipt, ...patch })).toBe(false)
      expect((await request()).status).toBe(403)
    }
    expect(preview.confirm(receipt)).toBe(true)
    expect(preview.confirm({ ...receipt, messageId: 'other' })).toBe(false)
    expect((await request()).events).toMatchObject([{ type: 'snapshot', frame: { markup: '<button>步骤一</button>' } }])
  })

  it('never grants a receipt recalled by a second partner before its acknowledgement', async () => {
    const { db, request, preview } = fixture(false)
    preview.frame(header + program)
    new OutboundCardRepo(db).recall(receipt.messageId, 'other-bot', receipt.chatId)
    expect(preview.confirm(receipt)).toBe(false)
    expect(preview.valid()).toBe(false)
    expect((await request()).status).toBe(403)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps static snapshots and the commit signal separate from the published single-answer handle', async () => {
    const { id, db, msg, service, preview, request } = fixture()
    const res = await request()
    expect(res.status).toBe(200)
    expect(res.headers).toMatchObject({
      'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store, no-transform',
      'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
      'cross-origin-resource-policy': 'same-origin', 'x-accel-buffering': 'no',
    })
    for (const name of ['set-cookie', 'location', 'access-control-allow-origin']) expect(res.headers[name]).toBeUndefined()
    expect(res.events).toEqual([{ type: 'snapshot' }])
    preview.frame(header + '<button>步骤一</button><script>const privateScript')
    preview.frame(header + program + '\n```')
    expect(res.events[1]).toMatchObject({ type: 'frame', frame: { markup: '<button>步骤一</button>', hasScriptPending: true } })
    expect(db.prepare('SELECT id FROM live_answers').all()).toEqual([])
    const ready = (await service.prepare(msg, 'session', 5, program, 'reply'))!
    expect(ready.delivered([receipt])).toBe(true)
    preview.commit()
    expect(res.events.at(-1)).toEqual({ type: 'commit' })
    expect(res.chunks.join('')).not.toMatch(/privateScript|<script|正文|workmate-page/)
    for (const key of [id, ready.entry.id]) {
      expect(res.chunks.join('')).not.toContain(key)
      expect((await request({ body: JSON.stringify({ op: 'stream', id: key }) })).status).toBe(403)
    }
    expect(await service.sidebar({ op: 'read', id })).toMatchObject({ unavailable: true })
    expect((await service.sidebar({ op: 'read', id: ready.entry.id })).page?.html).toBe(program)
    expect(res.writableEnded).toBe(true)
    expect(res.eventNames()).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('rejects foreign authority, mismatched origin, query credentials, invalid payloads and oversized bodies', async () => {
    const { request, id } = fixture()
    const query = LIVE_PAGE + '?id=' + id
    for (const options of [
      { headers: { host: 'wrong.example.org' } }, { headers: { origin: 'https://other.example.org' } },
      { headers: { origin: 'http://example.org' } }, { headers: { origin: undefined } },
      { headers: { 'content-type': 'text/plain' } }, { url: query }, { method: 'OPTIONS' },
      { method: 'GET', url: query, headers: { origin: undefined } },
      { method: 'HEAD', url: query, headers: { origin: undefined } },
      { body: JSON.stringify({ op: 'stream', id, extra: 'ignored' }) }, { body: '{"op":"stream","id":"short"}' },
    ]) {
      const denied = await request(options)
      expect(denied.status).toBe(403)
      expect(denied.headers['cache-control']).toBe('no-store')
      expect(denied.chunks.join('')).toBe('Forbidden')
      expect(denied.eventNames()).toEqual([])
    }
    for (const body of ['{', JSON.stringify({ op: 'stream', id }) + ' '.repeat(2048)]) {
      expect((await request({ body })).status).toBe(400)
    }
    expect(vi.getTimerCount()).toBe(1)
  })

  it.each(['question', 'anchor', 'early'])('revokes the live stream and denies reconnection on recall of %s', async message => {
    const { request, service, preview } = fixture()
    const res = await request()
    service.revoke('bot', message, 'elsewhere')
    expect(preview.valid()).toBe(true)
    service.revoke('bot', message, 'room')
    expect(res.events).toEqual([{ type: 'snapshot' }, { type: 'revoke' }])
    expect((await request()).status).toBe(403)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['shared recall', 'group', 'application', 'archived', 'retry'])('rechecks %s on heartbeat and never revives stale frames', async reason => {
    const { db, group, binding, managed, current, request, preview } = fixture()
    preview.frame(header + program)
    const res = await request()
    vi.advanceTimersByTime(3000)
    expect(res.chunks.at(-1)).toBe(': heartbeat\n\n')
    if (reason === 'shared recall') new OutboundCardRepo(db).recall('early', 'other-bot', 'room')
    if (reason === 'group') group.livePreviewEnabled = 'off'
    if (reason === 'application') binding.larkAppId = 'other-app'
    if (reason === 'archived') managed.archivedAtMs = Date.now()
    if (reason === 'retry') current.mockReturnValue(false)
    vi.advanceTimersByTime(3000)
    expect(res.events.at(-1)).toEqual({ type: 'revoke' })
    group.livePreviewEnabled = 'on'
    binding.larkAppId = 'app'
    managed.archivedAtMs = 0
    current.mockReturnValue(true)
    expect((await request()).status).toBe(403)
    expect(preview.frame(header + program)).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('preview stream lifecycle', () => {
  it('bounds concurrent readers and releases slots on close or error, with a new snapshot on reconnect', async () => {
    const { request, preview } = fixture()
    const readers = await Promise.all(Array.from({ length: 8 }, () => request()))
    expect(readers.every(res => res.status === 200)).toBe(true)
    expect((await request()).status).toBe(403)
    readers[0]!.emit('close')
    readers[1]!.emit('error', new Error('reader disconnected'))
    preview.frame(header + program)
    for (const res of readers.slice(0, 2)) {
      expect(res.eventNames()).toEqual([])
      expect(res.events).toEqual([{ type: 'snapshot' }])
    }
    for (let i = 0; i < 2; i++) {
      expect((await request()).events).toMatchObject([{ type: 'snapshot', frame: { markup: '<button>步骤一</button>' } }])
    }
    expect((await request()).status).toBe(403)
    preview.frame(header + '<button onclick="invalid()">invalid</button>')
    for (const res of readers.slice(2)) {
      expect(res.events.at(-1)).toEqual({ type: 'revoke' })
      expect(res.chunks.join('')).not.toContain('invalid')
    }
    expect(vi.getTimerCount()).toBe(0)
  })

  it('coalesces slow-reader frames and rechecks permission before draining the latest one', async () => {
    const { group, request, preview } = fixture()
    const slow = await request()
    const fast = await request()
    slow.blocked = true
    for (const step of ['一', '二', '三']) preview.frame(header + '<p>' + step + '</p>')
    expect(fast.events).toHaveLength(4)
    expect(slow.events).toHaveLength(2)
    expect(slow.listenerCount('drain')).toBe(1)
    slow.blocked = false
    slow.emit('drain')
    expect(slow.events).toEqual([fast.events[0], fast.events[1], fast.events[3]])
    slow.blocked = true
    preview.frame(header + '<p>四</p>')
    preview.frame(header + '<p>五</p>')
    group.enabled = false
    slow.emit('drain')
    expect(slow.chunks.join('')).not.toContain('五')
    for (const res of [slow, fast]) {
      expect(res.events.at(-1)).toEqual({ type: 'revoke' })
      expect(res.eventNames()).toEqual([])
    }
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['commit', 'revoke', 'cancel', 'shutdown', 'expiry'])('preempts blocked writes on %s', async reason => {
    const { request, preview, turn, shutdown } = fixture()
    const normal = await request()
    if (reason === 'expiry') vi.advanceTimersByTime(PAGE_PREVIEW_TTL_MS - 1000)
    const slow = await request()
    slow.blocked = true
    preview.frame(header + '<p>first</p>')
    preview.frame(header + '<p>pending</p>')
    if (reason === 'commit') preview.commit()
    if (reason === 'revoke') preview.revoke()
    if (reason === 'cancel') turn.abort()
    if (reason === 'shutdown') shutdown.abort()
    if (reason === 'expiry') vi.advanceTimersByTime(1000)
    expect(slow.destroyed).toBe(true)
    slow.emit('drain')
    expect(slow.chunks.join('')).not.toContain('pending')
    expect(slow.eventNames()).toEqual([])
    expect(normal.events.at(-1)).toEqual({ type: ['commit', 'revoke'].includes(reason) ? reason : 'abort' })
    expect(normal.writableEnded).toBe(true)
    expect((await request()).status).toBe(403)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('times out only the stalled reader and does not replay its pending frame after loss of access', async () => {
    const { request, preview, binding } = fixture()
    const slow = new Sink()
    slow.blocked = true
    await request({ res: slow })
    preview.frame(header + program)
    vi.advanceTimersByTime(6000)
    expect(slow.destroyed).toBe(true)
    expect(slow.events).toEqual([{ type: 'snapshot' }])
    expect(slow.eventNames()).toEqual([])
    expect(vi.getTimerCount()).toBe(1)
    expect(preview.valid()).toBe(true)
    binding.chatId = 'elsewhere'
    expect((await request()).status).toBe(403)
    binding.chatId = 'room'
    expect((await request()).status).toBe(403)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('preview failure isolation', () => {
  function warnings() {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    onTestFinished(() => { warn.mockRestore() })
    return warn
  }

  it.each(['snapshot', 'frame', 'heartbeat', 'commit'])('isolates a throwing %s writer and frees its subscription', async stage => {
    const { request, preview, id } = fixture()
    const warn = warnings()
    const broken = new Sink()
    const other = await request()
    const fail = () => { throw Error(id) }
    if (stage === 'snapshot') broken.write = fail
    await request({ res: broken })
    if (stage === 'commit') broken.end = fail
    else broken.write = fail
    if (stage === 'heartbeat') vi.advanceTimersByTime(3000)
    preview.frame(header + program)
    preview.commit()
    expect(other.events.map(event => event.type)).toEqual(['snapshot', 'frame', 'commit'])
    expect(broken.destroyed).toBe(true)
    expect(broken.eventNames()).toEqual([])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(warn.mock.calls)).not.toContain(id)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('revokes all readers when a heartbeat cannot verify access and denies reuse after recovery', async () => {
    const { request, preview, current, id } = fixture()
    const warn = warnings()
    preview.frame(header + program)
    const readers = [await request(), await request()]
    current.mockImplementationOnce(() => { throw Error(id) })
    vi.advanceTimersByTime(3000)
    for (const res of readers) {
      expect(res.events.at(-1)).toEqual({ type: 'revoke' })
      expect(res.eventNames()).toEqual([])
    }
    expect((await request()).status).toBe(403)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(warn.mock.calls)).not.toContain(id)
    expect(vi.getTimerCount()).toBe(0)
  })
})
