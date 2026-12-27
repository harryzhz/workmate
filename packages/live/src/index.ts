import { verifiedSamples } from './samples.js'
export * from './program.js'
export { escapeXmlAttr, unescapeXmlAttr } from './xml-attr.js'
import { PROGRAM_FENCE } from './program.js'
export const LIVE_FENCE = 'workmate-live'
export const HISTORY_FENCE = 'workmate-history'
export const LIMIT = { backlog: 1_000_000_000, rate: 10_000_000, groups: 10_000, minutes: 1440 }
export const MAX_LIVE_ANSWER = 32_768
// A program may accompany a multi-post explanation. Its own sandbox limit stays at 16 KiB.
export const MAX_PROGRAM_ANSWER = 131_072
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

const reservedNames = [PROGRAM_FENCE, LIVE_FENCE, HISTORY_FENCE]

// Only the newlines inserted between logical text blocks may split a reserved
// opener. Read across those positions for redaction, never for execution.
function splitOpener(raw: string, at: number, breaks: ReadonlySet<number>) {
  const marker = raw[at]!
  let pos = at
  let size = 0
  const advance = () => {
    pos++
    while (breaks.has(pos)) pos++
  }
  while (raw[pos] === marker) {
    size++
    advance()
    // A complete outer example may contain another fence on the next line.
    if (size >= 3 && breaks.has(pos - 1) && raw.startsWith(marker.repeat(3), pos)) break
  }
  if (size < 3) return { size, end: pos }
  while (raw[pos] === ' ' || raw[pos] === '\t') advance()
  let name = ''
  while (pos < raw.length && !/\s/.test(raw[pos]!)) {
    name += raw[pos]!.toLowerCase()
    if (!reservedNames.some(fence => fence.startsWith(name))) return { size, end: pos }
    advance()
    if (reservedNames.includes(name) && breaks.has(pos - 1) && !(name === LIVE_FENCE && raw[pos] === '-')) break
  }
  return { name: reservedNames.includes(name) ? name : undefined, size, end: pos }
}

// Track enclosing Markdown fences too. A literal example inside a longer code fence is ordinary text.
function splitAnswer(raw: string, breaks?: ReadonlySet<number>) {
  let outer: { char: string; size: number; reserved: boolean; header: string; start: number } | undefined
  let keepFrom = 0
  const visible: string[] = []
  let program = ''
  let programs = 0
  let base = ''
  let samples = ''
  let fragmented = false
  let checkedUntil = 0
  let plans = 0
  let histories = 0
  for (const match of raw.matchAll(/^ {0,3}(`+|~+)([^\r\n]*)/gm)) {
    const [line, marker = '', rest = ''] = match
    const offset = match.index!
    const end = offset + line.length
    if (outer) {
      if (offset < outer.start || marker[0] !== outer.char || marker.length < outer.size || rest.trim()) continue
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
    const token = rest.trim().split(/[ \t]/, 1)[0]!.toLowerCase()
    const mayContinue = !reservedNames.includes(token) || (token === LIVE_FENCE && raw[end + 1] === '-')
    const scan = mayContinue && offset >= checkedUntil && breaks?.has(end)
      ? splitOpener(raw, offset + line.indexOf(marker), breaks) : undefined
    // Skip repeated lookahead over a run of one-character marker blocks.
    if (scan) checkedUntil = scan.end
    const split = scan?.name ? scan : undefined
    if (!split && marker.length < 3) continue
    const name = split?.name ?? token
    const reserved = reservedNames.includes(name)
    if (split) fragmented = true
    outer = { char: marker[0]!, size: split?.size ?? marker.length, reserved,
      header: split ? '' : line.trim(), start: split?.end ?? end }
    if (!reserved) continue
    visible.push(raw.slice(keepFrom, offset))
    keepFrom = raw.length // A truncated private block must never spill into a fallback post.
    if (name === LIVE_FENCE) plans++
    else if (name === PROGRAM_FENCE) programs++
    else histories++
  }
  visible.push(raw.slice(keepFrom))
  return { program, programs, base, samples, plans, histories, fragmented, text: visible.join('') }
}

function validProgram(answer: ReturnType<typeof splitAnswer>) {
  const { program, programs, plans, histories, text, fragmented } = answer
  if (fragmented || programs !== 1 || plans || histories || !text.trim() || !program || program.length > 16384) return
  // Metadata split just after the language name is not a v1 program.
  if (!/^v\s*=/i.test(program)) return program
}

export function readProgram(raw: string): string | undefined {
  if (raw.length > MAX_PROGRAM_ANSWER || !raw.includes(PROGRAM_FENCE)) return undefined
  return validProgram(splitAnswer(raw))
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

export function projectReplyBlocks(texts: string[]): { texts: string[]; pageDetected?: boolean; program?: string } {
  if (!texts.some(text => /[`~]/.test(text))) return { texts }
  const joined = texts.join('\n')
  const breaks = new Set<number>()
  let offset = -1
  for (let i = 0; i < texts.length - 1; i++) {
    offset += texts[i]!.length + 1
    breaks.add(offset)
  }
  const answer = splitAnswer(joined, breaks)
  const visible = publicText(joined, answer)
  // Do not let downstream per-block trimming promote an indented example.
  return {
    texts: visible !== joined || indentedExample.test(joined) ? [visible] : texts,
    pageDetected: answer.programs > 0,
    program: joined.length <= MAX_PROGRAM_ANSWER ? validProgram(answer) : undefined,
  }
}

export function publicReplyBlocks(texts: string[]): string[] {
  return projectReplyBlocks(texts).texts
}

function publicText(raw: string, { plans, histories, programs, text }: ReturnType<typeof splitAnswer>) {
  if (!plans && !histories && !programs) return raw
  const summary = trimReplyEdges(text)
  if (!summary && programs) return '未收到完整回答。'
  if (!summary) return '推演数据不完整，请补充积压、流入和处理速率后重试。'
  return summary
}

export function publicReply(raw: string): string {
  return hasReservedName(raw) ? publicText(raw, splitAnswer(raw)) : raw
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
