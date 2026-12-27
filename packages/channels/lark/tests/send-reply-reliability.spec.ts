import { once } from 'node:events'
import { createServer } from 'node:http'
import type { Client } from '@larksuiteoapi/node-sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  LarkBotConfigSchema,
  LarkBotTransport,
  isLarkCardFallbackError,
  isLarkRateLimitError,
  splitLarkPostMarkdownChunks,
} from '../src/index.js'

function createTransport() {
  const logs: Array<{ level: string; message: string }> = []
  const transport = new LarkBotTransport(
    LarkBotConfigSchema.parse({
      id: 'bot-alpha',
      name: 'AlphaBot',
      larkAppId: 'cli_alpha_001',
      larkAppSecret: 'sec_alpha_001',
      defaultWorkingDir: '~',
    }),
    {
      onMessage: () => {},
      logger: (level, message) => logs.push({ level, message }),
    },
  )
  const internals = transport as unknown as {
    client: {
      im: {
        message: {
          reply: ReturnType<typeof vi.fn>
          create: ReturnType<typeof vi.fn>
        }
      }
    }
  }
  return { transport, internals, logs }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('Lark error classification & post chunking helpers', () => {
  it('detects only confirmed HTTP 429 and Feishu rate-limit codes in isLarkRateLimitError', () => {
    expect(isLarkRateLimitError({ response: { status: 429 } })).toBe(true)
    expect(isLarkRateLimitError({ status: 429 })).toBe(true)
    expect(isLarkRateLimitError(Object.assign(new Error('rate limited'), { code: 99991400 }))).toBe(true)
    expect(isLarkRateLimitError(Object.assign(new Error('throttled'), { code: 99991403 }))).toBe(true)
    expect(isLarkRateLimitError([{ response: { status: 400, data: { code: 11232, msg: 'limit' } } }])).toBe(true)

    // Must never retry ambiguous timeouts, 5xx, recalled messages, or generic errors.
    expect(isLarkRateLimitError(new Error('ETIMEDOUT socket hang up'))).toBe(false)
    expect(isLarkRateLimitError({ response: { status: 502 } })).toBe(false)
    expect(isLarkRateLimitError(Object.assign(new Error('recalled'), { code: 230006 }))).toBe(false)
    expect(isLarkRateLimitError(undefined)).toBe(false)
  })

  it('detects card size/schema errors while excluding recalled, auth, and rate-limit errors', () => {
    expect(isLarkCardFallbackError(Object.assign(new Error('content length exceeds limit'), { code: 230025 }))).toBe(true)
    expect(isLarkCardFallbackError(Object.assign(new Error('Failed to create card content'), { code: 230099 }))).toBe(true)
    expect(isLarkCardFallbackError(Object.assign(new Error('card schema invalid'), { code: 200621 }))).toBe(true)
    expect(isLarkCardFallbackError(new Error('card size exceeds 30KB limit'))).toBe(true)
    expect(isLarkCardFallbackError(new Error('interactive card schema 2.0 validation failed'))).toBe(true)

    expect(isLarkCardFallbackError(Object.assign(new Error('recalled'), { code: 230006 }))).toBe(false)
    expect(isLarkCardFallbackError(Object.assign(new Error('bot not in chat'), { code: 230002 }))).toBe(false)
    expect(isLarkCardFallbackError(Object.assign(new Error('rate limited'), { code: 99991400 }))).toBe(false)
    expect(isLarkCardFallbackError(Object.assign(new Error('token invalid'), { code: 99991663 }))).toBe(false)
    expect(isLarkCardFallbackError(new Error('ECONNRESET'))).toBe(false)
  })

  it('splits oversized markdown into UTF-8 byte-bounded chunks preserving surrogate pairs', () => {
    const short = '简短回复内容'
    expect(splitLarkPostMarkdownChunks(short, 1024)).toEqual([short])

    const para1 = '第一段中文内容。'.repeat(30)
    const para2 = '第二段中文内容🚀。'.repeat(30)
    const para3 = '第三段中文内容。'.repeat(30)
    const chunks = splitLarkPostMarkdownChunks(`${para1}\n\n${para2}\n\n${para3}`, 600)
    expect(chunks.length).toBeGreaterThanOrEqual(3)
    for (const chunk of chunks) {
      expect(Buffer.byteLength(chunk, 'utf8')).toBeLessThanOrEqual(600)
      // Ensure no broken surrogate pairs after splitting
      expect(chunk.includes('\uFFFD')).toBe(false)
    }
    expect(chunks.join('\n\n')).toContain('第一段中文内容')
    expect(chunks.join('\n\n')).toContain('第二段中文内容🚀')
    expect(chunks.join('\n\n')).toContain('第三段中文内容')
  })
})

describe('LarkBotTransport.sendReply response checking & rate-limit retry', () => {
  it.each(['reply', 'credential', 'deadline'])('closes a stalled SDK %s socket only for the bounded send', async phase => {
    const { transport } = createTransport()
    const client = (transport as unknown as { client: Client }).client
    const entered = Promise.withResolvers<string>()
    const closed = Promise.withResolvers<void>()
    let requests = 0
    const server = createServer((req, res) => {
      req.resume()
      if (++requests === 1) {
        res.once('close', () => closed.resolve())
        entered.resolve(req.url!)
        return
      }
      res.setHeader('Content-Type', 'application/json')
      if (req.url?.includes('/contact/')) {
        res.end(JSON.stringify({ code: 0, data: { user: { open_id: 'peer' } } }))
      } else {
        res.end(JSON.stringify({ code: 0, data: { message_id: 'sent' } }))
      }
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('Missing test listener')
    const base = 'http://127.0.0.1:' + address.port
    // The SDK's path template expansion treats a port as a parameter.
    client.domain = 'http://127.0.0.1'
    client.tokenManager.domain = base
    const request = client.httpInstance.request
    client.httpInstance.request = options =>
      request({ ...options, url: base + new URL(options.url!).pathname })
    client.disableTokenCache = phase !== 'credential'
    const input = { chatId: 'room', replyMode: 'reply' as const, text: 'public', replyToMessageId: 'card' }
    const stop = new AbortController()
    try {
      const pending = transport.sendReply({ ...input, signal: stop.signal,
        httpDeadlineMs: Date.now() + (phase === 'deadline' ? 500 : 5000) })
      const failed = expect(pending).rejects.toThrow()
      expect(await entered.promise).toContain(phase === 'credential' ? '/tenant_access_token/' : '/reply')
      client.disableTokenCache = true
      const regular = transport.sendReply(input)
      const lookup = transport.verifyUserIdentity('peer', 'cli_alpha_001', {
        signal: new AbortController().signal, deadlineMs: Date.now() + 5000,
      })
      if (phase !== 'deadline') stop.abort()
      await Promise.all([failed, closed.promise,
        expect(regular).resolves.toMatchObject({ messageId: 'sent' }),
        expect(lookup).resolves.toEqual({ openId: 'peer' })])
      expect(requests).toBe(3)
    } finally {
      stop.abort()
      server.closeAllConnections()
      server.close()
    }
  })

  it('throws on non-zero Feishu business code for both im.message.reply and im.message.create', async () => {
    const { transport, internals } = createTransport()

    internals.client.im.message.reply = vi.fn(async () => ({
      code: 230025,
      msg: 'The length of the message content exceeds the limit',
    }))
    await expect(
      transport.sendReply({
        chatId: 'oc_team',
        replyToMessageId: 'om_msg_1',
        replyMode: 'reply',
        text: 'hello',
      }),
    ).rejects.toMatchObject({
      code: 230025,
      message: 'The length of the message content exceeds the limit',
    })

    internals.client.im.message.create = vi.fn(async () => ({
      code: 230099,
      msg: 'Failed to create card content',
    }))
    await expect(
      transport.sendReply({
        chatId: 'oc_team',
        replyMode: 'chat',
        card: { schema: '2.0', body: { elements: [] } },
      }),
    ).rejects.toMatchObject({
      code: 230099,
      message: 'Failed to create card content',
    })
  })

  it.each([
    [new Error('card request failed, code: 230099'), false],
    [Object.assign(new Error('refused'), { response: { status: 502 } }), false],
    [Object.assign(new Error('invalid'), { response: { data: { code: 230001 } } }), true],
    [Object.assign(new Error('invalid'), { code: 230001 }), true],
  ] as const)('preserves the SDK error %s and reports only confirmed rejections (%s)', async (error, rejected) => {
    const { transport, internals } = createTransport()
    const onAttemptState = vi.fn()
    internals.client.im.message.create = vi.fn().mockRejectedValue(error)
    await expect(transport.sendReply({
      chatId: 'oc_team', replyMode: 'chat', text: 'test', onAttemptState,
    })).rejects.toBe(error)
    expect(onAttemptState.mock.calls.flat()).toEqual(rejected ? ['attempted', 'rejected'] : ['attempted'])
  })

  it('does not count rendering failures as SDK attempts, including on retry', async () => {
    vi.useFakeTimers()
    const { transport, internals } = createTransport()
    const onAttemptState = vi.fn()
    const reply = vi.fn().mockResolvedValue({ code: 99991400 })
    internals.client.im.message.reply = reply
    const target = { chatId: 'oc_team', replyToMessageId: 'om_input', replyMode: 'reply', onAttemptState } as const
    const error = new Error('offline')
    const card = { toJSON: () => { throw error } }
    await expect(transport.sendReply({ ...target, card })).rejects.toBe(error)
    expect(onAttemptState).not.toHaveBeenCalled()
    const pending = transport.sendReply({ ...target, text: 'first', resolveRetryContent: () => ({ card }) })
    const failed = expect(pending).rejects.toBe(error)
    await vi.advanceTimersByTimeAsync(900)
    await failed
    expect(reply).toHaveBeenCalledOnce()
    expect(onAttemptState.mock.calls.flat()).toEqual(['attempted', 'rejected'])
  })

  it('retries up to 2 times with exponential backoff on HTTP 429 / 99991400 / 99991403 and succeeds on 3rd try', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0.2)
    const { transport, internals, logs } = createTransport()

    let attempt = 0
    internals.client.im.message.reply = vi.fn(async () => {
      attempt += 1
      if (attempt === 1) {
        return { code: 99991400, msg: 'frequency limit exceeded' }
      }
      if (attempt === 2) {
        const err = Object.assign(new Error('Request failed with status code 429'), {
          response: { status: 429 },
        })
        throw err
      }
      return {
        code: 0,
        data: { message_id: 'om_sent_ok', root_id: 'om_root_1', thread_id: 'omt_1' },
      }
    })

    const promise = transport.sendReply({
      chatId: 'oc_team',
      replyToMessageId: 'om_msg_1',
      replyMode: 'new-topic',
      text: 'retry me',
    })

    await vi.advanceTimersByTimeAsync(500 + 50)
    expect(attempt).toBe(2)
    await vi.advanceTimersByTimeAsync(1500 + 50)
    const res = await promise
    expect(attempt).toBe(3)
    expect(res).toEqual({
      messageId: 'om_sent_ok',
      rootId: 'om_root_1',
      threadId: 'omt_1',
    })
    expect(logs.filter((l) => l.message.includes('rate-limited'))).toHaveLength(2)
  })

  it.each([false, true])('aborts a pending retry and refuses an already cancelled send (bounded HTTP %s)', async bounded => {
    vi.useFakeTimers()
    const { transport, internals } = createTransport()
    const controller = new AbortController()
    const reply = vi.fn(async () => ({ code: 99991400, msg: 'limited' }))
    internals.client.im.message.reply = reply
    const send = () => transport.sendReply({
      chatId: 'oc_team', replyToMessageId: 'om_msg', replyMode: 'reply',
      text: 'test', signal: controller.signal,
      ...(bounded ? { httpDeadlineMs: Date.now() + 5000 } : {}),
    })
    const pending = send()
    await vi.advanceTimersByTimeAsync(25)
    expect(reply).toHaveBeenCalledTimes(1)
    controller.abort()
    await expect(pending).rejects.toBe(controller.signal.reason)
    expect(vi.getTimerCount()).toBe(0)
    await expect(send()).rejects.toBe(controller.signal.reason)
    expect(reply).toHaveBeenCalledTimes(1)
  })

  it('never falls back to chat delivery when the retry has no live target', async () => {
    vi.useFakeTimers()
    const { transport, internals } = createTransport()
    const message = internals.client.im.message
    message.reply = vi.fn(async () => ({ code: 99991403, msg: 'limited' }))
    message.create = vi.fn()
    const pending = transport.sendReply({
      chatId: 'oc_team', replyToMessageId: 'om_msg', replyMode: 'new-topic',
      text: 'test', resolveRetryTarget: () => undefined,
    })
    const cancelled = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(800)
    await cancelled
    expect(message.reply).toHaveBeenCalledTimes(1)
    expect(message.create).not.toHaveBeenCalled()
  })

  it.each(['chat', 'reply'] as const)('rebuilds %s content before each confirmed retry', async replyMode => {
    vi.useFakeTimers()
    const { transport, internals } = createTransport()
    const request = vi.fn()
      .mockResolvedValueOnce({ code: 99991400 })
      .mockRejectedValueOnce(Object.assign(new Error('limited'), { response: { status: 429 } }))
      .mockResolvedValue({ code: 0, data: { message_id: 'om_sent' } })
    internals.client.im.message[replyMode === 'chat' ? 'create' : 'reply'] = request
    const refresh = vi.fn().mockReturnValueOnce({ text: 'second' }).mockReturnValueOnce({ text: 'third' })
    const pending = transport.sendReply({
      chatId: 'oc_team', replyMode, replyToMessageId: 'om_msg', text: 'first', resolveRetryContent: refresh,
    })
    await vi.advanceTimersByTimeAsync(3000)
    expect(await pending).toEqual({ messageId: 'om_sent' })
    expect(refresh).toHaveBeenCalledTimes(2)
    expect(request.mock.calls.map(([req]) => ['first', 'second', 'third'].find(label => req.data.content.includes(label))))
      .toEqual(['first', 'second', 'third'])
  })

  it('skips an obsolete retry without falling through to create or returning a receipt', async () => {
    vi.useFakeTimers()
    const { transport, internals } = createTransport()
    const message = internals.client.im.message
    message.reply = vi.fn().mockResolvedValueOnce({ code: 99991403 }).mockResolvedValue({ code: 0 })
    message.create = vi.fn()
    const pending = transport.sendReply({
      chatId: 'oc_team', replyMode: 'reply', replyToMessageId: 'om_msg', text: 'first',
      resolveRetryContent: () => undefined,
    })
    await vi.advanceTimersByTimeAsync(900)
    expect(await pending).toEqual({ retrySkipped: true })
    expect(message.reply).toHaveBeenCalledOnce()
    expect(message.create).not.toHaveBeenCalled()
  })

  it('gives up after 2 retries when rate-limited persistently and does NOT retry non-rate-limit errors', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const { transport, internals } = createTransport()

    internals.client.im.message.create = vi.fn(async () => ({
      code: 99991403,
      msg: 'rate limit exceeded',
    }))
    const persistentPromise = transport.sendReply({
      chatId: 'oc_team',
      replyMode: 'chat',
      text: 'always limited',
    })
    const handled = persistentPromise.catch((err) => err)
    await vi.advanceTimersByTimeAsync(2500)
    const err = await handled
    expect(err).toMatchObject({ code: 99991403 })
    expect(internals.client.im.message.create).toHaveBeenCalledTimes(3)

    // Non-rate-limit timeout error MUST fail immediately on first attempt without retrying.
    internals.client.im.message.reply = vi.fn(async () => {
      throw new Error('ETIMEDOUT')
    })
    await expect(
      transport.sendReply({
        chatId: 'oc_team',
        replyToMessageId: 'om_msg_2',
        replyMode: 'reply',
        text: 'do not duplicate',
      }),
    ).rejects.toThrow('ETIMEDOUT')
    expect(internals.client.im.message.reply).toHaveBeenCalledTimes(1)
  })
})

describe('page delivery receipts', () => {
  const target = { pageAppId: 'cli_alpha_001', chatId: 'oc_team', replyMode: 'reply' as const,
    replyToMessageId: 'om_source', text: '正文' }
  const data = { message_id: 'om_reply', chat_id: 'oc_team', root_id: 'om_source' }
  it('uses the bound application and platform chat, and refuses a different sending client before dispatch', async () => {
    const { transport, internals } = createTransport()
    const send = internals.client.im.message.reply = vi.fn().mockResolvedValue({ code: 0, data })
    await expect(transport.sendReply({ ...target, pageAppId: 'other' })).rejects.toThrow()
    expect(send).not.toHaveBeenCalled()
    await expect(transport.sendReply(target)).resolves.toMatchObject({
      messageId: 'om_reply', rootId: 'om_source', larkAppId: target.pageAppId, chatId: target.chatId,
    })
  })

  it.each([undefined, { data }, { code: '0', data }, { code: 0, data: { ...data, deleted: true } },
    { code: 0, data: { ...data, chat_id: undefined } }, { code: 0, data: { ...data, chat_id: 'other' } },
    { code: 0, data: { ...data, sender: { id_type: 'app_id', id: 'other' } } },
  ])('does not authorize fallback from a missing or conflicting receipt %#', async result => {
    const { transport, internals } = createTransport()
    internals.client.im.message.reply = vi.fn().mockResolvedValue(result)
    const state = vi.fn()
    await expect(transport.sendReply({ ...target, onAttemptState: state })).rejects.toThrow()
    expect(state.mock.calls).toEqual([['attempted']])
  })
})
