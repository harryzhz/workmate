import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { pluginRecordOf, type Session, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import { isOriginPluginRecordType, type LarkOriginRecord } from './types.js'

/**
 * Extracts a Feishu `om_*` message anchor from a route key (or its alias route keys),
 * preferring the newest alias when multiple route keys exist.
 */
export function extractThreadReplyMessageId(
  routeKey: string,
  aliasRouteKeys?: readonly string[],
): string | undefined {
  if (aliasRouteKeys) {
    for (let i = aliasRouteKeys.length - 1; i >= 0; i -= 1) {
      const candidate = extractThreadReplyMessageId(aliasRouteKeys[i]!)
      if (candidate) return candidate
    }
  }
  const idx = routeKey.indexOf(':')
  if (idx < 0) return undefined
  const secondIdx = routeKey.indexOf(':', idx + 1)
  if (secondIdx < 0) return undefined
  const scope = routeKey.slice(secondIdx + 1)
  return scope.startsWith('om_') ? scope : undefined
}

/**
 * Scans session events for the WorkMate Feishu origin plugin record.
 */
export function scanSessionEventsForOrigin(
  events: readonly SessionEvent[],
): LarkOriginRecord | undefined {
  for (const ev of events) {
    const rec = pluginRecordOf(ev as never) as
      | { type?: string; data?: unknown; payload?: unknown }
      | undefined
    if (rec && isOriginPluginRecordType(rec.type)) {
      const value = rec.data ?? rec.payload
      if (value && typeof value === 'object') {
        return value as LarkOriginRecord
      }
    }
  }
  return undefined
}

/**
 * Reads a session's WorkMate Feishu origin metadata from either the live in-memory
 * `ctx.sessions` registry or the durable `sessionPersistence` log header events.
 */
export async function readPersistedLarkOrigin(
  ctx: Context,
  sessionId: string,
): Promise<LarkOriginRecord | undefined> {
  const sid = brandString<SessionId>(sessionId)
  const liveSession = (
    ctx.sessions as unknown as { get?: (id: SessionId) => Session | undefined } | undefined
  )?.get?.(sid)
  if (liveSession && typeof liveSession.snapshotEvents === 'function') {
    const found = scanSessionEventsForOrigin(liveSession.snapshotEvents())
    if (found) return found
  }

  const persistence = ctx.get('sessionPersistence') as SessionPersistence | undefined
  if (!persistence) return undefined
  try {
    const handle = await persistence.open(sid, 'read')
    try {
      const cold = await handle.read(0, 30)
      return scanSessionEventsForOrigin(cold.events)
    } finally {
      await handle.close().catch(() => {})
    }
  } catch {
    // Session log unavailable or not yet persisted.
    return undefined
  }
}
