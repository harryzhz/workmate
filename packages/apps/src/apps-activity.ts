import type { AnyNode, Pattern, Program } from 'acorn'
import { recursive, type RecursiveVisitors, type WalkerCallback } from 'acorn-walk'
import type { DefaultTreeAdapterTypes as Tree } from 'parse5'
import { hasCssInteraction } from './apps-css.js'

const MAX_CALL_DEPTH = 24
const STARTUP_BUDGET = 200_000
const gesture = /^(?:click|dblclick|input|beforeinput|change|wheel|contextmenu|focus(?:in|out)?|blur|scroll|drag\w*|drop|key\w+|mouse\w+|pointer\w+|touch\w+)$/
const paint = /^(?:fill|stroke|fillRect|strokeRect|fillText|strokeText|drawImage|putImageData|drawArrays|drawElements)$/
const graphic = /^(?:img|input|button|textarea|select|progress|meter|rect|path|circle|ellipse|polygon|polyline|line|use)$/
const hidden = /^(?:style|script|defs|title|desc|symbol|mask|pattern|clipPath)$/

type Reference = {
  node: AnyNode
  scope: Scope
  members?: Map<string, Reference | undefined>
  observer?: Reference
  canvasTarget?: Reference
  // A new element is detached (null) until inserted. Its container may
  // itself be a new element that is mounted later in the startup sequence.
  container?: Reference | null
  items?: (Reference | undefined)[]
}

class Scope {
  readonly locals = new Map<string, Reference | undefined>()

  constructor(readonly parent?: Scope, readonly result: { value?: Reference } = {},
    readonly receiver?: Reference) {}

  owner(name: string): Scope {
    return this.locals.has(name) || !this.parent ? this : this.parent.owner(name)
  }

  bind(pattern: Pattern, value?: Reference) {
    if (pattern.type === 'Identifier') this.locals.set(pattern.name, value)
    if (pattern.type === 'AssignmentPattern') this.bind(pattern.left, value)
    if (pattern.type === 'ObjectPattern') {
      for (const field of pattern.properties) {
        if (field.type === 'Property') this.bind(field.value, value?.members?.get(key(field.key)))
      }
    }
  }
}

function key(node: AnyNode, computed = false) {
  if (!computed && node.type === 'Identifier') return node.name
  if (node.type === 'TemplateLiteral' && !node.expressions.length) return node.quasis[0]?.value.cooked ?? ''
  return node.type === 'Literal' && typeof node.value === 'string' ? node.value : ''
}

function callable(node?: AnyNode) {
  return node?.type === 'FunctionDeclaration' || node?.type === 'FunctionExpression' || node?.type === 'ArrowFunctionExpression'
}

function canChangeApps(node?: AnyNode | null): boolean {
  if (!node || callable(node)) return false
  switch (node.type) {
    case 'Literal': case 'Identifier': case 'EmptyStatement': case 'MemberExpression': return false
    case 'UnaryExpression': return node.operator === 'delete' || canChangeApps(node.argument)
    case 'VariableDeclaration': return node.declarations.some(decl => canChangeApps(decl.init))
    case 'ExpressionStatement': return canChangeApps(node.expression)
    case 'BlockStatement':
      for (const stmt of node.body) {
        if (stmt.type === 'ReturnStatement') return canChangeApps(stmt.argument)
        if (canChangeApps(stmt)) return true
      }
      return false
    default: return true
  }
}

// Follow only startup edges in the approved AST. Registering a gesture never
// visits its callback body. A separate explicit call to that same function can.
export class AppsActivity {
  interactive = false
  renders = false
  canvas = false
  private readonly active = new Set<AnyNode>()
  private readonly values = new WeakMap<AnyNode, Reference>()
  private readonly handlers = new WeakMap<AnyNode, boolean>()
  private readonly bindings = new Map<Reference, Set<string>>()
  private readonly painted = new Set<Reference>()
  // Calls, loop bodies and attachment edges share a single traversal budget.
  private remaining = STARTUP_BUDGET
  private conditional = false

  inspect(tree: Program) {
    const root = new Scope()
    const globalRef = (): Reference => ({ node: tree, scope: root })
    root.locals.set('window', globalRef())
    root.locals.set('document', { ...globalRef(), members: new Map([['body', globalRef()], ['documentElement', globalRef()]]) })
    recursive(tree, root, this.visitors)
    // Both bindings and paints can precede insertion into the document.
    for (const target of this.painted) {
      if (!this.mounted(target)) continue
      this.canvas = this.renders = true
      break
    }
    for (const [target, events] of this.bindings) {
      if (events.size && this.mounted(target)) { this.interactive = true; break }
    }
  }

  private mounted(element: Reference) {
    let current: Reference | null | undefined = element
    const seen = new Set<Reference>()
    while (current && !seen.has(current) && this.remaining-- > 0) {
      seen.add(current)
      current = current.container
    }
    return current === undefined
  }

  private bindHandler(target: Reference | undefined, handler: Reference | undefined, property?: string) {
    if (!this.hasHandler(handler)) {
      if (target && property && !this.conditional) this.bindings.get(target)?.delete(property)
      return
    }
    if (!target) { this.interactive = true; return }
    const events = this.bindings.get(target) ?? new Set<string>()
    // Clearing an on* property cannot remove an independently registered listener.
    events.add(property ?? 'addEventListener')
    this.bindings.set(target, events)
  }

  private hasHandler(ref?: Reference) {
    if (!callable(ref?.node)) return false
    const known = this.handlers.get(ref.node)
    if (known !== undefined) return known
    const active = canChangeApps(ref.node.body)
    this.handlers.set(ref.node, active)
    return active
  }

  private ref(node: AnyNode | undefined, scope: Scope): Reference | undefined {
    if (!node) return
    if (node.type === 'Identifier') return scope.owner(node.name).locals.get(node.name)
    if (node.type === 'ThisExpression') return scope.receiver
    if (node.type === 'MemberExpression') {
      return this.ref(node.object, scope)?.members?.get(key(node.property, node.computed))
    }
    return this.values.get(node) ?? { node, scope }
  }

  private follow(ref: Reference | undefined, args: (Reference | undefined)[], visit: WalkerCallback<Scope>, receiver?: Reference) {
    if (!ref || !callable(ref.node)) return
    const fn = ref.node
    // Bound repeated calls as well as mutually recursive helpers. The source
    // and syntax tree have already passed the compiler's size and depth caps.
    if (this.active.has(fn) || this.active.size >= MAX_CALL_DEPTH || this.remaining < fn.end - fn.start) return
    this.remaining -= fn.end - fn.start
    this.active.add(fn)
    const scope = new Scope(ref.scope, {}, fn.type === 'ArrowFunctionExpression' ? ref.scope.receiver : receiver)
    if (fn.id) scope.locals.set(fn.id.name, ref)
    fn.params.forEach((param, i) => scope.bind(param, args[i]))
    visit(fn.body, scope)
    this.active.delete(fn)
    return fn.body.type === 'BlockStatement' ? scope.result.value : this.ref(fn.body, scope)
  }

  private block(node: Program | Extract<AnyNode, { type: 'BlockStatement' }>, outer: Scope, visit: WalkerCallback<Scope>) {
    const scope = new Scope(outer, outer.result, outer.receiver)
    for (const stmt of node.body) {
      if (stmt.type === 'FunctionDeclaration') scope.bind(stmt.id, { node: stmt, scope })
      if (stmt.type === 'VariableDeclaration') for (const decl of stmt.declarations) scope.bind(decl.id)
    }
    for (const stmt of node.body) {
      visit(stmt, scope)
      if (stmt.type === 'ReturnStatement' || stmt.type === 'ThrowStatement' ||
          stmt.type === 'BreakStatement' || stmt.type === 'ContinueStatement') return stmt.type
    }
  }

  private call(node: Extract<AnyNode, { type: 'CallExpression' }>, scope: Scope, visit: WalkerCallback<Scope>) {
    const { callee } = node
    visit(callee, scope)
    for (const arg of node.arguments) visit(arg, scope)
    const args = node.arguments.map(arg => this.ref(arg, scope))
    const member = callee.type === 'MemberExpression' ? callee : undefined
    const receiver = member && this.ref(member.object, scope)
    const name = member ? key(member.property, member.computed) : key(callee)
    const target = this.ref(callee, scope)
    if (target) {
      const result = this.follow(target, args, visit, receiver)
      this.values.set(node, result ?? { node, scope })
      return
    }
    const [first, second] = args
    if (name === 'addEventListener') {
      const event = first && key(first.node)
      if (event === 'load' || event === 'DOMContentLoaded') this.follow(second, [], visit)
      else if (event && gesture.test(event)) this.bindHandler(receiver, second)
    } else if (/^(?:requestAnimationFrame|setTimeout|setInterval)$/.test(name)) {
      this.follow(first, [], visit)
    } else if (member && /^(?:forEach|map)$/.test(name)) {
      const items = this.iterate(receiver, first, visit)
      if (name === 'map') this.values.set(node, { node, scope, items })
    } else if (name === 'push' && receiver?.items) {
      receiver.items.push(...args)
    } else if (member && /^(?:createElement|createElementNS)$/.test(name)) {
      this.values.set(node, { node, scope, container: null })
    } else if (name === 'observe') {
      this.follow(receiver?.observer, [], visit)
    } else if (member && name === 'getContext') {
      this.values.set(node, { node, scope, canvasTarget: receiver ?? { node: member.object, scope } })
    } else if (member && paint.test(name) && receiver?.canvasTarget) {
      this.painted.add(receiver.canvasTarget)
    } else if (member && name === 'remove' && receiver) {
      receiver.container = null
    } else if (member && name === 'removeChild' && first) {
      first.container = null
    } else if (member && /^(?:append|appendChild|prepend|insertBefore|replaceChildren|replaceChild|replaceWith|before|after)$/.test(name)) {
      this.renders = true
      this.mount(name, receiver, node.arguments, scope)
      if (name === 'appendChild' && first) this.values.set(node, first)
      if (name === 'replaceWith' && receiver) receiver.container = null
      if (name === 'replaceChild' && second) second.container = null
    }
  }

  private mount(name: string, receiver: Reference | undefined, args: AnyNode[], scope: Scope) {
    const container = /^(?:before|after|replaceWith)$/.test(name) ? receiver?.container : receiver
    for (const arg of args) {
      const children = arg.type === 'SpreadElement' ? this.ref(arg.argument, scope)?.items : [this.ref(arg, scope)]
      for (const child of children ?? []) {
        if (this.remaining-- <= 0) return
        if (child) child.container = container
      }
      if (/^(?:insertBefore|replaceChild|appendChild)$/.test(name)) break
    }
  }

  private iterate(receiver: Reference | undefined, fn: Reference | undefined, visit: WalkerCallback<Scope>) {
    if (!callable(fn?.node) || this.active.has(fn.node)) return []
    if (!receiver?.items) return [this.follow(fn, [], visit)]
    const result = []
    const length = receiver.items.length
    for (let i = 0; i < length; i++) {
      if (this.remaining < fn.node.end - fn.node.start || this.active.size >= MAX_CALL_DEPTH) break
      result.push(this.follow(fn, [receiver.items[i]], visit))
    }
    return result
  }

  private forOf(node: Extract<AnyNode, { type: 'ForOfStatement' }>, scope: Scope, visit: WalkerCallback<Scope>) {
    const { left, right, body } = node
    visit(right, scope)
    // Unknown collections retain a single symbolic visit. Snapshot a known
    // list's length so pushes in the loop cannot extend the traversal.
    const items = this.ref(right, scope)?.items
    const length = items?.length ?? 1
    const cost = left.end - left.start + body.end - body.start
    const declaration = left.type === 'VariableDeclaration'
    const pattern = declaration ? left.declarations[0]!.id : left
    for (let i = 0; i < length && this.remaining >= cost; i++) {
      this.remaining -= cost
      const iteration = new Scope(scope, scope.result, scope.receiver)
      const binding = declaration && left.kind !== 'var' ? iteration : scope
      const owner = !declaration && pattern.type === 'Identifier' ? scope.owner(pattern.name) : binding
      owner.bind(pattern, items?.[i])
      if (body.type !== 'BlockStatement') visit(body, iteration)
      else {
        const exit = this.block(body, iteration, visit)
        if (exit && exit !== 'ContinueStatement') break
      }
    }
  }

  // An indeterminate branch may install a handler, but cannot establish
  // that a previously installed handler has definitely been cleared.
  private optional(node: AnyNode, scope: Scope, visit: WalkerCallback<Scope>) {
    const saved = this.conditional
    this.conditional = true
    visit(node, scope)
    this.conditional = saved
  }

  private readonly visitors: RecursiveVisitors<Scope> = {
    Program: (node, scope, visit) => this.block(node, scope, visit),
    BlockStatement: (node, scope, visit) => this.block(node, scope, visit),
    Function: () => { /* Only a reachable call enters a function. */ },
    VariableDeclarator: (node, scope, visit) => {
      if (!node.init) return
      visit(node.init, scope)
      scope.bind(node.id, this.ref(node.init, scope))
    },
    ReturnStatement: (node, scope, visit) => {
      if (!node.argument) return
      visit(node.argument, scope)
      scope.result.value = this.ref(node.argument, scope)
    },
    ArrayExpression: (node, scope, visit) => {
      const items = []
      for (const item of node.elements) {
        if (!item) continue
        visit(item, scope)
        items.push(this.ref(item, scope))
      }
      this.values.set(node, { node, scope, items })
    },
    ObjectExpression: (node, scope, visit) => {
      const members = new Map<string, Reference | undefined>()
      for (const field of node.properties) {
        visit(field, scope)
        if (field.type === 'Property' && field.kind === 'init') members.set(key(field.key), this.ref(field.value, scope))
      }
      this.values.set(node, { node, scope, members })
    },
    AssignmentExpression: (node, scope, visit) => {
      visit(node.left, scope)
      if (node.operator === '||=' || node.operator === '??=') {
        if (callable(this.ref(node.left, scope)?.node)) return
      }
      visit(node.right, scope)
      const value = this.ref(node.right, scope)
      if (node.left.type === 'Identifier') scope.owner(node.left.name).bind(node.left, value)
      if (node.left.type !== 'MemberExpression') return
      const name = key(node.left.property, node.left.computed)
      const receiver = this.ref(node.left.object, scope)
      if (receiver && name) (receiver.members ??= new Map()).set(name, value)
      if (name.startsWith('on') && gesture.test(name.slice(2))) this.bindHandler(receiver, value, name)
      if (/^(?:textContent|innerText|nodeValue)$/.test(name)) this.renders = true
    },
    CallExpression: (node, scope, visit) => this.call(node, scope, visit),
    NewExpression: (node, scope, visit) => {
      for (const arg of node.arguments) visit(arg, scope)
      if (key(node.callee) === 'ResizeObserver') {
        this.values.set(node, { node, scope, observer: this.ref(node.arguments[0], scope) })
      }
    },
    IfStatement: (node, scope, visit) => this.branch(node, scope, visit),
    ConditionalExpression: (node, scope, visit) => this.branch(node, scope, visit),
    ForOfStatement: (node, scope, visit) => this.forOf(node, scope, visit),
    WhileStatement: (node, scope, visit) => {
      visit(node.test, scope)
      const test = this.ref(node.test, scope)?.node
      if (test?.type !== 'Literal') this.optional(node.body, scope, visit)
      else if (test.value) visit(node.body, scope)
    },
    LogicalExpression: (node, scope, visit) => {
      visit(node.left, scope)
      const left = this.ref(node.left, scope)
      if (left?.node.type === 'Literal') {
        const value = left.node.value
        const useLeft = node.operator === '&&' ? !value : node.operator === '||' ? !!value : value != null
        if (useLeft) { this.values.set(node, left); return }
      }
      if (left?.node.type === 'Literal') visit(node.right, scope)
      else this.optional(node.right, scope, visit)
      const right = this.ref(node.right, scope)
      if (right) this.values.set(node, right)
    },
  }

  private branch(node: Extract<AnyNode, { type: 'IfStatement' | 'ConditionalExpression' }>, scope: Scope, visit: WalkerCallback<Scope>) {
    visit(node.test, scope)
    const test = this.ref(node.test, scope)?.node
    const known = test?.type === 'Literal' ? !!test.value : undefined
    if (known === undefined) {
      this.optional(node.consequent, scope, visit)
      if (node.alternate) this.optional(node.alternate, scope, visit)
      return
    }
    const selected = known ? node.consequent : node.alternate
    if (!selected) return
    visit(selected, scope)
    if (node.type === 'ConditionalExpression') {
      const result = this.ref(selected, scope)
      if (result) this.values.set(node, result)
    }
  }
}

export function inactiveReason(roots: Tree.ChildNode[], styles: string[], activity: AppsActivity) {
  let visible = activity.renders
  let canvas = false
  function visit(node: Tree.ChildNode) {
    if ('value' in node && node.value.trim()) visible = true
    if (!('tagName' in node) || hidden.test(node.tagName) ||
        node.attrs.some(a => a.name === 'hidden' || a.name === 'type' && a.value === 'hidden')) return
    if (node.tagName === 'canvas') { canvas = true; return }
    if (graphic.test(node.tagName)) visible = true
    for (const child of node.childNodes) visit(child)
  }
  for (const root of roots) visit(root)
  if (!visible || (canvas && !activity.canvas)) return 'empty'
  if (!activity.interactive && !hasCssInteraction(roots, styles)) return 'inactive'
}
