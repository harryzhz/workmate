import { STATUS_CODES } from 'node:http'
import { isPagePublic } from '@workmate/live/page-privacy'
import { asRecord, type JsonRecord } from '@workmate/runtime-shared-stdio'

const MAX_INPUT = 8192
const MAX_LAYERS = 6
const MAX_SUMMARY = 240
const HTTP_PREFIX = /^(?:(?:unexpected +)?(?:http(?:\/\d(?:\.\d)?)?|status(?: code)?|error|code) *[:=]? *)?([45]\d\d)\b[ :,-]*/i
const REQUEST_FIELDS = ['messages', 'input', 'inputs', 'prompt', 'instructions', 'tools', 'contents', 'role', 'content']
const REQUEST_LABEL = /(?<!\binvalid )(?<!\bbad )\brequest\s*[:：=]|\brequest[ _-]?(?:id|body|headers?|payload|data)\b|请求(?:体|正文|内容|参数|头|\s*[:：=])/i
const DIAGNOSTIC = /\b(?:response[ _-]?body|additional[ _-]?details|trace(?:[ _-]?id)?|stack(?:[ _-]?trace)?|headers?|payload|prompt|body|url|debug|diagnostics?)\s*[:：=]/i
const CREDENTIAL = /(?<![\w-])(?:[\w-]*(?:authorization|cookie|secret|password|api[ _-]?key|token(?![ _-]+(?:limit|usage|budget|count)))|credentials?|bearer|basic)(?![a-z0-9])|密钥|密码|令牌|凭据/i
const UNSAFE_TAIL = /[\r\n\u2028\u2029]|\\[rn]|https?:\/\/|\bat\s+\S+\s*\(|(?:^|\s)[\w-]+\s*=/i

// Identifiers are supplied by the provider. A valid-looking token is not necessarily a category.
const CATEGORIES = new Set([
  'badinput', 'badrequest', 'invalidinput', 'invalidargument', 'invalidparam', 'invalidparameter',
  'invalidrequest', 'invalidrequesterror', 'invalidapikey', 'unauthorized', 'unauthenticated',
  'permissiondenied', 'accessdenied', 'forbidden', 'notfound', 'modelnotfound', 'contextlengthexceeded',
  'contextwindowexceeded', 'ratelimit', 'ratelimiterror', 'ratelimitexceeded', 'modelaccounttpmratelimitexceeded',
  'toomanyrequests', 'resourceexhausted', 'insufficientquota', 'usagelimitexceeded', 'overloaded',
  'overloadederror', 'servererror', 'internalservererror', 'internal', 'unavailable', 'serviceunavailable',
  'badgateway', 'gatewaytimeout', 'timeout', 'networkerror', 'httpconnectionfailed', 'responsestreamdisconnected',
  'econnreset', 'etimedout', 'econnrefused', 'epipe', 'eaiagain', 'enotfound',
])

function category(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 48 || !/^[a-z]+(?:[_-][a-z]+)*$/i.test(value)) return undefined
  return CATEGORIES.has(value.toLowerCase().replace(/[_-]/g, '')) ? value : undefined
}

function httpStatus(value: unknown): string | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined
  return /^[45]\d\d$/.test(String(value)) ? String(value) : undefined
}

function collectMetadata(error: JsonRecord, statuses: Set<string>, categories: Set<string>): void {
  const info = asRecord(error.codexErrorInfo)
  const connection = asRecord(info?.httpConnectionFailed)
    ?? asRecord(info?.responseStreamConnectionFailed)
    ?? asRecord(info?.responseStreamDisconnected)
  for (const field of [error.status, error.statusCode, error.status_code, error.httpStatusCode, connection?.httpStatusCode, error.code]) {
    const status = httpStatus(field)
    if (status) statuses.add('HTTP ' + status)
  }
  for (const field of [error.code, error.type, error.status, error.codexErrorInfo]) {
    const kind = category(field)
    if (kind) categories.add(kind)
  }
}

function safeReason(text: string): string | undefined {
  let line = text
  for (const boundary of [UNSAFE_TAIL, REQUEST_LABEL, DIAGNOSTIC]) {
    const index = line.search(boundary)
    if (index >= 0) line = line.slice(0, index)
  }
  const credential = CREDENTIAL.exec(line)
  if (credential) {
    if (/\b(?:incorrect|invalid) api[ _-]?key\b/i.test(line)) return 'Invalid API key'
    const before = line.slice(0, credential.index)
    const after = line.slice(credential.index + credential[0].length)
    // In prose the value may precede the credential name. Only keep an earlier complete clause.
    line = /^\s*[:：=]/.test(after) ? before : before.match(/^.*[.!?。！？;；,，]/)?.[0] ?? ''
  }
  // A field path may contain array indices. Other object/array fragments are not prose.
  const prose = line.replace(/(?<=\w)\[\d{1,6}\]/g, '')
  if (!line || /[{}\[\]<>\\\p{Cc}\p{Cf}]|"[^"]+"\s*:/u.test(prose)) return undefined
  const words: string[] = []
  for (const word of line.split(/\s+/)) {
    if (!isPagePublic(word) || /^~?\/|\b(?:sk-|glpat-|eyJ[\w-]+\.|ya29\.)/.test(word)) break
    words.push(word)
  }
  const reason = words.join(' ').trim().replace(/[，,;；:：（(\s]+$/, '')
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

/** Collect classifications independently of which layer supplies the readable reason. */
export function summarizeTurnError(value: unknown, fallback = '运行时执行失败'): string {
  const statuses = new Set<string>()
  const categories = new Set<string>()

  function visit(value: unknown, depth: number): string | undefined {
    if (depth >= MAX_LAYERS || value == null) return undefined
    const error = asRecord(value)
    if (error) {
      if (REQUEST_FIELDS.some(field => Object.hasOwn(error, field))) return undefined
      collectMetadata(error, statuses, categories)
      const inner = visit(error.error, depth + 1)
      const message = visit(error.message, depth + 1)
      return inner ?? message
    }
    if (typeof value !== 'string') return undefined
    const text = value.slice(0, MAX_INPUT).trim().replace(/^(?:(?:upstream|api|server) )?error:\s*/i, '')
    const prefix = HTTP_PREFIX.exec(text)
    if (prefix) statuses.add('HTTP ' + prefix[1])
    let body = text.slice(prefix?.[0].length ?? 0)
    const phrase = prefix && STATUS_CODES[prefix[1]!]
    if (phrase && body.toLowerCase().startsWith(phrase.toLowerCase() + ':')) {
      body = body.slice(phrase.length + 1).replace(/^ +/, '')
    }
    const envelope = body.trimStart()
    if (envelope.startsWith('"') || envelope.startsWith('{')) {
      if (value.length > MAX_INPUT) return undefined
      return visit(parseEnvelope(envelope), depth + 1)
    }
    return safeReason(body)
  }

  const reason = visit(value, 0)
  const summary = [...statuses, ...categories, reason].filter(Boolean).join(' · ') || fallback
  if (summary.length <= MAX_SUMMARY) return summary
  return summary.slice(0, MAX_SUMMARY - 1).replace(/[\uD800-\uDBFF]$/, '') + '…'
}
