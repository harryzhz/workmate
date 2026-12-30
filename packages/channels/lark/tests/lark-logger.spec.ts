import { describe, expect, it, vi } from 'vitest'
import { contactRequest, replyRequest } from '../src/lark-contact-request.js'
import { createLarkSdkLogger } from '../src/lark-logger.js'
import { LarkBotTransport } from '../src/lark-transport.js'
import { LarkBotConfigSchema } from '../src/index.js'

function sdkLogger() {
  const emit = vi.fn()
  const onErrorCode = vi.fn()
  const logger = createLarkSdkLogger({ botId: 'test', botName: 'Test', emit, onErrorCode })
  return { logger, emit, onErrorCode }
}

const budget = { signal: new AbortController().signal, deadlineMs: Date.now() + 15_000 }
const sensitive = { ...budget, sensitive: true as const }
const warning = ['warn', '[sdk] 私密卡片请求异常，已隐藏详情']

describe('private card SDK logging', () => {
  it('protects SDK callbacks within both private creation and update, but not unrelated traffic', async () => {
    const { logger, emit } = sdkLogger()
    const bot = LarkBotConfigSchema.parse({
      id: 'test', name: 'Test', larkAppId: 'cli_test', larkAppSecret: 'sec_test', defaultWorkingDir: '/tmp',
    })
    const transport = new LarkBotTransport(bot, { onMessage: () => {} })
    const request = async () => {
      await Promise.resolve()
      logger.error('transport diagnostic')
      return { code: 0, data: { message_id: 'om_private' } }
    }
    Object.assign(transport, { client: { im: { message: { create: request, patch: request } } } })
    const message = {
      receiveIdType: 'open_id', receiveId: 'ou_test', msgType: 'interactive', content: '{}',
    } as const
    await transport.sendProactiveMessage({ ...message, privateCard: budget })
    await transport.patchMessageCard('om_private', {}, { privateCard: true })
    await transport.sendProactiveMessage({ ...message, msgType: 'text' })
    expect(emit.mock.calls).toEqual([warning, warning, ['error', '[sdk][bot=test] transport diagnostic']])
  })

  it('never includes nested request bodies, platform diagnostics or recipients in private warnings', async () => {
    const { logger, emit, onErrorCode } = sdkLogger()
    // The generated client formats an Axios failure into an array, then LoggerProxy wraps it again.
    const failure = [[{
      message: 'request failed',
      config: { data: JSON.stringify({ receive_id: 'ou_test', content: 'private reading' }) },
      response: { data: { code: 230013, msg: 'private response' } },
    }]]
    await replyRequest.run(sensitive, async () => {
      await Promise.resolve()
      logger.error(failure)
      logger.warn({ code: 230013, msg: 'private warning' })
      logger.info('connected with private context')
      logger.debug(failure)
      logger.trace(failure)
    })
    expect(emit.mock.calls).toEqual([warning, warning])
    expect(onErrorCode).not.toHaveBeenCalled()
  })

  it('does not inspect arguments even when a private SDK error arrives after cancellation', async () => {
    const { logger, emit } = sdkLogger()
    const controller = new AbortController()
    const read = vi.fn(() => 'private')
    const error = Object.defineProperty({}, 'message', { get: read })
    const late = replyRequest.run({ ...sensitive, signal: controller.signal }, async () => {
      await Promise.resolve()
      logger.error(error)
    })
    controller.abort()
    await late
    expect(read).not.toHaveBeenCalled()
    expect(emit.mock.calls).toEqual([warning])
  })

  it('keeps ordinary replies, address book calls and connection diagnostics independent', async () => {
    const { logger, emit, onErrorCode } = sdkLogger()
    const pending = Promise.withResolvers<void>()
    const privateRequest = replyRequest.run(sensitive, async () => {
      await pending.promise
      logger.error('private failure')
    })
    await replyRequest.run(budget, async () => {
      await Promise.resolve()
      logger.error({ code: 230006, msg: 'ordinary rejection' })
    })
    contactRequest.run(budget, () => logger.warn('ordinary lookup'))
    pending.resolve()
    await privateRequest
    logger.info('connected')
    logger.info('ignored noise')
    expect(emit.mock.calls).toEqual([
      ['error', expect.stringContaining('ordinary rejection')],
      ['warn', '[sdk][bot=test] ordinary lookup'],
      warning,
      ['info', '[sdk][bot=test] connected'],
    ])
    expect(onErrorCode).toHaveBeenCalledExactlyOnceWith('230006', expect.any(String))
  })
})
