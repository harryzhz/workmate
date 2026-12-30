import { redactSecretsAndPii } from './cards.js'
import { extractPureUserIntent } from './message-parser.js'
import { trimInvisibleText } from './reply-text.js'

export const TOPIC_STATUSES = ['active', 'waiting', 'done', 'failed', 'unverified'] as const
export type TopicStatus = (typeof TOPIC_STATUSES)[number]

export function isTopicStatus(value: unknown): value is TopicStatus {
  return TOPIC_STATUSES.some(status => status === value)
}

export type TopicTitleSource = 'heuristic' | 'llm' | 'manual'

export const TOPIC_STATUS_EMOJI: Readonly<Partial<Record<TopicStatus, string>>> = {
  active: 'OnIt',
  waiting: 'OneSecond',
  done: 'DONE',
}

export const TOPIC_TITLE_HEURISTIC_MAX_WIDTH = 40
export const TOPIC_FOOTER_TITLE_MAX_WIDTH = TOPIC_TITLE_HEURISTIC_MAX_WIDTH
export const TOPIC_TITLE_MANUAL_MAX_CHARS = 40
export const IMAGE_FALLBACK_TOPIC_TITLE = '图片讨论'

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/g
const AT_TAG_RE = /<at\b[^>]*>[\s\S]*?<\/at>/gi
const FENCED_CODE_BLOCK_RE = /```[\s\S]*?```|~~~[\s\S]*?~~~/g
const MARKDOWN_IMAGE_RE = /!\[([^\]]*)\]\([^)\s]+\)/g
const MARKDOWN_LINK_RE = /\[([^\]]+)\]\(([^)\s]+)\)/g
const PR_URL_RE = /https?:\/\/[^\s<>()]*\/(?:pull|pulls)\/(\d+)(?:[/?#][^\s<>()]*)?/gi
const MR_URL_RE = /https?:\/\/[^\s<>()]*\/merge_requests\/(\d+)(?:[/?#][^\s<>()]*)?/gi
const ISSUE_URL_RE = /https?:\/\/[^\s<>()]*\/issues\/(\d+)(?:[/?#][^\s<>()]*)?/gi
const BARE_URL_RE = /https?:\/\/[^\s<>()]+/gi

const GREETING_PREFIX_RE =
  /^(?:你好|您好|哈喽|嗨|早安|早上好|上午好|中午好|下午好|晚上好|hi|hello|hey|打扰一下|不好意思|麻烦一下|请问)[，,。.！!：:、~\s]*/i

const POLITE_VERB_TAIL =
  '(?:看看|看下|看一下|查下|查一下|排查下|排查一下|处理下|处理一下|分析下|分析一下|解决下|解决一下|修下|修一下|改下|改一下|写个|写一个|做个|做一个)'

const POLITE_REQUEST_PREFIX_RE = new RegExp(
  `^(?:(?:麻烦(?:你|帮忙)?|请(?:你|帮忙)?|帮我|帮忙|能不能(?:帮我)?|可以(?:帮我)?|能否(?:帮我)?|我想(?:让你)?(?:帮我)?|需要(?:你)?)${POLITE_VERB_TAIL}?)[，,：:\\s]*`,
  'i',
)

const LEADING_EDGE_PUNCT_RE = /^[，,。.、；;：:！!？?\-—~·\s]+/
const TRAILING_EDGE_PUNCT_RE = /[，,、；;：:\-—~·\s]+$/
const BOUNDARY_PUNCT_RE = /[，,。.、；;：:！!？?\s\-—/]/

function charVisualWidth(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0
  if (cp <= 0x7f) return 0.5
  return 1
}

function measureVisualWidth(text: string): number {
  let width = 0
  for (const ch of text) {
    width += charVisualWidth(ch)
  }
  return width
}

function countMeaningfulChars(text: string): number {
  return text.replace(/[\s\p{P}\p{S}]/gu, '').length
}

/**
 * Truncates text by visual width (CJK/full-width = 1, ASCII = 0.5),
 * preferring breaks only in the last 10% of the available prefix.
 */
export function truncateTopicTextByWidth(text: string, maxWidth: number): string {
  const clean = text.trim()
  if (!clean || maxWidth <= 0) return ''
  if (measureVisualWidth(clean) <= maxWidth) return clean

  const budget = Math.max(1, maxWidth - 1)
  const chars = [...clean]
  let acc = 0
  let retainedWidth = 0
  let cutIndex = 0
  let bestBoundary = -1

  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i]!
    const w = charVisualWidth(ch)
    if (acc + w > budget) break
    acc += w
    cutIndex = i + 1
    // A run of separators disappears when the chosen prefix is trimmed.
    if (!TRAILING_EDGE_PUNCT_RE.test(ch)) retainedWidth = acc
    if (retainedWidth >= budget * 0.9 && BOUNDARY_PUNCT_RE.test(ch)) {
      bestBoundary = cutIndex
    }
  }

  const chosen = bestBoundary > 0 ? bestBoundary : Math.max(1, cutIndex)
  const prefix = chars.slice(0, chosen).join('').replace(TRAILING_EDGE_PUNCT_RE, '').trim()
  if (!prefix) {
    return `${chars[0] ?? ''}…`
  }
  return `${prefix}…`
}

function stripLeadingPolitePrefixes(text: string): string {
  let current = text.trim()
  for (let pass = 0; pass < 3; pass += 1) {
    const next = current
      .replace(GREETING_PREFIX_RE, '')
      .replace(POLITE_REQUEST_PREFIX_RE, '')
      .replace(LEADING_EDGE_PUNCT_RE, '')
      .trim()
    if (!next || next === current) break
    if (countMeaningfulChars(next) < 4) break
    current = next
  }
  return current
}

function replaceUrlsPreservingSemanticRefs(text: string): string {
  return text
    .replace(MARKDOWN_IMAGE_RE, (_m, alt: string) => alt.trim())
    .replace(MARKDOWN_LINK_RE, (_m, label: string, href: string) => {
      const cleanLabel = label.trim()
      if (cleanLabel && !/^https?:\/\//i.test(cleanLabel)) return cleanLabel
      return href
    })
    .replace(PR_URL_RE, ' PR #$1 ')
    .replace(MR_URL_RE, ' MR !$1 ')
    .replace(ISSUE_URL_RE, ' Issue #$1 ')
    .replace(BARE_URL_RE, ' ')
}

function stripMarkdownFormatting(text: string): string {
  return text
    .replace(FENCED_CODE_BLOCK_RE, ' ')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
}

function cleanSingleLineBase(raw: string): string {
  const withoutControls = trimInvisibleText(raw).replace(CONTROL_CHARS_RE, ' ')
  const redacted = redactSecretsAndPii(withoutControls)
  return redacted.replace(/\s+/g, ' ').trim()
}

export function sanitizeTopicTitle(rawTitle: string): string {
  return cleanSingleLineBase(rawTitle)
    .replace(/^["'“‘「『]+|["'”’」』]+$/g, '')
    .trim()
}

export function truncateTopicTextByChars(text: string, maxChars: number): string {
  const chars = [...text]
  if (chars.length <= maxChars) return text
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('').trimEnd()}…`
}

/** Manual and model-generated titles are capped by character count, not visual width. */
export function normalizeTopicTitle(
  rawTitle: string,
  maxChars = TOPIC_TITLE_MANUAL_MAX_CHARS,
): string {
  return truncateTopicTextByChars(sanitizeTopicTitle(rawTitle), maxChars)
}

/**
 * Derives a compact heuristic short title from a raw user prompt / Feishu message.
 * Falls back to `图片讨论` when text is empty and image attachments are present.
 */
export function deriveHeuristicTopicTitle(
  rawText: string | undefined,
  options: { readonly hasImages?: boolean; readonly maxWidth?: number } = {},
): string {
  const maxWidth = options.maxWidth ?? TOPIC_TITLE_HEURISTIC_MAX_WIDTH
  const withoutAt = (rawText ?? '')
    .replace(AT_TAG_RE, ' ')
    .replace(/(^|\s)@[^\s@，,。.！!？?:：]+/g, '$1 ')
  const pure = extractPureUserIntent(withoutAt)
  const stripped = stripMarkdownFormatting(replaceUrlsPreservingSemanticRefs(pure))
  const singleLine = cleanSingleLineBase(stripped)
    .replace(LEADING_EDGE_PUNCT_RE, '')
    .replace(TRAILING_EDGE_PUNCT_RE, '')
    .trim()

  const concise = stripLeadingPolitePrefixes(singleLine)
    .replace(LEADING_EDGE_PUNCT_RE, '')
    .replace(TRAILING_EDGE_PUNCT_RE, '')
    .trim()

  if (!concise || concise === '[图片消息]') {
    return options.hasImages ? IMAGE_FALLBACK_TOPIC_TITLE : ''
  }
  return truncateTopicTextByWidth(concise, maxWidth)
}

/**
 * Formats a topic title for compact inline display inside Card 2.0 / `post` reply footers.
 */
export function formatFooterTopicTitle(
  title: string | undefined,
  maxWidth = TOPIC_FOOTER_TITLE_MAX_WIDTH,
): string {
  if (!title) return ''
  const clean = cleanSingleLineBase(title).replace(/[`*_~]/g, '')
  if (!clean) return ''
  return truncateTopicTextByWidth(clean, maxWidth)
}

/**
 * Builds a Feishu AppLink URL jumping directly to a native group thread.
 * Returns `undefined` unless both IDs carry valid Feishu prefixes (`oc_` and `omt_`).
 */
export function buildFeishuThreadAppLink(
  chatId: string | undefined,
  threadId: string | undefined,
): string | undefined {
  const cleanChatId = chatId?.trim() ?? ''
  const cleanThreadId = threadId?.trim() ?? ''
  if (!cleanChatId.startsWith('oc_') || !cleanThreadId.startsWith('omt_')) {
    return undefined
  }
  return `https://applink.feishu.cn/client/thread/open?open_chat_id=${encodeURIComponent(cleanChatId)}&open_thread_id=${encodeURIComponent(cleanThreadId)}&thread_position=-1`
}
