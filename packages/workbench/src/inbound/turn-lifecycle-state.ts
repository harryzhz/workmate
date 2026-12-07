import { TurnAbortedError } from '../turn-runner.js'

export type DisableCancelScope = 'group' | 'bot'

/**
 * Single authoritative lifecycle state for an in-flight inbound turn.
 * Replaces ad-hoc mutations across orthogonal cancel/silence booleans so every
 * transition enforces terminal immutability and clears staged handoffs safely.
 */
export type TurnLifecycleState =
  | 'running'
  | 'silenced'
  | 'cancelled_user'
  | 'cancelled_recall'
  | 'cancelled_disable'
  | 'suspended_reload'
  | 'completed'
  | 'failed'

export interface TurnLifecycleMutableRecord {
  lifecycleState: TurnLifecycleState
  silencedByControl: boolean
  silenceReason?: string
  silenceForbidden?: boolean
  cancelledByRecall: boolean
  cancelledByUser: boolean
  cancelledByDisable?: DisableCancelScope
  pendingHandoff?: unknown
  reactionRemoved: boolean
  settled: boolean
}

export type TurnCancelOutcome =
  | { readonly kind: 'disabled'; readonly scope: DisableCancelScope }
  | { readonly kind: 'user' }
  | { readonly kind: 'recalled' }

export function isTerminalTurnLifecycleState(state: TurnLifecycleState): boolean {
  return state !== 'running' && state !== 'silenced'
}

export function isCancelledTurnLifecycleState(state: TurnLifecycleState): boolean {
  return (
    state === 'cancelled_user' ||
    state === 'cancelled_recall' ||
    state === 'cancelled_disable'
  )
}

/**
 * Transitions a turn's authoritative `lifecycleState` while keeping derived
 * compatibility flags in lockstep:
 * - Terminal states (`completed` / `failed` / `suspended_reload` / `cancelled_*`)
 *   cannot be overwritten once settled, except allowing cancellation to be
 *   recorded before settlement completes.
 * - Any `cancelled_*` state unconditionally clears `pendingHandoff`.
 */
export function transitionTurnLifecycle(
  record: TurnLifecycleMutableRecord,
  nextState: TurnLifecycleState,
  options: {
    readonly disableScope?: DisableCancelScope
    readonly silenceReason?: string
    readonly settle?: boolean
  } = {},
): boolean {
  if (record.settled) return false

  if (nextState === 'silenced' && record.silenceForbidden) {
    return false
  }

  const current = record.lifecycleState
  if (isTerminalTurnLifecycleState(current)) {
    // Allow escalating recall/user to disabled before final settlement if needed;
    // never downgrade a terminal state back to running/silenced.
    if (!isCancelledTurnLifecycleState(nextState)) {
      if (options.settle) {
        record.settled = true
        return true
      }
      return false
    }
    if (current === 'cancelled_disable' && nextState !== 'cancelled_disable') {
      return false
    }
  }

  record.lifecycleState = nextState

  switch (nextState) {
    case 'running':
      record.silencedByControl = false
      record.silenceReason = undefined
      break
    case 'silenced':
      record.silencedByControl = true
      if (options.silenceReason?.trim()) {
        record.silenceReason = options.silenceReason.trim()
      }
      break
    case 'cancelled_disable':
      record.cancelledByDisable = options.disableScope ?? record.cancelledByDisable ?? 'group'
      record.pendingHandoff = undefined
      break
    case 'cancelled_user':
      record.cancelledByUser = true
      record.pendingHandoff = undefined
      break
    case 'cancelled_recall':
      record.cancelledByRecall = true
      record.pendingHandoff = undefined
      record.reactionRemoved = true
      break
    case 'suspended_reload':
      record.reactionRemoved = true
      record.settled = true
      break
    case 'completed':
    case 'failed':
      record.settled = true
      break
  }

  if (options.settle) {
    record.settled = true
  }
  return true
}

/**
 * Clears an active turn's silence flag (e.g. when a schedule wakeup or rejected
 * silence invalidates earlier silence intent) without disturbing terminal states.
 */
export function clearTurnSilencedState(record: TurnLifecycleMutableRecord): boolean {
  if (record.settled || isTerminalTurnLifecycleState(record.lifecycleState)) {
    return false
  }
  if (
    record.lifecycleState !== 'silenced' &&
    !record.silencedByControl &&
    record.silenceReason === undefined
  ) {
    return false
  }
  record.lifecycleState = 'running'
  record.silencedByControl = false
  record.silenceReason = undefined
  return true
}

/**
 * Resolves the highest-priority cancellation outcome for a single turn:
 * `disabled > user > recalled`.
 */
export function resolveTurnCancelOutcome(input: {
  readonly disabledScope?: DisableCancelScope
  readonly userCancelled?: boolean
  readonly recalled?: boolean
}): TurnCancelOutcome | undefined {
  if (input.disabledScope) {
    return { kind: 'disabled', scope: input.disabledScope }
  }
  if (input.userCancelled) {
    return { kind: 'user' }
  }
  if (input.recalled) {
    return { kind: 'recalled' }
  }
  return undefined
}

export function createTurnCancelAbortError(
  outcome: TurnCancelOutcome,
  factories: {
    readonly disabled: (scope: DisableCancelScope) => TurnAbortedError
    readonly user: () => TurnAbortedError
    readonly recalled: () => TurnAbortedError
  },
): TurnAbortedError {
  if (outcome.kind === 'disabled') return factories.disabled(outcome.scope)
  if (outcome.kind === 'user') return factories.user()
  return factories.recalled()
}
