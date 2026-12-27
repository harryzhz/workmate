import { DatabaseSync } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import { OutboundCardRepo } from '../src/storage/outbound-card-repo.js'
import { pendingPageFixture } from './live-pending-fixture.js'

const pageFence = '\n```workmate-page\n<input type="range">\n```'

it.each(['question', 'target', 'early'])('does not recover %s after a successful recall marker rolls out', async id => {
  const h = pendingPageFixture()
  await h.suspend()
  expect(h.store.hasPendingTurn(h.turn.id)).toBe(true)
  // Use the production pruning path with a tiny local limit and no clock shift or write failure.
  const cards = new OutboundCardRepo(h.store.db, { maxRows: 1, pruneEveryWrites: 1 })
  cards.recall(id, 'peer', 'room')
  expect(cards.isRecalled(id)).toBe(true)
  h.recall(id)
  cards.record({ botId: 'peer', chatId: 'other', messageId: 'later', updatedAtMs: Date.now() + 1, text: '公开回复' })
  expect(cards.isRecalled(id)).toBe(false)
  await h.reopen()
})

it.each(['read-only', 'writer lock'])('discards pending pages when %s clears before shutdown', async fault => {
  const h = pendingPageFixture()
  await h.suspend()
  const writer = fault === 'writer lock' ? new DatabaseSync(h.store.db.dbPath) : undefined
  h.store.db.exec('PRAGMA busy_timeout=0')
  if (writer) writer.exec('BEGIN IMMEDIATE')
  else h.store.db.exec('PRAGMA query_only=ON')
  try {
    expect(() => h.store.outboundCardRepo.recall('question', 'peer', 'room')).toThrow()
    h.recall('question')
  } finally {
    writer?.close()
    h.store.db.exec('PRAGMA query_only=OFF')
  }
  h.store.db.exec('CREATE TABLE writable_again(n)')
  await h.reopen()
})

it('skips a withdrawn page even before storage is writable again', async () => {
  const h = pendingPageFixture()
  await h.suspend()
  h.store.db.exec('PRAGMA query_only=ON')
  try {
    h.recall('target')
    expect(await h.recovery.recoverStalePendingTurns()).toBe(0)
    await h.recovery.waitForRecoveries()
    expect(h.transport.pageCardReceipt).not.toHaveBeenCalled()
  } finally {
    h.store.db.exec('PRAGMA query_only=OFF')
  }
  await h.reopen()
})

it('remembers a withdrawal before a natural answer first becomes a page', async () => {
  const h = pendingPageFixture('ordinary')
  h.recall('question')
  expect(h.turn.cancelController?.signal.aborted).toBe(false)
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60_000)
  try {
    h.turn.pageDelivery = { mode: 'auto', agentPreset: h.bot.agentPreset }
    h.registry.persistActiveTurn(h.turn)
    await h.suspend()
  } finally {
    clock.mockRestore()
  }
  await h.reopen()
})

it.each([
  ['active', 'question', true, 'nothing'], ['active', 'target', true, 'nothing'],
  ['suspended', 'question', true, 'nothing'], ['suspended', 'target', true, 'nothing'],
  ['active', 'question', false, 'ordinary'], ['suspended', 'unrelated', true, 'ordinary'],
] as const)('honors %s recall of %s when the recovered answer first detects a page (%s)', async (phase, id, page, expected) => {
  const h = pendingPageFixture('ordinary')
  if (phase === 'active') h.recall(id)
  await h.suspend()
  if (phase === 'suspended') h.recall(id)
  // The runtime finishes while detached. Only recovery can tell which reply path this question used.
  if (page) h.answer.text += pageFence
  await h.reopen(expected)
})

it('does not save a recalled page again at heartbeat or forced shutdown', async () => {
  const h = pendingPageFixture()
  h.recall('early')
  h.registry.touchActiveTurnActivity(h.turn, Date.now() + 30_000)
  expect(h.store.hasPendingTurn(h.turn.id)).toBe(false)
  await h.suspend()
  await h.reopen()
})

it.each(['group', 'ordinary'] as const)('preserves %s withdrawal during progress card handoff', async kind => {
  const h = pendingPageFixture(kind)
  h.turn.cotId = 'progress'
  h.turn.cotMessageId = 'bubble'
  h.pause.mockImplementationOnce(async () => h.recall('target'))
  await h.suspend()
  expect(h.pause).toHaveBeenCalledOnce()
  h.answer.text += pageFence
  await h.reopen()
})

it.each([
  ['group', 'other', 'question'], ['group', 'room', 'unrelated'], ['p2p', 'room', 'question'],
  ['ordinary', 'room', 'question'], ['chat', 'room', 'target'],
] as const)('keeps %s recovery for peer recall of %s / %s', async (kind, chat, id) => {
  const h = pendingPageFixture(kind)
  await h.suspend()
  h.recall(id, chat)
  await h.reopen(kind === 'ordinary' ? 'ordinary' : 'patch')
})

it.each(['target', 'unrelated'])('keeps a pre-registration recall of %s through routing', async id => {
  const h = pendingPageFixture('ordinary')
  const msg = { ...h.turn.inboundMsg!, messageId: 'next', replyAnchorMessageId: 'next-target' }
  const controller = new AbortController()
  const release = h.registry.trackInflightController(msg.botId, msg.chatId, msg.chatType, msg.messageId, controller,
    { routingPage: { msg, replyMode: 'reply' } })
  h.recall('next-' + id)
  expect(controller.signal.aborted).toBe(false)
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 601_000)
  try {
    const turn = h.registry.registerActiveTurn({ ...h.turn, id: 'next-id', messageId: msg.messageId,
      inboundMsg: msg, cancelController: controller })
    expect(controller.signal.aborted).toBe(false)
    turn.pageDelivery = { mode: 'auto', agentPreset: h.bot.agentPreset }
    h.registry.persistActiveTurn(turn)
    expect(controller.signal.aborted).toBe(id === 'target')
    expect(h.store.hasPendingTurn(turn.id)).toBe(id !== 'target')
  } finally {
    clock.mockRestore()
    release()
  }
})

it.each(['early', 'target', 'unrelated'])('tracks %s after claim until the last delivery callback', id => {
  const h = pendingPageFixture()
  const { botId, chatId, messageId, cancelController } = h.turn
  const release = h.registry.trackInflightController(botId, chatId, 'group', messageId, cancelController!)
  expect(h.registry.claimActiveTurn(h.turn)).toBe(true)
  h.recall(id)
  expect(cancelController!.signal.aborted).toBe(id !== 'unrelated')
  release()
  h.recall('question')
  expect(h.registry.listInflightCancels()).toHaveLength(0)
  expect(cancelController!.signal.aborted).toBe(id !== 'unrelated')
})

it('accepts a recall from the current transport while the manager is taking its shutdown snapshot', async () => {
  const h = pendingPageFixture()
  h.turn.cotId = 'progress'
  h.turn.cotMessageId = 'bubble'
  Object.assign(h.host, { isDisposed: () => true })
  h.pause.mockImplementationOnce(async () => h.recall('target'))
  await h.suspend()
  await h.reopen()
})
