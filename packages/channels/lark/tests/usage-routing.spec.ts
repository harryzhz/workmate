import { describe, expect, it } from 'vitest'
import {
  LarkBotConfigSchema, LarkGroupConfigSchema, buildGroupKey, decideLarkRouting,
  isUsageCommandMessage, parseSlashCommand, type InboundLarkMessage,
} from '../src/index.js'
import { normalizeReceiveEvent } from '../src/lark-transport-events.js'

function createMessage(partial: Partial<InboundLarkMessage>): InboundLarkMessage {
  return {
    botId: 'demo', larkAppId: 'cli_dsh_app', botOpenId: 'ou_bot', messageId: 'om_in',
    chatId: 'oc_team_dev', chatType: 'group', msgType: 'text', senderType: 'user',
    senderOpenId: 'ou_admin', text: '/usage', rawContent: '{}', mentions: [],
    imageKeys: [], createTimeMs: Date.now(), ...partial,
  }
}

describe('subscription quota commands', () => {
  const bot = LarkBotConfigSchema.parse({
    id: 'demo', name: 'Demo', larkAppId: 'cli_dsh_app', larkAppSecret: 'sec_demo',
    defaultWorkingDir: '~', groupAccessMode: 'all_joined',
    substituteMode: { enabled: true, targets: [{ openId: 'ou_owner', name: 'Owner' }] },
    allowedUsers: ['ou_member'], adminUsers: ['ou_admin'],
    mentionTriggerMode: 'mention_and_active_thread',
  })
  const p2p = createMessage({ chatType: 'p2p', senderOpenId: 'ou_admin', text: '/usage' })
  const mention = createMessage({
    senderOpenId: 'ou_admin', text: '@_user_1 /usage refresh',
    mentions: [{ key: '@_user_1', openId: 'ou_bot', name: 'Demo' }],
  })
  const thread = createMessage({
    senderOpenId: 'ou_admin', text: '/usage', threadId: 'omt_a', rootId: 'om_root',
  })
  const idle = { hasActiveSessionForRoute: () => false }
  const active = { hasActiveSessionForRoute: () => true, getRouteTrigger: () => 'mention' }

  it('keeps only canonical arguments on the command that reaches the audit log', () => {
    expect(parseSlashCommand('\u200b /USAGE \ufeff')).toEqual({ name: 'usage', args: '' })
    expect(parseSlashCommand('/usage\tREFRESH')).toEqual({ name: 'usage', args: 'refresh' })
    expect(parseSlashCommand('/usages')).toBeUndefined()
    expect(parseSlashCommand('请查看 /usage')).toBeUndefined()
    const decision = decideLarkRouting(bot, {
      ...mention, text: '@_user_1 /usage refresh\nprivate-input',
    }, idle)
    expect(decision).toMatchObject({ action: 'command', command: { name: 'usage', args: 'invalid' } })
    expect(JSON.stringify(decision)).not.toContain('private-input')
  })

  it('uses the existing direct, mention and participating-thread routes without lifting restrictions', () => {
    expect(decideLarkRouting(bot, p2p, idle)).toMatchObject({
      action: 'command', command: { name: 'usage', args: '' }, replyMode: 'chat',
    })
    expect(decideLarkRouting(bot, { ...p2p, senderOpenId: 'ou_stranger' }, idle))
      .toEqual({ action: 'ignore', reason: 'p2p_not_allowed' })
    expect(decideLarkRouting(bot, mention, idle)).toMatchObject({
      action: 'command', command: { name: 'usage', args: 'refresh' },
    })
    const multi = { ...active, hasOtherGroupBot: () => true }
    expect(decideLarkRouting(bot, thread, multi).action).toBe('ignore')
    expect(decideLarkRouting(bot, thread, { ...multi, getThreadParticipation: () => 'confirmed' }))
      .toMatchObject({
        action: 'command', command: { name: 'usage', args: '' }, replyMode: 'new-topic',
        routeKey: 'cli_dsh_app:oc_team_dev:om_root',
      })
    expect(decideLarkRouting({ ...bot, mentionTriggerMode: 'mention_only' }, thread, active).action)
      .toBe('ignore')
  })

  it('recognizes ignored commands for group-history filtering without matching ordinary discussion', () => {
    expect(isUsageCommandMessage(mention)).toBe(true)
    expect(isUsageCommandMessage({ ...mention, mentions: [{ key: '@_user_1', openId: 'ou_peer' }] })).toBe(true)
    expect(isUsageCommandMessage({
      ...thread, text: '<at id="ou_bot">Demo</at> /Usage extra',
    })).toBe(true)
    expect(isUsageCommandMessage({ ...thread, text: '如何使用 /usage' })).toBe(false)
    expect(isUsageCommandMessage({ ...thread, text: '/usages' })).toBe(false)
  })

  it('does not pass a private command to passive listeners, substitute targets or collaborating bots', () => {
    const groupConfig = LarkGroupConfigSchema.parse({
      key: buildGroupKey(bot.id, thread.chatId), botId: bot.id, chatId: thread.chatId, enabled: true,
      collab: { enabled: true, peers: [{ openId: 'ou_peer', name: 'Peer' }] },
      listener: { enabled: true, scope: 'all', prompt: '处理消息' },
    })
    const runtime = { ...idle, groupConfig }
    expect(decideLarkRouting(bot, createMessage({ text: '/usage' }), runtime).action).toBe('ignore')
    expect(decideLarkRouting(bot, {
      ...mention, mentions: [{ key: '@_user_1', openId: 'ou_owner' }],
    }, runtime).action).toBe('ignore')
    expect(decideLarkRouting(bot, {
      ...mention, senderType: 'bot', senderOpenId: 'ou_peer',
    }, runtime).action).toBe('ignore')
    expect(decideLarkRouting(bot, createMessage({ text: '如何使用 /usage' }), runtime).action).toBe('agent')
  })

  it('never elevates unknown sender and chat types through receive-event defaults', () => {
    const scope = { botId: bot.id, larkAppId: bot.larkAppId, botOpenId: 'ou_bot' }
    function received(sender_type?: string, chat_type?: string, open_id = 'ou_admin') {
      return normalizeReceiveEvent({
        sender: { sender_type, sender_id: { open_id } },
        message: {
          chat_type, chat_id: 'oc_source', message_id: 'om_in', message_type: 'text',
          content: JSON.stringify({ text: '@_user_1 /usage' }),
          mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' } }],
        },
      }, scope)!
    }
    const open = { ...bot, allowedUsers: [] }
    expect(decideLarkRouting(open, received('user', 'group'), idle).action).toBe('command')
    for (const msg of [
      received(undefined, 'p2p'), received('', 'p2p'), received('other', 'group'),
      received('user'), received('user', ''), received('user', 'other'),
      received('user', 'p2p', ''), received('user', 'group', '   '), received('user', 'group', ' ou_admin '),
      received('app', 'p2p'), { ...thread, localBusSynthetic: true },
    ]) {
      expect(decideLarkRouting(open, msg, active).action).toBe('ignore')
    }
  })
})
