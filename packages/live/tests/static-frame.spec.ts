import { expect, it } from 'vitest'
import { MAX_PAGE_BYTES, MAX_PROGRAM_ANSWER } from '../src/index.js'
import { checkPage, compilePage, readStaticFrame } from '../src/sandbox.js'
import { compileStreamingPage } from '../src/stream-page.js'

const frame = { kind: 'streaming', markup: '<p>静态预览</p>', styles: 'p{color:var(--wm-ink)}', hasScriptPending: false }

it('accepts serialized, approved markup exceeding the source budget through entity escaping only as a static frame', () => {
  const html = '<div>' + '&'.repeat(12_000) + '</div>'
  const draft = compileStreamingPage(['正文', '```workmate-page', html, '<script>'].join('\n'))
  if (draft?.kind !== 'streaming') throw Error('Expected a static draft')
  expect(draft.hasScriptPending).toBe(true)
  expect(draft.markup.length).toBeGreaterThan(MAX_PAGE_BYTES)
  expect(compilePage(draft.markup)).toBeUndefined()
  expect(readStaticFrame(draft)).toEqual({ ...draft, hasScriptPending: false })
  expect(readStaticFrame(frame)).toEqual(frame)
})

it.each([
  { kind: 'complete' }, { markup: '<p>图</p><script></script>' }, { markup: '<img onerror="x">' },
  { styles: '</style><p>extra</p>' }, { markup: '<style>p {color:red}</style><p>更改样式</p>' },
  { styles: 'p{background:url(//example.invalid/image)}' }, { markup: '<p>launch&#84;oken</p>' },
  { markup: '<svg><script>1</script></svg>' }, { markup: '<p>字</p>'.repeat(2049) },
  { markup: '<p>' + '字'.repeat(MAX_PROGRAM_ANSWER / 3) + '</p>' }, { hasScriptPending: 'false' },
])('rejects invalid or active preview payload %#', values => {
  expect(readStaticFrame({ ...frame, ...values })).toBeUndefined()
})

const prefix = '公开正文\n```workmate-page\n'
const choices = '<style>.detail{display:none}#near:checked~.walk,#far:checked~.ride{display:block}</style>' +
  '<section><input type="radio" name="trip" id="near" checked><label for="near">步行</label>' +
  '<input type="radio" name="trip" id="far"><label for="far">骑车</label>' +
  '<b class="detail walk">20 分钟</b><b class="detail ride">8 分钟</b>' +
  '<small id="diff">多 12 分钟</small><small>平路 2 公里</small></section>'
const slider = '<div><output for="level">40</output>%<input type="range" id="level" data-wm-range min="0" max="100" step="1" value="40"></div>'
const draft = (source: string) => {
  const parsed = compileStreamingPage(prefix + source)
  if (parsed?.kind !== 'streaming') throw Error('Expected preview frame')
  expect(readStaticFrame(parsed)).toEqual(parsed)
  return parsed.markup
}

it('makes a complete local group usable before the rest of the answer or its script arrives', () => {
  for (const html of [choices, slider]) {
    const open = '<main>' + html.slice(0, html.lastIndexOf('</'))
    expect(draft(open)).toContain('disabled')
    const enabled = draft('<main>' + html + '<p>继续生成')
    expect(enabled).not.toContain('disabled')
    expect(enabled).toContain('input')
  }
  const markup = draft(choices)
  expect(markup).toContain('20 分钟')
  expect(markup).toContain('8 分钟')
  expect(markup).toContain('平路 2 公里')
  expect(markup).not.toContain('多 12 分钟')
  expect(compilePage(choices)?.markup).toContain('多 12 分钟')
})

it.each([
  choices.replace('id="far"', 'id="near"'),
  choices + '<i id="far"></i>',
  choices.replace('name="trip"', 'name="another"'),
  choices.replace('for="far"', 'for="none"'),
  choices.replace(' checked', ''),
  choices.replace('id="far"', 'id="far" checked'),
  choices.replace('id="far"', 'id="far" disabled'),
  choices.replace('#far:checked', '#unknown:checked'),
  choices.replace('~.ride', '~.missing'),
  choices.replace('~.ride', '~.walk'),
  choices.replace('~.walk', '+label').replace('~.ride', '+label'),
  choices.replace('8 分钟', '  '),
  choices.replace('8 分钟', '<i></i>'),
  choices.replace('<b class="detail ride">8 分钟</b>', ''),
  choices.replace('class="detail ride"', 'class="detail ride" hidden'),
  choices.replace(/<style>.*<\/style>/, ''),
])('holds incomplete, unmatched or ambiguous options without changing the final page [%#]', source => {
  expect(draft(source).match(/<input[^>]* disabled/g)).toHaveLength(2)
  const final = compilePage(source)
  expect(final).toBeDefined()
  expect(final?.markup.match(/<input[^>]* disabled/g)?.length ?? 0).toBe(source.includes(' disabled') ? 1 : 0)
})

it('keeps direct CSS outputs and does not let a partial group disable a finished sibling', () => {
  const summary = choices.replaceAll('<b class=', '<output id="key" class=').replaceAll('</b>', '</output>')
    .replace('id="key"', 'id="first"')
  const partial = choices.replaceAll('trip', 'other').replaceAll('near', 'one').replaceAll('far', 'two')
    .replaceAll('diff', 'extra').replace('</section>', '')
  const markup = draft(summary + partial)
  expect(markup).toContain('20 分钟</output>')
  expect(markup).toContain('8 分钟</output>')
  expect(markup.match(/<input[^>]* disabled/g)).toHaveLength(2)
})

it('retains public markup and all published controls when preview feedback is withheld', () => {
  const html = slider.replace('data-wm-range', '') + '<p>公开示例</p>'
  expect(draft(html)).toContain('disabled')
  expect(draft(html)).toContain('公开示例')
  const result = compileStreamingPage(prefix + html + '\n```')
  if (result?.kind !== 'complete' || !result.preview) throw Error('Expected a complete page with preview')
  expect(result.preview.markup).toBe(draft(html))
  expect(result.markup).not.toContain('disabled')
})

it('defers nested auxiliary numbers without removing IDs, visible units or the published value', () => {
  const source = slider.replace('</div>', '<small id="left">剩余 <b id="rest">60</b>%</small><small id="unit">百分比</small></div>')
  const pending = draft(source)
  expect(pending).not.toContain('60')
  expect(pending).toContain('<b id="rest"></b>')
  expect(pending).toContain('百分比')
  expect(compilePage(source)?.markup).toContain('<b id="rest">60</b>')
})

const dropdown = '<select id="kind"><option value="one">概要</option><option value="more">展开</option></select>'
const details = '<output>详细信息</output>'
const dropdownCss = '<style>output{display:none}select:has(option[value="more"]:checked)~output{display:block}</style>'

it('keeps script-only selects at their initial value until the authorized page can listen for changes', () => {
  const source = '<section>' + dropdown + details + '</section>'
  const script = '<script>document.querySelector("select").onchange=()=>{document.querySelector("output").textContent="更新"}</script>'
  const result = compileStreamingPage(prefix + source + script + '\n```')
  if (result?.kind !== 'complete' || !result.preview) throw Error('Expected a complete page with preview')
  expect(draft(source)).toContain('disabled')
  expect(result.preview.markup).toBe(draft(source))
  expect(result.markup).not.toContain('disabled')
})

it('only enables the closed dropdown with a matching local option and a reachable result', () => {
  const other = dropdown.replace('kind', 'other').replace('more', 'none')
  const body = '<section>' + dropdown + details + other + '</section>'
  expect(draft(dropdownCss + body)).toContain('<select id="kind">')
  expect(draft(dropdownCss + body)).toContain('<select id="other" disabled')
  expect(draft(dropdownCss + body.replace('</section>', ''))).toContain('<select id="kind" disabled')
  expect(draft(dropdownCss + body.replace(details, '<output></output>'))).toContain('<select id="kind" disabled')
  expect(draft(dropdownCss + body.replace('id="other"', 'id="kind"')).match(/<select[^>]* disabled/g)).toHaveLength(2)
  expect(draft(dropdownCss.replace('~', '+') + body.replace(details, '<i>说明</i>' + details))).toContain('<select id="kind" disabled')
})

const selectRules = '#kind:has(option[value="one"]:checked)+#low,' +
  '#kind:has(option[value="more"]:checked)~#high{display:block}'
const selectStyle = '<style>' + selectRules + '</style>'
const results = '<output id="low">已完成 25%</output><output id="high">已完成 65%</output>'
const facts = '<small>任务总量 100 MB</small><small id="unit">百分比</small><output for="kind">单位 1%</output>'
const more = '<section><input id="later" type="radio" name="trip"><label for="later">其它</label>' +
  '<small id="size">文件大小 128 MB</small></section>'

it.each(['small', 'output'])('defers only the %s auxiliary reading of a working CSS dropdown', tag => {
  const slot = '<' + tag + ' id="left">剩余 <b id="num">75</b>%</' + tag + '>'
  const panel = selectStyle + '<section>' + dropdown + results + slot + facts + '</section>'
  const independent = '<section><select id="sort"><option>最新</option></select><small id="count">共 12 项</small></section>'
  const source = panel + independent
  const markup = draft(source)
  expect(markup).toContain(dropdown + results)
  expect(markup).toContain('<' + tag + ' id="left"><b id="num"></b></' + tag + '>' + facts)
  expect(markup).toContain(independent.replace('id="sort"', 'id="sort" disabled=""'))
  expect(draft(panel.replace('</section>', ''))).toContain(slot)
  expect(draft(panel.replace(selectStyle, ''))).toContain(slot)
  expect(draft(panel.replace('value="more">', 'value="other">').replace('value="one">', 'value="none">'))).toContain(slot)
  const full = compileStreamingPage(prefix + source + '\n```')
  if (full?.kind !== 'complete' || !full.preview) throw Error('Expected a complete page with preview')
  expect(readStaticFrame(full.preview)?.markup).toBe(markup)
  expect(full.markup).toContain(slot)
})

it.each(['trip', 'other'])('keeps radio results and facts through an appended %s group', name => {
  const original = choices.replace('<b class="detail walk">', '<output id="walk" class="detail walk">')
    .replace('<b class="detail ride">', '<output id="ride" class="detail ride">').replaceAll('</b>', '</output>')
  const extra = more.replace('name="trip"', 'name="' + name + '"')
  for (const tail of [extra.split('<label')[0], extra]) {
    const markup = draft(original + tail)
    expect(markup).toContain('<small id="diff"></small><small>平路 2 公里</small>')
    expect(markup).toContain('20 分钟</output>')
    expect(markup).toContain('8 分钟</output>')
    expect(markup.match(/<input[^>]* disabled/g)).toHaveLength(name === 'trip' ? 3 : 1)
  }
  const full = compileStreamingPage(prefix + original + extra + '\n```')
  if (full?.kind !== 'complete' || !full.preview) throw Error('Expected a complete page with preview')
  expect(readStaticFrame(full.preview)?.markup).toBe(draft(original + extra))
  expect(full.preview.markup).toContain('文件大小 128 MB')
  expect(full.markup).toContain('多 12 分钟')
  expect(full.markup).not.toContain('disabled')
})

it.each([
  ['output', selectStyle, dropdown + results],
  ['small', '', slider.slice('<div>'.length, -'</div>'.length)],
])('keeps a disabled radio’s CSS %s result on reread when another control is still active', (tag, css, control) => {
  const feedback = '<' + tag + ' class="detail ride" id="ride">8 分钟</' + tag + '>'
  const source = css + choices.replace('<section>', '<section>' + control)
    .replace('<b class="detail ride">8 分钟</b>', feedback) + more
  const markup = draft(source)
  expect(markup).toContain(feedback)
  expect(markup.match(/<(?:input|select)[^>]* disabled/g)).toHaveLength(3)
  expect(markup).not.toContain('多 12 分钟')
})

it('leaves independent numbers alone in a radio block that cannot be edited even locally', () => {
  const source = choices.replace('id="far"', 'id="far" disabled')
  expect(draft(source + more)).toContain('多 12 分钟')
  expect(draft(source + more).match(/<input[^>]* disabled/g)).toHaveLength(3)
})

const hours = Array.from({ length: 24 }, (_, i) => i)
const hourRules = hours.map(i => '#h' + i + ':checked~#v' + i + '{display:block}').join('')
const hourPanel = '<section>' + hours.map(i =>
  '<input type="radio" name="hour" id="h' + i + '"' + (i ? '' : ' checked') + '><label for="h' + i + '">' + i + '</label>',
).join('') + hours.map(i => '<small id="v' + i + '">' + i + ' 时</small>').join('') + '</section>'
const progressRadios = '<input type="radio" name="step" id="start" checked><label for="start">起始</label>' +
  '<input type="radio" name="step" id="now"><label for="now">当前</label>'
const progressRules = '#start:checked~#low,#now:checked~#high{display:block}'

it.each([
  ['select', 'first'], ['select', 'last'], ['radio', 'first'], ['radio', 'last'],
])('preserves %s results with the feedback rules %s as a dense chart grows', (type, order) => {
  const select = type === 'select'
  const rules = select ? selectRules : progressRules
  const css = '<style>' + (order === 'first' ? rules + hourRules : hourRules + rules) + '</style>'
  const main = '<section>' + (select ? dropdown : progressRadios) + results +
    '<small id="left">剩余 <b id="pending">75</b>%</small>' + facts + '</section>'
  const start = css + main + hourPanel + '<div>'
  const count = (draft(start).match(/<[a-z]/g) ?? []).length + 1
  const frame = (size: number) => start + '<i></i>'.repeat(size - count)
  const source = frame(1501) + '</div>'
  const verify = (markup: string) => {
    expect(markup).toContain(results)
    expect(markup).toContain('<b id="pending"></b>')
    expect(markup).toContain(facts)
    expect(markup).toContain('<small id="v23">23 时</small>')
  }
  for (const size of [1260, 1261, 1501]) verify(draft(frame(size)))
  const full = compileStreamingPage(prefix + source + '\n```')
  if (full?.kind !== 'complete' || !full.preview) throw Error('Expected pending preview')
  expect(readStaticFrame(full.preview)).toEqual(full.preview)
  verify(full.preview.markup)
  expect(full.markup).toContain('<b id="pending">75</b>')
})

it('withholds an inconclusive frame instead of using partial matches, without rejecting its final page', () => {
  const panel = '<section>' + dropdown + results + '<small id="left">剩余 75%</small></section>'
  const wideRules = '#kind:has(option[value="one"]:checked)~output{display:block}'.repeat(80)
  const html = selectStyle + panel + '<style>' + wideRules + '</style><div>' + '<i></i>'.repeat(1400) + '</div>'
  expect(draft(selectStyle + panel)).not.toContain('剩余 75%')
  expect(compileStreamingPage(prefix + html)).toBeUndefined()
  const full = compileStreamingPage(prefix + html + '\n```')
  if (full?.kind !== 'complete') throw Error('Expected a complete page')
  expect(full.preview).toBeUndefined()
  expect(readStaticFrame({ ...frame, styles: wideRules, markup: panel + '<div>' + '<i></i>'.repeat(1400) + '</div>' })).toBeUndefined()
  expect(full.markup).toContain(results)
  expect(full.markup).toContain('剩余 75%')
  expect(compileStreamingPage(prefix + html + '<input onclick="bad()">')).toEqual({ kind: 'rejected' })
})

it('keeps sibling order and parent checks when looking up a result by ID', () => {
  const style = '<style>' + progressRules + '</style>'
  const high = '<output id="high">65%</output>'
  const low = '<output id="low">25%</output>'
  const reversed = '<section>' + high + progressRadios + low + '</section>'
  const unrelated = '<section>' + progressRadios + low + '</section><aside>' + high + '</aside>'
  for (const source of [reversed, unrelated]) {
    expect(draft(style + source).match(/<input[^>]* disabled/g)).toHaveLength(2)
  }
})

it('does not extend the publication budget for a late matching selector', () => {
  const invalid = '#missing:checked~#low{display:block}'.repeat(60)
  const body = '<section>' + progressRadios + results + '</section><div>' + '<i></i>'.repeat(1400) + '</div>'
  const html = '<style>' + invalid + progressRules + '</style>' + body
  expect(checkPage(html)).toEqual({ ok: false, reason: 'inactive' })
  expect(checkPage('<style>' + progressRules + invalid + '</style>' + body).ok).toBe(true)
})
