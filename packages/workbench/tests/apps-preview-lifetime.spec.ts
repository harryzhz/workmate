import { expect, it, vi } from 'vitest'
import { discardPreview } from '../src/apps/preview-turn.js'
import { pendingAppsFixture } from './apps-pending-fixture.js'

it('keeps the original question recoverable after the platform echoes our own delete before ACK', async () => {
  const h = pendingAppsFixture()
  h.transport.appsCardReceipt.mockImplementationOnce(async request => {
    if (request.action === 'retire') request.onDeleteStart?.()
    h.recall(h.early.messageId)
    return h.early
  })
  await discardPreview(h.turn, vi.fn(), h.host.appsAnswers)
  expect(h.turn.cancelController!.signal.aborted).toBe(false)
  await h.suspend()
  await h.reopen('ordinary')
})
