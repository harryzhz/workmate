import type { InboundLarkMessage, LarkHistoryMessage } from './types.js'
import type { PeerArtifactKind, PeerArtifactRef } from './peer-collab-types.js'

const ARTIFACT_LABELS: Readonly<Record<PeerArtifactKind, string>> = {
  doc: '文档',
  pr: 'PR',
  branch: '分支',
  file: '附件',
  url: '链接',
  issue: '工单',
}

const POLITE_CLOSING_TOKEN =
  '(?:收到|好的|好哒|好呀|明白|了解了?|知道了?|同意|赞同|认可|没问题|可以|辛苦了?|多谢|谢谢|感谢(?:同步)?|\\+1|ok|okay|ack|lgtm|done|thanks|thx|got it|sounds good|looks good)'
const PURE_POLITE_CLOSING_RE = new RegExp(
  `^${POLITE_CLOSING_TOKEN}(?:[\\s,，、!！。.~～👍👌🎉🙏✅]+${POLITE_CLOSING_TOKEN})*[\\s!！。.~～👍👌🎉🙏✅]*$`,
  'i',
)

const URL_OR_REF_RE = /https?:\/\/|\b(?:pr|mr|branch|commit|issue)\b|#[0-9]+/i
const QUESTION_MARK_RE = /[?？]/

/**
 * Deterministic zero-LLM filter for pure polite acknowledgments / closings from
 * peer bots (e.g. "收到", "同意", "辛苦了", "LGTM") so peer-collab loops never
 * spin even when Smart Triage is disabled.
 */
export function isPurePoliteClosingText(
  rawText: string,
  options: { readonly hasImages?: boolean } = {},
): boolean {
  if (options.hasImages) return false
  const cleaned = rawText
    .replace(/<at\b[^>]*>[\s\S]*?<\/at>/gi, ' ')
    .replace(/@_user_\d+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return true
  if (cleaned.length > 32) return false
  if (QUESTION_MARK_RE.test(cleaned) || URL_OR_REF_RE.test(cleaned)) return false
  return PURE_POLITE_CLOSING_RE.test(cleaned)
}

/**
 * Counts prior collapsed bot speaker turns in a thread since the most recent
 * human (`senderType === 'user'`) message.
 *
 * Consecutive messages from the same bot (e.g. CoT bubble + reply card + file
 * attachment + plain-text `@peer` handoff) collapse into a single speaker turn,
 * so a multi-message turn never consumes multiple hops prematurely.
 *
 * Returns `0` for the first bot-to-bot handoff after a human turn, `1` for the
 * second, and so on — matching `evaluateBotDirectMention`'s `hopCount < maxHops`.
 */
export function countPriorPeerCollabHops(
  messages: readonly Pick<
    LarkHistoryMessage,
    'messageId' | 'senderType' | 'senderOpenId' | 'msgType'
  >[],
  options: {
    readonly currentMessageId: string
    readonly currentSenderOpenId?: string
    readonly allowedPeerOpenIds: ReadonlySet<string>
    readonly selfBotOpenId?: string
  },
): number {
  const participantIds = new Set<string>(options.allowedPeerOpenIds)
  if (options.selfBotOpenId?.trim()) participantIds.add(options.selfBotOpenId.trim())
  if (options.currentSenderOpenId?.trim()) participantIds.add(options.currentSenderOpenId.trim())

  let lastHumanIdx = -1
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.senderType === 'user') {
      lastHumanIdx = i
      break
    }
  }

  const tail = messages.slice(lastHumanIdx + 1)
  const speakerRuns: string[] = []
  let sawCurrent = false

  for (const item of tail) {
    if (item.messageId === options.currentMessageId) {
      sawCurrent = true
    }
    if (item.senderType !== 'bot') continue
    if (item.msgType === 'file' || item.msgType === 'image' || item.msgType === 'sticker') {
      continue
    }
    const senderId = item.senderOpenId?.trim()
    if (!senderId || !participantIds.has(senderId)) continue
    if (speakerRuns[speakerRuns.length - 1] !== senderId) {
      speakerRuns.push(senderId)
    }
  }

  if (!sawCurrent && options.currentSenderOpenId?.trim()) {
    const curSender = options.currentSenderOpenId.trim()
    if (speakerRuns[speakerRuns.length - 1] !== curSender) {
      speakerRuns.push(curSender)
    }
  }

  return Math.max(0, speakerRuns.length - 1)
}

/**
 * Resolves the most recent human participant in a thread from the current bot's
 * own Feishu app perspective (safe against cross-app `open_id` isolation).
 */
export function findLastHumanSenderInHistory(
  messages: readonly Pick<LarkHistoryMessage, 'senderType' | 'senderOpenId' | 'senderName'>[],
): { readonly openId: string; readonly name?: string } | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const item = messages[i]
    if (!item || item.senderType !== 'user') continue
    const openId = item.senderOpenId?.trim()
    if (!openId) continue
    const name = item.senderName?.trim()
    return { openId, ...(name && name !== openId ? { name } : {}) }
  }
  return undefined
}

/**
 * Formats a clean native Feishu `text` handoff message (`<at user_id="...">`)
 * guaranteed to populate `event.message.mentions` for cross-host peer bots.
 */
export function formatFeishuHandoffMessageText(input: {
  readonly targetOpenId: string
  readonly targetName?: string
  readonly summary: string
  readonly artifacts?: readonly PeerArtifactRef[]
}): string {
  const cleanTargetId = input.targetOpenId.trim()
  const cleanTargetName = input.targetName?.trim() || ''
  const atTag = `<at user_id="${cleanTargetId}">${cleanTargetName}</at>`
  const summary = input.summary.trim()
  const lines: string[] = [summary ? `${atTag} ${summary}` : atTag]

  for (const ref of input.artifacts ?? []) {
    const value = ref.value.trim()
    if (!value) continue
    const label = ref.label?.trim() || ARTIFACT_LABELS[ref.kind] || ref.kind
    lines.push(`• ${label}：${value}`)
  }

  return lines.join('\n')
}

/**
 * True when a human sends a bare `/cancel` inside a group thread (no `@mention`),
 * used as an emergency all-stop broadcast for collaboration threads.
 */
export function isBareCollabCancelMessage(
  msg: Pick<InboundLarkMessage, 'chatType' | 'senderType' | 'mentions' | 'text' | 'rootId' | 'threadId'>,
): boolean {
  if (msg.chatType !== 'group' || msg.senderType !== 'user') return false
  if (!msg.rootId && !msg.threadId) return false
  if (msg.mentions.length > 0) return false
  return /^\/cancel$/i.test(msg.text.trim())
}
