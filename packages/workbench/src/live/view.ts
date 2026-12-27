import { validInput, type Control, type LiveNode } from '@workmate/live'

const elements = new Set(['section', 'div', 'row', 'p', 'h3', 'strong', 'span', 'ul', 'li', 'table',
  'tr', 'td', 'th', 'bar', 'button', 'input', 'svg', 'metric', 'swatch', 'details'])
const graphics = new Set(['g', 'path', 'line', 'rect', 'circle', 'polyline', 'text'])
const geometry = new Set(['viewBox', 'd', 'points', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy',
  'r', 'rx', 'ry', 'width', 'height', 'strokeWidth', 'fontSize'])
const layout = new Map<string, RegExp>([
  ['display', /^(grid|flex|block|inline|inline-flex)$/],
  ['flexWrap', /^(wrap|nowrap)$/],
  ['flexDirection', /^(row|column)$/],
  ['alignItems', /^(stretch|center|start|end|flex-start|flex-end|baseline)$/],
  ['justifyContent', /^(center|start|end|flex-start|flex-end|space-between|space-evenly|space-around)$/],
  ['textAlign', /^(left|right|start|center|end)$/],
  ['fontWeight', /^(normal|bold|[1-9]00)$/],
])
class InvalidSnapshot extends Error {}
const invalid = (): never => { throw new InvalidSnapshot('Invalid legacy page snapshot') }

const paint = /^(?:none|currentColor|transparent|#[\da-f]{3,4}|#[\da-f]{6}|#[\da-f]{8})$/i
const alpha = /^(?:0(?:\.\d{1,6})?|1(?:\.0{1,6})?|\.\d{1,6})$/
const dash = /^(?:none|\d{1,3}(?:[ ,]+\d{1,3}){0,11})$/

function layoutValue(key: string, str: string) {
  if (str.length > 64) return
  if (layout.get(key)?.test(str)) return str
  if (key === 'color' || key === 'backgroundColor') {
    if (/^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(str)) return str
  } else if (key === 'gridTemplateColumns') {
    const count = /^repeat\(\s*([1-8])\s*,\s*1fr\s*\)$/.exec(str)?.[1]
    if (count) return 'repeat(' + count + ', 1fr)'
    if (/^1fr(?: +1fr){0,7}$/.test(str)) return str
  } else if (['gap', 'padding', 'borderRadius'].includes(key) && /^\d{1,2}(?:px)?$/.test(str)) {
    return Math.min(24, parseInt(str, 10))
  }
}

function attributes(input: Record<string, unknown>, svg: boolean) {
  const out: Record<string, string | number> = {}
  for (const [key, value] of Object.entries(input)) {
    if (typeof value !== 'string' && typeof value !== 'number') continue
    const str = String(value)
    if (!svg) {
      const safe = layoutValue(key, str)
      if (safe !== undefined) out[key] = safe
    } else if (['stroke', 'fill'].includes(key)) {
      if (!paint.test(str)) return invalid()
      out[key] = str
    } else if (['opacity', 'fillOpacity', 'strokeOpacity'].includes(key) && alpha.test(str)) {
      out[key] = Number(str)
    } else if (key === 'textAnchor' && ['start', 'middle', 'end'].includes(str)) {
      out[key] = str
    } else if (key === 'strokeDasharray' && dash.test(str)) {
      out[key] = str
    } else if (geometry.has(key) && /^[0-9a-zA-Z., +\-]{1,2048}$/.test(str)) out[key] = value
  }
  return out
}

function caption(value: unknown, max = 60): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f]/.test(value)) return invalid()
  return value.trim()
}

function presentation(tag: string, p: Record<string, unknown>, children: LiveNode[], graphic: boolean) {
  const attrs = graphic ? attributes(p, true) : {}
  if (['metric', 'swatch'].includes(tag) && children.length) return invalid()
  if (tag === 'metric' || tag === 'details' || (['bar', 'svg', 'swatch'].includes(tag) && p.label != null)) {
    attrs.label = caption(p.label)
  }
  if (tag === 'bar') {
    if (typeof p.value !== 'number' || !Number.isFinite(p.value) || p.value < 0 || p.value > 100) return invalid()
    attrs.value = p.value
  } else if (tag === 'swatch') {
    if (typeof p.value !== 'string' || !/^#[\da-f]{6}$/i.test(p.value)) return invalid()
    attrs.value = p.value.toUpperCase()
    if (typeof attrs.label === 'string' && attrs.label.toUpperCase().endsWith(attrs.value)) {
      attrs.label = attrs.label.slice(0, -attrs.value.length).replace(/[\s·:：]+$/, '')
    }
  } else if (tag === 'metric') {
    attrs.value = typeof p.value === 'number' && Number.isFinite(p.value) ? p.value : caption(p.value, 48)
    if (p.unit) attrs.unit = caption(p.unit, 16)
  }
  return attrs
}

function control(tag: string, p: Record<string, unknown>, children: LiveNode[], seen: Set<string>): Control {
  const id = p.id
  const label = tag === 'button' ? children.join('') : p.label
  if (typeof id !== 'string' || !/^[a-zA-Z][\w-]{0,39}$/.test(id) || seen.has(id) || seen.size >= 12 ||
      typeof label !== 'string' || !label.trim() || label.length > 60 ||
      children.some(n => typeof n !== 'string')) return invalid()
  seen.add(id)
  const base = { id, label, disabled: true }
  if (tag === 'button') return { ...base, kind: 'button',
    ...(p.primary === true ? { primary: true } : {}),
    ...(typeof p.selected === 'boolean' ? { selected: p.selected } : {}) }
  if (p.kind !== 'range' && p.kind !== 'number') return invalid()
  const { min, max, step, value } = p
  if (typeof min !== 'number' || typeof max !== 'number' || typeof step !== 'number' || typeof value !== 'number') return invalid()
  const c = { ...base, ...(p.unit ? { unit: caption(p.unit, 16) } : {}), kind: p.kind, min, max, step, value } as const
  if (![c.min, c.max, c.step, c.value].every(v => Number.isFinite(v) && Math.abs(v) <= 1e12) ||
      c.step <= 0 || c.max <= c.min || !validInput(c, c.value)) return invalid()
  return c
}

// Read only the already-rendered legacy tree. Never restore the program or apply its state.
export function legacySnapshot(raw: unknown): LiveNode | undefined {
  const seen = new Set<string>()
  let remaining = 256
  let textBudget = 6000
  function visit(value: unknown, depth: number, svg: boolean): LiveNode {
    if (--remaining < 0 || depth > 12) return invalid()
    if (typeof value === 'string') {
      textBudget -= value.length
      return textBudget >= 0 ? value : invalid()
    }
    if (!value || typeof value !== 'object') return invalid()
    const { tag, children, attrs, style, control: saved } = value as Record<string, unknown>
    if (typeof tag !== 'string' || !(svg ? graphics : elements).has(tag) ||
        !Array.isArray(children) || !attrs || typeof attrs !== 'object') return invalid()
    const graphic = svg || tag === 'svg'
    const items = children.map(c => visit(c, depth + 1, graphic))
    const node: Exclude<LiveNode, string> = {
      tag, children: items, attrs: presentation(tag, attrs as Record<string, unknown>, items, graphic),
      style: style && typeof style === 'object' ? attributes(style as Record<string, unknown>, false) : {},
    }
    if (tag === 'button' || tag === 'input') {
      if (!saved || typeof saved !== 'object') return invalid()
      node.control = control(tag, saved as Record<string, unknown>, items, seen)
    }
    return node
  }
  try {
    return visit(raw, 0, false)
  } catch (error) {
    if (!(error instanceof InvalidSnapshot)) throw error
    return undefined
  }
}
