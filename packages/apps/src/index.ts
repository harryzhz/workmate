export * from './program.js'
export { escapeXmlAttr, unescapeXmlAttr } from './xml-attr.js'
export { appsRequest, appsBrief } from './intent.js'

// Redact historic private blocks. They are never decoded or exposed as executable data.
const legacyBase = 'workmate-live'
export const RESERVED_FENCES: readonly string[] = [legacyBase, 'workmate-history', 'workmate-live-jsx', 'workmate-page', 'workmate-apps']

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
    if (RESERVED_FENCES.includes(name) && separators.has(pos - 1) && !(name === legacyBase && raw[pos] === '-')) break
  }
  const partial = !inferred && pos === raw.length && partialName(name)
  return { name: RESERVED_FENCES.includes(name) || partial ? name : undefined, size, end: pos, inferred }
}

// Track enclosing Markdown fences too. A literal example inside a longer code fence is ordinary text.
function splitAnswer(raw: string, breaks?: ReadonlySet<number>, legacy?: ReadonlySet<number>) {
  let outer: { char: string; size: number; reserved: boolean; start: number; inferred: boolean } | undefined
  let keepFrom = 0
  const visible: string[] = []
  let hidden = false
  let checkedUntil = 0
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
    const mayContinue = !RESERVED_FENCES.includes(token) || (token === legacyBase && raw[end + 1] === '-')
    const scan = breaks && offset >= checkedUntil && (repeated || (mayContinue && breaks.has(end)))
      ? splitOpener(raw, repeated ? offset : offset + line.indexOf(marker), breaks, legacy, repeated) : undefined
    // Skip repeated lookahead over a run of one-character marker blocks.
    if (scan) checkedUntil = scan.end
    const split = scan?.name ? scan : undefined
    if (outer) {
      if (offset < outer.start) continue
      if (split || (marker.length >= 3 && RESERVED_FENCES.includes(token))) {
        // Ambiguous nesting has no safe closing boundary. Hide the remaining source.
        break
      }
      if (!closes) continue
      keepFrom = end
      outer = undefined
      continue
    }
    if (!split && marker.length < 3) continue
    const partial = end === raw.length && !RESERVED_FENCES.includes(token) &&
      partialName(token) && rest.trim().toLowerCase() === token
    const reserved = !!split || partial || RESERVED_FENCES.includes(token)
    outer = { char: (repeated || marker)[0]!, size: split?.size ?? marker.length, reserved,
      start: split?.end ?? end, inferred: split?.inferred ?? false }
    if (!reserved) continue
    visible.push(raw.slice(keepFrom, offset))
    keepFrom = raw.length // A truncated private block must never spill into a fallback post.
    hidden = true
  }
  visible.push(raw.slice(keepFrom))
  return { hidden, text: visible.join('') }
}

const indentedExample = /^(?: {4}| {0,3}\t)[ \t]*(?:`{3,}|~{3,})[ \t]*workmate-(?:live|history|page|apps)\b/im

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
  texts: string[]; appsDetected?: boolean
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
  // Do not let downstream per-block trimming promote an indented example.
  return {
    texts: visible !== joined || indentedExample.test(joined) ? [visible] : texts,
    appsDetected: answer.hidden,
  }
}

export function projectReplyBlocks(texts: string[]) {
  return projectBlocks(texts)
}

export function publicReplyBlocks(texts: string[], options?: ReplyBlockOptions): string[] {
  return projectBlocks(texts, options).texts
}

function publicText(raw: string, answer: ReturnType<typeof splitAnswer>) {
  return answer.hidden ? trimReplyEdges(answer.text) || '未收到完整回答。' : raw
}

export function publicReply(raw: string): string {
  return /[`~]/.test(raw) ? publicText(raw, splitAnswer(raw)) : raw
}
