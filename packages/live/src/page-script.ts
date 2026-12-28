import { parse, tokenizer, type AnyNode, type Expression } from 'acorn'
import { fullAncestor } from 'acorn-walk'
import type { PageActivity } from './page-activity.js'

// No ambient browser globals. All other free identifiers are shadowed outside the
// guest's scope, including browser-specific APIs we haven't encountered before.
const globals = new Set((
  'Math Number String Boolean Array Set Map Date Intl JSON NaN Infinity undefined ' +
  'parseInt parseFloat isNaN isFinite Error TypeError RangeError Uint8Array Uint8ClampedArray Float32Array ' +
  'window document Object devicePixelRatio innerWidth innerHeight performance getComputedStyle ' +
  'setTimeout clearTimeout setInterval clearInterval requestAnimationFrame cancelAnimationFrame ' +
  'addEventListener removeEventListener ResizeObserver Path2D ImageData matchMedia'
).split(' '))

const denied = new Set((
  'fetch XMLHttpRequest WebSocket WebTransport EventSource sendBeacon open location locationbar domain ' +
  'navigator serviceWorker Worker SharedWorker importScripts RTCPeerConnection RTCDataChannel ' +
  'parent top frames self globalThis opener frameElement defaultView contentWindow contentDocument ' +
  'baseURI documentURI referrer files showPicker webkitRTCPeerConnection createAttribute createAttributeNS ' +
  'localStorage sessionStorage indexedDB caches cookie postMessage MessageChannel BroadcastChannel ' +
  'eval Function constructor prototype __proto__ __defineGetter__ __defineSetter__ __lookupGetter__ __lookupSetter__ ' +
  'Reflect Proxy WebAssembly Promise queueMicrotask MutationObserver Image Audio URL Blob FileReader ' +
  'src srcdoc href action formAction ping targetOrigin currentScript scripts nonce write writeln ' +
  'innerHTML outerHTML insertAdjacentHTML setHTML setHTMLUnsafe createContextualFragment parseFromString ' +
  'createRange createDocument implementation execCommand attachShadow setAttributeNS setAttributeNode ' +
  'setAttributeNodeNS attributes getAttributeNode setNamedItem insertRule replaceSync styleSheets importNode ' +
  'getPrototypeOf setPrototypeOf defineProperty defineProperties getOwnPropertyDescriptors getOwnPropertyDescriptor ' +
  'getOwnPropertyNames getOwnPropertySymbols getRootNode ownerDocument view composedPath onmessage ' +
  'call apply bind arguments caller'
).split(' '))

const special = new Set(['createElement', 'createElementNS', 'setAttribute'])
const forbidden = (key: string) => denied.has(key) || key.startsWith('__wm')
const literal = (node?: AnyNode) => node?.type === 'Literal' && typeof node.value === 'string' ? node.value : ''

function permittedCall(name: string, call: AnyNode | undefined, member: AnyNode) {
  if (call?.type !== 'CallExpression' || call.callee !== member) return false
  const attr = name === 'setAttribute'
  const value = literal(call.arguments[name === 'createElementNS' ? 1 : 0])
  if (call.arguments.some(arg => arg.type === 'SpreadElement')) return false
  if (attr) return /^[\w:-]+$/.test(value) &&
    !/^(?:on|href$|xlink:|src|action$|form|type$|nonce$|ping$|is$|xmlns|style$)/i.test(value)
  return /^(?:div|span|button|label|output|input|li|ol|ul|p|strong|small|b|tr|th|td|option|canvas|svg|g|text|tspan|path|circle|rect|ellipse|polygon|polyline|line|defs|linearGradient|radialGradient|stop|title)$/.test(value)
}

function propertyName(key: AnyNode) {
  return key.type === 'Identifier' ? key.name : literal(key)
}

// Never run an unfinished script. Lexing can still reject a forbidden API
// as soon as its identifier is delimited, even inside an unfinished expression.
export function safeScriptPrefix(source: string, inspect: (value: string) => boolean) {
  try {
    let previous: string | undefined
    for (const token of tokenizer(source, { ecmaVersion: 2022 })) {
      if (token.type.label === '[' && (previous === 'window' || previous === 'document')) return false
      previous = token.type.label === 'name' && 'value' in token && typeof token.value === 'string' ? token.value : undefined
      if (token.type.keyword === 'import') return false
      if (!('value' in token) || typeof token.value !== 'string') continue
      if (!inspect(token.value)) return false
      if (token.type.label === 'name' && token.end < source.length &&
          token.value !== 'top' && forbidden(token.value)) return false
    }
    // Validate complete expression fragments too, e.g. a forbidden DOM call.
    // A bare method may still become a permitted call in the next chunk.
    if (/[);\]}]\s*$/.test(source) && !pageScript(source, inspect)) return false
  } catch (error) {
    // A cut in a string literal or escape is normal. The complete script
    // still goes through the full AST validator before it can be activated.
    if (!(error instanceof SyntaxError)) throw error
  }
  return true
}

// WebKit can run srcdoc on the host's event loop. Insert checks at syntax-tree
// boundaries, never in strings, comments or by rewriting the condition's value.
export function pageScript(source: string, inspect: (value: string) => boolean, activity?: PageActivity) {
  const code = '"use strict";\n' + source
  const tree = parse(code, { ecmaVersion: 2022, sourceType: 'script' })
  const shadow = new Set<string>()
  const edits: [number, string][] = []
  let allowed = true
  let count = 0
  function wrap(expr: Expression, prefix: string, suffix: string) {
    edits.push([expr.start, prefix], [expr.end, suffix])
  }
  fullAncestor(tree, (node, _, ancestors) => {
    if (++count > 10000 || ancestors.length > 96) allowed = false
    if (allowed) activity?.observe(node, ancestors)
    switch (node.type) {
      case 'Identifier':
        if (forbidden(node.name)) allowed = false
        if (!globals.has(node.name)) shadow.add(node.name)
        break
      case 'Literal':
        if ('regex' in node || 'bigint' in node || !inspect(literal(node))) allowed = false
        break
      case 'TemplateElement':
        if (!inspect(node.value.cooked ?? node.value.raw)) allowed = false
        break
      case 'MemberExpression': {
        const name = node.computed ? literal(node.property) : propertyName(node.property)
        const parent = ancestors.at(-2)
        const geometry = name === 'top' && node.object.type === 'CallExpression' &&
          node.object.callee.type === 'MemberExpression' && propertyName(node.object.callee.property) === 'getBoundingClientRect'
        if ((!geometry && forbidden(name)) || (special.has(name) && !permittedCall(name, parent, node))) allowed = false
        if (name === 'type' && parent?.type === 'AssignmentExpression' && parent.left === node) allowed = false
        if (node.computed && node.object.type === 'Identifier' && ['window', 'document'].includes(node.object.name)) allowed = false
        if (node.computed) wrap(node.property as Expression, '__wmKey((', '))')
        break
      }
      case 'ObjectPattern':
      case 'ObjectExpression':
        for (const field of node.properties) {
          if (field.type === 'RestElement' || field.type === 'SpreadElement') continue
          const name = propertyName(field.key)
          if (field.computed || forbidden(name) || special.has(name)) allowed = false
        }
        break
      case 'ForStatement':
      case 'ForInStatement':
      case 'ForOfStatement':
      case 'WhileStatement':
      case 'DoWhileStatement':
        edits.push([node.body.start, '{__wmStep();'], [node.body.end, '}'])
        break
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        if (node.async || node.generator) allowed = false
        if (node.body.type === 'BlockStatement') edits.push([node.body.start + 1, '__wmStep();'])
        else wrap(node.body, '(__wmStep(),', ')')
        break
      case 'ImportExpression':
      case 'ClassDeclaration':
      case 'ClassExpression':
      case 'TryStatement':
      case 'TaggedTemplateExpression':
      case 'MetaProperty':
      case 'WithStatement':
        allowed = false
    }
  })
  if (!allowed || shadow.size > 1024) return
  let result = ''
  let end = 0
  for (const [pos, insert] of edits.sort(([a], [b]) => a - b)) {
    result += code.slice(end, pos) + insert
    end = pos
  }
  const body = result + code.slice(end)
  // Validate the generated syntax too. A newline before each closing brace
  // prevents a trailing line comment from absorbing the trusted wrapper.
  const wrapped = '(function(' + [...shadow].join(',') + '){\n(function(){\n' + body + '\n})();\n})();'
  parse('"use strict";\n' + wrapped, { ecmaVersion: 2022 })
  return { body: wrapped, blockedKeys: [...denied, ...special] }
}
