import type { AnyNode } from 'acorn'
import type { DefaultTreeAdapterTypes as Tree } from 'parse5'

const gesture = /^(?:click|dblclick|input|beforeinput|change|wheel|contextmenu|focus(?:in|out)?|blur|scroll|drag\w*|drop|key\w+|mouse\w+|pointer\w+|touch\w+)$/
const paint = /^(?:fill|stroke|fillRect|strokeRect|fillText|strokeText|drawImage|putImageData|drawArrays|drawElements)$/
const graphic = /^(?:img|input|button|textarea|select|progress|meter|rect|path|circle|ellipse|polygon|polyline|line|use)$/
const hidden = /^(?:style|script|defs|title|desc|symbol|mask|pattern|clipPath)$/

function callback(node?: AnyNode) {
  if (!node || node.type === 'Literal') return false
  if (node.type !== 'ArrowFunctionExpression' && node.type !== 'FunctionExpression') return true
  return node.body.type === 'BlockStatement' ? node.body.body.length > 0 : node.body.type !== 'Literal'
}

function member(node: AnyNode) {
  if (node.type !== 'MemberExpression') return ''
  if (!node.computed && node.property.type === 'Identifier') return node.property.name
  return node.property.type === 'Literal' && typeof node.property.value === 'string' ? node.property.value : ''
}

function isUserHandler(node: AnyNode) {
  if (node.type === 'AssignmentExpression') {
    const name = member(node.left)
    return name.startsWith('on') && gesture.test(name.slice(2)) && callback(node.right)
  }
  if (node.type !== 'CallExpression') return false
  const name = node.callee.type === 'Identifier' ? node.callee.name : member(node.callee)
  if (name !== 'addEventListener' || !callback(node.arguments[1])) return false
  const event = node.arguments[0]
  // Allow delegation and helpers that receive an event name as a parameter.
  return event && (event.type !== 'Literal' || gesture.test(String(event.value)))
}

// Necessary signals only. Actual paint and interaction still need a browser.
// In particular, drawing solely inside an input handler cannot paint on load.
export class PageActivity {
  interactive = false
  renders = false
  canvas = false
  starts = false

  observe(node: AnyNode, ancestors: AnyNode[]) {
    if (isUserHandler(node)) { this.interactive = true; return }
    if (node.type !== 'CallExpression' && node.type !== 'AssignmentExpression') return
    const callee = node.type === 'CallExpression' ? node.callee : node.left
    const name = callee.type === 'Identifier' ? callee.name : member(callee)
    const draw = node.type === 'CallExpression' && paint.test(name)
    const render = draw || /^(?:textContent|innerText|nodeValue|append|appendChild|prepend|insertBefore|replaceChildren|replaceWith|setAttribute)$/.test(name)
    if (render && !ancestors.some(isUserHandler)) {
      this.renders = true
      if (draw) this.canvas = true
    }
    if (this.starts || ancestors.some(n => /^(?:ArrowFunctionExpression|FunctionExpression|FunctionDeclaration)$/.test(n.type))) return
    // Initial draw, a renderer call, a scheduled callback or a resize observer.
    if (render) { this.starts = true; return }
    if (node.type !== 'CallExpression') return
    if (name === 'addEventListener') {
      const event = node.arguments[0]
      this.starts = event?.type === 'Literal' && (event.value === 'DOMContentLoaded' || event.value === 'load')
      return
    }
    this.starts = callee.type !== 'MemberExpression' ||
      /^(?:requestAnimationFrame|setTimeout|setInterval|observe|forEach|map)$/.test(name)
  }
}

function content(roots: Tree.ChildNode[]) {
  const found = { visible: false, canvas: false, checkable: false, focusable: false }
  function visit(node: Tree.ChildNode) {
    if ('value' in node && node.value.trim()) found.visible = true
    if (!('tagName' in node) || hidden.test(node.tagName) ||
        node.attrs.some(a => a.name === 'hidden' || a.name === 'type' && a.value === 'hidden')) return
    if (node.tagName === 'canvas') { found.canvas = true; return }
    if (graphic.test(node.tagName)) found.visible = true
    if (!node.attrs.some(a => a.name === 'disabled')) {
      if (/^(?:button|input|select|textarea)$/.test(node.tagName) || node.attrs.some(a => a.name === 'tabindex')) found.focusable = true
      if (node.tagName === 'input' && node.attrs.some(a => a.name === 'type' && /^(?:radio|checkbox)$/i.test(a.value))) found.checkable = true
    }
    for (const child of node.childNodes) visit(child)
  }
  for (const root of roots) visit(root)
  return found
}

function cssInteraction(css: string, found: ReturnType<typeof content>) {
  // A cosmetic hover/focus on the control itself is not a result. Look for
  // a state that affects another target, including :has() and pseudo-content.
  const rules = css.replace(/"[^"]*"|'[^']*'/g, '""').split(/[{}]/)
  return rules.some((rule, index) => {
    const declarations = rules[index + 1] ?? ''
    const colon = declarations.indexOf(':')
    if (colon < 1 || !declarations.slice(colon + 1).trim()) return false
    return rule.split(',').some(selector => {
      const state = /:(checked|focus(?:-within|-visible)?|hover|active|valid|invalid|in-range|out-of-range)\b/i.exec(selector)
      if (!state) return false
      const name = state[1]!.toLowerCase()
      if (name === 'checked' && !found.checkable || name !== 'hover' && name !== 'active' && !found.focusable) return false
      const target = selector.slice(state.index + state[0].length).trimEnd()
      return selector.includes(':has(') || /[+~>]|\s+\S|::(?:before|after)/.test(target)
    })
  })
}

export function inactiveReason(roots: Tree.ChildNode[], styles: string[], activity: PageActivity) {
  const found = content(roots)
  if (found.canvas && (!activity.canvas || !activity.starts)) return 'empty'
  if (!found.visible && (!activity.renders || !activity.starts)) return 'empty'
  if (!activity.interactive && !styles.some(style => cssInteraction(style, found))) return 'inactive'
}
