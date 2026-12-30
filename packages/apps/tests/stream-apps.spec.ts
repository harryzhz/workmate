import { describe, expect, it } from 'vitest'
import { MAX_APPS_BYTES, RESERVED_FENCES } from '../src/index.js'
import { checkApps, compileApps } from '../src/sandbox.js'
import { compileStreamingApps as preview } from '../src/stream-apps.js'

const body = '<main>当前结果</main>'
const rejected = { kind: 'rejected' }

describe('independent Apps source stream', () => {
  it.each(RESERVED_FENCES)('rejects a chat response marked %s as a source or draft', name => {
    const raw = ['公开正文', '```' + name, body, '```'].join('\n')
    expect(preview(raw)).toEqual(rejected)
    expect(checkApps(raw)).toEqual({ ok: false, reason: 'syntax' })
  })

  it('limits source by UTF-8 bytes from the first chunk', () => {
    const exact = '<p>' + '月'.repeat((MAX_APPS_BYTES - 9) / 3) + 'ab</p>'
    expect(Buffer.byteLength(exact)).toBe(MAX_APPS_BYTES)
    expect(preview(exact)?.kind).toBe('streaming')
    expect(preview(exact + 'a')).toEqual(rejected)
    expect(checkApps(exact + 'a')).toEqual({ ok: false, reason: 'oversize' })
  })
})

describe('progressive Apps compiler', () => {
  const css = 'rect{fill:url(#g)}'
  const style = '<style>' + css + '</style>'
  const svg = '<svg><defs><linearGradient id="g"><stop offset="1"/></linearGradient></defs><rect fill="url(#g)"/></svg>'
  const canvas = '<canvas id="drawing"></canvas>'
  const script = '<script>const draw=()=>document.querySelector("canvas").getContext("2d").fillRect(0,0,1,1);draw()</script>'
  const source = '<!doctype html><html><head>' + style + '</head><body>' + body + svg + canvas +
    '<section><style>p{margin:0}</style><p title="x > y">月亮🌙&#x26;</p></section>' + script + '</body></html>'

  it('renders every safe prefix without executing or serializing guest code or incomplete attributes', () => {
    const full = source
    let visible = false
    let pending = false
    for (let i = 0; i < full.length; i++) {
      const result = preview(full.slice(0, i))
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
    const complete = preview(full)
    if (complete?.kind !== 'streaming') throw new Error('No final preview')
    expect(complete.styles).toBe(css + '\np{margin:0}')
    expect(complete.markup).toContain(canvas)
    expect(complete.markup).toContain('<svg>')
    expect(complete.markup).not.toMatch(/script|style|\.fillRect/)
    expect(complete).not.toHaveProperty('source')
    expect(complete).not.toHaveProperty('body')
    expect(compileApps(source)?.body).toContain('fillRect')
  })

  it('treats a half tag, attribute, style, and unclosed script according to their actual parse state', () => {
    expect(preview(style)).toBeUndefined()
    expect(preview(body + '<arti')).toEqual(preview(body))
    expect(preview(body + '<div title="正在写')).toBeUndefined()
    expect(preview(body + '<style>p{margin:')).toBeUndefined()
    expect(preview(body + '<script>const n = ')).toEqual({
      kind: 'streaming', styles: '', markup: body, hasScriptPending: true,
    })
    expect(checkApps(body + '<script>const n = ')).toEqual({ ok: false, reason: 'syntax' })
    expect(preview(body + '<script>const n = ;</script>')).toEqual(rejected)
    expect(checkApps(style)).toEqual({ ok: false, reason: 'empty' })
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
    '<div>' + 'ou' + '_synthetic', '<p>' + 'omt' + '_synthetic', '<div>/' + 'home' + '/sample/path', '<p>&#0;</p>',
  ])('clears on a policy violation, including an unfinished forbidden fragment %#', tail => {
    expect(preview(body + tail)).toEqual(rejected)
    expect(checkApps(body + tail).ok).toBe(false)
  })

  it('runs caller privacy checks against decoded text without overriding baseline privacy checks', () => {
    const raw = body
    expect(preview(raw + '<p>priv&#97;te', text => !text.includes('private'))).toEqual(rejected)
    expect(preview(raw + '<p>token=dummy', () => true)).toEqual(rejected)
    expect(() => preview(raw, () => { throw new Error('privacy unavailable') })).toThrow('privacy unavailable')
  })

  it('applies the same inclusive element and depth limits during and after streaming', () => {
    for (const exact of ['<br>'.repeat(2048), '<div>'.repeat(63), '<div>'.repeat(62) + '文字']) {
      expect(preview(exact)?.kind).toBe('streaming')
      expect(compileApps(exact)).toBeDefined()
    }
    for (const over of ['<br>'.repeat(2049), '<div>'.repeat(64), '<div>'.repeat(63) + '文字', '<div>'.repeat(9600)]) {
      expect(preview(over)).toEqual(rejected)
      expect(compileApps(over)).toBeUndefined()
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
    expect(preview(raw)?.kind).toBe('streaming')
  })
})
