import { runInNewContext } from 'node:vm'
import { createWindow } from '@mixmark-io/domino'
import { afterEach, expect, it, vi } from 'vitest'
import { compileStreamingPage } from '@workmate/live/stream-page'
import { compileFrame, frameDocument, type PageTheme } from '../src/live/frame-document.js'

afterEach(() => vi.unstubAllGlobals())

// The VM runs only fixed test fixtures. Simulate the browser's currentScript
// callback so the guest boots through the very same document as the preview.
function stream(initialHtml?: string) {
  vi.stubGlobal('document', { querySelector: () => ({ nonce: 'host-policy' }) })
  const markup = frameDocument(initialHtml, 'channel', { colorScheme: 'light' } as PageTheme)
  const win = createWindow(markup)
  const doc = win.document
  const bootstrap = doc.querySelector('script')!
  const script = bootstrap.textContent!
  let current = bootstrap
  const parent = { postMessage: vi.fn() }
  const handlers = new Map<string, (event: object) => void>()
  const noop = () => {}
  const window = {
    addEventListener: (name: string, handler: (event: object) => void) => handlers.set(name, handler),
    removeEventListener: noop, requestAnimationFrame: noop, cancelAnimationFrame: noop,
    getComputedStyle: (node: HTMLElement) => node.style, matchMedia: noop, setTimeout: noop, setInterval: noop, clearTimeout: noop, clearInterval: noop,
  }
  let clock = 0
  let resized!: () => void
  let height = 210
  Object.defineProperty(doc.body, 'getBoundingClientRect', { value: () => ({ height }) })
  const context = {
    ...window, window, parent, performance: { now: () => clock += 250 }, scrollX: 0, scrollY: 0, scrollTo: noop,
    document: doc, Document: { prototype: { get currentScript() { return current } } },
    ResizeObserver: class { constructor(fn: () => void) { resized = fn } observe() {} },
  }
  Object.defineProperty(doc, 'currentScript', { get: () => current })
  const execute = (source: string) => runInNewContext(source, context, {
    timeout: 1000, contextCodeGeneration: { strings: false, wasm: false },
  })
  const append = doc.body.appendChild.bind(doc.body)
  const loaded = vi.fn((child: HTMLScriptElement) => {
    current = child
    append(child)
    execute(child.textContent!)
    return child
  })
  Object.defineProperty(doc.body, 'appendChild', { value: loaded })
  execute(script)
  const send = (data: object, source: unknown = parent) => handlers.get('message')!({
    source, stopImmediatePropagation: noop, data: { type: 'stream-frame', nonce: 'channel', styles: '', ...data },
  })
  const resize = (next: number) => { height = next; resized() }
  const interact = (name: string) => handlers.get(name)!({})
  const edit = (node: HTMLInputElement, value: string) => {
    node.value = value
    handlers.get('input')?.({ target: node })
    node.dispatchEvent(new win.Event('input', { bubbles: true }))
  }
  return { doc, send, loaded, posted: parent.postMessage, win, edit, resize, interact }
}

it('retains keyed nodes, changed inputs and scroll without exposing edits to the host', () => {
  const { doc, send, posted, win } = stream()
  const start = '<section id="panel"><input id="a" value="initial"><p data-key="b">one</p></section>'
  send({ markup: start, nonce: 'wrong' })
  send({ markup: start }, {})
  expect(doc.querySelectorAll('input')).toHaveLength(0)
  send({ markup: start, styles: 'p{margin:1px}' })
  const input = doc.querySelector('input')!
  const line = doc.querySelector('p')!
  const style = doc.getElementById('wm-guest-style')!
  const section = doc.querySelector('section')!
  input.value = 'edited'
  input.dispatchEvent(new win.Event('input', { bubbles: true }))
  section.scrollTop = 17
  send({ markup: '<section id="panel"><p data-key="b">two</p><input id="a" value="new"></section>',
    styles: 'p{margin:2px}' })
  expect(doc.querySelector('p')).toBe(line)
  expect(line.textContent).toBe('two')
  expect(doc.querySelector('input')).toBe(input)
  expect(input.value).toBe('edited')
  expect(section.scrollTop).toBe(17)
  expect(doc.getElementById('wm-guest-style')).toBe(style)
  expect(style.textContent).toBe('p{margin:2px}')
  expect(posted).not.toHaveBeenCalled()
})

it('runs only the authenticated final program, exactly once, and seals the stream afterwards', () => {
  const { doc, send, loaded } = stream()
  const compiled = compileFrame('<p id="total">0</p><script>document.querySelector("p").textContent="ready"</script>')!
  send({ ...compiled })
  const total = doc.getElementById('total')!
  expect(total.textContent).toBe('0')
  const final = { type: 'stream-commit', ...compiled }
  send(final, {})
  send({ ...final, nonce: 'wrong' })
  expect(loaded).not.toHaveBeenCalled()
  send(final)
  send(final)
  send({ markup: '<p>stale</p>' })
  expect(loaded).toHaveBeenCalledOnce()
  expect(total.textContent).toBe('ready')
  expect(doc.querySelector('p')).toBe(total)
  expect(doc.querySelectorAll('script, #wm-guest-root')).toHaveLength(0)
})

it('retains the instrumented execution budget and shuts down after a runaway terminal handler', () => {
  const { doc, send, posted } = stream()
  const compiled = compileFrame('<button>开始</button><script>document.querySelector("button").onclick=()=>{while(true){}}</script>')
  send({ type: 'stream-commit', ...compiled })
  expect(() => doc.querySelector('button')!.onclick!({} as MouseEvent)).toThrow('Page budget exceeded')
  send({ type: 'ping' })
  expect(posted).not.toHaveBeenCalled()
})

const meter = '<div><output for="pct">40</output>%<input id="pct" type="range" data-wm-range min="0" max="100" step="1" value="40"><small id="left">剩余 60%</small></div>'
const streamPrefix = '完整正文\n```workmate-page\n'
const draft = (source: string) => {
  const frame = compileStreamingPage(streamPrefix + source)
  if (frame?.kind !== 'streaming') throw Error('Expected a static preview')
  return frame
}

it('keeps range edits local across chunks and recomputes all readings on authorized takeover', () => {
  const { doc, send, loaded, posted, edit, resize } = stream()
  const milestones = '<ol><li>初稿</li><li>评审</li><li>定稿</li></ol>'
  const source = meter + milestones + `<script>
    const x=document.getElementById('pct')
    function draw(){
      document.querySelector("output").textContent=x.value
      document.getElementById('left').textContent="剩余 "+(100-Number(x.value))+"%"
    }
    x.addEventListener("input",draw)
    draw()
  </script>`
  send(draft(meter.replace('</div>', '')))
  expect(doc.querySelector('input')!.disabled).toBe(true)
  send(draft(meter))
  resize(210)
  const input = doc.querySelector('input')!
  const panel = input.parentElement!
  const label = doc.querySelector('output')!
  const left = doc.getElementById('left')!
  expect(input.disabled).toBe(false)
  expect(panel.style.getPropertyValue('--wm-ratio')).toBe('0.4')
  expect(left.textContent).toBe('')
  edit(input, '41')
  expect(label.textContent).toBe('41')
  expect(panel.style.getPropertyValue('--wm-ratio')).toBe('0.41')
  resize(230)
  send(draft(meter + milestones))
  expect(doc.querySelectorAll('li')).toHaveLength(3)
  expect(doc.querySelector('input')).toBe(input)
  expect(input.disabled).toBe(false)
  expect(input.value).toBe('41')
  expect(doc.querySelector('output')!.textContent).toBe('41')
  const result = compileStreamingPage(streamPrefix + source + '\n```')
  if (result?.kind !== 'complete' || !result.preview) throw Error('Expected a compiled page with preview')
  send(result.preview)
  expect(doc.querySelector('input')).toBe(input)
  expect(input.value).toBe('41')
  expect(label.textContent).toBe('41')
  expect(panel.style.getPropertyValue('--wm-ratio')).toBe('0.41')
  expect(left.textContent).toBe('')
  expect(loaded).not.toHaveBeenCalled()
  const commit = { type: 'stream-commit', ...compileFrame(source) }
  send(commit, {})
  send({ ...commit, nonce: 'other' })
  expect(loaded).not.toHaveBeenCalled()
  send(commit)
  expect(loaded).toHaveBeenCalledOnce()
  expect(input.value).toBe('41')
  expect(left.textContent).toBe('剩余 59%')
  edit(input, '42')
  expect(label.textContent).toBe('42')
  expect(left.textContent).toBe('剩余 58%')
  // The fixture's final script updates only the outputs. Local bindings are gone.
  expect(panel.style.getPropertyValue('--wm-ratio')).toBe('0.41')
  resize(840)
  send({ type: 'ping' })
  expect(posted.mock.calls.map(([event]) => event)).toEqual([
    { type: 'resize', height: 210, nonce: 'channel' }, { type: 'ready', nonce: 'channel' },
    { type: 'pong', nonce: 'channel' },
  ])
})

const stageExample = `<style>
  input { display: block; width: 100% }
  #track { background: var(--wm-border); border-radius: 4px; overflow: hidden }
  #bar { height: 8px; background: var(--wm-accent); width: calc(var(--wm-ratio) * 100%) }
  li { display: flex; justify-content: space-between }
  .done { color: var(--wm-action); font-weight: 600 }
</style>
<section><h2>样刊制作进度</h2><output for="pct">40</output>% <small id="left"></small>
<input type="range" id="pct" data-wm-range min="0" max="100" step="1" value="40" aria-label="进度">
<div id="track"><div id="bar"></div></div></section>
<ol><li>排版 25%<span></span></li><li>校对 50%<span></span></li><li>印刷 90%<span></span></li></ol>
<script>
  const slider = document.getElementById('pct')
  const rows = document.querySelectorAll('li')
  function draw() {
    const value = Number(slider.value)
    document.querySelector('output').textContent = slider.value
    slider.parentElement.style.setProperty('--wm-ratio', String(value / 100))
    document.getElementById('left').textContent = '剩余 ' + (100 - value) + '%'
    const thresholds = [25, 50, 90]
    for (let i = 0; i < rows.length; i++) {
      const reached = value >= thresholds[i]
      rows[i].className = reached ? 'done' : ''
      rows[i].querySelector('span').textContent = reached ? '✓ 已完成' : '未完成'
    }
  }
  slider.addEventListener('input', draw)
  draw()
</script>`

const stageNames = ['排版 25%', '校对 50%', '印刷 90%']

function expectFinalStages(doc: Document, value: number, completed: number) {
  expect(doc.querySelector('input')!.value).toBe(String(value))
  expect(doc.querySelector('output')!.textContent).toBe(String(value))
  expect(doc.querySelector('section')!.style.getPropertyValue('--wm-ratio')).toBe(String(value / 100))
  expect(doc.getElementById('left')!.textContent).toBe('剩余 ' + (100 - value) + '%')
  const rows = Array.from(doc.querySelectorAll('li'))
  expect(rows).toHaveLength(stageNames.length)
  for (const [i, row] of rows.entries()) {
    expect(row.className).toBe(i < completed ? 'done' : '')
    expect(row.textContent).toBe(stageNames[i] + (i < completed ? '✓ 已完成' : '未完成'))
  }
}

it('keeps thresholds neutral as they arrive and calculates them from the edited value on Web takeover', () => {
  const { doc, send, edit, loaded } = stream()
  send(draft(stageExample.slice(0, stageExample.indexOf('<ol>'))))
  const slider = doc.querySelector('input')!
  expect(slider.disabled).toBe(false)
  edit(slider, '71')
  const ends = [...stageExample.matchAll(/<\/li>/g)]
  expect(ends).toHaveLength(stageNames.length)
  for (const [i, end] of ends.entries()) {
    send(draft(stageExample.slice(0, end.index + end[0].length)))
    const rows = Array.from(doc.querySelectorAll('li'), row => [row.textContent, row.className])
    expect(rows).toEqual(stageNames.slice(0, i + 1).map(name => [name, '']))
    expect(doc.querySelector('output')!.textContent).toBe('71')
    expect(doc.querySelector('section')!.style.getPropertyValue('--wm-ratio')).toBe('0.71')
    expect(doc.getElementById('left')!.textContent).toBe('')
  }
  expect(loaded).not.toHaveBeenCalled()
  send({ type: 'stream-commit', ...compileFrame(stageExample) })
  expectFinalStages(doc, 71, 2)
  edit(slider, '40')
  expectFinalStages(doc, 40, 1)
})

it('starts a separately opened final page at its own initial value and updates at each threshold', () => {
  const { doc, edit } = stream(stageExample)
  expectFinalStages(doc, 40, 1)
  for (const [value, completed] of [[71, 2], [90, 3], [24, 0], [25, 1], [50, 2]] as const) {
    edit(doc.querySelector('input')!, String(value))
    expectFinalStages(doc, value, completed)
  }
})

it('uses the declared interval for a linear ratio and preserves separate controls', () => {
  const { doc, send, edit } = stream()
  const reading = '<section><output for="t">-0.5</output><input type="range" data-wm-range id="t" min="-1" max="1" step="0.25" value="-0.5"></section>'
  send(draft(reading + meter))
  const t = doc.querySelector('input')!
  expect(t.parentElement!.style.getPropertyValue('--wm-ratio')).toBe('0.25')
  edit(t, '0.5')
  expect(t.parentElement!.style.getPropertyValue('--wm-ratio')).toBe('0.75')
  expect(doc.querySelector('output')!.textContent).toBe('0.5')
  expect(doc.querySelectorAll('output')[1]!.textContent).toBe('40')
})

it.each([
  meter.replace('data-wm-range', ''),
  meter.replace('<output ', '<output style="display:none" '),
  meter.replace('<output ', '<output style="visibility:hidden" '),
  meter.replace('<output ', '<output hidden '),
  meter.replace('type="range"', 'type="number"'),
  meter.replace('id="pct"', 'id="pct" aria-label="测试"').replace('<output for="pct">40</output>', '<b><output for="pct">40</output></b>'),
  meter.replace('data-wm-range', 'data-wm-range="ratio"'),
  meter.replace('min="0"', ''),
  meter.replace('max="100"', 'max="1e6"'),
  meter.replace('max="100"', 'max="NaN"'),
  meter.replace('step="1"', 'step="0"'),
  meter.replace('step="1"', 'step="3"'),
  meter.replace('step="1"', 'step="0.000001"'),
  meter.replace('min="0"', 'min="100"'),
  meter.replace('value="40"', 'value="200"'),
  meter.replace('>40<', '>41<'),
  meter.replace('>40<', '><b>40</b><'),
  meter.replace('for="pct"', 'for="missing"'),
  meter.replace('<output for="pct">40</output>', ''),
  meter.replace('<output for="pct">40</output>', '').replace('</div>', '<output for="pct">40</output></div>'),
  meter.replace('</div>', '<input type="range"></div>'),
  meter + '<i id="pct"></i>',
  meter + '<output for="pct">40</output>',
  meter.replaceAll('pct', 'x.y'),
  meter.replace('value="40"', 'value="40" disabled'),
])('disables only the ambiguous or invalid preview binding and restores a later valid declaration [%#]', source => {
  const { doc, send, edit } = stream()
  send(draft(source))
  const input = doc.querySelector('input')!
  expect(input.disabled).toBe(true)
  expect(input.parentElement!.style.getPropertyValue('--wm-ratio')).toBe('')
  send(draft(meter))
  const valid = doc.querySelector('input')!
  expect(valid.disabled).toBe(false)
  edit(valid, '43')
  expect(doc.querySelector('output')!.textContent).toBe('43')
})

it('limits the whole frame and leaves an invalid preview declaration usable in the ordinary final page', () => {
  const { doc, send } = stream()
  const many = (n: number) => Array.from({ length: n }, (_, i) =>
    meter.replaceAll('pct', 'n' + i).replace('id="left"', '')).join('')
  send(draft(many(16)))
  expect(doc.querySelectorAll('[disabled]')).toHaveLength(0)
  send(draft(many(17)))
  expect(doc.querySelectorAll('input[disabled]')).toHaveLength(17)
  const invalid = meter.replace('for="pct"', 'for="other"')
  send(draft(invalid))
  expect(doc.querySelector('input')!.disabled).toBe(true)
  send({ type: 'stream-commit', ...compileFrame(invalid) })
  expect(doc.querySelector('input')!.disabled).toBe(false)
  expect(doc.getElementById('left')!.textContent).toBe('剩余 60%')
})

it('retains a native selection only in the same radio group', () => {
  const { doc, send, win, posted } = stream()
  const choices = '<style>#a:checked~.a,#b:checked~.b{display:block}</style><section>' +
    '<input id="a" type="radio" name="route" checked><label for="a">步行</label>' +
    '<input id="b" type="radio" name="route"><label for="b">骑车</label>' +
    '<p class="a">20 分钟</p><p class="b">8 分钟</p></section>'
  send(draft(choices))
  const selected = doc.querySelectorAll('input')[1]!
  expect(selected.disabled).toBe(false)
  selected.checked = true
  selected.dispatchEvent(new win.Event('change', { bubbles: true }))
  send(draft(choices + '<p>更多内容</p>'))
  expect(doc.querySelectorAll('input')[1]).toBe(selected)
  expect(selected.checked).toBe(true)
  send(draft(choices.replaceAll('route', 'different')))
  expect(doc.querySelectorAll('input')[1]).not.toBe(selected)
  expect(doc.querySelectorAll('input')[1]!.checked).toBe(false)
  expect(posted).not.toHaveBeenCalled()
})

it('does not disable a valid sibling when another range is invalid', () => {
  const { doc, send, edit } = stream()
  const invalid = meter.replaceAll('pct', 'broken').replace('step="1"', 'step="0"').replace('id="left"', '')
  send(draft(invalid + meter))
  const inputs = doc.querySelectorAll('input')
  expect(inputs[0]!.disabled).toBe(true)
  expect(inputs[1]!.disabled).toBe(false)
  edit(inputs[1]!, '56')
  expect(doc.querySelector('output')!.textContent).toBe('40')
  expect(doc.querySelectorAll('output')[1]!.textContent).toBe('56')
})

it.each(['pointerdown', 'keydown', 'input', 'change'])('stops reporting preview height after %s', type => {
  const { send, resize, posted, interact } = stream()
  send(draft(meter))
  resize(200)
  resize(240)
  interact(type)
  resize(300)
  send(draft(meter + '<p>追加段落</p>'))
  resize(480)
  send({ type: 'ping' })
  expect(posted.mock.calls.map(([event]) => event)).toEqual([
    { type: 'resize', height: 200, nonce: 'channel' }, { type: 'ready', nonce: 'channel' },
    { type: 'resize', height: 240, nonce: 'channel' }, { type: 'pong', nonce: 'channel' },
  ])
})

it('retains the edited radio when a later namesake disables the group until authorized takeover', () => {
  const { doc, send, win, loaded, posted } = stream()
  const start = '<style>#a:checked~.a,#b:checked~.b{display:block}</style><section>' +
    '<input type="radio" name="step" id="a" checked><label for="a">一</label>' +
    '<input type="radio" name="step" id="b"><label for="b">二</label>' +
    '<output class="a" id="low">40%</output><output class="b" id="high">70%</output>' +
    '<small id="remaining">剩余 <b id="n">60</b>%</small></section>'
  const extra = '<section><input type="radio" name="step" id="c"><label for="c">三</label></section>'
  const source = start + extra + '<script>document.getElementById("n").textContent=' +
    'document.getElementById("b").checked?"30":"60"</script>'
  send(draft(start))
  const selected = doc.querySelectorAll('input')[1]!
  const slot = doc.getElementById('n')!
  expect(selected.disabled).toBe(false)
  selected.checked = true
  selected.dispatchEvent(new win.Event('change', { bubbles: true }))
  const full = compileStreamingPage(streamPrefix + source + '\n```')
  if (full?.kind !== 'complete' || !full.preview) throw Error('Expected a complete page with preview')
  for (const frame of [draft(start + extra), full.preview]) {
    send(frame)
    expect(doc.getElementById('b')).toBe(selected)
    expect(selected.checked).toBe(true)
    expect(selected.disabled).toBe(true)
    expect(doc.getElementById('high')!.textContent).toBe('70%')
    expect(doc.getElementById('n')).toBe(slot)
    expect(slot.textContent).toBe('')
    expect(loaded).not.toHaveBeenCalled()
    expect(posted).not.toHaveBeenCalled()
  }
  send({ type: 'stream-commit', ...compileFrame(source) })
  expect(selected.checked).toBe(true)
  expect(selected.disabled).toBe(false)
  expect(slot.textContent).toBe('30')
  expect(loaded).toHaveBeenCalledOnce()
})
