export type RuntimeQuotaWindowKind = 'five_hour' | 'weekly' | 'daily' | 'monthly' | 'other'

export interface RuntimeQuotaWindow {
  readonly id: string
  readonly kind: RuntimeQuotaWindowKind
  /** 清晰可读的窗口标签，如「5 小时窗口」「周额度」「月额度」或原始语义名 */
  readonly label: string
  /** 剩余额度百分比 [0, 100]，统一换算为「剩余 %」；disabled 时可为 undefined */
  readonly remainingPct?: number
  /** 下次重置时间（epoch ms），可选 */
  readonly resetsAtMs?: number
  /** 可选配额绝对值（如 TRAE 周基础额度） */
  readonly remainingAmount?: number
  readonly limitAmount?: number
  readonly disabled?: boolean
}

export interface RuntimeQuotaGroup {
  readonly id: string
  /** 分组标题（如 Gemini Models / Claude & GPT Models；单组扁平 Runtime 可为空串，由 UI 省略冗余组标题） */
  readonly name: string
  /** 该分组包含的模型摘要（如 Gemini 4 Neon, Gemini 4 Carbon...），前端单行省略 + 完整 tooltip */
  readonly description?: string
  readonly windows: readonly RuntimeQuotaWindow[]
}

export interface RuntimeSubscriptionQuotaCredits {
  readonly balance?: string
  readonly unlimited?: boolean
}

/** Public wire DTO exposed over `/api/workmate/observability/runtime-quotas` (strictly zero PII). */
export interface RuntimeSubscriptionQuotaItem {
  readonly key: string
  readonly runtimeId: string
  readonly runtimeName: string
  /** Built-in product name, independent of local naming overrides. */
  readonly publicRuntimeName?: string
  readonly profileId?: string
  readonly profileName?: string
  /** 订阅套餐名（如 Pro / Max / Plus / Free / Team），绝不放邮箱 */
  readonly planName?: string
  readonly credits?: RuntimeSubscriptionQuotaCredits
  readonly status: 'ok' | 'error'
  readonly stale?: boolean
  /** Previous reading while this account is still being probed. */
  readonly refreshing?: boolean
  /** 脱敏后的单行简短错误说明（仅用于已确认订阅账号的临时拉取失败） */
  readonly error?: string
  readonly groups: readonly RuntimeQuotaGroup[]
  readonly fetchedAtMs: number
}

export interface RuntimeSubscriptionQuotasPayload {
  /** The directory returned a completed snapshot within its TTL. */
  readonly cached?: boolean
  /** Present only while a progressive refresh is still running. */
  readonly nextCursor?: string
  readonly invalidated?: boolean
  readonly generatedAtMs: number
  readonly ttlMs: number
  readonly items: readonly RuntimeSubscriptionQuotaItem[]
}

/**
 * Internal probe outcome returned by a runtime's `probeSubscriptionQuota()` hook.
 * Carries `accountFingerprint` strictly for server-side cross-profile deduplication
 * and stale fallback; NEVER serialized into `RuntimeSubscriptionQuotaItem`.
 */
export type RuntimeQuotaProbeOutcome =
  | {
      readonly status: 'ok'
      readonly accountFingerprint?: string
      readonly planName?: string
      readonly credits?: RuntimeSubscriptionQuotaCredits
      readonly groups: readonly RuntimeQuotaGroup[]
      readonly fetchedAtMs: number
    }
  | {
      readonly status: 'error'
      readonly accountFingerprint?: string
      readonly error: string
      readonly fetchedAtMs: number
    }

export interface RuntimeSubscriptionQuotaQueryOptions {
  /** In-process recipients can revalidate a queued result without querying quotas again. */
  readonly onValidityCheck?: (check: () => boolean) => void
  /** "start" to opt in, then the opaque nextCursor returned by the last read. */
  readonly progress?: string
  readonly refresh?: boolean
  readonly signal?: AbortSignal
}
