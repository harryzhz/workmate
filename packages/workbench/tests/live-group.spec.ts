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
import { LiveService } from '../src/live/service.js'
import { LarkBridgeStore } from '../src/store.js'

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'live-group-'))
  let store = new LarkBridgeStore(dir)
  onTestFinished(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const register = (id: string, live: boolean) => store.upsertBot({
    id, name: id, larkAppId: id + '-app', larkAppSecret: 'fixture', defaultWorkingDir: dir,
    agentPreset: 'standard', groupAccessMode: 'configured_only', experimental: { live },
  })
  const bot = register('demo', false)
  const msg = { botId: bot.id, chatId: 'room', chatType: 'group', larkAppId: bot.larkAppId,
    senderType: 'user', senderOpenId: 'author', messageId: 'source' } as InboundLarkMessage
  const binding = { botId: bot.id, chatId: msg.chatId, chatType: 'group', larkAppId: bot.larkAppId,
    sessionId: 'session', trigger: 'mention' }
  const managed = { ...binding }
  vi.spyOn(store, 'getBindingBySessionId').mockImplementation(() => binding as never)
  vi.spyOn(store, 'getManagedSession').mockImplementation(() => managed as never)
  const service = new LiveService({ store, origin: () => 'https://example.org',
    signal: new AbortController().signal })
  const api = (method: 'GET' | 'PUT' | 'POST', path: string, body?: object, principalKind = 'owner') =>
    dispatchLarkApiRequest({} as Context, { store, liveAnswers: service, recordApiTiming: vi.fn(),
      syncGroupWorkspace: vi.fn() } as unknown as LarkBridgeManager, { method, path, body, principalKind } as never)
  const group = (liveEnabled: string, chatId = 'room', botId = bot.id) =>
    store.upsertGroup({ botId, chatId, liveEnabled })
  const reopen = () => { store.close(); store = new LarkBridgeStore(dir); return store }
  return { store, bot, register, msg, group, service, api, binding, managed, reopen }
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
