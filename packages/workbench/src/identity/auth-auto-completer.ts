import type {
  IdentityAuthPollMode,
  IdentityToolConfig,
  MemberToolGrantRecord,
  ToolAuthVerifyResult,
} from './types.js'

const MAX_ACTIVE_AUTH_WATCHERS = 64
const DEFAULT_INITIAL_DELAY_MS = 4_000
const DEFAULT_POLL_INTERVAL_MS = 4_000
const DEFAULT_MAX_DURATION_MS = 10 * 60_000
const DEFAULT_BLOCKING_TOOL_CHUNK_TIMEOUT_MS = 90_000
const DEFAULT_NON_BLOCKING_TIMEOUT_MS = 25_000

const TERMINAL_AUTH_FAILURE_PATTERN =
  /expired_token|access_denied|invalid_grant|invalid_ticket|challenge not found|code\s*(?:has\s*)?expired|token\s*(?:has\s*)?expired|device_code.*expired|login.*(?:expired|denied)|no pending device_code|已过期|已失效|已拒绝|用户拒绝/i

export interface AuthAutoCompleterOptions {
  readonly initialDelayMs?: number
  readonly pollIntervalMs?: number
  readonly maxDurationMs?: number
  readonly blockingToolChunkTimeoutMs?: number
}

export interface AuthAutoCompleterHost {
  readonly getToolConfig: (toolName: string) => IdentityToolConfig | undefined
  readonly getPollProfile?: (
    tool: IdentityToolConfig | undefined,
    grant: MemberToolGrantRecord | undefined,
  ) => { readonly mode: IdentityAuthPollMode; readonly intervalMs?: number }
  readonly getMemberSlug: (unionId: string) => string | undefined
  readonly getGrant: (unionId: string, toolName: string) => MemberToolGrantRecord | undefined
  readonly probeComplete: (input: {
    readonly unionId: string
    readonly toolName: string
    readonly signal: AbortSignal
    readonly commandTimeoutMs: number
  }) => Promise<ToolAuthVerifyResult>
  readonly verifyLinkedTools: (
    unionId: string,
    sourceToolName: string,
    signal: AbortSignal,
  ) => Promise<readonly ToolAuthVerifyResult[]>
  readonly logger?: { readonly info?: (msg: string) => void; readonly warn?: (msg: string) => void }
}

export interface WatchPendingAuthInput {
  readonly unionId: string
  readonly toolNames: readonly string[]
  readonly notify?: (text: string) => Promise<void>
}

interface ActiveWatcher {
  readonly controller: AbortController
  readonly startedAtMs: number
}

type ToolWatchOutcome =
  | { readonly kind: 'authorized'; readonly result: ToolAuthVerifyResult; readonly linked: readonly ToolAuthVerifyResult[] }
  | { readonly kind: 'already_settled' }
  | { readonly kind: 'expired'; readonly toolName: string }
  | { readonly kind: 'failed'; readonly toolName: string; readonly message: string }

function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  if (ms <= 0) return Promise.resolve(true)
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    timer.unref?.()
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function extractPendingToken(grant: MemberToolGrantRecord | undefined): string {
  return (
    grant?.authMeta?.stateToken?.trim() ||
    grant?.authMeta?.completeToken?.trim() ||
    grant?.authMeta?.deviceCode?.trim() ||
    ''
  )
}

function isTerminalAuthErrorMessage(message: string): boolean {
  return TERMINAL_AUTH_FAILURE_PATTERN.test(message)
}

function resolveDefaultPollProfile(
  tool: IdentityToolConfig | undefined,
  grant: MemberToolGrantRecord | undefined,
): { readonly mode: IdentityAuthPollMode; readonly intervalMs?: number } {
  const mode: IdentityAuthPollMode =
    grant?.authMeta?.pollMode ?? (tool?.mode === 'lark-cli' ? 'blocking' : 'poll')
  const intervalMs = grant?.authMeta?.pollIntervalMs
  return {
    mode,
    ...(intervalMs !== undefined ? { intervalMs } : {}),
  }
}

function formatAutoCompleteNotification(
  memberSlug: string,
  outcomes: readonly ToolWatchOutcome[],
): string | undefined {
  const authorizedItems: ToolAuthVerifyResult[] = []
  const linkedItems: ToolAuthVerifyResult[] = []
  const expiredTools: string[] = []
  const failedItems: Array<{ readonly toolName: string; readonly message: string }> = []

  for (const outcome of outcomes) {
    if (outcome.kind === 'authorized') {
      authorizedItems.push(outcome.result)
      linkedItems.push(...outcome.linked)
    } else if (outcome.kind === 'expired') {
      expiredTools.push(outcome.toolName)
    } else if (outcome.kind === 'failed') {
      failedItems.push({ toolName: outcome.toolName, message: outcome.message })
    }
  }

  // Nothing was completed or timed out by this watcher (e.g. user already ran /auth complete manually).
  if (authorizedItems.length === 0 && expiredTools.length === 0 && failedItems.length === 0) {
    return undefined
  }

  const lines: string[] = []
  if (authorizedItems.length > 0 && expiredTools.length === 0 && failedItems.length === 0) {
    lines.push(`✅ 成员身份授权已自动生效（沙箱：${memberSlug}）：`)
    for (const item of [...authorizedItems, ...linkedItems]) {
      const badge = item.authorized ? '✅ 已授权' : '⚠️ 校验未通过'
      lines.push(`- ${item.toolName}: ${badge} ${item.message}`)
    }
    lines.push('', '无需再手动回复 `/auth complete`，现在可直接回群继续使用。')
    return lines.join('\n')
  }

  lines.push(`授权自动监听已结束（沙箱：${memberSlug}）：`)
  for (const item of [...authorizedItems, ...linkedItems]) {
    const badge = item.authorized ? '✅ 已授权' : '⚠️ 校验未通过'
    lines.push(`- ${item.toolName}: ${badge} ${item.message}`)
  }
  for (const toolName of expiredTools) {
    lines.push(`- ${toolName}: ⏳ 等待超时或链接已过期，如需继续请重新发送 \`/auth ${toolName}\`（或 \`/auth all\`）。`)
  }
  for (const item of failedItems) {
    lines.push(`- ${item.toolName}: ❌ 授权未完成（${item.message.slice(0, 140)}），请重新发送 \`/auth ${item.toolName}\`。`)
  }
  return lines.join('\n')
}

/**
 * Bounded, single-flight background auto-completer for remote identity auth flows.
 * Eliminates the need for members to manually send `/auth complete` after approving
 * browser OAuth / device-code links, while staying fully interruptible by manual
 * `/auth complete`, `/auth reset`, new `/auth all` runs, or service shutdown.
 */
export class AuthAutoCompleter {
  private readonly watchers = new Map<string, ActiveWatcher>()
  private readonly initialDelayMs: number
  private readonly pollIntervalMs: number
  private readonly maxDurationMs: number
  private readonly blockingToolChunkTimeoutMs: number
  private disposed = false

  constructor(
    private readonly host: AuthAutoCompleterHost,
    options?: AuthAutoCompleterOptions,
  ) {
    this.initialDelayMs = options?.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS
    this.pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
    this.maxDurationMs = options?.maxDurationMs ?? DEFAULT_MAX_DURATION_MS
    this.blockingToolChunkTimeoutMs =
      options?.blockingToolChunkTimeoutMs ?? DEFAULT_BLOCKING_TOOL_CHUNK_TIMEOUT_MS
  }

  get activeCount(): number {
    return this.watchers.size
  }

  watch(input: WatchPendingAuthInput): void {
    if (this.disposed) return
    const unionId = input.unionId.trim()
    const uniqueTools = [...new Set(input.toolNames.map((t) => t.trim()).filter(Boolean))]
    if (!unionId || uniqueTools.length === 0) return

    this.cancelMember(unionId)
    if (this.watchers.size >= MAX_ACTIVE_AUTH_WATCHERS) {
      const oldestKey = this.watchers.keys().next().value
      if (oldestKey !== undefined) {
        this.cancelMember(oldestKey)
      }
    }

    const controller = new AbortController()
    const watcher: ActiveWatcher = { controller, startedAtMs: Date.now() }
    this.watchers.set(unionId, watcher)

    void this.runWatchSession(unionId, uniqueTools, watcher, input.notify).finally(() => {
      if (this.watchers.get(unionId) === watcher) {
        this.watchers.delete(unionId)
      }
    })
  }

  cancelMember(unionId: string): void {
    const clean = unionId.trim()
    const existing = this.watchers.get(clean)
    if (!existing) return
    this.watchers.delete(clean)
    existing.controller.abort()
  }

  dispose(): void {
    this.disposed = true
    for (const [, watcher] of this.watchers) {
      watcher.controller.abort()
    }
    this.watchers.clear()
  }

  private async runWatchSession(
    unionId: string,
    toolNames: readonly string[],
    watcher: ActiveWatcher,
    notify?: (text: string) => Promise<void>,
  ): Promise<void> {
    const { signal } = watcher.controller
    const proceeded = await sleepAbortable(this.initialDelayMs, signal)
    if (!proceeded || signal.aborted) return

    const outcomes = await Promise.all(
      toolNames.map((toolName) => this.watchSingleTool(unionId, toolName, watcher.startedAtMs, signal)),
    )
    if (signal.aborted || !notify) return

    const slug = this.host.getMemberSlug(unionId) ?? unionId
    const message = formatAutoCompleteNotification(slug, outcomes)
    if (!message) return

    try {
      await notify(message)
    } catch (err) {
      this.host.logger?.warn?.(
        `[workmate-identity] auto-complete notification failed for ${slug}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
    }
  }

  private async watchSingleTool(
    unionId: string,
    toolName: string,
    startedAtMs: number,
    signal: AbortSignal,
  ): Promise<ToolWatchOutcome> {
    const initialGrant = this.host.getGrant(unionId, toolName)
    if (!initialGrant || initialGrant.status !== 'pending') {
      return { kind: 'already_settled' }
    }
    const initialToken = extractPendingToken(initialGrant)
    const hardDeadlineMs = startedAtMs + this.maxDurationMs
    const grantDeadlineMs = initialGrant.authMeta?.expiresAtMs
      ? initialGrant.authMeta.expiresAtMs + 5_000
      : hardDeadlineMs
    const deadlineMs = Math.min(hardDeadlineMs, grantDeadlineMs)

    const toolConfig = this.host.getToolConfig(toolName)
    const pollProfile = this.host.getPollProfile
      ? this.host.getPollProfile(toolConfig, initialGrant)
      : resolveDefaultPollProfile(toolConfig, initialGrant)
    const blocking = pollProfile.mode === 'blocking'
    const effectivePollIntervalMs = pollProfile.intervalMs ?? this.pollIntervalMs

    while (!signal.aborted) {
      const latestGrant = this.host.getGrant(unionId, toolName)
      if (!latestGrant || latestGrant.status !== 'pending') {
        return { kind: 'already_settled' }
      }
      const latestToken = extractPendingToken(latestGrant)
      if (initialToken && latestToken && latestToken !== initialToken) {
        return { kind: 'already_settled' }
      }

      const remainingMs = deadlineMs - Date.now()
      if (remainingMs <= 0) {
        return { kind: 'expired', toolName }
      }

      const commandTimeoutMs = blocking
        ? Math.max(2_000, Math.min(this.blockingToolChunkTimeoutMs, remainingMs))
        : Math.max(2_000, Math.min(DEFAULT_NON_BLOCKING_TIMEOUT_MS, remainingMs))

      let res: ToolAuthVerifyResult
      try {
        res = await this.host.probeComplete({
          unionId,
          toolName,
          signal,
          commandTimeoutMs,
        })
      } catch (err) {
        if (signal.aborted) return { kind: 'already_settled' }
        const msg = err instanceof Error ? err.message : String(err)
        if (isTerminalAuthErrorMessage(msg)) {
          return { kind: 'failed', toolName, message: msg }
        }
        const okToContinue = await sleepAbortable(
          Math.min(effectivePollIntervalMs, Math.max(0, deadlineMs - Date.now())),
          signal,
        )
        if (!okToContinue) return { kind: 'already_settled' }
        continue
      }

      if (signal.aborted) return { kind: 'already_settled' }

      if (res.authorized) {
        const linked = await this.host.verifyLinkedTools(unionId, toolName, signal).catch(() => [])
        return { kind: 'authorized', result: res, linked }
      }

      if (res.status === 'expired' || res.status === 'revoked' || isTerminalAuthErrorMessage(res.message)) {
        return { kind: 'failed', toolName, message: res.message }
      }

      const waitMs = Math.min(effectivePollIntervalMs, Math.max(0, deadlineMs - Date.now()))
      if (waitMs <= 0) {
        return { kind: 'expired', toolName }
      }
      const okToContinue = await sleepAbortable(waitMs, signal)
      if (!okToContinue) return { kind: 'already_settled' }
    }

    return { kind: 'already_settled' }
  }
}
