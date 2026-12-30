import { setImmediate } from 'node:timers/promises'
import { LarkBotConfigSchema, type InboundLarkMessage } from '@workmate/channel-lark'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { AppsService } from '../src/apps/service.js'
import { type Delivery } from '../src/apps/delivery.js'
import { type AppsGenerator } from '../src/apps/jobs.js'
import { finishApps } from '../src/apps/preview-turn.js'
import { BridgeDatabase } from '../src/storage/database.js'
import { quantityApps } from './apps-fixture.js'

afterEach(() => vi.useRealTimers())

function fixture() {
  const db = new BridgeDatabase(':memory:')
  const stop = new AbortController()
  onTestFinished(() => { stop.abort(); db.close() })
  const bot = LarkBotConfigSchema.parse({ id: 'bot', name: 'Alpha', defaultWorkingDir: '~',
    larkAppId: 'app', larkAppSecret: 'test', enabled: true, experimental: { apps: true, appsPreview: true },
    useInteractiveCard: true })
  const binding = { botId: bot.id, sessionId: 'session', larkAppId: 'app', chatId: 'room', chatType: 'group' as const }
  const msg = { ...binding, senderType: 'user', senderOpenId: 'author', messageId: 'question',
    msgType: 'text', text: '/apps 数量试算', imageKeys: [] } as unknown as InboundLarkMessage
  const store = { db, getBot: () => bot, getEffectiveGroup: () => ({ enabled: true }),
    getBindingBySessionId: () => binding, getManagedSession: () => binding }
  const source = Promise.withResolvers<string>()
  const generate = vi.fn<AppsGenerator>(() => source.promise)
  const service = new AppsService({ store: store as never, generate, origin: () => 'https://example.org', signal: stop.signal })
  const receipt = (messageId: string) => ({ chatId: 'room', larkAppId: 'app', messageId, rootId: 'question' })
  let calls = 0
  const send = vi.fn(async (_input: unknown) => receipt('sent-' + ++calls))
  const patch = vi.fn(async () => {})
  const warn = vi.fn()
  const delivery: Delivery = {
    service, signal: stop.signal, msg, session: 'session', replyMode: 'reply', text: '独立的完整正文', useCard: true,
    transport: { sendReply: send, patchMessageCard: patch, appsCardReceipt: async () => receipt('sent-2') },
    footer: { bot }, warn, record: vi.fn(), empty: false, cancelled: () => false,
  }
  const target = { userText: msg.text, agentPreset: 'standard', model: 'test-model', routeKey: 'route' }
  const start = (preview = false, seq = 8) => service.jobs.start({
    delivery, target, seq, receipts: [receipt('first'), receipt('last')], preview,
  })
  const read = () => service.owner('session', 8, { op: 'read' })
  return { start, service, bot, binding, receipt, send, patch, target, source, generate, delivery, stop, read, warn, db }
}

it('delivers prose before invoking the separate generator and patches only the acknowledged preview', async () => {
  const h = fixture()
  const body = Promise.withResolvers<ReturnType<typeof h.receipt>>()
  h.send.mockImplementationOnce(() => body.promise)
  const pending = finishApps(h.delivery, { answer: { seq: 8, redacted: false },
    appsDelivery: { mode: 'explicit', agentPreset: 'standard' }, preview: { allowed: () => true } as never }, h.target as never)
  await setImmediate()
  expect(h.generate).not.toHaveBeenCalled()
  body.resolve(h.receipt('body'))
  expect((await pending).text).toBe('独立的完整正文')
  expect(h.generate).toHaveBeenCalledOnce()
  const { prompt, onDelta } = h.generate.mock.calls[0]![0]
  expect(prompt).toContain('数量试算')
  expect(prompt).not.toMatch(/独立的完整正文|author|room|test-model/)
  h.delivery.transport.appsCardReceipt = async () => h.receipt('sent-1')
  onDelta('<p>草稿</p><script>let privateScript=1')
  await setImmediate()
  const early = JSON.stringify(h.send.mock.calls[1])
  const id = early.match(/#preview\.([\w-]{32})/)![1]!
  expect((await h.service.sidebar({ id, op: 'read' })).unavailable).toBe(true)
  const preview = vi.fn()
  expect(h.service.previews.subscribe(id, h.stop.signal, preview)).toBeDefined()
  const draft = await h.read()
  expect(draft.pending).toBe(true)
  expect(draft.draft?.markup).toContain('草稿')
  expect(JSON.stringify([draft, preview.mock.calls])).not.toContain('privateScript')
  expect(h.service.answers('session')).toEqual([8])
  h.source.resolve(quantityApps)
  await setImmediate()
  expect(h.patch).toHaveBeenCalledOnce()
  expect((await h.read()).apps?.html).toBe(quantityApps)
  expect((await h.read()).generation).toBe(draft.generation)
  expect(preview).toHaveBeenLastCalledWith({ type: 'commit' })
  expect(JSON.stringify([h.send.mock.calls, h.patch.mock.calls, h.warn.mock.calls])).not.toMatch(/<script>|addEventListener/)
  h.service.revoke('peer', 'body', 'room')
  expect((await h.read()).unavailable).toBe(true)
})

it.each(['question', 'first', 'last', 'preview', 'stop', 'shutdown', 'disable', 'rebind'])(
  'denies late deltas and late replies after %s even if access returns', async reason => {
    const h = fixture()
    h.start(true)
    const { signal, onDelta } = h.generate.mock.calls[0]![0]
    onDelta('<p>草稿</p>')
    await setImmediate()
    if (reason === 'stop') expect(h.service.jobs.cancel(c => c.sessionId === 'session')).toBe(1)
    else if (reason === 'shutdown') h.stop.abort()
    else if (reason === 'disable' || reason === 'rebind') {
      if (reason === 'disable') h.bot.experimental.apps = false
      else h.binding.chatId = 'elsewhere'
      h.service.jobs.recheck()
      h.bot.experimental.apps = true
      h.binding.chatId = 'room'
    } else h.service.revoke('peer', reason === 'preview' ? 'sent-1' : reason, 'room')
    expect(signal.aborted).toBe(true)
    onDelta('<p>迟到</p>')
    h.source.resolve(quantityApps)
    await setImmediate()
    expect(h.service.answers('session')).toEqual([])
    expect((await h.read()).unavailable).toBe(true)
    expect(h.patch).not.toHaveBeenCalled()
    expect(h.send).toHaveBeenCalledOnce()
  })

it('checks a late preview receipt across unrelated recall churn and refuses a duplicate job', async () => {
  const h = fixture()
  const ack = Promise.withResolvers<ReturnType<typeof h.receipt>>()
  h.send.mockImplementationOnce(() => ack.promise)
  h.start(true)
  h.start(true)
  expect(h.generate).toHaveBeenCalledOnce()
  h.generate.mock.calls[0]![0].onDelta('<p>草稿</p>')
  h.service.revoke('peer', 'early', 'room')
  for (let i = 0; i < 1010; i++) h.service.revoke('peer', 'other-' + i, 'elsewhere')
  ack.resolve(h.receipt('early'))
  h.source.resolve(quantityApps)
  await setImmediate()
  expect(h.send).toHaveBeenCalledOnce()
  expect(h.patch).not.toHaveBeenCalled()
  expect((await h.read()).unavailable).toBe(true)
})

it('repairs once with a fresh generation and never reuses an old frame or returns a diagnostic payload', async () => {
  const h = fixture()
  const retry = Promise.withResolvers<string>()
  h.generate.mockImplementationOnce(() => h.source.promise).mockImplementationOnce(() => retry.promise)
  h.start()
  const first = h.generate.mock.calls[0]![0]
  first.onDelta('<p>草稿</p>')
  const original = await h.read()
  h.source.resolve('<button>brokenUnique</button>')
  await setImmediate()
  expect(h.generate).toHaveBeenCalledTimes(2)
  expect(h.generate.mock.calls[1]![0].prompt).not.toContain('brokenUnique')
  first.onDelta('迟到')
  const next = await h.read()
  expect(next.generation).not.toBe(original.generation)
  expect(next.draft).toBeUndefined()
  retry.resolve('<button>stillBroken</button>')
  await setImmediate()
  expect(h.generate).toHaveBeenCalledTimes(2)
  expect(JSON.stringify(h.send.mock.calls)).toContain('未通过')
  expect(JSON.stringify(h.send.mock.calls)).not.toMatch(/brokenUnique|stillBroken|打开 Apps/)
  expect((await h.read()).unavailable).toBe(true)
})

it('expires only the draft after two minutes and cancels a hung generator at the hard limit', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const h = fixture()
  h.start()
  const { signal, onDelta } = h.generate.mock.calls[0]![0]
  onDelta('<p>草稿</p>')
  expect((await h.read()).draft).toBeDefined()
  await vi.advanceTimersByTimeAsync(120_001)
  expect((await h.read()).pending).toBe(true)
  expect((await h.read()).draft).toBeUndefined()
  await vi.advanceTimersByTimeAsync(180_000)
  expect(signal.aborted).toBe(true)
  expect((await h.read()).unavailable).toBe(true)
  expect(h.send).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('does not pass private input to a generator and releases its slot', async () => {
  const h = fixture()
  h.target.userText = '/apps launchToken'
  h.start()
  await setImmediate()
  expect(h.generate).not.toHaveBeenCalled()
  expect(JSON.stringify(h.send.mock.calls)).not.toMatch(/launchToken|打开 Apps/)
  expect(h.service.jobs.sequences('session')).toEqual([])
})
