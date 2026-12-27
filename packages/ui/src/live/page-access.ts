import { useLayoutEffect, useRef, useState } from 'react'
import { PAGE_DELIVERY_MS, PAGE_FORMAT, PAGE_REGISTRATION_MS, type LiveResponse, type LiveSnapshot } from '@workmate/live'
import { onWindowReturn } from './window-focus.js'

export type PageRequest = (body: object, signal: AbortSignal) => Promise<LiveResponse>
type View = { page: NonNullable<LiveResponse['page']> } | { snapshot: LiveSnapshot }
type Access = View | { message: string; retry?: boolean; unpublished?: boolean }
const REQUEST_MS = 8000
const denied = { message: '交互页已失效。' }
const disconnected = { message: '交互页加载失败', retry: true }

function readView(result: LiveResponse): View | undefined {
  if ('page' in result) {
    const page = result.page
    if (!page || page.format !== PAGE_FORMAT || typeof page.html !== 'string' ||
        !page.html.trim() || result.snapshot) return
    return { page }
  }
  if (result.snapshot?.tree != null) return { snapshot: result.snapshot }
}

function observePage(
  target: HTMLElement,
  request: PageRequest,
  initial: LiveResponse | undefined,
  update: (state?: Access) => void,
  handoff: boolean,
) {
  let closed = false
  let pending: AbortController | undefined
  let timeout: ReturnType<typeof setTimeout> | undefined
  let deadline: ReturnType<typeof setTimeout> | undefined
  let expires = 0
  function stop() {
    closed = true
    pending?.abort()
    clearTimeout(timeout)
    clearTimeout(deadline)
    clearInterval(interval)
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
  function accept(result: LiveResponse) {
    if (!expires && handoff && result.unpublished && result.unavailable) return fail({ ...denied, unpublished: true })
    if (result.unavailable || result.ended) return fail({ message: result.error || denied.message })
    if (result.error) return fail(disconnected)
    if (expires && (expires <= Date.now() || result.page || result.snapshot)) return fail(denied)
    const view = expires ? undefined : readView(result)
    if (!expires && !view) return fail(denied)
    const until = view && 'page' in view ? view.page.expires : result.expires
    if (typeof until !== 'number' || !Number.isSafeInteger(until) || until <= Date.now()) return fail(denied)
    // A check can shorten an existing lease. Only a fresh read may issue a new one.
    if (!expires || until < expires) {
      expires = until
      clearTimeout(deadline)
      expire()
    }
    if (!closed && view) update(view)
  }
  async function refresh() {
    if (closed || document.hidden) return
    if (navigator.onLine === false) return offline()
    if (expires && expires <= Date.now()) return fail(denied)
    if (pending) return
    if (!expires) {
      const rect = target.getBoundingClientRect()
      if (rect.bottom < 0 || rect.top >= window.innerHeight) return
    }
    const controller = pending = new AbortController()
    const waiting = handoff && !expires
    const budget = waiting ? PAGE_REGISTRATION_MS + PAGE_DELIVERY_MS + REQUEST_MS : REQUEST_MS
    timeout = setTimeout(offline, budget)
    try {
      const body = waiting ? { op: 'read', awaitPublication: true } : { op: expires ? 'check' : 'read' }
      const result = await request(body, controller.signal)
      if (!closed) accept(result)
    } catch {
      if (!closed) offline()
    } finally {
      clearTimeout(timeout)
      pending = undefined
    }
  }
  const interval = setInterval(refresh, 4000)
  document.addEventListener('visibilitychange', refresh)
  const unwatch = onWindowReturn(refresh)
  window.addEventListener('offline', offline)
  if (navigator.onLine === false) offline()
  else if (initial) accept(initial)
  else void refresh()
  return stop
}

export function usePageAccess(request: PageRequest | undefined, initial?: LiveResponse, handoff = false) {
  const [state, update] = useState<Access>()
  const [attempt, retry] = useState(0)
  const container = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    update(undefined)
    if (!request) return
    return observePage(container.current!, request, attempt === 0 ? initial : undefined, update, handoff && attempt === 0)
  }, [request, initial, attempt, handoff])
  // A delivery can finish in a different process after the registration grace.
  // Clear the draft now. On a user return, allow one ordinary read, never another wait.
  useLayoutEffect(() => {
    if (!state || !('unpublished' in state) || !state.unpublished) return
    const unwatch = onWindowReturn(() => {
      update(undefined)
      retry(1)
    })
    const expiry = setTimeout(unwatch, PAGE_DELIVERY_MS)
    return () => { clearTimeout(expiry); unwatch() }
  }, [state])
  return { state, container, retry: () => retry(attempt => attempt + 1) }
}
