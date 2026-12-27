import {
  defaultTreeAdapter, Parser, serializeOuter, Token, Tokenizer,
  type DefaultTreeAdapterTypes as Tree, type DefaultTreeAdapterMap,
} from 'parse5'
import { MAX_PAGE_BYTES, MAX_PROGRAM_ANSWER } from './index.js'
import { isPagePublic } from './page-privacy.js'
import { pageScript, safeScriptPrefix } from './page-script.js'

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

const MAX_DEPTH = 64
const containers = new Set(['html', 'head', 'body'])
const rasterPrefixes = ['png', 'webp', 'jpeg', 'gif'].map(type => 'data:image/' + type + ';base64,')
const tagNames = [...containers, ...html, ...svg].map(name => name.toLowerCase())

function validAttribute(name: string, value: string, partial = false) {
  if (/^(?:on|srcdoc|srcset|action$|form|ping$|nonce$|target$|is$|xmlns|autofocus|background$|poster$)/i.test(name)) return false
  if (name === 'href') return /^#[\w.-]+$/.test(value) || partial && (value === '' || value === '#')
  if (name === 'src') {
    const lower = value.toLowerCase()
    return rasterPrefixes.some(prefix => partial && prefix.startsWith(lower) ||
      lower.startsWith(prefix) && /^[\w+/]+=*$/.test(value.slice(prefix.length)))
  }
  if (name === 'type' && /^(?:file|password|image|submit)$/i.test(value)) return false
  return !unsafeStyle(value, partial)
}

function unsafeStyle(text: string, partial: boolean) {
  // The only permitted CSS URL is an in-document paint reference. Its closing
  // quote / parenthesis may arrive in the next chunk.
  return cssRequest.test(partial ? text.replace(/url\s*\(\s*['"]?(?:#[\w.-]*['"]?\s*)?$/i, '') : text)
}

// parse5 does not emit an unfinished start tag into the tree. Inspect its
// decoded attributes too, without trying to close the input with synthetic HTML.
class PreviewTokenizer extends Tokenizer {
  get pendingTag() {
    return this.currentToken?.type === Token.TokenType.START_TAG ? this.currentToken : undefined
  }
}

// Check the parser stack before it has to unwind a pathological tree. The
// finished-tree walk also accounts for text, void nodes and HTML reparenting.
class PageParser extends Parser<DefaultTreeAdapterMap> {
  override onItemPush(node: Tree.ParentNode, tag: number, isTop: boolean) {
    if (this.openElements.stackTop > MAX_DEPTH) throw new RangeError('Page nesting limit exceeded')
    super.onItemPush(node, tag, isTop)
  }
}

function readTree(raw: string, streaming: boolean) {
  let incomplete = false
  let invalidCharacter = false
  const parser = new PageParser({
    sourceCodeLocationInfo: streaming,
    onParseError({ code }) {
      if (code === 'missing-doctype') return
      if (code === 'null-character-reference' || code === 'control-character-reference' ||
          code === 'surrogate-character-reference' || code === 'character-reference-outside-unicode-range') invalidCharacter = true
      if (streaming && (code === 'eof-in-tag' || code === 'eof-in-element-that-can-contain-only-text')) return
      incomplete = true
    },
  })
  const tokens = streaming ? new PreviewTokenizer(parser.options, parser) : undefined
  if (tokens) parser.tokenizer = tokens
  parser.tokenizer.write(raw, true)
  return { tree: parser.document, incomplete, invalidCharacter, pending: tokens?.pendingTag }
}

function inspectPage(raw: string, privacy: (text: string) => boolean, streaming: boolean, limit = MAX_PAGE_BYTES) {
  if (typeof raw !== 'string' || raw.length > limit ||
      new TextEncoder().encode(raw).length > limit || !privacy(raw)) return 'rejected' as const
  // A single UTF-16 code unit or incomplete numeric entity may decode to a
  // control character at EOF. Wait for the next unit before parsing that tail.
  const source = streaming ? raw.replace(/(?:[\ud800-\udbff]|&#(?:x[\da-f]*|\d*))$/i, '') : raw
  if (!source.trim()) return
  if (!source.trimStart().startsWith('<') || invalidText.test(source)) return 'rejected' as const
  const inspect = (value: string) => !invalidText.test(value) && !external.test(value) && privacy(value)
  const attribute = ({ name, value }: Token.Attribute, partial = false) =>
    (name === 'src' ? privacy(value) : inspect(value)) && validAttribute(name, value, partial)
  try {
    const { tree, pending, incomplete, invalidCharacter } = readTree(source, streaming)
    if (invalidCharacter) return 'rejected' as const
    if (pending && (!tagNames.some(name => name.startsWith(pending.tagName)) ||
        ((pending.tagName === 'style' || pending.tagName === 'script') && pending.attrs.length) ||
        pending.attrs.some(attr => !attribute(attr, true)))) return 'rejected' as const
    let wait = incomplete || raw !== source || !!pending?.attrs.length
    const roots: Tree.ChildNode[] = []
    const styles: string[] = []
    let script: string | undefined
    let elements = 0
    let valid = true
    function visit(node: Tree.ChildNode, depth: number, root: boolean) {
      if (!valid || depth > MAX_DEPTH) { valid = false; return }
      if (node.nodeName === '#comment' || node.nodeName === '#documentType') return
      if ('value' in node) {
        if (!inspect(node.value)) valid = false
        if (root) roots.push(node)
        return
      }
      if (!('tagName' in node)) return
      const tag = node.tagName
      if (containers.has(tag)) {
        if (node.attrs.some(a => !['lang', 'dir'].includes(a.name) || !inspect(a.value))) valid = false
        for (const child of node.childNodes) visit(child, depth + 1, true)
        return
      }
      const allowed = node.namespaceURI.endsWith('/svg') ? svg : html
      if (!allowed.has(tag) || node.attrs.some(attr => !attribute(attr))) { valid = false; return }
      if (tag === 'style' || tag === 'script') {
        const open = streaming && !node.sourceCodeLocation?.endTag
        const value = node.childNodes.map(child => 'value' in child ? child.value : '').join('')
        const text = open ? value.replace(/<\/(?:style|script)\s*$/i, '') : value
        if (node.attrs.length || !inspect(text) || /<\/(?:style|script)|<!--/i.test(text)) valid = false
        if (tag === 'script') {
          if (!root || script !== undefined || (open && !safeScriptPrefix(text, inspect))) valid = false
          // Never compile or serialize the unfinished guest program.
          script = open ? '' : text
          return
        }
        if (unsafeStyle(text, open)) valid = false
        if (open) wait = true
        else styles.push(text)
      } else if (++elements > 2048) { valid = false; return }
      for (const child of node.childNodes) visit(child, depth + 1, false)
      if (root) roots.push(node)
    }
    for (const node of tree.childNodes) visit(node, 0, true)
    if (!valid) return 'rejected' as const
    const program = pageScript(script ?? '', inspect)
    if (!program) return 'rejected' as const
    if (wait || !elements) return
    return { roots, styles, hasScriptPending: script !== undefined, program }
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof RangeError)) throw error
    return 'rejected' as const
  }
}

type Approved = Exclude<ReturnType<typeof inspectPage>, 'rejected' | undefined>

function executable({ roots, program }: Approved) {
  const markup = roots.map(node => serializeOuter(node)).join('')
  return { markup, ...program }
}

// Parse and serialize only approved nodes. Never interpolate the original HTML
// into the host's script, head or attributes, even after a successful read.
export function compilePage(raw: string, privacy: (text: string) => boolean = () => true) {
  const result = inspectPage(raw, privacy, false)
  if (result && result !== 'rejected') return executable(result)
}

const visual = (node: Tree.ChildNode) => node.nodeName !== 'style'
const previewAdapter: typeof defaultTreeAdapter = {
  ...defaultTreeAdapter,
  getChildNodes: node => defaultTreeAdapter.getChildNodes(node).filter(visual),
}

export function compilePageSource(raw: string, complete: boolean, privacy: (text: string) => boolean) {
  const result = inspectPage(raw, privacy, !complete)
  if (result === 'rejected' || (!result && complete)) return { kind: 'rejected' as const }
  if (!result) return
  const preview = staticFrame(result)
  if (!complete) return preview
  return { kind: 'complete' as const, source: raw, ...executable(result), preview }
}

function staticFrame(result: Approved) {
  return {
    kind: 'streaming' as const,
    markup: result.roots.filter(visual).map(node => serializeOuter(node, { treeAdapter: previewAdapter })).join(''),
    styles: result.styles.join('\n'),
    hasScriptPending: result.hasScriptPending,
  }
}

// Entity escaping can expand an approved page beyond the source budget. Only
// the serialized, script-free preview format may use the larger wire limit.
export function readStaticFrame(frame: unknown) {
  if (!frame || typeof frame !== 'object') return
  const { kind, markup, styles, hasScriptPending } = frame as Record<string, unknown>
  if (kind !== 'streaming' || typeof markup !== 'string' || typeof styles !== 'string' ||
      typeof hasScriptPending !== 'boolean' || markup.length + styles.length > MAX_PROGRAM_ANSWER) return
  const source = '<style>' + styles + '</style>' + markup
  const result = inspectPage(source, isPagePublic, false, MAX_PROGRAM_ANSWER + '<style></style>'.length)
  if (!result || result === 'rejected' || result.hasScriptPending ||
      result.styles.length !== 1 || result.styles[0] !== styles) return
  return staticFrame(result)
}
