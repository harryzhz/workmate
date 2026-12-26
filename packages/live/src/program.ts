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
  { kind: 'button' } |
  { kind: 'number' | 'range'; min: number; max: number; step: number; value: number }
)
export interface LiveAction { id: string; value?: number }
export interface LiveSnapshot { revision: number; tree: LiveNode; summary: string; locked?: boolean }
export interface LiveReview { ticket: string; steps: readonly string[]; tree: LiveNode; submission: number }
export class LiveReviewError extends Error {}
export interface LiveResponse {
  snapshot?: LiveSnapshot
  preview?: { id: string; tree: LiveNode; submission?: number; steps: string[] }
  error?: string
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

export function describeLive(n: LiveNode): string {
  if (typeof n === 'string') return n
  if (n.control) return n.control.kind === 'button' ? '' : n.control.label + ' ' + n.control.value
  if (n.tag === 'bar') return n.attrs.value + '%'
  const inline = n.children.every(child => typeof child === 'string')
  return n.children.map(describeLive).filter(Boolean).join(inline ? '' : n.tag === 'tr' ? ' · ' : '\n')
}
