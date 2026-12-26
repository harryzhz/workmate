import { createElement, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { validInput, type Control, type LiveNode, type LiveResponse, type LiveSnapshot } from '@workmate/live'

type Request = (body: object, signal: AbortSignal) => Promise<LiveResponse>
type Act = (id: string, value?: number) => void

function Field({ c, act, disabled }: { c: Exclude<Control, { kind: 'button' }>; act: Act; disabled: boolean }) {
  const [draft, setDraft] = useState(String(c.value))
  const submit = () => {
    const n = Number(draft)
    if (!draft || !validInput(c, n)) return setDraft(String(c.value))
    if (n !== c.value) act(c.id, n)
  }
  return <label>{c.label} <strong>{draft}</strong>
    <input type={c.kind} disabled={disabled} min={c.min} max={c.max} step={c.step}
      style={{ '--progress': ((Number(draft) - c.min) * 100 / (c.max - c.min)) + '%' } as React.CSSProperties}
      value={draft} onChange={e => setDraft(e.currentTarget.value)}
      onPointerUp={c.kind === 'range' ? submit : undefined}
      onKeyUp={c.kind === 'range' ? submit : undefined}
      onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }} onBlur={submit} />
  </label>
}

function render(n: LiveNode, act: Act, blocked: boolean, key: string): ReactNode {
  if (typeof n === 'string') return n
  const c = n.control
  if (c) {
    const disabled = blocked || c.disabled
    return c.kind === 'button'
      ? <button type="button" key={c.id} disabled={disabled} onClick={() => act(c.id)}>{c.label}</button>
      : <Field key={c.id + ':' + c.value} c={c} act={act} disabled={disabled} />
  }
  if (n.tag === 'bar') return <progress key={key} max={100} value={n.attrs.value} />
  const tag = n.tag === 'row' ? 'div' : n.tag
  const items = n.children.map((item, i) => render(item, act, blocked, key + '.' + i))
  const children = tag === 'table' ? <tbody>{items}</tbody> : items
  const style = n.style.color ? { ...n.style,
    color: 'color-mix(in srgb, ' + n.style.color + ' 65%, var(--dsw-alias-label-primary))' } : n.style
  return createElement(tag, { key, ...n.attrs, style,
    className: n.tag === 'row' ? 'wm-live-actions' : undefined }, children)
}

function downloadResult(view: LiveSnapshot) {
  function describe(n: LiveNode): string {
    if (typeof n === 'string') return n
    if (n.control) return n.control.kind === 'button' ? '' : n.control.label + ' ' + n.control.value
    if (n.tag === 'bar') return n.attrs.value + '%'
    const inline = n.children.every(child => typeof child === 'string')
    return n.children.map(describe).filter(Boolean).join(inline ? '' : n.tag === 'tr' ? ' · ' : '\n')
  }
  const body = ['WorkMate Live', describe(view.tree), '', '初始说明', view.summary].join('\n')
  const url = URL.createObjectURL(new Blob([body], { type: 'text/plain;charset=utf-8' }))
  const link = document.createElement('a')
  link.download = 'workmate-live.txt'
  link.href = url
  link.click()
  URL.revokeObjectURL(url)
}

export function Program({ request, sidebar }: { request: Request; sidebar?: boolean }) {
  const [view, update] = useState<LiveSnapshot>()
  const [grant, authorize] = useState('')
  const [code, enter] = useState('')
  const [notice, notify] = useState('')
  const [busy, wait] = useState(false)
  const [editing, edit] = useState(false)
  const current = useRef<AbortController | null>(null)
  const container = useRef<HTMLElement>(null)
  const send = useCallback(async (body: object, read = false) => {
    if (current.current) {
      if (read || busy) return
      current.current.abort()
    }
    const active = new AbortController()
    current.current = active
    if (!read) wait(true)
    try {
      const result = await request(body, AbortSignal.any([active.signal, AbortSignal.timeout(8000)]))
      if (active.signal.aborted) return
      if (result.snapshot) {
        const next = result.snapshot
        update(old => old && old.revision > next.revision ? old : next)
        if (read) notify(old => old.startsWith('交互已失效') || old.startsWith('同步失败') ? '' : old)
      } else if (read && result.error) update(undefined)
      if (result.grant) {
        authorize(result.grant)
        enter('')
        edit(false)
      }
      if (result.error?.includes('获取编辑码')) authorize('')
      if (result.error || !read) notify(result.error ?? '')
    } catch {
      if (!active.signal.aborted) notify('同步失败，请刷新查看最新结果。')
    } finally {
      if (current.current === active) {
        current.current = null
        wait(false)
      }
    }
  }, [request, busy])

  useEffect(() => {
    if (busy) return
    const refresh = () => {
      const rect = container.current?.getBoundingClientRect()
      if (!document.hidden && rect && rect.bottom >= 0 && rect.top < window.innerHeight) void send({ op: 'read' }, true)
    }
    refresh()
    const timer = setInterval(refresh, 4000)
    window.addEventListener('focus', refresh)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', refresh)
    }
  }, [send, busy])
  useEffect(() => () => current.current?.abort(), [])
  const act: Act = (action, value) => {
    if (!grant) return edit(true)
    void send({ op: 'act', grant, action, value, revision: view?.revision })
  }
  return <section className="wm-live wm-program" ref={container} aria-label="WorkMate Live">
    <div className="wm-live-row"><strong>WorkMate Live</strong>
      {grant ? <small>{busy ? '正在同步…' : '已连接原卡'}</small> :
        <button type="button" onClick={() => edit(!editing)} aria-expanded={editing}>验证提问人</button>}
    </div>
    {editing && !grant && <form onSubmit={e => {
      e.preventDefault()
      void send({ op: 'pair', code })
    }}>
      <label>在飞书原卡点「获取编辑码」，仅提问人可修改共享结果。
        <input value={code} inputMode="numeric" maxLength={8} autoComplete="off"
          placeholder="8 位编辑码" onChange={e => enter(e.target.value)} /></label>
      <button type="submit" disabled={busy || code.length !== 8}>确认</button>
    </form>}
    {view && sidebar && <p><small>初始说明 · </small>{view.summary.replace(/\*\*([^*]+)\*\*/g, '$1')}</p>}
    {view && <div className="wm-program-view" key={view.revision}>
      {render(view.tree, act, busy || !!view.locked || !grant, 'root')}
    </div>}
    {view && !sidebar && <div className="wm-live-actions">
      <button type="button" disabled={busy || view.locked} onClick={() => downloadResult(view)}>导出当前结果</button>
    </div>}
    {!view && !notice && <small>正在连接原卡…</small>}
    {(view?.locked || notice) && <div role="status" className="wm-live-row">
      <small>{view?.locked ? '原卡正在同步或更新未确认，暂时无法编辑。' : notice}</small>
      <button type="button" onClick={() => { notify(''); void send({ op: 'read' }, true) }}>刷新</button>
    </div>}
  </section>
}
