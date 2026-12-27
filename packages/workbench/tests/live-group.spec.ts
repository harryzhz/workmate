import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { LarkGroupConfigSchema, type InboundLarkMessage } from '@workmate/channel-lark'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { LarkBridgeManager } from '../src/bridge-manager.js'
import { dispatchLarkApiRequest } from '../src/http-api.js'
import { directLive, liveReminder, liveScope } from '../src/live.js'
import { livePreviewEnabled } from '../src/live/policy.js'
import { LiveService } from '../src/live/service.js'
import { LarkBridgeStore } from '../src/store.js'

function fixture(bindings: 'stub' | 'group' | 'p2p' = 'stub') {
  const dir = mkdtempSync(join(tmpdir(), 'live-group-'))
  let store = new LarkBridgeStore(dir)
  const shutdown = new AbortController()
  onTestFinished(() => { shutdown.abort(); store.close(); rmSync(dir, { recursive: true, force: true }) })
  const register = (id: string, live: boolean) => store.upsertBot({
    id, name: id, larkAppId: id + '-app', larkAppSecret: 'fixture', defaultWorkingDir: dir,
    agentPreset: 'standard', groupAccessMode: 'configured_only', experimental: { live },
  })
  const bot = register('demo', false)
  const chatType = bindings === 'p2p' ? 'p2p' : 'group'
  const msg = { botId: bot.id, chatId: 'room', chatType, larkAppId: bot.larkAppId,
    senderType: 'user', senderOpenId: 'author', messageId: 'source' } as InboundLarkMessage
  const binding = { botId: bot.id, chatId: msg.chatId, chatType, larkAppId: bot.larkAppId,
    sessionId: 'session', trigger: chatType === 'p2p' ? 'p2p' : 'mention' }
  const managed = { ...binding }
  if (bindings === 'stub') {
    vi.spyOn(store, 'getBindingBySessionId').mockImplementation(() => binding as never)
    vi.spyOn(store, 'getManagedSession').mockImplementation(() => managed as never)
  } else {
    store.upsertBinding({ ...binding, routeKey: 'route', chatType, workspaceName: 'test',
      userOpenId: chatType === 'p2p' ? msg.senderOpenId : undefined,
      agentPreset: bot.agentPreset, workingDir: bot.defaultWorkingDir, createdAtMs: Date.now(), lastActivityMs: Date.now() })
  }
  const service = new LiveService({ store, origin: () => 'https://example.org', signal: shutdown.signal })
  const api = (method: 'GET' | 'PUT' | 'POST', path: string, body?: object, principalKind = 'owner') =>
    dispatchLarkApiRequest({} as Context, { store, liveAnswers: service, recordApiTiming: vi.fn(),
      syncGroupWorkspace: vi.fn(), syncBot: vi.fn() } as unknown as LarkBridgeManager, { method, path, body, principalKind } as never)
  const group = (liveEnabled: string, chatId = 'room', botId = bot.id) =>
    store.upsertGroup({ botId, chatId, liveEnabled })
  const reopen = () => { store.close(); store = new LarkBridgeStore(dir); return store }
  return { store, bot, register, msg, group, service, api, binding, managed, reopen, shutdown }
}

describe('group Live overrides', () => {
  it('defaults legacy rows to inherit, rejects invalid modes and persists independent settings through the API', async () => {
    const { api, store, bot, group, register, reopen } = fixture()
    expect(LarkGroupConfigSchema.parse({ key: 'k', botId: bot.id, chatId: 'room' }).liveEnabled).toBe('inherit')
    expect(() => group('yes')).toThrow()
    const path = '/groups/demo/room'
    expect((await api('PUT', path, { liveEnabled: 'on' }, 'lark-viewer')).status).toBe(403)
    expect(store.getGroup(bot.id, 'room')).toBeUndefined()
    expect((await api('PUT', path, { liveEnabled: 'on', botId: 'other', chatId: 'other' })).status).toBe(200)
    await api('PUT', path, { description: '保留配置' })
    expect((await api('GET', path)).payload).toMatchObject({ group: { config: { liveEnabled: 'on' } } })
    group('off', 'second')
    const other = register('other', true)
    group('off', 'room', other.id)
    const disk = reopen()
    expect(disk.getEffectiveGroup(bot.id, 'room')?.liveEnabled).toBe('on')
    expect(disk.getEffectiveGroup(bot.id, 'second')?.liveEnabled).toBe('off')
    expect(disk.getEffectiveGroup(other.id, 'room')?.liveEnabled).toBe('off')
    expect((await api('PUT', path, { liveEnabled: 'inherit' })).status).toBe(200)
    expect(disk.getEffectiveGroup(bot.id, 'room')?.liveEnabled).toBe('inherit')
  })

  it.each([false, true])('rechecks group settings and keeps private chat on the partner default (%s)', async enabled => {
    const { bot, msg, group, store, api } = fixture()
    store.upsertBot({ ...bot, experimental: { ...bot.experimental, live: enabled } })
    const decision = { userText: '/page 变化', trigger: 'mention' } as never
    for (const mode of ['inherit', 'off', 'on'] as const) {
      group(mode)
      const active = mode === 'on' || (mode === 'inherit' && enabled)
      expect(directLive(bot, msg, decision, store)).toBe(active ? 'explicit' : undefined)
      const prompt = liveReminder(bot, 'session', 'mention', '变化', msg, store)
      const { payload } = await api('GET', '/sessions/session/live')
      const scope = liveScope(store.getBot(bot.id), 'session', msg, store)
      const old = createHash('sha256').update(JSON.stringify([bot.id, 'session'])).digest('hex').slice(0, 16)
      expect(payload).toEqual({ ok: true, scope, ...(active && { legacy: {
        scope: old, botId: bot.id, appId: bot.larkAppId, chatType: 'group', chatId: msg.chatId,
      } }) })
      expect(scope).not.toBe(old)
      expect(Boolean(scope)).toBe(active)
      if (active) {
        expect(prompt).toContain('界面设计')
        expect(prompt).not.toContain(scope)
        expect(prompt).toContain('workmate-page')
        expect(liveReminder(bot, 'session', 'mention', '/page', msg, store)).not.toContain('界面设计')
      } else expect(prompt).toBeUndefined()
      expect(directLive(bot, { ...msg, chatType: 'p2p' }, decision, store)).toBe(enabled ? 'explicit' : undefined)
    }
    store.upsertGroup({ botId: bot.id, chatId: msg.chatId, enabled: false })
    expect(directLive(bot, msg, decision, store)).toBeUndefined()
    expect(liveReminder(bot, 'session', 'mention', '/page 变化', msg, store)).toBeUndefined()
    expect((await api('GET', '/sessions/session/live')).payload).toMatchObject({ scope: null })
  })

  it('binds the shared v1 label to the current private chat only while permitted', async () => {
    const { store, bot, group, binding, managed, api } = fixture()
    group('on')
    const path = '/sessions/session/live'
    const read = async () => (await api('GET', path)).payload
    const scope = liveScope({ ...bot, experimental: { ...bot.experimental, live: true } }, binding.sessionId)
    expect(await read()).toMatchObject({ legacy: { scope, chatType: 'group', chatId: binding.chatId } })
    Object.assign(binding, { chatType: 'p2p', chatId: 'private', trigger: 'p2p' })
    Object.assign(managed, binding)
    const denied = { ok: true, scope: null }
    expect(await read()).toEqual(denied)
    const enabled = store.upsertBot({ ...bot, experimental: { ...bot.experimental, live: true } })
    expect(await read()).toEqual({ ok: true, scope, legacy: {
      scope, botId: bot.id, appId: bot.larkAppId, chatType: 'p2p', chatId: binding.chatId,
    } })
    expect((await api('GET', path, undefined, 'lark-viewer')).status).toBe(403)
    binding.chatId = 'second'
    expect(await read()).toEqual(denied)
    managed.chatId = binding.chatId
    expect(await read()).toMatchObject({ scope, legacy: { chatType: 'p2p', chatId: 'second' } })
    binding.larkAppId = 'other'
    expect(await read()).toEqual(denied)
    binding.larkAppId = bot.larkAppId
    store.upsertBot({ ...enabled, p2pEnabled: false })
    expect(await read()).toEqual(denied)
  })

  it('revokes reads, heartbeats and outstanding publications when disabled or rebound', async () => {
    const { bot, group, msg, service, api, binding, managed } = fixture()
    group('on')
    group('on', 'other-room')
    const scope = (await api('GET', '/sessions/session/live')).payload
    expect((await api('GET', '/sessions/session/live', undefined, 'lark-viewer')).status).toBe(403)
    binding.larkAppId = 'unrelated'
    expect((await api('GET', '/sessions/session/live')).payload).toEqual({ ok: true, scope: null })
    binding.larkAppId = bot.larkAppId
    const src = '<button>增加</button><script>const button = document.querySelector("button"); button.addEventListener("click", () => { button.textContent = "完成" })</script>'
    const answer = (await service.prepare(msg, 'session', 9, src, 'reply'))!
    const receipt = { messageId: 'reply', chatId: msg.chatId, larkAppId: msg.larkAppId }
    expect(answer.delivered([receipt])).toBe(true)
    const id = answer.entry.id
    const check = () => service.sidebar({ id, op: 'check' })
    const path = '/sessions/session/live/9'
    const read = await service.sidebar({ id, op: 'read' })
    expect(read.page?.html).toBe(src)
    expect(await check()).toEqual({ expires: read.page!.expires })
    expect((await api('POST', path, { op: 'check' })).payload).toEqual({ expires: read.page!.expires })
    for (const op of ['read', 'check']) {
      expect((await api('POST', path, { op }, 'lark-viewer')).status).toBe(403)
    }
    const pending = (await service.prepare(msg, 'session', 10, src, 'reply'))!
    group('off')
    expect(pending.delivered([{ ...receipt, messageId: 'late' }])).toBe(false)
    expect((await service.sidebar({ id, op: 'read' })).unavailable).toBe(true)
    expect((await check()).unavailable).toBe(true)
    expect((await api('POST', path, { op: 'read' })).payload).toMatchObject({ unavailable: true })
    expect((await api('POST', path, { op: 'check' })).payload).toMatchObject({ unavailable: true })
    expect(await service.prepare(msg, 'session', 10, src, 'reply')).toBeUndefined()
    group('on')
    expect((await service.sidebar({ id, op: 'read' })).page?.html).toBe(src)
    binding.chatId = 'other-room'
    expect((await api('GET', '/sessions/session/live')).payload).toMatchObject({ scope: null })
    managed.chatId = binding.chatId
    expect((await api('GET', '/sessions/session/live')).payload).not.toEqual(scope)
    expect((await service.owner('session', 9, { op: 'read' })).unavailable).toBe(true)
    expect((await check()).unavailable).toBe(true)
  })
})

describe('live preview sharing', () => {
  it('persists per-partner and per-group consent through owner edits without changing other groups', async () => {
    const { store, bot, api, msg, group, register, reopen } = fixture()
    group('on')
    const path = '/groups/demo/room'
    expect(livePreviewEnabled(bot, msg, store)).toBe(false)
    expect((await api('PUT', path, { livePreviewEnabled: 'on' }, 'lark-viewer')).status).toBe(403)
    expect((await api('PUT', '/bots/demo', { ...bot, experimental: { livePreview: true } }, 'lark-viewer')).status).toBe(403)
    expect((await api('PUT', path, { livePreviewEnabled: 'auto' })).status).toBe(400)
    expect(livePreviewEnabled(bot, msg, store)).toBe(false)
    const saved = await api('PUT', '/bots/demo', { ...bot, experimental: { ...bot.experimental, live: true, livePreview: true } })
    expect(saved.payload).toMatchObject({ bot: { experimental: { live: true, livePreview: true } } })
    expect(livePreviewEnabled(bot, msg, store)).toBe(true)
    expect((await api('PUT', path, { livePreviewEnabled: 'off' })).status).toBe(200)
    await api('PUT', path, { description: '独立配置' })
    expect((await api('GET', path)).payload).toMatchObject({
      group: { config: { liveEnabled: 'on', livePreviewEnabled: 'off' } },
    })
    const other = register('other', true)
    group('on', msg.chatId, other.id)
    group('on', 'second')
    const disk = reopen()
    expect(disk.getBot(bot.id)?.experimental.livePreview).toBe(true)
    expect(livePreviewEnabled(bot, msg, disk)).toBe(false)
    expect(livePreviewEnabled(bot, { ...msg, chatId: 'second' }, disk)).toBe(true)
    expect(livePreviewEnabled(other, { ...msg, botId: other.id, larkAppId: other.larkAppId }, disk)).toBe(false)
    expect((await api('PUT', path, { livePreviewEnabled: 'inherit' })).status).toBe(200)
    expect(livePreviewEnabled(bot, msg, disk)).toBe(true)
  })

  it.each([true, false])('requires an admitted origin, enabled Pages and a card for each preview (default %s)', enabled => {
    const { store, bot, msg } = fixture()
    const saved = store.upsertBot({ ...bot, experimental: { live: true, livePreview: enabled } })
    const allowed = () => livePreviewEnabled(bot, msg, store)
    const direct = () => livePreviewEnabled(bot, { ...msg, chatType: 'p2p', chatId: 'direct' }, store)
    expect(allowed()).toBe(false)
    expect(direct()).toBe(enabled)
    const set = (patch: object) => store.upsertGroup({ botId: bot.id, chatId: msg.chatId, ...patch })
    for (const mode of ['inherit', 'on', 'off']) {
      set({ livePreviewEnabled: mode })
      expect(allowed()).toBe(mode === 'inherit' ? enabled : mode === 'on')
      expect(direct()).toBe(enabled)
    }
    set({ livePreviewEnabled: 'on', liveEnabled: 'off' })
    expect(allowed()).toBe(false)
    set({ liveEnabled: 'on', replyFormat: 'text' })
    expect(allowed()).toBe(false)
    set({ enabled: false, replyFormat: 'card' })
    expect(allowed()).toBe(false)
    set({ enabled: true })
    expect(allowed()).toBe(true)
    for (const invalid of [{ larkAppId: '' }, { larkAppId: 'wrong' }, { botId: 'wrong' }, { chatId: '' }]) {
      expect(livePreviewEnabled(bot, { ...msg, ...invalid }, store)).toBe(false)
    }
    store.upsertBot({ ...saved, useInteractiveCard: false })
    expect(allowed()).toBe(true)
    expect(direct()).toBe(false)
    set({ replyFormat: 'inherit' })
    expect(allowed()).toBe(false)
    store.upsertBot({ ...saved, p2pEnabled: false })
    expect(direct()).toBe(false)
    expect(allowed()).toBe(true)
    store.upsertBot({ ...saved, enabled: false })
    expect(allowed()).toBe(false)
    expect(direct()).toBe(false)
  })
})

describe('synchronous preview revocation on store writes', () => {
  it.each(['group', 'partner', 'remove group', 'remove partner', 'rebind', 'unbind', 'ownership', 'archive'])(
    'does not revive a draft after a transient %s change between heartbeats', change => {
      const { store, bot, msg, service, group, binding } = fixture('group')
      const enabled = store.upsertBot({ ...bot, experimental: { live: true, livePreview: true } })
      const room = group('inherit')
      const route = store.getBindingBySessionId(binding.sessionId)!
      const owner = store.getManagedSession(route.sessionId)!
      const signal = new AbortController().signal
      const open = () => service.previews.open(msg, route.sessionId, 'reply', signal, () => true)!
      const receipt = { messageId: 'early', chatId: msg.chatId, larkAppId: msg.larkAppId }
      const active = open()
      const disconnected = open()
      const awaitingAck = open()
      for (const grant of [active, disconnected]) {
        expect(grant.confirm(receipt)).toBe(true)
        expect(grant.frame('公开说明\n```workmate-page\n<p>草稿</p>')).toBe(true)
      }
      const read = vi.fn()
      service.previews.subscribe(active.entry.id, signal, read)
      store.upsertGroup({ ...room, description: '保留原权限' })
      group('off', 'unrelated')
      expect(read).toHaveBeenCalledTimes(1)
      expect(read).toHaveBeenCalledWith({ type: 'snapshot', frame: expect.objectContaining({ markup: '<p>草稿</p>' }) })

      if (change === 'group') store.upsertGroup({ ...room, livePreviewEnabled: 'off' })
      if (change === 'partner') store.upsertBot({ ...enabled, experimental: { live: true, livePreview: false } })
      if (change === 'remove group') store.deleteGroup(bot.id, msg.chatId)
      if (change === 'remove partner') store.deleteBot(bot.id)
      if (change === 'rebind') store.upsertBinding({ ...route, sessionId: 'different' })
      if (change === 'unbind') store.deleteBinding(route.routeKey)
      if (change === 'ownership') store.upsertManagedSession({ ...owner, chatId: 'elsewhere' })
      if (change === 'archive') store.markSessionArchived(route.sessionId)
      expect(read).toHaveBeenLastCalledWith({ type: 'revoke' })

      store.upsertBot(enabled)
      store.upsertGroup(room)
      store.upsertBinding(route)
      store.upsertManagedSession({ ...owner, archivedAtMs: undefined })
      expect(awaitingAck.confirm(receipt)).toBe(false)
      expect(service.previews.subscribe(disconnected.entry.id, signal, read)).toBeUndefined()
      expect(active.frame('公开说明\n```workmate-page\n<p>迟到</p>')).toBe(false)
      expect(read).toHaveBeenCalledTimes(2)
      expect(open().confirm(receipt)).toBe(true)
    },
  )

  it.each(['allowed user', 'administrator', 'disabled', 'different user', 'unknown user'])(
    'requires current private-chat access and the same bound sender (%s)', change => {
      const { store, bot, msg, binding, service } = fixture('p2p')
      const route = store.getBindingBySessionId(binding.sessionId)!
      const enabled = store.upsertBot({ ...bot, experimental: { live: true, livePreview: true },
        p2pEnabled: true, allowedUsers: change === 'allowed user' ? ['author'] : ['other'],
        adminUsers: change === 'allowed user' ? [] : ['author'] })
      const signal = new AbortController().signal
      const open = () => service.previews.open(msg, route.sessionId, 'chat', signal, () => true)
      const grant = open()!
      expect(grant.confirm({ messageId: 'early', chatId: msg.chatId, larkAppId: msg.larkAppId })).toBe(true)
      const read = vi.fn()
      service.previews.subscribe(grant.entry.id, signal, read)
      if (change === 'allowed user') store.upsertBot({ ...enabled, allowedUsers: ['other'] })
      if (change === 'administrator') store.upsertBot({ ...enabled, adminUsers: [] })
      if (change === 'disabled') store.upsertBot({ ...enabled, p2pEnabled: false })
      if (change === 'different user') store.upsertBinding({ ...route, userOpenId: 'other' })
      if (change === 'unknown user') store.upsertBinding({ ...route, userOpenId: undefined })
      expect(read).toHaveBeenLastCalledWith({ type: 'revoke' })
      expect(open()).toBeUndefined()
      store.upsertBot(enabled)
      store.upsertBinding(route)
      expect(service.previews.subscribe(grant.entry.id, signal, read)).toBeUndefined()
      expect(open()).toBeDefined()
    },
  )

  it('requires a known private-chat identity even with an open allowlist, while preserving group admission', () => {
    const { store, bot, msg, binding, service, group } = fixture('p2p')
    const route = store.getBindingBySessionId(binding.sessionId)!
    const enabled = store.upsertBot({ ...bot, experimental: { live: true, livePreview: true }, allowedUsers: [] })
    expect(service.previews.admitted(msg, route.sessionId)).toBe(true)
    for (const senderOpenId of [undefined, '', ' ', ' author ']) {
      store.upsertBinding({ ...route, userOpenId: senderOpenId })
      expect(service.previews.admitted({ ...msg, senderOpenId }, route.sessionId)).toBe(false)
    }
    store.upsertBot({ ...enabled, allowedUsers: ['other'], p2pEnabled: false })
    group('inherit')
    store.upsertBinding({ ...route, chatType: 'group', trigger: 'mention', userOpenId: undefined })
    expect(service.previews.admitted({ ...msg, chatType: 'group' }, route.sessionId)).toBe(true)
  })

  it('closes previous drafts when a replacement starts before the old manager exits', () => {
    const { store, bot, msg, binding, service, group, shutdown } = fixture('group')
    store.upsertBot({ ...bot, experimental: { live: true, livePreview: true } })
    group('inherit')
    const next = new AbortController()
    onTestFinished(() => next.abort())
    const open = (owner: LiveService) => owner.previews.open(msg, binding.sessionId, 'reply', next.signal, () => true)
    const old = open(service)!
    const receipt = { messageId: 'early', chatId: msg.chatId, larkAppId: msg.larkAppId }
    expect(old.confirm(receipt)).toBe(true)
    const events = vi.fn()
    service.previews.subscribe(old.entry.id, next.signal, events)
    const replacement = new LiveService({ store, origin: () => 'https://example.org', signal: next.signal })
    expect(events).toHaveBeenLastCalledWith({ type: 'abort' })
    expect(open(service)).toBeUndefined()
    const active = open(replacement)!
    expect(active.confirm(receipt)).toBe(true)
    shutdown.abort()
    expect(active.valid()).toBe(true)
    group('off')
    group('inherit')
    expect(active.valid()).toBe(false)
  })

  it('releases the store observer when a service shuts down', () => {
    const { store, service, shutdown } = fixture('group')
    const recheck = vi.spyOn(service.previews, 'recheck')
    shutdown.abort()
    const next = new AbortController()
    onTestFinished(() => next.abort())
    new LiveService({ store, origin: () => 'https://example.org', signal: next.signal })
    store.upsertGroup({ botId: 'demo', chatId: 'room', livePreviewEnabled: 'off' })
    expect(recheck).not.toHaveBeenCalled()
  })
})
