import { parseLarkMessageContent } from './message-parser.js'
import { cleanHistoryBlocks, cleanHistoryText } from './outbound-card-content.js'

const textKeys = new Set(['title', 'subtitle', 'text', 'content'])

/** Keep the SDK's field boundaries until the complete bot reply has been projected. */
function botHistoryBody(raw: string): { rawContent: string; text?: string } {
  if (!/[`~]|\\u00(?:60|7e)/i.test(raw)) return { rawContent: raw }
  const fields: { node: Record<string, unknown>; key: string; text: string }[] = []
  let changed = false
  let body: unknown
  try {
    body = JSON.parse(raw, function (key, value: unknown) {
      if (typeof value !== 'string') return value
      if (textKeys.has(key)) {
        fields.push({ node: this, key, text: value })
        return value
      }
      const projected = cleanHistoryText(value)
      if (projected !== value) changed = true
      return projected
    })
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    return { rawContent: cleanHistoryText(raw) }
  }

  const blocks = fields.map(field => field.text)
  const visible = cleanHistoryBlocks(blocks)
  if (visible === blocks) return { rawContent: changed ? JSON.stringify(body) : raw }

  // A cross-field fence yields one public answer. Preserve the JSON structure,
  // but don't rely on the SDK displaying whichever field received that answer.
  for (const [i, { node, key }] of fields.entries()) node[key] = visible[i] ?? ''
  return { rawContent: JSON.stringify(body), text: visible[0] }
}

export function historyContent(msgType: string, content: string, senderType: 'bot' | 'user') {
  const { rawContent, text } = senderType === 'bot' ? botHistoryBody(content) : { rawContent: content }
  return { rawContent, text: text ?? parseLarkMessageContent(msgType, rawContent).text }
}
