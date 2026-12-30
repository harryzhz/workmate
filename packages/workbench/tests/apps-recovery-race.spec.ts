import { expect, it, vi } from 'vitest'
import { TurnRecoveryCoordinator, type ReplayTurnRunner } from '../src/inbound/recovery-coordinator.js'
import { runLiveTurnReattach } from '../src/inbound/recovery-live-reattach.js'
import { pendingAppsFixture } from './apps-pending-fixture.js'

type Harness = ReturnType<typeof pendingAppsFixture>

function expectStopped(h: Harness) {
  expect(h.transport.patchMessageCard).not.toHaveBeenCalled()
  expect(h.transport.sendReply).not.toHaveBeenCalled()
  expect(h.store.listPendingTurns()).toHaveLength(0)
  expect(h.registry.listInflightCancels()).toHaveLength(0)
  expect(h.registry.activeTurns.size).toBe(0)
  expect(h.recovery.recoveringCount).toBe(0)
}

async function withLateRecall(h: Harness, inject: () => void, coordinator = h.recovery) {
  await h.suspend()
  const inspect = vi.fn(async () => {
    inject()
    return { events: h.events }
  })
  Object.assign(h.host.ctx, {
    sessions: undefined,
    get: () => ({ open: async () => ({ read: inspect, close: async () => {} }) }),
  })
  const clock = vi.spyOn(Date, 'now')
  try {
    await coordinator.recoverStalePendingTurns()
    await coordinator.waitForRecoveries()
  } finally {
    clock.mockRestore()
  }
  expect(inspect).toHaveBeenCalledOnce()
}

it.each(['target', 'early', 'deferred', 'other'])('rechecks a recall before claiming completed recovery (%s)', async id => {
  const h = pendingAppsFixture()
  await withLateRecall(h, () => {
    if (id !== 'deferred') return h.store.outboundCardRepo.recall(id, 'peer', 'room')
    // The row was already read. It cannot be removed during the callback and
    // the in-memory recall expires before the inspection completes.
    h.store.db.exec('PRAGMA query_only=ON')
    try {
      h.recall('question')
    } finally {
      h.store.db.exec('PRAGMA query_only=OFF')
    }
    vi.mocked(Date.now).mockReturnValue(Date.now() + 601_000)
  })
  if (id === 'other') {
    expect(h.transport.patchMessageCard).toHaveBeenCalledOnce()
  } else {
    expect(h.transport.appsCardReceipt).not.toHaveBeenCalled()
    expectStopped(h)
  }
})

it.each(['question', 'target', 'early'])('aborts the claimed recovery while checking the card on recall of %s', async id => {
  const h = pendingAppsFixture()
  await h.suspend()
  const check = vi.fn()
  h.transport.appsCardReceipt.mockImplementationOnce(async request => {
    await Promise.resolve()
    const claimed = !h.store.hasPendingTurn(h.turn.id)
    h.recall(id)
    check({ claimed, aborted: request.signal.aborted })
    return h.early
  })
  await h.recovery.recoverStalePendingTurns()
  expect(check).toHaveBeenCalledWith({ claimed: true, aborted: true })
  expectStopped(h)
})

it.each(['target', 'early', 'other', 'slot'])('rechecks a missed reattachment after asynchronous work (%s)', async id => {
  const h = pendingAppsFixture()
  await h.suspend()
  const [lead] = h.store.listPendingTurns()
  Object.assign(h.host.ctx, { on: () => () => {} })
  const waiting = vi.fn()
  Object.assign(h.host.sessions, {
    markTurnRegistered: vi.fn(), markTurnFinished: vi.fn(),
    acquireTurnSlot: async (_session: string, signal: AbortSignal) => {
      if (id === 'slot') h.recall('early')
      waiting(signal.aborted)
      return vi.fn()
    },
  })
  const replay = vi.fn(() => true)
  const closeBatchCot = vi.fn(async () => h.recall(id))
  const cleanup = vi.fn()
  const failed = vi.fn(async () => ({ dispose: false, archive: false }))
  await runLiveTurnReattach({
    host: h.host, registry: h.registry, hydrator: {} as never,
    delivery: { closeBatchCot, deliverInterruptedTurnCleanup: cleanup, handleBatchFailure: failed } as never,
    onReattachNotFoundReplay: replay,
  }, {
    bot: h.bot, transport: h.turn.transport, sessionId: 'session', lead: lead!, members: [lead!],
    liveAgent: { session: { id: 'session', snapshotEvents: () => [] }, status: 'idle' } as never,
    decision: { action: 'agent', trigger: 'mention', replyMode: 'reply', routeKey: 'route',
      sessionMode: 'thread', agentPreset: h.bot.agentPreset, allowSilentEmptyReply: false } as never,
    groupConfig: undefined, skipFirstIntermediates: 0, nowMs: Date.now(),
  })
  expect(failed).not.toHaveBeenCalled()
  expect(waiting).toHaveBeenCalledWith(id === 'slot')
  expect(closeBatchCot).toHaveBeenCalledTimes(id === 'slot' ? 0 : 1)
  expect(cleanup).not.toHaveBeenCalled()
  expect(replay).toHaveBeenCalledTimes(id === 'other' ? 1 : 0)
  if (id !== 'other') expectStopped(h)
})

it('keeps the text fallback when the platform echoes our own early card cleanup during recovery', async () => {
  const h = pendingAppsFixture()
  await h.suspend()
  h.transport.appsCardReceipt.mockImplementation(async request => {
    if (request.action === 'verify') throw Error('preview verification unavailable')
    if (request.action === 'retire') {
      request.onDeleteStart?.()
      h.recall('early')
    }
    return h.early
  })
  h.transport.sendReply.mockResolvedValue({ ...h.early, messageId: 'final' })
  await h.recovery.recoverStalePendingTurns()
  expect(h.transport.appsCardReceipt.mock.calls.map(([request]) => request.action)).toEqual(['verify', 'retire'])
  expect(h.transport.patchMessageCard).not.toHaveBeenCalled()
  expect(h.transport.sendReply).toHaveBeenCalledOnce()
  expect(JSON.stringify(h.transport.sendReply.mock.calls)).toContain('已完成正文')
  expect(h.store.listPendingTurns()).toHaveLength(0)
})

it.each(['apps', 'ordinary', 'replay'])('preserves late source withdrawal through inspection (%s)', async result => {
  const h = pendingAppsFixture('ordinary')
  const replay = vi.fn<ReplayTurnRunner>(async () => {})
  const routing = { resolveDecisionForMessage: () => ({
    action: 'agent', trigger: 'mention', routeKey: 'route', agentPreset: h.bot.agentPreset,
    replyMode: 'reply', sessionMode: 'thread', userText: h.turn.inboundMsg!.text,
  }) }
  const coordinator = new TurnRecoveryCoordinator(h.host, h.registry,
    { resolveTelemetrySender: () => ({}), recordSentLarkMessage: vi.fn() } as never,
    {} as never, routing as never, replay)
  if (result === 'replay') h.events.splice(2)
  if (result === 'apps') {
    h.events[2]!.data.message!.content[0]!.text += '\n```workmate-page\n<p>草稿</p>\n```'
  }
  await withLateRecall(h, () => {
    h.recall('target')
    vi.mocked(Date.now).mockReturnValue(Date.now() + 601_000)
  }, coordinator)
  if (result === 'replay') {
    expect(replay).toHaveBeenCalledOnce()
    expect(replay.mock.calls[0]?.[2]).toMatchObject({ appsSourceRecalled: true })
    expect(h.store.listPendingTurns()[0]?.inboundMsg).toMatchObject({ appsSourceRecalled: true })
  } else if (result === 'ordinary') {
    expect(h.transport.sendReply).toHaveBeenCalledOnce()
    expect(JSON.stringify(h.transport.sendReply.mock.calls)).toContain('已完成正文')
  } else {
    expectStopped(h)
  }
})

it.each(['target', 'other'])('withdrawal while closing non-recoverable progress suppresses only its own notice (%s)', async id => {
  const h = pendingAppsFixture()
  h.turn.gracefulRecoveryAttempts = 3
  const notify = vi.fn()
  const close = vi.fn(async () => h.recall(id))
  const coordinator = new TurnRecoveryCoordinator(h.host, h.registry, {} as never,
    { closeTurnCot: close, deliverInterruptedTurnCleanup: notify } as never, {} as never, vi.fn())
  await coordinator.suspendActiveTurnsForShutdown()
  expect(close).toHaveBeenCalledOnce()
  expect(notify).toHaveBeenCalledTimes(id === 'other' ? 1 : 0)
  expectStopped(h)
})
