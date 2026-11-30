import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { InboundLarkMessage, LarkBotTransport } from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LarkBridgeManager } from '../src/bridge-manager.js'
import {
  shouldAuditIgnoredDecision,
  shouldRecordIgnoredGroupContext,
} from '../src/inbound/ignore-policy.js'
import { apply, isHostCliHelpOrVersionInvocation } from '../src/index.js'
import { LarkBridgeStore } from '../src/store.js'

const tempDirs: string[] = []

function makeTempDir(prefix = 'wm-guard-policy-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('Host CLI --help/--version startup guard', () => {
  it('detects help and version flags before -- terminator without false positives', () => {
    expect(isHostCliHelpOrVersionInvocation(['node', 'bin.js', '--profile', 'web', '--help'])).toBe(true)
    expect(isHostCliHelpOrVersionInvocation(['node', 'bin.js', 'web', '-h'])).toBe(true)
    expect(isHostCliHelpOrVersionInvocation(['node', 'bin.js', '--version'])).toBe(true)
    expect(isHostCliHelpOrVersionInvocation(['node', 'bin.js', '-V'])).toBe(true)
    expect(isHostCliHelpOrVersionInvocation(['node', 'bin.js', 'web'], ['--help'])).toBe(true)
    expect(isHostCliHelpOrVersionInvocation(['node', 'bin.js', 'web'], { argv: ['-h'] })).toBe(true)

    expect(
      isHostCliHelpOrVersionInvocation([
        'node',
        'bin.js',
        '--profile',
        'web',
        '--no-open',
        '--host',
        '127.0.0.1',
        '--port',
        '3980',
      ]),
    ).toBe(false)
    expect(isHostCliHelpOrVersionInvocation(['node', 'bin.js', 'web', '--', '--help'])).toBe(false)
  })

  it('skips store creation, instance lock, and bridge startup when ctx carries --help', async () => {
    const dataDir = makeTempDir('wm-help-guard-')
    const effectSpy = vi.fn()
    const injectSpy = vi.fn()
    const ctx = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      get: (name: string) => (name === 'cmdlineArgs' ? ['--help'] : undefined),
      effect: effectSpy,
      inject: injectSpy,
    } as unknown as Context

    await apply(ctx, {
      dataDir,
      publicBaseUrl: '',
      idleSweepIntervalMs: 0,
      maxAuditEvents: 200,
      autoInstallCliAndSkill: false,
      syncGlobalCliAndSkill: false,
      maxConcurrentTurnsPerRuntime: 3,
    })

    expect(effectSpy).not.toHaveBeenCalled()
    expect(injectSpy).not.toHaveBeenCalled()
    expect(existsSync(join(dataDir, 'workmate.db'))).toBe(false)
    expect(existsSync(join(dataDir, 'bridge.lock'))).toBe(false)
  })
})

describe('Ignored message audit & noise-reduction policy', () => {
  it('suppresses unmentioned group_disabled/bot_disabled chatter while keeping explicit @mentions and other filter reasons audited', () => {
    const unmentioned = { botOpenId: 'ou_bot_self', mentions: [] }
    const mentionedOther = {
      botOpenId: 'ou_bot_self',
      mentions: [{ key: '@_user_1', openId: 'ou_other', name: 'Alex' }],
    }
    const mentionedBot = {
      botOpenId: 'ou_bot_self',
      mentions: [{ key: '@_user_1', openId: 'ou_bot_self', name: 'DemoBot' }],
    }

    expect(shouldAuditIgnoredDecision(unmentioned, 'group_disabled')).toBe(false)
    expect(shouldAuditIgnoredDecision(mentionedOther, 'group_disabled')).toBe(false)
    expect(shouldAuditIgnoredDecision(mentionedBot, 'group_disabled')).toBe(true)

    expect(shouldAuditIgnoredDecision(unmentioned, 'bot_disabled')).toBe(false)
    expect(shouldAuditIgnoredDecision(mentionedBot, 'bot_disabled')).toBe(true)

    expect(shouldAuditIgnoredDecision(unmentioned, 'no_matching_rule')).toBe(false)
    expect(shouldAuditIgnoredDecision(mentionedBot, 'self_message')).toBe(false)
    expect(shouldAuditIgnoredDecision(unmentioned, 'listener_mention_excluded')).toBe(true)
    expect(shouldAuditIgnoredDecision(unmentioned, 'p2p_not_allowed')).toBe(true)

    expect(shouldRecordIgnoredGroupContext({ chatType: 'group' }, 'group_disabled')).toBe(false)
    expect(shouldRecordIgnoredGroupContext({ chatType: 'group' }, 'no_matching_rule')).toBe(true)
    expect(shouldRecordIgnoredGroupContext({ chatType: 'p2p' }, 'p2p_not_allowed')).toBe(false)
  })

  it('InboundPipeline drops unmentioned group_disabled chatter silently but still audits direct @mentions in disabled groups', async () => {
    const dataDir = makeTempDir('wm-ignore-pipeline-')
    const store = new LarkBridgeStore(dataDir, 200)
    const bot = store.upsertBot({
      id: 'bot-quiet',
      name: 'QuietBot',
      larkAppId: 'cli_quiet_01',
      larkAppSecret: 'sec_quiet_01',
      enabled: true,
      groupAccessMode: 'configured_only',
      defaultWorkingDir: tmpdir(),
    })
    store.upsertGroup({
      botId: bot.id,
      chatId: 'oc_disabled_chat',
      chatName: 'Disabled Dev Group',
      enabled: false,
    })

    const ctx = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      get: () => undefined,
      inject: vi.fn(),
      effect: vi.fn(),
    } as unknown as Context

    const manager = new LarkBridgeManager(
      ctx,
      {
        dataDir,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 200,
        autoInstallCliAndSkill: false,
        syncGlobalCliAndSkill: false,
        enableInstanceLock: false,
      },
      store,
    )

    const fakeTransport = {
      state: { botOpenId: 'ou_bot_quiet', connected: true },
      getCachedUserName: () => 'Alex',
      getCachedUserProfile: () => ({ openId: 'ou_user_1', name: 'Alex' }),
      sendReply: vi.fn(),
      stop: vi.fn().mockResolvedValue(undefined),
    } as unknown as LarkBotTransport

    const internal = manager as unknown as {
      connections: { transports: Map<string, { config: unknown; transport: LarkBotTransport }> }
      inbound: {
        handleInbound: (botId: string, transport: LarkBotTransport, msg: InboundLarkMessage) => Promise<void>
      }
    }
    internal.connections.transports.set(bot.id, { config: bot, transport: fakeTransport })

    const recordMetricSpy = vi.spyOn(store, 'recordMetric')

    try {
      // 1. Ordinary chatter in a disabled group: no audit_events spam, no ignored metric bump.
      await internal.inbound.handleInbound(bot.id, fakeTransport, {
        botId: bot.id,
        larkAppId: bot.larkAppId,
        botOpenId: 'ou_bot_quiet',
        messageId: 'om_disabled_chatter_1',
        chatId: 'oc_disabled_chat',
        chatType: 'group',
        msgType: 'text',
        senderOpenId: 'ou_user_1',
        senderType: 'user',
        text: 'regular team message without mentioning bot',
        rawContent: '{"text":"regular team message without mentioning bot"}',
        mentions: [],
        imageKeys: [],
        createTimeMs: Date.now(),
      })

      expect(store.listEvents(20)).toHaveLength(0)
      expect(recordMetricSpy).not.toHaveBeenCalled()

      // 2. Explicit @bot mention in the disabled group: audited so operator sees why it was ignored.
      await internal.inbound.handleInbound(bot.id, fakeTransport, {
        botId: bot.id,
        larkAppId: bot.larkAppId,
        botOpenId: 'ou_bot_quiet',
        messageId: 'om_disabled_mention_1',
        chatId: 'oc_disabled_chat',
        chatType: 'group',
        msgType: 'text',
        senderOpenId: 'ou_user_1',
        senderType: 'user',
        text: '@_user_1 why are you not replying?',
        rawContent: '{"text":"@_user_1 why are you not replying?"}',
        mentions: [{ key: '@_user_1', openId: 'ou_bot_quiet', name: 'QuietBot' }],
        imageKeys: [],
        createTimeMs: Date.now(),
      })

      const events = store.listEvents(20)
      expect(events).toHaveLength(1)
      expect(events[0]?.kind).toBe('ignored')
      expect(events[0]?.summary).toBe('规则过滤（group_disabled）')
      expect(recordMetricSpy).toHaveBeenCalledTimes(1)
      expect(recordMetricSpy).toHaveBeenCalledWith(expect.objectContaining({ kind: 'ignored' }))
    } finally {
      await manager.stop()
      store.close()
    }
  })
})
