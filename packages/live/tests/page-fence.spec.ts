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

  it('never exposes a partial header or interrupted source at any streaming cut', () => {
    for (let end = 4; end < page.length; end++) {
      const partial = page.slice(0, end)
      expect(publicReply(body + '\n' + partial)).toBe(body)
      expect(projectReplyBlocks([body, partial])).toEqual({ texts: [body], pageDetected: true })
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
    expect(projected).toEqual({ texts: [body], pageDetected: true })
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
    expect(projectReplyBlocks([body, over])).toEqual({ texts: [body], pageDetected: true })
  })
})
