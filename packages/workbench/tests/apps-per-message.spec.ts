import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildRouteKey, type InboundLarkMessage } from '@workmate/channel-lark'
import { expect, it, onTestFinished } from 'vitest'
import { appsMessageOrigin, type AppsBodyReceipt } from '../src/apps/message-origin.js'
import { AppsService } from '../src/apps/service.js'
import type { AgentDecision } from '../src/session-coordinator.js'
import { LarkBridgeStore } from '../src/store.js'
import { quantityApps } from './apps-fixture.js'

function fixture(chatType: 'group' | 'p2p' = 'group', trusted = true) {
  const dir = mkdtempSync(join(tmpdir(), 'apps-single-'))
  const store = new LarkBridgeStore(dir)
  const shutdown = new AbortController()
  onTestFinished(() => { shutdown.abort(); store.close(); rmSync(dir, { recursive: true, force: true }) })
  const bot = store.upsertBot({ id: 'bot', name: 'demo', larkAppId: 'app', larkAppSecret: 'fixture',
    defaultWorkingDir: dir, agentPreset: 'standard', groupAccessMode: 'all_joined', p2pEnabled: true,
    allowedUsers: ['author'], experimental: { apps: true, appsPreview: true }, useInteractiveCard: true,
    p2pSessionMode: 'per_message', groupSessionMode: 'per_message' })
  const msg = { botId: bot.id, chatId: 'room', chatType, larkAppId: bot.larkAppId,
    senderType: 'user', senderOpenId: 'author', msgType: 'text', messageId: 'question' } as InboundLarkMessage
  const routeKey = buildRouteKey(bot.larkAppId, msg.chatId, 'msg:' + msg.messageId)
  const trigger = chatType === 'group' ? 'mention' : 'p2p'
  const replyMode = chatType === 'group' ? 'reply' : 'chat'
  const decision = { trigger, replyMode, userText: '/apps 数量试算', sessionMode: 'per_message', routeKey } as AgentDecision
  const managed = { sessionId: 'session', botId: bot.id, chatId: msg.chatId, routeKey, trigger,
    createdAtMs: Date.now(), lastActivityMs: Date.now() }
  const origin = appsMessageOrigin(bot, msg, decision, store)
  store.upsertManagedSession(managed, trusted ? origin : undefined)
  const receipt = (messageId: string) => ({ messageId, chatId: msg.chatId, larkAppId: msg.larkAppId,
    ...(chatType === 'group' && { rootId: msg.messageId }) })
  const proof: AppsBodyReceipt = { seq: 7, routeKey, replyMode, receipts: [receipt('first'), receipt('last')] }
  const open = () => new AppsService({ store, origin: () => 'https://example.org', signal: shutdown.signal })
  const service = open()
  const prepare = () => service.prepare(msg, 'session', proof.seq, quantityApps, replyMode)
  const publish = async () => {
    expect(service.admitted(msg, 'session', proof)).toBe(true)
    const ready = (await prepare())!
    expect(ready.delivered([...proof.receipts, receipt('final')])).toBe(true)
    return ready.entry.id
  }
  const bind = () => store.upsertBinding({ ...managed, routeKey: 'reused', chatType, larkAppId: bot.larkAppId,
    userOpenId: msg.senderOpenId, agentPreset: bot.agentPreset, workspaceName: 'workspace', workingDir: dir })
  return { bot, msg, decision, store, managed, service, proof, receipt, prepare, open, publish, bind }
}

it.each(['group', 'p2p'] as const)('publishes %s only with the original verified body and no shared draft', async type => {
  const { service, msg, proof, receipt, prepare, open, store } = fixture(type)
  expect(Object.keys(store.getManagedSession('session')!)).not.toContain('appsOrigin')
  expect(store.getBindingBySessionId('session')).toBeUndefined()
  expect(service.previews.admitted(msg, 'session')).toBe(false)
  expect(service.admitted(msg, 'session')).toBe(false)
  expect(await prepare()).toBeUndefined()
  for (const patch of [{ messageId: 'other' }, { senderOpenId: 'other' }, { botId: 'other' },
    { larkAppId: 'other' }, { chatId: 'other' }, { rootId: 'other' }, { replyAnchorMessageId: 'other' },
    { threadId: 'other' }, { senderType: 'bot' as const }, { localBusSynthetic: true }]) {
    expect(service.admitted({ ...msg, ...patch }, 'session', proof)).toBe(false)
  }
  expect(service.admitted(msg, 'session', { ...proof, routeKey: 'other' })).toBe(false)
  expect(service.admitted(msg, 'session', { ...proof, receipts: [] })).toBe(false)
  expect(service.admitted(msg, 'session', { ...proof, receipts: [{ ...receipt('wrong'), chatId: 'other' }] })).toBe(false)
  expect(service.admitted(msg, 'session', proof)).toBe(true)
  expect(service.admitted(msg, 'session', { ...proof, seq: 8 })).toBe(false)
  expect(service.admitted(msg, 'session', { ...proof, receipts: [receipt('other')] })).toBe(false)
  const ready = (await prepare())!
  expect(ready.delivered(proof.receipts)).toBe(false)
  expect(ready.delivered([receipt('other'), receipt('last'), receipt('final')])).toBe(false)
  expect(ready.delivered([...proof.receipts, receipt('final')])).toBe(true)
  const restarted = open()
  const id = ready.entry.id
  expect(restarted.answers('session')).toEqual([7])
  expect((await restarted.owner('session', 7, { op: 'read' })).apps?.html).toBe(quantityApps)
  expect((await restarted.sidebar({ op: 'read', id })).apps?.html).toBe(quantityApps)
  expect((await restarted.sidebar({ op: 'check', id })).expires).toBeGreaterThan(Date.now())
})

it('never treats a similarly named managed session or an unbound route as a single-use grant', async () => {
  const { bot, msg, decision, store, service, proof, prepare, bind } = fixture('group', false)
  expect(appsMessageOrigin(bot, msg, { ...decision, userText: '讲讲任务的定义' }, store)).toBeUndefined()
  expect(appsMessageOrigin(bot, { ...msg, senderType: 'bot' }, decision, store)).toBeUndefined()
  expect(appsMessageOrigin(bot, msg, { ...decision, sessionMode: 'thread' }, store)).toBeUndefined()
  expect(service.admitted(msg, 'session', proof)).toBe(false)
  expect(await prepare()).toBeUndefined()
  bind()
  expect(service.admitted(msg, 'session', proof)).toBe(false)
  const ready = (await prepare())!
  expect(ready.delivered(proof.receipts)).toBe(true)
  store.deleteBinding('reused')
  expect(service.admitted(msg, 'session', proof)).toBe(false)
  expect(service.answers('session')).toEqual([])
  expect((await service.sidebar({ id: ready.entry.id, op: 'read' })).unavailable).toBe(true)
})

it.each(['archive', 'replace', 'rebind', 'group', 'bot', 'app', 'private', 'question', 'first', 'last', 'final'])(
  'never restores the single-use answer after %s even if the original settings return', async reason => {
    const { store, service, msg, managed, bot, publish, bind, open } = fixture(reason === 'private' ? 'p2p' : 'group')
    const id = await publish()
    if (reason === 'archive') store.markSessionArchived('session')
    else if (reason === 'replace') store.upsertManagedSession(managed)
    else if (reason === 'rebind') {
      bind()
      expect((await service.sidebar({ id, op: 'check' })).unavailable).toBe(true)
      store.deleteBinding('reused')
    } else if (reason === 'group') {
      const group = { botId: bot.id, chatId: msg.chatId }
      store.upsertGroup({ ...group, appsEnabled: 'off' })
      store.upsertGroup({ ...group, appsEnabled: 'on' })
    } else if (reason === 'private' || reason === 'app' || reason === 'bot') {
      const patch = reason === 'app' ? { larkAppId: 'replaced' } :
        reason === 'private' ? { allowedUsers: ['someone-else'] } : { enabled: false }
      store.upsertBot({ ...bot, ...patch })
      store.upsertBot(bot)
    } else service.revoke(bot.id, reason, msg.chatId)
    const restarted = open()
    expect(restarted.answers('session')).toEqual([])
    expect((await restarted.owner('session', 7, { op: 'read' })).unavailable).toBe(true)
    expect((await restarted.sidebar({ id, op: 'check' })).unavailable).toBe(true)
  })

it('rejects a late receipt after a temporary permission loss and leaves unrelated sessions alone', async () => {
  const { store, service, msg, proof, prepare, bot, receipt, managed, decision } = fixture()
  expect(service.admitted(msg, 'session', proof)).toBe(true)
  const ready = (await prepare())!
  const other = { ...msg, chatId: 'another' }
  const routeKey = buildRouteKey(bot.larkAppId, other.chatId, 'msg:' + other.messageId)
  store.upsertGroup({ botId: bot.id, chatId: other.chatId, appsEnabled: 'on' })
  store.upsertManagedSession({ ...managed, chatId: other.chatId, routeKey, sessionId: 'another-session' },
    appsMessageOrigin(bot, other, { ...decision, routeKey }, store))
  const otherProof = { ...proof, routeKey, receipts: proof.receipts.map(part => ({ ...part, chatId: other.chatId })) }
  expect(service.admitted(other, 'another-session', otherProof)).toBe(true)
  expect(ready.available()).toBe(true)
  store.upsertBot({ ...bot, experimental: { apps: false } })
  store.upsertBot(bot)
  expect(service.admitted(other, 'another-session', otherProof)).toBe(true)
  expect(ready.delivered([...proof.receipts, receipt('final')])).toBe(false)
  expect(service.answers('session')).toEqual([])
})
