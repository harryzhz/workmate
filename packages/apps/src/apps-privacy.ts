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

// AppLinks may embed an encoded page URL and themselves be encoded in history.
// Decode only for classification. Never rewrite a public URL's original spelling.
const LINK = /(?:https?(?::|%(?:25){0,2}3a)(?:\\?\/|%(?:25){0,2}2f){2}|(?:\/|%(?:25){0,2}2f)(?:workmate-(?:live|apps)|api(?:\/|%(?:25){0,2}2f)workmate|sessions?)\b)[^\s<>"'`)}\]]*/gi
const PRIVATE_TARGET = /\/workmate-(?:live|apps)\b|\/api\/workmate\/|\/sessions?\/|[?&#](?:token|ticket|launchToken|access_token|session(?:_?id)?|secret|api[_-]?key)=|^https?:\/\/[^/]*@/i

function publicLink(url: string): string {
  let target = url.replace(/\\\//g, '/')
  for (let i = 0; i < 3 && target.includes('%'); i++) {
    // A malformed escape elsewhere in the URL must not prevent this check.
    target = target.replace(/%([0-9a-f]{2})/gi, (_, code: string) => String.fromCharCode(parseInt(code, 16)))
  }
  return PRIVATE_TARGET.test(target) ? '[链接已隐藏]' : url
}

export function stripCapabilityLinks(text: string): string {
  return text.replace(LINK, publicLink)
    .replace(/(\b(?:launchToken|ticket|access_token)\s*["']?\s*[:=]\s*["']?)[^\s"'&`\\,}]+/gi, '$1[已隐藏]')
    .replace(/preview(?:\.|%(?:25){0,2}2e)[\w-]{32}(?![\w-])/gi, '[已隐藏]')
    .replace(/\bv2\.\d{9,12}\.[\w-]{43}(?![\w-])/g, '[已隐藏]')
}

const privateValue = /launchToken|\b(?:cli|ou|oc|om|on|omt)_[\da-z_-]{4,}|\/(?:Users|home|root|private|var|etc|tmp)\/|~\/|\b[a-z]:[\\/]|-----BEGIN [\w ]*PRIVATE KEY|\b(?:gh[pousr]_|github_pat_|xox[baprs]-)[\w-]+/i

export function isAppsPublic(value: string) {
  return !privateValue.test(value) && redactSecretsAndPiiPreservingWhitespace(value) === value &&
    stripCapabilityLinks(value) === value
}
