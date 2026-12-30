import { useLayoutEffect, useRef, useState } from 'react'
import { APPS_FORMAT, APPS_PREVIEW_TTL_MS, type AppsResponse } from '@workmate/apps'
import { readStaticFrame } from '@workmate/apps/sandbox'
import type { StreamingAppsFrame } from '@workmate/apps/stream-apps'
import { onWindowReturn } from './window-focus.js'

export type AppsRequest = (body: object, signal: AbortSignal) => Promise<AppsResponse>
type Access =
  | { kind: 'pending'; generation: string; frame: StreamingAppsFrame | undefined }
  | { kind: 'ready'; generation: string; html: string }
  | { kind: 'error'; message: string; retry?: boolean }

const denied = { kind: 'error', message: 'Apps 已失效。' } as const
const disconnected = { kind: 'error', message: 'Apps 加载失败', retry: true } as const

function readView(result: AppsResponse): Access {
  const { apps, draft, pending, generation } = result
  if (pending === true) {
    if (apps || typeof generation !== 'string' || !generation.trim()) return denied
    const frame = draft === undefined ? undefined : readStaticFrame(draft)
    if (draft !== undefined && !frame) return denied
    return { kind: 'pending', generation, frame }
  }
  if (draft !== undefined || !apps || apps.format !== APPS_FORMAT ||
      typeof apps.html !== 'string' || !apps.html.trim()) return denied
  return { kind: 'ready', generation: generation || '', html: apps.html }
}

function observeAnswer(target: HTMLElement, request: AppsRequest, update: (state?: Access) => void) {
  let closed = false
  let pending: AbortController | undefined
  let timeout: ReturnType<typeof setTimeout> | undefined
  let deadline: ReturnType<typeof setTimeout> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let expires = 0
  let generating = false
  function stop() {
    closed = true
    pending?.abort()
    clearTimeout(timer)
    clearTimeout(timeout)
    clearTimeout(deadline)
    document.removeEventListener('visibilitychange', refresh)
    unwatch()
    window.removeEventListener('offline', offline)
  }
  function fail(state: Access) {
    stop()
    update(state)
  }
  function offline() { fail(disconnected) }
  function expire() {
    const remaining = expires - Date.now()
    if (remaining <= 0) return fail(denied)
    deadline = setTimeout(expire, Math.min(remaining, 2_147_483_647))
  }
  function accept(result: AppsResponse) {
    if (result.unavailable || result.unpublished || 'snapshot' in result) return fail(denied)
    if (result.error) return offline()
    if (expires && (expires <= Date.now() || result.apps || result.draft || result.pending)) return fail(denied)
    const state = expires ? undefined : readView(result)
    if (state?.kind === 'error') return fail(state)
    generating = state?.kind === 'pending'
    if (state?.kind === 'pending') {
      clearTimeout(deadline)
      if (!state.frame) return update(state)
      const until = result.expires
      if (typeof until !== 'number' || !Number.isSafeInteger(until)) return fail(denied)
      const clear = () => update({ ...state, frame: undefined })
      // Expiry discards the draft even if the next read stalls. Keep waiting for
      // an independent final grant, which will mount with fresh inputs.
      if (until <= Date.now()) return clear()
      deadline = setTimeout(clear, Math.min(until - Date.now(), APPS_PREVIEW_TTL_MS))
      return update(state)
    }
    const until = result.apps?.expires ?? result.expires
    if (typeof until !== 'number' || !Number.isSafeInteger(until) || until <= Date.now()) return fail(denied)
    // A check can shorten an existing lease. Only a new read can issue one.
    if (!expires || until < expires) {
      expires = until
      clearTimeout(deadline)
      expire()
    }
    if (!closed && state) update(state)
  }
  async function refresh() {
    if (closed || document.hidden || pending) return
    clearTimeout(timer)
    if (navigator.onLine === false) return offline()
    if (expires && expires <= Date.now()) return fail(denied)
    if (!expires && !generating) {
      const rect = target.getBoundingClientRect()
      if (rect.bottom < 0 || rect.top >= window.innerHeight) {
        timer = setTimeout(refresh, 1000)
        return
      }
    }
    const controller = pending = new AbortController()
    timeout = setTimeout(offline, 8000)
    try {
      const result = await request({ op: expires ? 'check' : 'read' }, controller.signal)
      if (!closed) accept(result)
    } catch {
      if (!closed) offline()
    } finally {
      clearTimeout(timeout)
      pending = undefined
      if (!closed) timer = setTimeout(refresh, generating ? 1000 : 4000)
    }
  }
  document.addEventListener('visibilitychange', refresh)
  const unwatch = onWindowReturn(refresh)
  window.addEventListener('offline', offline)
  void refresh()
  return stop
}

export function useAppsAnswer(request: AppsRequest) {
  const [state, update] = useState<Access>()
  const [attempt, retry] = useState(0)
  const container = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    update(undefined)
    return observeAnswer(container.current!, request, update)
  }, [request, attempt])
  return { state, container, retry: () => retry(attempt => attempt + 1) }
}
