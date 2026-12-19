import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { pluginRecordOf, type Session, type SessionId } from '@deepseek-ai/dsh-session'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import type { RuntimeCatalog } from './runtime-catalog.js'
import type { LarkBridgeStore } from './store.js'

const EXTERNAL_BINDING_RECORD_TYPE = 'plugin:external-agent/binding'

export interface ExternalSessionLinkTrackerHost {
  readonly ctx: Context
  readonly store: LarkBridgeStore
  readonly runtimes: RuntimeCatalog
  readonly isDisposed: () => boolean
}

/**
 * Tracks durable `ext:<externalId> -> sessionId` mappings by listening to live
 * `session/event` streams and performing a best-effort startup backfill for active
 * bindings and reminders.
 */
export class ExternalSessionLinkTracker {
  constructor(private readonly host: ExternalSessionLinkTrackerHost) {}

  resolveExternalSessionId(externalId: string): string | undefined {
    const clean = externalId.trim()
    if (!clean) return undefined
    const live = this.host.runtimes.resolveSessionIdByExternalId(clean)
    if (live) {
      if (typeof this.host.store.upsertExternalSessionLink === 'function') {
        try {
          this.host.store.upsertExternalSessionLink(clean, live)
        } catch {
          // Best-effort read-through cache into SQLite.
        }
      }
      return live
    }
    if (typeof this.host.store.resolveSessionIdByExternalId === 'function') {
      return this.host.store.resolveSessionIdByExternalId(clean)
    }
    return undefined
  }

  recordExternalBindingEvent(sessionId: string, event: unknown): void {
    const rec = pluginRecordOf(event as never) as
      | { type?: string; data?: unknown; payload?: unknown }
      | undefined
    if (rec?.type !== EXTERNAL_BINDING_RECORD_TYPE) return
    const data = (rec.data ?? rec.payload) as { driver?: unknown; externalId?: unknown } | undefined
    const externalId = typeof data?.externalId === 'string' ? data.externalId.trim() : ''
    if (!externalId) return
    const driver = typeof data?.driver === 'string' ? data.driver.trim() : ''
    if (typeof this.host.store.upsertExternalSessionLink === 'function') {
      try {
        this.host.store.upsertExternalSessionLink(externalId, sessionId, driver)
      } catch {
        // Ignore persistence failures during shutdown/teardown.
      }
    }
  }

  install(): () => void {
    if (typeof this.host.ctx.on !== 'function') return () => {}
    return this.host.ctx.on(
      'session/event' as never,
      ((session: Session, event: unknown) => {
        if (!session?.id) return
        this.recordExternalBindingEvent(String(session.id), event)
      }) as never,
    )
  }

  async backfill(): Promise<void> {
    if (
      typeof this.host.store.upsertExternalSessionLink !== 'function' ||
      typeof this.host.store.hasExternalSessionLinkForSession !== 'function'
    ) {
      return
    }
    const candidateIds = new Set<string>()
    for (const binding of this.host.store.listBindings()) {
      if (binding.sessionId) candidateIds.add(binding.sessionId)
    }
    for (const rem of this.host.store.listReminders('active')) {
      if (rem.lastSessionId) candidateIds.add(rem.lastSessionId)
    }
    if (candidateIds.size === 0) return

    const liveSessions = this.host.ctx.sessions as unknown as {
      get?: (id: SessionId) => Session | undefined
    }
    const persistence =
      typeof this.host.ctx.get === 'function'
        ? (this.host.ctx.get('sessionPersistence' as never) as SessionPersistence | undefined)
        : undefined

    for (const sid of candidateIds) {
      if (this.host.isDisposed()) return
      if (this.host.store.hasExternalSessionLinkForSession(sid)) continue
      const live = liveSessions?.get?.(brandString<SessionId>(sid))
      if (live && typeof live.snapshotEvents === 'function') {
        for (const ev of live.snapshotEvents()) {
          this.recordExternalBindingEvent(sid, ev)
        }
        if (this.host.store.hasExternalSessionLinkForSession(sid)) continue
      }
      if (!persistence || typeof persistence.open !== 'function') continue
      try {
        const handle = await persistence.open(brandString<SessionId>(sid), 'read')
        try {
          const res = await handle.read(0, 60)
          for (const ev of res.events) {
            this.recordExternalBindingEvent(sid, ev)
          }
        } finally {
          await handle.close().catch(() => {})
        }
      } catch {
        // Ignore unreadable/archived sessions.
      }
    }
  }
}
