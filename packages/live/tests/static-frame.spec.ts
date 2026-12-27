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
