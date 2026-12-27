import { createElement, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { describeLive, inputLabel, type Control, type LiveNode, type LiveResponse, type LiveSnapshot } from '@workmate/live'
import { usePageAccess, type PageRequest } from './page-access.js'
import type { StreamingPageFrame } from '@workmate/live/stream-page'
import { SandboxPage } from './SandboxPage.js'

function Field({ c }: { c: Exclude<Control, { kind: 'button' }> }) {
  const range = c.kind === 'range'
  const value = String(c.value)
  const unit = c.unit ?? ''
  const label = inputLabel(c)
  const ticks = (c.max - c.min) / c.step
  const progress = (Number(value) - c.min) * 100 / (c.max - c.min)
  return <label className={range ? 'wm-range' : 'wm-number'}>
    <span className="wm-live-row"><span>{label}</span>
      {range && <output>{value}{unit}</output>}
    </span>
    <input type={c.kind} disabled readOnly aria-label={label}
      min={c.min} max={c.max} step={c.step} aria-valuetext={value + unit}
      style={{ '--progress': progress + '%' } as React.CSSProperties}
      value={value} />
    {range ? <span className="wm-range-scale" aria-hidden="true">
      <span>{c.min}{unit}</span>
      {Number.isInteger(ticks) && ticks > 1 && ticks <= 12 &&
        Array.from({ length: ticks - 1 }, (_, i) => <i key={i} style={{ left: (i + 1) * 100 / ticks + '%' }} />)}
      <span>{c.max}{unit}</span>
    </span> : unit && <small>{unit}</small>}
  </label>
}

function render(n: LiveNode, key: string): ReactNode {
  if (typeof n === 'string') return n
  const c = n.control
  if (c) {
    return c.kind === 'button'
      ? <button type="button" key={c.id} disabled
          aria-pressed={c.selected} className={c.primary ? 'wm-primary' : undefined}>{c.label}</button>
      : <Field key={c.id} c={c} />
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
  const items = n.children.map((item, i) => render(item, key + '.' + i))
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

function PageTools({ reset, children }: { reset?: () => void; children: ReactNode }) {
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
      {reset && <button type="button" onClick={() => { close(); reset() }}>重置页面</button>}
      {children}
    </div>}
  </div>
}

function ExportResult({ snapshot }: { snapshot?: LiveSnapshot }) {
  const [hint, show] = useState(false)
  return <>
    <button type="button" onClick={() => snapshot ? downloadResult(snapshot) : show(true)}>导出当前结果</button>
    {hint && <small role="status">请使用系统截图保存当前结果。</small>}
  </>
}

export function Program({ request, sidebarActions, initial, children, preview, handoff }: {
  request: PageRequest | undefined; preview?: StreamingPageFrame; handoff?: boolean
  sidebarActions?: ReactNode; initial?: LiveResponse; children?: ReactNode
}) {
  const { state, container, retry } = usePageAccess(request, initial, handoff)
  const [generation, reset] = useState(0)
  // Only this mounted instance may carry its last draft through the first
  // read. Any result (including a retryable error) consumes that draft.
  const [held, hold] = useState<StreamingPageFrame>()
  useLayoutEffect(() => {
    if (state) hold(undefined)
    else if (!request && preview) hold(preview)
  }, [state, request, preview])
  if (handoff && state && 'message' in state && !state.retry) return null
  const draft = state ? undefined : held
  if (!request && !draft) return null
  const page = state && 'page' in state ? state.page : undefined
  const snapshot = state && 'snapshot' in state ? state.snapshot : undefined
  return <section className={'wm-live wm-program' + (page || draft ? ' wm-sandbox' : '')}
    ref={container} aria-label="WorkMate 交互页">
    {(page || snapshot || draft) && <>
      {!draft && <PageTools reset={page ? () => reset(n => n + 1) : undefined}>
        {sidebarActions ?? <ExportResult snapshot={snapshot} />}
      </PageTools>}
      <div className="wm-program-view">
        {page ? <SandboxPage key={generation} html={page.html} /> : draft && <SandboxPage key={generation} frame={draft} />}
        {snapshot && render(snapshot.tree, 'root')}
      </div>
      {children}
    </>}
    {!state && !draft && <small>正在加载交互页…</small>}
    {state && 'message' in state && <div role="status" className="wm-live-row">
      <small>{state.message}</small>
      {state.retry && <button type="button" onClick={retry}>重试</button>}
    </div>}
  </section>
}
