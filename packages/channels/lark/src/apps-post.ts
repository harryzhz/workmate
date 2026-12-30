import { randomBytes } from 'node:crypto'
import { publicReply } from '@workmate/apps'
import { buildReplyCard, redactSecretsAndPiiPreservingWhitespace } from './cards.js'
import { stripCapabilityLinks } from './capability-links.js'
import type { AppsEntry } from './apps-entry.js'
import type { ReplyFooterOptions } from './reply-footer.js'
import { buildReplyPost, DEFAULT_LARK_POST_CHUNK_MAX_BYTES, splitLarkPostMarkdownChunks } from './markdown.js'

// Strip private fields before splitting. A credential may straddle a post boundary.
export function appsReplyText(raw: string) {
  const visible = stripCapabilityLinks(publicReply(raw))
  return redactSecretsAndPiiPreservingWhitespace(visible)
    .replace(/\bsession[_-]?id\s*["']?\s*[:=]\s*["']?[^\s"'&`]+/gi, '[已隐藏]')
    .replace(/(?:\/(?:Users|home)\/|[a-z]:\\Users\\)[^\s"'<>\x60]+/gi, '[路径已隐藏]')
    .replace(/\b(?:cli|ou|oc|om|on|omt)_[a-zA-Z0-9_-]{8,}\b/g, '[标识已隐藏]')
}

export function appsFooter({ bot, topicTitle, modelLabel }: ReplyFooterOptions): ReplyFooterOptions {
  return {
    bot: { ...bot, signature: appsReplyText(bot.signature ?? ''), dshSessionLinkInCard: false },
    topicTitle: topicTitle && appsReplyText(topicTitle),
    modelLabel: modelLabel && appsReplyText(modelLabel),
  }
}

interface AppsPart {
  markdown: string
  card?: Record<string, unknown>
  post?: Record<string, unknown>
}

// Count the serialized payload including native controls, escapes, emoji and footer.
// Splitting an unsent suffix must not move its footer onto an earlier segment.
export function appsReplyParts(text: string, footer: ReplyFooterOptions, useCard: boolean, apps?: AppsEntry,
  mode?: 'preview') {
  const parts: AppsPart[] = []
  const tail = appsFooter(footer)
  const body = { bot: { ...tail.bot, replyFooterEnabled: false, replyFooterTopicTitle: false } }
  function append(markdown: string, last: boolean) {
    const options = last ? { markdown, ...tail, apps } : { markdown, ...body }
    const payload = useCard ? buildReplyCard(options) : buildReplyPost(options)
    if (mode === 'preview' && useCard) {
      // A unique element ID distinguishes otherwise identical segments when a
      // send times out and only the original platform message is available.
      const card = payload as { config: Record<string, unknown>; body: { elements: Record<string, unknown>[] } }
      card.config.enable_forward = false
      card.body.elements[0]!.element_id = 'p' + randomBytes(9).toString('hex')
    }
    const bytes = Buffer.byteLength(JSON.stringify(payload))
    if (bytes <= DEFAULT_LARK_POST_CHUNK_MAX_BYTES) {
      parts.push(useCard ? { markdown, card: payload } : { markdown, post: payload })
      return
    }
    const chunks = splitLarkPostMarkdownChunks(markdown, Math.floor(Buffer.byteLength(markdown) / 2))
    if (chunks.length < 2) throw Error('Apps 回复超过投递上限')
    chunks.forEach((chunk, i) => append(chunk, last && i === chunks.length - 1))
  }
  const chunks = splitLarkPostMarkdownChunks(text)
  chunks.forEach((chunk, i) => append(chunk, i === chunks.length - 1))
  return parts
}
