import { useSyncExternalStore } from 'react'
import { bridgeApi } from '../api.js'
import { onWindowReturn } from './window-focus.js'

export interface LiveAccess {
  scope: string | null
  legacy?: { scope: string; botId: string; appId: string; chatType: 'group' | 'p2p'; chatId: string }
}

// Only mounted proposals subscribe. One request per visible session, irrespective of answer count.
function sessionAccess(id: string) {
  let current: LiveAccess | null = null
  let unwatch: (() => void) | undefined
  let request: AbortController | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const listeners = new Set<() => void>()
  function publish(value: LiveAccess | null) {
    if (JSON.stringify(current) === JSON.stringify(value)) return
    current = value
    for (const listener of listeners) listener()
  }
  function stop() {
    clearTimeout(timer)
    request?.abort()
    request = undefined
  }
  function offline() {
    stop()
    publish(null)
  }
  async function refresh() {
    stop()
    if (document.hidden || globalThis.navigator?.onLine === false) {
      publish(null)
      return
    }
    const controller = new AbortController()
    request = controller
    timer = setTimeout(() => {
      if (request !== controller) return
      request = undefined
      controller.abort()
      timer = setTimeout(refresh, 15000)
      publish(null)
    }, 8000)
    try {
      const value = await bridgeApi.liveScope(id, controller.signal)
      if (request === controller) {
        publish(!controller.signal.aborted && typeof value?.scope === 'string' && value.scope.trim() ? value : null)
      }
    } catch {
      // A denied, disconnected or older host only supports the text answer.
      if (request === controller) publish(null)
    } finally {
      if (request === controller) {
        clearTimeout(timer)
        timer = setTimeout(refresh, 15000)
      }
    }
  }
  return {
    snapshot: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener)
      if (listeners.size === 1) {
        document.addEventListener('visibilitychange', refresh)
        window.addEventListener('offline', offline)
        window.addEventListener('online', refresh)
        unwatch = onWindowReturn(refresh)
        void refresh()
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size) return
        stop()
        document.removeEventListener('visibilitychange', refresh)
        window.removeEventListener('offline', offline)
        window.removeEventListener('online', refresh)
        unwatch?.()
        unwatch = undefined
        current = null
      }
    },
  }
}

export function useLiveAccess(access: ReturnType<typeof sessionAccess>) {
  return useSyncExternalStore(access.subscribe, access.snapshot)
}

export function liveAccessForSession() {
  // The slot injector may run once per entry. A bounded cache shares readers across tail and stream.
  const readers = new Map<string, ReturnType<typeof sessionAccess>>()
  return (id: string) => {
    const reader = readers.get(id) ?? sessionAccess(id)
    readers.delete(id)
    readers.set(id, reader)
    if (readers.size > 32) readers.delete(readers.keys().next().value!)
    return reader
  }
}
