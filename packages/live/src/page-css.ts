import type { DefaultTreeAdapterTypes as Tree } from 'parse5'

type Element = Tree.Element
type Match = (node: Element) => boolean
const state = /:(checked|focus(?:-within|-visible)?|hover|active|valid|invalid|in-range|out-of-range)\b/i
const attr = (node: Element, name: string) => node.attrs.find(a => a.name === name)?.value
const isElement = (node: Tree.ChildNode): node is Element => 'tagName' in node
const parent = (node: Element) => node.parentNode && 'tagName' in node.parentNode ? node.parentNode : undefined

function ancestor(node: Element, matches: Match) {
  for (let at = parent(node); at; at = parent(at)) if (matches(at)) return at
}

function hidden(node: Element) {
  return attr(node, 'hidden') !== undefined || /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test(attr(node, 'style') ?? '')
}

function controls(elements: Element[]) {
  const labeled = new Set<Element>()
  const ids = new Map<string, Element>()
  const duplicates = new Set<string>()
  const wrapped = new Map<Element, Element>()
  const options = new Map<Element, Element[]>()
  const disabled = (node: Element) => attr(node, 'disabled') !== undefined
  for (const node of elements) {
    const id = attr(node, 'id')
    if (id && ids.has(id)) duplicates.add(id)
    else if (id) ids.set(id, node)
    if (/^(?:input|button|select|textarea|meter|output|progress)$/.test(node.tagName) && attr(node, 'type') !== 'hidden') {
      const label = ancestor(node, el => el.tagName === 'label')
      if (label && !wrapped.has(label)) wrapped.set(label, node)
    }
    if (node.tagName !== 'option' || hidden(node) || disabled(node) || ancestor(node, disabled)) continue
    const select = ancestor(node, el => el.tagName === 'select')
    if (!select) continue
    const choices = options.get(select) ?? []
    choices.push(node)
    options.set(select, choices)
  }
  for (const label of elements) {
    if (label.tagName !== 'label' || hidden(label) || ancestor(label, hidden)) continue
    const id = attr(label, 'for')
    const input = id === undefined ? wrapped.get(label) : ids.get(id)
    if (input && label.childNodes.some(n => 'value' in n ? !!n.value.trim() : isElement(n) && !hidden(n))) labeled.add(input)
  }

  const usable = (el: Element, name: string, option?: Match) => {
    if (disabled(el) || ancestor(el, disabled) || ancestor(el, hidden)) return false
    const type = attr(el, 'type')?.toLowerCase()
    if (name === 'checked' && !option) {
      return el.tagName === 'input' && (type === 'radio' || type === 'checkbox') && (!hidden(el) || labeled.has(el))
    }
    if (hidden(el) || type === 'hidden') return false
    if (option) {
      const choices = options.get(el) ?? []
      return choices.some(option) && (attr(el, 'multiple') !== undefined || choices.some(item => !option(item)))
    }
    if (name === 'hover' || name === 'active') return true
    if (name.startsWith('focus')) return /^(?:button|input|select|textarea)$/.test(el.tagName) || attr(el, 'tabindex') !== undefined
    return /^(?:input|select|textarea)$/.test(el.tagName) && attr(el, 'readonly') === undefined
  }
  return { usable, labeled, duplicates, ids }
}

// Match only simple local selectors. Unsupported syntax cannot establish an interaction.
function simple(raw: string): Match | undefined {
  const tag = /^[a-z][\w-]*|^\*/i.exec(raw)?.[0].toLowerCase()
  const tests: Match[] = []
  let rest = raw.slice(tag?.length ?? 0)
  while (rest) {
    const token = /^(?:([.#])([\w-]+)|\[([\w-]+)(?:=(?:"([^"]*)"|'([^']*)'|([\w-]+)))?\])/.exec(rest)
    if (!token) return
    const [, prefix, key, name, quoted, single, bare] = token
    const value = quoted ?? single ?? bare
    if (prefix === '#') tests.push(el => attr(el, 'id') === key)
    else if (prefix === '.') tests.push(el => !!attr(el, 'class')?.split(/\s+/).includes(key!))
    else tests.push(el => value === undefined ? attr(el, name!) !== undefined : attr(el, name!) === value)
    rest = rest.slice(token[0].length)
  }
  return el => (!tag || tag === '*' || el.tagName === tag) && tests.every(test => test(el))
}

function part(raw: string, usable: ReturnType<typeof controls>['usable'], elements: Element[]): Match | undefined {
  if (!raw) return
  const trigger = state.exec(raw)
  if (!trigger) return simple(raw)
  const name = trigger[1]!.toLowerCase()
  const source = raw.replace(state, '')
  const has = /:has\(([^()]*)\)/i.exec(source)
  if (!has) {
    const match = simple(source)
    return match && (el => match(el) && usable(el, name))
  }
  const outer = simple(source.replace(has[0], ''))
  const inner = simple(has[1]!)
  if (!outer || !inner) return
  const containers = new Set<Element>()
  for (const node of elements) {
    if (!inner(node) || !usable(node, name)) continue
    for (let at = parent(node); at; at = parent(at)) containers.add(at)
  }
  return el => outer(el) && (containers.has(el) || name === 'checked' && usable(el, name, inner))
}

// Each step uses document order. Only elements count for adjacent siblings.
function follow(elements: Element[], previous: Set<Element>, join: string, match: Match) {
  const next = new Set<Element>()
  const last = new Map<Element | undefined, Element>()
  const siblings = new Set<Element | undefined>()
  for (const node of elements) {
    const scope = parent(node)
    const sibling = last.get(scope)
    const related = !join || (join === '+' ? sibling && previous.has(sibling)
      : join === '~' ? siblings.has(scope) : join === '>' ? scope && previous.has(scope)
      : ancestor(node, el => previous.has(el)))
    if (related && match(node)) next.add(node)
    if (previous.has(node)) siblings.add(scope)
    last.set(scope, node)
  }
  return next
}

function* selectors(styles: string[]) {
  for (const css of styles) {
    const rules = css.split(/([{}])/)
    for (let i = 0; i < rules.length; i += 2) {
      if (rules[i + 1] !== '{' || rules[i + 3] !== '}' || !rules[i + 2]?.includes(':')) continue
      for (const raw of rules[i]!.split(',')) {
        if (raw.length > 512 || !state.test(raw)) continue
        const selector = raw.trim().replace(/:not\(:checked\)/gi, ':checked').replace(/\s*([>+~])\s*/g, '$1')
        const parts = selector.split(/([>+~]|\s+)/)
        // A hover or focus that decorates only the control is not feedback.
        if (parts.length <= 15 && !state.test(parts.at(-1)!)) yield parts
      }
    }
  }
}

function descendants(roots: Tree.ChildNode[]) {
  const elements: Element[] = []
  function collect(node: Tree.ChildNode) {
    if (!isElement(node)) return
    elements.push(node)
    for (const child of node.childNodes) collect(child)
  }
  roots.forEach(collect)
  return elements
}

const checkedId = /^(?:input)?#([a-z][\w-]{0,47}):checked$/i

// Preview rules start at a choice control. A unique ID following ~ needs
// only the trigger and the target, in document order. Keep the full list for
// + (adjacency), ambiguous IDs and other selectors. Publication uses no index.
function choiceCandidates(elements: Element[], { ids, duplicates }: ReturnType<typeof controls>) {
  // Include options in the cost of :has(), even though only the select triggers it.
  const inputs = elements.filter(el => el.tagName === 'input' || el.tagName === 'select' || el.tagName === 'option')
  const order = new Map(elements.map((el, index) => [el, index]))
  return (part: string, join: string, previous: Set<Element>) => {
    if (!join) {
      const id = checkedId.exec(part)?.[1]
      if (!id || duplicates.has(id)) return inputs
      const input = ids.get(id)
      return input ? [input] : []
    }
    if (join !== '~' || previous.size !== 1 || !/^#[\w-]+$/.test(part)) return elements
    const id = part.slice(1)
    if (duplicates.has(id)) return elements
    const target = ids.get(id)
    const trigger = previous.values().next().value!
    return target && order.get(trigger)! < order.get(target)! ? [trigger, target] : []
  }
}

function* interactions(elements: Element[], styles: string[], usable = controls(elements).usable,
  candidates?: ReturnType<typeof choiceCandidates>) {
  // Charge every inspected candidate against one shared per-frame budget.
  let budget = 65536
  for (const parts of selectors(styles)) {
    if (candidates && (!['+', '~'].includes(parts[1]!) || !/:checked\b/i.test(parts[0]!))) continue
    let matches = new Set<Element>()
    let triggers = matches
    for (let j = 0; j < parts.length; j += 2) {
      const join = parts[j - 1] ?? ''
      const scope = candidates ? candidates(parts[j]!, join, matches) : elements
      budget -= scope.length
      if (budget < 0) return 'exhausted' as const
      const match = part(parts[j]!, usable, scope)
      if (!match) { matches.clear(); break }
      matches = follow(scope, matches, join, match)
      if (!matches.size) break
      if (j === 0) triggers = matches
    }
    if (matches.size) yield { parts, matches, triggers }
  }
}

export function hasCssInteraction(roots: Tree.ChildNode[], styles: string[]) {
  return styles.some(css => state.test(css)) && !interactions(descendants(roots), styles).next().done
}

// Only enable a dropdown if a selectable option affects a later sibling.
// A script-only select would otherwise retain an edit next to its old readout.
function collectDropdowns(triggers: Set<Element>, matches: Set<Element>, adjacent: boolean,
  duplicates: Set<string>, dropdowns: Map<Element, Element>, targets: Map<Element, string>) {
  const panels = new Set<Element>()
  for (const node of matches) {
    const panel = parent(node)
    if (!closedPanel(panel) || hidden(node) || !hasContent(node)) continue
    targets.set(node, '')
    panels.add(panel)
  }
  const register = (node: Element, panel: Element) => {
    const id = attr(node, 'id')
    if (node.tagName === 'select' && id && !duplicates.has(id)) dropdowns.set(node, panel)
  }
  // With a single trigger the sibling relation was already proven by follow.
  if (triggers.size === 1) {
    const select = triggers.values().next().value!
    const panel = parent(select)
    if (panel && panels.has(panel)) register(select, panel)
    return
  }
  for (const panel of panels) {
    let result = false
    for (let i = panel.childNodes.length - 1; i >= 0; i--) {
      const node = panel.childNodes[i]!
      if (!isElement(node)) continue
      if (result && triggers.has(node)) register(node, panel)
      result = (result && !adjacent) || (matches.has(node) && targets.has(node))
    }
  }
}

// An option needs a distinct, non-empty result. The publication gate still
// accepts other CSS interactions, including ones unsuitable for a partial page.
function choiceResults(elements: Element[], styles: string[]) {
  const indexed = controls(elements)
  const { usable, labeled, duplicates } = indexed
  const targets = new Map<Element, string>()
  const dropdowns = new Map<Element, Element>()
  // A serialized draft may already have disabled its radios. Their :checked
  // CSS still renders a result, even though the selection cannot be edited.
  const matchesState: typeof usable = (el, name, option) => usable(el, name, option) ||
    (name === 'checked' && !option && el.tagName === 'input' && attr(el, 'type')?.toLowerCase() === 'radio')
  const scan = interactions(elements, styles, matchesState, choiceCandidates(elements, indexed))
  let step = scan.next()
  for (; !step.done; step = scan.next()) {
    const { parts, matches, triggers } = step.value
    if (parts.length === 3 && /:has\(option\b[^()]*:checked\b/i.test(parts[0]!)) {
      collectDropdowns(triggers, matches, parts[1] === '+', duplicates, dropdowns, targets)
      continue
    }
    const id = checkedId.exec(parts[0]!)?.[1]
    if (!id) continue
    for (const node of matches) {
      if (node.tagName === 'label' || ancestor(node, el => el.tagName === 'label' || hidden(el))) continue
      const previous = targets.get(node)
      targets.set(node, previous === undefined || previous === id ? id : '')
    }
  }
  // A partial target set cannot prove which numbers are safe to suppress.
  if (step.value === 'exhausted') return
  const ready = new Set<string>()
  for (const [node, id] of targets) {
    if (id && !hidden(node) && hasContent(node)) ready.add(id)
  }
  return { targets, ready, labeled, duplicates, dropdowns, usable }
}

type RadioGroups = Map<string, Map<Element | undefined, Element[]>>

function enableChoices(elements: Element[], styles: string[], groups: RadioGroups,
  disabled: Set<Element>, panels: Set<Element>) {
  const choices = choiceResults(elements, styles)
  if (!choices) return
  const { targets, ready, labeled, duplicates, dropdowns, usable } = choices
  for (const [select, panel] of dropdowns) {
    panels.add(panel)
    disabled.delete(select)
  }
  const readyOption = (el: Element) => {
    const id = attr(el, 'id')
    return id && !duplicates.has(id) && labeled.has(el) && ready.has(id) && usable(el, 'checked')
  }
  for (const byPanel of groups.values()) {
    for (const [panel, options] of byPanel) {
      if (!closedPanel(panel) || options.length < 2 || !options.every(readyOption)) continue
      if (options.filter(el => attr(el, 'checked') !== undefined).length !== 1) continue
      // Later siblings can disable editing across panels without undoing
      // an earlier choice. Its derived numbers must still wait for commit.
      panels.add(panel)
      if (byPanel.size !== 1) continue
      for (const el of options) disabled.delete(el)
    }
  }
  return targets
}

function hasContent(node: Element): boolean {
  if (/^(?:input|button|label|style|script)$/.test(node.tagName)) return false
  if (/^(?:img|meter|progress)$/.test(node.tagName)) return true
  return node.childNodes.some(child => 'value' in child ? !!child.value.trim() :
    isElement(child) && !hidden(child) && hasContent(child))
}

// parse5 closes unfinished elements at EOF. A local panel is ready only
// after its actual closing tag, even when the surrounding page is still open.
function closedPanel(panel?: Element): panel is Element {
  return !!panel && panel.tagName !== 'body' && (!panel.sourceCodeLocation || !!panel.sourceCodeLocation.endTag)
}

// Preserve IDs and structure, even when the number is wrapped in formatting.
// A slot containing controls, media or CSS results is not a numeric placeholder.
function auxiliaryText(node: Element, results?: Map<Element, string>) {
  const text: Tree.TextNode[] = []
  function inline(el: Element): boolean {
    if (results?.has(el)) return false
    for (const child of el.childNodes) {
      if ('value' in child) text.push(child)
      if (isElement(child) && (!/^(?:span|b|i|strong|em|small|sup|sub|code)$/.test(child.tagName) || !inline(child))) return false
    }
    return true
  }
  return inline(node) && text.some(child => /[0-9]/.test(child.value)) ? text : []
}

interface PreviewControls {
  disabled: Set<Element>
  pending: Set<Tree.TextNode>
}

export function previewControls(roots: Tree.ChildNode[], styles: string[]): PreviewControls | undefined {
  const disabled = new Set<Element>()
  const pending = new Set<Tree.TextNode>()
  const groups: RadioGroups = new Map()
  const panels = new Set<Element>()
  const elements = descendants(roots)
  for (const input of elements) {
    if (input.tagName === 'select') disabled.add(input)
    if (input.tagName !== 'input') continue
    const type = attr(input, 'type')?.toLowerCase()
    if (type === 'range') {
      const panel = parent(input)
      if (!closedPanel(panel) || attr(input, 'data-wm-range') !== '') disabled.add(input)
      else panels.add(panel)
      continue
    }
    if (type !== 'radio') continue
    disabled.add(input)
    const name = attr(input, 'name')
    if (!name?.trim()) continue
    const byPanel = groups.get(name) ?? new Map<Element | undefined, Element[]>()
    const panel = parent(input)
    const options = byPanel.get(panel) ?? []
    options.push(input)
    byPanel.set(panel, options)
    groups.set(name, byPanel)
  }
  let results: Map<Element, string> | undefined
  if (disabled.size > 0 && styles.some(css => state.test(css))) {
    results = enableChoices(elements, styles, groups, disabled, panels)
    if (!results) return
  }

  // Named auxiliary numeric slots are filled by the final script. Leave
  // units, CSS-driven results and directly associated outputs untouched.
  for (const panel of panels) {
    for (const node of panel.childNodes) {
      if (!isElement(node) || !['small', 'output'].includes(node.tagName) ||
          !attr(node, 'id') || attr(node, 'for') !== undefined) continue
      for (const text of auxiliaryText(node, results)) pending.add(text)
    }
  }
  return { disabled, pending }
}
