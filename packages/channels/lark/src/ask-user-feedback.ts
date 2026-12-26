import { matchClosingFence, matchOpeningFence, type OpenFenceInfo } from './markdown-fence.js'
import { normalizeReplyText } from './reply-text.js'

export const ASK_USER_DELIVERY_NOTICE = {
  failed: '提问卡片发送失败，请在 WorkMate 控制台回复。',
  unconfirmed: '提问卡片未确认送达，请在 WorkMate 控制台回复。',
} as const

/** Only standalone system lines are replaceable. Keep examples, quotes and other prose verbatim. */
export function reconcileAskUserNotice(
  body: string,
  notice: string | undefined,
  phase: 'intermediate' | 'final',
): { text: string; includesNotice: boolean } {
  const lines: string[] = []
  let fence: OpenFenceInfo | undefined
  let found = false
  for (const line of body.split('\n')) {
    if (fence) {
      if (matchClosingFence(line, fence)) fence = undefined
    } else {
      fence = matchOpeningFence(line)
      const text = line.trimEnd()
      if (text === ASK_USER_DELIVERY_NOTICE.failed || text === ASK_USER_DELIVERY_NOTICE.unconfirmed) {
        found = true
        if (lines.at(-1)?.trim() === '') lines.pop()
        continue
      }
    }
    lines.push(line)
  }
  const content = found ? normalizeReplyText(lines.join('\n'), { allowSilentSentinel: true }) : body
  if (!notice || (!found && phase === 'intermediate')) return { text: content, includesNotice: false }
  return { text: content ? `${content}\n\n${notice}` : notice, includesNotice: true }
}
