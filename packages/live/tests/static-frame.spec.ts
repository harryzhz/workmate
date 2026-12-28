import { expect, it } from 'vitest'
import { MAX_PAGE_BYTES, MAX_PROGRAM_ANSWER } from '../src/index.js'
import { compilePage, readStaticFrame } from '../src/sandbox.js'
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
  if (result?.kind !== 'complete') throw Error('Expected a complete page')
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
  if (result?.kind !== 'complete') throw Error('Expected a complete page')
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
