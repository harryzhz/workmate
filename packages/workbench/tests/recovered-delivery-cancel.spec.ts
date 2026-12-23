import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  LarkBotConfigSchema, LarkGroupConfigSchema,
  type InboundLarkMessage, type LarkBotTransport,
} from '@workmate/channel-lark'
import { describe, expect, it, vi } from 'vitest'
import { InboundPipeline, type InboundPipelineHost } from '../src/inbound-pipeline.js'
import { LarkBridgeStore } from '../src/store.js'
import { TopicService } from '../src/topics/topic-service.js'

const bot = LarkBotConfigSchema.parse({
  id: 'alpha', name: 'Alpha', larkAppId: 'cli_alpha', larkAppSecret: 'sec_alpha',
  defaultWorkingDir: '~', topicStatusReaction: true, sendIntermediateMessages: true,
})
const scope = { chatId: 'oc_team', rootId: 'om_root', threadId: 'omt_thread' }
const sessionId = 'session-test'
const msg = (messageId: string) => ({
  ...scope, botId: bot.id, messageId, chatType: 'group', senderOpenId: 'ou_user',
  senderType: 'user', text: '继续', imageKeys: [],
}) as InboundLarkMessage

async function fixture(phase: 'read' | 'send' | 'intermediate', staged: boolean, batch = false) {
  const dir = mkdtempSync(join(tmpdir(), 'workmate-recovery-'))
  const store = new LarkBridgeStore(dir)
  store.upsertBot(bot)
  store.upsertGroup(LarkGroupConfigSchema.parse({
    key: bot.id + ':' + scope.chatId, botId: bot.id, chatId: scope.chatId, enabled: true,
  }))
  const blocked = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const pause = () => { blocked.resolve(); return resume.promise }
  const sendReply = vi.fn(async (_input: { replyToMessageId: string }) => {
    if (phase !== 'read') await pause()
    return { messageId: 'om_receipt', ...scope }
  })
  const addReaction = vi.fn(async (_root: string, emoji: string) => 'rx_' + emoji)
  const transport = { sendReply, addReaction, removeReaction: vi.fn(async () => {}) } as unknown as LarkBotTransport
  const dispatchStagedHandoff = vi.fn()
  const read = async () => {
    if (phase === 'read') await pause()
    const messages = phase === 'intermediate' ? ['进度一', '进度二', '最终答复'] : ['最终答复']
    return { events: [
      { type: 'turn/start', data: { turn: 1 } },
      ...messages.map(text => ({ type: 'assistant/message', data: {
        turn: 1, message: { role: 'assistant', content: [{ type: 'text', text }] },
      } })),
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ] }
  }
  const ctx = {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    agents: { get: () => undefined }, sessions: { get: () => undefined },
    get: (key: string) => key === 'sessionPersistence'
      ? { open: async () => ({ read, close: async () => {} }) } : undefined,
  } as unknown as InboundPipelineHost['ctx']
  const topics = new TopicService({ ctx, store, getTransport: () => transport })
  const host = {
    ctx, store, topics, isDisposed: () => false, sessionWebUrl: () => undefined,
    connections: { getTransport: () => transport, isActiveTransport: () => true },
    sessions: { reclaimLiveAgent: () => undefined, getActor: () => undefined },
    peerCollab: { dispatchStagedHandoff },
  } as unknown as InboundPipelineHost
  await topics.recordReplyDelivery({
    bot, msg: msg(scope.rootId), sessionId, sessionMode: 'thread',
    sent: { messageId: 'om_prior', ...scope },
  })
  const topic = () => store.topicRepo.getTopic(scope.chatId, scope.rootId)!
  expect(topic().statusReactionEmoji).toBe('DONE')
  addReaction.mockClear()
  const ids = batch ? ['om_first', 'om_next'] : ['om_next']
  ids.forEach((messageId, i) => store.upsertPendingTurn({
    id: 'pending-' + messageId, botId: bot.id, chatId: scope.chatId, messageId,
    routeKey: [bot.larkAppId, scope.chatId, scope.rootId].join(':'),
    trigger: 'mention', replyMode: 'new-topic', allowSilentEmptyReply: false,
    sessionId, startedAtMs: Date.now() - 5000 + i, status: 'interrupted',
    inboundMsg: msg(messageId), targetTurn: 1,
    ...(staged && messageId === 'om_next' ? { pendingHandoff: {
      targetOpenId: 'ou_peer', targetName: 'Peer', mode: 'local' as const,
      targetLocalBotId: 'beta', summary: '继续处理',
    } } : {}),
  }))
  const pipeline = new InboundPipeline(host)
  const recovery = pipeline.recoverStalePendingTurns(bot.id)
  await Promise.race([blocked.promise, recovery.then(() => { throw Error('recovery missed barrier') })])
  return {
    store, topics, topic, sendReply, addReaction, dispatchStagedHandoff,
    recall: (messageId = 'om_next') => pipeline.handleMessageRecalled(bot.id, transport, { chatId: scope.chatId, messageId }),
    stop: () => pipeline.cancelThreadForBot({ botId: bot.id, ...scope }),
    finish: async () => {
      resume.resolve()
      await recovery
      expect(pipeline.getActiveCount()).toBe(0)
      expect(store.listPendingTurns()).toEqual([])
      expect(await new InboundPipeline(host).recoverStalePendingTurns(bot.id)).toBe(0)
    },
    close: () => { topics.dispose(); store.close(); rmSync(dir, { recursive: true, force: true }) },
  }
}

describe.each([false, true])('completed recovery with staged handoff = %s', staged => {
  it.each([
    ['read', 'stop'], ['read', 'recall'], ['send', 'stop'], ['send', 'recall'],
    ['intermediate', 'stop'], ['intermediate', 'recall'],
  ] as const)('during %s honours %s', async (phase, action) => {
    const f = await fixture(phase, staged)
    try {
      const matched = action === 'stop' ? await f.stop() : f.recall()
      await f.finish()
      if (action === 'stop') expect(matched).toBe(1)
      expect(f.sendReply).toHaveBeenCalledTimes(phase === 'read' ? 0 : 1)
      expect(f.dispatchStagedHandoff).not.toHaveBeenCalled()
      expect(f.store.listEvents(10).filter(e => e.kind === 'reply')).toEqual([])
      expect(f.store.telemetryRepo.listBotMetricsMap().get(bot.id)?.repliedTotal ?? 0).toBe(0)
      expect(f.topic().turnCount).toBe(1)
      expect(f.addReaction.mock.calls.map(([, emoji]) => emoji)).not.toContain('DONE')
      expect(f.topic().statusReactionEmoji).toBe(phase === 'read' ? 'DONE' : undefined)
      expect(await f.stop()).toBe(0)
    } finally { f.close() }
  })

  it('settles exactly once without cancellation', async () => {
    const f = await fixture('send', staged)
    try {
      await f.finish()
      expect(f.sendReply).toHaveBeenCalledTimes(1)
      expect(f.store.telemetryRepo.listBotMetricsMap().get(bot.id)?.repliedTotal).toBe(1)
      expect(f.dispatchStagedHandoff).toHaveBeenCalledTimes(staged ? 1 : 0)
      expect(f.store.listEvents(10).filter(e => e.kind === 'reply')).toHaveLength(1)
      expect(f.topic()).toMatchObject({ turnCount: 2, status: 'active', statusReactionEmoji: staged ? 'OnIt' : 'DONE' })
    } finally { f.close() }
  })
})

it.each(['om_next', 'om_first'])('keeps the other batch member after recalling %s during inspection', async recalled => {
  const f = await fixture('read', true, true)
  try {
    f.recall(recalled)
    await f.finish()
    expect(f.sendReply).toHaveBeenCalledTimes(1)
    expect(f.sendReply.mock.calls[0]?.[0].replyToMessageId).toBe(recalled === 'om_next' ? 'om_first' : 'om_next')
    expect(f.dispatchStagedHandoff).toHaveBeenCalledTimes(recalled === 'om_next' ? 0 : 1)
    expect(f.topic().turnCount).toBe(2)
  } finally { f.close() }
})

it.each(['om_next', 'om_first'])('keeps only the surviving handoff after recalling %s during delivery', async recalled => {
  const f = await fixture('send', true, true)
  try {
    f.recall(recalled)
    await f.finish()
    expect(f.sendReply).toHaveBeenCalledTimes(1)
    expect(f.dispatchStagedHandoff).toHaveBeenCalledTimes(recalled === 'om_next' ? 0 : 1)
    expect(f.topic()).toMatchObject({ turnCount: 2, statusReactionEmoji: recalled === 'om_next' ? 'DONE' : 'OnIt' })
  } finally { f.close() }
})

it('does not let a cancelled late receipt finish a newer request', async () => {
  const f = await fixture('send', true)
  try {
    f.recall()
    const next = f.topics.beginExecution({ msg: msg('om_new'), startedAtMs: Date.now(), sessionMode: 'thread' })!
    await f.finish()
    expect(f.topic()).toMatchObject({ turnCount: 1, statusReactionEmoji: 'OnIt' })
    expect(f.dispatchStagedHandoff).not.toHaveBeenCalled()
    await next.finish()
    expect(f.topic().statusReactionId).toBeUndefined()
  } finally { f.close() }
})
