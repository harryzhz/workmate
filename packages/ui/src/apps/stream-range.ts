// This code runs inside the opaque preview only. Bindings are reconstructed
// from each approved frame. No selector, formula or property comes from a page.
export const streamRange = String.raw`
  const bindings = new Map()
  const decimal = /^-?(?:0|[1-9][0-9]{0,6})(?:\.[0-9]{1,6})?$/

  function bindRange(input, ids, outputs) {
    const panel = input.parentElement
    const id = input.id
    if (!panel || panel === root || !panel.matches('div,section,label,fieldset,figure') ||
        input.matches(':disabled') || input.getAttribute('data-wm-range') !== '' ||
        !/^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/.test(id) || ids.get(id) !== input || find(id) !== input) return
    const output = outputs.get(id)
    if (!output || output.parentElement !== panel || output.getAttribute('for') !== id ||
        output.childElementCount || output.hasAttribute('hidden') ||
        !(output.compareDocumentPosition(input) & 4)) return
    const style = getComputedStyle(output)
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return
    for (const child of Array.from(panel.children)) {
      if (child !== input && child.localName === 'input' && child.type === 'range') return
      if (child !== output && child.localName === 'output') return
    }
    const fields = ['min','max','step','value'].map(name => input.getAttribute(name))
    const label = output.textContent.trim()
    if (!fields.every(field => decimal.test(field)) || !decimal.test(label)) return
    // The grammar bounds the scaled values well inside the safe integer range.
    const [min, max, step, initial] = fields.map(field => Math.round(Number(field) * 1e6))
    if (min >= max || step <= 0 || step > max - min || (max - min) / step > 100000 ||
        initial < min || initial > max || (initial - min) % step !== 0 ||
        Math.round(Number(label) * 1e6) !== initial) return
    bindings.set(input, { panel, output, min, max })
  }

  function refreshRanges(final, ids) {
    bindings.clear()
    const inputs = root.querySelectorAll('input[data-wm-range]')
    if (!inputs.length) return
    const outputs = new Map()
    for (const output of root.querySelectorAll('output[for]')) {
      for (const id of output.getAttribute('for').trim().split(/\s+/)) {
        outputs.set(id, outputs.has(id) ? null : output)
      }
    }
    for (const input of inputs) {
      if (input.type === 'range' && inputs.length <= 16) bindRange(input, ids, outputs)
      if (final || bindings.has(input)) continue
      touched.delete(input)
      input.value = input.defaultValue
      input.disabled = true
    }
  }

  function updateRange(input) {
    const binding = bindings.get(input)
    if (!binding || input.disabled || (input.validity && !input.validity.valid)) return
    const { panel, output, min, max } = binding
    const value = Math.round(Number(input.value) * 1e6)
    if (!Number.isFinite(value) || value < min || value > max) return
    output.textContent = input.value
    panel.style.setProperty('--wm-ratio', String((value - min) / (max - min)))
  }
`
