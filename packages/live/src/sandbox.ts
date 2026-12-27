import { parse, serializeOuter, type DefaultTreeAdapterTypes as Tree } from 'parse5'
import { MAX_PAGE_BYTES } from './index.js'
import { pageScript } from './page-script.js'

const html = new Set((
  'main section article aside header footer nav figure figcaption div span p br hr b i strong em small sub sup ' +
  'h1 h2 h3 h4 h5 h6 pre code kbd mark time ol ul li dl dt dd table thead tbody tfoot tr th td caption colgroup col ' +
  'label input select option optgroup output button textarea fieldset legend progress meter canvas img style script'
).split(' '))
const svg = new Set((
  'svg g defs title desc path rect circle ellipse polygon polyline line text tspan textPath linearGradient ' +
  'radialGradient stop clipPath mask marker pattern symbol use filter feGaussianBlur feMerge feMergeNode ' +
  'feColorMatrix feOffset feBlend feFlood feComposite feDropShadow'
).split(' '))
const external = /(?:https?|wss?|ftp|file|javascript|vbscript|blob):|\/\/(?=\S)/i
const invalidText = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ud800-\udfff]/u
const cssRequest = /\\|\/\*|@import|@namespace|image-set\s*\(|url\s*\((?!\s*(['"]?)#[\w.-]+\1\s*\))/i

function validAttribute(name: string, value: string) {
  if (/^(?:on|srcdoc|srcset|action$|form|ping$|nonce$|target$|is$|xmlns|autofocus|background$|poster$)/i.test(name)) return false
  if (name === 'href') return /^#[\w.-]+$/.test(value)
  if (name === 'src') return /^data:image\/(?:png|webp|jpeg|gif);base64,[\w+/]+=*$/i.test(value)
  if (name === 'type' && /^(?:file|password|image|submit)$/i.test(value)) return false
  return !cssRequest.test(value)
}

// Parse and serialize only approved nodes. Never interpolate the original HTML
// into the host's script, head or attributes, even after a successful read.
export function compilePage(raw: string, privacy: (text: string) => boolean = () => true) {
  if (typeof raw !== 'string' || raw.length > MAX_PAGE_BYTES || !raw.trimStart().startsWith('<') ||
      new TextEncoder().encode(raw).length > MAX_PAGE_BYTES || invalidText.test(raw) || !privacy(raw)) return
  const inspect = (value: string) => !invalidText.test(value) && !external.test(value) && privacy(value)
  try {
    let valid = true
    const tree = parse(raw, { onParseError: e => { if (e.code !== 'missing-doctype') valid = false } })
    const parts: string[] = []
    let source: string | undefined
    let elements = 0
    function visit(node: Tree.ChildNode, depth: number, root: boolean) {
      if (!valid || depth > 64) { valid = false; return }
      if (node.nodeName === '#comment' || node.nodeName === '#documentType') return
      if ('value' in node) {
        if (!privacy(node.value) || invalidText.test(node.value)) valid = false
        if (root) parts.push(serializeOuter(node))
        return
      }
      if (!('tagName' in node)) return
      const tag = node.tagName
      if (tag === 'html' || tag === 'head' || tag === 'body') {
        if (node.attrs.some(a => !['lang', 'dir'].includes(a.name) || !inspect(a.value))) valid = false
        for (const child of node.childNodes) visit(child, depth + 1, true)
        return
      }
      const isSvg = node.namespaceURI.endsWith('/svg')
      if (!(isSvg ? svg : html).has(tag)) { valid = false; return }
      for (const attr of node.attrs) {
        const safe = attr.name === 'src' ? privacy(attr.value) : inspect(attr.value)
        if (!safe || !validAttribute(attr.name, attr.value)) { valid = false; return }
      }
      if (tag === 'style' || tag === 'script') {
        const text = node.childNodes.map(child => 'value' in child ? child.value : '').join('')
        if (node.attrs.length || !inspect(text) || /<\/(?:style|script)|<!--/i.test(text)) valid = false
        if (tag === 'script') {
          if (!root || source !== undefined) valid = false
          source = text
          return
        }
        if (cssRequest.test(text)) valid = false
      } else if (++elements > 2048) { valid = false; return }
      for (const child of node.childNodes) visit(child, depth + 1, false)
      if (root) parts.push(serializeOuter(node))
    }
    for (const node of tree.childNodes) visit(node, 0, true)
    if (!valid || elements === 0) return
    const script = pageScript(source ?? '', inspect)
    if (script) return { markup: parts.join(''), ...script }
  } catch (error) {
    // Invalid syntax and pathological nesting are untrusted input, not a server error.
    if (!(error instanceof SyntaxError || error instanceof RangeError)) throw error
  }
}
