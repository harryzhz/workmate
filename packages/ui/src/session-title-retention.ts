/**
 * Retains last-known sidebar session titles across DSH WebSocket reconnects.
 *
 * Host contract note (`@deepseek-ai/dsh-api-session-controller@0.2.x`):
 * When `connection.generation` re-establishes after a reconnect, `SessionManager.handleConnected()`
 * synchronously clears all per-session `projectionStores` (`store.clear()`) BEFORE `POST /api/session/list`
 * returns. Because `SessionService.projectList()` reads `title` from `projectionStore.get('title')`,
 * every session in the workspace sidebar momentarily drops `title` to `undefined` and flashes
 * `未命名` / `Untitled` until the fresh list response arrives.
 *
 * This guard intercepts `sessions.list.set(next)` and preserves previously known `title` /
 * `displayTitle` whenever an existing session's projection store was temporarily cleared during
 * reconnect, then seamlessly adopts authoritative titles once `session/list` lands.
 */

export interface SessionListEntryLike {
  readonly id: string
  readonly title?: string
  readonly displayTitle?: string
  readonly projectionValues?: Readonly<Record<string, unknown>>
  readonly [key: string]: unknown
}

export interface SessionListProjectionStateLike {
  readonly values?: Readonly<Record<string, unknown>>
  readonly state?: string
  readonly error?: unknown
}

export interface SessionListSnapshotLike {
  readonly ids?: readonly string[]
  readonly byId?: Readonly<Record<string, SessionListEntryLike | undefined>>
  readonly phase?: 'pending' | 'ready'
  readonly projectionsBySession?: Readonly<Record<string, SessionListProjectionStateLike | undefined>>
  readonly [key: string]: unknown
}

export interface SessionListStoreLike {
  getSnapshot(): SessionListSnapshotLike
  set?(next: SessionListSnapshotLike): void
}

export interface SessionTitleRetentionScope {
  readonly sessions?: {
    readonly list?: SessionListStoreLike
  }
  effect?: (fn: () => () => void, label?: string) => void
}

interface RetainedTitle {
  readonly title: string
  readonly displayTitle: string
}

function hasPopulatedProjectionValues(
  entry: SessionListEntryLike,
  projectionState?: SessionListProjectionStateLike,
): boolean {
  const values = projectionState?.values ?? entry.projectionValues
  if (!values || typeof values !== 'object') return false
  return Object.keys(values).length > 0
}

/**
 * Wrap `sessions.list.set` defensively to retain session titles while `handleConnected()`
 * has cleared `projectionStores` awaiting `session/list`. Restores the original `set` on dispose.
 */
export function installSessionTitleRetention(scope: SessionTitleRetentionScope): () => void {
  const list = scope.sessions?.list
  if (!list || typeof list.set !== 'function' || typeof list.getSnapshot !== 'function') {
    return () => {}
  }

  const originalSet = list.set
  const hasOwnSet = Object.prototype.hasOwnProperty.call(list, 'set')
  const retained = new Map<string, RetainedTitle>()

  // Seed cache from current snapshot if sessions are already loaded (e.g. after client HMR).
  const initial = list.getSnapshot()
  if (initial?.byId) {
    for (const [id, entry] of Object.entries(initial.byId)) {
      if (entry && typeof entry.title === 'string' && entry.title.trim().length > 0) {
        retained.set(id, {
          title: entry.title,
          displayTitle:
            typeof entry.displayTitle === 'string' && entry.displayTitle.trim().length > 0
              ? entry.displayTitle
              : entry.title,
        })
      }
    }
  }

  const wrappedSet = function (this: SessionListStoreLike, next: SessionListSnapshotLike): void {
    if (!next || typeof next !== 'object' || !next.byId) {
      originalSet.call(this, next)
      return
    }

    const activeIds = Array.isArray(next.ids) ? new Set(next.ids) : null
    if (activeIds && next.phase === 'ready') {
      for (const id of retained.keys()) {
        if (!activeIds.has(id) && !next.byId[id]) {
          retained.delete(id)
        }
      }
    }

    let patchedById: Record<string, SessionListEntryLike | undefined> | undefined

    for (const [id, entry] of Object.entries(next.byId)) {
      if (!entry) continue
      const rawTitle = typeof entry.title === 'string' ? entry.title.trim() : ''
      if (rawTitle.length > 0) {
        retained.set(id, {
          title: entry.title!,
          displayTitle:
            typeof entry.displayTitle === 'string' && entry.displayTitle.trim().length > 0
              ? entry.displayTitle
              : entry.title!,
        })
        continue
      }

      const cached = retained.get(id)
      if (!cached) continue

      // Only retain when the session's projection store was wiped (e.g. during reconnect
      // before `session/list` completes), never overriding a populated projection update.
      if (!hasPopulatedProjectionValues(entry, next.projectionsBySession?.[id])) {
        if (!patchedById) {
          patchedById = { ...next.byId }
        }
        patchedById[id] = {
          ...entry,
          title: cached.title,
          displayTitle: cached.displayTitle,
        }
      }
    }

    originalSet.call(this, patchedById ? { ...next, byId: patchedById } : next)
  }

  list.set = wrappedSet

  const dispose = (): void => {
    if (list.set === wrappedSet) {
      if (hasOwnSet) {
        list.set = originalSet
      } else {
        delete list.set
      }
    }
    retained.clear()
  }

  scope.effect?.(() => dispose, 'workmate-ui.session-title-retention')
  return dispose
}
