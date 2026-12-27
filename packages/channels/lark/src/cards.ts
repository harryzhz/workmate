import { formatMarkdownForLarkCard } from './markdown.js'
import type { LarkReminderItem } from './proactive.js'
import { formatCardReplyFooterMarkdown, resolveReplyFooterParts } from './reply-footer.js'
import { trimInvisibleText } from './reply-text.js'
import { pageButton, type PageEntry } from './page-entry.js'
import type { ReplyFooterOptions } from './reply-footer.js'

export type LarkCardWidthMode = 'default' | 'compact' | 'fill'

/** Default fallback placeholder returned by Feishu message history APIs for Schema 2.0 interactive cards. */
export const FEISHU_CARD_FALLBACK_TEXT = '请升级至最新版本客户端，以查看内容'

function buildCardConfig(widthMode: LarkCardWidthMode): Record<string, unknown> {
  return {
    update_multi: true,
    width_mode: widthMode,
  }
}

export interface ReplyCardImage {
  readonly imgKey: string
  readonly alt?: string
  readonly mode?: 'fit_horizontal' | 'large' | 'medium' | 'small' | 'tiny'
}

export interface ReplyCardOptions extends ReplyFooterOptions {
  readonly title?: string
  readonly markdown: string
  readonly page?: PageEntry
  readonly template?: 'blue' | 'green' | 'orange' | 'red' | 'grey'
  readonly images?: readonly ReplyCardImage[]
}

function buildBodyElementsWithImages(
  markdown: string,
  images: readonly ReplyCardImage[] | undefined,
): Record<string, unknown>[] {
  const trimmed = trimInvisibleText(markdown)
  if (!images || images.length === 0) {
    const formatted = formatMarkdownForLarkCard(trimmed)
    return [{ tag: 'markdown', content: formatted || '(空回复)' }]
  }

  const usedIndices = new Set<number>()
  const elements: Record<string, unknown>[] = []
  const placeholderRegex = /!\[([^\]]*)\]\(img:(\d+)\)/g
  let cursor = 0
  let match: RegExpExecArray | null

  while ((match = placeholderRegex.exec(trimmed)) !== null) {
    const before = formatMarkdownForLarkCard(trimmed.slice(cursor, match.index))
    if (before) {
      elements.push({ tag: 'markdown', content: before })
    }
    const idx = Number(match[2])
    const img = images[idx]
    if (img) {
      usedIndices.add(idx)
      elements.push({
        tag: 'img',
        img_key: img.imgKey,
        alt: { tag: 'plain_text', content: match[1] || img.alt || '图片' },
        mode: img.mode ?? 'fit_horizontal',
      })
    }
    cursor = match.index + match[0].length
  }

  const tail = formatMarkdownForLarkCard(trimmed.slice(cursor))
  if (tail) {
    elements.push({ tag: 'markdown', content: tail })
  }

  images.forEach((img, idx) => {
    if (usedIndices.has(idx)) return
    elements.push({
      tag: 'img',
      img_key: img.imgKey,
      alt: { tag: 'plain_text', content: img.alt || '图片' },
      mode: img.mode ?? 'fit_horizontal',
    })
  })

  if (elements.length === 0) {
    elements.push({ tag: 'markdown', content: '(空回复)' })
  }
  return elements
}

export function buildReplyCard(options: ReplyCardOptions): Record<string, unknown> {
  const elements: Record<string, unknown>[] = buildBodyElementsWithImages(
    options.markdown,
    options.images,
  )

  if (options.page) elements.push(pageButton(options.page))
  const footerParts = resolveReplyFooterParts(options.page ? { ...options, sessionUrl: undefined } : options)
  if (footerParts) {
    elements.push({ tag: 'hr' })
    elements.push({
      tag: 'markdown',
      text_size: 'notation',
      content: formatCardReplyFooterMarkdown(footerParts),
    })
  }

  return {
    schema: '2.0',
    config: buildCardConfig('fill'),
    ...(options.title
      ? {
          header: {
            title: { tag: 'plain_text', content: options.title },
            template: options.template ?? 'blue',
          },
        }
      : {}),
    body: { elements },
  }
}

export type LarkApprovalDecision = 'allow_once' | 'allow_session' | 'reject'

export type LarkApprovalResolutionStatus =
  | 'allowed_once'
  | 'allowed_session'
  | 'rejected'
  | 'timed_out'
  | 'cancelled'

const BEARER_SECRET_RE = /\bBearer\s+[^\s"'`\\]+/gi
const JSON_SECRET_FIELD_RE =
  /((?<!\\)"(?:token|api[_-]?key|secret|password)"\s*:\s*)"(?:[^"\\]|\\[\s\S]|\\$)+(?:"|$)/gi
const ESCAPED_JSON_SECRET_FIELD_RE =
  /((?<!\\)(\\{1,8})"(?:token|api[_-]?key|secret|password)\2"\s*:\s*)\2"(?:(?!\2")[^\r\n])+(?:\2"|$)/gi
const QUOTED_SECRET_KV_RE =
  /\b((?:token|api[_-]?key|secret|password)\s*[=:]\s*)(?:("(?:[^"\\\r\n]|\\[^\r\n]|\\$)+(?:"|$))|('[^'\r\n]+(?:'|$))|((\\{1,8})"(?:(?!\5")[^\r\n])+(?:\5"|$)))/gi
const PLAIN_SECRET_KV_RE = /\b(?:token|api[_-]?key|secret|password)\s*[=:]\s*[^\s"'`&\\]+/gi
const SK_SECRET_RE = /\bsk-[A-Za-z0-9_-]{10,}\b/g
const EMAIL_PII_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}/g
const CN_MOBILE_PII_RE = /(?<!\d)1[3-9]\d{9}(?!\d)/g

/**
 * Redacts common credentials and PII while preserving leading/trailing whitespace,
 * quote delimiters, and escaped JSON quotes (`\"`).
 */
export function redactSecretsAndPiiPreservingWhitespace(raw: string): string {
  return raw
    .replace(BEARER_SECRET_RE, 'Bearer [REDACTED]')
    .replace(JSON_SECRET_FIELD_RE, '$1"[REDACTED_SECRET]"')
    .replace(ESCAPED_JSON_SECRET_FIELD_RE, '$1$2"[REDACTED_SECRET]$2"')
    .replace(
      QUOTED_SECRET_KV_RE,
      (_match, prefix: string, dbl?: string, sgl?: string, _esc?: string, escSlashes?: string) => {
        if (dbl) return `${prefix}"[REDACTED_SECRET]"`
        if (sgl) return `${prefix}'[REDACTED_SECRET]'`
        const bs = escSlashes ?? '\\'
        return `${prefix}${bs}"[REDACTED_SECRET]${bs}"`
      },
    )
    .replace(PLAIN_SECRET_KV_RE, '[REDACTED_SECRET]')
    .replace(SK_SECRET_RE, 'sk-[REDACTED]')
    .replace(EMAIL_PII_RE, '[已脱敏邮箱]')
    .replace(CN_MOBILE_PII_RE, '[已脱敏号码]')
}

export function redactSecretsAndPii(raw: string): string {
  return redactSecretsAndPiiPreservingWhitespace(raw).trim()
}

export function sanitizeApprovalReasonForCard(raw: string, maxLen = 360): string {
  const cleaned = redactSecretsAndPii(raw)
  if (!cleaned) return '请求执行高危或受控操作'
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned
}

export interface ApprovalCardOptions {
  readonly approvalId: string
  readonly toolName: string
  readonly reason: string
  readonly requesterName?: string
  readonly timeoutMinutes?: number
  readonly sessionUrl?: string
  /** When false, hides the "本会话允许" button so the caller must approve each action individually. */
  readonly allowSessionGrant?: boolean
}

export interface ApprovalStatusCardOptions {
  readonly toolName: string
  readonly reason: string
  readonly status: LarkApprovalResolutionStatus
  readonly operatorLabel?: string
  readonly resolvedAtText?: string
  readonly sessionUrl?: string
}

export function buildApprovalCard(options: ApprovalCardOptions): Record<string, unknown> {
  const safeReason = sanitizeApprovalReasonForCard(options.reason)
  const lines = [
    `**操作工具**：\`${options.toolName}\``,
    ...(options.requesterName ? [`**发起成员**：${options.requesterName}`] : []),
    `**操作说明**：${safeReason}`,
    ...(options.timeoutMinutes && options.timeoutMinutes > 0
      ? [`*未在 ${options.timeoutMinutes} 分钟内审批将默认自动拒绝（Fail-Closed）*`]
      : []),
  ]

  const actionColumns: Record<string, unknown>[] = [
    {
      tag: 'column',
      width: 'auto',
      elements: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '允许本次' },
          type: 'primary',
          value: {
            kind: 'dsh_approval',
            approvalId: options.approvalId,
            decision: 'allow_once',
          },
        },
      ],
    },
    ...(options.allowSessionGrant === false
      ? []
      : [
          {
            tag: 'column',
            width: 'auto',
            elements: [
              {
                tag: 'button',
                text: { tag: 'plain_text', content: '本会话允许' },
                type: 'default',
                value: {
                  kind: 'dsh_approval',
                  approvalId: options.approvalId,
                  decision: 'allow_session',
                },
              },
            ],
          },
        ]),
    {
      tag: 'column',
      width: 'auto',
      elements: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '拒绝' },
          type: 'danger',
          value: {
            kind: 'dsh_approval',
            approvalId: options.approvalId,
            decision: 'reject',
          },
        },
      ],
    },
  ]

  const elements: Record<string, unknown>[] = [
    {
      tag: 'markdown',
      content: lines.join('\n'),
    },
    {
      tag: 'column_set',
      flex_mode: 'none',
      columns: actionColumns,
    },
  ]

  if (options.sessionUrl) {
    elements.push({
      tag: 'markdown',
      content: `[在 WorkMate 查看上下文](${options.sessionUrl})`,
    })
  }

  return {
    schema: '2.0',
    config: buildCardConfig('default'),
    header: {
      title: { tag: 'plain_text', content: `需要高危操作审批 · ${options.toolName}` },
      template: 'orange',
    },
    body: { elements },
  }
}

export function buildApprovalStatusCard(options: ApprovalStatusCardOptions): Record<string, unknown> {
  const safeReason = sanitizeApprovalReasonForCard(options.reason)
  const meta: Record<
    LarkApprovalResolutionStatus,
    { readonly title: string; readonly template: 'green' | 'red' | 'grey'; readonly summary: string }
  > = {
    allowed_once: {
      title: `已允许本次 · ${options.toolName}`,
      template: 'green',
      summary: options.operatorLabel ? `已由 **${options.operatorLabel}** 批准本次执行` : '已批准本次执行',
    },
    allowed_session: {
      title: `本会话已放行 · ${options.toolName}`,
      template: 'green',
      summary: options.operatorLabel
        ? `已由 **${options.operatorLabel}** 批准本会话内同类操作免重复确认`
        : '已批准本会话内同类操作免重复确认',
    },
    rejected: {
      title: `已拒绝执行 · ${options.toolName}`,
      template: 'red',
      summary: options.operatorLabel ? `已由 **${options.operatorLabel}** 拒绝执行` : '已拒绝执行',
    },
    timed_out: {
      title: `审批超时已拒绝 · ${options.toolName}`,
      template: 'grey',
      summary: '超过等待时限未收到确认，已按安全默认策略自动拒绝（Fail-Closed）',
    },
    cancelled: {
      title: `审批已取消 · ${options.toolName}`,
      template: 'grey',
      summary: '当前对话轮次已结束或撤回，审批请求已关闭',
    },
  }
  const selected = meta[options.status]
  const lines = [
    `**操作工具**：\`${options.toolName}\``,
    `**操作说明**：${safeReason}`,
    `**处理结果**：${selected.summary}${options.resolvedAtText ? `（${options.resolvedAtText}）` : ''}`,
  ]
  const elements: Record<string, unknown>[] = [
    {
      tag: 'markdown',
      content: lines.join('\n'),
    },
  ]
  if (options.sessionUrl) {
    elements.push({
      tag: 'markdown',
      content: `[在 WorkMate 查看上下文](${options.sessionUrl})`,
    })
  }
  return {
    schema: '2.0',
    config: buildCardConfig('default'),
    header: {
      title: { tag: 'plain_text', content: selected.title },
      template: selected.template,
    },
    body: { elements },
  }
}

function formatReminderStakeholderLines(
  item: Pick<LarkReminderItem, 'mentions' | 'ccMentions'>,
): string[] {
  const lines: string[] = []
  if (item.mentions && item.mentions.length > 0) {
    lines.push(
      `**主负责人**：${item.mentions.map((m) => m.name || m.openId).join('、')}`,
    )
  }
  if (item.ccMentions && item.ccMentions.length > 0) {
    lines.push(
      `**抄送关注**：cc ${item.ccMentions.map((m) => m.name || m.openId).join('、')}`,
    )
  }
  return lines
}

export function buildReminderConfirmCard(
  item: Pick<LarkReminderItem, 'id' | 'title' | 'scheduledAt' | 'reason' | 'prompt' | 'mentions' | 'ccMentions'>,
  formattedTime: string,
): Record<string, unknown> {
  const detail = item.reason?.trim() || item.prompt.trim().slice(0, 160)
  return {
    schema: '2.0',
    config: buildCardConfig('default'),
    header: {
      title: { tag: 'plain_text', content: `待确认跟进提醒 · ${item.title}` },
      template: 'blue',
    },
    body: {
      elements: [
        {
          tag: 'markdown',
          content: [
            `**计划触发时间**：${formattedTime}`,
            ...formatReminderStakeholderLines(item),
            detail ? `**跟进说明**：${detail}` : '',
          ]
            .filter(Boolean)
            .join('\n'),
        },
        {
          tag: 'column_set',
          flex_mode: 'none',
          columns: [
            {
              tag: 'column',
              width: 'auto',
              elements: [
                {
                  tag: 'button',
                  text: { tag: 'plain_text', content: '确认添加' },
                  type: 'primary',
                  value: {
                    kind: 'lark_reminder_confirm',
                    reminderId: item.id,
                    decision: 'approve',
                  },
                },
              ],
            },
            {
              tag: 'column',
              width: 'auto',
              elements: [
                {
                  tag: 'button',
                  text: { tag: 'plain_text', content: '忽略' },
                  type: 'default',
                  value: {
                    kind: 'lark_reminder_confirm',
                    reminderId: item.id,
                    decision: 'reject',
                  },
                },
              ],
            },
          ],
        },
      ],
    },
  }
}

export function buildReminderNoticeCard(
  item: Pick<LarkReminderItem, 'id' | 'title' | 'mentions' | 'ccMentions'>,
  formattedTime: string,
): Record<string, unknown> {
  const stakeholderLines = formatReminderStakeholderLines(item)
  return {
    schema: '2.0',
    config: buildCardConfig('default'),
    header: {
      title: { tag: 'plain_text', content: `已创建跟进提醒 · ${item.title}` },
      template: 'grey',
    },
    body: {
      elements: [
        {
          tag: 'markdown',
          content: [
            `将于 **${formattedTime}** 自动跟进执行（触发后自动归档；若届时已完成将保持静默）。`,
            ...stakeholderLines,
          ].join('\n'),
        },
        {
          tag: 'column_set',
          flex_mode: 'none',
          columns: [
            {
              tag: 'column',
              width: 'auto',
              elements: [
                {
                  tag: 'button',
                  text: { tag: 'plain_text', content: '取消该提醒' },
                  type: 'default',
                  value: {
                    kind: 'lark_reminder_cancel',
                    reminderId: item.id,
                  },
                },
              ],
            },
          ],
        },
      ],
    },
  }
}

export function buildReminderStatusCard(
  title: string,
  markdown: string,
  template: 'green' | 'grey' = 'grey',
): Record<string, unknown> {
  return {
    schema: '2.0',
    config: buildCardConfig('default'),
    header: {
      title: { tag: 'plain_text', content: title },
      template,
    },
    body: {
      elements: [{ tag: 'markdown', content: markdown }],
    },
  }
}
