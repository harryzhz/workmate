import { useEffect, useState } from 'react'
import { bridgeApi } from '../api.js'
import { startVisibilityAwarePolling } from '../visibility-poll.js'

const listeners = new Set<(total: number | null) => void>()

// The open task page already returns the unfiltered count with each snapshot.
export function publishWaitingTotal(total: number | null) {
  for (const notify of listeners) notify(total)
}

export function TaskBadge({ wide, active }: { wide: boolean; active: boolean }) {
  const [count, setCount] = useState<number | null>(null)
  useEffect(() => {
    let pending: AbortController | undefined
    function update(next: number | null) {
      pending?.abort()
      setCount(next)
    }
    async function poll() {
      if (pending) return
      const controller = new AbortController()
      pending = controller
      try {
        const result = await bridgeApi.taskBadge(controller.signal)
        if (!controller.signal.aborted) setCount(result.waiting)
      } catch {
        // A sidebar transport failure must not leave a stale number or interrupt another page.
        if (!controller.signal.aborted) setCount(null)
      } finally {
        pending = undefined
      }
    }
    listeners.add(update)
    if (!active) void poll()
    const stop = active ? undefined : startVisibilityAwarePolling({ intervalMs: 15_000, onTick: poll })
    return () => {
      listeners.delete(update)
      pending?.abort()
      stop?.()
    }
  }, [active])
  if (!count) return null
  return (
    <span className="fb-task-badge" data-wide={wide || undefined} aria-label={`${count} 个待确认任务`}>
      {count > 99 ? '99+' : count}
    </span>
  )
}
