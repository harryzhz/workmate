import {
  defaultTreeAdapter, Parser, serializeOuter, Token, Tokenizer,
  type DefaultTreeAdapterTypes as Tree, type DefaultTreeAdapterMap,
} from 'parse5'
import { MAX_APPS_BYTES, MAX_PROGRAM_ANSWER } from './program.js'
import { isAppsPublic } from './apps-privacy.js'
import { appsScript, safeScriptPrefix } from './apps-script.js'
import { previewControls } from './apps-css.js'
import { inactiveReason, AppsActivity } from './apps-activity.js'
import { repairApps, type AppsRepair } from './apps-repair.js'

export type { AppsRepair }
type Mode = 'streaming' | 'published' | 'candidate'
export type AppsDetail = 'unsupported-tag' | 'unsupported-attribute' | 'restricted-style' | 'restricted-script'
type Diagnostic = AppsIssue | AppsDetail
export type AppsIssue = 'oversize' | 'privacy' | 'syntax' | 'unsafe' | 'empty' | 'inactive'

const fixes: Record<Diagnostic, string> = {
  oversize: '精简 Apps 源码至 48 KiB 以内。',
  privacy: '移除页面中的敏感信息和私有链接。',
  syntax: '直接提供 UTF-8 HTML 片段，不加正文或代码围栏。检查闭合标签和脚本语法。',
  unsafe: '仅使用沙箱允许的标签、样式和本地操作，移除外部资源与受限接口。',
  'unsupported-tag': '请改用常用静态标签。引文用 p，用 button 切换 section 或 aside 详情区。避免 dialog、form、blockquote 和 details。',
  'unsupported-attribute': '移除事件属性、外部地址、额外命名空间或受限输入类型。',
  'restricted-style': '使用内联本地样式，移除外部引用、转义和复杂注释。',
  'restricted-script': '避免 action、top、parent、open、view 等受限标识符和 innerHTML。禁止给任何元素（包括 button）动态赋值 .type，控件类型写在 HTML 中。createElement 必须直接写允许的标签字面量（如 div、span、button、li、p），不要传变量或用标签参数封装。',
  empty: '添加可见主体，画布需要在首屏绘制。',
  inactive: '为主操作绑定事件并更新可见结果，或使用原生状态驱动样式。',
}

export function appsCheckHint(reason: AppsIssue, detail?: AppsDetail) {
  return fixes[detail ?? reason]
}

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
class AppsParser extends Parser<DefaultTreeAdapterMap> {
  override onItemPush(node: Tree.ParentNode, tag: number, isTop: boolean) {
    if (this.openElements.stackTop > MAX_DEPTH) throw new RangeError('Apps nesting limit exceeded')
    super.onItemPush(node, tag, isTop)
  }
}

function readTree(raw: string, mode: Mode) {
  const streaming = mode === 'streaming'
  let incomplete = false
  let invalidCharacter = false
  const parser = new AppsParser({
    sourceCodeLocationInfo: mode !== 'published',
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

// Drafts can be incomplete. Final submissions must close all non-optional tags.
const optionalEnd = new Set('br hr img input col p li dt dd thead tbody tfoot tr th td colgroup option optgroup'.split(' '))
function truncated(node: Tree.Element, source: string) {
  const location = node.sourceCodeLocation
  if (!location?.startTag || location.endTag || optionalEnd.has(node.tagName)) return false
  return !node.namespaceURI.endsWith('/svg') || source.slice(location.startTag.endOffset - 2, location.startTag.endOffset) !== '/>'
}

interface Approved {
  roots: Tree.ChildNode[]
  styles: string[]
  hasScriptPending: boolean
  activity: AppsActivity
  program: NonNullable<ReturnType<typeof appsScript>>
}

function inspectApps(raw: string, privacy: (text: string) => boolean, mode: Mode, limit = MAX_APPS_BYTES)
: Approved | Diagnostic | undefined {
  const streaming = mode === 'streaming'
  if (typeof raw !== 'string') return 'syntax'
  if (raw.length > limit || new TextEncoder().encode(raw).length > limit) return 'oversize'
  if (!privacy(raw)) return 'privacy'
  // A single UTF-16 code unit or incomplete numeric entity may decode to a
  // control character at EOF. Wait for the next unit before parsing that tail.
  const source = streaming ? raw.replace(/(?:[\ud800-\udbff]|&#(?:x[\da-f]*|\d*))$/i, '') : raw
  if (!source.trim()) return
  if (!source.trimStart().startsWith('<') || invalidText.test(source)) return 'syntax'
  let privateValue = false
  function allowed(value: string) {
    if (!privacy(value)) privateValue = true
    return !privateValue
  }
  const inspect = (value: string) => allowed(value) && !invalidText.test(value) && !external.test(value)
  const attribute = ({ name, value }: Token.Attribute, partial = false) =>
    (name === 'src' ? allowed(value) : inspect(value)) && validAttribute(name, value, partial)
  try {
    const { tree, pending, incomplete, invalidCharacter } = readTree(source, mode)
    if (invalidCharacter || !streaming && incomplete) return 'syntax'
    if (pending && (!tagNames.some(name => name.startsWith(pending.tagName)) ||
        ((pending.tagName === 'style' || pending.tagName === 'script') && pending.attrs.length) ||
        pending.attrs.some(attr => !attribute(attr, true)))) return 'unsafe'
    let wait = incomplete || raw !== source || !!pending?.attrs.length
    const roots: Tree.ChildNode[] = []
    const styles: string[] = []
    let script: string | undefined
    let elements = 0
    let failure: Diagnostic | undefined
    function visit(node: Tree.ChildNode, depth: number, root: boolean) {
      if (failure) return
      if (depth > MAX_DEPTH) { failure = 'oversize'; return }
      if (node.nodeName === '#comment' || node.nodeName === '#documentType') return
      if ('value' in node) {
        if (!inspect(node.value)) failure = 'unsafe'
        if (root) roots.push(node)
        return
      }
      if (!('tagName' in node)) return
      const tag = node.tagName
      if (containers.has(tag)) {
        if (node.attrs.some(a => !['lang', 'dir'].includes(a.name) || !inspect(a.value))) failure = 'unsupported-attribute'
        for (const child of node.childNodes) visit(child, depth + 1, true)
        return
      }
      if (mode === 'candidate' && truncated(node, source)) wait = true
      const tags = node.namespaceURI.endsWith('/svg') ? svg : html
      if (!tags.has(tag)) { failure = 'unsupported-tag'; return }
      if (node.attrs.some(attr => !attribute(attr))) { failure = 'unsupported-attribute'; return }
      if (tag === 'style' || tag === 'script') {
        const open = streaming && !node.sourceCodeLocation?.endTag
        const value = node.childNodes.map(child => 'value' in child ? child.value : '').join('')
        const text = open ? value.replace(/<\/(?:style|script)\s*$/i, '') : value
        if (node.attrs.length || !inspect(text) || /<\/(?:style|script)|<!--/i.test(text)) {
          failure = tag === 'script' ? 'restricted-script' : 'restricted-style'
        }
        if (tag === 'script') {
          if (!root || script !== undefined || (open && !safeScriptPrefix(text, inspect))) failure = 'restricted-script'
          // Never compile or serialize the unfinished guest program.
          script = open ? '' : text
          return
        }
        if (unsafeStyle(text, open)) failure = 'restricted-style'
        if (open) wait = true
        else styles.push(text)
      } else if (++elements > 2048) { failure = 'oversize'; return }
      for (const child of node.childNodes) visit(child, depth + 1, false)
      if (root) roots.push(node)
    }
    for (const node of tree.childNodes) visit(node, 0, true)
    if (failure) return privateValue ? 'privacy' : failure
    const activity = new AppsActivity()
    const program = appsScript(script ?? '', inspect, mode === 'candidate' ? activity : undefined)
    if (!program) return privateValue ? 'privacy' : 'restricted-script'
    if (!streaming && wait) return 'syntax'
    if (wait || !elements) return
    return { roots, styles, hasScriptPending: script !== undefined, activity, program }
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof RangeError)) throw error
    return error instanceof SyntaxError ? 'syntax' : 'oversize'
  }
}

function executable({ roots, program }: Approved) {
  const markup = roots.map(node => serializeOuter(node)).join('')
  return { markup, ...program }
}

function privacyPolicy(privacy?: (text: string) => boolean) {
  return !privacy || privacy === isAppsPublic ? isAppsPublic : (value: string) => isAppsPublic(value) && privacy(value)
}

// Parse and serialize only approved nodes. Never interpolate the original HTML
// into the host's script, head or attributes, even after a successful read.
export function compileApps(raw: string, privacy?: (text: string) => boolean) {
  const result = inspectApps(raw, privacyPolicy(privacy), 'published')
  if (typeof result === 'object') return executable(result)
}

function finalApps(raw: string, privacy: (text: string) => boolean)
: Diagnostic | { result: Approved; source: string; repairs: AppsRepair[] } {
  const first = inspectApps(raw, privacy, 'candidate')
  if (typeof first === 'object') return { result: first, source: raw, repairs: [] }
  if (first !== 'unsupported-attribute' && first !== 'restricted-style' && first !== 'restricted-script') return first ?? 'empty'
  if (!/xmlns|\/\*|top/.test(raw)) return first
  // No repairs on malformed HTML, partial input, or before the size and
  // privacy gates. One pass over source locations, then a full strict recheck.
  let fixed: ReturnType<typeof repairApps>
  try {
    const { tree, incomplete, invalidCharacter } = readTree(raw, 'candidate')
    if (incomplete || invalidCharacter) return 'syntax'
    fixed = repairApps(raw, tree)
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof RangeError)) throw error
    return error instanceof SyntaxError ? 'syntax' : 'oversize'
  }
  if (!fixed) return first
  const result = inspectApps(fixed.source, privacy, 'candidate')
  return typeof result === 'object' ? { result, ...fixed } : result ?? 'empty'
}

export type AppsCheck =
  | { ok: true; source: string; repairs: AppsRepair[]; apps: ReturnType<typeof executable> }
  | { ok: false; reason: AppsIssue; detail?: AppsDetail }

/** Publication and offline preflight share this gate. Never log the success payload. */
export function checkApps(raw: string, privacy?: (text: string) => boolean): AppsCheck {
  const final = finalApps(raw, privacyPolicy(privacy))
  if (final === 'unsupported-tag' || final === 'unsupported-attribute' || final === 'restricted-style' ||
      final === 'restricted-script') return { ok: false, reason: 'unsafe', detail: final }
  if (typeof final === 'string') return { ok: false, reason: final }
  const { result, source, repairs } = final
  const reason = inactiveReason(result.roots, result.styles, result.activity)
  if (reason) return { ok: false, reason }
  return { ok: true, source, repairs, apps: executable(result) }
}

const visual = (node: Tree.ChildNode) => node.nodeName !== 'style'
// This pipeline is deliberately incapable of returning executable data, even
// after the final chunk. Publication always requires a separate preflight.
export function compileStreamingApps(raw: string, privacy?: (text: string) => boolean) {
  const result = inspectApps(raw, privacyPolicy(privacy), 'streaming')
  if (typeof result === 'string') return { kind: 'rejected' as const }
  if (result) return staticFrame(result)
}

function staticFrame(result: Approved) {
  const controls = previewControls(result.roots, result.styles)
  if (!controls) return
  const { disabled, pending } = controls
  const previewAdapter: typeof defaultTreeAdapter = {
    ...defaultTreeAdapter,
    getAttrList(node) {
      const attrs = defaultTreeAdapter.getAttrList(node)
      return disabled.has(node) && !attrs.some(attr => attr.name === 'disabled')
        ? [...attrs, { name: 'disabled', value: '' }] : attrs
    },
    getChildNodes(node) {
      return defaultTreeAdapter.getChildNodes(node).filter(child => visual(child) && !('value' in child && pending.has(child)))
    },
  }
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
  const result = inspectApps(source, isAppsPublic, 'published', MAX_PROGRAM_ANSWER + '<style></style>'.length)
  if (typeof result !== 'object' || result.hasScriptPending ||
      result.styles.length !== 1 || result.styles[0] !== styles) return
  return staticFrame(result)
}
