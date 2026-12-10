import type { ScheduleEntryLike } from '../schedule-notifier.js'

const WEEKDAY_NAMES = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日']
const RRULE_WEEKDAY_MAP: Record<string, number> = {
  MO: 1,
  TU: 2,
  WE: 3,
  TH: 4,
  FR: 5,
  SA: 6,
  SU: 7,
}

function formatClockShort(hhmmss?: string): string {
  return hhmmss ? hhmmss.slice(0, 5) : ''
}

function formatRRuleSummary(rrule?: string): string {
  if (!rrule) return '自定义日历规则'
  const startMatch = /^DTSTART(?:;TZID=([^:]+))?:(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?/m.exec(
    rrule,
  )
  const rruleLine = rrule
    .split(/\r?\n/)
    .find((line) => line.startsWith('RRULE:'))
    ?.slice('RRULE:'.length)
  if (!rruleLine) return '自定义日历规则'
  const fields = new Map<string, string>()
  for (const part of rruleLine.split(';')) {
    const idx = part.indexOf('=')
    if (idx > 0) fields.set(part.slice(0, idx).toUpperCase(), part.slice(idx + 1))
  }
  const freq = fields.get('FREQ')?.toUpperCase()
  const interval = Math.max(1, Number.parseInt(fields.get('INTERVAL') ?? '1', 10) || 1)
  const count = fields.get('COUNT')
  if (count === '1') return '单次定时'
  const hour = (fields.get('BYHOUR') ?? startMatch?.[5] ?? '00').padStart(2, '0')
  const minute = (fields.get('BYMINUTE') ?? startMatch?.[6] ?? '00').padStart(2, '0')
  const clock = `${hour}:${minute}`
  switch (freq) {
    case 'MINUTELY':
      return interval === 1 ? '每分钟' : `每 ${interval} 分钟`
    case 'HOURLY':
      return interval === 1 ? '每小时' : `每 ${interval} 小时`
    case 'DAILY':
      return interval === 1 ? `每天 ${clock}` : `每 ${interval} 天 ${clock}`
    case 'WEEKLY': {
      const wd = (fields.get('BYDAY') ?? '')
        .split(',')
        .map((code) => RRULE_WEEKDAY_MAP[code.trim().toUpperCase()])
        .filter((n): n is number => typeof n === 'number')
        .sort((a, b) => a - b)
      if (interval === 1 && wd.length === 5 && wd[0] === 1 && wd[4] === 5) {
        return `每周一至周五 ${clock}`
      }
      const prefix = interval === 1 ? '每' : `每 ${interval} 周`
      const days = wd.length > 0 ? wd.map((d) => WEEKDAY_NAMES[d] ?? String(d)).join('、') : ''
      return days ? `${prefix}${days} ${clock}` : `${prefix}周 ${clock}`
    }
    case 'MONTHLY': {
      const rawDay = fields.get('BYMONTHDAY')?.split(',')[0]
      const day = Number.parseInt(rawDay ?? startMatch?.[4] ?? '1', 10) || 1
      const prefix = interval === 1 ? '每月' : `每 ${interval} 月`
      return `${prefix} ${day} 日 ${clock}`
    }
    default:
      return '自定义日历规则'
  }
}

export function formatScheduleRuleSummary(entry: ScheduleEntryLike): string {
  switch (entry.kind) {
    case 'daily':
      return `每天 ${formatClockShort(entry.time)}`
    case 'weekly': {
      const wd = entry.weekdays ?? []
      if (wd.length === 5 && wd[0] === 1 && wd[4] === 5) {
        return `每周一至周五 ${formatClockShort(entry.time)}`
      }
      const days = wd.map((d) => WEEKDAY_NAMES[d] ?? String(d)).join('、')
      return `每${days} ${formatClockShort(entry.time)}`
    }
    case 'every': {
      const sec = entry.everySeconds ?? 0
      if (sec % 3600 === 0 && sec >= 3600) return `每 ${sec / 3600} 小时`
      if (sec % 60 === 0 && sec >= 60) return `每 ${sec / 60} 分钟`
      return `每 ${sec} 秒`
    }
    case 'cron':
      return `Cron ${entry.expression ?? ''}`.trim()
    case 'rrule':
      return formatRRuleSummary(entry.rrule)
    case 'after':
    case 'at':
      return '单次定时'
    default:
      return entry.kind
  }
}

export function extractScheduleIdsFromFraming(text: string): string[] {
  if (!text || text.startsWith('[SCHEDULE CHANGE]')) return []
  const ids: string[] = []
  const singleMatch = /schedule_id_json:\s*("(?:\\.|[^"\\])*")/.exec(text)
  if (singleMatch?.[1]) {
    try {
      const parsed = JSON.parse(singleMatch[1])
      if (typeof parsed === 'string' && parsed) ids.push(parsed)
    } catch {
      // Ignore malformed id.
    }
  }
  const batchMatch = /reminders_json:\s*(\[[\s\S]*\])\s*$/.exec(text)
  if (batchMatch?.[1]) {
    try {
      const arr = JSON.parse(batchMatch[1]) as Array<{ schedule_id?: unknown }>
      if (Array.isArray(arr)) {
        for (const item of arr) {
          if (
            typeof item?.schedule_id === 'string' &&
            item.schedule_id &&
            !ids.includes(item.schedule_id)
          ) {
            ids.push(item.schedule_id)
          }
        }
      }
    } catch {
      // Ignore malformed batch payload.
    }
  }
  return ids
}

export function extractSchedulePromptTextsFromFraming(text: string): string[] {
  if (!text || text.startsWith('[SCHEDULE CHANGE]')) return []
  const prompts: string[] = []
  const singleMatch = /reminder_prompt_json:\s*("(?:\\.|[^"\\])*")/.exec(text)
  if (singleMatch?.[1]) {
    try {
      const parsed = JSON.parse(singleMatch[1])
      if (typeof parsed === 'string' && parsed.trim()) prompts.push(parsed.trim())
    } catch {
      // Ignore malformed prompt.
    }
  }
  const batchMatch = /reminders_json:\s*(\[[\s\S]*\])\s*$/.exec(text)
  if (batchMatch?.[1]) {
    try {
      const arr = JSON.parse(batchMatch[1]) as Array<{ reminder_prompt?: unknown }>
      if (Array.isArray(arr)) {
        for (const item of arr) {
          if (typeof item?.reminder_prompt === 'string' && item.reminder_prompt.trim()) {
            prompts.push(item.reminder_prompt.trim())
          }
        }
      }
    } catch {
      // Ignore malformed batch payload.
    }
  }
  return prompts
}

export function setBoundedMapEntry<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxEntries: number,
): void {
  if (map.has(key)) {
    map.delete(key)
  }
  map.set(key, value)
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}
