import { describe, expect, it } from 'vitest'
import {
  describeWorkdayReason,
  findNextWorkday,
  formatLocalDateKey,
  inspectWorkday,
  isNonWorkday,
  isWorkday,
  nextWorkday,
} from '../src/workday.js'

describe('Deterministic workday & China statutory holiday utilities', () => {
  it('classifies normal weekdays and natural weekends accurately', () => {
    const wed = inspectWorkday('2026-11-25')
    expect(wed).toMatchObject({
      date: '2026-11-25',
      weekday: 3,
      weekdayLabel: '周三',
      isWorkday: true,
      isNonWorkday: false,
      reason: 'workday',
      calendarCovered: true,
    })

    const sat = inspectWorkday('2026-11-28')
    expect(sat).toMatchObject({
      date: '2026-11-28',
      weekday: 6,
      weekdayLabel: '周六',
      isWorkday: false,
      isNonWorkday: true,
      reason: 'weekend',
      calendarCovered: true,
    })

    const sun = inspectWorkday('2026-11-29')
    expect(sun.isNonWorkday).toBe(true)
    expect(sun.weekday).toBe(7)
    expect(describeWorkdayReason(sun)).toBe('周末非工作日（周日）')
  })

  it('recognizes official China statutory holidays and weekend makeup workdays across 2025-2027', () => {
    // 2026 National Day (Thu Oct 1 .. Wed Oct 7 off; Sun Sep 20 & Sat Oct 10 makeup workdays)
    const oct1 = inspectWorkday('2026-10-01')
    expect(oct1).toMatchObject({
      isWorkday: false,
      isNonWorkday: true,
      reason: 'holiday',
      holidayName: '国庆节',
      calendarCovered: true,
    })
    expect(describeWorkdayReason(oct1)).toBe('法定节假日（国庆节）')

    const oct10Makeup = inspectWorkday('2026-10-10')
    expect(oct10Makeup).toMatchObject({
      weekday: 6,
      isWorkday: true,
      isNonWorkday: false,
      reason: 'makeup_workday',
      holidayName: '国庆节',
      calendarCovered: true,
    })
    expect(describeWorkdayReason(oct10Makeup)).toBe('调休补班工作日（国庆节）')

    // 2026 Spring Festival (Sat Feb 14 makeup workday, Feb 15..23 off, Sat Feb 28 makeup workday)
    expect(isWorkday('2026-02-14')).toBe(true)
    expect(isNonWorkday('2026-02-17')).toBe(true)
    expect(isWorkday('2026-02-24')).toBe(true)
    expect(isWorkday('2026-02-28')).toBe(true)

    // 2027 Qingming & Labor Day
    expect(inspectWorkday('2027-04-05')).toMatchObject({
      isNonWorkday: true,
      reason: 'holiday',
      holidayName: '清明节',
    })
    expect(inspectWorkday('2027-05-08')).toMatchObject({
      isWorkday: true,
      reason: 'makeup_workday',
      holidayName: '劳动节',
    })
  })

  it('advances across multi-day holiday stretches to the first true working day', () => {
    // Oct 1 2026 (Thu) through Oct 7 2026 (Wed) are all National Day holidays -> Oct 8 (Thu)
    expect(formatLocalDateKey(findNextWorkday('2026-10-01'))).toBe('2026-10-08')
    // Sep 30 2026 (Wed) -> next strictly-after workday skips entire holiday to Oct 8 (Thu)
    expect(formatLocalDateKey(nextWorkday('2026-09-30'))).toBe('2026-10-08')
    // Feb 15 2026 (Sun, Spring Festival start) -> skips 9-day break to Feb 24 (Tue)
    expect(formatLocalDateKey(findNextWorkday('2026-02-15'))).toBe('2026-02-24')
    // Friday before a makeup Saturday (2026-10-09 Fri -> next workday is 2026-10-10 Sat makeup)
    expect(formatLocalDateKey(nextWorkday('2026-10-09'))).toBe('2026-10-10')
  })

  it('supports custom holiday/makeup overrides and falls back gracefully outside embedded years', () => {
    const custom = inspectWorkday('2030-05-01', {
      holidays: { '2030-05-01': '自定义放假' },
    })
    expect(custom).toMatchObject({
      isNonWorkday: true,
      reason: 'holiday',
      holidayName: '自定义放假',
      calendarCovered: true,
    })

    const uncoveredWeekday = inspectWorkday('2032-03-03')
    expect(uncoveredWeekday.isWorkday).toBe(true)
    expect(uncoveredWeekday.calendarCovered).toBe(false)

    const uncoveredWeekend = inspectWorkday('2032-03-06')
    expect(uncoveredWeekend.isNonWorkday).toBe(true)
    expect(uncoveredWeekend.reason).toBe('weekend')
    expect(uncoveredWeekend.calendarCovered).toBe(false)
  })
})
