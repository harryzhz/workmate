import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ExternalRuntimeProfile } from '../../types.js'
import type { ExternalRuntimeSpec } from '../config.js'
import { isCustomProxyBaseUrl } from '../profile-model-catalog.js'
import { readAgySettingsFile, resolveRuntimeLaunchPlan } from '../profile-resolver.js'
import { expandUserPath } from '../profile-store.js'
import {
  asFiniteNumber,
  asNonEmptyString,
  asRecord,
  clampPct,
  classifyWindowByHint,
  computeAccountFingerprint,
  findRunnableBinary,
  formatCreditBalance,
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

const AGY_QUOTA_TIMEOUT_MS = 15_000
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024
const API_AUTH_METHODS = new Set(['gemini-api-key', 'agent-platform'])
const API_MODEL_PROVIDERS = new Set(['gemini', 'vertex', 'agent-platform'])
const UNAUTHENTICATED_RE =
  /not logged into|not logged in|please sign in|sign in|unauthenticated|login required|no oauth token|missing credentials/i

export interface AgyCommandResult {
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
}

export type AgyCommandRunner = (options: {
  readonly command: string
  readonly args: readonly string[]
  readonly env: NodeJS.ProcessEnv
  readonly timeoutMs: number
  readonly signal?: AbortSignal
}) => Promise<AgyCommandResult>

export interface AgyQuotaProbeDeps {
  readonly runCommand?: AgyCommandRunner
  readonly hasOAuthToken?: (env: NodeJS.ProcessEnv) => boolean
  readonly findBinary?: (command: string, env: NodeJS.ProcessEnv) => string | undefined
  readonly now?: () => number
}

function resolveAgyUserHome(env: NodeJS.ProcessEnv): string {
  return env.HOME?.trim() || env.USERPROFILE?.trim() || homedir()
}

export function resolveAgyOAuthTokenPath(env: NodeJS.ProcessEnv): string {
  return join(resolveAgyUserHome(env), '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
}

function defaultHasAgyOAuthToken(env: NodeJS.ProcessEnv): boolean {
  return existsSync(resolveAgyOAuthTokenPath(env))
}

function stripAntigravitySessionEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = { ...env }
  for (const key of Object.keys(sanitized)) {
    if (/^ANTIGRAVITY_/i.test(key)) {
      delete sanitized[key]
    }
  }
  return sanitized
}

export function isAgyApiOrProxyMode(options: {
  readonly authMethodId?: string
  readonly env: NodeJS.ProcessEnv
  readonly settingsMeta?: { readonly modelProvider?: string; readonly hasGcpConfig?: boolean }
}): boolean {
  const auth = options.authMethodId?.trim().toLowerCase()
  if (auth && API_AUTH_METHODS.has(auth)) return true
  if (options.env.GEMINI_API_KEY?.trim()) return true
  if (isCustomProxyBaseUrl(options.env.GOOGLE_GEMINI_BASE_URL)) return true
  const provider = options.settingsMeta?.modelProvider?.trim().toLowerCase()
  if (provider && API_MODEL_PROVIDERS.has(provider)) return true
  if (options.settingsMeta?.hasGcpConfig === true) return true
  return false
}

function runAgyUsageCommand(options: {
  readonly command: string
  readonly args: readonly string[]
  readonly env: NodeJS.ProcessEnv
  readonly timeoutMs: number
  readonly signal?: AbortSignal
}): Promise<AgyCommandResult> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(
        options.signal.reason instanceof Error
          ? options.signal.reason
          : new Error('Antigravity quota probe aborted'),
      )
      return
    }
    const child = spawn(options.command, [...options.args], {
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    let killTimer: ReturnType<typeof setTimeout> | undefined

    const terminate = () => {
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

    const finish = (err: Error | undefined, result?: AgyCommandResult) => {
      if (settled) return
      settled = true
      cleanup()
      if (err) reject(err)
      else resolve(result!)
    }

    const onAbort = () => {
      terminate()
      finish(
        options.signal?.reason instanceof Error
          ? options.signal.reason
          : new Error('Antigravity quota probe aborted'),
      )
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    const timeoutTimer = setTimeout(() => {
      timedOut = true
      terminate()
    }, options.timeoutMs)
    timeoutTimer.unref?.()

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT_BYTES) {
        stdout += chunk.toString('utf8')
      }
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT_BYTES) {
        stderr += chunk.toString('utf8')
      }
    })
    child.on('error', (err) => finish(err))
    child.on('close', (exitCode) => {
      if (timedOut) {
        finish(new Error(`agy usage timed out after ${options.timeoutMs}ms`))
        return
      }
      finish(undefined, { exitCode, stdout, stderr })
    })
  })
}

function parseJsonObjectFromStdout(rawStdout: string): Record<string, unknown> | undefined {
  const trimmed = rawStdout.trim()
  if (!trimmed) return undefined
  try {
    return asRecord(JSON.parse(trimmed))
  } catch {
    const start = trimmed.indexOf('{')
    const end = trimmed.lastIndexOf('}')
    if (start === -1 || end <= start) return undefined
    try {
      return asRecord(JSON.parse(trimmed.slice(start, end + 1)))
    } catch {
      return undefined
    }
  }
}

function parseAgyBucket(
  rawBucket: unknown,
  idx: number,
  nowMs: number,
): RuntimeQuotaWindow | undefined {
  const bucket = asRecord(rawBucket)
  if (!bucket) return undefined

  const rawId = asNonEmptyString(bucket.id)
  const rawName = asNonEmptyString(bucket.name)
  const rawWindow = asNonEmptyString(bucket.window)
  const rawDesc = asNonEmptyString(bucket.description)
  const disabled = bucket.disabled === true

  const classified = classifyWindowByHint(
    [rawWindow, rawName, rawId, rawDesc],
    rawName ?? rawWindow ?? rawId ?? `窗口 ${idx + 1}`,
  )

  let remainingPct: number | undefined
  if (!disabled) {
    const frac = asFiniteNumber(bucket.remaining_fraction ?? bucket.remainingFraction)
    const remPct = asFiniteNumber(bucket.remaining_percentage ?? bucket.remainingPercentage)
    const usedPct = asFiniteNumber(bucket.used_percentage ?? bucket.usedPercentage)
    if (frac !== undefined) {
      remainingPct = clampPct(frac <= 1 ? frac * 100 : frac)
    } else if (remPct !== undefined) {
      remainingPct = clampPct(remPct)
    } else if (usedPct !== undefined) {
      remainingPct = clampPct(100 - usedPct)
    }
  }

  let resetsAtMs = parseTimestampMs(bucket.reset_time ?? bucket.resetTime ?? bucket.resets_at)
  if (resetsAtMs === undefined) {
    const resetInSec = asFiniteNumber(bucket.reset_in_seconds ?? bucket.resetInSeconds)
    if (resetInSec !== undefined && resetInSec > 0) {
      resetsAtMs = Math.round(nowMs + resetInSec * 1000)
    }
  }

  const remainingAmount = asFiniteNumber(bucket.remaining_amount ?? bucket.remainingAmount)
  const limitAmount = asFiniteNumber(bucket.limit_amount ?? bucket.limitAmount)

  if (!disabled && remainingPct === undefined && remainingAmount === undefined) {
    return undefined
  }

  return {
    id: rawId || `${classified.kind}_${idx}`,
    kind: classified.kind,
    label: classified.label,
    ...(remainingPct !== undefined ? { remainingPct } : {}),
    ...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
    ...(remainingAmount !== undefined ? { remainingAmount } : {}),
    ...(limitAmount !== undefined ? { limitAmount } : {}),
    ...(disabled ? { disabled: true } : {}),
  }
}

function cleanAgyGroupDescription(raw: unknown): string | undefined {
  const str = asNonEmptyString(raw)
  if (!str) return undefined
  const stripped = stripPiiText(str.replace(/^Models within this group:\s*/i, ''))
  return stripped || undefined
}

export function parseAgyQuotaJson(
  rawPayload: unknown,
  options: { readonly nowMs?: number; readonly fallbackAccountKey?: string } = {},
): RuntimeQuotaProbeOutcome | undefined {
  const nowMs = options.nowMs ?? Date.now()
  const root = asRecord(rawPayload)
  if (!root) return undefined

  const quotaObj = asRecord(root.quota) ?? root
  const rawGroups = Array.isArray(quotaObj.groups) ? quotaObj.groups : []
  const groups: RuntimeQuotaGroup[] = []

  for (let gIdx = 0; gIdx < rawGroups.length; gIdx += 1) {
    const groupRec = asRecord(rawGroups[gIdx])
    if (!groupRec) continue
    const rawBuckets = Array.isArray(groupRec.buckets)
      ? groupRec.buckets
      : Array.isArray(groupRec.windows)
        ? groupRec.windows
        : []
    const windows: RuntimeQuotaWindow[] = []
    for (let bIdx = 0; bIdx < rawBuckets.length; bIdx += 1) {
      const parsed = parseAgyBucket(rawBuckets[bIdx], bIdx, nowMs)
      if (parsed) windows.push(parsed)
    }
    if (windows.length === 0) continue

    const rawName = asNonEmptyString(groupRec.name) ?? ''
    const cleanName = stripPiiText(rawName)
    const description = cleanAgyGroupDescription(groupRec.description)
    groups.push({
      id: asNonEmptyString(groupRec.id) ?? (cleanName ? cleanName.toLowerCase().replace(/\s+/g, '-') : `group-${gIdx}`),
      name: cleanName,
      ...(description ? { description } : {}),
      windows: sortQuotaWindows(windows),
    })
  }

  const creditsRec = asRecord(root.credits) ?? asRecord(quotaObj.credits)
  const accountRec = asRecord(root.account) ?? asRecord(quotaObj.account)
  const planName =
    normalizePlanName(creditsRec?.plan_name) ??
    normalizePlanName(creditsRec?.planName) ??
    normalizePlanName(accountRec?.plan_name) ??
    normalizePlanName(accountRec?.planName) ??
    normalizePlanName(accountRec?.plan) ??
    normalizePlanName(root.plan_name) ??
    normalizePlanName(root.planName)

  const balance = formatCreditBalance(creditsRec?.remaining_credits ?? creditsRec?.remainingCredits ?? creditsRec?.balance)
  const unlimited = creditsRec?.unlimited === true
  const credits =
    balance !== undefined || unlimited
      ? {
          ...(balance !== undefined ? { balance } : {}),
          ...(unlimited ? { unlimited: true } : {}),
        }
      : undefined

  if (groups.length === 0 && !credits) {
    return undefined
  }

  const rawAccountKey =
    asNonEmptyString(accountRec?.id) ??
    asNonEmptyString(accountRec?.account_id) ??
    asNonEmptyString(accountRec?.accountId) ??
    asNonEmptyString(accountRec?.email) ??
    options.fallbackAccountKey
  const accountFingerprint = rawAccountKey
    ? computeAccountFingerprint('agy', rawAccountKey)
    : undefined

  return {
    status: 'ok',
    ...(accountFingerprint ? { accountFingerprint } : {}),
    ...(planName ? { planName } : {}),
    ...(credits ? { credits } : {}),
    groups,
    fetchedAtMs: nowMs,
  }
}

export async function probeAgySubscriptionQuota(
  spec: ExternalRuntimeSpec,
  profile?: ExternalRuntimeProfile,
  options: { readonly signal?: AbortSignal } = {},
  deps: AgyQuotaProbeDeps = {},
): Promise<RuntimeQuotaProbeOutcome | undefined> {
  const now = deps.now ?? Date.now
  const findBinary = deps.findBinary ?? findRunnableBinary
  const hasOAuthToken = deps.hasOAuthToken ?? defaultHasAgyOAuthToken
  const runCommand = deps.runCommand ?? runAgyUsageCommand

  let plan: ReturnType<typeof resolveRuntimeLaunchPlan>
  try {
    plan = resolveRuntimeLaunchPlan(spec, profile)
  } catch {
    return undefined
  }

  const expandedConfigFile = profile?.configFile ? expandUserPath(profile.configFile) : undefined
  const settingsPath =
    expandedConfigFile ??
    join(resolveAgyUserHome(plan.env), '.gemini', 'antigravity-cli', 'settings.json')
  const settingsMeta = readAgySettingsFile(settingsPath)

  if (
    isAgyApiOrProxyMode({
      ...(plan.authMethodId ? { authMethodId: plan.authMethodId } : {}),
      env: plan.env,
      settingsMeta,
    })
  ) {
    return undefined
  }

  const binary = findBinary(plan.command, plan.env)
  if (!binary) return undefined

  const oauthTokenPath = resolveAgyOAuthTokenPath(plan.env)
  const fallbackFingerprint = computeAccountFingerprint('agy', oauthTokenPath)
  const cmdArgs =
    expandedConfigFile && profile?.argsMode !== 'replace'
      ? ['--settings', expandedConfigFile, 'usage', '--json']
      : ['usage', '--json']

  try {
    const res = await runCommand({
      command: binary,
      args: cmdArgs,
      env: stripAntigravitySessionEnv(plan.env),
      timeoutMs: AGY_QUOTA_TIMEOUT_MS,
      ...(options.signal ? { signal: options.signal } : {}),
    })
    const combinedErr = `${res.stderr}\n${res.stdout}`.trim()
    if (res.exitCode !== 0) {
      if (UNAUTHENTICATED_RE.test(combinedErr) || !hasOAuthToken(plan.env)) {
        return undefined
      }
      return {
        status: 'error',
        accountFingerprint: fallbackFingerprint,
        error: sanitizeQuotaError(res.stderr.trim() || res.stdout.trim() || `exit ${res.exitCode}`),
        fetchedAtMs: now(),
      }
    }

    const parsedJson = parseJsonObjectFromStdout(res.stdout)
    if (!parsedJson) {
      if (!hasOAuthToken(plan.env)) return undefined
      return {
        status: 'error',
        accountFingerprint: fallbackFingerprint,
        error: '无法解析订阅额度返回数据',
        fetchedAtMs: now(),
      }
    }

    return parseAgyQuotaJson(parsedJson, {
      nowMs: now(),
      fallbackAccountKey: oauthTokenPath,
    })
  } catch (err) {
    if (options.signal?.aborted) throw err
    const message = err instanceof Error ? err.message : String(err)
    if (UNAUTHENTICATED_RE.test(message) || !hasOAuthToken(plan.env)) {
      return undefined
    }
    return {
      status: 'error',
      accountFingerprint: fallbackFingerprint,
      error: sanitizeQuotaError(err),
      fetchedAtMs: now(),
    }
  }
}
