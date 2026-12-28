import { streamRange } from './stream-range.js'

const reconcile = String.raw`
  function identity(node) {
    return node.nodeType === 1 && (node.id || node.getAttribute('key') || node.getAttribute('data-key'))
  }

  function update(node, next) {
    if (node.nodeType !== 1) {
      if (node.nodeValue !== next.nodeValue) node.nodeValue = next.nodeValue
      return
    }
    for (const attr of Array.from(node.attributes)) {
      if (!next.hasAttribute(attr.name)) node.removeAttribute(attr.name)
    }
    for (const attr of Array.from(next.attributes)) {
      if (node.getAttribute(attr.name) === attr.value) continue
      if (attr.namespaceURI) node.setAttributeNS(attr.namespaceURI, attr.name, attr.value)
      else node.setAttribute(attr.name, attr.value)
    }
    morph(node, next)
  }

  function morph(parent, next) {
    const keyed = new Map()
    for (const child of Array.from(parent.children)) {
      const id = identity(child)
      if (id) keyed.set(id, child)
    }
    let cursor = parent.firstChild
    for (const child of Array.from(next.childNodes)) {
      const id = identity(child)
      const current = id ? keyed.get(id) : cursor
      if (!current || identity(current) !== id || current.nodeName !== child.nodeName ||
          current.namespaceURI !== child.namespaceURI ||
          (child.localName === 'input' && (current.type !== child.type ||
            child.type === 'radio' && current.name !== child.name))) {
        parent.insertBefore(child, cursor)
        continue
      }
      if (id) keyed.delete(id)
      if (current !== cursor) parent.insertBefore(current, cursor)
      update(current, child)
      cursor = current.nextSibling
    }
    while (cursor) {
      const stale = cursor
      cursor = cursor.nextSibling
      parent.removeChild(stale)
    }
  }
`

// Runs only in the opaque document. Control values never cross the message channel.
export const streamDocument = String.raw`(nonce, start) => {
  // Capture host-owned references before named elements can shadow document properties.
  const body = document.body
  const create = document.createElement.bind(document)
  const find = document.getElementById.bind(document)
  const focus = () => Reflect.get(Document.prototype, 'activeElement', document)
  const root = find('wm-guest-root')
  const style = find('wm-guest-style')
  const touched = new WeakSet()
  ${streamRange}
  const note = event => {
    touched.add(event.target)
    updateRange(event.target)
  }
  root.addEventListener('input', note)
  root.addEventListener('change', note)

  ${reconcile}

  function uniqueIds() {
    const ids = new Map()
    for (const node of root.querySelectorAll('[id]')) {
      ids.set(node.id, ids.has(node.id) ? null : node)
    }
    return ids
  }

  function remember() {
    const ids = uniqueIds()
    const controls = new Map()
    const positions = []
    for (const node of Array.from(root.querySelectorAll('*'))) {
      if (node.scrollLeft || node.scrollTop) positions.push([node, node.scrollLeft, node.scrollTop])
    }
    const focused = focus()
    for (const node of Array.from(root.querySelectorAll('input[id],select[id],textarea[id]'))) {
      if (ids.get(node.id) !== node || (node !== focused && !touched.has(node))) continue
      controls.set(node.id, { tag: node.localName, type: node.type, name: node.name, value: node.value, checked: node.checked,
        focused: node === focused, from: node.selectionStart, to: node.selectionEnd })
    }
    return (final, nextIds) => {
      for (const [node, x, y] of positions) {
        node.scrollLeft = x
        node.scrollTop = y
      }
      for (const [id, saved] of controls) {
        const node = nextIds.get(id)
        if (!node || node.localName !== saved.tag || node.type !== saved.type ||
            (node.disabled && (final || saved.type !== 'radio')) ||
            (saved.type === 'radio' && node.name !== saved.name)) continue
        if (saved.type === 'checkbox' || saved.type === 'radio') node.checked = saved.checked
        else {
          const fallback = node.defaultValue ?? node.value
          if (node.value !== saved.value) node.value = saved.value
          if (node.value !== saved.value || (final && node.validity && !node.validity.valid)) node.value = fallback
        }
        touched.add(node)
        if (!saved.focused || node.disabled) continue
        if (focus() !== node) node.focus({ preventScroll: true })
        if (saved.from != null && node.value === saved.value) node.setSelectionRange(saved.from, saved.to)
      }
    }
  }

  function activate(page) {
    const script = create('script')
    if (nonce) script.nonce = nonce
    let started = false
    script.__wmRun = run => {
      started = true
      script.remove()
      start(run, page.blockedKeys)
    }
    // Only the already compiled wrapper reaches this one-shot classic script.
    script.textContent = '"use strict";Reflect.get(Document.prototype,"currentScript",document).__wmRun(' +
      page.entry + ');'
    body.appendChild(script)
    if (!started) throw new Error('Page activation blocked')
  }

  return data => {
    const next = create('template')
    next.innerHTML = data.markup
    if (next.content.querySelector('script')) throw new Error('Unexpected script in page markup')
    const restore = remember()
    const x = scrollX, y = scrollY
    const final = data.type === 'stream-commit'
    if (!final && style.textContent !== data.styles) style.textContent = data.styles
    morph(root, next.content)
    const ids = uniqueIds()
    refreshRanges(final, ids)
    if (final) {
      root.removeEventListener('input', note)
      root.removeEventListener('change', note)
      style.remove()
      root.replaceWith(...root.childNodes)
    }
    restore(final, ids)
    for (const input of bindings.keys()) updateRange(input)
    if (final) bindings.clear()
    if (x !== scrollX || y !== scrollY) scrollTo(x, y)
    if (final) activate(data)
  }
}`
