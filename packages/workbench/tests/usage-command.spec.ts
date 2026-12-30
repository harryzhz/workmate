import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LarkBotConfigSchema, type LarkBotTransport } from '@workmate/channel-lark'
import { createCodexRuntime } from '../../runtimes/plugin/src/runtime/codex-runtime.js'
import { BUILTIN_RUNTIMES } from '../../runtimes/plugin/src/runtime/config.js'
import { RuntimeProfileStore } from '../../runtimes/plugin/src/runtime/profile-store.js'
import { ExternalRuntimeRegistry } from '../../runtimes/plugin/src/runtime/registry.js'
import { InboundPipeline, type InboundPipelineHost } from '../src/inbound-pipeline.js'
import type { RuntimeCatalog, RuntimeSubscriptionQuotasPayload } from '../src/runtime-catalog.js'
import { handleSlashCommand, type SlashCommandHost, type SlashCommandInput } from '../src/slash-commands.js'

const secret = 'private-test-detail'
function snapshot(pct: number, nextCursor?: string): RuntimeSubscriptionQuotasPayload {
  return {
    generatedAtMs: Date.now(), ttlMs: 300000, nextCursor,
    items: [{
      key: secret, runtimeId: secret, runtimeName: secret, status: 'ok', fetchedAtMs: 1_800_000_000_000,
      groups: [{ id: secret, name: secret, windows: [{ id: secret, label: secret, kind: 'weekly', remainingPct: pct }] }],
    }],
  }
}

function fixture() {
  const bot = LarkBotConfigSchema.parse({
    id: 'test', name: secret, larkAppId: 'cli_demo', larkAppSecret: 'sec_demo',
    defaultWorkingDir: '~', adminUsers: ['ou_admin'],
  })
  const controller = new AbortController()
  const getBot = vi.fn(() => bot)
  const getBinding = vi.fn()
  const recordEvent = vi.fn()
  const warn = vi.fn()
  const query = vi.fn<RuntimeCatalog['listSubscriptionQuotas']>().mockResolvedValue(snapshot(73))
  const send = vi.fn<LarkBotTransport['sendProactiveMessage']>().mockResolvedValue({ messageId: 'om_private' })
  const patch = vi.fn<LarkBotTransport['patchMessageCard']>().mockResolvedValue(undefined)
  const reply = vi.fn<SlashCommandInput['reply']>().mockResolvedValue(undefined)
  const host = {
    store: { getBot, getBinding, recordEvent, resolveBotWorkspaceName: () => 'demo' }, ctx: { logger: { warn } }, runtimes: { listSubscriptionQuotas: query },
    shutdownSignal: controller.signal,
  } as unknown as SlashCommandHost
  const input: SlashCommandInput = {
    bot, senderOpenId: 'ou_admin', senderType: 'user', chatType: 'p2p', chatId: 'oc_dm',
    command: { name: 'usage', args: '' }, routeKey: 'test', workingDir: '~', workspaceName: '',
    reply, usageTransport: { sendProactiveMessage: send, patchMessageCard: patch },
  }
  const run = (overrides?: Partial<SlashCommandInput>) => handleSlashCommand(host, { ...input, ...overrides })
  const cards = () => [
    ...send.mock.calls.map(([request]) => request.content),
    ...patch.mock.calls.map(([, card]) => JSON.stringify(card)),
  ]
  const notices = () => reply.mock.calls.map(([text]) => text).join(' ')
  return { bot, controller, getBot, getBinding, warn, recordEvent, query, send, patch, reply, host, run, cards, notices }
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('private subscription quota command', () => {
  it.each(['p2p', 'group'])('documents both forms and rejects extra arguments in %s', async chatType => {
    const f = fixture()
    await f.run({ chatType, command: { name: 'help', args: '' } })
    expect(f.notices()).toContain('/usage refresh')
    f.reply.mockClear()
    await f.run({ chatType, command: { name: 'usage', args: secret } })
    expect(f.notices()).toContain('/usage refresh')
    expect(f.notices()).not.toContain(secret)
    expect(f.query).not.toHaveBeenCalled()
    expect(f.send).not.toHaveBeenCalled()
  })

  it('rejects unverified humans, disabled direct chats and stale authorization before querying', async () => {
    const f = fixture()
    for (const input of [
      { senderType: 'bot' }, { senderType: undefined }, { senderOpenId: '' }, { senderOpenId: 'ou_other' },
      { senderOpenId: ' ou_admin' }, { chatType: undefined }, { chatType: 'unknown' },
      { bot: { ...f.bot, p2pEnabled: false } }, { bot: { ...f.bot, adminUsers: [] } },
    ] as const) await f.run(input)
    f.getBot.mockReturnValue({ ...f.bot, adminUsers: [] })
    await f.run({ chatType: 'group' })
    f.getBot.mockReturnValue({ ...f.bot, larkAppId: 'cli_another' })
    await f.run()
    expect(f.query).not.toHaveBeenCalled()
    expect(f.send).not.toHaveBeenCalled()
    expect(f.notices()).not.toContain(secret)
  })

  it('sends the cached view only to the requesting admin without accessing a session', async () => {
    const f = fixture()
    f.query.mockResolvedValue({ ...snapshot(0), cached: true })
    await f.run()
    expect(f.query).toHaveBeenCalledWith(expect.objectContaining({
      progress: 'start', refresh: false, signal: expect.any(AbortSignal),
    }))
    expect(f.send).toHaveBeenCalledWith(expect.objectContaining({
      receiveId: 'ou_admin', receiveIdType: 'open_id', msgType: 'interactive', privateCard: expect.any(Object),
    }))
    expect(f.cards()).toHaveLength(1)
    expect(f.cards()[0]).toMatch(/缓存.*0%/)
    expect(f.getBinding).not.toHaveBeenCalled()
    expect(f.reply).not.toHaveBeenCalled()
  })

  it('resumes reads during a slow send, coalesces snapshots and patches only the original card', async () => {
    const f = fixture()
    const ack = Promise.withResolvers<{ messageId: string }>()
    f.send.mockReturnValue(ack.promise)
    f.query.mockResolvedValueOnce(snapshot(21, 'a')).mockResolvedValueOnce(snapshot(43, 'b'))
    const result = f.run({ chatType: 'group', command: { name: 'usage', args: 'refresh' } })
    await vi.advanceTimersByTimeAsync(5_300)
    expect(f.query.mock.calls.map(([q]) => [q?.progress, q?.refresh]))
      .toEqual([['start', true], ['a', undefined], ['b', undefined]])
    expect(f.cards()[0]).toMatch(/更新中.*21%/)
    expect(f.reply).not.toHaveBeenCalled()
    expect(f.patch).not.toHaveBeenCalled()
    ack.resolve({ messageId: 'om_original' })
    await result
    expect(f.patch).toHaveBeenCalledOnce()
    expect(f.patch).toHaveBeenCalledWith('om_original', expect.any(Object),
      expect.objectContaining({ throwOnError: true, privateCard: true }))
    expect(f.cards()[1]).toContain('73%')
    expect(f.cards()[1]).not.toContain('更新中')
    expect(f.notices()).toContain('私聊')
    expect(f.notices()).not.toMatch(/%|CLI|private-test/)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['unchanged', 'deleted', 'replaced', 'discovered', 'auth changed'])(
    'rechecks the original directory after a slow receipt with a queued terminal view (%s)',
    async change => {
      const f = fixture()
      const home = mkdtempSync(join(tmpdir(), 'usage-test-'))
      const registry = new ExternalRuntimeRegistry({ processEnv: {} })
      const spec = {
        ...BUILTIN_RUNTIMES.find(entry => entry.id === 'codex')!,
        command: process.execPath, commandCandidates: [process.execPath], env: { CODEX_HOME: home },
      }
      const profile = { runtimeId: spec.id, id: 'demo', name: 'original' }
      const slow = Promise.withResolvers<void>()
      const ack = Promise.withResolvers<{ messageId: string }>()
      const probe = vi.fn(async (custom?: unknown) => {
        if (custom) await slow.promise
        const { groups, fetchedAtMs } = snapshot(custom ? 67 : 31).items[0]!
        return { status: 'ok' as const, groups, fetchedAtMs }
      })
      try {
        registry.register({ ...createCodexRuntime(spec), probeSubscriptionQuota: probe })
        registry.attachProfileStore(new RuntimeProfileStore({
          dataDir: home, specs: [spec], discoveryCacheTtlMs: 60_000, processEnv: {},
        }))
        await registry.upsertProfile(profile)
        f.query.mockImplementation(opts => registry.listSubscriptionQuotas(opts))
        f.send.mockReturnValue(ack.promise)
        const result = f.run({ chatType: 'group', command: { name: 'usage', args: 'refresh' } })
        await vi.advanceTimersByTimeAsync(1)
        expect(f.cards()[0]).toMatch(/更新中.*31%/)
        slow.resolve()
        await vi.advanceTimersByTimeAsync(5_350)
        const terminal = await f.query.mock.results[1]!.value
        expect(terminal.nextCursor).toBeUndefined()
        expect(terminal.items[1].groups[0].windows[0].remainingPct).toBe(67)
        expect(f.patch).not.toHaveBeenCalled()
        if (change === 'deleted') await registry.deleteProfile(spec.id, profile.id)
        if (change === 'replaced') await registry.upsertProfile({ ...profile, name: 'other', env: { EXAMPLE: 'changed' } })
        if (change === 'discovered') writeFileSync(join(home, 'extra.config.toml'), 'model = "sample"')
        if (change === 'auth changed') writeFileSync(join(home, 'auth.json'), '{}')
        ack.resolve({ messageId: 'om_private' })
        await result
        expect(f.send).toHaveBeenCalledOnce()
        expect(f.patch).toHaveBeenCalledOnce()
        expect(f.patch.mock.calls[0]![0]).toBe('om_private')
        expect(f.cards()[1]).toContain(change === 'unchanged' ? '67%' : '失效')
        if (change !== 'unchanged') expect(f.cards()[1]).not.toContain('%')
        expect(f.notices()).not.toContain('%')
        expect(f.query).toHaveBeenCalledTimes(2)
        expect(probe).toHaveBeenCalledTimes(2)
      } finally {
        f.controller.abort()
        slow.resolve()
        ack.resolve({ messageId: 'om_private' })
        await registry.dispose()
        rmSync(home, { recursive: true, force: true })
      }
    },
  )

  it('rejects the queued view itself before writing, even when the first view remains valid', async () => {
    const f = fixture()
    let current = true
    const ack = Promise.withResolvers<{ messageId: string }>()
    f.send.mockReturnValue(ack.promise)
    f.query.mockImplementationOnce(async options => {
      options?.onValidityCheck?.(() => true)
      return snapshot(31, 'next')
    }).mockImplementationOnce(async options => {
      options?.onValidityCheck?.(() => current)
      return snapshot(67)
    })
    const result = f.run()
    await vi.advanceTimersByTimeAsync(20)
    current = false
    ack.resolve({ messageId: 'om_private' })
    await result
    expect(f.cards()).toHaveLength(2)
    expect(f.cards()[1]).toContain('失效')
    expect(f.cards().join('')).not.toContain('67%')
  })

  it('fails closed when a cached reading cannot be validated before the first send', async () => {
    const f = fixture()
    f.query.mockImplementation(async options => {
      options?.onValidityCheck?.(() => { throw new Error(secret) })
      return { ...snapshot(71), cached: true }
    })
    await f.run()
    expect(f.cards()).toHaveLength(1)
    expect(f.cards()[0]).toContain('失效')
    expect(f.cards()[0]).not.toMatch(/%|private-test/)
    expect(f.query).toHaveBeenCalledOnce()
  })

  it('skips unchanged heartbeats and clears invalidated readings even when the group notice fails', async () => {
    const f = fixture()
    f.reply.mockRejectedValue(new Error(secret))
    const end = Promise.withResolvers<RuntimeSubscriptionQuotasPayload>()
    f.query.mockResolvedValueOnce(snapshot(31, 'a')).mockResolvedValueOnce(snapshot(31, 'b')).mockReturnValue(end.promise)
    const result = f.run({ chatType: 'group' })
    await vi.advanceTimersByTimeAsync(100)
    expect(f.patch).not.toHaveBeenCalled()
    end.resolve({ ...snapshot(52), invalidated: true })
    await result
    expect(f.reply).toHaveBeenCalledOnce()
    expect(f.warn).toHaveBeenCalledOnce()
    expect(JSON.stringify(f.warn.mock.calls)).not.toContain(secret)
    expect(f.cards()).toHaveLength(2)
    expect(f.cards()[1]).toContain('失效')
    expect(f.cards()[1]).not.toContain('%')
  })

  it('revokes further reads and clears the card when the admin changes', async () => {
    const f = fixture()
    const next = Promise.withResolvers<RuntimeSubscriptionQuotasPayload>()
    f.query.mockResolvedValueOnce(snapshot(37, 'a')).mockReturnValue(next.promise)
    const result = f.run()
    await vi.advanceTimersByTimeAsync(20)
    f.getBot.mockReturnValue({ ...f.bot, adminUsers: [] })
    next.resolve(snapshot(75, 'b'))
    await result
    expect(f.query).toHaveBeenCalledTimes(2)
    expect(f.cards()[1]).toContain('取消')
    expect(f.cards()[1]).not.toContain('%')
  })

  it('clears a terminal reading if the admin was removed while the first receipt was pending', async () => {
    const f = fixture()
    const ack = Promise.withResolvers<{ messageId: string }>()
    f.send.mockReturnValue(ack.promise)
    const result = f.run()
    await vi.advanceTimersByTimeAsync(30)
    f.getBot.mockReturnValue({ ...f.bot, adminUsers: [] })
    ack.resolve({ messageId: 'om_private' })
    await result
    expect(f.cards()[1]).toContain('已取消')
    expect(f.cards()[1]).not.toContain('%')
  })

  it('cancels a stalled private patch and clears the previous card on shutdown', async () => {
    const f = fixture()
    f.query.mockResolvedValueOnce(snapshot(31, 'a'))
    f.patch.mockImplementationOnce(async (_id, _card, options) => {
      await new Promise<void>((_, reject) => {
        options!.signal!.addEventListener('abort', () => reject(new Error(secret)), { once: true })
      })
    })
    const result = f.run()
    await vi.advanceTimersByTimeAsync(30)
    expect(f.patch).toHaveBeenCalledOnce()
    f.controller.abort()
    await result
    expect(f.patch.mock.calls[0]![2]?.signal?.aborted).toBe(true)
    expect(f.cards().at(-1)).toContain('已取消')
    expect(f.cards().at(-1)).not.toContain('%')
    expect(f.send).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([
    ['revoked', 'declined'], ['revoked', 'lost'], ['revoked', 'timeout'],
    ['expired', 'declined'], ['expired', 'lost'], ['expired', 'timeout'],
    ['unknown', 'lost'], ['unreadable', 'declined'], ['unchanged', 'lost'],
  ])('handles %s while a confirmed card update is %s', async (change, receipt) => {
    const f = fixture()
    const applied = Promise.withResolvers<void>()
    const response = Promise.withResolvers<void>()
    let changed = false
    let visible = ''
    f.query.mockResolvedValueOnce(snapshot(31, 'next')).mockImplementationOnce(async options => {
      if (change !== 'unknown') options?.onValidityCheck?.(() => {
        if (changed && change === 'unreadable') throw Error(secret)
        return !changed || change !== 'expired'
      })
      return snapshot(67)
    })
    f.send.mockImplementation(async ({ content }) => {
      visible = content
      return { messageId: 'om_private' }
    })
    f.patch.mockImplementationOnce(async (_, card) => {
      if (receipt !== 'declined') visible = JSON.stringify(card)
      applied.resolve()
      await response.promise
    }).mockImplementation(async (_, card) => { visible = JSON.stringify(card) })
    const result = f.run({ chatType: 'group' })
    await applied.promise
    expect(visible).toContain(receipt === 'declined' ? '31%' : '67%')
    changed = true
    if (change === 'revoked') f.getBot.mockReturnValue({ ...f.bot, adminUsers: [] })
    if (receipt === 'timeout') await vi.advanceTimersByTimeAsync(15_001)
    else response.reject(new Error(secret))
    await result
    response.resolve() // A late successful receipt must not reopen the old view.
    await vi.advanceTimersByTimeAsync(1)
    expect(f.send).toHaveBeenCalledOnce()
    expect(f.query).toHaveBeenCalledTimes(2)
    expect(f.patch).toHaveBeenCalledTimes(change === 'unchanged' ? 1 : 2)
    if (change !== 'unchanged') {
      expect(f.patch.mock.calls[1]![0]).toBe('om_private')
      expect(f.patch.mock.calls[1]![2]).toMatchObject({ privateCard: true, throwOnError: true })
      expect(visible).toContain(change === 'revoked' ? '已取消' : '失效')
      expect(visible).not.toMatch(/%|更新中|private-test/)
    }
    expect(f.notices()).toContain('未收到')
    expect(f.notices()).not.toMatch(/%|private-test/)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['reject', 'hang'])('bounds cleanup to one attempt when it also fails (%s)', async mode => {
    const f = fixture()
    const pending = Promise.withResolvers<RuntimeSubscriptionQuotasPayload>()
    f.query.mockResolvedValueOnce(snapshot(31, 'next')).mockImplementationOnce(async options => {
      options?.onValidityCheck?.(() => true)
      return snapshot(52, 'last')
    }).mockReturnValue(pending.promise)
    let stoppedBeforeCleanup = false
    let freshBudget = false
    f.patch.mockImplementationOnce(async () => {
      f.getBot.mockReturnValue({ ...f.bot, adminUsers: [] })
      throw Error(secret)
    }).mockImplementation(async (_, _card, options) => {
      stoppedBeforeCleanup = f.query.mock.calls[2]?.[0]?.signal?.aborted === true
      freshBudget = options?.signal?.aborted === false
      if (mode === 'reject') throw Error(secret)
      return new Promise(() => {})
    })
    const result = f.run()
    await vi.advanceTimersByTimeAsync(15_001)
    await result
    pending.resolve(snapshot(78))
    await vi.advanceTimersByTimeAsync(1)
    expect(f.patch.mock.calls.map(([id]) => id)).toEqual(['om_private', 'om_private'])
    expect(stoppedBeforeCleanup).toBe(true)
    expect(freshBudget).toBe(true)
    expect(f.cards()[2]).toContain('已取消')
    expect(f.cards()[2]).not.toContain('%')
    expect(f.send).toHaveBeenCalledOnce()
    expect(f.query).toHaveBeenCalledTimes(3)
    expect(f.notices()).toContain('未收到')
    expect(f.notices()).not.toMatch(/%|private-test/)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not guess the private card ID after a late first-send receipt and revocation', async () => {
    const f = fixture()
    const ack = Promise.withResolvers<{ messageId: string }>()
    f.send.mockReturnValue(ack.promise)
    const command = f.run({ chatType: 'group', messageId: 'om_incoming' })
    await vi.advanceTimersByTimeAsync(20)
    f.getBot.mockReturnValue({ ...f.bot, adminUsers: [] })
    await vi.advanceTimersByTimeAsync(15_000)
    await command
    ack.resolve({ messageId: 'om_late' })
    await vi.advanceTimersByTimeAsync(1)
    expect(f.notices()).toContain('未收到')
    expect(f.send).toHaveBeenCalledOnce()
    expect(f.patch).not.toHaveBeenCalled()
    expect(f.query).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['missing', 'rejected', 'patch', 'timeout'])('never falls back to the group on %s', async mode => {
    const f = fixture()
    f.query.mockResolvedValueOnce(snapshot(21, 'a'))
    if (mode === 'missing') f.send.mockResolvedValue({})
    if (mode === 'rejected') f.send.mockRejectedValue(new Error(secret))
    if (mode === 'patch') {
      f.query.mockImplementationOnce(async options => {
        options?.onValidityCheck?.(() => true)
        return snapshot(73)
      })
      f.patch.mockRejectedValue(new Error(secret))
    }
    if (mode === 'timeout') f.send.mockReturnValue(new Promise(() => {}))
    const result = f.run({ chatType: 'group' })
    await vi.advanceTimersByTimeAsync(16_000)
    await result
    expect(f.notices()).toContain('重试')
    expect(f.notices()).not.toMatch(/%|private-test|CLI|已发送/)
    expect(f.send).toHaveBeenCalledOnce()
    expect(f.patch).toHaveBeenCalledTimes(mode === 'patch' ? 1 : 0)
    expect(f.query.mock.calls[0]![0]?.signal?.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['failure', 'shutdown', 'timeout'])('ends a pending continuation safely on %s', async mode => {
    const f = fixture()
    const pending = Promise.withResolvers<RuntimeSubscriptionQuotasPayload>()
    f.query.mockResolvedValueOnce(snapshot(71, 'a')).mockReturnValue(pending.promise)
    const result = f.run()
    await vi.advanceTimersByTimeAsync(40)
    if (mode === 'failure') pending.reject(new Error(secret))
    if (mode === 'shutdown') f.controller.abort(new Error(secret))
    if (mode === 'timeout') await vi.advanceTimersByTimeAsync(120_000)
    await result
    expect(f.query.mock.calls[1]![0]?.signal?.aborted).toBe(true)
    expect(f.cards()[1]).toContain(mode === 'failure' ? '无法查询' : mode === 'shutdown' ? '已取消' : '超时')
    expect(f.cards().join('')).not.toContain(secret)
    expect(f.cards()[1]).not.toMatch(/更新中|71%/)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('audits the command without its input and does not create a binding in the inbound pipeline', async () => {
    const f = fixture()
    const host = {
      ...f.host, isDisposed: () => false, connections: { isActiveTransport: () => true },
      sessions: {}, titleGuard: {},
    } as unknown as InboundPipelineHost
    const pipeline = new InboundPipeline(host)
    const sendReply = vi.fn().mockResolvedValue({ messageId: 'om_hint' })
    await pipeline.handleInbound(f.bot.id, { sendReply } as unknown as LarkBotTransport, {
      botId: f.bot.id, larkAppId: f.bot.larkAppId, messageId: 'om_usage', chatId: 'oc_dm', chatType: 'p2p',
      senderType: 'user', senderOpenId: 'ou_admin', msgType: 'text', text: '/usage ' + secret,
      rawContent: '{}', mentions: [], imageKeys: [], createTimeMs: Date.now(),
    })
    expect(f.recordEvent).toHaveBeenCalledWith(expect.objectContaining({ kind: 'command', summary: '/usage' }))
    expect(JSON.stringify([f.recordEvent.mock.calls, sendReply.mock.calls])).not.toContain(secret)
    expect(f.query).not.toHaveBeenCalled()
  })
})
