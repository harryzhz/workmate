import { createElement, useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { describeLive, validInput, type Control, type LiveNode, type LiveResponse, type LiveSnapshot } from '@workmate/live'

type Request = (body: object, signal: AbortSignal) => Promise<LiveResponse>
type Act = (id: string, value?: number) => void

function Field({ c, act, disabled }: { c: Exclude<Control, { kind: 'button' }>; act: Act; disabled: boolean }) {
  const [draft, setDraft] = useState(String(c.value))
  const submit = () => {
    const n = Number(draft)
    setDraft(String(c.value))
    if (draft && n !== c.value && validInput(c, n)) act(c.id, n)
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
  const body = ['WorkMate Live', describeLive(view.tree), '', '初始说明', view.summary].join('\n')
  const url = URL.createObjectURL(new Blob([body], { type: 'text/plain;charset=utf-8' }))
  const link = document.createElement('a')
  link.download = 'workmate-live.txt'
  link.href = url
  link.click()
  URL.revokeObjectURL(url)
}

export function Program({ request, sidebar }: { request: Request; sidebar?: boolean }) {
  const [view, update] = useState<LiveSnapshot>()
  const [preview, show] = useState<LiveResponse['preview']>()
  const [notice, notify] = useState('')
  const [busy, wait] = useState(false)
  const current = useRef<{ controller: AbortController; read: boolean } | null>(null)
  const container = useRef<HTMLElement>(null)
  const visibilityHint = useId()
  const draft = preview?.id
  const send = useCallback(async (op: string, input: object = {}) => {
    const read = op === 'read'
    if (current.current) {
      if (read || !current.current.read) return
      current.current.controller.abort()
    }
    const controller = new AbortController()
    current.current = { controller, read }
    if (!read) wait(true)
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)])
      const result = await request({ op, draft, revision: view?.revision, ...input }, signal)
      if (controller.signal.aborted) return
      if (result.snapshot || read) {
        update(result.snapshot)
        show(result.preview)
      }
      if (result.error || !read) notify(result.error ?? '')
      else if (draft && !result.preview) notify('试算已结束，当前显示原卡结果。')
      else notify(old => old.startsWith('交互已失效') || old.startsWith('同步失败') ? '' : old)
    } catch {
      if (!controller.signal.aborted) notify('同步失败，请刷新查看最新结果。')
    } finally {
      if (current.current?.controller === controller) {
        current.current = null
        wait(false)
      }
    }
  }, [request, draft, view?.revision])

  useEffect(() => {
    const refresh = () => {
      const rect = container.current?.getBoundingClientRect()
      if (!document.hidden && rect && rect.bottom >= 0 && rect.top < window.innerHeight) void send('read')
    }
    refresh()
    const timer = setInterval(refresh, 4000)
    window.addEventListener('focus', refresh)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', refresh)
    }
  }, [send])
  useEffect(() => () => current.current?.controller.abort(), [])
  const act: Act = (action, value) => void send('preview', { action, value })
  const pending = preview?.submission
  const status = pending ? '试算 ' + pending + ' · 待确认' : preview ? '个人试算 · 未同步' : '原卡已同步'
  return <section className="wm-live wm-program" ref={container} aria-label="WorkMate Live">
    <div className="wm-live-row"><strong>WorkMate Live</strong>
      {view && <small role="status">{view.locked ? '原卡待核实' : status}</small>}
    </div>
    {view && sidebar && <p><small>初始说明 · </small>{view.summary.replace(/\*\*([^*]+)\*\*/g, '$1')}</p>}
    {view && <div className="wm-program-view" key={view.revision}>
      {render(preview?.tree ?? view.tree, act, busy || !!view.locked || !!pending, 'root')}
    </div>}
    {view && !view.locked && <div className="wm-program-trial">
      {!preview && <small>可直接试算，仅原提问人能在飞书原卡确认同步。</small>}
      {preview && <>
        <small>{preview.steps.join(' → ')}</small>
        {pending
          ? <small>请原提问人在 3 分钟内点飞书原卡的「查看试算」，核对试算 {pending} 后点「确认同步」。</small>
          : <small id={visibilityHint}>群聊中，原提问人点「查看试算」后，即使还没点「确认同步」，全群也能看到操作和结果。</small>}
        <div className="wm-live-actions">
          {!pending && <button type="button" aria-describedby={visibilityHint} disabled={busy}
            onClick={() => void send('submit')}>提交试算</button>}
          <button type="button" disabled={busy} onClick={() => void send('discard')}>{pending ? '撤销提交' : '恢复原卡'}</button>
        </div>
        <details><summary>原卡已同步结果</summary><p>{describeLive(view.tree)}</p></details>
      </>}
    </div>}
    {view && !sidebar && <div className="wm-live-actions">
      <button type="button" disabled={busy || view.locked} onClick={() => downloadResult(view)}>
        {preview ? '导出原卡结果' : '导出当前结果'}
      </button>
    </div>}
    {!view && !notice && <small>正在连接原卡…</small>}
    {(view?.locked || notice) && <div role="status" className="wm-live-row">
      <small>{view?.locked ? '原卡正在同步或更新未确认，暂时无法编辑。' : notice}</small>
      <button type="button" onClick={() => { notify(''); void send('read') }}>刷新</button>
    </div>}
  </section>
}
