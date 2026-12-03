import type { TokenUsage } from '@deepseek-ai/dsh-llm'

export const ZERO_TOKEN_USAGE: TokenUsage = Object.freeze({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
  totalTokens: 0,
})

/**
 * DSH `TokenUsage` counts are strictly disjoint (`inputTokens` = uncached input only;
 * billed prompt = `inputTokens + cacheReadTokens + cacheWriteTokens`). Providers whose
 * wire payloads fold cache tokens into `inputTokens` (such that `inputTokens + outputTokens
 * === totalTokens` while cache counts are non-zero) are normalized by subtracting cached
 * prompt tokens out of `inputTokens` so totals are never double-counted.
 */
export function normalizeDisjointTokenUsage(usage: TokenUsage): TokenUsage {
  const input = Math.max(0, Math.round(usage.inputTokens || 0))
  const output = Math.max(0, Math.round(usage.outputTokens || 0))
  const cacheRead = Math.max(0, Math.round(usage.cacheReadTokens ?? 0))
  const cacheWrite = Math.max(0, Math.round(usage.cacheWriteTokens ?? 0))
  const cached = cacheRead + cacheWrite
  const total =
    typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens)
      ? Math.max(0, Math.round(usage.totalTokens))
      : undefined
  if (
    cached > 0 &&
    total !== undefined &&
    input >= cached &&
    input + output === total &&
    input + cached + output > total
  ) {
    return {
      ...usage,
      inputTokens: input - cached,
      outputTokens: output,
      ...(usage.cacheReadTokens !== undefined ? { cacheReadTokens: cacheRead } : {}),
      ...(usage.cacheWriteTokens !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
      totalTokens: total,
    }
  }
  return {
    ...usage,
    inputTokens: input,
    outputTokens: output,
    ...(usage.cacheReadTokens !== undefined ? { cacheReadTokens: cacheRead } : {}),
    ...(usage.cacheWriteTokens !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
    ...(usage.reasoningTokens !== undefined
      ? { reasoningTokens: Math.max(0, Math.round(usage.reasoningTokens)) }
      : {}),
    ...(total !== undefined ? { totalTokens: total } : {}),
  }
}

export function hasPositiveTokenUsage(usage: TokenUsage | undefined): boolean {
  if (!usage) return false
  return (
    usage.inputTokens > 0 ||
    usage.outputTokens > 0 ||
    (usage.cacheReadTokens ?? 0) > 0 ||
    (usage.cacheWriteTokens ?? 0) > 0 ||
    (usage.reasoningTokens ?? 0) > 0 ||
    (usage.totalTokens ?? 0) > 0
  )
}

export function disjointTokenTotal(usage: TokenUsage): number {
  return (
    Math.max(0, usage.inputTokens) +
    Math.max(0, usage.outputTokens) +
    Math.max(0, usage.cacheReadTokens ?? 0) +
    Math.max(0, usage.cacheWriteTokens ?? 0)
  )
}

export function effectiveTokenTotal(usage: TokenUsage | undefined): number {
  if (!usage) return 0
  const disjoint = disjointTokenTotal(usage)
  const reported =
    typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens)
      ? Math.max(0, Math.round(usage.totalTokens))
      : 0
  return Math.max(disjoint, reported)
}

/**
 * Sums two already-normalized disjoint `TokenUsage` snapshots so multiple model
 * steps reporting usage between `assistant/message` commits never overwrite and
 * drop earlier steps' token accounting.
 */
export function mergeTokenUsage(prev: TokenUsage, next: TokenUsage): TokenUsage {
  const inputTokens = prev.inputTokens + next.inputTokens
  const outputTokens = prev.outputTokens + next.outputTokens
  const hasCacheRead = prev.cacheReadTokens !== undefined || next.cacheReadTokens !== undefined
  const hasCacheWrite = prev.cacheWriteTokens !== undefined || next.cacheWriteTokens !== undefined
  const hasReasoning = prev.reasoningTokens !== undefined || next.reasoningTokens !== undefined
  const hasTotal = prev.totalTokens !== undefined || next.totalTokens !== undefined
  return {
    inputTokens,
    outputTokens,
    ...(hasCacheRead
      ? { cacheReadTokens: (prev.cacheReadTokens ?? 0) + (next.cacheReadTokens ?? 0) }
      : {}),
    ...(hasCacheWrite
      ? { cacheWriteTokens: (prev.cacheWriteTokens ?? 0) + (next.cacheWriteTokens ?? 0) }
      : {}),
    ...(hasReasoning
      ? { reasoningTokens: (prev.reasoningTokens ?? 0) + (next.reasoningTokens ?? 0) }
      : {}),
    ...(hasTotal
      ? {
          totalTokens:
            (prev.totalTokens ?? disjointTokenTotal(prev)) +
            (next.totalTokens ?? disjointTokenTotal(next)),
        }
      : {}),
  }
}

/**
 * Computes the non-negative delta `curr - prev` between two cumulative disjoint
 * `TokenUsage` snapshots. Returns `undefined` when `curr` has no positive increment
 * over `prev`.
 */
export function subtractDisjointTokenUsage(
  curr: TokenUsage,
  prev: TokenUsage,
): TokenUsage | undefined {
  const inputTokens = Math.max(0, curr.inputTokens - prev.inputTokens)
  const outputTokens = Math.max(0, curr.outputTokens - prev.outputTokens)
  const cacheReadTokens = Math.max(0, (curr.cacheReadTokens ?? 0) - (prev.cacheReadTokens ?? 0))
  const cacheWriteTokens = Math.max(0, (curr.cacheWriteTokens ?? 0) - (prev.cacheWriteTokens ?? 0))
  const reasoningTokens = Math.max(0, (curr.reasoningTokens ?? 0) - (prev.reasoningTokens ?? 0))
  const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens
  if (totalTokens === 0 && reasoningTokens === 0) return undefined
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalTokens,
  }
}

/** Field-wise upper bound used to advance high-watermarks without double-counting lag. */
export function maxTokenUsageWatermark(a: TokenUsage, b: TokenUsage): TokenUsage {
  const inputTokens = Math.max(a.inputTokens, b.inputTokens)
  const outputTokens = Math.max(a.outputTokens, b.outputTokens)
  const cacheReadTokens = Math.max(a.cacheReadTokens ?? 0, b.cacheReadTokens ?? 0)
  const cacheWriteTokens = Math.max(a.cacheWriteTokens ?? 0, b.cacheWriteTokens ?? 0)
  const reasoningTokens = Math.max(a.reasoningTokens ?? 0, b.reasoningTokens ?? 0)
  const totalTokens = Math.max(
    effectiveTokenTotal(a),
    effectiveTokenTotal(b),
    inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
  )
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalTokens,
  }
}
