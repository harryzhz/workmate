import { verifiedSamples } from './samples.js'
export * from './program.js'
export { escapeXmlAttr, unescapeXmlAttr } from './xml-attr.js'
import { PROGRAM_FENCE } from './program.js'
export const LIVE_FENCE = 'workmate-live'
export const HISTORY_FENCE = 'workmate-history'
export const LIMIT = { backlog: 1_000_000_000, rate: 10_000_000, groups: 10_000, minutes: 1440 }
export const MAX_LIVE_ANSWER = 32_768
const MAX_BLOCK = 8192
const MAX_POINTS = 48

export interface Assumptions {
  minutes: number
  groups: number
  inflow: number
  cap: number | null
}
export interface LivePlan extends Assumptions {
  v: 1
  scope: string
  at: string
  backlog: number
  perGroup: number
}
export interface CandidateSample {
  at: string
  backlog: number
  inflow: number
  written: number
  event?: '告警' | '降速' | '回升' | '采样'
}
export interface Sample extends CandidateSample {
  source: 'user'
}
export interface LiveAnswer {
  plan: LivePlan
  history: Sample[]
}

function record(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => keys.includes(key))
}

function validClock(at: unknown): at is string {
  return typeof at === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(at)
}

export function inRange(value: unknown, max: number, min = 0): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
}

function validPlan(p: unknown): p is LivePlan {
  return record(p, ['v', 'scope', 'at', 'backlog', 'perGroup', 'minutes', 'groups', 'inflow', 'cap']) &&
    p.v === 1 && typeof p.scope === 'string' && /^[a-f0-9]{16}$/.test(p.scope) &&
    validClock(p.at) && inRange(p.backlog, LIMIT.backlog) && inRange(p.perGroup, LIMIT.rate, 1) &&
    inRange(p.minutes, LIMIT.minutes, 1) && inRange(p.groups, LIMIT.groups, 1) &&
    inRange(p.inflow, LIMIT.rate) && (p.cap === null || inRange(p.cap, LIMIT.rate))
}

function validHistory(value: unknown, plan: LivePlan): value is CandidateSample[] {
  if (!Array.isArray(value) || value.length > MAX_POINTS) return false
  let previous = ''
  for (const p of value) {
    if (!record(p, ['at', 'backlog', 'inflow', 'written', 'event']) ||
        !validClock(p.at) || p.at <= previous || p.at > plan.at ||
        !inRange(p.backlog, LIMIT.backlog) || !inRange(p.inflow, LIMIT.rate) ||
        !inRange(p.written, LIMIT.rate) ||
        (p.at === plan.at && p.backlog !== plan.backlog) ||
        (p.event !== undefined && !['告警', '降速', '回升', '采样'].some(e => e === p.event))) return false
    previous = p.at
  }
  return true
}

function decode(code: string): unknown {
  if (!code || code.length > MAX_BLOCK) return undefined
  try {
    return JSON.parse(code)
  } catch {
    // Invalid or incomplete proposals leave the independently readable answer intact.
    return undefined
  }
}

// Track enclosing Markdown fences too. A literal example inside a longer code fence is ordinary text.
function splitAnswer(raw: string) {
  let outer: { char: string; size: number; reserved: boolean; header: string; start: number } | undefined
  let keepFrom = 0
  const visible: string[] = []
  let program = ''
  let programs = 0
  let base = ''
  let samples = ''
  let plans = 0
  let histories = 0
  for (const match of raw.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)/gm)) {
    const [line, marker = '', rest = ''] = match
    const offset = match.index!
    const end = offset + line.length
    if (outer) {
      if (marker[0] !== outer.char || marker.length < outer.size || rest.trim()) continue
      if (outer.reserved) {
        keepFrom = end
        if (outer.header === '```' + PROGRAM_FENCE) program = raw.slice(outer.start, offset).trim()
        if (end - outer.start <= MAX_BLOCK) {
          if (outer.header === '```' + LIVE_FENCE) base = raw.slice(outer.start, offset)
          if (outer.header === '```' + HISTORY_FENCE) samples = raw.slice(outer.start, offset)
        }
      }
      outer = undefined
      continue
    }
    const name = rest.trim().split(/[ \t]/, 1)[0]?.toLowerCase()
    const reserved = name === PROGRAM_FENCE || name === LIVE_FENCE || name === HISTORY_FENCE
    outer = { char: marker[0]!, size: marker.length, reserved, header: line.trim(), start: end }
    if (!reserved) continue
    visible.push(raw.slice(keepFrom, offset))
    keepFrom = raw.length // A truncated private block must never spill into a fallback post.
    if (name === LIVE_FENCE) plans++
    else if (name === PROGRAM_FENCE) programs++
    else histories++
  }
  visible.push(raw.slice(keepFrom))
  return { program, programs, base, samples, plans, histories, text: visible.join('') }
}

export function readProgram(raw: string): string | undefined {
  if (raw.length > MAX_LIVE_ANSWER || !raw.includes(PROGRAM_FENCE)) return undefined
  const { program, programs, plans, histories } = splitAnswer(raw)
  if (programs === 1 && !plans && !histories && program && program.length <= 16384) return program
  return undefined
}

const hasReservedName = (text: string) => /workmate-(?:live|history)/i.test(text)

const indentedExample = /^(?: {4}| {0,3}\t)[ \t]*(?:`{3,}|~{3,})[ \t]*workmate-(?:live|history)\b/im

// Trimming the indentation of the first visible line can promote a code example to a
// private top-level fence the next time a collected reply is normalized for delivery.
export function trimReplyEdges(raw: string, trimmed = raw.trim()): string {
  if (!trimmed || !/^(?:`{3,}|~{3,})/.test(trimmed)) return trimmed
  const first = raw.indexOf(trimmed)
  const start = Math.max(raw.lastIndexOf('\n', first - 1), raw.lastIndexOf('\r', first - 1)) + 1
  const line = raw.slice(start, first + trimmed.length)
  return indentedExample.exec(line)?.index === 0 ? line : trimmed
}

export function publicReplyBlocks(texts: string[]): string[] {
  if (texts.length === 0 || !texts.some(hasReservedName)) return texts
  const joined = texts.join('\n')
  const visible = publicReply(joined)
  // Do not let downstream per-block trimming turn an indented example into a private opener.
  if (visible !== joined || indentedExample.test(joined)) return [visible]
  return texts
}

export function publicReply(raw: string): string {
  if (!hasReservedName(raw)) return raw
  const { plans, histories, programs, text } = splitAnswer(raw)
  if (!plans && !histories && !programs) return raw
  const summary = trimReplyEdges(text)
  if (!summary && programs) return 'WorkMate Live · 交互演示'
  if (!summary) return '推演数据不完整，请补充积压、流入和处理速率后重试。'
  // Even a rejected card must fit one ordinary post, including the existing footer.
  return summary.length <= 2000 ? summary : summary.slice(0, 1999).replace(/[\uD800-\uDBFF]$/, '') + '…'
}

export function readLiveAnswer(raw: string, question = ''): LiveAnswer | undefined {
  if (raw.length > MAX_LIVE_ANSWER || !raw.includes(LIVE_FENCE)) return undefined
  const { base, samples, plans, histories, text } = splitAnswer(raw)
  if (plans !== 1 || !text.trim()) return undefined
  const plan = decode(base)
  if (!validPlan(plan)) return undefined
  const points = histories === 1 ? decode(samples) : undefined
  return { plan, history: validHistory(points, plan) ? verifiedSamples(points, question, plan.at) : [] }
}
