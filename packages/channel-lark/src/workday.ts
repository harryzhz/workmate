/**
 * Deterministic China statutory holiday & workday calendar utilities.
 *
 * All non-workday / workday judgments in `@workmate/channel-lark`, `@workmate/workbench`, and
 * the `workmate workday` CLI MUST go through this module instead of relying
 * on LLM guesswork.
 *
 * Official State Council holiday schedules embedded for 2025, 2026, and 2027:
 * - 2025: State Council Notice (2024-11, content_6986383)
 * - 2026: State Council Notice (2025-11, content_7047091)
 * - 2027: State Council Notice (2026-11, content_7085102)
 *
 * Dates outside embedded years gracefully fall back to natural Mon–Fri workdays
 * and Sat–Sun weekends while reporting `calendarCovered: false`, and callers
 * may pass custom `holidays` / `makeupWorkdays` overrides when needed.
 */

export type WorkdayReason = 'workday' | 'weekend' | 'holiday' | 'makeup_workday'

export interface WorkdayCalendarOptions {
  /** Additional statutory off-days (`YYYY-MM-DD` -> holiday name). */
  readonly holidays?: Readonly<Record<string, string>>
  /** Additional makeup workdays on weekends (`YYYY-MM-DD` -> holiday name). */
  readonly makeupWorkdays?: Readonly<Record<string, string>>
  /** Set `true` to ignore China statutory holidays/makeup days and use pure Sat/Sun weekends. */
  readonly weekendsOnly?: boolean
}

export interface WorkdayInfo {
  /** Local date key `YYYY-MM-DD`. */
  readonly date: string
  /** ISO-style weekday number (`1` = Monday .. `7` = Sunday). */
  readonly weekday: number
  /** Chinese weekday label (`周一` .. `周日`). */
  readonly weekdayLabel: string
  /** Whether the date is a working day (Mon–Fri excluding statutory holidays, plus makeup workdays). */
  readonly isWorkday: boolean
  /** Convenience inverse of `isWorkday`. */
  readonly isNonWorkday: boolean
  /** Deterministic classification reason. */
  readonly reason: WorkdayReason
  /** Statutory holiday name when `reason` is `'holiday'` or `'makeup_workday'`. */
  readonly holidayName?: string
  /** Whether the year is covered by embedded official CN statutory holiday tables. */
  readonly calendarCovered: boolean
}

export const EMBEDDED_CN_CALENDAR_YEARS: readonly number[] = [2025, 2026, 2027]

const EMBEDDED_YEAR_SET = new Set<number>(EMBEDDED_CN_CALENDAR_YEARS)

const WEEKDAY_LABELS = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日'] as const

/** Statutory off-days (`YYYY-MM-DD` -> holiday name). */
export const CN_STATUTORY_HOLIDAYS: Readonly<Record<string, string>> = Object.freeze({
  // 2025
  '2025-01-01': '元旦',
  '2025-01-28': '春节',
  '2025-01-29': '春节',
  '2025-01-30': '春节',
  '2025-01-31': '春节',
  '2025-02-01': '春节',
  '2025-02-02': '春节',
  '2025-02-03': '春节',
  '2025-02-04': '春节',
  '2025-04-04': '清明节',
  '2025-04-05': '清明节',
  '2025-04-06': '清明节',
  '2025-05-01': '劳动节',
  '2025-05-02': '劳动节',
  '2025-05-03': '劳动节',
  '2025-05-04': '劳动节',
  '2025-05-05': '劳动节',
  '2025-05-31': '端午节',
  '2025-06-01': '端午节',
  '2025-06-02': '端午节',
  '2025-10-01': '国庆节、中秋节',
  '2025-10-02': '国庆节、中秋节',
  '2025-10-03': '国庆节、中秋节',
  '2025-10-04': '国庆节、中秋节',
  '2025-10-05': '国庆节、中秋节',
  '2025-10-06': '国庆节、中秋节',
  '2025-10-07': '国庆节、中秋节',
  '2025-10-08': '国庆节、中秋节',

  // 2026
  '2026-01-01': '元旦',
  '2026-01-02': '元旦',
  '2026-01-03': '元旦',
  '2026-02-15': '春节',
  '2026-02-16': '春节',
  '2026-02-17': '春节',
  '2026-02-18': '春节',
  '2026-02-19': '春节',
  '2026-02-20': '春节',
  '2026-02-21': '春节',
  '2026-02-22': '春节',
  '2026-02-23': '春节',
  '2026-04-04': '清明节',
  '2026-04-05': '清明节',
  '2026-04-06': '清明节',
  '2026-05-01': '劳动节',
  '2026-05-02': '劳动节',
  '2026-05-03': '劳动节',
  '2026-05-04': '劳动节',
  '2026-05-05': '劳动节',
  '2026-06-19': '端午节',
  '2026-06-20': '端午节',
  '2026-06-21': '端午节',
  '2026-09-25': '中秋节',
  '2026-09-26': '中秋节',
  '2026-09-27': '中秋节',
  '2026-10-01': '国庆节',
  '2026-10-02': '国庆节',
  '2026-10-03': '国庆节',
  '2026-10-04': '国庆节',
  '2026-10-05': '国庆节',
  '2026-10-06': '国庆节',
  '2026-10-07': '国庆节',

  // 2027
  '2027-01-01': '元旦',
  '2027-01-02': '元旦',
  '2027-01-03': '元旦',
  '2027-02-05': '春节',
  '2027-02-06': '春节',
  '2027-02-07': '春节',
  '2027-02-08': '春节',
  '2027-02-09': '春节',
  '2027-02-10': '春节',
  '2027-02-11': '春节',
  '2027-02-12': '春节',
  '2027-02-13': '春节',
  '2027-04-03': '清明节',
  '2027-04-04': '清明节',
  '2027-04-05': '清明节',
  '2027-05-01': '劳动节',
  '2027-05-02': '劳动节',
  '2027-05-03': '劳动节',
  '2027-05-04': '劳动节',
  '2027-05-05': '劳动节',
  '2027-06-09': '端午节',
  '2027-09-15': '中秋节',
  '2027-10-01': '国庆节',
  '2027-10-02': '国庆节',
  '2027-10-03': '国庆节',
  '2027-10-04': '国庆节',
  '2027-10-05': '国庆节',
  '2027-10-06': '国庆节',
  '2027-10-07': '国庆节',
})

/** Official weekend makeup workdays (`YYYY-MM-DD` -> holiday name). */
export const CN_MAKEUP_WORKDAYS: Readonly<Record<string, string>> = Object.freeze({
  // 2025
  '2025-01-26': '春节',
  '2025-02-08': '春节',
  '2025-04-27': '劳动节',
  '2025-09-28': '国庆节、中秋节',
  '2025-10-11': '国庆节、中秋节',

  // 2026
  '2026-01-04': '元旦',
  '2026-02-14': '春节',
  '2026-02-28': '春节',
  '2026-05-09': '劳动节',
  '2026-09-20': '国庆节',
  '2026-10-10': '国庆节',

  // 2027
  '2027-01-31': '春节',
  '2027-02-14': '春节',
  '2027-05-08': '劳动节',
  '2027-09-26': '国庆节',
  '2027-10-09': '国庆节',
})

const MAX_WORKDAY_SEARCH_DAYS = 30

export function formatLocalDateKey(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/**
 * Parses a `Date`, local `YYYY-MM-DD`, local `YYYY-MM-DD HH:mm`, or ISO datetime
 * string into a valid local `Date`. Throws on invalid date input.
 */
export function parseWorkdayDateInput(input?: Date | string): Date {
  if (input === undefined) return new Date()
  if (input instanceof Date) {
    if (!Number.isFinite(input.getTime())) {
      throw new Error('无效的日期对象')
    }
    return new Date(input.getTime())
  }
  const raw = input.trim()
  if (!raw) return new Date()

  const dateOnlyMatch = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(raw)
  if (dateOnlyMatch) {
    const year = Number(dateOnlyMatch[1])
    const month = Number(dateOnlyMatch[2])
    const day = Number(dateOnlyMatch[3])
    const parsed = new Date(year, month - 1, day, 12, 0, 0, 0)
    if (
      parsed.getFullYear() !== year ||
      parsed.getMonth() !== month - 1 ||
      parsed.getDate() !== day
    ) {
      throw new Error(`无效日期 "${raw}"`)
    }
    return parsed
  }

  const normalized = /^\d{4}-\d{2}-\d{2}\s+\d{1,2}:\d{2}(:\d{2})?$/.test(raw)
    ? raw.replace(/\s+/, 'T')
    : raw
  const parsed = new Date(normalized)
  if (!Number.isFinite(parsed.getTime())) {
    throw new Error(`无法解析日期 "${raw}"，请使用 YYYY-MM-DD 或 ISO 格式`)
  }
  return parsed
}

/**
 * Deterministically inspects whether a local date is a workday or non-workday
 * (covering natural weekends, China statutory holidays, and weekend makeup workdays).
 */
export function inspectWorkday(
  input?: Date | string,
  options: WorkdayCalendarOptions = {},
): WorkdayInfo {
  const date = parseWorkdayDateInput(input)
  const dateKey = formatLocalDateKey(date)
  const jsDay = date.getDay()
  const weekday = jsDay === 0 ? 7 : jsDay
  const weekdayLabel = WEEKDAY_LABELS[weekday] ?? ''
  const isNaturalWeekend = jsDay === 0 || jsDay === 6
  const calendarCovered = !options.weekendsOnly && EMBEDDED_YEAR_SET.has(date.getFullYear())

  if (!options.weekendsOnly) {
    const customMakeup = options.makeupWorkdays?.[dateKey]
    if (customMakeup !== undefined) {
      return {
        date: dateKey,
        weekday,
        weekdayLabel,
        isWorkday: true,
        isNonWorkday: false,
        reason: 'makeup_workday',
        ...(customMakeup ? { holidayName: customMakeup } : {}),
        calendarCovered: true,
      }
    }
    const customHoliday = options.holidays?.[dateKey]
    if (customHoliday !== undefined) {
      return {
        date: dateKey,
        weekday,
        weekdayLabel,
        isWorkday: false,
        isNonWorkday: true,
        reason: 'holiday',
        ...(customHoliday ? { holidayName: customHoliday } : {}),
        calendarCovered: true,
      }
    }
    const embeddedMakeup = CN_MAKEUP_WORKDAYS[dateKey]
    if (embeddedMakeup !== undefined) {
      return {
        date: dateKey,
        weekday,
        weekdayLabel,
        isWorkday: true,
        isNonWorkday: false,
        reason: 'makeup_workday',
        holidayName: embeddedMakeup,
        calendarCovered,
      }
    }
    const embeddedHoliday = CN_STATUTORY_HOLIDAYS[dateKey]
    if (embeddedHoliday !== undefined) {
      return {
        date: dateKey,
        weekday,
        weekdayLabel,
        isWorkday: false,
        isNonWorkday: true,
        reason: 'holiday',
        holidayName: embeddedHoliday,
        calendarCovered,
      }
    }
  }

  if (isNaturalWeekend) {
    return {
      date: dateKey,
      weekday,
      weekdayLabel,
      isWorkday: false,
      isNonWorkday: true,
      reason: 'weekend',
      calendarCovered,
    }
  }

  return {
    date: dateKey,
    weekday,
    weekdayLabel,
    isWorkday: true,
    isNonWorkday: false,
    reason: 'workday',
    calendarCovered,
  }
}

export function isWorkday(input?: Date | string, options?: WorkdayCalendarOptions): boolean {
  return inspectWorkday(input, options).isWorkday
}

export function isNonWorkday(input?: Date | string, options?: WorkdayCalendarOptions): boolean {
  return inspectWorkday(input, options).isNonWorkday
}

/**
 * Returns `date` itself if it is already a workday, otherwise advances day by day
 * until the next working day (preserving time-of-day unless caller overrides it).
 */
export function findNextWorkday(
  input?: Date | string,
  options?: WorkdayCalendarOptions,
): Date {
  const cursor = parseWorkdayDateInput(input)
  for (let i = 0; i < MAX_WORKDAY_SEARCH_DAYS; i += 1) {
    if (isWorkday(cursor, options)) return cursor
    cursor.setDate(cursor.getDate() + 1)
  }
  return cursor
}

/**
 * Returns the next strictly-after workday (starting from `input + 1 day`).
 */
export function nextWorkday(
  input?: Date | string,
  options?: WorkdayCalendarOptions,
): Date {
  const cursor = parseWorkdayDateInput(input)
  cursor.setDate(cursor.getDate() + 1)
  return findNextWorkday(cursor, options)
}

/**
 * Formats a concise human-readable Chinese description for a `WorkdayInfo` record.
 */
export function describeWorkdayReason(info: WorkdayInfo): string {
  switch (info.reason) {
    case 'holiday':
      return info.holidayName ? `法定节假日（${info.holidayName}）` : '法定节假日'
    case 'makeup_workday':
      return info.holidayName ? `调休补班工作日（${info.holidayName}）` : '调休补班工作日'
    case 'weekend':
      return `周末非工作日（${info.weekdayLabel}）`
    default:
      return `工作日（${info.weekdayLabel}）`
  }
}
