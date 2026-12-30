import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { InboundLarkMessage, LarkBotTransport, AppsCardCheck } from '@workmate/channel-lark'
import { expect, onTestFinished, vi } from 'vitest'
import { TurnRecoveryCoordinator } from '../src/inbound/recovery-coordinator.js'
import { TurnStateRegistry, type InboundPipelineHost } from '../src/inbound/turn-state-registry.js'
import { AppsService } from '../src/apps/service.js'
import { LarkBridgeStore } from '../src/store.js'

const receipt = { messageId: 'early', chatId: 'room', larkAppId: 'app', parentId: 'target', previewHash: 'fixture' }

export function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

export function pendingAppsFixture(kind: 'group' | 'p2p' | 'ordinary' | 'chat' = 'group') {
  const dir = mkdtempSync(join(tmpdir(), 'pending-apps-'))
  const store = new LarkBridgeStore(dir)
  const shutdown = new AbortController()
  onTestFinished(() => {
    shutdown.abort()
    if (store.isOpen) store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const bot = store.upsertBot({ id: 'owner', name: 'Alpha', larkAppId: 'app', larkAppSecret: 'sec_test',
    defaultWorkingDir: dir, useInteractiveCard: true, p2pEnabled: true, replyFooterEnabled: false,
    experimental: { apps: true, appsPreview: true } })
  const chatType = kind === 'p2p' ? 'p2p' : 'group'
  const trigger = chatType === 'p2p' ? 'p2p' : 'mention'
  const scope = { botId: bot.id, chatId: 'room', messageId: 'question' }
  const msg: InboundLarkMessage = { ...scope, chatType, larkAppId: bot.larkAppId, replyAnchorMessageId: 'target',
    senderOpenId: 'author', senderType: 'user', text: kind === 'ordinary' ? '演示拖动滑块时数值如何变化' : '/apps 数量',
    msgType: 'text', mentions: [], imageKeys: [], rawContent: '{}', createTimeMs: Date.now() }
  if (chatType === 'group') store.upsertGroup({ botId: bot.id, chatId: msg.chatId, enabled: true })
  store.upsertBinding({ botId: bot.id, chatId: msg.chatId, chatType, larkAppId: bot.larkAppId,
    sessionId: 'session', trigger, routeKey: 'route', workspaceName: 'demo', agentPreset: bot.agentPreset,
    userOpenId: chatType === 'p2p' ? msg.senderOpenId : undefined, workingDir: dir,
    createdAtMs: Date.now(), lastActivityMs: Date.now() })
  const early = kind === 'chat' ? { ...receipt, parentId: undefined } : receipt
  const transport = { sendReply: vi.fn(async () => ({ messageId: 'fallback' })),
    patchMessageCard: vi.fn(async () => {}), appsCardReceipt: vi.fn(async (_input: AppsCardCheck) => early),
    completeCotMessage: vi.fn(), appendCotEvents: vi.fn(async () => ({})) }
  const wrongPartner = vi.fn()
  const peer = { patchMessageCard: wrongPartner, appsCardReceipt: wrongPartner, sendReply: wrongPartner,
    completeCotMessage: wrongPartner, appendCotEvents: wrongPartner }
  onTestFinished(() => { expect(wrongPartner).not.toHaveBeenCalled() })
  const pause = vi.fn(async () => {})
  const answer = { type: 'text', text: '已完成正文' }
  const events = [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', data: { turn: 1, id: 'user', content: [{ type: 'text', text: msg.text }] } },
    { seq: 3, type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [answer] } } },
    { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  function runtime(storage: LarkBridgeStore, signal: AbortSignal) {
    const appsAnswers = new AppsService({ store: storage, origin: () => 'https://example.org', signal })
    const host = {
      store: storage, appsAnswers, shutdownSignal: signal, isDisposed: () => false, sessionWebUrl: () => undefined,
      ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, sessions: { get: () => ({ snapshotEvents: () => events }) } },
      sessions: { reclaimLiveAgent: () => undefined },
      connections: { isActiveTransport: () => true, getTransport: (id: string) => id === bot.id ? transport : peer },
    } as unknown as InboundPipelineHost
    const registry = new TurnStateRegistry(host)
    const replay = vi.fn()
    const recovery = new TurnRecoveryCoordinator(host, registry,
      { resolveTelemetrySender: () => ({}), recordSentLarkMessage: vi.fn() } as never,
      { pauseTurnCotForHandoff: pause } as never, {} as never, replay)
    return { host, registry, recovery, replay }
  }
  const { host, registry, recovery } = runtime(store, shutdown.signal)
  const turn = registry.registerActiveTurn({
    ...scope, traceId: 'trace', sessionId: 'session', routeKey: 'route', trigger, targetTurn: 1, userMessageId: 'user',
    replyMode: kind === 'chat' ? 'chat' : 'reply', allowSilentEmptyReply: false, startedAtMs: Date.now(),
    transport: transport as unknown as LarkBotTransport, cancelController: new AbortController(), inboundMsg: msg,
    appsDelivery: kind === 'ordinary' ? undefined : { mode: 'explicit', agentPreset: bot.agentPreset, early },
    intermediateSentCount: 0, recoveryAttempts: 0, gracefulRecoveryAttempts: 0,
  })
  const suspend = () => recovery.suspendActiveTurnsForShutdown({ preserveLiveAgents: true })
  function recall(messageId: string, chatId = 'room', recallType?: string) {
    registry.handleMessageRecalled('peer', peer as unknown as LarkBotTransport,
      { botId: 'peer', larkAppId: 'peer-app', messageId, chatId, recallType }, { cancelMessage: () => false } as never)
  }
  async function reopen(expected: 'nothing' | 'patch' | 'ordinary' = 'nothing',
    verify?: (storage: LarkBridgeStore) => void) {
    shutdown.abort()
    store.close()
    const next = new LarkBridgeStore(dir)
    const stop = new AbortController()
    try {
      const { recovery, replay } = runtime(next, stop.signal)
      await recovery.recoverStalePendingTurns(bot.id)
      await recovery.waitForRecoveries()
      expect(replay).not.toHaveBeenCalled()
      expect(transport.patchMessageCard).toHaveBeenCalledTimes(expected === 'patch' ? 1 : 0)
      expect(transport.sendReply).toHaveBeenCalledTimes(expected === 'ordinary' ? 1 : 0)
      if (expected !== 'nothing') {
        expect(JSON.stringify([transport.patchMessageCard.mock.calls, transport.sendReply.mock.calls])).toContain('已完成正文')
      }
      expect(next.listPendingTurns()).toHaveLength(0)
      verify?.(next)
    } finally {
      stop.abort()
      next.close()
    }
  }
  return { shutdown, store, registry, turn, suspend, pause, recall, reopen, host, recovery, transport, bot, events, early, answer }
}
