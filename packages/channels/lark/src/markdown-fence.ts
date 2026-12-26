export interface OpenFenceInfo {
  readonly fenceChar: '`' | '~'
  readonly fenceLen: number
  readonly quoteDepth: number
  readonly indentWidth: number
  readonly info: string
}

export type MarkdownSegment =
  | { readonly isCode: false; readonly text: string }
  | { readonly isCode: true; readonly text: string; readonly liftedIndent: number }

export function measureLeadingIndent(line: string): number {
  let cols = 0
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (ch === ' ') cols += 1
    else if (ch === '\t') cols += 4
    else break
  }
  return cols
}

export function stripLeadingColumns(line: string, maxCols: number): string {
  if (maxCols <= 0 || !line) return line
  let cols = 0
  let i = 0
  while (i < line.length && cols < maxCols) {
    const ch = line[i]
    if (ch === ' ') {
      cols += 1
      i += 1
    } else if (ch === '\t') {
      const nextCols = cols + 4
      if (nextCols > maxCols) {
        return ' '.repeat(nextCols - maxCols) + line.slice(i + 1)
      }
      cols = nextCols
      i += 1
    } else {
      break
    }
  }
  return line.slice(i)
}

function stripQuotePrefix(
  line: string,
  maxDepth: number,
): { readonly depth: number; readonly rest: string } {
  let depth = 0
  let cursor = 0
  while (depth < maxDepth) {
    const match = /^[ \t]*>[ \t]?/.exec(line.slice(cursor))
    if (!match) break
    depth += 1
    cursor += match[0].length
  }
  return { depth, rest: line.slice(cursor) }
}

export function matchOpeningFence(line: string): OpenFenceInfo | undefined {
  let cursor = 0
  let quoteDepth = 0
  while (true) {
    const quoteMatch = /^[ \t]*>[ \t]?/.exec(line.slice(cursor))
    if (!quoteMatch) break
    quoteDepth += 1
    cursor += quoteMatch[0].length
  }

  const fenceMatch = /^([ \t]*)(`{3,}|~{3,})(.*)$/.exec(line.slice(cursor))
  if (!fenceMatch) return undefined

  const marker = fenceMatch[2]!
  const fenceChar = marker[0] as '`' | '~'
  const rawInfo = fenceMatch[3] ?? ''
  // CommonMark: backtick fence info strings cannot contain backticks, avoiding false opens on
  // single-line inline code spans like ```` ```foo``` ````.
  if (fenceChar === '`' && rawInfo.includes('`')) return undefined

  return {
    fenceChar,
    fenceLen: marker.length,
    quoteDepth,
    indentWidth: measureLeadingIndent(fenceMatch[1] ?? ''),
    info: rawInfo.trim(),
  }
}

export function matchClosingFence(line: string, opening: OpenFenceInfo): boolean {
  const { depth, rest } = stripQuotePrefix(line, opening.quoteDepth)
  if (depth !== opening.quoteDepth) return false
  const closeMatch = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(rest)
  if (!closeMatch) return false
  const marker = closeMatch[1]!
  return marker[0] === opening.fenceChar && marker.length >= opening.fenceLen
}

function longestBacktickRun(lines: readonly string[]): number {
  let longest = 0
  const re = /`+/g
  for (const line of lines) {
    re.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = re.exec(line)) !== null) {
      if (match[0].length > longest) longest = match[0].length
    }
  }
  return longest
}

/**
 * Normalizes a fenced code block for Feishu Card 2.0 / Post Markdown:
 * - Feishu requires fenced code blocks (` ``` `) to start at column 0; indented fences inside
 *   lists or blockquotes are dropped or corrupted by Feishu's Markdown parser.
 * - Strips enclosing blockquote prefixes and shared list indentation while preserving relative
 *   code indentation and intentional indentation inside column-0 code blocks.
 * - Normalizes tilde (`~~~`) fences to backticks and auto-closes unclosed fences.
 */
function formatFencedCodeBlock(opening: OpenFenceInfo, rawBodyLines: readonly string[]): string {
  const unquoted =
    opening.quoteDepth > 0
      ? rawBodyLines.map((line) => stripQuotePrefix(line, opening.quoteDepth).rest)
      : rawBodyLines

  let stripCols = 0
  if (opening.indentWidth > 0) {
    let minBodyIndent = Infinity
    for (const line of unquoted) {
      if (line.trim().length === 0) continue
      const indent = measureLeadingIndent(line)
      if (indent < minBodyIndent) minBodyIndent = indent
    }
    if (Number.isFinite(minBodyIndent)) {
      stripCols = Math.min(opening.indentWidth, minBodyIndent)
    }
  }

  const bodyLines = unquoted.map((line) =>
    line.trim().length === 0 ? '' : stripLeadingColumns(line, stripCols),
  )

  const outFenceLen = Math.max(
    3,
    opening.fenceChar === '`' ? opening.fenceLen : 3,
    longestBacktickRun(bodyLines) + 1,
  )
  const fence = '`'.repeat(outFenceLen)
  const safeInfo = opening.info.replace(/`+/g, '').trim()
  return [`${fence}${safeInfo}`, ...bodyLines, fence].join('\n')
}

export function splitMarkdownSegments(lines: readonly string[]): MarkdownSegment[] {
  const segments: MarkdownSegment[] = []
  let textBuffer: string[] = []
  let openFence: OpenFenceInfo | null = null
  let codeBody: string[] = []

  const flushText = () => {
    if (textBuffer.length === 0) return
    segments.push({ isCode: false, text: textBuffer.join('\n') })
    textBuffer = []
  }

  const flushCode = () => {
    if (!openFence) return
    segments.push({
      isCode: true,
      text: formatFencedCodeBlock(openFence, codeBody),
      liftedIndent: openFence.quoteDepth === 0 ? openFence.indentWidth : 0,
    })
    openFence = null
    codeBody = []
  }

  for (const line of lines) {
    if (!openFence) {
      const opening = matchOpeningFence(line)
      if (opening) {
        flushText()
        openFence = opening
        codeBody = []
        continue
      }
      textBuffer.push(line)
      continue
    }

    if (
      openFence.quoteDepth > 0 &&
      stripQuotePrefix(line, openFence.quoteDepth).depth < openFence.quoteDepth
    ) {
      flushCode()
      const reopened = matchOpeningFence(line)
      if (reopened) {
        openFence = reopened
        codeBody = []
      } else {
        textBuffer.push(line)
      }
      continue
    }

    if (matchClosingFence(line, openFence)) {
      flushCode()
      continue
    }

    codeBody.push(line)
  }

  if (openFence) {
    flushCode()
  } else {
    flushText()
  }

  return segments
}
