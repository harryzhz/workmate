import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ExternalRuntimeProfile } from '../../types.js'
import type { ExternalRuntimeSpec } from '../config.js'
import { isCustomProxyBaseUrl } from '../profile-model-catalog.js'
import { resolveRuntimeLaunchPlan } from '../profile-resolver.js'
import { expandUserPath } from '../profile-store.js'
import {
  asFiniteNumber,
  asNonEmptyString,
  asRecord,
  clampPct,
  computeAccountFingerprint,
  findRunnableBinary,
  normalizePlanName,
  parseTimestampMs,
  sanitizeQuotaError,
  sortQuotaWindows,
  stripPiiText,
} from './helpers.js'
import type {
  RuntimeQuotaGroup,
  RuntimeQuotaProbeOutcome,
  RuntimeQuotaWindow,
} from './types.js'

const CLAUDE_QUOTA_TIMEOUT_MS = 12_000
const MAX_STDOUT_BUFFER_BYTES = 2 * 1024 * 1024
const MAX_STDERR_TAIL_BYTES = 4 * 1024
const NON_SUBSCRIPTION_TOKEN_SOURCE_RE = /(?:api_?key|auth_?token|apikeyhelper|none)/i
const AUTH_FAILURE_RE =
  /401|unauthorized|unauthenticated|not logged in|sign in|login required|oauth/i

export interface ClaudeControlProbeResult {
  readonly initializeResponse: Record<string, unknown>
  readonly usageResponse: Record<string, unknown>
}

/**
 * Structured error raised only after `initialize` confirmed an authenticated Claude
 * subscription account and the subsequent `get_usage` step failed or timed out.
 */
export class ClaudeQuotaProbeError extends Error {
  readonly stage = 'usage' as const
  readonly initializeResponse: Record<string, unknown>
  readonly stderrTail?: string

  constructor(
    message: string,
    initializeResponse: Record<string, unknown>,
    stderrTail?: string,
  ) {
    super(message)
    this.name = 'ClaudeQuotaProbeError'
    this.initializeResponse = initializeResponse
    if (stderrTail) this.stderrTail = stderrTail
  }
}

export type ClaudeStreamProbeFn = (options: {
  readonly command: string
  readonly args: readonly string[]
  readonly env: NodeJS.ProcessEnv
  readonly timeoutMs: number
  readonly signal?: AbortSignal
}) => Promise<ClaudeControlProbeResult | undefined>

export interface ClaudeQuotaProbeDeps {
  readonly probeStream?: ClaudeStreamProbeFn
  readonly findBinary?: (command: string, env: NodeJS.ProcessEnv) => string | undefined
  readonly now?: () => number
}

interface ClaudeSettingsMeta {
  readonly env: Record<string, string>
  readonly hasApiKeyHelper: boolean
}

function isTruthyFlag(val?: string): boolean {
  const clean = val?.trim().toLowerCase()
  return clean === '1' || clean === 'true'
}

function readClaudeSettingsMeta(filePath: string): ClaudeSettingsMeta {
  if (!existsSync(filePath)) return { env: {}, hasApiKeyHelper: false }
  try {
    const parsed = asRecord(JSON.parse(readFileSync(filePath, 'utf8')))
    const hasApiKeyHelper = Boolean(asNonEmptyString(parsed?.apiKeyHelper))
    const envRec = asRecord(parsed?.env)
    const env: Record<string, string> = {}
    if (envRec) {
      for (const [k, v] of Object.entries(envRec)) {
        if (typeof v === 'string') env[k] = v
      }
    }
    return { env, hasApiKeyHelper }
  } catch {
    return { env: {}, hasApiKeyHelper: false }
  }
}

export function isClaudeApiOrProxyMode(options: {
  readonly env: NodeJS.ProcessEnv
  readonly settingsEnv?: Readonly<Record<string, string>>
  readonly profileEnv?: Readonly<Record<string, string>>
  readonly hasApiKeyHelper?: boolean
}): boolean {
  if (options.hasApiKeyHelper) return true
  // Claude Code applies settings.json `env` over process env, while profile env overrides
  // profile configFile settings inside WorkMate's session launch settings.
  const effective: Record<string, string | undefined> = {
    ...options.env,
    ...(options.settingsEnv ?? {}),
    ...(options.profileEnv ?? {}),
  }
  if (effective.ANTHROPIC_API_KEY?.trim()) return true
  if (effective.ANTHROPIC_AUTH_TOKEN?.trim()) return true
  if (isCustomProxyBaseUrl(effective.ANTHROPIC_BASE_URL)) return true
  if (isTruthyFlag(effective.CLAUDE_CODE_USE_BEDROCK)) return true
  if (isTruthyFlag(effective.CLAUDE_CODE_USE_VERTEX)) return true
  if (isTruthyFlag(effective.CLAUDE_CODE_USE_FOUNDRY)) return true
  return false
}

function isClaudeSubscriptionAccount(initResponse: Record<string, unknown>): boolean {
  const account = asRecord(initResponse.account)
  if (!account) return false
  const tokenSource = asNonEmptyString(account.tokenSource)
  if (!tokenSource || NON_SUBSCRIPTION_TOKEN_SOURCE_RE.test(tokenSource)) {
    return false
  }
  const apiProvider = asNonEmptyString(account.apiProvider)
  if (apiProvider && apiProvider.toLowerCase() !== 'firstparty') {
    return false
  }
  return true
}

function extractClaudeAccountFingerprint(
  initResponse: Record<string, unknown>,
): string | undefined {
  const account = asRecord(initResponse.account)
  const rawAccountKey =
    asNonEmptyString(account?.accountUuid) ??
    asNonEmptyString(account?.account_uuid) ??
    asNonEmptyString(account?.organizationUuid) ??
    asNonEmptyString(account?.organization_uuid) ??
    asNonEmptyString(account?.email)
  return rawAccountKey ? computeAccountFingerprint('claude-code', rawAccountKey) : undefined
}

export function runClaudeStreamQuotaProbe(options: {
  readonly command: string
  readonly args: readonly string[]
  readonly env: NodeJS.ProcessEnv
  readonly timeoutMs: number
  readonly signal?: AbortSignal
}): Promise<ClaudeControlProbeResult | undefined> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(
        options.signal.reason instanceof Error
          ? options.signal.reason
          : new Error('Claude quota probe aborted'),
      )
      return
    }
    const child = spawn(options.command, [...options.args], {
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let buffer = ''
    let stderrTail = ''
    let settled = false
    let timedOut = false
    let initResponse: Record<string, unknown> | undefined
    let killTimer: ReturnType<typeof setTimeout> | undefined

    const terminate = () => {
      try {
        child.stdin?.end()
      } catch {
        // Ignore closed stdin.
      }
      if (child.exitCode !== null || child.signalCode !== null) return
      try {
        child.kill('SIGTERM')
      } catch {
        // Process already exited.
      }
      if (!killTimer) {
        killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL')
          } catch {
            // Process already exited.
          }
        }, 500)
        killTimer.unref?.()
      }
    }

    const cleanup = () => {
      clearTimeout(timeoutTimer)
      options.signal?.removeEventListener('abort', onAbort)
    }

    child.once('close', () => {
      if (killTimer) {
        clearTimeout(killTimer)
        killTimer = undefined
      }
    })

    const finish = (err: Error | undefined, result?: ClaudeControlProbeResult) => {
      if (settled) return
      settled = true
      cleanup()
      terminate()
      if (err) reject(err)
      else resolve(result)
    }

    const failAfterInitOrSkip = (message: string) => {
      if (initResponse) {
        finish(new ClaudeQuotaProbeError(message, initResponse, stderrTail || undefined))
      } else {
        finish(undefined, undefined)
      }
    }

    // Prevent unhandled 'error' (e.g. EPIPE when child exits before stdin write finishes)
    // from crashing the host process.
    child.stdin?.on('error', (err) => {
      if (settled) return
      failAfterInitOrSkip(err instanceof Error ? err.message : String(err))
    })

    // Drain stderr continuously with a bounded tail so `--verbose` never deadlocks the pipe.
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrTail += chunk.toString('utf8')
      if (stderrTail.length > MAX_STDERR_TAIL_BYTES) {
        stderrTail = stderrTail.slice(-MAX_STDERR_TAIL_BYTES)
      }
    })

    const sendControl = (requestId: string, request: Record<string, unknown>) => {
      if (settled || !child.stdin || child.stdin.destroyed) return
      try {
        child.stdin.write(
          `${JSON.stringify({ type: 'control_request', request_id: requestId, request })}\n`,
        )
      } catch (err) {
        failAfterInitOrSkip(err instanceof Error ? err.message : String(err))
      }
    }

    const onAbort = () => {
      finish(
        options.signal?.reason instanceof Error
          ? options.signal.reason
          : new Error('Claude quota probe aborted'),
      )
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    const timeoutTimer = setTimeout(() => {
      timedOut = true
      failAfterInitOrSkip(`claude usage probe timed out after ${options.timeoutMs}ms`)
    }, options.timeoutMs)
    timeoutTimer.unref?.()

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return
      buffer += chunk.toString('utf8')
      if (buffer.length > MAX_STDOUT_BUFFER_BYTES) {
        failAfterInitOrSkip('claude usage output exceeded buffer limit')
        return
      }
      for (let idx = buffer.indexOf('\n'); idx !== -1; idx = buffer.indexOf('\n')) {
        const line = buffer.slice(0, idx).trim()
        buffer = buffer.slice(idx + 1)
        if (!line) continue
        let msg: Record<string, unknown> | undefined
        try {
          msg = asRecord(JSON.parse(line))
        } catch {
          continue
        }
        if (msg?.type !== 'control_response') continue
        const outer = asRecord(msg.response)
        if (!outer) continue
        const reqId = asNonEmptyString(outer.request_id)
        const subtype = asNonEmptyString(outer.subtype)

        if (reqId === 'wm_init') {
          if (subtype !== 'success') {
            finish(undefined, undefined)
            return
          }
          const body = asRecord(outer.response)
          if (!body || !isClaudeSubscriptionAccount(body)) {
            finish(undefined, undefined)
            return
          }
          initResponse = body
          sendControl('wm_usage', { subtype: 'get_usage', skip_behaviors: true })
          return
        }

        if (reqId === 'wm_usage') {
          if (subtype !== 'success') {
            const errMsg = asNonEmptyString(outer.error) ?? 'get_usage failed'
            failAfterInitOrSkip(errMsg)
            return
          }
          const usageBody = asRecord(outer.response)
          if (!initResponse || !usageBody) {
            finish(undefined, undefined)
            return
          }
          finish(undefined, { initializeResponse: initResponse, usageResponse: usageBody })
          return
        }
      }
    })

    child.on('error', () => {
      // Spawn failure before initialize cannot confirm a subscription account -> skip quietly.
      finish(undefined, undefined)
    })
    child.on('close', () => {
      if (settled) return
      if (timedOut) {
        failAfterInitOrSkip(`claude usage probe timed out after ${options.timeoutMs}ms`)
      } else if (initResponse) {
        failAfterInitOrSkip(stderrTail.trim() || 'claude usage probe exited unexpectedly')
      } else {
        finish(undefined, undefined)
      }
    })

    sendControl('wm_init', { subtype: 'initialize' })
  })
}

function parseClaudeBucket(
  raw: unknown,
  spec: {
    readonly id: string
    readonly kind: RuntimeQuotaWindow['kind']
    readonly label: string
  },
): RuntimeQuotaWindow | undefined {
  const rec = asRecord(raw)
  if (!rec) return undefined
  const utilization = asFiniteNumber(rec.utilization)
  if (utilization === undefined) return undefined
  const resetsAtMs = parseTimestampMs(rec.resets_at ?? rec.resetsAt)
  return {
    id: spec.id,
    kind: spec.kind,
    label: spec.label,
    remainingPct: clampPct(100 - utilization),
    ...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
  }
}

export function parseClaudeUsageResponse(
  initResponse: Record<string, unknown>,
  usageResponse: Record<string, unknown>,
  nowMs = Date.now(),
): RuntimeQuotaProbeOutcome | undefined {
  if (!isClaudeSubscriptionAccount(initResponse)) return undefined
  if (usageResponse.rate_limits_available !== true) return undefined
  const limits = asRecord(usageResponse.rate_limits)
  if (!limits) return undefined

  const primaryWindows: RuntimeQuotaWindow[] = []
  const fiveHour = parseClaudeBucket(limits.five_hour, {
    id: 'five_hour',
    kind: 'five_hour',
    label: '5 小时窗口',
  })
  if (fiveHour) primaryWindows.push(fiveHour)

  const sevenDay = parseClaudeBucket(limits.seven_day, {
    id: 'seven_day',
    kind: 'weekly',
    label: '周额度',
  })
  if (sevenDay) primaryWindows.push(sevenDay)

  const modelWindows: RuntimeQuotaWindow[] = []
  const sevenDayOpus = parseClaudeBucket(limits.seven_day_opus, {
    id: 'seven_day_opus',
    kind: 'weekly',
    label: '周额度 · Opus',
  })
  if (sevenDayOpus) modelWindows.push(sevenDayOpus)

  const sevenDaySonnet = parseClaudeBucket(limits.seven_day_sonnet, {
    id: 'seven_day_sonnet',
    kind: 'weekly',
    label: '周额度 · Sonnet',
  })
  if (sevenDaySonnet) modelWindows.push(sevenDaySonnet)

  const modelScoped = limits.model_scoped
  if (Array.isArray(modelScoped)) {
    for (let i = 0; i < modelScoped.length; i += 1) {
      const entry = asRecord(modelScoped[i])
      if (!entry) continue
      const modelName = stripPiiText(
        asNonEmptyString(entry.display_name) ??
          asNonEmptyString(entry.displayName) ??
          asNonEmptyString(entry.model_name) ??
          asNonEmptyString(entry.model) ??
          asNonEmptyString(entry.name) ??
          `模型 ${i + 1}`,
      )
      const w = parseClaudeBucket(entry, {
        id: `model_scoped_${i}`,
        kind: 'weekly',
        label: `周额度 · ${modelName}`,
      })
      if (w) modelWindows.push(w)
    }
  } else {
    const scopedRec = asRecord(modelScoped)
    if (scopedRec) {
      for (const [modelKey, rawVal] of Object.entries(scopedRec)) {
        const valRec = asRecord(rawVal)
        const cleanKey = stripPiiText(
          asNonEmptyString(valRec?.display_name) ??
            asNonEmptyString(valRec?.displayName) ??
            modelKey,
        )
        if (!cleanKey) continue
        const w = parseClaudeBucket(rawVal, {
          id: `model_scoped_${modelKey.toLowerCase().replace(/[^a-z0-9_-]+/g, '-')}`,
          kind: 'weekly',
          label: `周额度 · ${cleanKey}`,
        })
        if (w) modelWindows.push(w)
      }
    }
  }

  const groups: RuntimeQuotaGroup[] = []
  if (primaryWindows.length > 0 && modelWindows.length > 0) {
    groups.push({
      id: 'all_models',
      name: '通用额度',
      windows: sortQuotaWindows(primaryWindows),
    })
    groups.push({
      id: 'model_scoped',
      name: '模型专属额度',
      windows: sortQuotaWindows(modelWindows),
    })
  } else if (primaryWindows.length > 0) {
    groups.push({
      id: 'all_models',
      name: '',
      windows: sortQuotaWindows(primaryWindows),
    })
  } else if (modelWindows.length > 0) {
    groups.push({
      id: 'model_scoped',
      name: '',
      windows: sortQuotaWindows(modelWindows),
    })
  } else {
    return undefined
  }

  const account = asRecord(initResponse.account)
  const planName =
    normalizePlanName(usageResponse.subscription_type) ??
    normalizePlanName(account?.subscriptionType) ??
    normalizePlanName(account?.subscription_type)

  const accountFingerprint = extractClaudeAccountFingerprint(initResponse)

  return {
    status: 'ok',
    ...(accountFingerprint ? { accountFingerprint } : {}),
    ...(planName ? { planName } : {}),
    groups,
    fetchedAtMs: nowMs,
  }
}

export function claudeQuotaFiles(env: NodeJS.ProcessEnv): [string, string] {
  const home = expandUserPath(env.CLAUDE_CONFIG_DIR || '~/.claude')
  return [join(home, 'settings.json'), join(home, '.credentials.json')]
}

export async function probeClaudeSubscriptionQuota(
  spec: ExternalRuntimeSpec,
  profile?: ExternalRuntimeProfile,
  options: { readonly signal?: AbortSignal } = {},
  deps: ClaudeQuotaProbeDeps = {},
): Promise<RuntimeQuotaProbeOutcome | undefined> {
  const now = deps.now ?? Date.now
  const findBinary = deps.findBinary ?? findRunnableBinary
  const probeStream = deps.probeStream ?? runClaudeStreamQuotaProbe

  let plan: ReturnType<typeof resolveRuntimeLaunchPlan>
  try {
    plan = resolveRuntimeLaunchPlan(spec, profile)
  } catch {
    return undefined
  }

  const configPath = profile?.configFile
    ? expandUserPath(profile.configFile)
    : claudeQuotaFiles(plan.env)[0]
  const settingsMeta = readClaudeSettingsMeta(configPath)

  if (
    isClaudeApiOrProxyMode({
      env: plan.env,
      settingsEnv: settingsMeta.env,
      hasApiKeyHelper: settingsMeta.hasApiKeyHelper,
      ...(profile?.env ? { profileEnv: profile.env } : {}),
    })
  ) {
    return undefined
  }

  const claudeBinary = findBinary('claude', plan.env)
  if (!claudeBinary) return undefined

  const args = [
    '--print',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--setting-sources',
    'user',
    ...(profile?.configFile ? ['--settings', expandUserPath(profile.configFile)] : []),
  ]

  try {
    const probed = await probeStream({
      command: claudeBinary,
      args,
      env: plan.env,
      timeoutMs: CLAUDE_QUOTA_TIMEOUT_MS,
      ...(options.signal ? { signal: options.signal } : {}),
    })
    if (!probed) return undefined
    return parseClaudeUsageResponse(probed.initializeResponse, probed.usageResponse, now())
  } catch (err) {
    if (options.signal?.aborted) throw err
    if (!(err instanceof ClaudeQuotaProbeError)) {
      return undefined
    }
    const combinedErr = `${err.message}\n${err.stderrTail ?? ''}`
    if (AUTH_FAILURE_RE.test(combinedErr)) {
      return undefined
    }
    const accountFingerprint = extractClaudeAccountFingerprint(err.initializeResponse)
    return {
      status: 'error',
      ...(accountFingerprint ? { accountFingerprint } : {}),
      error: sanitizeQuotaError(err),
      fetchedAtMs: now(),
    }
  }
}
