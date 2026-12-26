import { useCallback, useEffect, useRef, useState } from 'react'
import type { LiveResponse, LiveSnapshot } from '@workmate/live'
import { Program } from './Program.js'

async function post(body: object, signal: AbortSignal): Promise<LiveResponse> {
  const response = await fetch('/workmate-live', {
    method: 'POST', credentials: 'omit', signal, redirect: 'error',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  if (!response.ok) throw Error('Live unavailable')
  return response.json()
}

interface Watch { key: string; expires: number }

function CopyAnswer({ id, watch, view }: { id: string; watch?: Watch; view?: string }) {
  const [label, setLabel] = useState('复制本题链接')
  const [url, setUrl] = useState('')
  const current = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => current.current?.abort(), [])
  async function copy() {
    current.current?.abort()
    const controller = current.current = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
    try {
      const answer = view ? (await post({ op: 'share', watch: watch?.key, view }, signal)).share : id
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
    const target = watch ? { watch: watch.key, view } : { id }
    const result = await post({ ...body, ...target }, signal)
    if (signal.aborted || !watch) return result
    if (result.ended) end()
    else if ('op' in body && body.op === 'read') {
      const focused = document.activeElement?.closest('.wm-program-view')
      if (result.next && !pinned.current && !editing.current && !focused && !document.hidden) switchTo(result.next)
      else offer(result.next)
    }
    return result
  }, [id, watch, view, switchTo, end])

  if (opening) return <small>正在打开交互…</small>
  const controls = watch ? <div className="wm-follow">
    <div className="wm-live-row">
      <small>{paused ? '已暂停跟随' : '限时跟随本话题'} · 至 {new Date(watch.expires).toLocaleTimeString('zh-CN',
        { hour: '2-digit', minute: '2-digit', hour12: false })}</small>
      <button type="button" onClick={() => { switching.current?.abort(); pinned.current = !paused; pause(!paused) }}>
        {paused ? '恢复跟随' : '暂停跟随'}
      </button>
    </div>
    <details><summary>跟随范围与分享</summary>
      <p>原入口可转发。自发送起 30 分钟内，持有人可跟随打开后同一提问人在本话题的新演示。复制本题链接只分享这一题。</p>
      <CopyAnswer key={view ?? id} id={id} watch={watch} view={view} />
    </details>
    {next && <div role="status" className="wm-live-row wm-follow-next">
      <span>有新演示，当前操作已保留</span>
      <button type="button" className="wm-primary" onClick={() => switchTo(next)}>查看新题</button>
    </div>}
  </div> : ticket ? <small>跟随已结束，仅显示原题。</small> : null
  const hold = (event: React.SyntheticEvent) => {
    if ((event.target as Element).closest('.wm-program-view, .wm-program-header button')) {
      switching.current?.abort()
      editing.current = true
    }
  }
  return <div onPointerDownCapture={hold} onKeyDownCapture={hold} onInputCapture={hold} onClickCapture={hold}>
    <Program key={view ?? id} sidebar request={request} toolbar={controls} initial={selected?.initial} />
  </div>
}
