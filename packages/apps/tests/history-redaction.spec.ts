import { describe, expect, it } from 'vitest'
import {
  RESERVED_FENCES, pendingFence, projectReplyBlocks,
  publicReply, publicReplyBlocks, trimReplyEdges,
} from '../src/index.js'

const body = '上下两条曲线在第三周相交。'
const html = '<div>仅限页面</div>\n<script>const point = 3</script>'
const header = '```workmate-page'
const page = [header, html, '```'].join('\n')
const reply = [body, page].join('\n')

describe('redaction only for historical protocols', () => {
  it('never decodes a reply or returns source, including a complete historical answer', () => {
    for (const raw of [reply, reply.replaceAll('\n', '\r\n'), reply + '\n  ', reply.slice(0, -3),
      reply + '\n' + page, reply.replaceAll('```', '~~~'), reply.replace(header, header + ' v=2'),
      reply.replace(header, header.toUpperCase()), reply.replace(html, html.repeat(4096))]) {
      expect(projectReplyBlocks([raw])).toEqual({ texts: [body], appsDetected: true })
      expect(publicReply(raw)).toBe(body)
    }
    expect(projectReplyBlocks([body, header, html, '```'])).toEqual({ texts: [body], appsDetected: true })
    expect(publicReply(page)).toBe('未收到完整回答。')
    expect(publicReply(reply + '\n还有正文')).toBe(body + '\n\n还有正文')
  })

  it.each(RESERVED_FENCES)('holds possible streaming prefixes of %s', name => {
    const open = '```' + name
    for (let end = 1; end <= open.length; end++) {
      expect(pendingFence(body + '\n' + open.slice(0, end))?.at).toBe(body.length + 1)
    }
    expect(pendingFence(body + '\n' + open + '\n' + html)).toEqual({ at: body.length + 1, complete: true })
  })

  it('never exposes a partial header or interrupted source at any streaming cut', () => {
    for (let end = 4; end < page.length; end++) {
      const partial = page.slice(0, end)
      expect(publicReply(body + '\n' + partial)).toBe(body)
      expect(projectReplyBlocks([body, partial])).toEqual({ texts: [body], appsDetected: true })
    }
  })

  it.each(RESERVED_FENCES)('rejects mixed or nested %s and never upgrades a historical record', name => {
    const other = ['```' + name, '独立内容', '```'].join('\n')
    for (const raw of [reply + '\n' + other, [body, other, page].join('\n'), reply.replace(html, other + '\n' + html)]) {
      expect(publicReply(raw)).toBe(body)
      expect(projectReplyBlocks([raw])).toEqual({ texts: [body], appsDetected: true })
    }
    const legacy = [body, other].join('\n')
    expect(projectReplyBlocks([legacy])).toMatchObject({ texts: [body], appsDetected: true })
  })

  it('hides a second reserved opener even when it is fragmented inside an incomplete page', () => {
    const projected = projectReplyBlocks([body, header, '<main>', '```workmate-pa', 'ge', 'private', '```', html, '```'])
    expect(projected).toEqual({ texts: [body], appsDetected: true })
  })

  it('keeps literal examples visible and never grants them a page', () => {
    for (const example of ['````markdown\n' + page + '\n````', page.replace(/^/gm, '    '),
      '普通示例\n```html\n' + html + '\n```', '```workmate-page-example\n教学\n```']) {
      expect(publicReply(example)).toBe(example)
      expect(publicReplyBlocks(example.split('\n')).join('\n')).toBe(example)
      expect(publicReply(trimReplyEdges(example))).toBe(example)
    }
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
            expect(projectReplyBlocks(blocks)).toEqual({ texts: [prefix + '\n\n公开尾句'], appsDetected: true })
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
    expect(projectReplyBlocks(adjacent)).toEqual({ texts: [example.join('\n')], appsDetected: true })
    expect(projectReplyBlocks([...prefix, '```', page])).toEqual({ texts: [[...prefix, '```'].join('\n')], appsDetected: true })
  })

  it.each(RESERVED_FENCES)('recovers a deduplicated marker before every language split of %s only for redaction', name => {
    for (const mark of ['`', '~']) {
      const fence = mark.repeat(3)
      const example = [body, fence + 'js', 'const n = 1', fence].join('\n')
      for (let i = 1; i <= name.length; i++) {
        const label = [name.slice(0, i), name.slice(i)].filter(Boolean)
        const fields = [example + '\n' + mark, mark, ...label, html, fence, '公开尾句']
        expect(publicReplyBlocks(fields, { deduplicatedMarkers: true })).toEqual([example + '\n\n公开尾句'])
        expect(projectReplyBlocks(fields)).toEqual({ texts: fields, appsDetected: false })
        const original = [fields[0]!, mark, ...fields.slice(1)]
        expect(projectReplyBlocks(original)).toEqual({ texts: [example + '\n\n公开尾句'], appsDetected: true })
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
        expect(projectReplyBlocks(fields)).toEqual({ texts: visible, appsDetected: true })
        expect(projectReplyBlocks(cached)).toEqual({ texts: cached, appsDetected: false })
        expect(publicReplyBlocks(cached, { deduplicatedMarkers: true })).toEqual(visible)
        const attached = [example + '\n' + pair, ...tail]
        expect(publicReplyBlocks(attached, { deduplicatedMarkers: true })).toEqual(attached)
      }
    }
  })

  it('keeps a long series of short literal markers intact before a separate private block', () => {
    const prefix = ['````md', ...Array<string>(16_000).fill('`'), '````']
    const blocks = [...prefix, '`', '`', '`workmate-page', html, '```']
    expect(projectReplyBlocks(blocks)).toEqual({ texts: [prefix.join('\n')], appsDetected: true })
  })
})

describe('private text split across fields', () => {
  const text = '公开说明'
  it('preserves indented examples but conceals truncated top-level protocols across blocks', () => {
    for (const indent of ['    ', '\t', '  \t']) {
      const parts = ['示例', '', indent + '```workmate-live', indent + '普通占位', '', '结论保留']
      const example = parts.join('\n')
      expect(publicReply(example)).toBe(example)
      expect(publicReplyBlocks(parts).join('\n')).toBe(example)
      expect(publicReplyBlocks([...parts, '   ```workmate-history', 'private'])).toEqual([example])
    }
    expect(publicReplyBlocks([text, '```workmate-live', 'private'])).toEqual([text])
  })

  it('isolates every reserved opener split across logical blocks without promoting it to a program', () => {
    for (const marker of ['```', '~~~']) {
      for (const name of RESERVED_FENCES) {
        const header = marker + name
        for (let i = 1; i < header.length; i++) {
          const parts = [text + '\r\n' + header.slice(0, i), header.slice(i) + ' v=2\r\n私有内容', marker, '补充']
          const answer = projectReplyBlocks(parts)
          expect(answer.texts.join('')).toBe(text + '\r\n\n补充')
          expect(answer.appsDetected).toBe(true)
          expect(projectReplyBlocks([text, header.slice(0, i), header.slice(i), 'private']).texts).toEqual([text])
        }
        expect(publicReplyBlocks([text, ...header, '私有内容'.repeat(40000)])).toEqual([text])
      }
    }
  })

  it('hides versioned content through every header split and every truncated body prefix', () => {
    const header = '```workmate-live-jsx v=2'
    const body = '仅在程序内出现的内容'
    for (let split = 1; split < header.length; split++) {
      for (let end = 0; end <= body.length; end++) {
        const blocks = [text, header.slice(0, split), header.slice(split) + '\r', '\n' + body.slice(0, end)]
        expect(publicReplyBlocks(blocks)).toEqual([text])
        expect(projectReplyBlocks([...blocks, '```']).texts).toEqual([text])
      }
    }
    expect(publicReplyBlocks([text, '```', '`workmate-live-jsx\nprivate', '````'])).toEqual([text])
  })

  it('preserves real line breaks and outer examples, and suppresses standalone source', () => {
    const examples = ['````markdown', '```workmate-live-j', 'sx v=2', '示例', '```', '````']
    expect(publicReplyBlocks(examples)).toEqual(examples)
    const ordinary = '```workmate-live-j\nsx\n示例\n```'
    expect(publicReplyBlocks([ordinary])).toEqual([ordinary])
    const program = '```workmate-live-jsx\nfunction view(){}\n```'
    expect(publicReply(program)).toBe('未收到完整回答。')
    expect(projectReplyBlocks([text, '```workmate-li', 've-jsx', 'private', '```', program]).texts).toEqual([text])
  })

})
