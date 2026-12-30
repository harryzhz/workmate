import { parse } from 'acorn'
import { fullAncestor } from 'acorn-walk'
import type { DefaultTreeAdapterTypes as Tree } from 'parse5'

export type AppsRepair = 'svg-namespace' | 'style-comment' | 'local-top'

interface Edit {
  start: number
  end: number
  repair: AppsRepair
}

// Only remove standalone notes at rule/declaration boundaries. In particular,
// never join tokens, edit quoted content or strip arbitrary CSS escapes.
function styleNotes(css: string, offset: number, edits: Edit[]) {
  if (css.includes('\\')) return
  let quote = ''
  for (let i = 0; i < css.length; i++) {
    const char = css[i]!
    if (quote) {
      if (char === quote) quote = ''
      continue
    }
    if (char === '"' || char === "'") { quote = char; continue }
    if (!css.startsWith('/*', i)) continue
    const end = css.indexOf('*/', i + 2)
    if (end < 0 || i && !/[\s;{}]/.test(css[i - 1]!) ||
        !/^[\p{L}\p{N}\s._-]{1,256}$/u.test(css.slice(i + 2, end))) return
    edits.push({ start: offset + i, end: offset + end + 2, repair: 'style-comment' })
    i = end + 1
  }
}

// A single numeric top-level constant shadows the browser's top in the whole
// guest program. Reject other bindings, shorthand properties and collisions.
// acorn-walk skips non-computed member names, so rect.top is never renamed.
function localTop(script: string, offset: number, edits: Edit[]) {
  if (!script.includes('top')) return
  const tree = parse(script, { ecmaVersion: 2022 })
  const binding = tree.body.flatMap(node => node.type === 'VariableDeclaration' && node.kind === 'const'
    ? node.declarations : []).find(node => node.id.type === 'Identifier' && node.id.name === 'top')
  if (binding?.init?.type !== 'Literal' || typeof binding.init.value !== 'number') return
  let ambiguous = false
  const changes: Edit[] = []
  fullAncestor(tree, (node, _, ancestors, kind) => {
    if (node.type !== 'Identifier') return
    if (node.name === 'y0_') ambiguous = true
    if (node.name !== 'top') return
    const parent = ancestors.at(-2)
    if (kind === 'VariablePattern' && node !== binding.id || parent?.type === 'Property' && parent.shorthand ||
        parent?.type === 'UpdateExpression' || script.slice(node.start, node.end) !== 'top') ambiguous = true
    changes.push({ start: offset + node.start, end: offset + node.end, repair: 'local-top' })
  })
  if (!ambiguous) edits.push(...changes)
}

export function repairApps(raw: string, tree: Tree.Document) {
  const edits: Edit[] = []
  function visit(node: Tree.ChildNode) {
    if (!('tagName' in node)) return
    const location = node.sourceCodeLocation
    const xmlns = location?.attrs?.xmlns
    if (node.tagName === 'svg' && xmlns &&
        /^xmlns\s*=\s*(["'])http:\/\/www\.w3\.org\/2000\/svg\1$/.test(raw.slice(xmlns.startOffset, xmlns.endOffset))) {
      edits.push({ start: xmlns.startOffset, end: xmlns.endOffset, repair: 'svg-namespace' })
    }
    if ((node.tagName === 'style' || node.tagName === 'script') && location?.startTag && location.endTag) {
      const offset = location.startTag.endOffset
      const input = raw.slice(offset, location.endTag.startOffset)
      if (node.tagName === 'style') styleNotes(input, offset, edits)
      else localTop(input, offset, edits)
    }
    for (const child of node.childNodes) visit(child)
  }
  for (const child of tree.childNodes) visit(child)
  if (!edits.length) return
  let source = ''
  let position = 0
  const repairs = new Set<AppsRepair>()
  for (const { start, end, repair } of edits.sort((a, b) => a.start - b.start)) {
    if (start < position) return
    repairs.add(repair)
    source += raw.slice(position, start) + (repair === 'local-top' ? 'y0_' : '')
    position = end
  }
  return { source: source + raw.slice(position), repairs: [...repairs] }
}
