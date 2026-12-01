import { describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => {
  const stub = () => null
  return new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (prop === '__esModule') return true
        if (prop === 'then' || typeof prop === 'symbol') return undefined
        return stub
      },
      has: (_target, prop) => typeof prop === 'string' && prop !== 'then',
      getOwnPropertyDescriptor: (_target, prop) =>
        typeof prop === 'string' && prop !== 'then'
          ? { configurable: true, enumerable: true, value: stub }
          : undefined,
    },
  )
})

import {
  formatCompactFeishuId,
  formatReminderOriginLabel,
  formatScheduleOriginHintLabel,
  formatScheduleTargetBadge,
  formatScheduleTargetChipLabel,
  resolveScheduleTargetDisplay,
  resolveScheduleTargets,
} from '../src/components/automation-target-format.js'
import { filterSchedules } from '../src/views/SchedulesView.js'
import type { GroupView, ReminderItem, ScheduleView } from '../src/types.js'

const groups = [
  {
    key: 'bot-a:oc_dev',
    botId: 'bot-a',
    botName: '研发助手',
    chatId: 'oc_dev',
    chatName: '研发协作群',
  },
  {
    key: 'bot-b:oc_ops',
    botId: 'bot-b',
    botName: '运维助手',
    chatId: 'oc_ops',
    chatName: '值班告警群',
  },
] as unknown as GroupView[]

function makeSchedule(overrides: Partial<ScheduleView>): ScheduleView {
  return {
    id: 'sch-1',
    title: '工作日打卡提醒',
    prompt: '提醒打卡',
    kind: 'weekly',
    ruleSummary: '每周一至周五 20:00',
    status: 'active',
    scheduledAt: '2026-12-01T12:00:00.000Z',
    executionActive: false,
    configured: true,
    binding: {
      scheduleId: 'sch-1',
      enabled: true,
      targets: [],
      deliveryMode: 'chat',
      notifyOn: 'non_empty',
    },
    ...overrides,
  }
}

describe('Automation notification target formatting', () => {
  it('formats explicit group, P2P, mixed, and unresolved targets without exposing raw Feishu hashes', () => {
    const groupSchedule = makeSchedule({
      binding: {
        scheduleId: 'sch-group',
        enabled: true,
        targets: [{ botId: 'bot-a', chatId: 'oc_dev' }],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
      },
    })
    expect(formatScheduleTargetBadge(groupSchedule, resolveScheduleTargets(groupSchedule, groups))).toBe(
      '通知 · 研发协作群',
    )

    const p2pNamed = makeSchedule({
      binding: {
        scheduleId: 'sch-p2p',
        enabled: true,
        targets: [{ botId: 'bot-a', chatId: 'oc_p2p_lin', chatType: 'p2p', userOpenId: 'ou_lin', userName: '林晓' }],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
      },
    })
    const p2pNamedResolved = resolveScheduleTargets(p2pNamed, groups)
    expect(p2pNamedResolved[0]?.label).toBe('私聊 · 林晓')
    expect(formatScheduleTargetBadge(p2pNamed, p2pNamedResolved)).toBe('私聊通知 · 林晓')

    const p2pAnon = makeSchedule({
      binding: {
        scheduleId: 'sch-p2p-anon',
        enabled: true,
        targets: [{ botId: 'bot-a', chatId: 'oc_p2p_anon', chatType: 'p2p' }],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
      },
    })
    expect(formatScheduleTargetBadge(p2pAnon, resolveScheduleTargets(p2pAnon, groups))).toBe('私聊通知')

    const unresolvedLongId = makeSchedule({
      binding: {
        scheduleId: 'sch-unresolved',
        enabled: true,
        targets: [{ botId: 'bot-a', chatId: 'oc_unsynced_demo_room_9876' }],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
      },
    })
    const unresolvedResolved = resolveScheduleTargets(unresolvedLongId, groups)
    expect(formatScheduleTargetBadge(unresolvedLongId, unresolvedResolved)).toBe('通知 · 未同步会话')
    expect(formatScheduleTargetChipLabel(unresolvedResolved[0]!, '研发助手', false)).toBe(
      `未同步会话（${formatCompactFeishuId('oc_unsynced_demo_room_9876')}）`,
    )
    expect(formatScheduleTargetChipLabel(unresolvedResolved[0]!, '研发助手', true)).toBe(
      `未同步会话 · 研发助手 · ${formatCompactFeishuId('oc_unsynced_demo_room_9876')}`,
    )

    const multiGroup = makeSchedule({
      binding: {
        scheduleId: 'sch-multi-group',
        enabled: true,
        targets: [
          { botId: 'bot-a', chatId: 'oc_dev' },
          { botId: 'bot-b', chatId: 'oc_ops' },
        ],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
      },
    })
    expect(formatScheduleTargetBadge(multiGroup, resolveScheduleTargets(multiGroup, groups))).toBe(
      '通知 · 2 个群',
    )

    const multiP2p = makeSchedule({
      binding: {
        scheduleId: 'sch-multi-p2p',
        enabled: true,
        targets: [
          { botId: 'bot-a', chatId: 'oc_p2p_lin', chatType: 'p2p', userName: '林晓' },
          { botId: 'bot-a', chatId: 'oc_p2p_sam', chatType: 'p2p', userName: 'Sam' },
        ],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
      },
    })
    expect(formatScheduleTargetBadge(multiP2p, resolveScheduleTargets(multiP2p, groups))).toBe(
      '私聊通知 · 2 位成员',
    )

    const mixedTargets = makeSchedule({
      binding: {
        scheduleId: 'sch-mixed',
        enabled: true,
        targets: [
          { botId: 'bot-a', chatId: 'oc_dev' },
          { botId: 'bot-a', chatId: 'oc_p2p_lin', chatType: 'p2p', userName: '林晓' },
        ],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
      },
    })
    expect(formatScheduleTargetBadge(mixedTargets, resolveScheduleTargets(mixedTargets, groups))).toBe(
      '通知 · 2 个会话',
    )
  })

  it('formats inferred origins, editor chips, and reminder origins cleanly', () => {
    const inferredP2p = makeSchedule({
      configured: false,
      inferredOrigin: {
        botId: 'bot-a',
        botName: '研发助手',
        chatType: 'p2p',
        chatId: 'oc_p2p_lin',
        chatName: '私聊 · 林晓',
        userOpenId: 'ou_lin',
        userName: '林晓',
      },
      binding: {
        scheduleId: 'sch-inferred',
        enabled: true,
        targets: [],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
      },
    })
    expect(formatScheduleTargetBadge(inferredP2p, resolveScheduleTargets(inferredP2p, groups))).toBe(
      '私聊回传 · 林晓',
    )
    expect(formatScheduleOriginHintLabel(inferredP2p.inferredOrigin!, groups)).toBe('私聊 · 林晓')

    const chipDisplay = resolveScheduleTargetDisplay(
      { botId: 'bot-a', chatId: 'oc_p2p_lin', chatType: 'p2p', userName: '林晓' },
      groups,
    )
    expect(formatScheduleTargetChipLabel(chipDisplay, '研发助手', false)).toBe('私聊 · 林晓')
    expect(formatScheduleTargetChipLabel(chipDisplay, '研发助手', true)).toBe('私聊 · 林晓（研发助手）')

    const p2pReminderNamed: ReminderItem['origin'] = {
      botId: 'bot-a',
      larkAppId: 'cli_test_a',
      chatType: 'p2p',
      userOpenId: 'ou_lin',
      userName: '林晓',
      deliveryMode: 'p2p',
    }
    expect(formatReminderOriginLabel(p2pReminderNamed)).toBe('私聊 · 林晓')

    const p2pReminderRawId: ReminderItem['origin'] = {
      botId: 'bot-a',
      larkAppId: 'cli_test_a',
      chatType: 'p2p',
      userOpenId: 'ou_demo_user_fallback',
      deliveryMode: 'p2p',
    }
    expect(formatReminderOriginLabel(p2pReminderRawId)).toBe('飞书私聊')

    const groupThreadReminder: ReminderItem['origin'] = {
      botId: 'bot-a',
      larkAppId: 'cli_test_a',
      chatType: 'group',
      chatId: 'oc_dev',
      chatName: '研发协作群',
      deliveryMode: 'thread',
    }
    expect(formatReminderOriginLabel(groupThreadReminder)).toBe('群话题 · 研发协作群')
  })

  it('matches P2P schedule targets by keyword (私聊, userName, and chatId) in filterSchedules', () => {
    const p2pSchedule = makeSchedule({
      id: 'sch-p2p-search',
      title: '英语打卡提醒',
      binding: {
        scheduleId: 'sch-p2p-search',
        enabled: true,
        targets: [{ botId: 'bot-a', chatId: 'oc_p2p_lin', chatType: 'p2p', userName: '林晓' }],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
      },
    })
    expect(filterSchedules([p2pSchedule], '', '林晓', groups).map((s) => s.id)).toEqual(['sch-p2p-search'])
    expect(filterSchedules([p2pSchedule], '', '私聊', groups).map((s) => s.id)).toEqual(['sch-p2p-search'])
    expect(filterSchedules([p2pSchedule], '', 'oc_p2p_lin', groups).map((s) => s.id)).toEqual(['sch-p2p-search'])
    expect(filterSchedules([p2pSchedule], '', '运维群', groups)).toEqual([])
  })
})
