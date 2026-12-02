import { describe, expect, it } from 'vitest'
import { TurnAbortedError } from '../src/turn-runner.js'
import {
  clearTurnSilencedState,
  createTurnCancelAbortError,
  isCancelledTurnLifecycleState,
  isTerminalTurnLifecycleState,
  resolveTurnCancelOutcome,
  transitionTurnLifecycle,
  type TurnLifecycleMutableRecord,
} from '../src/inbound/turn-lifecycle-state.js'

function makeRecord(overrides: Partial<TurnLifecycleMutableRecord> = {}): TurnLifecycleMutableRecord {
  return {
    lifecycleState: 'running',
    silencedByControl: false,
    cancelledByRecall: false,
    cancelledByUser: false,
    reactionRemoved: false,
    settled: false,
    ...overrides,
  }
}

describe('turn-lifecycle-state', () => {
  it('transitions running -> silenced -> running cleanly', () => {
    const rec = makeRecord()
    expect(transitionTurnLifecycle(rec, 'silenced', { silenceReason: ' 静默跳过 ' })).toBe(true)
    expect(rec.lifecycleState).toBe('silenced')
    expect(rec.silencedByControl).toBe(true)
    expect(rec.silenceReason).toBe('静默跳过')
    expect(isTerminalTurnLifecycleState(rec.lifecycleState)).toBe(false)

    expect(clearTurnSilencedState(rec)).toBe(true)
    expect(rec.lifecycleState).toBe('running')
    expect(rec.silencedByControl).toBe(false)
    expect(rec.silenceReason).toBeUndefined()
    expect(clearTurnSilencedState(rec)).toBe(false)
  })

  it('clears staged pendingHandoff on any cancellation and blocks downgrades from terminal states', () => {
    const rec = makeRecord({ pendingHandoff: { targetOpenId: 'ou_peer' } })
    expect(transitionTurnLifecycle(rec, 'cancelled_user')).toBe(true)
    expect(rec.lifecycleState).toBe('cancelled_user')
    expect(rec.cancelledByUser).toBe(true)
    expect(rec.pendingHandoff).toBeUndefined()
    expect(isCancelledTurnLifecycleState(rec.lifecycleState)).toBe(true)

    // Cannot downgrade back to silenced or clear silence once cancelled.
    expect(transitionTurnLifecycle(rec, 'silenced', { silenceReason: 'late' })).toBe(false)
    expect(clearTurnSilencedState(rec)).toBe(false)

    // Escalating user cancel -> disable before settlement is allowed, then locked after settle.
    expect(
      transitionTurnLifecycle(rec, 'cancelled_disable', { disableScope: 'bot', settle: true }),
    ).toBe(true)
    expect(rec.lifecycleState).toBe('cancelled_disable')
    expect(rec.cancelledByDisable).toBe('bot')
    expect(rec.settled).toBe(true)

    expect(transitionTurnLifecycle(rec, 'cancelled_recall')).toBe(false)
    expect(rec.cancelledByRecall).toBe(false)
  })

  it('marks reactionRemoved on recall and suspended_reload transitions', () => {
    const recalled = makeRecord({ pendingHandoff: { targetOpenId: 'ou_1' } })
    expect(transitionTurnLifecycle(recalled, 'cancelled_recall')).toBe(true)
    expect(recalled.cancelledByRecall).toBe(true)
    expect(recalled.reactionRemoved).toBe(true)
    expect(recalled.pendingHandoff).toBeUndefined()

    const suspended = makeRecord()
    expect(transitionTurnLifecycle(suspended, 'suspended_reload')).toBe(true)
    expect(suspended.settled).toBe(true)
    expect(suspended.reactionRemoved).toBe(true)
  })

  it('enforces deterministic cancellation priority: disabled > user > recalled', () => {
    expect(
      resolveTurnCancelOutcome({ disabledScope: 'group', userCancelled: true, recalled: true }),
    ).toEqual({ kind: 'disabled', scope: 'group' })
    expect(resolveTurnCancelOutcome({ userCancelled: true, recalled: true })).toEqual({
      kind: 'user',
    })
    expect(resolveTurnCancelOutcome({ recalled: true })).toEqual({ kind: 'recalled' })
    expect(resolveTurnCancelOutcome({})).toBeUndefined()

    const err = createTurnCancelAbortError(
      { kind: 'disabled', scope: 'bot' },
      {
        disabled: (s) => new TurnAbortedError('disabled', `disabled:${s}`),
        user: () => new TurnAbortedError('user', 'user'),
        recalled: () => new TurnAbortedError('recalled', 'recalled'),
      },
    )
    expect(err.kind).toBe('disabled')
    expect(err.message).toBe('disabled:bot')
  })
})
