import { useCallback, useEffect, useRef, useState } from 'react'
import type { LiveResponse, LiveSnapshot } from '@workmate/live'
import { Program } from './Program.js'

async function post(body: object, signal: AbortSignal): Promise<LiveResponse> {
  const response = await fetch('/workmate-live', {
    method: 'POST', credentials: 'omit', signal, redirect: 'error',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  if ([401, 403, 410].includes(response.status)) {
    return { unavailable: true, ended: 'watch' in body, error: '交互页已失效。' }
  }
  if (!response.ok) throw Error('无法加载交互页')
  return response.json()
}

interface Watch { key: string; expires: number }

function CopyAnswer({ id, share }: {
  id: string; share?: (signal: AbortSignal) => Promise<LiveResponse>
}) {
  const [label, setLabel] = useState('复制本题链接')
  const [url, setUrl] = useState('')
  const current = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => current.current?.abort(), [])
  async function copy() {
    current.current?.abort()
    const controller = current.current = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
    try {
      const answer = share ? (await share(signal)).share : id
      if (!answer || !/^[\w-]{32}$/.test(answer) || signal.aborted) throw Error('Unavailable')
      const link = location.origin + '/workmate-live#' + answer
      try {
        await navigator.clipboard.writeText(link)
        setLabel('本题链接已复制')
      } catch {
        // Non-secure LAN deployments may not offer the clipboard API.
        setUrl(link)
        setLabel('请手动复制')
      }
    } catch {
      if (!controller.signal.aborted) setLabel('复制失败，重试')
    }
  }
  return <>
    <button type="button" onClick={copy}>{label}</button>
    {url && <input readOnly aria-label="仅本题链接" value={url} onFocus={e => e.target.select()} />}
  </>
}

export function Sidebar({ id, ticket }: { id: string; ticket?: string }) {
  const [watch, setWatch] = useState<Watch>()
  const [opening, setOpening] = useState(!!ticket)
  const [selected, select] = useState<{ view: string; initial: LiveSnapshot }>()
  const view = selected?.view
  const switching = useRef<AbortController | undefined>(undefined)
  const [next, offer] = useState<string>()
  const [paused, pause] = useState(false)
  const pinned = useRef(false)
  const editing = useRef(false)
  const end = useCallback(() => {
    switching.current?.abort()
    setWatch(undefined)
    offer(undefined)
    select(undefined)
  }, [])

  useEffect(() => {
    if (!ticket) return
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
    void post({ op: 'follow', id, ticket }, signal).then(result => {
      if (result.watch && result.expires && !signal.aborted) setWatch({ key: result.watch, expires: result.expires })
    }).catch(() => {
      // Optional authorization may fail. Keep the original single-answer link usable.
      if (!controller.signal.aborted) end()
    }).finally(() => { if (!controller.signal.aborted) setOpening(false) })
    return () => controller.abort()
  }, [id, ticket, end])

  useEffect(() => {
    if (!watch) return
    const timer = setTimeout(end, Math.max(0, watch.expires - Date.now()))
    return () => {
      switching.current?.abort()
      clearTimeout(timer)
      // Best-effort release. Server expiry also covers disconnected tabs.
      void post({ op: 'leave', watch: watch.key }, AbortSignal.timeout(3000)).catch(() => {})
    }
  }, [watch, end])

  const switchTo = useCallback(async (candidate: string) => {
    if (!watch || switching.current) return
    const controller = switching.current = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
    try {
      const target = { watch: watch.key, view, candidate }
      const result = await post({ op: 'preview', ...target }, signal)
      if (signal.aborted || document.hidden) return
      if (result.ended) return end()
      if (!result.snapshot) return offer(result.next)
      // The first candidate read atomically opens a selected page. Keep the
      // original Program and watch alive until that response is accepted.
      const ready = await post({ op: 'read', ...target }, signal)
      if (signal.aborted || document.hidden) return
      if (ready.ended) return end()
      if (!ready.snapshot || !ready.watch) return offer(ready.next)
      setWatch({ key: ready.watch, expires: watch.expires })
      editing.current = false
      offer(undefined)
      select({ view: candidate, initial: ready.snapshot })
    } catch {
      // A failed switch leaves the active result and all drafts mounted.
      if (!controller.signal.aborted) offer(candidate)
    } finally {
      if (switching.current === controller) switching.current = undefined
    }
  }, [watch, view, end])
  const request = useCallback(async (body: object, signal: AbortSignal) => {
    if ('op' in body && body.op === 'reset') editing.current = true
    const target = watch ? { watch: watch.key, view } : { id }
    const result = await post({ ...body, ...target }, signal)
    if (signal.aborted || !watch) return result
    if (result.ended) end()
    else if ('op' in body && body.op === 'read') {
      const focused = document.activeElement?.closest('.wm-program')
      if (result.next && !pinned.current && !editing.current && !focused && !document.hidden) switchTo(result.next)
      else offer(result.next)
    }
    return result
  }, [id, watch, view, switchTo, end])

  if (opening) return <small>正在打开交互页…</small>
  const actions = <>
    <CopyAnswer id={id} share={view ? signal => request({ op: 'share' }, signal) : undefined} />
    {watch && <button type="button" onClick={() => {
      switching.current?.abort()
      pinned.current = !paused
      pause(!paused)
    }}>{paused ? '恢复跟随' : '暂停跟随'}</button>}
  </>
  const hold = (event: React.SyntheticEvent) => {
    const target = event.target as Element
    if (target.closest('.wm-page-tools')) switching.current?.abort()
    if (target.closest('.wm-program-view')) {
      switching.current?.abort()
      editing.current = true
    }
  }
  return <div onPointerDownCapture={hold} onKeyDownCapture={hold} onInputCapture={hold} onClickCapture={hold}>
    <Program key={watch?.key ?? id} request={request} sidebarActions={actions} initial={selected?.initial}>
      {watch && next && <button className="wm-page-next" type="button" onClick={() => switchTo(next)}>查看新题</button>}
    </Program>
  </div>
}
