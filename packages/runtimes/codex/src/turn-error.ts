import { STATUS_CODES } from 'node:http'
import { matchErrorSignal, matchLeadingErrorSignal, type ErrorSignal } from '@workmate/errors'
import { isPagePublic } from '@workmate/live/page-privacy'
import { asRecord, type JsonRecord } from '@workmate/runtime-shared-stdio'

const MAX_INPUT = 8192
const MAX_LAYERS = 6
const MAX_SUMMARY = 240
const HTTP_PREFIX = /^(?:(?:(?:unexpected|request +failed +with) +)?(?:http(?:\/\d(?:\.\d)?)?|status(?: code)?|error|code) *[:=]? *)?([45]\d\d)\b[ :,-]*/i
const REQUEST_FIELDS = ['messages', 'input', 'inputs', 'prompt', 'instructions', 'tools', 'contents', 'role', 'content']
const REQUEST_LABEL = /(?<!\binvalid )(?<!\bbad )\brequest\s*[:：=]|\brequest[ _-]?(?:id|body|headers?|payload|data)\b|请求(?:体|正文|内容|参数|头|\s*[:：=])/i
const DIAGNOSTIC = /\b(?:response[ _-]?body|additional[ _-]?details|trace(?:[ _-]?id)?|stack(?:[ _-]?trace)?|headers?|payload|prompt|body|url|debug|diagnostics?)\s*[:：=]/i
const CREDENTIAL = /(?<![\w-])(?:[\w-]*(?:authorization|cookie|secret|password|api[ _-]?key|token(?![ _-]+(?:limit|usage|budget|count)))|credentials?|bearer|basic)(?![a-z0-9])|密钥|密码|令牌|凭据/i
const UNSAFE_TAIL = /[\r\n\u2028\u2029]|\\[rn]|https?:\/\/|\bat\s+\S+\s*\(|(?:^|\s)(?!(?:status|code|error)\s*= *[45]\d\d\b)[\w-]+\s*=/i

// Strip only known provider introductions before looking for a leading error in sensitive prose.
const ERROR_INTRO = /^(?:(?:upstream|server|provider|api)(?: (?:request|response))?(?: (?:returned|reported|received|responded with))?[: ]+|received (?=(?:http|status)\b)|(?:auth(?:entication)?|request) failed: *)/i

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

function leadingCategory(text: string): string | undefined {
  const prefix = /^[a-z]+(?:[ _-][a-z]+){0,3}/i.exec(text)?.[0]
  if (!prefix) return undefined
  const words = prefix.split(' ')
  while (words.length) {
    if (category(words.join(''))) return words.join(' ')
    words.pop()
  }
  return undefined
}

interface ErrorText {
  readonly reason?: string
  readonly signal?: ErrorSignal
}

function readErrorText(text: string): ErrorText {
  const credential = CREDENTIAL.exec(text)
  // Stop before any payload. Include the name only to recognize an explicit invalid-key error.
  const end = credential ? credential.index + credential[0].length : text.length
  let line = text.slice(0, end)
  for (const boundary of [REQUEST_LABEL, DIAGNOSTIC, UNSAFE_TAIL]) {
    const index = line.search(boundary)
    if (index >= 0) line = line.slice(0, index)
  }
  if (!credential) {
    const reason = safeProse(line)
    return { reason, signal: reason ? matchErrorSignal(reason) : undefined }
  }

  // A credential name taints the display text, even if the name itself was in a discarded suffix.
  if (/^(?:incorrect|invalid)[ _-]?api[ _-]?key$/i.test(line.replace(ERROR_INTRO, ''))) {
    const reason = 'Invalid API key'
    return { reason, signal: matchErrorSignal(reason) }
  }
  const head = line.slice(0, credential.index).trim()
  const reason = leadingCategory(head)
  if (line.length <= credential.index || /^[ \t]*[:：=]/.test(text.slice(end))) {
    // The discarded header, URL or diagnostic has a distinct boundary. Keep conflicts in the error.
    const prefix = safeProse(head.split(/["'`“‘]|\b(?:supplied|provided|submitted|values?)\b/i, 1)[0]!)
    return { reason, signal: prefix ? matchErrorSignal(prefix) : undefined }
  }
  // A value may precede a bare credential name. Only a leading error is trustworthy.
  return { reason, signal: matchLeadingErrorSignal(head.replace(ERROR_INTRO, '')) }
}

function safeProse(line: string): string | undefined {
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

function bounded(text: string): string {
  if (text.length <= MAX_SUMMARY) return text
  return text.slice(0, MAX_SUMMARY - 1).replace(/[\uD800-\uDBFF]$/, '') + '…'
}

function formatSummary(statuses: Set<string>, categories: Set<string>, texts: ErrorText[], fallback: string): string {
  // Keep classification even when the preferred reason is different or the line is truncated.
  const signals = [...statuses, ...categories].map(matchErrorSignal).concat(texts.map(text => text.signal))
  const decisive = signals.find(signal => signal?.kind === 'permanent') ?? signals.find(Boolean)
  for (const signal of signals) {
    if (signal?.label.startsWith('HTTP ')) statuses.add(signal.label)
  }
  const reason = texts.find(text => text.reason)?.reason
  const summary = bounded([...statuses, ...categories, reason].filter(Boolean).join(' · ') || decisive?.label || fallback)
  if (!decisive || matchErrorSignal(summary)?.kind === decisive.kind) return summary
  return bounded(decisive.label + ' · ' + summary)
}

/** Collect classifications independently of which layer supplies the readable reason. */
export function summarizeTurnError(value: unknown, fallback = '运行时执行失败'): string {
  const statuses = new Set<string>()
  const categories = new Set<string>()
  const texts: ErrorText[] = []

  function visit(value: unknown, depth: number): void {
    if (depth >= MAX_LAYERS || value == null) return
    const error = asRecord(value)
    if (error) {
      if (REQUEST_FIELDS.some(field => Object.hasOwn(error, field))) return
      collectMetadata(error, statuses, categories)
      visit(error.error, depth + 1)
      visit(error.message, depth + 1)
      return
    }
    if (typeof value !== 'string') return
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
      if (value.length > MAX_INPUT) return
      return visit(parseEnvelope(envelope), depth + 1)
    }
    texts.push(readErrorText(body))
  }

  visit(value, 0)
  return formatSummary(statuses, categories, texts, fallback)
}
