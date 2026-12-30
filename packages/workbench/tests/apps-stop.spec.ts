import { setImmediate } from 'node:timers/promises'
import { LarkBotConfigSchema, type InboundLarkMessage } from '@workmate/channel-lark'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { AppsGenerator } from '../src/apps/jobs.js'
import { finishApps } from '../src/apps/preview-turn.js'
import { AppsService } from '../src/apps/service.js'
import { cancelTurnsByUserRequest, type UserCancelTurnRequest } from '../src/inbound/turn-cancel.js'
import { TurnStateRegistry, type InboundPipelineHost } from '../src/inbound/turn-state-registry.js'
import { BridgeDatabase } from '../src/storage/database.js'
import { quantityApps } from './apps-fixture.js'

function fixture(chatType: 'p2p' | 'group' = 'group') {
  const db = new BridgeDatabase(':memory:')
  const shutdown = new AbortController()
  onTestFinished(() => { shutdown.abort(); db.close() })
  const bot = LarkBotConfigSchema.parse({ id: 'bot', name: 'Alpha', defaultWorkingDir: '~',
    larkAppId: 'app', larkAppSecret: 'test', enabled: true, experimental: { apps: true },
    p2pEnabled: true, allowedUsers: ['author'], useInteractiveCard: true })
  const scope = { botId: bot.id, chatId: 'room', senderOpenId: 'author', chatType }
  const message = (messageId: string, fields?: Partial<InboundLarkMessage>): InboundLarkMessage => ({
    ...scope, messageId, createTimeMs: 1, larkAppId: bot.larkAppId, senderType: 'user', msgType: 'text',
    text: '/apps 数量试算', imageKeys: [], mentions: [], rawContent: '{}', ...fields,
  })
  const bindings = new Map<string, object>()
  const pending = new Map<string, object>()
  const store = {
    db, getBot: (id: string) => ({ ...bot, id }), getEffectiveGroup: () => ({ enabled: true }),
    getBindingBySessionId: (id: string) => bindings.get(id), getManagedSession: () => undefined,
    getBinding: () => undefined, listPendingTurns: () => [...pending.values()], upsertPendingTurn: vi.fn(),
    deletePendingTurn: (id: string) => pending.delete(id), recordEvent: vi.fn(),
  }
  const generate = vi.fn<AppsGenerator>()
  const service = new AppsService({ store: store as never, generate, origin: () => 'https://example.org', signal: shutdown.signal })
  const host = {
    store, appsAnswers: service, isDisposed: () => false, connections: { getTransport: vi.fn() },
    sessions: { getActor: vi.fn() }, ctx: { agents: new Map(), logger: { info: vi.fn() } },
  } as unknown as InboundPipelineHost
  const registry = new TurnStateRegistry(host)
  const stop = (fields?: Partial<UserCancelTurnRequest>) => cancelTurnsByUserRequest(host, registry, {} as never,
    { ...scope, routeKey: 'top-level-command', ...fields })

  async function app(id: string, startedAtMs: number, fields?: Partial<InboundLarkMessage>,
    routeKey = id, newThread?: string) {
    const msg = message(id, fields)
    const session = 'session-' + id
    bindings.set(session, { ...msg, sessionId: session, userOpenId: msg.senderOpenId, routeKey })
    const source = Promise.withResolvers<string>()
    generate.mockImplementationOnce(() => source.promise)
    let part = 0
    const sendReply = vi.fn(async () => ({
      messageId: id + '-part-' + ++part, chatId: msg.chatId, larkAppId: msg.larkAppId,
      rootId: msg.rootId ?? id, threadId: newThread,
    }))
    const call = generate.mock.calls.length
    await finishApps({
      service, msg, session, transport: { sendReply }, replyMode: newThread ? 'new-topic' : 'reply', text: '完整正文', empty: false,
      useCard: true, footer: { bot }, signal: shutdown.signal, cancelled: () => false, record: vi.fn(), warn: vi.fn(),
    }, { startedAtMs, answer: { seq: 8, redacted: false }, appsDelivery: { mode: 'explicit', agentPreset: 'standard' } },
    { routeKey, agentPreset: 'standard', model: 'test', userText: msg.text } as never)
    expect(sendReply).toHaveBeenCalledOnce()
    expect(generate).toHaveBeenCalledTimes(call + 1)
    return { ...generate.mock.calls[call]![0], source, sendReply, session }
  }

  function ordinary(id: string, startedAtMs: number, fields?: Partial<InboundLarkMessage>) {
    const msg = message(id, fields)
    const controller = new AbortController()
    registry.registerActiveTurn({
      botId: msg.botId, chatId: msg.chatId, messageId: id, routeKey: id, sessionId: 'session-' + id,
      inboundMsg: msg, startedAtMs, cancelController: controller, transport: {} as never,
      traceId: 'trace', trigger: 'mention', replyMode: 'reply', allowSilentEmptyReply: false,
      intermediateSentCount: 0, recoveryAttempts: 0, gracefulRecoveryAttempts: 0,
    })
    return controller
  }
  return { app, ordinary, stop, registry, service, db, pending }
}

it('ranks the original questions across concurrent topics and blocks late generation after a top-level stop', async () => {
  const h = fixture()
  const latest = await h.app('latest', 20)
  const delayed = await h.app('slow-body', 10)
  const other = await h.app('other', 30, { senderOpenId: 'someone-else' }, 'latest')
  const adjacent = await h.app('other-room', 40, { chatId: 'elsewhere' })
  const peer = await h.app('other-bot', 50, { botId: 'peer' })
  expect((await h.stop()).cancelledTurns).toBe(1)
  expect(latest.signal.aborted).toBe(true)
  for (const run of [delayed, other, adjacent, peer]) expect(run.signal.aborted).toBe(false)
  latest.onDelta('<p>迟到的草稿</p>')
  latest.source.resolve(quantityApps)
  await setImmediate()
  expect(latest.sendReply).toHaveBeenCalledOnce()
  expect(h.service.answers(latest.session)).toEqual([])
  expect(h.db.prepare('SELECT count(*) n FROM apps_answers').get()?.n).toBe(0)
  delayed.source.resolve(quantityApps)
  await vi.waitFor(() => expect(delayed.sendReply).toHaveBeenCalledTimes(2))
  expect(h.db.prepare('SELECT count(*) n FROM apps_answers').get()?.n).toBe(1)
})

it.each(['ordinary', 'apps'] as const)('selects the newest %s turn without stopping the other topic', async newest => {
  const h = fixture()
  const app = await h.app('background', 20)
  const ordinary = h.ordinary('ordinary', newest === 'ordinary' ? 30 : 10)
  h.registry.trackInflightController('bot', 'room', 'group', 'ordinary', ordinary,
    { routeKey: 'ordinary', senderOpenId: 'author' })
  expect((await h.stop()).cancelledTurns).toBe(1)
  expect(app.signal.aborted).toBe(newest === 'apps')
  expect(ordinary.signal.aborted).toBe(newest === 'ordinary')
})

it('an exact Apps route wins over a newer ordinary turn and an unmatched thread cannot fall back', async () => {
  const h = fixture()
  const app = await h.app('background', 10)
  const ordinary = h.ordinary('ordinary', 20)
  expect((await h.stop({ rootId: 'missing' })).cancelledTurns).toBe(0)
  expect((await h.stop({ parentId: 'missing' })).cancelledTurns).toBe(0)
  expect((await h.stop({ senderOpenId: 'someone-else' })).cancelledTurns).toBe(0)
  expect((await h.stop({ senderOpenId: undefined })).cancelledTurns).toBe(0)
  expect((await h.stop({ routeKey: 'background' })).cancelledTurns).toBe(1)
  expect(app.signal.aborted).toBe(true)
  expect(ordinary.signal.aborted).toBe(false)
})

it('cancels the exact ordinary route without also stopping a newer Apps generation', async () => {
  const h = fixture()
  const ordinary = h.ordinary('ordinary', 10)
  const app = await h.app('background', 20)
  expect((await h.stop({ routeKey: 'ordinary' })).cancelledTurns).toBe(1)
  expect(ordinary.signal.aborted).toBe(true)
  expect(app.signal.aborted).toBe(false)
})

it('matches a native topic created by the confirmed body after the unthreaded question', async () => {
  const h = fixture()
  const app = await h.app('question', 10, {}, 'app:room:question', 'omt_example')
  const ordinary = h.ordinary('ordinary', 20)
  expect((await h.stop({ threadId: 'omt_example' })).cancelledTurns).toBe(1)
  expect(app.signal.aborted).toBe(true)
  expect(ordinary.signal.aborted).toBe(false)
})

it('does not stop an unrelated Apps job when an exact recovery target exists', async () => {
  const h = fixture()
  const app = await h.app('background', 20)
  h.pending.set('pending', { id: 'pending', botId: 'bot', chatId: 'room', messageId: 'recover',
    routeKey: 'recovery-route', startedAtMs: 10 })
  expect((await h.stop({ routeKey: 'recovery-route' })).cancelledTurns).toBe(1)
  expect(h.pending.size).toBe(0)
  expect(app.signal.aborted).toBe(false)
})

it('counts the same inbound, active and generating request once even during handover', async () => {
  const h = fixture()
  const ordinary = h.ordinary('shared', 10)
  h.registry.trackInflightController('bot', 'room', 'group', 'shared', ordinary,
    { routeKey: 'shared', senderOpenId: 'author' })
  const app = await h.app('shared', 10)
  expect((await h.stop({ rootId: 'shared' })).cancelledTurns).toBe(1)
  expect(app.signal.aborted).toBe(true)
  expect(ordinary.signal.aborted).toBe(true)
  expect((await h.stop({ rootId: 'shared' })).cancelledTurns).toBe(0)
})

it('selects a newer inbound request still waiting for admission', async () => {
  const h = fixture()
  const app = await h.app('background', 10)
  const controller = new AbortController()
  h.registry.trackInflightController('bot', 'room', 'group', 'waiting', controller,
    { routeKey: 'waiting', senderOpenId: 'author' })
  expect((await h.stop()).cancelledTurns).toBe(1)
  expect(controller.signal.aborted).toBe(true)
  expect(app.signal.aborted).toBe(false)
})

it.each(['group', 'p2p'] as const)('stops a %s background job when the active route changed before the command', async chatType => {
  const h = fixture(chatType)
  const app = await h.app('source', 10, {}, chatType === 'group' ? 'app:room:source' : 'app:room:p2p')
  expect((await h.stop({ routeKey: 'app:room:msg:stop' })).cancelledTurns).toBe(1)
  expect(app.signal.aborted).toBe(true)
})
