import { describe, expect, it } from 'vitest'
import { projectReplyBlocks } from '@workmate/apps'
import { recordOutboundCardMessage } from '../src/outbound-card-content.js'
import {
  InMemoryOutboundMessageContentStore, LarkBotConfigSchema, LarkBotTransport, appsReplyParts, appsReplyText,
} from '../src/index.js'

const bot = LarkBotConfigSchema.parse({
  id: 'history', name: 'History', larkAppId: 'test-app', larkAppSecret: 'unit-test', defaultWorkingDir: '/example',
})
const room = 'test-room'
const prefix = '公开结论'
const secret = 'privateAppsSource'
const fence = '```'
const page = fence + 'workmate-page'
const card = (parts: string[]) => JSON.stringify({
  schema: '2.0', body: { elements: parts.map(content => ({ tag: 'markdown', content })) },
})
const item = (msg_type: string, content: string, sender_type = 'app', message_id = 'answer') => ({
  message_id, chat_id: room, msg_type, sender: { sender_type }, body: { content },
})

function history(items: ReturnType<typeof item>[]) {
  const store = new InMemoryOutboundMessageContentStore()
  const transport = new LarkBotTransport(bot, { onMessage() {} }, { outboundMessageStore: store })
  const messages = async () => ({ code: 0, data: { items } })
  Object.assign(transport, { client: { im: { message: { get: messages, list: messages } } } })
  return { store, transport }
}

async function read(message: ReturnType<typeof item>) {
  return readHistory(history([message]).transport)
}

async function readHistory(transport: LarkBotTransport) {
  const detail = await transport.getMessageDetail('answer', { includeRaw: true })
  const quote = await transport.getMessageDetail('answer', { forQuote: true })
  const [listed] = await transport.listMessages({ chatId: room })
  return { texts: [detail!.text, quote!.text, listed!.text], raw: detail!.rawContent! }
}

describe('bot history projects the private source before formatting', () => {
  it.each([
    [page, secret, fence], [page, secret], [fence + 'workmate-pa', 'ge', secret, fence],
    ['`', '`', '`workmate-page', secret, fence], ['~~', '~workmate-live-jsx', secret, '~~~'],
    [fence + 'workmate-live', secret, fence], [fence + 'workmate-history', secret],
  ])('cleans native card, detail, raw JSON, quote and list %#', async (...parts) => {
    const { texts, raw } = await read(item('interactive', card([prefix, ...parts])))
    expect(texts).toEqual([prefix, prefix, prefix])
    expect(JSON.parse(raw)).toMatchObject({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: prefix },
      ...parts.map(() => ({ tag: 'markdown', content: '' }))] } })
  })

  it('projects Post rows before parsing, including fragments split inside one row', async () => {
    const row = (...texts: string[]) => texts.map(text => ({ tag: 'md', text }))
    const body = JSON.stringify({ zh_cn: { content: [row(prefix), row('`', '`'), row('`workmate-pa', 'ge'), row(secret)] } })
    const { texts, raw } = await read(item('post', body, 'bot'))
    expect(texts).toEqual([prefix, prefix, prefix])
    expect(JSON.stringify(JSON.parse(raw))).not.toContain(secret)
  })

  it('keeps visible code and public suffixes while removing a private block in an encoded text body', async () => {
    const example = [prefix, '````md', page, '公开示例', fence, '````', '```ts', 'let x = 1', fence].join('\n')
    const text = [example, page, secret, fence, '补充'].join('\n')
    const { texts, raw } = await read(item('text', JSON.stringify({ text }).replaceAll('`', '\\u0060')))
    for (const safe of [...texts, JSON.parse(raw).text]) {
      expect(safe).toContain(example)
      expect(safe).toContain('补充')
      expect(safe).not.toContain(secret)
    }
  })

  it('preserves user-supplied fences and the original JSON for both user and ordinary bot code', async () => {
    for (const [sender, marker] of [['user', page], ['app', fence + 'html']] as const) {
      const input = card([prefix, marker, '<div>示例</div>', fence])
      const { texts, raw } = await read(item('interactive', input, sender))
      expect(raw).toBe(input)
      expect(texts.every(text => text.includes(marker) && text.includes('<div>示例</div>'))).toBe(true)
    }
  })

  it('projects mixed cached and native fragments together, including a source in the next field', async () => {
    for (const newline of ['\n\n', '\r\n\r\n']) {
      const split = [fence + 'workmate-pa', 'ge'].join(newline)
      for (const parts of [[prefix, split, secret, fence], [[prefix, split, secret, fence].join(newline), page, secret, fence]]) {
        const { texts, raw } = await read(item('interactive', card(parts)))
        expect(texts).toEqual([prefix, prefix, prefix])
        expect(JSON.stringify(JSON.parse(raw))).not.toContain(secret)
      }
    }
  })

  it('does not let a nested card title swallow the remaining public body', async () => {
    const payload = JSON.stringify({
      header: { title: { tag: 'plain_text', content: '摘要' } },
      body: { elements: [prefix, page, secret, fence].map(content => ({ tag: 'markdown', content })) },
    })
    const { texts, raw } = await read(item('interactive', payload))
    expect(texts.every(text => text.includes(prefix) && !text.includes(secret))).toBe(true)
    expect(JSON.stringify(JSON.parse(raw))).not.toContain(secret)
  })

  it('preserves an outer code example split across fields even when it contains an empty line', async () => {
    const payload = card([fence + '`md', 'sample\n\n' + page + '\nexample\n' + fence, fence + '`'])
    const { texts, raw } = await read(item('interactive', payload))
    expect(raw).toBe(payload)
    expect(texts.every(text => text.includes('example'))).toBe(true)
  })

  it('filters each forwarded child according to its sender and drops a quote on recall', async () => {
    const { store, transport } = history([
      item('merge_forward', '{}'), item('interactive', card([prefix, page, secret]), 'app', 'private'),
      item('text', JSON.stringify({ text: page + '\nuserExample' }), 'user', 'example'),
    ])
    const quote = await transport.getMessageDetail('answer', { forQuote: true, includeRaw: true })
    expect(quote?.text).toContain(prefix)
    expect(quote?.text).toContain('userExample')
    expect(JSON.stringify(quote)).not.toContain(secret)
    store.recall('private', bot.id, room)
    expect(await transport.getMessageDetail('answer', { forQuote: true })).toBeUndefined()
  })
})

describe('a split private fence immediately after a public code block', () => {
  const example = [prefix, '```js', 'const n=1', fence].join('\n')
  const outer = [prefix, '````md', page, '公开示例', fence, '````'].join('\n')
  const cases = [
    [example, '``', '`workmate-page'],
    [outer, '`', '``workmate-page'],
    [example, '`', '`', '`workmate-page'],
    [outer, '`', '`', '`', 'workmate-page'],
    [example, '```workmate-pa', 'ge'],
  ].map(head => [...head, secret, fence, '公开补充'])

  function expectPublic(texts: string[], code: string) {
    for (const text of texts) {
      expect(text).toContain(code)
      expect(text).toContain('公开补充')
      expect(text).not.toContain(secret)
    }
  }

  it.each(cases)('keeps only public prose and examples in both Card and Post payloads %#', (...blocks) => {
    const projected = projectReplyBlocks(blocks)
    const text = appsReplyText(projected.texts.join('\n'))
    for (const useCard of [true, false]) {
      const parts = appsReplyParts(text, { bot }, useCard)
      const wire = JSON.stringify(parts.map(part => useCard ? part.card : part.post))
      expectPublic([wire], blocks[0] === example ? 'const n=1' : '公开示例')
    }
  })

  it.each(cases)('protects native history fields without modifying the same user content %#', async (...blocks) => {
    const post = JSON.stringify({ zh_cn: { content: blocks.map(text => [{ tag: 'md', text }]) } })
    for (const [kind, input] of [['interactive', card(blocks)], ['post', post]] as const) {
      const { texts, raw } = await read(item(kind, input))
      expectPublic(texts, blocks[0]!)
      expectPublic([JSON.stringify(JSON.parse(raw))], blocks[0] === example ? 'const n=1' : '公开示例')
      const user = await read(item(kind, input, 'user'))
      expect(user.raw).toBe(input)
      expect(user.texts.every(text => text.includes(secret))).toBe(true)
    }
  })

  it('recognizes a deduplicated pair of standalone closing and opening fields only in cached text', async () => {
    const { store, transport } = history([item('interactive', '{}')])
    for (const marker of [fence, '~~~']) {
      const code = [prefix, marker + 'js', 'const n=1', marker]
      const cached = [...code, 'workmate-pa', 'ge', secret, marker, '公开补充']
      store.record({ messageId: 'answer', chatId: room, botId: bot.id, text: cached.join('\n\n'), updatedAtMs: 1 })
      for (const visible of (await readHistory(transport)).texts) {
        expect(visible.replace(/\n+/g, '\n')).toBe([...code, '公开补充'].join('\n'))
      }
      expect(projectReplyBlocks(cached).texts).toEqual(cached)
      const literal = [...code, 'workmate-page-example', '公开补充'].join('\n\n')
      store.record({ messageId: 'answer', chatId: room, botId: bot.id, text: literal, updatedAtMs: 2 })
      expect((await transport.getMessageDetail('answer'))?.text).toBe(literal)
    }
  })

  it('keeps literal fragments inside a longer example and repairs only the following old cache marker', async () => {
    const { store, transport } = history([item('interactive', '{}')])
    const literal = ['````md', fence, '`', '`workmate-page', '公开示例', fence, '````']
    const text = [...literal, '`', '`workmate-page', secret, fence, '公开补充'].join('\n\n')
    store.record({ messageId: 'answer', chatId: room, botId: bot.id, text, updatedAtMs: 1 })
    for (const visible of (await readHistory(transport)).texts) {
      expect(visible.replace(/\n+/g, '\n')).toBe([...literal, '公开补充'].join('\n'))
    }
  })

  it.each(['`', '~', '``', '~~'])('hides an ambiguous suffix only for unversioned cache hits (%s)', async mark => {
    const marker = mark[0]!.repeat(3)
    const code = [prefix + '\n\n正文', marker + 'js', 'const n=1', marker]
    const blocks = [...code, ...(mark.length === 2 ? [mark] : []), 'workmate-page 是本文介绍的标记。', '公开补充']
    const input = card(blocks)
    const native = await read(item('interactive', input))
    expect(native.raw).toBe(input)
    expect(native.texts).toEqual(Array(3).fill(blocks.join('\n')))

    const { store, transport } = history([item('interactive', '{}')])
    const ids = { messageId: 'answer', chatId: room, botId: bot.id }
    recordOutboundCardMessage(store, { ...ids, rawCardContent: input })
    const text = blocks.join('\n\n')
    expect(store.getMany(['answer'], room).get('answer')).toBe(text)
    expect((await readHistory(transport)).texts).toEqual(Array(3).fill(text))

    store.record({ ...ids, text: [text, page, secret, fence].join('\n'), sanitizedV: 2, updatedAtMs: 1 })
    expectPublic((await readHistory(transport)).texts, 'const n=1')

    // The old extractor collapsed adjacent identical marker fields.
    store.record({ ...ids, text, updatedAtMs: 2 })
    for (const visible of (await readHistory(transport)).texts) {
      expect(visible.replace(/\n+/g, '\n')).toBe(code.join('\n').replace(/\n+/g, '\n'))
    }
  })

  it('never infers a missing marker or language across native fields', async () => {
    const summary = prefix + '\n\n正文'
    const label = 'workmate-page 是本文介绍的标记。'
    for (const parts of [
      ['`', label], ['~', '~', label], ['``', label], ['`\n\nworkmate-pa', 'ge 是本文介绍的标记。'],
      ['~~~js', '~~', '~~', label], ['`````md', '``', '``', label, '`````'],
    ]) {
      const blocks = [summary, ...parts, '公开补充']
      const input = card(blocks)
      const { texts, raw } = await read(item('interactive', input))
      expect(raw).toBe(input)
      expect(texts).toEqual(Array(3).fill(blocks.join('\n')))
    }
  })

  it('limits an ambiguous embedded suffix to its field even without a closing marker', async () => {
    const code = [prefix, fence + 'js', 'const n=1', fence]
    for (const parts of [[...code, 'workmate-page', secret], [...code, '`', 'workmate-page', secret]]) {
      const { texts, raw } = await read(item('interactive', card([parts.join('\n\n'), '    后记', '公开补充'])))
      expectPublic([...texts, JSON.stringify(JSON.parse(raw))], 'const n=1')
      expect(texts.every(text => text.includes('后记'))).toBe(true)
    }
  })

  it('rechecks an embedded cache that starts with the same marker as the preceding native field', async () => {
    const cached = ['`', 'workmate-page', secret, fence, '公开补充'].join('\n\n')
    const { texts, raw } = await read(item('interactive', card([prefix, '`', cached, '后记'])))
    expectPublic([...texts, JSON.stringify(JSON.parse(raw))], prefix)
    expect(texts.every(body => body.includes('后记'))).toBe(true)
  })

  it.each(['`', '~', '``', '~~'])('redacts deduplicated %s in old and embedded cache text', async mark => {
    const outer = mark[0]!.repeat(4)
    const code = [prefix, outer + 'md', page, '公开示例', fence, outer].join('\n')
    const head = mark.length === 1 ? [code + '\n' + mark, mark] : [code, mark]
    const closing = mark.length === 1 ? mark.repeat(3) : mark.repeat(2)
    const text = [...head, 'workmate-pa', 'ge', secret, closing, '公开补充'].join('\n\n')
    for (const fields of [[text], ['摘要', text, '后记']]) {
      const input = card(fields)
      const { texts, raw } = await read(item('interactive', input))
      expectPublic(texts, code)
      expectPublic([JSON.stringify(JSON.parse(raw))], '公开示例')
      if (fields.length > 1) expect(texts.every(body => body.includes('摘要') && body.includes('后记'))).toBe(true)
      const user = await read(item('interactive', input, 'user'))
      expect(user.raw).toBe(input)
      expect(user.texts.every(body => body.includes(secret))).toBe(true)
    }

    const { store, transport } = history([item('interactive', '{}')])
    store.record({ messageId: 'answer', chatId: room, botId: bot.id, text, updatedAtMs: 1 })
    expectPublic((await readHistory(transport)).texts, code)
    store.recall('answer', bot.id, room)
    expect(await transport.getMessageDetail('answer', { forQuote: true })).toBeUndefined()
    expect(await transport.listMessages({ chatId: room })).toEqual([])
  })

  it.each(cases)('projects current and deduplicated legacy card caches before backfill %#', async (...blocks) => {
    for (const legacy of [true, false]) {
      const { store, transport } = history([item('interactive', '{}')])
      const ids = { messageId: 'answer', chatId: room, botId: bot.id }
      if (legacy) {
        const text = blocks.filter((part, i) => part !== blocks[i - 1]).join('\n\n')
        store.record({ ...ids, text, updatedAtMs: 1 })
      } else {
        recordOutboundCardMessage(store, { ...ids, rawCardContent: card(blocks) })
        expect(store.getMany(['answer'], room).get('answer')).not.toContain(secret)
      }
      const { texts } = await readHistory(transport)
      expectPublic(texts, blocks[0]!)
      store.recall('answer', bot.id, room)
      expect(await transport.getMessageDetail('answer', { includeRaw: true })).toBeUndefined()
      expect(await transport.listMessages({ chatId: room })).toEqual([])
    }
  })
})
