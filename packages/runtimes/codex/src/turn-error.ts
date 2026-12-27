import { STATUS_CODES } from 'node:http'
import { isPagePublic } from '@workmate/live/page-privacy'
import { asRecord, type JsonRecord } from '@workmate/runtime-shared-stdio'

const MAX_INPUT = 8192
const MAX_LAYERS = 6
const MAX_SUMMARY = 240
const HTTP_PREFIX = /^(?:(?:unexpected +)?(?:http(?:\/\d(?:\.\d)?)?|status(?: code)?|error|code) *[:=]? *)?([45]\d\d)\b[ :,-]*/i
const DIAGNOSTIC = /(?:^|[,;])\s*request\s*:|\b(?:request[ _-]?(?:id|body|headers?)|response[ _-]?body|additionalDetails|trace(?:[ _-]?id)?|stack(?:trace)?|headers?|payload|prompt|body|url|debug|diagnostics?)\s*[:=]/i
const CREDENTIAL = /(?<![\w-])[\w-]*(?:authorization|cookie|secret|token|password|api[ _-]?key)\s*[:=]|\b(?:bearer|basic)\s+|(?:^|\s)[\w-]+\s*=/i
const UNSAFE_TAIL = /[\r\n\u2028\u2029]|\\[rn]|https?:\/\/|\bat\s+\S+\s*\(/i

function httpStatus(value: unknown): string | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined
  return /^[45]\d\d$/.test(String(value)) ? String(value) : undefined
}

function category(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9_-]{0,47}$/i.test(value)) return undefined
  if (/^(?:ok|success|completed|failed|error|unknown)$/i.test(value)) return undefined
  if (/^(?:sk-|glpat-|secret[_-]|trace[_-]|request[_-]?id)/i.test(value)) return undefined
  return isPagePublic(value) ? value : undefined
}

function readStatus(error: JsonRecord): string | undefined {
  const info = asRecord(error.codexErrorInfo)
  const connection = asRecord(info?.httpConnectionFailed)
    ?? asRecord(info?.responseStreamConnectionFailed)
    ?? asRecord(info?.responseStreamDisconnected)
  return httpStatus(error.status) ?? httpStatus(error.statusCode) ?? httpStatus(error.status_code)
    ?? httpStatus(error.httpStatusCode) ?? httpStatus(connection?.httpStatusCode) ?? httpStatus(error.code)
}

function safeReason(text: string): string | undefined {
  // A line can end in request metadata even when the provider omitted a newline.
  let line = text
  for (const boundary of [UNSAFE_TAIL, DIAGNOSTIC, CREDENTIAL]) {
    const index = line.search(boundary)
    if (index >= 0) line = line.slice(0, index)
  }
  if (!line || /[{}\[\]<>\\\p{Cc}\p{Cf}]|"[^"]+"\s*:/u.test(line)) return undefined
  const words: string[] = []
  for (const word of line.split(/\s+/)) {
    if (!isPagePublic(word) || /^~?\/|\b(?:sk-|glpat-|eyJ[\w-]+\.|ya29\.)/.test(word)) break
    words.push(word)
  }
  const reason = words.join(' ').trim().replace(/[,;:\s]+$/, '')
  return reason && isPagePublic(reason) ? reason : undefined
}

function parseEnvelope(text: string): unknown {
  // Some transports append the request URL and trace ID after the JSON object.
  const end = text.lastIndexOf('}')
  try {
    return JSON.parse(text.startsWith('{') && end >= 0 ? text.slice(0, end + 1) : text)
  } catch {
    // Malformed envelopes are untrusted. Keep only already extracted metadata.
    return undefined
  }
}

/** Follow only the error/message chain, never stringify the diagnostic payload. */
export function summarizeTurnError(value: unknown, fallback = '运行时执行失败'): string {
  let status: string | undefined
  let kind: string | undefined
  let reason: string | undefined
  for (let depth = 0; depth < MAX_LAYERS; depth++) {
    const error = asRecord(value)
    if (error) {
      status ??= readStatus(error)
      kind = category(error.code) ?? category(error.type) ?? category(error.status)
        ?? category(error.codexErrorInfo) ?? kind
      const nested = asRecord(error.error)
      value = nested?.error != null || nested?.message != null ? nested : error.message ?? error.error
      continue
    }
    if (typeof value !== 'string') break
    const text = value.slice(0, MAX_INPUT).trim().replace(/^(?:(?:upstream|api|server) )?error:\s*/i, '')
    const prefix = HTTP_PREFIX.exec(text)
    status ??= prefix?.[1]
    let body = text.slice(prefix?.[0].length ?? 0)
    // Only unwrap a standard HTTP reason phrase. A request dump may also contain a "message".
    const phrase = prefix && STATUS_CODES[prefix[1]!]
    if (phrase && body.toLowerCase().startsWith(phrase.toLowerCase() + ':')) {
      body = body.slice(phrase.length + 1).replace(/^ +/, '')
    }
    const envelope = body.trimStart()
    if (envelope.startsWith('"') || envelope.startsWith('{')) {
      if (value.length > MAX_INPUT) break
      value = parseEnvelope(envelope)
      continue
    }
    reason = safeReason(body)
    break
  }

  const summary = [status && 'HTTP ' + status, kind, reason].filter(Boolean).join(' · ') || fallback
  if (summary.length <= MAX_SUMMARY) return summary
  return summary.slice(0, MAX_SUMMARY - 1).replace(/[\uD800-\uDBFF]$/, '') + '…'
}
