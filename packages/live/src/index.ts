import { verifiedSamples } from './samples.js'
export * from './program.js'
export { escapeXmlAttr, unescapeXmlAttr } from './xml-attr.js'
import { PROGRAM_FENCE } from './program.js'
export const PAGE_FENCE = 'workmate-page'
export const LIVE_FENCE = 'workmate-live'
export const HISTORY_FENCE = 'workmate-history'
export const LIMIT = { backlog: 1_000_000_000, rate: 10_000_000, groups: 10_000, minutes: 1440 }
export const MAX_LIVE_ANSWER = 32_768
export const MAX_PAGE_BYTES = 49_152
// The complete answer includes the public explanation and the fenced source.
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

export const RESERVED_FENCES: readonly string[] = [LIVE_FENCE, HISTORY_FENCE, PROGRAM_FENCE, PAGE_FENCE]

function fenceName(info: string) {
  return info.trim().split(/[ \t]/, 1)[0]!.toLowerCase()
}

function partialName(name: string) {
  return name.length > 0 && RESERVED_FENCES.some(fence => fence.startsWith(name))
}

// An incremental viewer has no future deltas to disambiguate a trailing marker.
// Keep only a bounded opener prefix and let the settled projection handle examples.
export function pendingFence(text: string) {
  for (const match of text.matchAll(/^ {0,3}(`+|~+)([^\r\n]*)/gm)) {
    const token = fenceName(match[2]!)
    if (match[1]!.length >= 3 && RESERVED_FENCES.includes(token)) return { at: match.index!, complete: true }
    if (match.index! + match[0].length === text.length && (!token || partialName(token))) {
      return { at: match.index!, complete: false }
    }
  }
}

// Only the newlines inserted between logical text blocks may split a reserved
// opener. Read across those positions for redaction, never for execution.
function splitOpener(
  raw: string, at: number, breaks: ReadonlySet<number>, legacy: ReadonlySet<number> | undefined, repeated = '',
) {
  const marker = repeated[0] ?? raw[at]!
  let pos = at
  let size = repeated.length
  let isolatedWidth = 0
  let crossedNative = false
  let separators = breaks
  const advance = () => {
    pos++
    while (separators.has(pos)) {
      if (legacy && !legacy.has(pos)) crossedNative = true
      pos++
    }
  }
  while (raw[pos] === marker) {
    // A preceding marker may still be attached to the last line of a longer field.
    if (legacy && (pos === 0 || breaks.has(pos - 1))) {
      if (legacy.has(pos + 1)) isolatedWidth = 1
      else if (raw[pos + 1] === marker && legacy.has(pos + 2)) isolatedWidth = 2
    }
    size++
    advance()
    // A complete outer example may contain another fence on the next line.
    if (size >= 3 && breaks.has(pos - 1) && raw.startsWith(marker.repeat(3), pos)) break
  }
  // Old caches collapsed repeated one- or two-character fields. Only infer a
  // missing run at an isolated field boundary followed by a full language.
  const collapsed = size < 3
  if (collapsed) {
    // Retry the next short field independently if it starts an embedded cache.
    if (!isolatedWidth || crossedNative) return { size, end: crossedNative ? at + 1 : pos }
    size = isolatedWidth === 2 ? 4 : 3
  }
  // An inferred opener must get its entire language from the same cached field.
  const inferred = collapsed || !!repeated
  if (inferred && legacy) separators = legacy
  while (raw[pos] === ' ' || raw[pos] === '\t') advance()
  let name = ''
  while (pos < raw.length && !/\s/.test(raw[pos]!)) {
    name += raw[pos]!.toLowerCase()
    if (!partialName(name)) return { size, end: pos }
    advance()
    if (RESERVED_FENCES.includes(name) && separators.has(pos - 1) && !(name === LIVE_FENCE && raw[pos] === '-')) break
  }
  const partial = !inferred && pos === raw.length && partialName(name)
  return { name: RESERVED_FENCES.includes(name) ? name : partial ? PAGE_FENCE : undefined, size, end: pos, inferred }
}

// Track enclosing Markdown fences too. A literal example inside a longer code fence is ordinary text.
function splitAnswer(raw: string, breaks?: ReadonlySet<number>, legacy?: ReadonlySet<number>) {
  let outer: { char: string; size: number; reserved: boolean; header: string; start: number; inferred: boolean } | undefined
  let keepFrom = 0
  const visible: string[] = []
  let program = ''
  let programs = 0
  let pages = 0
  let page = ''
  let pageEnd = 0
  let base = ''
  let samples = ''
  let fragmented = false
  let checkedUntil = 0
  let plans = 0
  let histories = 0
  let standaloneClose: { next: number; marker: string } | undefined
  // A cached language field can immediately follow a deduplicated close/open pair.
  const lines = legacy ? /^ {0,3}(`+|~+)?([^\r\n]*)/gm : /^ {0,3}(`+|~+)([^\r\n]*)/gm
  for (const match of raw.matchAll(lines)) {
    const [line, marker = '', rest = ''] = match
    const offset = match.index!
    const end = offset + line.length
    // An ambiguous embedded suffix ends at the next real field. A genuine
    // three-marker opener still protects its body across native fields.
    if (outer?.inferred && breaks?.has(offset - 1) && !legacy?.has(offset - 1)) {
      keepFrom = offset - 1
      outer = undefined
    }
    const repeated = !marker && standaloneClose?.next === offset ? standaloneClose.marker : ''
    if (!marker && !repeated) continue
    const closes = outer && marker[0] === outer.char && marker.length >= outer.size && !rest.trim()
    // A public example owns its closing line, never the next block's opener.
    if (outer && !outer.reserved) {
      if (!closes) continue
      if (line === marker && legacy?.has(offset - 1) && legacy.has(end)) {
        standaloneClose = { next: end + 1, marker }
      }
      outer = undefined
      continue
    }
    const token = fenceName(rest)
    const mayContinue = !RESERVED_FENCES.includes(token) || (token === LIVE_FENCE && raw[end + 1] === '-')
    const scan = breaks && offset >= checkedUntil && (repeated || (mayContinue && breaks.has(end)))
      ? splitOpener(raw, repeated ? offset : offset + line.indexOf(marker), breaks, legacy, repeated) : undefined
    // Skip repeated lookahead over a run of one-character marker blocks.
    if (scan) checkedUntil = scan.end
    const split = scan?.name ? scan : undefined
    if (outer) {
      if (offset < outer.start) continue
      if (split || (marker.length >= 3 && RESERVED_FENCES.includes(token))) {
        // Ambiguous nesting has no safe closing boundary. Hide the remaining source.
        fragmented = true
        break
      }
      if (!closes) continue
      keepFrom = end
      if (outer.header === '```' + PAGE_FENCE && marker.length === 3) {
        page = raw.slice(outer.start, offset).replace(/^(?:\r\n?|\n)|(?:\r\n?|\n)$/g, '')
        pageEnd = end
      }
      if (outer.header === '```' + PROGRAM_FENCE) program = raw.slice(outer.start, offset).trim()
      if (end - outer.start <= MAX_BLOCK) {
        if (outer.header === '```' + LIVE_FENCE) base = raw.slice(outer.start, offset)
        if (outer.header === '```' + HISTORY_FENCE) samples = raw.slice(outer.start, offset)
      }
      outer = undefined
      continue
    }
    if (!split && marker.length < 3) continue
    const partial = end === raw.length && !RESERVED_FENCES.includes(token) &&
      partialName(token) && rest.trim().toLowerCase() === token
    const name = split?.name ?? (partial ? PAGE_FENCE : token)
    const reserved = RESERVED_FENCES.includes(name)
    if (split || partial) fragmented = true
    outer = { char: (repeated || marker)[0]!, size: split?.size ?? marker.length, reserved,
      header: split ? '' : line.trim(), start: split?.end ?? end, inferred: split?.inferred ?? false }
    if (!reserved) continue
    visible.push(raw.slice(keepFrom, offset))
    keepFrom = raw.length // A truncated private block must never spill into a fallback post.
    if (name === PAGE_FENCE) pages++
    else if (name === LIVE_FENCE) plans++
    else if (name === PROGRAM_FENCE) programs++
    else histories++
  }
  visible.push(raw.slice(keepFrom))
  const pageStart = outer?.header === '```' + PAGE_FENCE ? outer.start : undefined
  return { program, programs, page, pages, pageStart, pageEnd, base, samples, plans, histories, fragmented, text: visible.join('') }
}

function fitsBytes(text: string, limit: number) {
  return text.length <= limit && new TextEncoder().encode(text).byteLength <= limit
}

function uniquePage({ pages, programs, plans, histories, text, fragmented }: ReturnType<typeof splitAnswer>) {
  return !fragmented && pages === 1 && !programs && !plans && !histories && !!text.trim()
}

// Only a single complete, final page following public prose is a proposal.
// The server separately validates this untrusted source before publication.
export type PageFormatIssue = 'oversize' | 'multiple' | 'incomplete' | 'format' | 'no-body'
function pageCandidate(raw: string, answer: ReturnType<typeof splitAnswer>): {
  program?: string; pageIssue?: PageFormatIssue
} {
  const { page, pageEnd, pages, programs, plans, histories } = answer
  if (!hasPrivateBlock(answer)) return {}
  if (!fitsBytes(raw, MAX_PROGRAM_ANSWER) || !fitsBytes(page, MAX_PAGE_BYTES)) return { pageIssue: 'oversize' }
  if (pages + programs + plans + histories > 1) return { pageIssue: 'multiple' }
  if (answer.fragmented) return { pageIssue: 'format' }
  if (answer.pageStart !== undefined) return { pageIssue: 'incomplete' }
  if (!answer.text.trim()) return { pageIssue: 'no-body' }
  if (!uniquePage(answer) || !page.trimStart().startsWith('<') || raw.slice(pageEnd).trim()) {
    return { pageIssue: 'format' }
  }
  return { program: page }
}

export function readPage(raw: string) {
  if (raw.length > MAX_PROGRAM_ANSWER || !raw.includes(PAGE_FENCE)) return undefined
  return pageCandidate(raw, splitAnswer(raw)).program
}

// A streaming reader needs to distinguish “not a page yet” from invalidation
// of an earlier page. The same top-level scanner owns both interpretations.
export function inspectPageFence(raw: string) {
  if (!fitsBytes(raw, MAX_PROGRAM_ANSWER)) return 'rejected' as const
  if (!raw.includes('```' + PAGE_FENCE)) return
  const answer = splitAnswer(raw)
  if (!answer.pages) return
  if (answer.pageStart === undefined) {
    // A literal example can contain the complete keyword before the real
    // opener has finished. Its redaction-only prefix is not a failed page.
    if (answer.fragmented && !answer.pageEnd) return
    const source = pageCandidate(raw, answer).program
    return source ? { state: 'complete' as const, source } : 'rejected' as const
  }
  if (!uniquePage(answer)) return 'rejected' as const
  // A split closing marker belongs to Markdown, not the last guest text node.
  const source = raw.slice(answer.pageStart).replace(/^(?:\r\n?|\n)/, '').replace(/(?:\r\n?|\n) {0,3}`{0,2}$/, '')
  if (!fitsBytes(source, MAX_PAGE_BYTES)) return 'rejected' as const
  if (source.trim() && !source.trimStart().startsWith('<')) return 'rejected' as const
  return { state: 'streaming' as const, source }
}

// Historical JSX is only a marker for an already-published server snapshot.
function validProgram(answer: ReturnType<typeof splitAnswer>) {
  const { program, programs, plans, histories, text, fragmented } = answer
  if (fragmented || answer.pages || programs !== 1 || plans || histories || !text.trim() || !program || program.length > 16384) return
  // Metadata split just after the language name is not a v1 program.
  if (!/^v\s*=/i.test(program)) return program
}

export function readProgram(raw: string): string | undefined {
  if (raw.length > MAX_PROGRAM_ANSWER || !raw.includes(PROGRAM_FENCE)) return undefined
  return validProgram(splitAnswer(raw))
}

const indentedExample = /^(?: {4}| {0,3}\t)[ \t]*(?:`{3,}|~{3,})[ \t]*workmate-(?:live|history|page)\b/im

// Trimming the indentation of the first visible line can promote a code example to a
// private top-level fence the next time a collected reply is normalized for delivery.
export function trimReplyEdges(raw: string, trimmed = raw.trim()): string {
  if (!trimmed || !/^(?:`{3,}|~{3,})/.test(trimmed)) return trimmed
  const first = raw.indexOf(trimmed)
  const start = Math.max(raw.lastIndexOf('\n', first - 1), raw.lastIndexOf('\r', first - 1)) + 1
  const line = raw.slice(start, first + trimmed.length)
  return indentedExample.exec(line)?.index === 0 ? line : trimmed
}

export interface ReplyBlockOptions {
  /** Only unversioned cache entries lost adjacent duplicate markers. */
  readonly deduplicatedMarkers?: boolean
  /** Indexes of separators inside a native field containing embedded cache text. */
  readonly embeddedBreaks?: ReadonlySet<number>
}

function projectBlocks(texts: string[], options?: ReplyBlockOptions): {
  texts: string[]; pageDetected?: boolean; program?: string; pageIssue?: PageFormatIssue
} {
  if (!texts.some(text => /[`~]/.test(text))) return { texts }
  const joined = texts.join('\n')
  const breaks = new Set<number>()
  const embedded = options?.embeddedBreaks && new Set<number>()
  let offset = -1
  for (let i = 0; i < texts.length - 1; i++) {
    offset += texts[i]!.length + 1
    breaks.add(offset)
    if (options?.embeddedBreaks?.has(i)) embedded?.add(offset)
  }
  const answer = splitAnswer(joined, breaks, options?.deduplicatedMarkers ? breaks : embedded)
  const visible = publicText(joined, answer)
  const { program, pageIssue } = pageCandidate(joined, answer)
  // Do not let downstream per-block trimming promote an indented example.
  return {
    texts: visible !== joined || indentedExample.test(joined) ? [visible] : texts,
    pageDetected: hasPrivateBlock(answer),
    program, pageIssue,
  }
}

export function projectReplyBlocks(texts: string[]) {
  return projectBlocks(texts)
}

export function publicReplyBlocks(texts: string[], options?: ReplyBlockOptions): string[] {
  return projectBlocks(texts, options).texts
}

function hasPrivateBlock({ pages, programs, plans, histories }: ReturnType<typeof splitAnswer>) {
  return pages + programs + plans + histories > 0
}

function publicText(raw: string, answer: ReturnType<typeof splitAnswer>) {
  if (!hasPrivateBlock(answer)) return raw
  const summary = trimReplyEdges(answer.text)
  if (!summary && (answer.pages || answer.programs)) return '未收到完整回答。'
  if (!summary) return '推演数据不完整，请补充积压、流入和处理速率后重试。'
  return summary
}

export function publicReply(raw: string): string {
  return /[`~]/.test(raw) ? publicText(raw, splitAnswer(raw)) : raw
}

export function readLiveAnswer(raw: string, question = ''): LiveAnswer | undefined {
  if (raw.length > MAX_LIVE_ANSWER || !raw.includes(LIVE_FENCE)) return undefined
  const { base, samples, plans, histories, text, programs, pages, fragmented } = splitAnswer(raw)
  if (fragmented || programs || pages || plans !== 1 || !text.trim()) return undefined
  const plan = decode(base)
  if (!validPlan(plan)) return undefined
  const points = histories === 1 ? decode(samples) : undefined
  return { plan, history: validHistory(points, plan) ? verifiedSamples(points, question, plan.at) : [] }
}
