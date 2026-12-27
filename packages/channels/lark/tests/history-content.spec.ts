import { describe, expect, it } from 'vitest'
import {
  InMemoryOutboundMessageContentStore, LarkBotConfigSchema, LarkBotTransport,
} from '../src/index.js'

const bot = LarkBotConfigSchema.parse({
  id: 'history', name: 'History', larkAppId: 'test-app', larkAppSecret: 'unit-test', defaultWorkingDir: '/example',
})
const room = 'test-room'
const prefix = '公开结论'
const secret = 'privatePageSource'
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
  const { transport } = history([message])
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
