import { stripCapabilityLinks } from './capability-links.js'
import { replyRequest } from './lark-contact-request.js'

export function assertLarkApiResponseOk(res: unknown, action: string): void {
  if (!res || typeof res !== 'object') return
  const rec = res as { code?: unknown; msg?: unknown }
  if (typeof rec.code === 'number' && rec.code !== 0) {
    const msg =
      typeof rec.msg === 'string' && rec.msg.trim() ? stripCapabilityLinks(rec.msg.trim()) : `${action} failed`
    const err = new Error(msg) as Error & { code?: number; msg?: string }
    err.code = rec.code
    err.msg = msg
    throw err
  }
}

export interface LarkSdkErrorRecord {
  readonly code: string
  readonly count: number
  readonly lastAtMs: number
  readonly hint?: string
}

const KNOWN_ERROR_HINTS: Readonly<Record<string, string>> = {
  '41050':
    '通讯录权限范围不足（41050）：请在飞书开发者后台检查「通讯录权限范围」是否包含对应成员，或忽略非授权外部成员查询。',
  '99992402':
    '缺少应用自管理/字段权限（99992402）：如需自动同步应用简介，请开通 `application:application:self_manage` 权限。',
  '230002':
    '机器人不在目标群聊中（230002）：请确认机器人已被邀请进该群且未被移出。',
  '230006':
    '目标消息不存在或已撤回（230006）：无法对该消息执行引用回复或表情回应。',
  '230046': '该群仅允许群主或群管理员操作 Pin，请检查机器人的群管理权限（230046）。',
  '230047': '同一条消息的 Pin 操作触发限频，请稍后重试（230047）。',
  '230013':
    '成员不在该机器人应用的可用范围内（230013）：请联系管理员在飞书开发者后台「版本管理与发布 → 可用范围」中加入该成员或所在部门并发布版本。',
  '99991663':
    '租户凭证无效或已过期（99991663）：请检查 App ID / App Secret 是否正确及应用是否已发布。',
  '99991664':
    '应用凭证校验失败（99991664）：请核对飞书应用的 App ID 与 App Secret 配置。',
  '99991668':
    '用户授权令牌无效或已过期（99991668）：请在控制台重新完成飞书扫码授权。',
  '11232':
    '飞书接口触发限流（11232）：请降低短时间内的并发推送频率。',
  '99991400':
    '飞书接口调用频次超限（99991400）：稍后自动重试或降低轮询频率。',
  '99991403':
    '飞书接口触发限流（99991403）：稍后自动重试或降低请求频率。',
}

const LARK_RATE_LIMIT_CODES = new Set(['99991400', '99991403', '11232'])
const LARK_CARD_FALLBACK_CODES = new Set([
  '230025',
  '230028',
  '230099',
  '200072',
  '200621',
  '300301',
  '300309',
  '300317',
])
const LARK_CARD_FALLBACK_EXCLUDED_CODES = new Set([
  '230002',
  '230006',
  '230013',
  '41050',
  '99991663',
  '99991664',
  '99991668',
  '99991672',
])
const LARK_CARD_FALLBACK_MSG_RE =
  /(?:card|interactive)[\s\S]{0,60}(?:size|limit|exceed|too\s+large|invalid|schema|format|parse|render|content|fail|error|30\s*kb)|(?:content|message|body|payload|size|length)[\s\S]{0,40}(?:exceed(?:s|ed)?|limit|too\s+large|too\s+long|30\s*kb)|schema\s*(?:2\.0|error|invalid|validation)|卡片[\s\S]{0,30}(?:超限|过大|超长|格式|校验|失败|长度|解析)/i

export function explainLarkErrorCode(code: string | number | undefined): string | undefined {
  if (code === undefined || code === null) return undefined
  const key = String(code).trim()
  return KNOWN_ERROR_HINTS[key]
}

export function isLarkMessageRecalledError(err: unknown): boolean {
  if (err === undefined || err === null) return false
  const formatted = formatSdkLogArgs([err])
  return formatted.code === '230006'
}

function hasHttpStatus429(item: unknown): boolean {
  if (!item || typeof item !== 'object') return false
  const rec = item as Record<string, unknown>
  if (rec.status === 429 || rec.statusCode === 429) return true
  const response =
    rec.response && typeof rec.response === 'object'
      ? (rec.response as Record<string, unknown>)
      : undefined
  return response?.status === 429 || response?.statusCode === 429
}

// Only structured SDK responses establish rejection. Network error text is not a receipt.
export function isLarkApiRejection(err: unknown): boolean {
  const items = Array.isArray(err) ? err : [err]
  return items.some(item => {
    if (hasHttpStatus429(item)) return true
    const { code } = extractErrorMeta(item)
    if (!code || !/^[1-9]\d{3,9}$/.test(code)) return false
    // A bare Error.code can also be a socket error. Only recognizable IM
    // codes or explicit SDK response fields establish a business rejection.
    if (/^230\d{3}$/.test(code) || LARK_CARD_FALLBACK_CODES.has(code) || Object.hasOwn(KNOWN_ERROR_HINTS, code)) return true
    return item?.response?.data?.code != null || item?.data?.code != null || typeof item?.msg === 'string'
  })
}

/**
 * Returns true ONLY when the error represents an explicit Feishu/HTTP rate-limit
 * rejection (HTTP 429 or Feishu rate-limit codes 99991400 / 99991403 / 11232),
 * where the gateway definitively rejected the request without delivering a message.
 */
export function isLarkRateLimitError(err: unknown): boolean {
  if (err === undefined || err === null) return false
  const items = Array.isArray(err) ? err : [err]
  if (items.some(hasHttpStatus429)) return true
  const detail = describeLarkApiError(err)
  return Boolean(detail.code && LARK_RATE_LIMIT_CODES.has(detail.code))
}

/**
 * Returns true when sending an interactive card failed due to card payload size
 * overflow (e.g. >30KB) or card schema/content validation failure, making plain
 * `post` delivery a safe automatic fallback.
 */
export function isLarkCardFallbackError(err: unknown): boolean {
  if (err === undefined || err === null) return false
  if (isLarkMessageRecalledError(err) || isLarkRateLimitError(err)) return false
  const detail = describeLarkApiError(err)
  if (detail.code) {
    if (LARK_CARD_FALLBACK_EXCLUDED_CODES.has(detail.code)) return false
    if (LARK_CARD_FALLBACK_CODES.has(detail.code)) return true
  }
  return LARK_CARD_FALLBACK_MSG_RE.test(detail.message)
}

const REDACT_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]'],
  [/"?(?:app_secret|larkAppSecret|client_secret|tenant_access_token|user_access_token|refresh_token|access_token)"?\s*[:=]\s*"?[^",\s}]+"?/gi, '[REDACTED_SECRET]'],
  [/\b(?:t|u)-[A-Za-z0-9._-]{20,}\b/g, '[REDACTED_TOKEN]'],
]

function sanitizeText(input: string): string {
  let out = stripCapabilityLinks(input)
  for (const [pattern, replacement] of REDACT_PATTERNS) {
    out = out.replace(pattern, replacement)
  }
  return out.length > 400 ? `${out.slice(0, 400)}…` : out
}

function extractErrorMeta(arg: unknown): { readonly code?: string; readonly summary?: string } {
  if (!arg || typeof arg !== 'object') return {}
  const rec = arg as Record<string, unknown>
  const response = rec.response && typeof rec.response === 'object' ? (rec.response as Record<string, unknown>) : undefined
  const respData = response?.data && typeof response.data === 'object' ? (response.data as Record<string, unknown>) : undefined
  const data = rec.data && typeof rec.data === 'object' ? (rec.data as Record<string, unknown>) : undefined

  const rawCode = respData?.code ?? data?.code ?? rec.code
  const rawMsg = respData?.msg ?? data?.msg ?? rec.msg ?? rec.message
  const code =
    typeof rawCode === 'number' || (typeof rawCode === 'string' && /^\d{4,10}$/.test(rawCode.trim()))
      ? String(rawCode).trim()
      : undefined
  const summary = typeof rawMsg === 'string' && rawMsg.trim() ? rawMsg.trim() : undefined
  return {
    ...(code ? { code } : {}),
    ...(summary ? { summary } : {}),
  }
}

export interface LarkApiErrorDetail {
  readonly code?: string
  readonly message: string
  readonly hint?: string
}

export function describeLarkApiError(err: unknown): LarkApiErrorDetail {
  const items = Array.isArray(err) ? err : [err]
  let code: string | undefined
  let apiMessage: string | undefined
  let fallbackMessage: string | undefined

  for (const item of items) {
    if (item === undefined || item === null) continue
    if (typeof item === 'string') {
      const trimmed = item.trim()
      if (!trimmed) continue
      const match = /\bcode["':=\s]+(\d{4,10})\b/i.exec(trimmed)
      if (!code && match?.[1]) code = match[1]
      if (!fallbackMessage) fallbackMessage = trimmed
      continue
    }
    if (typeof item === 'object') {
      const meta = extractErrorMeta(item)
      if (!code && meta.code) code = meta.code
      if (!code && item instanceof Error) {
        const match = /\bcode["':=\s]+(\d{4,10})\b/i.exec(item.message)
        if (match?.[1]) code = match[1]
      }
      if (meta.summary) {
        const isGenericAxios = /^Request failed with status code \d+$/i.test(meta.summary)
        if (!isGenericAxios && !apiMessage) {
          apiMessage = meta.summary
        } else if (!fallbackMessage) {
          fallbackMessage = meta.summary
        }
      }
      if (item instanceof Error && item.message.trim() && !fallbackMessage) {
        fallbackMessage = item.message.trim()
      }
      continue
    }
    if (!fallbackMessage) fallbackMessage = String(item)
  }

  const message = sanitizeText(apiMessage ?? fallbackMessage ?? 'unknown error')
  const hint = explainLarkErrorCode(code)
  return {
    ...(code ? { code } : {}),
    message,
    ...(hint ? { hint } : {}),
  }
}

export function formatSdkLogArgs(args: readonly unknown[]): {
  readonly text: string
  readonly code?: string
} {
  const parts: string[] = []
  let detectedCode: string | undefined

  for (const item of args) {
    if (item === undefined || item === null) continue
    if (typeof item === 'string') {
      const codeMatch = /\bcode["':=\s]+(\d{4,10})\b/i.exec(item)
      if (!detectedCode && codeMatch?.[1]) detectedCode = codeMatch[1]
      parts.push(sanitizeText(item))
      continue
    }
    if (item instanceof Error) {
      const meta = extractErrorMeta(item)
      if (!detectedCode && meta.code) detectedCode = meta.code
      parts.push(sanitizeText(meta.summary ? `${item.message} (${meta.summary})` : item.message))
      continue
    }
    if (typeof item === 'object') {
      const meta = extractErrorMeta(item)
      if (!detectedCode && meta.code) detectedCode = meta.code
      if (meta.code || meta.summary) {
        parts.push(
          sanitizeText(
            `${meta.code ? `code=${meta.code} ` : ''}${meta.summary ?? ''}`.trim(),
          ),
        )
      } else {
        try {
          parts.push(sanitizeText(JSON.stringify(item)))
        } catch {
          parts.push('[Object]')
        }
      }
      continue
    }
    parts.push(String(item))
  }

  return {
    text: parts.filter(Boolean).join(' '),
    ...(detectedCode ? { code: detectedCode } : {}),
  }
}

export interface LarkSdkLoggerAdapter {
  error: (...msg: unknown[]) => void
  warn: (...msg: unknown[]) => void
  info: (...msg: unknown[]) => void
  debug: (...msg: unknown[]) => void
  trace: (...msg: unknown[]) => void
}

export function createLarkSdkLogger(options: {
  readonly botId: string
  readonly botName: string
  readonly emit: (level: 'info' | 'warn' | 'error', message: string) => void
  readonly onErrorCode?: (code: string, hint?: string) => void
}): LarkSdkLoggerAdapter {
  const handle = (level: 'info' | 'warn' | 'error', args: unknown[]) => {
    // The SDK can log nested Axios request bodies, including the recipient and private card.
    if (replyRequest.getStore()?.sensitive) {
      if (level !== 'info') options.emit('warn', '[sdk] 私密卡片请求异常，已隐藏详情')
      return
    }
    const formatted = formatSdkLogArgs(args)
    if (!formatted.text) return
    if (level === 'info') {
      // Only surface connection lifecycle events.
      if (/connected|reconnect|ready|ws/i.test(formatted.text)) {
        options.emit('info', `[sdk][bot=${options.botId}] ${formatted.text}`)
      }
      return
    }
    // Suppress noisy SDK warnings for subscribed-but-unhandled Feishu events
    // (e.g. "no im.message.reaction.created_v1 handle") that otherwise flood stderr.
    if (level === 'warn' && /\bno\s+[a-z0-9_.]+\s+handle\b/i.test(formatted.text)) {
      return
    }
    const hint = explainLarkErrorCode(formatted.code)
    if (formatted.code) {
      options.onErrorCode?.(formatted.code, hint)
    }
    // Suppress noisy optional-scope probe errors (e.g. 41050 / 99992402) from flooding error logs;
    // downgrade to warn with actionable Chinese hint instead.
    const effectiveLevel =
      level === 'error' && (formatted.code === '41050' || formatted.code === '99992402')
        ? 'warn'
        : level
    const prefix = `[sdk][bot=${options.botId}]`
    const suffix = hint ? ` | 排障建议: ${hint}` : ''
    options.emit(effectiveLevel, `${prefix} ${formatted.text}${suffix}`)
  }

  return {
    error: (...args) => handle('error', args),
    warn: (...args) => handle('warn', args),
    info: (...args) => handle('info', args),
    debug: () => {},
    trace: () => {},
  }
}
