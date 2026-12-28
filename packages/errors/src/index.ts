/** Only fixed labels and HTTP status numbers may leave this matcher. */
export interface ErrorSignal {
  readonly kind: 'permanent' | 'transient'
  readonly label: string
}

type Rule = readonly [pattern: RegExp, label: string]

const PERMANENT_STATUS = /(?:^\s*(?:400|401|403|404|422)\b|\b(?:http|status(?:\s+code)?|code|error)\s*[:=]?\s*(?:400|401|403|404|422)\b|\b(?:400\s+bad\s+request|401\s+unauthorized|403\s+forbidden|404\s+not\s+found|422\s+unprocessable)\b)/i
const TRANSIENT_STATUS = /(?:^|[\s:(])(?:http\s*|status(?:\s+code)?[\s:=]+)?(?:429|502|503|504)\b/i

const PERMANENT: readonly Rule[] = [
  [/invalid[_\s-]?api[_\s-]?key/i, 'Invalid API key'],
  [/\bunauthorized\b/i, 'Unauthorized'],
  [/\bforbidden\b/i, 'Forbidden'],
  [/permission\s+denied/i, 'Permission denied'],
  [/access\s+denied/i, 'Access denied'],
  [/model\s+not\s+found/i, 'Model not found'],
  [/context[\s_-]*length[\s_-]*exceeded/i, 'Context length exceeded'],
  [/invalid[\s_-]*argument/i, 'Invalid argument'],
  [/invalid[\s_-]*param(?:eter)?/i, 'Invalid parameter'],
  [/bad\s+request/i, 'Bad request'],
]

const TRANSIENT: readonly Rule[] = [
  [/ModelAccountTpmRateLimitExceeded|\brate[\s_-]*limit(?:ed|s|ing)?\b/i, 'Rate limit'],
  [/\btoo\s+many\s+requests\b/i, 'Too many requests'],
  [/\b(?:tpm|rpm)\b[^.\n]{0,40}\b(?:limit|exceeded|quota|throttl)|\b(?:limit|exceeded|throttl)[^.\n]{0,40}\b(?:tpm|rpm)\b/i, 'Rate limit'],
  [/\bservice\s+unavailable\b/i, 'Service unavailable'],
  [/\boverloaded(?:_error)?\b/i, 'Overloaded'],
  [/\bbad\s+gateway\b/i, 'Bad gateway'],
  [/\bgateway\s+time[\s-]*out\b/i, 'Gateway timeout'],
  [/\bsocket\s+hang\s+up\b/i, 'Socket hang up'],
  [/\bfetch\s+failed\b/i, 'Fetch failed'],
  [/\bnetwork\s+time[\s-]*out\b/i, 'Network timeout'],
  [/\b(?:request\s+)?timed\s+out\b/i, 'Timed out'],
]

const NETWORK_CODE = /\b(?:ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|EAI_AGAIN)\b/i

function statusLabel(pattern: RegExp, text: string): string | undefined {
  const match = pattern.exec(text)
  const status = match && /\d{3}/.exec(match[0])
  return status ? 'HTTP ' + status[0] : undefined
}

/** Preserve the original precedence even when one message contains conflicting signals. */
export function matchErrorSignal(text: string): ErrorSignal | undefined {
  const permanent = statusLabel(PERMANENT_STATUS, text) ?? PERMANENT.find(([re]) => re.test(text))?.[1]
  if (permanent) return { kind: 'permanent', label: permanent }
  const transient = statusLabel(TRANSIENT_STATUS, text)
    ?? NETWORK_CODE.exec(text)?.[0].toUpperCase()
    ?? TRANSIENT.find(([re]) => re.test(text))?.[1]
  return transient ? { kind: 'transient', label: transient } : undefined
}
