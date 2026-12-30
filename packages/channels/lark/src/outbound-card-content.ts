import { publicReplyBlocks, trimReplyEdges, type ReplyBlockOptions } from '@workmate/apps'
import { stripCapabilityLinks } from './capability-links.js'
import { FEISHU_CARD_FALLBACK_TEXT } from './cards.js'

export const OUTBOUND_CARD_TEXT_MAX_CHARS = 16_000
export const DEFAULT_IN_MEMORY_OUTBOUND_CARD_CACHE_SIZE = 500

export interface OutboundMessageContentRecord {
  readonly messageId: string
  readonly botId?: string
  readonly chatId?: string
  readonly text: string
  /** Absent on legacy records whose adjacent fields were deduplicated before projection. */
  readonly sanitizedV?: number
  readonly updatedAtMs: number
}

export interface CardRecallScope {
  readonly chatId: string
  /** Group recalls are shared. Private chats are local to their partner. */
  readonly botId?: string
}

export function matchesCardRecall(scope: CardRecallScope | undefined, botId?: string, chatId?: string) {
  return !scope || (scope.chatId === chatId && (scope.botId === undefined || scope.botId === botId))
}

export interface OutboundMessageContentStore {
  record(entry: OutboundMessageContentRecord): void
  /** Only a verified platform DELETE can be cached independently of its delivery result. */
  recall(messageId: string, botId: string, chatId: string, source?: 'confirmed-delete'): void
  isRecalled(messageId: string, scope?: CardRecallScope): boolean
  recalledIds(messageIds: readonly string[]): ReadonlySet<string>
  getMany(
    messageIds: readonly string[],
    chatId?: string,
    onSanitized?: (messageId: string) => void,
  ): ReadonlyMap<string, string>
}

const PLACEHOLDER_LINE_PATTERNS: readonly RegExp[] = [
  /^请升级(?:到|至)最新版本(?:客户端)?[，,\s]*(?:以)?查看(?:内容|此消息)[。.!！]?$/,
  /^please\s+(?:upgrade|update)\s+to\s+the\s+latest\s+version(?:\s+of\s+[^.!]+)?\s+to\s+view(?:\s+(?:this|the))?\s+(?:content|message)[.!]?$/i,
  /^\[interactive\]$/i,
]

const PURE_SEPARATOR_PATTERN = /^[-*_─═—·•\s]{3,}$/

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function isPlaceholderLine(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed) return true
  if (trimmed === FEISHU_CARD_FALLBACK_TEXT) return true
  return PLACEHOLDER_LINE_PATTERNS.some((pattern) => pattern.test(trimmed))
}

/**
 * Detects Feishu OpenAPI fallback placeholder text returned when querying
 * Schema 2.0 interactive cards via `im.v1.message.list` / `im.v1.message.get`.
 */
export function isFeishuCardPlaceholderText(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return true
  if (isPlaceholderLine(trimmed)) return true

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (lines.length === 0) return true

  let hasPlaceholderLine = false
  let nonPlaceholderLines = 0
  for (const line of lines) {
    if (isPlaceholderLine(line)) {
      hasPlaceholderLine = true
    } else {
      nonPlaceholderLines += 1
    }
  }
  // Feishu sometimes echoes only the card header title followed by the upgrade notice.
  return hasPlaceholderLine && nonPlaceholderLines <= 1
}

function extractTextObject(value: unknown): string {
  if (typeof value === 'string') return value
  const rec = asRecord(value)
  if (!rec) return ''
  if (typeof rec.content === 'string' && rec.content.trim()) return rec.content
  if (typeof rec.text === 'string' && rec.text.trim()) return rec.text
  return ''
}

// A caller projecting raw JSON must be able to leave all fields untouched if
// the only fences were public examples (including four-space code blocks).
function projectHistoryBlocks(blocks: string[], options?: ReplyBlockOptions): string[] {
  const visible = publicReplyBlocks(blocks, options)
  return visible === blocks || visible[0] === blocks.join('\n') ? blocks : visible
}

// Only the shared scanner knows whether a marker is inside an example or
// follows its closing line. Allow it to recover old, deduplicated fields here.
export function cleanHistoryText(text: string, deduplicatedMarkers = true): string {
  if (!/[`~]/.test(text)) return text
  const blocks = text.split(/\r?\n\r?\n/)
  const visible = projectHistoryBlocks(blocks, { deduplicatedMarkers })
  return visible === blocks ? text : visible.join('\n\n')
}

// Keep native boundaries distinct from double newlines inside a single field.
// Only the latter can be evidence of an embedded, previously deduplicated cache.
export function cleanHistoryBlocks(blocks: string[]): string[] {
  if (!blocks.some(text => /[`~]/.test(text))) return blocks
  if (!blocks.some(text => /\r?\n\r?\n/.test(text))) return projectHistoryBlocks(blocks)
  const parts: string[] = []
  const embeddedBreaks = new Set<number>()
  for (const block of blocks) {
    const fields = block.split(/\r?\n\r?\n/)
    for (const [index, field] of fields.entries()) {
      if (index > 0) embeddedBreaks.add(parts.length - 1)
      parts.push(field)
    }
  }
  const visible = projectHistoryBlocks(parts, { embeddedBreaks })
  return visible === parts ? blocks : visible
}

type CardPart = string | string[]

function readableParts(parts: string[]): string[] {
  const result: string[] = []
  for (const raw of parts) {
    const text = trimReplyEdges(raw.replace(/\r\n/g, '\n'))
    if (!text || PURE_SEPARATOR_PATTERN.test(text) || isPlaceholderLine(text) || text === '(空回复)') continue
    if (result.at(-1) !== text) result.push(text)
  }
  return result
}

function collectElementFragments(node: unknown, chunks: CardPart[]): void {
  if (!node) return
  if (Array.isArray(node)) {
    for (const item of node) {
      collectElementFragments(item, chunks)
    }
    return
  }
  const rec = asRecord(node)
  if (!rec) return

  const tag = typeof rec.tag === 'string' ? rec.tag.trim().toLowerCase() : ''

  if (
    tag === 'hr' ||
    tag === 'img' ||
    tag === 'button' ||
    tag === 'action' ||
    tag === 'input' ||
    tag === 'select_static' ||
    tag === 'select_person' ||
    tag === 'multi_select_static' ||
    tag === 'date_picker' ||
    tag === 'picker_time' ||
    tag === 'picker_datetime' ||
    tag === 'overflow' ||
    tag === 'checker'
  ) {
    return
  }

  if (tag === 'markdown') {
    if (typeof rec.content === 'string') {
      chunks.push(rec.content)
    }
    return
  }

  if (tag === 'plain_text' || tag === 'lark_md') {
    chunks.push(extractTextObject(rec))
    return
  }

  if (tag === 'div') {
    chunks.push(extractTextObject(rec.text))
    if (Array.isArray(rec.fields)) {
      for (const field of rec.fields) {
        const fieldRec = asRecord(field)
        if (fieldRec) {
          chunks.push(extractTextObject(fieldRec.text))
        }
      }
    }
    return
  }

  if (tag === 'note') {
    if (Array.isArray(rec.elements)) {
      const noteParts: CardPart[] = []
      collectElementFragments(rec.elements, noteParts)
      if (noteParts.length > 0) {
        chunks.push(noteParts.flat())
      }
    }
    return
  }

  if (tag === 'column_set') {
    if (Array.isArray(rec.columns)) {
      for (const col of rec.columns) {
        const colRec = asRecord(col)
        if (colRec && Array.isArray(colRec.elements)) {
          collectElementFragments(colRec.elements, chunks)
        }
      }
    }
    return
  }

  if (tag === 'collapsible_panel') {
    const headerRec = asRecord(rec.header)
    if (headerRec) {
      const panelTitle = extractTextObject(headerRec.title)
      if (panelTitle) {
        chunks.push(panelTitle)
      }
    }
    if (Array.isArray(rec.elements)) {
      collectElementFragments(rec.elements, chunks)
    }
    return
  }

  if (tag === 'column' || tag === 'form' || tag === 'interactive_container') {
    if (Array.isArray(rec.elements)) {
      collectElementFragments(rec.elements, chunks)
    }
    return
  }

  // Fallback for Schema 1.0 or custom nested containers
  if (typeof rec.content === 'string') {
    chunks.push(rec.content)
  } else if (typeof rec.text === 'string') {
    chunks.push(rec.text)
  } else if (rec.text && typeof rec.text === 'object') {
    chunks.push(extractTextObject(rec.text))
  }
  if (Array.isArray(rec.elements)) {
    collectElementFragments(rec.elements, chunks)
  }
}

/**
 * Extracts readable Markdown text from an outbound Feishu interactive card JSON
 * payload (supporting both Schema 2.0 `body.elements` and Schema 1.0 `elements`).
 * Returns an empty string on malformed or non-card inputs.
 */
export function extractInteractiveCardMarkdown(rawCardContent: string): string {
  if (!rawCardContent || typeof rawCardContent !== 'string') return ''
  let parsed: unknown
  try {
    parsed = JSON.parse(rawCardContent)
  } catch {
    return ''
  }
  const card = asRecord(parsed)
  if (!card) return ''

  const chunks: CardPart[] = []

  const header = asRecord(card.header)
  if (header) {
    const title = extractTextObject(header.title)
    if (title) chunks.push(title)
    const subtitle = extractTextObject(header.subtitle)
    if (subtitle) chunks.push(subtitle)
  }

  const body = asRecord(card.body)
  if (body && Array.isArray(body.elements)) {
    collectElementFragments(body.elements, chunks)
  }
  if (Array.isArray(card.elements)) {
    collectElementFragments(card.elements, chunks)
  }

  // Do not merge notes, trim or deduplicate identical backticks before scanning.
  const blocks = chunks.flat()
  const visible = cleanHistoryBlocks(blocks)
  const parts = visible === blocks
    ? chunks.map(part => typeof part === 'string' ? part : readableParts(part).join(' '))
    : visible
  const joined = stripCapabilityLinks(readableParts(parts).join('\n\n'))
    .replace(/\n{3,}/g, '\n\n')

  if (!joined) return ''
  if (joined.length <= OUTBOUND_CARD_TEXT_MAX_CHARS) return joined
  return `${joined.slice(0, OUTBOUND_CARD_TEXT_MAX_CHARS - 1)}…`
}

/**
 * Bounded in-memory LRU fallback store for outbound interactive card contents
 * (used when callers do not inject a persistent SQLite-backed repository).
 */
export class InMemoryOutboundMessageContentStore implements OutboundMessageContentStore {
  private readonly entries = new Map<string, OutboundMessageContentRecord>()
  private readonly maxEntries: number

  constructor(maxEntries = DEFAULT_IN_MEMORY_OUTBOUND_CARD_CACHE_SIZE) {
    this.maxEntries = Number.isFinite(maxEntries) && maxEntries > 0 ? Math.floor(maxEntries) : 500
  }

  record(entry: OutboundMessageContentRecord): void {
    const messageId = entry.messageId?.trim()
    const rawText = stripCapabilityLinks(trimReplyEdges(entry.text))
    if (!messageId || !rawText) return
    const previous = this.entries.get(messageId)
    if (previous && (!previous.text || previous.botId !== entry.botId ||
        (previous.chatId && entry.chatId && previous.chatId !== entry.chatId))) return
    const text =
      rawText.length <= OUTBOUND_CARD_TEXT_MAX_CHARS
        ? rawText
        : `${rawText.slice(0, OUTBOUND_CARD_TEXT_MAX_CHARS - 1)}…`
    this.put({ ...entry, messageId, text, chatId: entry.chatId ?? previous?.chatId })
  }

  recall(messageId: string, botId: string, chatId: string): void {
    const previous = this.entries.get(messageId)
    if (previous?.chatId && previous.chatId !== chatId) return
    this.put({ messageId, botId, chatId, text: '', updatedAtMs: Date.now() })
  }

  isRecalled(messageId: string, scope?: CardRecallScope): boolean {
    const entry = this.entries.get(messageId)
    return entry?.text === '' && matchesCardRecall(scope, entry.botId, entry.chatId)
  }

  recalledIds(messageIds: readonly string[]): ReadonlySet<string> {
    return new Set(messageIds.filter(id => this.isRecalled(id)))
  }

  private put(entry: OutboundMessageContentRecord) {
    this.entries.delete(entry.messageId)
    this.entries.set(entry.messageId, entry)
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }

  getMany(
    messageIds: readonly string[],
    chatId?: string,
    onSanitized?: (messageId: string) => void,
  ): ReadonlyMap<string, string> {
    const result = new Map<string, string>()
    for (const rawId of messageIds) {
      const id = rawId?.trim()
      if (!id || result.has(id)) continue
      const cached = this.entries.get(id)
      if (cached?.text && (chatId === undefined || cached.chatId === chatId)) {
        // Refresh LRU position on hit
        this.entries.delete(id)
        this.entries.set(id, cached)
        result.set(id, cached.text)
        if ((cached.sanitizedV ?? 0) >= 1) onSanitized?.(id)
      }
    }
    return result
  }

  get size(): number {
    return this.entries.size
  }
}

export function recordOutboundCardMessage(
  store: OutboundMessageContentStore,
  input: {
    readonly messageId?: string
    readonly botId: string
    readonly chatId?: string
    readonly rawCardContent: string
    readonly onWarn?: (message: string) => void
  },
): void {
  const cleanId = input.messageId?.trim()
  if (!cleanId) return
  const text = extractInteractiveCardMarkdown(input.rawCardContent)
  if (!text) return
  try {
    store.record({
      messageId: cleanId,
      botId: input.botId,
      ...(input.chatId ? { chatId: input.chatId } : {}),
      text,
      sanitizedV: 1,
      updatedAtMs: Date.now(),
    })
  } catch (err) {
    // Non-critical cache write: degrade gracefully so message delivery never fails.
    input.onWarn?.(
      `recordOutboundCardContent(${cleanId}) failed: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

// A history page can lag behind the recall event. Exclude tombstones before
// formatting, then recheck after asynchronous profile lookups.
export function visibleHistoryItems(items: readonly Record<string, unknown>[], store: OutboundMessageContentStore) {
  const visible = items.filter(item => !Boolean(item.deleted) && typeof item.message_id === 'string' && item.message_id)
  const recalled = store.recalledIds(visible.map(item => item.message_id as string))
  return visible.filter(item => !recalled.has(item.message_id as string))
}

export function backfillInteractiveHistoryMessages<
  T extends { readonly messageId: string; readonly chatId?: string; readonly msgType: string; readonly text: string },
>(
  messages: readonly T[],
  store: OutboundMessageContentStore,
  chatId: string | undefined,
  onWarn?: (message: string) => void,
): T[] {
  if (!chatId) return [...messages]
  const missingIds: string[] = []
  for (const msg of messages) {
    if (msg.chatId && msg.chatId !== chatId) continue
    if (msg.msgType === 'interactive' && msg.messageId && isFeishuCardPlaceholderText(msg.text)) {
      missingIds.push(msg.messageId)
    }
  }
  if (missingIds.length === 0) return [...messages]
  const sanitized = new Set<string>()
  let cached: ReadonlyMap<string, string>
  try {
    cached = store.getMany(missingIds, chatId, id => sanitized.add(id))
  } catch (err) {
    // Non-critical cache lookup: degrade gracefully to Feishu's original text.
    onWarn?.(
      `backfillInteractiveMessages failed: ${err instanceof Error ? err.message : String(err)}`,
    )
    return [...messages]
  }
  if (cached.size === 0) return [...messages]
  return messages.map((msg) => {
    if (msg.chatId && msg.chatId !== chatId) return msg
    if (msg.msgType !== 'interactive' || !msg.messageId || !isFeishuCardPlaceholderText(msg.text)) {
      return msg
    }
    const resolved = cached.get(msg.messageId)
    if (!resolved) return msg
    const text = cleanHistoryText(resolved, !sanitized.has(msg.messageId))
    return { ...msg, text: stripCapabilityLinks(text) }
  })
}
