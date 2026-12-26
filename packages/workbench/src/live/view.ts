import { validInput, type Control, type LiveNode } from '@workmate/live'

const elements = new Set(['section', 'div', 'row', 'p', 'h3', 'strong', 'span', 'ul', 'li', 'table',
  'tr', 'td', 'th', 'bar', 'button', 'input', 'svg'])
const graphics = new Set(['g', 'path', 'line', 'rect', 'circle', 'polyline', 'text'])
const geometry = new Set(['viewBox', 'd', 'points', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy',
  'r', 'rx', 'ry', 'width', 'height', 'strokeWidth', 'fontSize'])
const layout = new Set(['display', 'gridTemplateColumns', 'flexWrap', 'flexDirection', 'alignItems',
  'justifyContent', 'gap', 'padding', 'textAlign', 'fontWeight'])
const invalid = (): never => { throw Error('Invalid Live view') }

const paint = /^(?:none|currentColor|transparent|#[\da-f]{3,4}|#[\da-f]{6}|#[\da-f]{8})$/i
const alpha = /^(?:0(?:\.\d{1,6})?|1(?:\.0{1,6})?|\.\d{1,6})$/
const dash = /^(?:none|\d{1,3}(?:[ ,]+\d{1,3}){0,11})$/

function attributes(input: Record<string, unknown>, svg: boolean) {
  const out: Record<string, string | number> = {}
  for (const [key, value] of Object.entries(input)) {
    if (typeof value !== 'string' && typeof value !== 'number') continue
    const str = String(value)
    if (svg && ['stroke', 'fill'].includes(key)) {
      if (!paint.test(str)) return invalid()
      out[key] = str
    } else if (!svg && key === 'color' && paint.test(str) && str.startsWith('#')) {
      out[key] = str
    } else if (svg && ['opacity', 'fillOpacity', 'strokeOpacity'].includes(key) && alpha.test(str)) {
      out[key] = Number(str)
    } else if (svg && key === 'textAnchor' && ['start', 'middle', 'end'].includes(str)) {
      out[key] = str
    } else if (svg && key === 'strokeDasharray' && dash.test(str)) {
      out[key] = str
    } else if ((svg ? geometry : layout).has(key)) {
      if (svg ? /^[0-9a-zA-Z., +\-]{1,2048}$/.test(str) : /^[a-zA-Z0-9. %\-]{1,64}$/.test(str)) out[key] = value
    }
  }
  return out
}

function control(tag: string, p: Record<string, unknown>, children: LiveNode[], seen: Set<string>): Control {
  const id = p.id
  const label = tag === 'button' ? children.join('') : p.label
  if (typeof id !== 'string' || !/^[a-zA-Z][\w-]{0,39}$/.test(id) || seen.has(id) || seen.size >= 12 ||
      typeof label !== 'string' || !label.trim() || label.length > 60 ||
      children.some(n => typeof n !== 'string')) return invalid()
  seen.add(id)
  const base = { id, label, disabled: p.disabled === true }
  if (tag === 'button') return { ...base, kind: 'button' }
  if (p.type !== 'range' && p.type !== 'number') return invalid()
  const c = { ...base, kind: p.type, min: Number(p.min), max: Number(p.max),
    step: Number(p.step), value: Number(p.value) } as const
  if (![c.min, c.max, c.step, c.value].every(v => Number.isFinite(v) && Math.abs(v) <= 1e12) ||
      c.step <= 0 || c.max <= c.min || !validInput(c, c.value)) return invalid()
  return c
}

// Project only platform-owned fields, even if guest code has replaced JSON.stringify.
export function validateView(raw: unknown, initial: boolean): LiveNode {
  const seen = new Set<string>()
  let remaining = 256
  let textBudget = 6000
  function visit(value: unknown, depth: number, svg: boolean): LiveNode {
    if (--remaining < 0 || depth > 12) return invalid()
    if (typeof value === 'string' || typeof value === 'number') {
      textBudget -= String(value).length
      return textBudget >= 0 ? String(value) : invalid()
    }
    if (!value || typeof value !== 'object') return invalid()
    const { tag, children, props } = value as Record<string, unknown>
    if (typeof tag !== 'string' || !(svg ? graphics : elements).has(tag) ||
        !Array.isArray(children) || !props || typeof props !== 'object') return invalid()
    const p = props as Record<string, unknown>
    const graphic = svg || tag === 'svg'
    const items = children.map(c => visit(c, depth + 1, graphic))
    const attrs = graphic ? attributes(p, true) : {}
    if (tag === 'bar') {
      if (typeof p.value !== 'number' || p.value < 0 || p.value > 100) return invalid()
      attrs.value = p.value
    }
    const style = p.style && typeof p.style === 'object' ? attributes(p.style as Record<string, unknown>, false) : {}
    return { tag, children: items, attrs, style, ...(['button', 'input'].includes(tag)
      ? { control: control(tag, p, items, seen) } : {}) }
  }
  const tree = visit(raw, 0, false)
  if (initial && !seen.size) return invalid()
  return tree
}
