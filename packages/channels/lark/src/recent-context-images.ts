import type { TriageHistoryEntry, TriagePromptInput } from './triage.js'

export const DEFAULT_RECENT_CONTEXT_IMAGE_WINDOW_MS = 2 * 60_000
export const DEFAULT_MAX_RECENT_CONTEXT_IMAGES = 2
export const MAX_HISTORY_ENTRY_IMAGE_KEYS = 5
export const CROSS_SENDER_MENTION_TAIL_WINDOW = 2

const FUTURE_CLOCK_SKEW_GRACE_MS = 60_000
const PLACEHOLDER_IMAGE_TEXT_RE = /^(?:\[image\]|\[图片消息\]|\[图片\])$/i
const MAX_CONTEXT_TEXT_PREVIEW_CHARS = 200

export interface RecentContextImageRef {
  readonly messageId: string
  readonly imageKey: string
  readonly senderOpenId?: string
  readonly senderName?: string
  readonly text?: string
  readonly timestampMs: number
}

export interface AttachedRecentContextImageSummary {
  readonly messageId: string
  readonly senderName?: string
  readonly text?: string
  readonly attachedImageCount: number
  readonly totalImageCount: number
}

export interface SelectRecentContextImagesInput {
  readonly recentMessages: readonly TriageHistoryEntry[]
  readonly nowMs: number
  readonly trigger: TriagePromptInput['trigger']
  readonly currentSenderOpenId?: string
  readonly currentSenderName?: string
  readonly currentHasImages: boolean
  readonly hasExplicitQuote: boolean
  readonly excludeMessageIds?: ReadonlySet<string>
  readonly maxImages?: number
  readonly windowMs?: number
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function unescapeXmlAttr(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

/**
 * Normalizes and bounds image keys stored on a `TriageHistoryEntry` so
 * persisted SQLite context payloads remain small and deduplicated.
 */
export function sanitizeHistoryImageKeys(
  keys: readonly unknown[] | undefined,
  maxKeys = MAX_HISTORY_ENTRY_IMAGE_KEYS,
): readonly string[] | undefined {
  if (!Array.isArray(keys) || keys.length === 0 || maxKeys <= 0) return undefined
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of keys) {
    if (typeof raw !== 'string') continue
    const clean = raw.trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
    if (out.length >= maxKeys) break
  }
  return out.length > 0 ? out : undefined
}

export function isImagePlaceholderText(text: string | undefined): boolean {
  return Boolean(text && PLACEHOLDER_IMAGE_TEXT_RE.test(text.trim()))
}

function isEntryFromSameSender(
  entry: TriageHistoryEntry,
  currentSenderOpenId?: string,
  currentSenderName?: string,
): boolean {
  const entryOpenId = entry.senderOpenId?.trim()
  const curOpenId = currentSenderOpenId?.trim()
  if (entryOpenId && curOpenId) {
    return entryOpenId === curOpenId
  }
  const entryName = entry.senderName?.trim()
  const curName = currentSenderName?.trim()
  if (entryName && curName) {
    return entryName === curName
  }
  return false
}

function isEligibleImageHistoryEntry(
  entry: TriageHistoryEntry,
  nowMs: number,
  windowMs: number,
  excludeMessageIds?: ReadonlySet<string>,
): entry is TriageHistoryEntry & {
  readonly messageId: string
  readonly imageKeys: readonly string[]
} {
  if (entry.role !== 'user') return false
  const messageId = entry.messageId?.trim()
  if (!messageId) return false
  if (excludeMessageIds?.has(messageId)) return false
  if (!entry.imageKeys || entry.imageKeys.length === 0) return false
  const ageMs = nowMs - entry.timestampMs
  if (ageMs > windowMs) return false
  if (ageMs < -FUTURE_CLOCK_SKEW_GRACE_MS) return false
  return true
}

function collectImageRefsFromNewest(
  entries: ReadonlyArray<
    TriageHistoryEntry & { readonly messageId: string; readonly imageKeys: readonly string[] }
  >,
  limit: number,
): RecentContextImageRef[] {
  if (limit <= 0 || entries.length === 0) return []
  const pickedChunks: RecentContextImageRef[][] = []
  let remaining = limit

  for (let i = entries.length - 1; i >= 0 && remaining > 0; i -= 1) {
    const entry = entries[i]!
    const keys = sanitizeHistoryImageKeys(entry.imageKeys)
    if (!keys || keys.length === 0) continue
    const slice = keys.slice(0, remaining)
    const cleanText = entry.text.trim()
    pickedChunks.push(
      slice.map((imageKey) => ({
        messageId: entry.messageId,
        imageKey,
        ...(entry.senderOpenId ? { senderOpenId: entry.senderOpenId } : {}),
        ...(entry.senderName ? { senderName: entry.senderName } : {}),
        ...(cleanText ? { text: cleanText } : {}),
        timestampMs: entry.timestampMs,
      })),
    )
    remaining -= slice.length
  }

  pickedChunks.reverse()
  return pickedChunks.flat()
}

/**
 * Selects very recent context images for a text-only follow-up message that did not
 * explicitly quote the prior image message and arrived outside the debounce window.
 *
 * Priority:
 * 1. Same sender within `windowMs` (default 2 minutes): up to `maxImages` (default 2) images.
 * 2. Explicit `@Bot` (`mention`) when no same-sender image exists: up to 1 image from the
 *    trailing `CROSS_SENDER_MENTION_TAIL_WINDOW` recent messages within `windowMs`.
 */
export function selectRecentContextImages(
  input: SelectRecentContextImagesInput,
): readonly RecentContextImageRef[] {
  if (input.currentHasImages || input.hasExplicitQuote) return []
  const maxImages = Math.max(
    0,
    Math.floor(input.maxImages ?? DEFAULT_MAX_RECENT_CONTEXT_IMAGES),
  )
  const windowMs = input.windowMs ?? DEFAULT_RECENT_CONTEXT_IMAGE_WINDOW_MS
  if (maxImages <= 0 || windowMs <= 0 || input.recentMessages.length === 0) return []

  const eligible = input.recentMessages.filter((entry) =>
    isEligibleImageHistoryEntry(entry, input.nowMs, windowMs, input.excludeMessageIds),
  )
  if (eligible.length === 0) return []

  const sameSenderEntries = eligible.filter((entry) =>
    isEntryFromSameSender(entry, input.currentSenderOpenId, input.currentSenderName),
  )
  if (sameSenderEntries.length > 0) {
    return collectImageRefsFromNewest(sameSenderEntries, maxImages)
  }

  if (input.trigger === 'mention') {
    const tailEntries = input.recentMessages
      .slice(-CROSS_SENDER_MENTION_TAIL_WINDOW)
      .filter((entry) =>
        isEligibleImageHistoryEntry(entry, input.nowMs, windowMs, input.excludeMessageIds),
      )
    if (tailEntries.length > 0) {
      return collectImageRefsFromNewest(tailEntries.slice(-1), Math.min(1, maxImages))
    }
  }

  return []
}

/**
 * Formats the suffix annotation for a `<recent_context>` history line so the triage
 * model explicitly knows whether a prior image was attached to this turn or omitted.
 */
export function formatRecentContextImageAnnotation(
  entry: TriageHistoryEntry,
  attachedImageCounts?: ReadonlyMap<string, number>,
): string {
  const attachedCount = entry.messageId ? (attachedImageCounts?.get(entry.messageId) ?? 0) : 0
  const knownTotal = entry.imageKeys?.length ?? 0
  if (attachedCount > 0) {
    if (knownTotal > attachedCount) {
      return `（已附带 ${attachedCount}/${knownTotal} 张图片）`
    }
    return `（已附带 ${attachedCount} 张图片）`
  }
  if (knownTotal > 0 || isImagePlaceholderText(entry.text)) {
    return '（图片未附带）'
  }
  return ''
}

/**
 * Groups attached recent-context image refs by `messageId` (preserving order) and builds
 * a concise `<recent_context_images>` block for the main runtime's `<lark_context>`.
 */
export function buildAttachedRecentContextImageSummaries(
  allCandidates: readonly RecentContextImageRef[],
  attachedByMessageId: ReadonlyMap<string, number>,
): readonly AttachedRecentContextImageSummary[] {
  const grouped = new Map<
    string,
    {
      readonly messageId: string
      readonly senderName?: string
      readonly text?: string
      totalImageCount: number
    }
  >()
  for (const ref of allCandidates) {
    const existing = grouped.get(ref.messageId)
    if (existing) {
      existing.totalImageCount += 1
      continue
    }
    grouped.set(ref.messageId, {
      messageId: ref.messageId,
      ...(ref.senderName ? { senderName: ref.senderName } : {}),
      ...(ref.text ? { text: ref.text } : {}),
      totalImageCount: 1,
    })
  }
  const out: AttachedRecentContextImageSummary[] = []
  for (const item of grouped.values()) {
    const attachedCount = attachedByMessageId.get(item.messageId) ?? 0
    if (attachedCount <= 0) continue
    out.push({
      messageId: item.messageId,
      ...(item.senderName ? { senderName: item.senderName } : {}),
      ...(item.text ? { text: item.text } : {}),
      attachedImageCount: attachedCount,
      totalImageCount: Math.max(item.totalImageCount, attachedCount),
    })
  }
  return out
}

export function composeRecentContextImagesReminder(
  summaries: readonly AttachedRecentContextImageSummary[] | undefined,
): string | undefined {
  if (!summaries || summaries.length === 0) return undefined
  const totalAttached = summaries.reduce((sum, item) => sum + item.attachedImageCount, 0)
  if (totalAttached <= 0) return undefined

  const lines = [
    '<recent_context_images>',
    `以下 ${totalAttached} 张图片来自本群紧邻前文消息（未显式引用，已自动附带供结合上下文理解）：`,
  ]
  for (const item of summaries) {
    const who = item.senderName?.trim() || '成员'
    const rawText = item.text?.trim() ?? ''
    const displayText =
      !rawText || isImagePlaceholderText(rawText)
        ? '[图片消息]'
        : rawText.length > MAX_CONTEXT_TEXT_PREVIEW_CHARS
          ? `${rawText.slice(0, MAX_CONTEXT_TEXT_PREVIEW_CHARS)}…`
          : rawText
    const countNote =
      item.totalImageCount > item.attachedImageCount
        ? `已附带 ${item.attachedImageCount}/${item.totalImageCount} 张图片`
        : `已附带 ${item.attachedImageCount} 张图片`
    lines.push(
      `- [${who}] <context_image_source message_id="${escapeXmlAttr(item.messageId)}" /> ${displayText}（${countNote}）`,
    )
  }
  lines.push('</recent_context_images>')
  return lines.join('\n')
}

/**
 * Extracts Feishu message IDs already attached via `<recent_context_images>` in earlier
 * turns of a session so follow-up turns do not re-attach the same prior context image.
 */
export function extractRecentContextImageMessageIdsFromText(
  text: string,
  target: Set<string> = new Set(),
): Set<string> {
  if (!text) return target
  const re = /<context_image_source\b[^>]*\bmessage_id="([^"]+)"/g
  for (const match of text.matchAll(re)) {
    const id = match[1] ? unescapeXmlAttr(match[1]).trim() : ''
    if (id) target.add(id)
  }
  return target
}
