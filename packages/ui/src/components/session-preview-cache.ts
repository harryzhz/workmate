import type { SessionPreviewPayload } from '../types.js'

const MAX_SESSION_PREVIEW_CACHE = 32
const previewCache = new Map<string, SessionPreviewPayload>()

/**
 * Shared LRU cache for finished (`live === false`) session previews across
 * `SessionPreviewDrawer` and `CollabTaskDrawer`, avoiding redundant disk reads.
 */
export function getCachedSessionPreview(sessionId: string): SessionPreviewPayload | undefined {
  const key = sessionId.trim()
  if (!key) return undefined
  const hit = previewCache.get(key)
  if (!hit) return undefined
  previewCache.delete(key)
  previewCache.set(key, hit)
  return hit
}

export function setCachedSessionPreview(
  sessionId: string,
  payload: SessionPreviewPayload,
): void {
  const key = sessionId.trim()
  if (!key || payload.live) return
  if (previewCache.has(key)) previewCache.delete(key)
  previewCache.set(key, payload)
  if (previewCache.size > MAX_SESSION_PREVIEW_CACHE) {
    const oldest = previewCache.keys().next().value
    if (oldest !== undefined) previewCache.delete(oldest)
  }
}

export function deleteCachedSessionPreview(sessionId: string): void {
  const key = sessionId.trim()
  if (key) previewCache.delete(key)
}

export function clearSessionPreviewCacheForTests(): void {
  previewCache.clear()
}
