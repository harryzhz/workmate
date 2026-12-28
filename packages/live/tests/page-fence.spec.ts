import { describe, expect, it } from 'vitest'
import {
  PAGE_FENCE, MAX_PAGE_BYTES, MAX_PROGRAM_ANSWER, RESERVED_FENCES, projectReplyBlocks,
  publicReply, publicReplyBlocks, readLiveAnswer, readPage, readProgram, trimReplyEdges,
} from '../src/index.js'

const body = '上下两条曲线在第三周相交。'
const html = '<div>仅限页面</div>\n<script>const point = 3</script>'
const header = '```' + PAGE_FENCE
const page = [header, html, '```'].join('\n')
const reply = [body, page].join('\n')

describe('private page fences', () => {
  it('recognizes only a complete final page with independently readable prose', () => {
    for (const raw of [reply, reply.replaceAll('\n', '\r\n'), reply + '\n  ']) {
      const source = raw.includes('\r') ? html.replaceAll('\n', '\r\n') : html
      expect(readPage(raw)).toBe(source)
      expect(projectReplyBlocks([raw])).toEqual({ texts: [body], program: source, pageDetected: true })
      expect(publicReply(raw)).toBe(body)
    }
    expect(projectReplyBlocks([body, header, html, '```']).program).toBe(html)
    expect(publicReply(page)).toBe('未收到完整回答。')
    for (const raw of [page, reply + '\n补充', reply.replace(html, ''), reply.replace(html, 'function view(){}'),
      reply.replaceAll('```', '~~~'), reply.replace(header, header + ' v=2'), reply.replace(header, header.toUpperCase())]) {
      expect(projectReplyBlocks([raw]).pageDetected).toBe(true)
      expect(readPage(raw)).toBeUndefined()
      expect(publicReply(raw)).not.toMatch(/仅限页面|workmate-page|function view/i)
    }
  })

  it.each([
    [reply.slice(0, -3), 'incomplete'], [reply + '\n' + page, 'multiple'], [page, 'no-body'],
    [reply + '\n还有正文', 'format'], [reply.replace(header, header + ' v=2'), 'format'],
  ])('identifies a malformed final reply without returning its source %#', (raw, pageIssue) => {
    const result = projectReplyBlocks([raw])
    expect(result.pageIssue).toBe(pageIssue)
    expect(result.program).toBeUndefined()
    expect(JSON.stringify(result)).not.toContain('仅限页面')
  })

  it('never exposes a partial header or interrupted source at any streaming cut', () => {
    for (let end = 4; end < page.length; end++) {
      const partial = page.slice(0, end)
      expect(publicReply(body + '\n' + partial)).toBe(body)
      expect(projectReplyBlocks([body, partial])).toEqual({ texts: [body], pageDetected: true, pageIssue: expect.any(String) })
    }
  })

  it.each(RESERVED_FENCES)('rejects mixed or nested %s and never upgrades a historical record', name => {
    const other = ['```' + name, '独立内容', '```'].join('\n')
    for (const raw of [reply + '\n' + other, [body, other, page].join('\n'), reply.replace(html, other + '\n' + html)]) {
      expect(publicReply(raw)).toBe(body)
      expect(projectReplyBlocks([raw]).program).toBeUndefined()
      expect(readPage(raw)).toBeUndefined()
      expect(readProgram(raw)).toBeUndefined()
      expect(readLiveAnswer(raw)).toBeUndefined()
    }
    const legacy = [body, other].join('\n')
    expect(projectReplyBlocks([legacy])).toMatchObject({ texts: [body], pageDetected: true, program: undefined })
  })

  it('hides a second reserved opener even when it is fragmented inside an incomplete page', () => {
    const projected = projectReplyBlocks([body, header, '<main>', '```workmate-pa', 'ge', 'private', '```', html, '```'])
    expect(projected).toEqual({ texts: [body], pageDetected: true, pageIssue: 'format' })
  })

  it('keeps literal examples visible and never grants them a page', () => {
    for (const example of ['````markdown\n' + page + '\n````', page.replace(/^/gm, '    '),
      '普通示例\n```html\n' + html + '\n```', '```workmate-page-example\n教学\n```']) {
      expect(publicReply(example)).toBe(example)
      expect(publicReplyBlocks(example.split('\n')).join('\n')).toBe(example)
      expect(readPage(example)).toBeUndefined()
      expect(publicReply(trimReplyEdges(example))).toBe(example)
    }
  })

  it('counts UTF-8 bytes for the source and full answer even across text blocks', () => {
    const source = '<p>' + '月'.repeat((MAX_PAGE_BYTES - 9) / 3) + 'ab</p>'
    const full = [header, source, '```'].join('\n')
    expect(Buffer.byteLength(source)).toBe(MAX_PAGE_BYTES)
    const prefix = '答' + 'a'.repeat(MAX_PROGRAM_ANSWER - Buffer.byteLength(full) - 4)
    expect(projectReplyBlocks([prefix, full]).program).toBe(source)
    expect(projectReplyBlocks([prefix + 'x', full]).program).toBeUndefined()
    const over = full.replace('ab', 'abc')
    expect(projectReplyBlocks([body, over])).toEqual({ texts: [body], pageDetected: true, pageIssue: 'oversize' })
  })
})

describe('adjacent public code and private source', () => {
  it.each(RESERVED_FENCES)('keeps the complete example before every split of %s', name => {
    for (const marker of ['`', '~']) {
      const fence = marker.repeat(3)
      const long = fence + marker
      const example = [body, long + 'md', fence + name, '公开示例', fence, long].join('\n')
      const ordinary = [body, fence + 'js', 'const n = 1', fence].join('\n')
      const open = fence + name
      for (const prefix of [ordinary, example]) {
        for (let first = 1; first < open.length; first++) {
          for (let second = first + 1; second <= open.length; second++) {
            const parts = [open.slice(0, first), open.slice(first, second), open.slice(second)].filter(Boolean)
            const blocks = [prefix, ...parts, html, fence, '公开尾句']
            expect(projectReplyBlocks(blocks)).toEqual({ texts: [prefix + '\n\n公开尾句'], pageDetected: true, pageIssue: expect.any(String) })
          }
        }
      }
    }
  })

  it('distinguishes the close of an example from a marker still inside the example', () => {
    const prefix = [body, '```js', 'const n = 1']
    const split = ['``', '`workmate-page', html, '```']
    const example = [...prefix, ...split]
    expect(publicReplyBlocks(example)).toEqual(example)
    const adjacent = [...example, ...split]
    expect(projectReplyBlocks(adjacent)).toEqual({ texts: [example.join('\n')], pageDetected: true, pageIssue: expect.any(String) })
    expect(projectReplyBlocks([...prefix, '```', page])).toMatchObject({ program: html })
  })

  it.each(RESERVED_FENCES)('recovers a deduplicated marker before every language split of %s only for redaction', name => {
    for (const mark of ['`', '~']) {
      const fence = mark.repeat(3)
      const example = [body, fence + 'js', 'const n = 1', fence].join('\n')
      for (let i = 1; i <= name.length; i++) {
        const label = [name.slice(0, i), name.slice(i)].filter(Boolean)
        const fields = [example + '\n' + mark, mark, ...label, html, fence, '公开尾句']
        expect(publicReplyBlocks(fields, { deduplicatedMarkers: true })).toEqual([example + '\n\n公开尾句'])
        expect(projectReplyBlocks(fields)).toEqual({ texts: fields, pageDetected: false })
        const original = [fields[0]!, mark, ...fields.slice(1)]
        expect(projectReplyBlocks(original)).toEqual({ texts: [example + '\n\n公开尾句'], pageDetected: true, pageIssue: expect.any(String) })
      }
    }
  })

  it.each(RESERVED_FENCES)('recovers only isolated repeated pairs before %s in old caches', name => {
    for (const mark of ['`', '~']) {
      const pair = mark.repeat(2)
      const example = [body, mark.repeat(3) + 'js', 'const n = 1', mark.repeat(3)].join('\n')
      const shorterClose = [example, pair, name, html, mark.repeat(3), '仍在围栏内']
      expect(publicReplyBlocks(shorterClose, { deduplicatedMarkers: true })).toEqual([example])
      for (const copies of [2, 3]) {
        const tail = [name.slice(0, 6), name.slice(6), html, pair.repeat(copies), '公开尾句']
        const fields = [example, ...Array<string>(copies).fill(pair), ...tail]
        const cached = [example, pair, ...tail]
        const visible = [example + '\n\n公开尾句']
        expect(projectReplyBlocks(fields)).toEqual({ texts: visible, pageDetected: true, pageIssue: expect.any(String) })
        expect(projectReplyBlocks(cached)).toEqual({ texts: cached, pageDetected: false })
        expect(publicReplyBlocks(cached, { deduplicatedMarkers: true })).toEqual(visible)
        const attached = [example + '\n' + pair, ...tail]
        expect(publicReplyBlocks(attached, { deduplicatedMarkers: true })).toEqual(attached)
      }
    }
  })

  it('keeps a long series of short literal markers intact before a separate private block', () => {
    const prefix = ['````md', ...Array<string>(16_000).fill('`'), '````']
    const blocks = [...prefix, '`', '`', '`workmate-page', html, '```']
    expect(projectReplyBlocks(blocks)).toEqual({ texts: [prefix.join('\n')], pageDetected: true, pageIssue: expect.any(String) })
  })
})
