import type { LarkAskUserQuestionItem } from './ask-user-cards.js'

export const DEFAULT_ASK_USER_TIMEOUT_MS = 60 * 60_000

/** Foreground wait only. Approval and plan review never gain the longer ordinary question window. */
export function resolveAskUserTimeoutMs(
  questions: readonly LarkAskUserQuestionItem[],
  timeoutMs?: number,
): number {
  const requiresAuthorization = Array.isArray(questions) && questions.some((q) => q?.intent)
  const fallback = requiresAuthorization ? 10 * 60_000 : DEFAULT_ASK_USER_TIMEOUT_MS
  const maximum = requiresAuthorization ? 30 * 60_000 : 12 * 60 * 60_000
  return Math.max(5_000, Math.min(maximum, Math.round(timeoutMs ?? fallback)))
}
