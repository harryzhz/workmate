import type { AgentDecision } from './session-coordinator.js'
import type { LarkSessionBinding } from './types.js'

export type ResumeErrorKind = 'not_found' | 'corrupted' | 'already_owned' | 'transient'

/** Default backoff schedule (~5.5s total) covering hot-reload handle close windows. */
export const DEFAULT_RESUME_RETRY_DELAYS_MS: readonly number[] = [
  150, 300, 600, 1_000, 1_500, 2_000,
]

/**
 * Classify a `hostAgents.resume()` error so callers only drop an existing session binding
 * when durable storage is definitively absent or unreadable — never on lock contention or
 * transient runtime hiccups.
 */
export function classifyResumeError(err: unknown): ResumeErrorKind {
  const name = err instanceof Error ? err.name : ''
  const message = err instanceof Error ? err.message : String(err ?? '')

  if (
    name === 'SessionPersistenceNotFoundError' ||
    (/session\b/i.test(message) && /\bnot found\b/i.test(message))
  ) {
    return 'not_found'
  }
  if (
    name === 'SessionPersistenceCorruptionError' ||
    /corrupt/i.test(message)
  ) {
    return 'corrupted'
  }
  if (
    name === 'SessionAlreadyOwnedError' ||
    /already owned/i.test(message) ||
    /active write handle/i.test(message)
  ) {
    return 'already_owned'
  }
  return 'transient'
}

export function isFallbackToNewSessionAllowed(kind: ResumeErrorKind): boolean {
  return kind === 'not_found' || kind === 'corrupted'
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(!signal?.aborted)
  if (signal?.aborted) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    let settled = false
    const onAbort = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Retries a `resume()` attempt when the session's durable write handle is briefly still
 * owned by a draining hot-reload teardown (`SessionAlreadyOwnedError`).
 */
export async function retryResumeOnOwnershipConflict<T>(
  attempt: (attemptIndex: number) => Promise<T>,
  options: {
    readonly delaysMs?: readonly number[]
    readonly signal?: AbortSignal
    readonly onRetry?: (attemptIndex: number, delayMs: number, err: unknown) => void
  } = {},
): Promise<T> {
  const delays = options.delaysMs ?? DEFAULT_RESUME_RETRY_DELAYS_MS
  let attemptIndex = 0
  while (true) {
    try {
      return await attempt(attemptIndex)
    } catch (err) {
      const kind = classifyResumeError(err)
      if (kind !== 'already_owned' || attemptIndex >= delays.length) {
        throw err
      }
      const delayMs = delays[attemptIndex]!
      options.onRetry?.(attemptIndex + 1, delayMs, err)
      attemptIndex += 1
      const ok = await sleepWithAbort(delayMs, options.signal)
      if (!ok) {
        throw err
      }
    }
  }
}

/**
 * Decides whether an existing route binding must be discarded before acquiring an agent.
 *
 * Product invariant: changing a bot's or group's default `agentPreset` / `runtimeProfileId`
 * only affects NEW sessions — existing bound sessions keep their original runtime & profile.
 * Recovery flows and busy sessions are never implicitly unbound.
 */
export function shouldUnbindExistingBinding(input: {
  readonly isTerminated: boolean
  readonly isBusy: boolean
  readonly isRecovery: boolean
  readonly existingCwd: string
  readonly targetCwd: string
}): boolean {
  if (input.isRecovery) return false
  if (input.isTerminated) return true
  if (input.isBusy) return false
  return input.existingCwd !== input.targetCwd
}

/**
 * Applies an existing binding's runtime/profile identity onto an incoming `AgentDecision`
 * so continued turns and hot-reload recoveries stay on the session's original runtime and
 * launch profile even after bot/group defaults change.
 */
export function resolveExistingBindingDecision(
  decision: AgentDecision,
  binding: Pick<
    LarkSessionBinding,
    'routeKey' | 'agentPreset' | 'runtimeProfileId' | 'model' | 'reasoningEffort' | 'runtimePinned' | 'routedTier'
  >,
): AgentDecision {
  const presetChanged = binding.agentPreset !== decision.agentPreset
  const profileChanged = (binding.runtimeProfileId ?? '') !== (decision.runtimeProfileId ?? '')
  const preserveModelAndEffort = Boolean(binding.runtimePinned) || presetChanged || profileChanged

  if (!preserveModelAndEffort && binding.routeKey === decision.routeKey) {
    return decision
  }

  return {
    ...decision,
    routeKey: binding.routeKey,
    agentPreset: binding.agentPreset,
    ...(binding.runtimeProfileId
      ? { runtimeProfileId: binding.runtimeProfileId }
      : { runtimeProfileId: undefined }),
    ...(preserveModelAndEffort
      ? {
          ...(binding.model ? { model: binding.model } : { model: undefined }),
          ...(binding.reasoningEffort
            ? { reasoningEffort: binding.reasoningEffort }
            : { reasoningEffort: undefined }),
        }
      : {}),
    ...(binding.runtimePinned ? { runtimePinned: true } : {}),
    ...(binding.routedTier ? { routedTier: binding.routedTier } : {}),
  }
}
