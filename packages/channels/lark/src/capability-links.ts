// AppLinks may embed an encoded page URL and themselves be encoded in history.
// Decode only for classification. Never rewrite a public URL's original spelling.
const LINK = /(?:https?(?::|%(?:25){0,2}3a)(?:\\?\/|%(?:25){0,2}2f){2}|(?:\/|%(?:25){0,2}2f)(?:workmate-live|api(?:\/|%(?:25){0,2}2f)workmate|sessions?)\b)[^\s<>"'`)}\]]*/gi
const PRIVATE_TARGET = /\/workmate-live\b|\/api\/workmate\/|\/sessions?\/|[?&#](?:token|ticket|launchToken|access_token|session(?:_?id)?|secret|api[_-]?key)=|^https?:\/\/[^/]*@/i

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
    .replace(/\bv2\.\d{9,12}\.[\w-]{43}(?![\w-])/g, '[已隐藏]')
}

// Keep --raw valid JSON, including escaped slashes, and project malformed bodies as text.
export function publicMessageBody(content: string): string {
  if (!content) return content
  try {
    let changed = false
    const projected = JSON.stringify(JSON.parse(content), (key, value: unknown) => {
      if (typeof value !== 'string') return value
      const safe = /^(?:launchToken|ticket|access_token)$/i.test(key) ? '[已隐藏]' : stripCapabilityLinks(value)
      if (safe !== value) changed = true
      return safe
    })
    return changed ? projected : content
  } catch {
    return stripCapabilityLinks(content)
  }
}
