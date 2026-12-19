import type { LarkHistoryMessage, LarkReminderOrigin } from '@workmate/channel-lark'

export const REMINDER_RECENT_SNAPSHOT_LIMIT = 6
export const REMINDER_RECENT_SNAPSHOT_TIMEOUT_MS = 5_000
export const REMINDER_RECENT_SNAPSHOT_MAX_ITEM_CHARS = 280
export const REMINDER_RECENT_SNAPSHOT_MAX_TOTAL_CHARS = 1_800

export type ReminderRecentMessagesFetcher = (
  botId: string,
  options: {
    readonly chatId: string
    readonly threadId?: string
    readonly limit?: number
  },
) => Promise<readonly LarkHistoryMessage[]>

const SNAPSHOT_OPEN_TAG = '<recent_thread_snapshot>'
const SNAPSHOT_CLOSE_TAG = '</recent_thread_snapshot>'
const SNAPSHOT_GUIDANCE =
  '以下为触发瞬间预拉取的最近消息快照（含同伴卡片正文）；若目标事项已明确闭环，可直接调用 `workmate silence` 静默归档，无需重复翻查历史。'

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g
const CN_MOBILE_RE = /(?<!\d)(?:\+?86[-\s]?)?1[3-9]\d{9}(?!\d)/g

function sanitizeSnapshotText(raw: string): string {
  return raw
    .replace(EMAIL_RE, '[已脱敏邮箱]')
    .replace(CN_MOBILE_RE, '[已脱敏号码]')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, ' / ')
    .replace(/\n/g, ' ')
    .trim()
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  if (maxChars <= 1) return text.slice(0, Math.max(0, maxChars))
  return `${text.slice(0, maxChars - 1).trimEnd()}…`
}

function formatMessageTimeShort(createTimeMs: number): string {
  if (!Number.isFinite(createTimeMs) || createTimeMs <= 0) return ''
  const d = new Date(createTimeMs)
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  return `${mm}-${dd} ${hh}:${mi}`
}

function formatSenderLabel(msg: LarkHistoryMessage): string {
  const roleTag = msg.senderType === 'bot' ? 'Bot' : '成员'
  const rawName = msg.senderName?.trim()
  if (rawName) {
    return `${sanitizeSnapshotText(rawName)}(${roleTag})`
  }
  return roleTag
}

/**
 * Pure formatter that condenses up to 6 recent group/thread messages (including
 * backfilled Schema 2.0 interactive card markdown) into a bounded `<recent_thread_snapshot>`
 * block (<=280 chars per item, <=1,800 chars total, PII-redacted).
 */
export function formatReminderRecentSnapshot(
  messages: readonly LarkHistoryMessage[],
  options?: {
    readonly maxMessages?: number
    readonly maxItemChars?: number
    readonly maxTotalChars?: number
  },
): string | undefined {
  if (!messages || messages.length === 0) return undefined
  const maxMessages = Math.max(1, options?.maxMessages ?? REMINDER_RECENT_SNAPSHOT_LIMIT)
  const maxItemChars = Math.max(20, options?.maxItemChars ?? REMINDER_RECENT_SNAPSHOT_MAX_ITEM_CHARS)
  const maxTotalChars = Math.max(200, options?.maxTotalChars ?? REMINDER_RECENT_SNAPSHOT_MAX_TOTAL_CHARS)

  const recent = messages.slice(-maxMessages)
  const formattedLines: string[] = []
  for (const msg of recent) {
    const cleanText = sanitizeSnapshotText(msg.text || '')
    if (!cleanText) continue
    const clippedBody = truncateText(cleanText, maxItemChars)
    const timeStr = formatMessageTimeShort(msg.createTimeMs)
    const sender = formatSenderLabel(msg)
    const prefix = timeStr ? `[${timeStr}] ${sender}` : `[${sender}]`
    formattedLines.push(`- ${prefix}: ${clippedBody}`)
  }

  if (formattedLines.length === 0) return undefined

  const header = `${SNAPSHOT_OPEN_TAG}\n${SNAPSHOT_GUIDANCE}\n`
  const footer = `\n${SNAPSHOT_CLOSE_TAG}`
  const bodyBudget = maxTotalChars - header.length - footer.length
  if (bodyBudget <= 0) return undefined

  // Prefer keeping the newest messages when trimming to fit `maxTotalChars`.
  const keptReversed: string[] = []
  let usedChars = 0
  for (let i = formattedLines.length - 1; i >= 0; i -= 1) {
    const line = formattedLines[i]!
    const sepLen = keptReversed.length > 0 ? 1 : 0
    if (usedChars + sepLen + line.length <= bodyBudget) {
      keptReversed.push(line)
      usedChars += sepLen + line.length
    } else if (keptReversed.length === 0) {
      keptReversed.push(truncateText(line, bodyBudget))
      break
    } else {
      break
    }
  }

  if (keptReversed.length === 0) return undefined
  keptReversed.reverse()
  return `${header}${keptReversed.join('\n')}${footer}`
}

/**
 * Best-effort fetches up to 6 recent group/thread messages with a strict timeout.
 * Never throws or blocks reminder execution when transport is offline, slow, or errors.
 */
export async function fetchReminderRecentSnapshot(
  fetcher: ReminderRecentMessagesFetcher | undefined,
  botId: string,
  origin: LarkReminderOrigin,
  options?: {
    readonly timeoutMs?: number
    readonly limit?: number
  },
): Promise<string | undefined> {
  if (!fetcher) return undefined
  if (origin.chatType !== 'group') return undefined
  const chatId = origin.chatId?.trim()
  if (!chatId) return undefined

  const timeoutMs = Math.max(50, options?.timeoutMs ?? REMINDER_RECENT_SNAPSHOT_TIMEOUT_MS)
  const limit = Math.max(1, options?.limit ?? REMINDER_RECENT_SNAPSHOT_LIMIT)
  const threadId = origin.replyToMessageId?.trim() || undefined

  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const messages = await Promise.race<readonly LarkHistoryMessage[] | undefined>([
      Promise.resolve()
        .then(() =>
          fetcher(botId, {
            chatId,
            ...(threadId ? { threadId } : {}),
            limit,
          }),
        )
        .catch(() => undefined),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs)
        timer.unref?.()
      }),
    ])
    if (!messages || messages.length === 0) return undefined
    return formatReminderRecentSnapshot(messages, { maxMessages: limit })
  } catch {
    return undefined
  } finally {
    if (timer) clearTimeout(timer)
  }
}
