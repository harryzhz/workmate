import { createElement, useEffect, useRef, useState, type ReactNode } from 'react'
import { describeLive, inputLabel, validInput, type Control, type LiveNode, type LiveResponse, type LiveSnapshot } from '@workmate/live'

type Request = (body: object, signal: AbortSignal) => Promise<LiveResponse>
type Act = (id: string, value?: number) => void

function Field({ c, act, disabled, busy }: {
  c: Exclude<Control, { kind: 'button' }>; act: Act; disabled: boolean; busy: boolean
}) {
  const [draft, setDraft] = useState<string>()
  const range = c.kind === 'range'
  const value = draft ?? String(c.value)
  const unit = c.unit ?? ''
  const label = inputLabel(c)
  const ticks = (c.max - c.min) / c.step
  const progress = (Number(value) - c.min) * 100 / (c.max - c.min)
  useEffect(() => { if (!busy) setDraft(undefined) }, [busy, c.value])
  const submit = () => {
    if (disabled || range) return
    const n = Number(value)
    if (!value || n === c.value || !validInput(c, n)) return setDraft(undefined)
    act(c.id, n)
  }
  return <label className={range ? 'wm-range' : 'wm-number'}>
    <span className="wm-live-row"><span>{label}</span>
      {range && <output>{value}{unit}</output>}
    </span>
    <input type={c.kind} disabled={disabled} aria-label={label}
      min={c.min} max={c.max} step={c.step} aria-valuetext={value + unit}
      style={{ '--progress': progress + '%' } as React.CSSProperties}
      value={value} onChange={e => {
        const next = e.currentTarget.value
        setDraft(next)
        if (range && validInput(c, Number(next))) act(c.id, Number(next))
      }}
      onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }} onBlur={submit} />
    {range ? <span className="wm-range-scale" aria-hidden="true">
      <span>{c.min}{unit}</span>
      {Number.isInteger(ticks) && ticks > 1 && ticks <= 12 &&
        Array.from({ length: ticks - 1 }, (_, i) => <i key={i} style={{ left: (i + 1) * 100 / ticks + '%' }} />)}
      <span>{c.max}{unit}</span>
    </span> : unit && <small>{unit}</small>}
  </label>
}

function render(n: LiveNode, act: Act, busy: boolean, key: string): ReactNode {
  if (typeof n === 'string') return n
  const c = n.control
  if (c) {
    const disabled = c.disabled
    return c.kind === 'button'
      ? <button type="button" key={c.id} disabled={disabled}
          aria-pressed={c.selected} className={c.primary ? 'wm-primary' : undefined}
          onClick={() => act(c.id)}>{c.label}</button>
      : <Field key={c.id} c={c} act={act} disabled={disabled} busy={busy} />
  }
  const { label, ...attrs } = n.attrs
  if (n.tag === 'metric') return <div key={key} className="wm-metric">
    <span>{label}</span><b>{attrs.value}{attrs.unit && <small>{attrs.unit}</small>}</b>
  </div>
  if (n.tag === 'swatch') return <div key={key} className="wm-swatch">
    <span style={{ backgroundColor: String(attrs.value) }} />
    <span className="wm-live-row">{label}<code>{attrs.value}</code></span>
  </div>
  if (n.tag === 'bar') return <div key={key} className="wm-meter">
    <span className="wm-live-row">{label}<output>{attrs.value}%</output></span>
    <progress aria-label={String(label || '进度')} max={100} value={attrs.value} />
  </div>
  const items = n.children.map((item, i) => render(item, act, busy, key + '.' + i))
  if (n.tag === 'details') return <details key={key}><summary>{label}</summary>{items}</details>
  const tag = n.tag === 'row' ? 'div' : n.tag
  const children = tag === 'table' ? <tbody>{items}</tbody> : items
  const { color, backgroundColor, ...style } = n.style
  if (backgroundColor) style['--cell-color'] = backgroundColor
  else if (color) style.color = 'color-mix(in srgb, ' + color + ' 66%, var(--live-ink))'
  const classes = [n.tag === 'row' && 'wm-live-actions', backgroundColor && 'wm-live-cell',
    style.gridTemplateColumns && 'wm-live-grid'].filter(Boolean).join(' ')
  return createElement(tag, { key, ...attrs, style, className: classes || undefined,
    ...(tag === 'svg' && label ? { role: 'img', 'aria-label': String(label) } : {}),
  }, children)
}

function downloadResult(view: LiveSnapshot) {
  const body = ['WorkMate 交互页', describeLive(view.tree)].join('\n')
  const url = URL.createObjectURL(new Blob([body], { type: 'text/plain;charset=utf-8' }))
  const link = document.createElement('a')
  link.download = 'workmate-pages.txt'
  link.href = url
  link.click()
  URL.revokeObjectURL(url)
}

type Operation = { op: 'read' } | { op: 'reset' } | { op: 'act'; action: string; value?: number }

// Run actions in order. During a drag only the latest unsent value matters.
// A reset or a new answer detaches the entire queue, including late responses.
function useProgram(request: Request, initial?: LiveSnapshot) {
  const [view, update] = useState<LiveSnapshot | undefined>(initial)
  const [notice, notify] = useState<{ message: string; retry?: boolean }>()
  const [busy, wait] = useState(false)
  const container = useRef<HTMLElement>(null)
  const send = useRef<(op: Operation) => void>(() => {})
  useEffect(() => {
    let cursor: string | undefined
    let current: AbortController | undefined
    let reading = false
    const pending: Operation[] = []
    async function run(op: Operation) {
      reading = op.op === 'read'
      if (!reading) wait(true)
      const controller = new AbortController()
      current = controller
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)])
      try {
        while (true) {
          const result = await request({ ...op, cursor }, signal)
          if (controller.signal.aborted) return
          signal.throwIfAborted()
          if (result.unavailable || result.ended) {
            pending.length = 0
            cursor = undefined
            update(undefined)
            notify({ message: result.error || '交互页已失效。' })
            return
          }
          if (result.retryAfterMs) {
            await new Promise<void>(resolve => setTimeout(resolve, Math.min(1000, result.retryAfterMs!)))
            signal.throwIfAborted()
            continue
          }
          if (reading && !result.snapshot) throw Error('无法加载交互页')
          if (result.snapshot) {
            cursor = result.cursor
            update(result.snapshot)
          }
          if (result.error) pending.length = 0
          notify(result.error ? { message: result.error } : undefined)
          return
        }
      } catch {
        if (controller.signal.aborted) return
        pending.length = 0
        update(undefined)
        notify({ message: '交互页加载失败', retry: true })
      } finally {
        if (current === controller) {
          current = undefined
          const next = pending.shift()
          if (next) void run(next)
          else wait(false)
        }
      }
    }

    send.current = op => {
      if (current) {
        if (op.op === 'read') return
        if (reading || op.op === 'reset') {
          pending.length = 0
          current.abort()
        } else {
          const last = pending.at(-1)
          if (op.value !== undefined && last?.op === 'act' && last.action === op.action) pending.pop()
          if (pending.length >= 32) return notify({ message: '操作过快，请稍后重试。' })
          pending.push(op)
          return
        }
      }
      void run(op)
    }
    const refresh = () => {
      const rect = container.current?.getBoundingClientRect()
      if (!document.hidden && rect && rect.bottom >= 0 && rect.top < window.innerHeight) send.current({ op: 'read' })
    }
    // An accepted sidebar switch already supplied its first authorized read.
    if (!initial) refresh()
    const timer = setInterval(refresh, 4000)
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('focus', refresh)
    return () => {
      pending.length = 0
      current?.abort()
      current = undefined
      clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
      window.removeEventListener('focus', refresh)
    }
  }, [request, initial])
  return { view, notice, busy, container, send }
}

function PageTools({ reset, children }: { reset: () => void; children: ReactNode }) {
  const [open, toggle] = useState(false)
  const tools = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const close = () => {
    toggle(false)
    trigger.current?.focus()
  }
  useEffect(() => {
    if (!open) return
    const dismiss = (event: Event) => {
      if (!tools.current?.contains(event.target as Node)) toggle(false)
    }
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('focusin', dismiss)
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      document.removeEventListener('focusin', dismiss)
    }
  }, [open])
  return <div className="wm-page-tools" ref={tools} onKeyDown={event => {
    if (open && event.key === 'Escape') {
      event.stopPropagation()
      close()
    }
  }}>
    <button type="button" ref={trigger} aria-label="交互页操作" aria-expanded={open}
      onClick={() => toggle(!open)}>•••</button>
    {open && <div className="wm-page-options" role="group" aria-label="交互页操作">
      <button type="button" onClick={() => { close(); reset() }}>重置页面</button>
      {children}
    </div>}
  </div>
}

export function Program({ request, sidebarActions, initial, children }: {
  request: Request; sidebarActions?: ReactNode; initial?: LiveSnapshot; children?: ReactNode
}) {
  const { view, notice, busy, container, send } = useProgram(request, initial)
  const act: Act = (action, value) => send.current({ op: 'act', action, value })
  return <section className="wm-live wm-program" ref={container} aria-label="WorkMate 交互页">
    {view && <>
      <PageTools reset={() => send.current({ op: 'reset' })}>
        {sidebarActions ?? <button type="button" disabled={busy} onClick={() => downloadResult(view)}>导出当前结果</button>}
      </PageTools>
      <div className="wm-program-view" aria-busy={busy}>
        {render(view.tree, act, busy, 'root')}
      </div>
      {children}
    </>}
    {!view && !notice && <small>正在加载交互页…</small>}
    {notice && <div role="status" className="wm-live-row">
      <small>{notice.message}</small>
      {notice.retry && <button type="button" onClick={() => send.current({ op: 'read' })}>重试</button>}
    </div>}
  </section>
}
