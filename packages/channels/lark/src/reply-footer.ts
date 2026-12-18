import { formatFooterTopicTitle } from './topic-title.js'
import type { LarkBotConfig } from './types.js'

export type ReplyFooterBotConfig = Pick<
  LarkBotConfig,
  'replyFooterEnabled' | 'replyFooterSignature' | 'replyFooterModel' | 'signature' | 'dshSessionLinkInCard'
> & {
  readonly replyFooterTopicTitle?: boolean
}

export interface ReplyFooterOptions {
  readonly bot: ReplyFooterBotConfig
  readonly topicTitle?: string
  readonly modelLabel?: string
  readonly sessionUrl?: string
}

export interface ReplyFooterParts {
  readonly textLabels: readonly string[]
  readonly sessionUrl?: string
}

const SESSION_TAKEOVER_LINK_TEXT = '在 WorkMate 接管会话'
const FOOTER_SEPARATOR = ' · '

function normalizeFooterLabel(raw: string | undefined): string {
  if (!raw) return ''
  return raw.replace(/\r?\n+/g, ' ').replace(/\s{2,}/g, ' ').trim()
}

function escapeCardFontContent(text: string): string {
  return text.replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * Resolves the effective reply footer items shared by both interactive Card 2.0
 * and rich-text (`post`) replies. Returns `undefined` when nothing should be rendered.
 */
export function resolveReplyFooterParts(options: ReplyFooterOptions): ReplyFooterParts | undefined {
  const textLabels: string[] = []
  if (options.bot.replyFooterTopicTitle !== false && options.topicTitle?.trim()) {
    const topicLabel = formatFooterTopicTitle(options.topicTitle)
    if (topicLabel) {
      textLabels.push(`📌 ${topicLabel}`)
    }
  }
  if (options.bot.replyFooterEnabled) {
    const signature = normalizeFooterLabel(options.bot.signature)
    if (options.bot.replyFooterSignature && signature) {
      textLabels.push(signature)
    }
    const modelLabel = normalizeFooterLabel(options.modelLabel)
    if (options.bot.replyFooterModel && modelLabel) {
      textLabels.push(modelLabel)
    }
  }
  const sessionUrl =
    options.bot.dshSessionLinkInCard && options.sessionUrl?.trim()
      ? options.sessionUrl.trim()
      : undefined
  if (textLabels.length === 0 && !sessionUrl) return undefined
  return {
    textLabels,
    ...(sessionUrl ? { sessionUrl } : {}),
  }
}

/**
 * Formats muted grey Card 2.0 footer markdown (`text_size: "notation"`).
 * Plain labels (and the separator before the link) are wrapped in `<font color='grey'>`,
 * while the takeover link stays outside `<font>` so it keeps Feishu's clickable link style.
 */
export function formatCardReplyFooterMarkdown(parts: ReplyFooterParts): string {
  const linkMd = parts.sessionUrl ? `[${SESSION_TAKEOVER_LINK_TEXT}](${parts.sessionUrl})` : ''
  if (parts.textLabels.length === 0) return linkMd
  const plainText = escapeCardFontContent(parts.textLabels.join(FOOTER_SEPARATOR))
  if (!linkMd) return `<font color='grey'>${plainText}</font>`
  return `<font color='grey'>${plainText}${FOOTER_SEPARATOR}</font>${linkMd}`
}

/**
 * Formats muted grey rich-text (`post` `md` tag) footer markdown.
 * Feishu `post` does not support `<font>` or text color styles; a Markdown blockquote (`> `)
 * is the only native `post` syntax rendered in muted grey text without leaking raw HTML.
 */
export function formatPostReplyFooterMarkdown(parts: ReplyFooterParts): string {
  const items = [...parts.textLabels]
  if (parts.sessionUrl) {
    items.push(`[${SESSION_TAKEOVER_LINK_TEXT}](${parts.sessionUrl})`)
  }
  return `> ${items.join(FOOTER_SEPARATOR)}`
}
