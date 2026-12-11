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
const NON_SUBSCRIPTION_TOKEN_SOURCE_RE = /(?:api_?key|auth_?token|apikeyhelper|none)/i
const AUTH_FAILURE_RE =
  /401|unauthorized|unauthenticated|not logged in|sign in|login required|oauth/i

export interface ClaudeControlProbeResult {
  readonly initializeResponse: Record<string, unknown>
  readonly usageResponse: Record<string, unknown>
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

function isTruthyFlag(val?: string): boolean {
  const clean = val?.trim().toLowerCase()
  return clean === '1' || clean === 'true'
}

function readClaudeSettingsEnv(filePath: string): Record<string, string> {
  if (!existsSync(filePath)) return {}
  try {
    const parsed = asRecord(JSON.parse(readFileSync(filePath, 'utf8')))
    const envRec = asRecord(parsed?.env)
    if (!envRec) return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(envRec)) {
      if (typeof v === 'string') out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

export function isClaudeApiOrProxyMode(options: {
  readonly env: NodeJS.ProcessEnv
  readonly settingsEnv?: Readonly<Record<string, string>>
  readonly profileEnv?: Readonly<Record<string, string>>
}): boolean {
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

function runClaudeStreamQuotaProbe(options: {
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
      if (killTimer) clearTimeout(killTimer)
      options.signal?.removeEventListener('abort', onAbort)
    }

    const finish = (err: Error | undefined, result?: ClaudeControlProbeResult) => {
      if (settled) return
      settled = true
      cleanup()
      terminate()
      if (err) reject(err)
      else resolve(result)
    }

    const sendControl = (requestId: string, request: Record<string, unknown>) => {
      try {
        child.stdin?.write(
          `${JSON.stringify({ type: 'control_request', request_id: requestId, request })}\n`,
        )
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)))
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
      if (initResponse) {
        finish(new Error(`claude usage probe timed out after ${options.timeoutMs}ms`))
      } else {
        finish(undefined, undefined)
      }
    }, options.timeoutMs)
    timeoutTimer.unref?.()

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return
      buffer += chunk.toString('utf8')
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
            finish(new Error(errMsg))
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

    child.on('error', (err) => finish(err))
    child.on('close', () => {
      if (!settled) {
        if (timedOut) {
          finish(new Error(`claude usage probe timed out after ${options.timeoutMs}ms`))
        } else {
          finish(undefined, undefined)
        }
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
        const cleanKey = stripPiiText(modelKey)
        if (!cleanKey) continue
        const w = parseClaudeBucket(rawVal, {
          id: `model_scoped_${cleanKey.toLowerCase().replace(/[^a-z0-9_-]+/g, '-')}`,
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

  const rawAccountKey =
    asNonEmptyString(account?.accountUuid) ??
    asNonEmptyString(account?.account_uuid) ??
    asNonEmptyString(account?.organizationUuid) ??
    asNonEmptyString(account?.organization_uuid) ??
    asNonEmptyString(account?.email)
  const accountFingerprint = rawAccountKey
    ? computeAccountFingerprint('claude-code', rawAccountKey)
    : undefined

  return {
    status: 'ok',
    ...(accountFingerprint ? { accountFingerprint } : {}),
    ...(planName ? { planName } : {}),
    groups,
    fetchedAtMs: nowMs,
  }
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
    : join(expandUserPath(plan.env.CLAUDE_CONFIG_DIR || '~/.claude'), 'settings.json')
  const settingsEnv = readClaudeSettingsEnv(configPath)

  if (
    isClaudeApiOrProxyMode({
      env: plan.env,
      settingsEnv,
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
    const message = err instanceof Error ? err.message : String(err)
    if (AUTH_FAILURE_RE.test(message)) {
      return undefined
    }
    return {
      status: 'error',
      accountFingerprint: computeAccountFingerprint(
        'claude-code',
        profile ? `profile:${profile.id}` : 'default',
      ),
      error: sanitizeQuotaError(err),
      fetchedAtMs: now(),
    }
  }
}
