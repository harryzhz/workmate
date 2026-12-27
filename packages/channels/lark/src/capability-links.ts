import { stripCapabilityLinks } from '@workmate/live/page-privacy'
export { stripCapabilityLinks }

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
