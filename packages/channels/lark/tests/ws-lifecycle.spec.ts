import * as lark from '@larksuiteoapi/node-sdk'
import { describe, expect, it, vi } from 'vitest'
import { LarkBotConfigSchema, LarkBotTransport } from '../src/index.js'
import { createGuardedLarkWsClient, forceCloseLarkWsClient } from '../src/ws-lifecycle.js'

function createBot() {
  return LarkBotConfigSchema.parse({
    id: 'bot-ws-guard',
    name: 'WsGuardBot',
    larkAppId: 'cli_demo_ws',
    larkAppSecret: 'sec_demo_guard',
    defaultWorkingDir: '~',
  })
}

describe('WSClient stale-epoch & zombie connection guard', () => {
  it('disables autoReconnect and force-closes real SDK WSClient', () => {
    const ws = new lark.WSClient({
      appId: 'cli_demo_ws',
      appSecret: 'sec_demo_guard',
      loggerLevel: lark.LoggerLevel.fatal,
    })
    const closeSpy = vi.spyOn(ws, 'close')
    const wsConfig = (
      ws as unknown as {
        wsConfig: { getWS: (key?: string) => unknown }
      }
    ).wsConfig
    expect(wsConfig.getWS('autoReconnect')).toBe(true)

    forceCloseLarkWsClient(ws)

    expect(wsConfig.getWS('autoReconnect')).toBe(false)
    expect(closeSpy).toHaveBeenCalledWith({ force: true })
  })

  it('closes late-completing handshakes and reconnect loops when epoch is already stopped', () => {
    let active = true
    const stalePhases: string[] = []
    const ws = createGuardedLarkWsClient({
      appId: 'cli_demo_ws',
      appSecret: 'sec_demo_guard',
      logger: {
        error: vi.fn(),
        warn: vi.fn(),
        info: vi.fn(),
        debug: vi.fn(),
        trace: vi.fn(),
      },
      isActive: () => active,
      onStaleClose: (phase) => stalePhases.push(phase),
    })

    const closeSpy = vi.spyOn(ws, 'close').mockImplementation(() => {})
    const hooks = ws as unknown as {
      onReady?: () => void
      onReconnecting?: () => void
      onReconnected?: () => void
    }

    // Active lifecycle transitions must NOT close the live client.
    hooks.onReady?.()
    hooks.onReconnecting?.()
    hooks.onReconnected?.()
    expect(closeSpy).not.toHaveBeenCalled()
    expect(stalePhases).toEqual([])

    // Once invalidated (e.g. stop() raced with in-flight reConnect(true)), late hooks force-close.
    active = false
    hooks.onReady?.()
    hooks.onReconnecting?.()
    hooks.onReconnected?.()
    expect(closeSpy).toHaveBeenCalledTimes(3)
    expect(stalePhases).toEqual(['onReady', 'onReconnecting', 'onReconnected'])
  })

  it('terminates zombie WSClient on late onReady or stale inbound events after stop()', async () => {
    const onMessage = vi.fn()
    const logs: string[] = []
    const transport = new LarkBotTransport(createBot(), {
      onMessage,
      logger: (level, message) => logs.push(`${level}:${message}`),
    })

    const internalClient = (
      transport as unknown as { client: { request: ReturnType<typeof vi.fn> } }
    ).client
    internalClient.request = vi.fn(async (req: { url: string }) => {
      if (req.url === '/open-apis/bot/v3/info/') {
        return { bot: { open_id: 'ou_bot_self', app_name: 'WsGuardBot' } }
      }
      return {}
    })

    let capturedWs: lark.WSClient | undefined
    let capturedDispatcher: lark.EventDispatcher | undefined
    const wsStartSpy = vi
      .spyOn(lark.WSClient.prototype, 'start')
      .mockImplementation(async function (
        this: lark.WSClient,
        params: { eventDispatcher: lark.EventDispatcher },
      ) {
        capturedWs = this
        capturedDispatcher = params.eventDispatcher
      })
    const wsCloseSpy = vi.spyOn(lark.WSClient.prototype, 'close').mockImplementation(() => {})

    try {
      await transport.start()
      expect(capturedWs).toBeDefined()
      expect(capturedDispatcher).toBeDefined()

      // Active quiet events return undefined (never serialized into SDK ACK payload).
      const activeQuietResult = await capturedDispatcher!.invoke(
        { schema: '2.0', header: { event_type: 'im.message.reaction.created_v1' }, event: {} },
        { needCheck: false },
      )
      expect(activeQuietResult).toBeUndefined()

      // Stop transport: closes once and disables autoReconnect.
      await transport.stop()
      expect(wsCloseSpy).toHaveBeenCalledTimes(1)

      // Simulate SDK `reConnect(true)` finishing late after `stop()` already ran.
      const hooks = capturedWs as unknown as { onReady?: () => void }
      hooks.onReady?.()
      expect(wsCloseSpy).toHaveBeenCalledTimes(2)
      expect(logs.some((line) => line.includes('Closed stale Lark WSClient (onReady)'))).toBe(true)

      // Simulate a stale inbound message arriving before socket teardown: must force-close and skip onMessage.
      const staleMsgResult = await capturedDispatcher!.invoke(
        {
          schema: '2.0',
          header: { event_type: 'im.message.receive_v1' },
          event: {
            sender: { sender_id: { open_id: 'ou_user_1' }, sender_type: 'user' },
            message: {
              message_id: 'om_stale_1',
              chat_id: 'oc_group_1',
              chat_type: 'group',
              message_type: 'text',
              content: '{"text":"hello"}',
            },
          },
        },
        { needCheck: false },
      )
      expect(staleMsgResult).toBeUndefined()
      expect(onMessage).not.toHaveBeenCalled()
      expect(wsCloseSpy).toHaveBeenCalledTimes(3)

      // Stale quiet event also triggers self-healing force-close and returns undefined.
      const staleQuietResult = await capturedDispatcher!.invoke(
        { schema: '2.0', header: { event_type: 'im.message.updated_v1' }, event: {} },
        { needCheck: false },
      )
      expect(staleQuietResult).toBeUndefined()
      expect(wsCloseSpy).toHaveBeenCalledTimes(4)
    } finally {
      wsStartSpy.mockRestore()
      wsCloseSpy.mockRestore()
    }
  })
})
