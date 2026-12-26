export const PROGRAM_FENCE = 'workmate-live-jsx'

export function liveRequest(text: string) {
  if (/^(?: {4}| {0,3}\t)/.test(text)) return 'auto'
  const prefix = /^(?:\/live(?=\s|$)|交互演示[：:])/iu.exec(text.trimStart())
  if (!prefix) return 'auto'
  return text.trimStart().slice(prefix[0].length).trim() ? 'explicit' : 'empty'
}

export type LiveNode = string | {
  tag: string
  children: LiveNode[]
  attrs: Record<string, string | number>
  style: Record<string, string | number>
  control?: Control
}
export type Control = { id: string; label: string; disabled: boolean } & (
  { kind: 'button'; primary?: boolean; selected?: boolean } |
  { kind: 'number' | 'range'; min: number; max: number; step: number; value: number; unit?: string }
)
export interface LiveAction { id: string; value?: number }
export interface LiveSnapshot { tree: LiveNode; summary: string }
export interface LiveResponse {
  watch?: string
  expires?: number
  next?: string
  share?: string
  ended?: boolean
  snapshot?: LiveSnapshot
  cursor?: string
  unavailable?: boolean
  error?: string
  retryAfterMs?: number
}

export function validInput(c: Control, value: unknown): value is number {
  if (c.kind === 'button' || typeof value !== 'number' || !Number.isFinite(value)) return false
  const steps = (value - c.min) / c.step
  return value >= c.min && value <= c.max && Math.abs(steps - Math.round(steps)) < 1e-7
}

export function controlsOf(tree: LiveNode): Control[] {
  if (typeof tree === 'string') return []
  return tree.control ? [tree.control] : tree.children.flatMap(controlsOf)
}

// Previously published programs sometimes include the current readout in the label.
export function inputLabel(c: Exclude<Control, { kind: 'button' }>) {
  const suffix = String(c.value) + (c.unit ?? '')
  if (!c.label.endsWith(suffix)) return c.label
  const prefix = c.label.slice(0, -suffix.length)
  return /[·:：]\s*$/.test(prefix) ? prefix.replace(/[\s·:：]+$/, '') || c.label : c.label
}

export function describeLive(n: LiveNode): string {
  if (typeof n === 'string') return n
  if (n.control) {
    const c = n.control
    if (c.kind === 'button') return c.selected ? '已选 · ' + c.label : ''
    return inputLabel(c) + ' ' + c.value + (c.unit ?? '')
  }
  const prefix = n.attrs.label ? n.attrs.label + ' ' : ''
  if (n.tag === 'bar') return prefix + n.attrs.value + '%'
  if (n.tag === 'metric' || n.tag === 'swatch') return prefix + n.attrs.value + (n.attrs.unit ?? '')
  const inline = n.children.every(child => typeof child === 'string')
  return prefix + n.children.map(describeLive).filter(Boolean).join(inline ? '' : n.tag === 'tr' ? ' · ' : '\n')
}
