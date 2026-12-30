import { appsLinks, type AppsEntry } from './apps-entry.js'
import {
  measureLeadingIndent,
  splitMarkdownSegments,
  stripLeadingColumns,
} from './markdown-fence.js'
import {
  formatPostReplyFooterMarkdown,
  resolveReplyFooterParts,
  type ReplyFooterOptions,
} from './reply-footer.js'
import { trimInvisibleText } from './reply-text.js'

const LEADING_PUNCT_RE = /^[“‘「『（【《〈〔〖(\[{"']/
const TRAILING_PUNCT_RE = /[”’」』）】》〉〕〗)\]}"'。，、！？；：.,!?;:]$/
const NON_SPACE_NON_PUNCT_BEFORE_RE = /[\p{L}\p{N}]$/u
const NON_SPACE_NON_PUNCT_AFTER_RE = /^[\p{L}\p{N}]/u

export interface LarkPostPayloadOptions {
  readonly apps?: AppsEntry
  readonly title?: string
  readonly footer?: ReplyFooterOptions
}

export interface ReplyPostOptions extends ReplyFooterOptions {
  readonly apps?: AppsEntry
  readonly title?: string
  readonly markdown: string
}

const LARK_EMOJI_ZH_LABEL_TO_TYPE: Readonly<Record<string, string>> = {
  敲键盘: 'Typing',
  处理中: 'OnIt',
  稍等: 'OneSecond',
  完成: 'DONE',
  赞: 'THUMBSUP',
  敬礼: 'SALUTE',
  加油: 'MUSCLE',
  思考: 'THINKING',
  瞄: 'GLANCE',
  对勾: 'CheckMark',
  碰拳: 'FISTBUMP',
  微笑: 'SMILE',
  大笑: 'LAUGH',
  哈哈: 'LOL',
  鼓掌: 'APPLAUSE',
  拍手: 'CLAP',
  感谢: 'THANKS',
  比心: 'FINGERHEART',
  加一: 'JIAYI',
  捂脸: 'FACEPALM',
  爱心: 'HEART',
  撒花: 'PARTY',
  咖啡: 'Coffee',
  火: 'Fire',
  挥手: 'WAVE',
  玫瑰: 'ROSE',
  奋斗: 'STRIVE',
  冲: 'GoGoGo',
  机智: 'SMART',
  汗: 'SWEAT',
  害羞: 'SHY',
  抱抱: 'HUG',
  灵光一闪: 'StatusFlashOfInspiration',
}

const LARK_EMOJI_TYPE_TO_ZH_LABEL: ReadonlyMap<string, string> = new Map(
  Object.entries(LARK_EMOJI_ZH_LABEL_TO_TYPE).map(([label, type]) => [type, label]),
)

const LARK_EMOJI_DIRECT_TYPES: ReadonlySet<string> = new Set([
  ...Object.values(LARK_EMOJI_ZH_LABEL_TO_TYPE),
  'Get',
  'OK',
  'LGTM',
])

const LARK_EMOJI_TOKEN_RE = /\[([^\[\]\n]+)\](?!\()/g
const PLAIN_TEXT_MARKDOWN_SYNTAX_RE =
  /(?:```|~~~|`|!\[|\]\(|^\s*#{1,6}\s|^\s*>\s|^\s*(?:[-*+]|\d+\.)\s|\*\*|__|~~|<at\b|<link\b|<font\b|<https?:\/\/|https?:\/\/)/m

/** Resolve a Feishu bracket emoji token (e.g. `敲键盘` or `Typing`) to its official `emoji_type`. */
export function resolveLarkEmojiType(token: string): string | undefined {
  const key = token.trim()
  if (!key) return undefined
  if (Object.prototype.hasOwnProperty.call(LARK_EMOJI_ZH_LABEL_TO_TYPE, key)) {
    return LARK_EMOJI_ZH_LABEL_TO_TYPE[key]
  }
  if (LARK_EMOJI_DIRECT_TYPES.has(key)) {
    return key
  }
  return undefined
}

/** Format an official Feishu `emoji_type` back into bracket notation (e.g. `Typing` -> `[敲键盘]`). */
export function formatLarkEmotionToken(emojiType: string): string {
  const key = emojiType.trim()
  if (!key) return ''
  return `[${LARK_EMOJI_TYPE_TO_ZH_LABEL.get(key) ?? key}]`
}

type LarkPostInlineNode =
  | { readonly tag: 'text'; readonly text: string }
  | { readonly tag: 'emotion'; readonly emoji_type: string }

function buildEmotionAwarePostParagraphs(text: string): LarkPostInlineNode[][] | undefined {
  if (!text || PLAIN_TEXT_MARKDOWN_SYNTAX_RE.test(text)) return undefined
  let hasEmotion = false
  const paragraphs: LarkPostInlineNode[][] = []
  for (const line of text.split('\n')) {
    const nodes: LarkPostInlineNode[] = []
    let textBuf = ''
    let cursor = 0
    LARK_EMOJI_TOKEN_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = LARK_EMOJI_TOKEN_RE.exec(line)) !== null) {
      const emojiType = resolveLarkEmojiType(match[1] ?? '')
      if (!emojiType) continue
      hasEmotion = true
      textBuf += line.slice(cursor, match.index)
      if (textBuf.length > 0) {
        nodes.push({ tag: 'text', text: textBuf })
        textBuf = ''
      }
      nodes.push({ tag: 'emotion', emoji_type: emojiType })
      cursor = match.index + match[0].length
    }
    textBuf += line.slice(cursor)
    if (textBuf.length > 0 || nodes.length === 0) {
      nodes.push({ tag: 'text', text: textBuf })
    }
    paragraphs.push(nodes)
  }
  return hasEmotion ? paragraphs : undefined
}

function normalizeLineEndings(raw: string): string {
  return raw.replace(/\r\n?/g, '\n')
}

function normalizeAtMentions(text: string, target: 'post' | 'card'): string {
  const attrName = target === 'post' ? 'user_id' : 'id'
  return text.replace(
    /<at\s+(?:user_id|id)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))\s*>([\s\S]*?)<\/at>/gi,
    (_m, dq?: string, sq?: string, bare?: string, inner?: string) => {
      const id = (dq ?? sq ?? bare ?? '').trim()
      if (!id) return _m
      const label = inner ?? ''
      return `<at ${attrName}="${id}">${label}</at>`
    },
  )
}

function repairPairedDelimiterOnLine(line: string, delimiter: '**' | '~~'): string {
  const parts = line.split(delimiter)
  if (parts.length < 3) return line

  const pairCount = Math.floor((parts.length - 1) / 2)
  let out = parts[0] ?? ''

  for (let i = 0; i < pairCount; i += 1) {
    const rawInner = parts[i * 2 + 1] ?? ''
    const after = parts[i * 2 + 2] ?? ''
    const leadingMatch = /^[ \t]+/.exec(rawInner)
    const trailingMatch = /[ \t]+$/.exec(rawInner)
    const core = rawInner.trim()

    if (!core) {
      out += `${delimiter}${rawInner}${delimiter}${after}`
      continue
    }

    if (leadingMatch && out.length > 0 && !/\s$/.test(out)) {
      out += ' '
    }
    if (delimiter === '**' && LEADING_PUNCT_RE.test(core) && NON_SPACE_NON_PUNCT_BEFORE_RE.test(out)) {
      out += ' '
    }

    out += `${delimiter}${core}${delimiter}`

    let nextAfter = after
    if (trailingMatch && nextAfter.length > 0 && !/^\s/.test(nextAfter)) {
      nextAfter = ` ${nextAfter}`
    } else if (
      delimiter === '**' &&
      TRAILING_PUNCT_RE.test(core) &&
      NON_SPACE_NON_PUNCT_AFTER_RE.test(nextAfter)
    ) {
      nextAfter = ` ${nextAfter}`
    }
    out += nextAfter
  }

  if ((parts.length - 1) % 2 === 1) {
    out += `${delimiter}${parts[parts.length - 1] ?? ''}`
  }
  return out
}

function formatPlainInlineChunk(chunk: string, target: 'post' | 'card'): string {
  if (!chunk) return ''
  let text = chunk.replace(/<(https?:\/\/[^\s<>]+)>/g, '[$1]($1)')
  text = normalizeAtMentions(text, target)
  text = text.replace(/(^|[^\p{L}\p{N}_])__([^\s_](?:[^\n]*?[^\s_])?)__(?=$|[^\p{L}\p{N}_])/gu, '$1**$2**')
  text = repairPairedDelimiterOnLine(text, '**')
  text = repairPairedDelimiterOnLine(text, '~~')
  return text
}

function formatNonCodeLineInline(line: string, target: 'post' | 'card'): string {
  const tokenRe =
    /(`+[^`]*`+|!?\[[^\]]*\]\([^)\n]+\)|<(?:at|link|font|person|text_tag|number_tag|local_datetime)\b[^>]*>[\s\S]*?<\/(?:at|link|font|person|text_tag|number_tag|local_datetime)>|<(?:at|person|hr|br)\b[^>]*\/?>|https?:\/\/[^\s<>()]+)/gi

  let result = ''
  let cursor = 0
  let match: RegExpExecArray | null

  while ((match = tokenRe.exec(line)) !== null) {
    if (match.index > cursor) {
      result += formatPlainInlineChunk(line.slice(cursor, match.index), target)
    }
    const token = match[0]
    if (token.startsWith('`')) {
      result += token
    } else if (/^!?\[/.test(token)) {
      const linkMatch = /^(!?\[)([^\]]*)(\]\([^)\n]+\))$/.exec(token)
      result += linkMatch
        ? `${linkMatch[1]}${formatPlainInlineChunk(linkMatch[2]!, target)}${linkMatch[3]}`
        : token
    } else if (/^<at\b/i.test(token)) {
      result += normalizeAtMentions(token, target)
    } else {
      result += token
    }
    cursor = match.index + token.length
  }

  if (cursor < line.length) {
    result += formatPlainInlineChunk(line.slice(cursor), target)
  }
  return result
}

function normalizeListAndRuleLine(line: string, listIndentStack: number[]): string {
  if (/^\s*(?:\*\s*\*\s*\*+|_\s*_\s*_+)\s*$/.test(line)) {
    listIndentStack.length = 0
    return '---'
  }
  const listMatch = /^([ \t]*)([-*+]|\d+\.)([ \t]+)(.*)$/.exec(line)
  if (!listMatch) {
    if (line.trim().length > 0 && measureLeadingIndent(line) === 0) {
      listIndentStack.length = 0
    }
    return line
  }

  const rawIndentWidth = measureLeadingIndent(listMatch[1] ?? '')
  while (
    listIndentStack.length > 0 &&
    listIndentStack[listIndentStack.length - 1]! >= rawIndentWidth
  ) {
    listIndentStack.pop()
  }
  const level = listIndentStack.length
  listIndentStack.push(rawIndentWidth)

  const normalizedIndent = '    '.repeat(level)
  const rawMarker = listMatch[2]!
  const marker = /^\d+\.$/.test(rawMarker) ? rawMarker : '-'
  let rest = listMatch[4] ?? ''

  const taskMatch = /^\[([ xX])\]\s+(.*)$/.exec(rest)
  if (taskMatch) {
    const box = taskMatch[1]!.toLowerCase() === 'x' ? '☑' : '☐'
    rest = `${box} ${taskMatch[2]}`
  }

  return `${normalizedIndent}${marker} ${rest}`
}

function formatNonCodeBlock(
  block: string,
  target: 'post' | 'card',
  hasTopLevelHeading: boolean,
  afterLiftedIndent: number,
): string {
  const rawLines = block.split('\n')
  const outLines: string[] = []
  const listIndentStack: number[] = []
  let prevWasHeading = false
  let dedentContinuation = afterLiftedIndent > 0

  for (const rawLine of rawLines) {
    let line = rawLine
    if (dedentContinuation) {
      if (line.trim().length === 0) {
        outLines.push('')
        continue
      }
      const isListOrHeadingOrRule =
        /^\s*(?:#{1,6}\s*[^\s#]|(?:[-*+]|\d+\.)[ \t]+|(?:\*\s*\*\s*\*+|_\s*_\s*_+)\s*$)/.test(line)
      const indent = measureLeadingIndent(line)
      if (!isListOrHeadingOrRule && indent > 0) {
        line = stripLeadingColumns(line, afterLiftedIndent)
      } else {
        dedentContinuation = false
      }
    }

    const headingMatch = /^\s*(#{1,6})\s*([^\s#].*)$/.exec(line)
    if (headingMatch) {
      listIndentStack.length = 0
      const hashes = headingMatch[1]!
      const body = formatNonCodeLineInline(headingMatch[2]!.trim(), target)
      const normalizedHashes = hasTopLevelHeading
        ? hashes.length === 1
          ? '####'
          : '#####'
        : hashes
      if (prevWasHeading && outLines[outLines.length - 1] !== '') {
        outLines.push('')
      }
      outLines.push(`${normalizedHashes} ${body}`)
      prevWasHeading = true
      continue
    }

    prevWasHeading = false
    const listNormalized = normalizeListAndRuleLine(line, listIndentStack)
    outLines.push(formatNonCodeLineInline(listNormalized, target))
  }

  return outLines.join('\n')
}

function formatMarkdownForLark(markdown: string, target: 'post' | 'card'): string {
  const normalized = trimInvisibleText(normalizeLineEndings(markdown))
  if (!normalized) return ''

  const segments = splitMarkdownSegments(normalized.split('\n'))
  const hasTopLevelHeading = segments.some(
    (seg) => !seg.isCode && /^\s*#{1,3}(?:\s+\S|\S)/m.test(seg.text),
  )

  const formattedParts: Array<{ readonly isCode: boolean; readonly text: string }> = []
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!
    if (seg.isCode) {
      formattedParts.push({ isCode: true, text: seg.text })
      continue
    }
    const prev = i > 0 ? segments[i - 1] : undefined
    const afterLiftedIndent = prev?.isCode ? prev.liftedIndent : 0
    const formattedText = formatNonCodeBlock(seg.text, target, hasTopLevelHeading, afterLiftedIndent)
    const stripped = formattedText.replace(/^\n+|\n+$/g, '')
    if (trimInvisibleText(stripped)) {
      formattedParts.push({ isCode: false, text: stripped })
    }
  }

  let formatted = ''
  for (let i = 0; i < formattedParts.length; i += 1) {
    const part = formattedParts[i]!
    if (i > 0) {
      const prev = formattedParts[i - 1]!
      formatted += prev.isCode || part.isCode ? '\n\n' : '\n'
    }
    formatted += part.text
  }

  return trimInvisibleText(formatted.replace(/\n{3,}/g, '\n\n'))
}

export function formatMarkdownForLarkPost(markdown: string): string {
  return formatMarkdownForLark(markdown, 'post')
}

export function formatMarkdownForLarkCard(markdown: string): string {
  return formatMarkdownForLark(markdown, 'card')
}

export function buildLarkPostPayload(
  markdown: string,
  options: LarkPostPayloadOptions = {},
) {
  const title = trimInvisibleText(options.title ?? '')
  const normalized = trimInvisibleText(normalizeLineEndings(markdown))
  const emotionParagraphs = buildEmotionAwarePostParagraphs(normalized)
  const content: Array<Array<Record<string, unknown>>> = emotionParagraphs
    ? emotionParagraphs.map((paragraph) => paragraph.map((node) => ({ ...node })))
    : [[{ tag: 'md', text: formatMarkdownForLarkPost(markdown) || trimInvisibleText(markdown) || ' ' }]]

  if (options.apps) {
    content.push([{ tag: 'hr' }], [{ tag: 'a', text: '打开 Apps', href: appsLinks(options.apps).sidebar }])
  }
  const footer = options.footer
  const footerParts = footer && resolveReplyFooterParts(options.apps ? { ...footer, sessionUrl: undefined } : footer)
  if (footerParts) {
    content.push([{ tag: 'hr' }])
    content.push([{ tag: 'md', text: formatPostReplyFooterMarkdown(footerParts) }])
  }

  return {
    zh_cn: {
      ...(title ? { title } : {}),
      content,
    },
  }
}

export function buildReplyPost(options: ReplyPostOptions): Record<string, unknown> {
  return buildLarkPostPayload(options.markdown, {
    ...(options.title ? { title: options.title } : {}),
    apps: options.apps,
    footer: options,
  })
}

export const DEFAULT_LARK_POST_CHUNK_MAX_BYTES = 12_000

function sliceStringByUtf8Bytes(input: string, maxBytes: number): string[] {
  const parts: string[] = []
  let current = ''
  let currentBytes = 0
  for (const ch of input) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (current && currentBytes + chBytes > maxBytes) {
      parts.push(current)
      current = ch
      currentBytes = chBytes
    } else {
      current += ch
      currentBytes += chBytes
    }
  }
  if (current) parts.push(current)
  return parts
}

/**
 * Splits oversized markdown into UTF-8 byte-bounded chunks suitable for plain
 * Feishu `post` messages, preferring paragraph (`\n\n`) and line (`\n`) boundaries
 * and never splitting UTF-16 surrogate pairs.
 */
export function splitLarkPostMarkdownChunks(
  markdown: string,
  maxUtf8Bytes = DEFAULT_LARK_POST_CHUNK_MAX_BYTES,
): string[] {
  const normalized = trimInvisibleText(normalizeLineEndings(markdown))
  if (!normalized) return []
  const limit = Math.max(512, Math.floor(maxUtf8Bytes))
  if (Buffer.byteLength(normalized, 'utf8') <= limit) return [normalized]

  const chunks: string[] = []
  let current = ''
  const flush = () => {
    const clean = current.trim()
    if (clean) chunks.push(clean)
    current = ''
  }
  const appendSegment = (segment: string, sep: string) => {
    const candidate = current ? `${current}${sep}${segment}` : segment
    if (Buffer.byteLength(candidate, 'utf8') <= limit) {
      current = candidate
      return
    }
    flush()
    if (Buffer.byteLength(segment, 'utf8') <= limit) {
      current = segment
      return
    }
    if (sep === '\n\n' && segment.includes('\n')) {
      for (const line of segment.split('\n')) {
        appendSegment(line, '\n')
      }
      return
    }
    const sliced = sliceStringByUtf8Bytes(segment, limit)
    for (let i = 0; i < sliced.length - 1; i += 1) {
      const piece = sliced[i]!.trim()
      if (piece) chunks.push(piece)
    }
    current = sliced[sliced.length - 1] ?? ''
  }

  for (const paragraph of normalized.split(/\n{2,}/)) {
    appendSegment(paragraph, '\n\n')
  }
  flush()
  return chunks
}
