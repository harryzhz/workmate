import { describe, expect, it } from 'vitest'
import {
  buildTimingFromDraft,
  createNewScheduleRuleDraft,
  diffScheduleRulePatch,
  draftFromSchedule,
  validateScheduleRuleDraft,
} from '../src/components/schedule-rule-model.js'
import type { ScheduleView } from '../src/types.js'

function makeSchedule(overrides: Partial<ScheduleView>): ScheduleView {
  return {
    id: 'sch-test',
    title: '每日巡检',
    prompt: '检查服务健康状态',
    kind: 'daily',
    ruleSummary: '每天 09:00',
    status: 'active',
    scheduledAt: '2026-12-01T01:00:00.000Z',
    executionActive: false,
    time: '09:00:00',
    timeZone: 'Asia/Shanghai',
    target: { kind: 'new', create: { cwd: '/Users/demo/project' } },
    updatedAt: '2026-11-29T10:00:00.000Z',
    configured: false,
    binding: {
      scheduleId: 'sch-test',
      enabled: false,
      targets: [],
      deliveryMode: 'chat',
      notifyOn: 'non_empty',
    },
    ...overrides,
  }
}

describe('schedule-rule-model', () => {
  it('round-trips daily, weekdays, weekly, hourly, minutely, monthly, cron, and once schedules', () => {
    const daily = draftFromSchedule(makeSchedule({ kind: 'daily', time: '08:30:00', timeZone: 'Asia/Shanghai' }))
    expect(daily.frequency).toBe('daily')
    expect(daily.time).toBe('08:30')
    expect(buildTimingFromDraft(daily)).toEqual({
      kind: 'daily',
      daily: { time: '08:30:00', time_zone: 'Asia/Shanghai' },
    })

    const weekdays = draftFromSchedule(
      makeSchedule({ kind: 'weekly', time: '09:30:00', weekdays: [1, 2, 3, 4, 5], timeZone: 'Asia/Shanghai' }),
    )
    expect(weekdays.frequency).toBe('weekdays')
    expect(buildTimingFromDraft(weekdays)).toEqual({
      kind: 'weekly',
      weekly: { time: '09:30:00', time_zone: 'Asia/Shanghai', weekdays: [1, 2, 3, 4, 5] },
    })

    const weekly = draftFromSchedule(
      makeSchedule({ kind: 'weekly', time: '10:00:00', weekdays: [1, 3, 5], timeZone: 'Asia/Shanghai' }),
    )
    expect(weekly.frequency).toBe('weekly')
    expect(weekly.weekdays).toEqual([1, 3, 5])
    expect(buildTimingFromDraft(weekly)).toEqual({
      kind: 'weekly',
      weekly: { time: '10:00:00', time_zone: 'Asia/Shanghai', weekdays: [1, 3, 5] },
    })

    const hourly = draftFromSchedule(makeSchedule({ kind: 'every', everySeconds: 7200 }))
    expect(hourly.frequency).toBe('hourly')
    expect(hourly.interval).toBe(2)
    expect(buildTimingFromDraft(hourly)).toEqual({ kind: 'every', every_seconds: 7200 })

    const minutely = draftFromSchedule(makeSchedule({ kind: 'every', everySeconds: 900 }))
    expect(minutely.frequency).toBe('minutely')
    expect(minutely.interval).toBe(15)
    expect(buildTimingFromDraft(minutely)).toEqual({ kind: 'every', every_seconds: 900 })

    const monthly = draftFromSchedule(
      makeSchedule({
        kind: 'rrule',
        rrule: 'DTSTART;TZID=Asia/Shanghai:20261215T090000\nRRULE:FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=15,-1;BYSETPOS=1',
      }),
    )
    expect(monthly.frequency).toBe('monthly')
    expect(monthly.monthDay).toBe(15)
    expect(monthly.time).toBe('09:00')
    expect(buildTimingFromDraft(monthly)).toEqual({
      kind: 'rrule',
      rrule: 'DTSTART;TZID=Asia/Shanghai:20261215T090000\nRRULE:FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=15,-1;BYSETPOS=1',
    })

    const cron = draftFromSchedule(makeSchedule({ kind: 'cron', expression: '30 9 * * 1-5', timeZone: 'Asia/Shanghai' }))
    expect(cron.frequency).toBe('custom')
    expect(cron.customRule).toBe('30 9 * * 1-5')
    expect(buildTimingFromDraft(cron)).toEqual({
      kind: 'cron',
      cron: { expression: '30 9 * * 1-5', time_zone: 'Asia/Shanghai' },
    })

    const once = draftFromSchedule(
      makeSchedule({ kind: 'at', scheduledAt: '2026-12-20T02:15:00.000Z', timeZone: 'Asia/Shanghai' }),
    )
    expect(once.frequency).toBe('once')
    expect(once.date).toBe('2026-12-20')
    expect(once.time).toBe('10:15')
    expect(buildTimingFromDraft(once)).toEqual({
      kind: 'at',
      at: { date: '2026-12-20', time: '10:15:00', time_zone: 'Asia/Shanghai' },
    })
  })

  it('produces minimal patches and never rewrites untouched timing', () => {
    const original = makeSchedule({})
    const unchanged = draftFromSchedule(original)
    expect(diffScheduleRulePatch(unchanged, original)).toBeNull()

    const titleOnly = { ...unchanged, title: '每日早间巡检' }
    expect(diffScheduleRulePatch(titleOnly, original)).toEqual({
      title: '每日早间巡检',
      expectedUpdatedAt: '2026-11-29T10:00:00.000Z',
    })

    const cwdAndMode = { ...unchanged, targetKind: 'new_once' as const, cwd: '/Users/demo/other' }
    expect(diffScheduleRulePatch(cwdAndMode, original)).toEqual({
      targetKind: 'new_once',
      cwd: '/Users/demo/other',
      expectedUpdatedAt: '2026-11-29T10:00:00.000Z',
    })
  })

  it('validates required fields and rule constraints', () => {
    const draft = createNewScheduleRuleDraft('/Users/demo/repo')
    expect(validateScheduleRuleDraft(draft)).toBe('请输入任务名称')
    expect(validateScheduleRuleDraft({ ...draft, title: '巡检' })).toBe('请输入执行指令')
    expect(validateScheduleRuleDraft({ ...draft, title: '巡检', prompt: '检查日志' })).toBeNull()
    expect(
      validateScheduleRuleDraft({ ...draft, title: '巡检', prompt: '检查日志', frequency: 'weekly', weekdays: [] }),
    ).toBe('请至少选择一个执行星期')
    expect(
      validateScheduleRuleDraft({ ...draft, title: '巡检', prompt: '检查日志', frequency: 'custom', customRule: '' }),
    ).toBe('请输入 Cron 表达式（5 段）或 RRULE 规则')
  })
})
