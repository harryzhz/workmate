import type { ScheduleTimingInput, ScheduleView } from '../types.js'

export type ScheduleFrequency =
  | 'daily'
  | 'weekdays'
  | 'weekly'
  | 'monthly'
  | 'hourly'
  | 'minutely'
  | 'once'
  | 'custom'

export interface ScheduleRuleDraft {
  readonly title: string
  readonly prompt: string
  readonly frequency: ScheduleFrequency
  readonly interval: number
  readonly date: string
  readonly time: string
  readonly weekdays: readonly number[]
  readonly monthDay: number
  readonly timeZone: string
  readonly customRule: string
  readonly retainedTiming?: ScheduleTimingInput
  readonly targetKind: 'new' | 'new_once' | 'session'
  readonly sessionId: string
  readonly cwd: string
}

export const COMMON_TIME_ZONES: ReadonlyArray<{ readonly value: string; readonly label: string }> = [
  { value: 'Asia/Shanghai', label: '中国标准时间 (Asia/Shanghai)' },
  { value: 'Asia/Tokyo', label: '日本标准时间 (Asia/Tokyo)' },
  { value: 'Asia/Singapore', label: '新加坡时间 (Asia/Singapore)' },
  { value: 'UTC', label: '协调世界时 (UTC)' },
  { value: 'Europe/London', label: '伦敦 (Europe/London)' },
  { value: 'America/New_York', label: '纽约 (America/New_York)' },
  { value: 'America/Los_Angeles', label: '洛杉矶 (America/Los_Angeles)' },
]

export const WEEKDAY_OPTIONS: ReadonlyArray<{ readonly value: number; readonly short: string; readonly label: string }> = [
  { value: 1, short: '一', label: '周一' },
  { value: 2, short: '二', label: '周二' },
  { value: 3, short: '三', label: '周三' },
  { value: 4, short: '四', label: '周四' },
  { value: 5, short: '五', label: '周五' },
  { value: 6, short: '六', label: '周六' },
  { value: 7, short: '日', label: '周日' },
]

const RRULE_WEEKDAY = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'] as const

export function getLocalTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
  } catch {
    return 'Asia/Shanghai'
  }
}

function formatPartsInZone(
  atMs: number,
  timeZone: string,
): { year: string; month: string; day: string; hour: string; minute: string; second: string } {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(atMs)
    const get = (t: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === t)?.value ?? '00'
    return {
      year: get('year').padStart(4, '0'),
      month: get('month').padStart(2, '0'),
      day: get('day').padStart(2, '0'),
      hour: get('hour').padStart(2, '0'),
      minute: get('minute').padStart(2, '0'),
      second: get('second').padStart(2, '0'),
    }
  } catch {
    const d = new Date(atMs)
    return {
      year: String(d.getUTCFullYear()).padStart(4, '0'),
      month: String(d.getUTCMonth() + 1).padStart(2, '0'),
      day: String(d.getUTCDate()).padStart(2, '0'),
      hour: String(d.getUTCHours()).padStart(2, '0'),
      minute: String(d.getUTCMinutes()).padStart(2, '0'),
      second: String(d.getUTCSeconds()).padStart(2, '0'),
    }
  }
}

export function createNewScheduleRuleDraft(defaultCwd = '', nowMs = Date.now()): ScheduleRuleDraft {
  const tz = getLocalTimeZone()
  const next = formatPartsInZone(nowMs + 60 * 60_000, tz)
  const date = `${next.year}-${next.month}-${next.day}`
  const weekday = ((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7) + 1
  return {
    title: '',
    prompt: '',
    frequency: 'daily',
    interval: 1,
    date,
    time: '09:00',
    weekdays: [weekday],
    monthDay: Number(next.day) || 1,
    timeZone: tz,
    customRule: '',
    targetKind: 'new',
    sessionId: '',
    cwd: defaultCwd,
  }
}

function isMonToFri(weekdays: readonly number[]): boolean {
  return (
    weekdays.length === 5 &&
    [1, 2, 3, 4, 5].every((day) => weekdays.includes(day))
  )
}

function parseRRuleDraft(rrule: string, fallback: ScheduleRuleDraft): Partial<ScheduleRuleDraft> {
  const startMatch = /^DTSTART(?:;TZID=([^:]+))?:(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?/m.exec(rrule)
  const rruleLine = rrule
    .split(/\r?\n/)
    .find((line) => line.startsWith('RRULE:'))
    ?.slice('RRULE:'.length)
  if (!rruleLine) {
    return { frequency: 'custom', customRule: rrule }
  }
  const fields = new Map<string, string>()
  for (const seg of rruleLine.split(';')) {
    const idx = seg.indexOf('=')
    if (idx > 0) fields.set(seg.slice(0, idx).toUpperCase(), seg.slice(idx + 1))
  }
  const timeZone = startMatch?.[1] || (rrule.includes('Z\n') ? 'UTC' : fallback.timeZone)
  const date = startMatch ? `${startMatch[2]}-${startMatch[3]}-${startMatch[4]}` : fallback.date
  const hour = (fields.get('BYHOUR') ?? startMatch?.[5] ?? '09').padStart(2, '0')
  const minute = (fields.get('BYMINUTE') ?? startMatch?.[6] ?? '00').padStart(2, '0')
  const time = `${hour}:${minute}`
  const interval = Math.max(1, Number.parseInt(fields.get('INTERVAL') ?? '1', 10) || 1)
  const freq = fields.get('FREQ')?.toUpperCase()

  const unsupportedKeys = [...fields.keys()].filter(
    (k) => !['FREQ', 'INTERVAL', 'COUNT', 'BYHOUR', 'BYMINUTE', 'BYSECOND', 'BYDAY', 'BYMONTHDAY', 'BYSETPOS'].includes(k),
  )
  if (unsupportedKeys.length > 0) {
    return { frequency: 'custom', customRule: rrule, timeZone }
  }

  if (fields.get('COUNT') === '1') {
    return { frequency: 'once', date, time, timeZone, customRule: rrule }
  }
  if (fields.has('COUNT')) {
    return { frequency: 'custom', customRule: rrule, timeZone }
  }

  switch (freq) {
    case 'MINUTELY':
      return { frequency: 'minutely', interval, timeZone, customRule: rrule }
    case 'HOURLY':
      return { frequency: 'hourly', interval, timeZone, customRule: rrule }
    case 'DAILY':
      return { frequency: 'daily', interval, date, time, timeZone, customRule: rrule }
    case 'WEEKLY': {
      const byDay = (fields.get('BYDAY') ?? '')
        .split(',')
        .map((code) => RRULE_WEEKDAY.indexOf(code.trim().toUpperCase() as (typeof RRULE_WEEKDAY)[number]) + 1)
        .filter((n) => n >= 1 && n <= 7)
        .sort((a, b) => a - b)
      const weekdays = byDay.length > 0 ? byDay : fallback.weekdays
      if (interval === 1 && isMonToFri(weekdays)) {
        return { frequency: 'weekdays', interval: 1, weekdays: [1, 2, 3, 4, 5], date, time, timeZone, customRule: rrule }
      }
      return { frequency: 'weekly', interval, weekdays, date, time, timeZone, customRule: rrule }
    }
    case 'MONTHLY': {
      const rawDay = fields.get('BYMONTHDAY')?.split(',')[0]
      const monthDay = Number.parseInt(rawDay ?? startMatch?.[4] ?? '1', 10)
      if (!Number.isInteger(monthDay) || monthDay < 1 || monthDay > 31) {
        return { frequency: 'custom', customRule: rrule, timeZone }
      }
      return { frequency: 'monthly', interval, monthDay, date, time, timeZone, customRule: rrule }
    }
    default:
      return { frequency: 'custom', customRule: rrule, timeZone }
  }
}

export function draftFromSchedule(schedule: ScheduleView): ScheduleRuleDraft {
  const base = createNewScheduleRuleDraft('')
  const tz = schedule.timeZone || base.timeZone
  const scheduledMs = Date.parse(schedule.scheduledAt)
  const parts = Number.isFinite(scheduledMs) ? formatPartsInZone(scheduledMs, tz) : undefined
  const date = parts ? `${parts.year}-${parts.month}-${parts.day}` : base.date
  const fallbackTime = parts ? `${parts.hour}:${parts.minute}` : base.time

  const targetKind = schedule.target?.kind ?? 'new'
  const sessionId = schedule.target?.kind === 'session' ? schedule.target.sessionId : ''
  const cwd = schedule.target && schedule.target.kind !== 'session' ? schedule.target.create?.cwd ?? '' : ''

  const common: ScheduleRuleDraft = {
    ...base,
    title: schedule.title,
    prompt: schedule.prompt,
    date,
    time: fallbackTime,
    monthDay: parts ? Number(parts.day) || 1 : base.monthDay,
    timeZone: tz,
    targetKind,
    sessionId,
    cwd,
  }

  switch (schedule.kind) {
    case 'daily':
      return {
        ...common,
        frequency: 'daily',
        interval: 1,
        time: schedule.time ? schedule.time.slice(0, 5) : fallbackTime,
        retainedTiming: schedule.time
          ? { kind: 'daily', daily: { time: schedule.time, time_zone: tz } }
          : undefined,
      }
    case 'weekly': {
      const wd = schedule.weekdays?.length ? [...schedule.weekdays].sort((a, b) => a - b) : common.weekdays
      const time = schedule.time ? schedule.time.slice(0, 5) : fallbackTime
      const retainedTiming: ScheduleTimingInput | undefined = schedule.time
        ? { kind: 'weekly', weekly: { time: schedule.time, time_zone: tz, weekdays: [...wd] } }
        : undefined
      return {
        ...common,
        frequency: isMonToFri(wd) ? 'weekdays' : 'weekly',
        interval: 1,
        weekdays: wd,
        time,
        retainedTiming,
      }
    }
    case 'every': {
      const sec = schedule.everySeconds ?? 0
      const retainedTiming: ScheduleTimingInput | undefined =
        sec > 0 ? { kind: 'every', every_seconds: sec } : undefined
      if (sec > 0 && sec % 3600 === 0) {
        return { ...common, frequency: 'hourly', interval: sec / 3600, retainedTiming }
      }
      if (sec > 0 && sec % 60 === 0) {
        return { ...common, frequency: 'minutely', interval: sec / 60, retainedTiming }
      }
      return { ...common, frequency: 'custom', customRule: '', retainedTiming }
    }
    case 'at':
    case 'after':
      return {
        ...common,
        frequency: 'once',
        date,
        time: fallbackTime,
        retainedTiming: { kind: 'at', at: schedule.scheduledAt },
      }
    case 'cron':
      return {
        ...common,
        frequency: 'custom',
        customRule: schedule.expression ?? '',
        retainedTiming: schedule.expression
          ? { kind: 'cron', cron: { expression: schedule.expression, time_zone: tz } }
          : undefined,
      }
    case 'rrule': {
      const parsed = schedule.rrule ? parseRRuleDraft(schedule.rrule, common) : {}
      return {
        ...common,
        ...parsed,
        retainedTiming: schedule.rrule ? { kind: 'rrule', rrule: schedule.rrule } : undefined,
      }
    }
    default:
      return common
  }
}

function buildRRuleAnchor(date: string, time: string, timeZone: string, nowMs: number): string {
  const d = /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : (() => {
    const p = formatPartsInZone(nowMs, timeZone)
    return `${p.year}-${p.month}-${p.day}`
  })()
  const t = /^\d{2}:\d{2}$/.test(time) ? time : '09:00'
  return `${d.replaceAll('-', '')}T${t.replaceAll(':', '')}00`
}

export function buildTimingFromDraft(draft: ScheduleRuleDraft, nowMs = Date.now()): ScheduleTimingInput {
  const interval = Math.max(1, Math.floor(draft.interval) || 1)
  const tz = draft.timeZone.trim() || getLocalTimeZone()
  const hhmm = draft.time.trim() || '09:00'
  const hh = Number.parseInt(hhmm.slice(0, 2), 10) || 0
  const mm = Number.parseInt(hhmm.slice(3, 5), 10) || 0

  switch (draft.frequency) {
    case 'once':
      return {
        kind: 'at',
        at: {
          date: draft.date,
          time: `${hhmm}:00`,
          time_zone: tz,
        },
      }
    case 'minutely':
      return { kind: 'every', every_seconds: interval * 60 }
    case 'hourly':
      return { kind: 'every', every_seconds: interval * 3600 }
    case 'daily':
      if (interval === 1) {
        return { kind: 'daily', daily: { time: `${hhmm}:00`, time_zone: tz } }
      }
      return {
        kind: 'rrule',
        rrule: `DTSTART;TZID=${tz}:${buildRRuleAnchor(draft.date, hhmm, tz, nowMs)}\nRRULE:FREQ=DAILY;INTERVAL=${interval};BYHOUR=${hh};BYMINUTE=${mm}`,
      }
    case 'weekdays':
      return {
        kind: 'weekly',
        weekly: { time: `${hhmm}:00`, time_zone: tz, weekdays: [1, 2, 3, 4, 5] },
      }
    case 'weekly': {
      const sorted = [...new Set(draft.weekdays)].filter((d) => d >= 1 && d <= 7).sort((a, b) => a - b)
      if (interval === 1) {
        return { kind: 'weekly', weekly: { time: `${hhmm}:00`, time_zone: tz, weekdays: sorted } }
      }
      const byDay = sorted.map((d) => RRULE_WEEKDAY[d - 1]).join(',')
      return {
        kind: 'rrule',
        rrule: `DTSTART;TZID=${tz}:${buildRRuleAnchor(draft.date, hhmm, tz, nowMs)}\nRRULE:FREQ=WEEKLY;INTERVAL=${interval};BYDAY=${byDay}`,
      }
    }
    case 'monthly': {
      const day = Math.max(1, Math.min(31, Math.floor(draft.monthDay) || 1))
      return {
        kind: 'rrule',
        rrule: `DTSTART;TZID=${tz}:${buildRRuleAnchor(draft.date, hhmm, tz, nowMs)}\nRRULE:FREQ=MONTHLY;INTERVAL=${interval};BYMONTHDAY=${day},-1;BYSETPOS=1`,
      }
    }
    case 'custom': {
      const text = draft.customRule.trim()
      if (!text && draft.retainedTiming) return draft.retainedTiming
      if (text.startsWith('DTSTART')) {
        return { kind: 'rrule', rrule: text }
      }
      return { kind: 'cron', cron: { expression: text, time_zone: tz } }
    }
  }
}

export function validateScheduleRuleDraft(draft: ScheduleRuleDraft): string | null {
  const title = draft.title.trim()
  if (!title) return '请输入任务名称'
  if (title.length > 120) return '任务名称最多 120 个字符'
  if (!draft.prompt.trim()) return '请输入执行指令'

  if (draft.frequency === 'minutely' || draft.frequency === 'hourly' || draft.frequency === 'daily' || draft.frequency === 'weekly' || draft.frequency === 'monthly') {
    if (!Number.isInteger(draft.interval) || draft.interval < 1) {
      return '重复间隔必须是大于 0 的整数'
    }
  }
  if (draft.frequency === 'weekly' && draft.weekdays.length === 0) {
    return '请至少选择一个执行星期'
  }
  if (draft.frequency === 'monthly' && (!Number.isInteger(draft.monthDay) || draft.monthDay < 1 || draft.monthDay > 31)) {
    return '每月执行日期须在 1 到 31 之间'
  }
  if (draft.frequency === 'once') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(draft.date)) {
      return '请选择有效的执行日期'
    }
  }
  if (['once', 'daily', 'weekdays', 'weekly', 'monthly'].includes(draft.frequency)) {
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(draft.time)) {
      return '请选择有效的执行时间（HH:mm）'
    }
  }
  if (draft.frequency === 'custom' && !draft.customRule.trim() && !draft.retainedTiming) {
    return '请输入 Cron 表达式（5 段）或 RRULE 规则'
  }
  if (!draft.timeZone.trim()) {
    return '请选择时区'
  }
  return null
}

function timingSignature(draft: ScheduleRuleDraft): string {
  return JSON.stringify({
    frequency: draft.frequency,
    interval: draft.interval,
    date: draft.date,
    time: draft.time,
    weekdays: [...draft.weekdays].sort((a, b) => a - b),
    monthDay: draft.monthDay,
    timeZone: draft.timeZone.trim(),
    customRule: draft.customRule.trim(),
  })
}

export interface ScheduleRulePatchPayload {
  title?: string
  prompt?: string
  timing?: ScheduleTimingInput
  targetKind?: 'new' | 'new_once' | 'session'
  sessionId?: string
  cwd?: string
  expectedUpdatedAt?: string | null
}

export function diffScheduleRulePatch(
  draft: ScheduleRuleDraft,
  original: ScheduleView,
  nowMs = Date.now(),
): ScheduleRulePatchPayload | null {
  const baseline = draftFromSchedule(original)
  const patch: ScheduleRulePatchPayload = {}
  if (draft.title.trim() !== baseline.title.trim()) {
    patch.title = draft.title.trim()
  }
  if (draft.prompt.trim() !== baseline.prompt.trim()) {
    patch.prompt = draft.prompt.trim()
  }
  if (timingSignature(draft) !== timingSignature(baseline)) {
    patch.timing = buildTimingFromDraft(draft, nowMs)
  }
  const targetChanged =
    draft.targetKind !== baseline.targetKind ||
    draft.sessionId !== baseline.sessionId ||
    draft.cwd.trim() !== baseline.cwd.trim()
  if (targetChanged) {
    patch.targetKind = draft.targetKind
    if (draft.targetKind === 'session') {
      patch.sessionId = draft.sessionId
    } else {
      patch.cwd = draft.cwd.trim()
    }
  }
  if (Object.keys(patch).length === 0) return null
  if (original.updatedAt !== undefined) {
    patch.expectedUpdatedAt = original.updatedAt
  }
  return patch
}
