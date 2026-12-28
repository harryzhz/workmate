import { describe, expect, it } from 'vitest'
import { MAX_PAGE_BYTES, MAX_PROGRAM_ANSWER, RESERVED_FENCES, readPage } from '../src/index.js'
import { isPagePublic } from '../src/page-privacy.js'
import { compilePage } from '../src/sandbox.js'
import { compileStreamingPage, readStreamingPage } from '../src/stream-page.js'

const header = '```workmate-page'
const prefix = '公开正文\n' + header + '\n'
const end = '\n```'
const body = '<main>当前结果</main>'
const rejected = { kind: 'rejected' }
const preview = (source: string) => compileStreamingPage(prefix + source)

describe('streaming page envelope', () => {
  it('uses the same unique final top-level fence and does not expose partial closing markers', () => {
    for (const sep of ['\n', '\r\n']) {
      const start = ['```js', 'const x=1', '```', header, body].join(sep)
      for (const suffix of ['', sep, sep + '`', sep + '``']) {
        expect(readStreamingPage(start + suffix)).toEqual({ state: 'streaming', source: body })
        expect(readPage(start + suffix)).toBeUndefined()
      }
      const complete = start + sep + '```'
      expect(readStreamingPage(complete)).toEqual({ state: 'complete', source: readPage(complete) })
      expect(compileStreamingPage(complete + sep + '补充')).toEqual(rejected)
    }
  })

  it('ignores literal examples, old fences, invalid headers and missing public prose', () => {
    for (const raw of [
      '普通正文', '````md\n' + prefix + body, prefix.replace(header, '    ' + header) + body,
      prefix.replace(header, '~~~workmate-page') + body, prefix.replace(header, header + ' v=2') + body,
      prefix.replace(header, '```workmate-live-jsx') + body, header + '\n' + body,
    ]) {
      expect(readStreamingPage(raw)).toBeUndefined()
      expect(compileStreamingPage(raw)?.kind).not.toBe('streaming')
    }
  })

  it('does not terminate a stream while typing a real opener after a literal example', () => {
    for (const example of ['示例 ' + header, '    ' + header, ['````md', header, body, '```', '````'].join('\n')]) {
      const start = example + '\n'
      for (let i = 0; i < header.length; i++) {
        expect(compileStreamingPage(start + header.slice(0, i))).toBeUndefined()
      }
      expect(compileStreamingPage(start + header + '\n' + body)?.kind).toBe('streaming')
    }
  })

  it.each(RESERVED_FENCES)('invalidates an earlier frame when mixed with %s', name => {
    const another = '\n```' + name + '\n'
    for (const raw of [prefix + body + another, prefix + body + end + another, another + body + end + '\n' + prefix + body]) {
      expect(readStreamingPage(raw)).toBeUndefined()
      expect(compileStreamingPage(raw)).toEqual(rejected)
    }
  })

  it('enforces both UTF-8 budgets before the closing marker arrives', () => {
    const exact = '<p>' + '月'.repeat((MAX_PAGE_BYTES - 9) / 3) + 'ab</p>'
    const full = '字'.repeat(100) + 'x'.repeat(MAX_PROGRAM_ANSWER - 300 - Buffer.byteLength(prefix + exact)) + prefix + exact
    expect(readStreamingPage(full)?.source).toBe(exact)
    expect(compileStreamingPage(full)?.kind).toBe('streaming')
    expect(preview(exact + end)?.kind).toBe('complete')
    for (const raw of ['x' + full, prefix + exact + 'a', prefix + '月'.repeat(MAX_PAGE_BYTES)]) {
      expect(readStreamingPage(raw)).toBeUndefined()
      expect(compileStreamingPage(raw)).toEqual(rejected)
    }
  })
})

describe('progressive page compiler', () => {
  const css = 'rect{fill:url(#g)}'
  const style = '<style>' + css + '</style>'
  const svg = '<svg><defs><linearGradient id="g"><stop offset="1"/></linearGradient></defs><rect fill="url(#g)"/></svg>'
  const canvas = '<canvas id="drawing"></canvas>'
  const script = '<script>const draw=()=>document.querySelector("canvas").getContext("2d").fillRect(0,0,1,1);draw()</script>'
  const source = '<!doctype html><html><head>' + style + '</head><body>' + body + svg + canvas +
    '<section><style>p{margin:0}</style><p title="x > y">月亮🌙&#x26;</p></section>' + script + '</body></html>'

  it('renders every safe prefix without executing or serializing guest code or incomplete attributes', () => {
    const full = prefix + source + end
    let visible = false
    let pending = false
    for (let i = 0; i < full.length; i++) {
      const result = compileStreamingPage(full.slice(0, i))
      if (!result) continue
      if (result.kind !== 'streaming') throw new Error('Unexpected stream event at cut ' + i)
      expect(result.markup).not.toMatch(/<script|<style|\.fillRect|url\(#g\)\}/i)
      expect(result).not.toHaveProperty('body')
      expect(result).not.toHaveProperty('source')
      if (result.markup.includes('当前结果')) visible = true
      if (visible) expect(result.markup).toContain('当前结果')
      if (result.hasScriptPending) pending = true
    }
    expect(visible && pending).toBe(true)
    const complete = compileStreamingPage(full)
    expect(complete).toEqual({
      kind: 'complete', source, ...compilePage(source, isPagePublic),
      preview: preview(source),
    })
    if (complete?.kind !== 'complete' || !complete.preview) throw new Error('No final preview')
    expect(complete.preview.styles).toBe(css + '\np{margin:0}')
    expect(complete.preview.markup).toContain(canvas)
    expect(complete.preview.markup).toContain('<svg>')
    expect(complete.preview.markup).not.toMatch(/script|style|\.fillRect/)
  })

  it('treats a half tag, attribute, style, and unclosed script according to their actual parse state', () => {
    expect(preview(style)).toBeUndefined()
    expect(preview(body + '<arti')).toEqual(preview(body))
    expect(preview(body + '<div title="正在写')).toBeUndefined()
    expect(preview(body + '<style>p{margin:')).toBeUndefined()
    expect(preview(body + '<script>const n = ')).toEqual({
      kind: 'streaming', styles: '', markup: body, hasScriptPending: true,
    })
    expect(preview(body + '<script>const n = ' + end)).toEqual(rejected)
    expect(preview(body + '<script>const n = ;</script>' + end)).toEqual(rejected)
    expect(preview(style + end)).toEqual(rejected)
  })

  it.each([
    '<meta http-equiv="refresh"', '<object>', '<iframe', '<svg><script>', '<p onclick="x',
    '<img src="/asset', '<img src="https://example.invalid', '<a href="/other">',
    '<p title="https&#58;//example.invalid">', '<style>@import "local', '<style>p{background:url(/',
    '<svg><path fill="url(//example.invalid)', '<input type="password">', '<script src="',
    '<script>fetch(', '<script>new WebSocket(', '<script>navigator.sendBeacon(',
    '<script>window["fetch"](', '<script>f\\u0065tch(', '<script>import(',
    '<script>document.createElement("script")', '<script>document.cookie = ', '<script>postMessage(1)</script>',
    '<p>launch&#84;oken</p>', '<span>token=dummy', '<div>Bearer ' + 'a'.repeat(24),
    '<div>' + 'ou' + '_synthetic', '<div>/' + 'home' + '/sample/path', '<p>&#0;</p>',
  ])('clears on a policy violation, including an unfinished forbidden fragment %#', tail => {
    expect(preview(body + tail)).toEqual(rejected)
    expect(preview(body + tail + end)).toEqual(rejected)
  })

  it('runs caller privacy checks against decoded text without overriding baseline privacy checks', () => {
    const raw = prefix + body
    expect(compileStreamingPage(raw + '<p>priv&#97;te', text => !text.includes('private'))).toEqual(rejected)
    expect(compileStreamingPage(raw + '<p>token=dummy', () => true)).toEqual(rejected)
    expect(() => compileStreamingPage(raw, () => { throw new Error('privacy unavailable') })).toThrow('privacy unavailable')
  })

  it('applies the same inclusive element and depth limits during and after streaming', () => {
    for (const exact of ['<br>'.repeat(2048), '<div>'.repeat(63), '<div>'.repeat(62) + '文字']) {
      expect(preview(exact)?.kind).toBe('streaming')
      expect(preview(exact + end)?.kind).toBe('complete')
    }
    for (const over of ['<br>'.repeat(2049), '<div>'.repeat(64), '<div>'.repeat(63) + '文字', '<div>'.repeat(9600)]) {
      expect(preview(over)).toEqual(rejected)
      expect(preview(over + end)).toEqual(rejected)
      expect(compilePage(over)).toBeUndefined()
    }
  })

  it('recognizes every prefix of camel-case SVG tags, local paint references and embedded raster images', () => {
    const image = '<img alt="像素" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==">'
    const raw = body + '<svg><defs><clipPath id="c"><circle/></clipPath><radialGradient id="g"/>' +
      '<filter><feGaussianBlur/><feColorMatrix/><feMerge><feMergeNode/></feMerge></filter></defs>' +
      '<rect fill="url(#g)" clip-path="url(#c)"/><use href="#c"/></svg>' + image
    for (let i = body.length; i < raw.length; i++) {
      expect(preview(raw.slice(0, i))?.kind).not.toBe('rejected')
    }
    expect(preview(raw + end)?.kind).toBe('complete')
  })
})
