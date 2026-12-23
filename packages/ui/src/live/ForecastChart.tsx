import { useLayoutEffect, useRef } from 'react'
import type { LivePlan } from '@workmate/live'
import { clock, count, forecast } from './scenario.js'

function draw(canvas: HTMLCanvasElement, plan: LivePlan, initial: LivePlan) {
  const ctx = canvas.getContext('2d')
  const width = canvas.clientWidth
  if (!ctx || width < 80) return
  const height = 164
  const scale = window.devicePixelRatio || 1
  canvas.width = Math.round(width * scale)
  canvas.height = height * scale
  ctx.scale(scale, scale)
  const style = getComputedStyle(canvas)
  const color = (name: string) => style.getPropertyValue('--dsw-alias-' + name).trim()
  const muted = color('label-secondary')
  const accent = style.color
  const warn = color('state-warn-label')
  const f = forecast(plan)
  const base = forecast(initial)
  const duration = plan.minutes * 60
  const horizon = Math.max(duration * 1.25, Math.min(f.seconds ?? 0, duration * 3))
  const remaining = (net: number, t: number) => Math.max(0, plan.backlog - net * t)
  const peak = Math.max(1, plan.backlog, remaining(f.net, horizon), remaining(base.net, horizon))
  const x = (time: number) => 5 + (width - 10) * time / horizon
  const y = (n: number) => 134 - 102 * n / peak
  const line = (x1: number, y1: number, x2: number, y2: number, tone: string) => {
    ctx.strokeStyle = tone
    ctx.beginPath()
    ctx.moveTo(x1, y1)
    ctx.lineTo(x2, y2)
    ctx.stroke()
  }
  const label = (text: string, left: number, top: number, tone: string) => {
    ctx.fillStyle = tone
    ctx.font = '12px system-ui'
    const w = ctx.measureText(text).width
    ctx.fillText(text, Math.max(0, Math.min(left - w / 2, width - w)), top)
  }
  ctx.setLineDash([3, 4])
  for (const level of [32, 66, 100, 134]) line(0, level, width, level, color('border-l2'))
  const project = (net: number, tone: string, fill: boolean) => {
    const end = net > 0 ? Math.min(horizon, plan.backlog / net) : horizon
    const xe = x(end)
    line(x(0), y(plan.backlog), xe, y(remaining(net, end)), tone)
    if (!fill) return
    ctx.lineTo(xe, 134)
    ctx.lineTo(x(0), 134)
    ctx.globalAlpha = 0.12
    ctx.fillStyle = tone
    ctx.fill()
    ctx.globalAlpha = 1
  }
  project(base.net, muted, false)
  line(x(duration), 25, x(duration), 136, warn)
  ctx.setLineDash([])
  ctx.lineWidth = 2.5
  project(f.net, accent, true)
  ctx.fillStyle = warn
  ctx.beginPath()
  ctx.arc(x(duration), y(f.remaining), 4, 0, 2 * Math.PI)
  ctx.fill()
  label('目标 ' + f.deadline, x(duration), 16, warn)
  label(count(plan.backlog) + ' 条', 0, 16, muted)
  label('余 ' + count(f.remaining), x(duration), Math.max(42, y(f.remaining) - 11), warn)
  label(plan.at, 0, 154, muted)
  label(clock(plan.at, horizon), width, 154, muted)
  if (width > 350) label(clock(plan.at, horizon / 2), width / 2, 154, muted)
}

export function ForecastChart({ plan, initial }: { plan: LivePlan; initial: LivePlan }) {
  const ref = useRef<HTMLCanvasElement>(null)
  useLayoutEffect(() => {
    const canvas = ref.current!
    const update = () => draw(canvas, plan, initial)
    const size = new ResizeObserver(update)
    size.observe(canvas)
    const theme = new MutationObserver(update)
    theme.observe(document.body, { attributes: true, attributeFilter: ['style', 'data-ds-dark-theme'] })
    update()
    return () => { size.disconnect(); theme.disconnect() }
  }, [plan, initial])
  return <canvas ref={ref} role="img" aria-label={`积压推演，${forecast(plan).target}`} />
}
