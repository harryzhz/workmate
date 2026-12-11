import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  CodexRpcError,
  CodexRuntimeClient,
  type CodexAccountQuotaProbeOptions,
  type CodexAccountQuotaProbeResult,
} from '@workmate/runtime-codex'
import type { ExternalRuntimeProfile } from '../../types.js'
import type { ExternalRuntimeSpec } from '../config.js'
import {
  isCustomProxyBaseUrl,
  prepareIsolatedCodexProbeEnv,
  resolveCodexProxyEndpoint,
} from '../profile-model-catalog.js'
import {
  resolveCodexProfileToml,
  resolveRuntimeLaunchPlan,
  type CodexProfileTomlResolution,
  type ResolvedRuntimeLaunchPlan,
} from '../profile-resolver.js'
import { expandUserPath } from '../profile-store.js'
import { parseTomlDocument } from '../toml-subset.js'
import {
  asFiniteNumber,
  asNonEmptyString,
  asRecord,
  clampPct,
  classifyWindowByDurationMins,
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
  RuntimeSubscriptionQuotaCredits,
} from './types.js'

const CODEX_QUOTA_TIMEOUT_MS = 12_000
const AUTH_FAILURE_RE =
  /401|unauthorized|unauthenticated|not logged in|not signed in|login required|token expired|invalid token/i

export type CodexQuotaProbeFn = (
  options: CodexAccountQuotaProbeOptions,
) => Promise<CodexAccountQuotaProbeResult | undefined>

export interface CodexQuotaProbeDeps {
  readonly probeAccountQuota?: CodexQuotaProbeFn
  readonly findBinary?: (command: string, env: NodeJS.ProcessEnv) => string | undefined
  readonly now?: () => number
}

function readTomlFileSafe(filePath: string): Record<string, unknown> | undefined {
  if (!existsSync(filePath)) return undefined
  try {
    return parseTomlDocument(readFileSync(filePath, 'utf8'))
  } catch {
    return undefined
  }
}

function findProviderTable(
  doc: Record<string, unknown> | undefined,
  providerName: string,
): Record<string, unknown> | undefined {
  const providers = asRecord(doc?.model_providers)
  return asRecord(providers?.[providerName])
}

export function isCodexFamilyApiOrProxyMode(
  spec: ExternalRuntimeSpec,
  profile: ExternalRuntimeProfile | undefined,
  plan: ResolvedRuntimeLaunchPlan,
  tomlResolution: CodexProfileTomlResolution | undefined,
): boolean {
  if (profile && resolveCodexProxyEndpoint(profile, plan.env, tomlResolution)) {
    return true
  }

  const isTrae = spec.id === 'trae'
  const homeDir =
    tomlResolution?.homeDir ??
    expandUserPath(isTrae ? plan.env.TRAE_HOME || '~/.trae' : plan.env.CODEX_HOME || '~/.codex')
  const mainConfigPath =
    tomlResolution?.mainConfigPath ?? join(homeDir, isTrae ? 'traecli.toml' : 'config.toml')
  const mainDoc = readTomlFileSafe(mainConfigPath)

  // Standalone profile TOML replaces main config.toml in isolated probe env, so it does
  // not inherit host top-level `model_provider`. `[profiles.*]` sections do inherit it.
  const activeProvider =
    asNonEmptyString(tomlResolution?.doc.model_provider) ??
    (tomlResolution?.source === 'standalone' ? undefined : asNonEmptyString(mainDoc?.model_provider))

  if (activeProvider) {
    const lower = activeProvider.toLowerCase()
    const officialProvider = isTrae ? lower === 'trae' || lower === 'openai' : lower === 'openai'
    if (!officialProvider) {
      const providerTable =
        findProviderTable(tomlResolution?.doc, activeProvider) ??
        findProviderTable(mainDoc, activeProvider)
      if (providerTable?.requires_openai_auth === false) return true
      if (isCustomProxyBaseUrl(asNonEmptyString(providerTable?.base_url))) return true
      if (asNonEmptyString(providerTable?.env_key) || asNonEmptyString(providerTable?.experimental_bearer_token)) {
        return true
      }
      if (!isTrae && providerTable?.requires_openai_auth !== true) {
        return true
      }
    }
  }

  if (isCustomProxyBaseUrl(plan.env.OPENAI_BASE_URL)) {
    const lower = activeProvider?.toLowerCase()
    if (!lower || (lower !== 'openai' && lower !== 'trae')) {
      return true
    }
  }

  return false
}

function parseCodexWindow(
  raw: unknown,
  slot: 'primary' | 'secondary',
): RuntimeQuotaWindow | undefined {
  const rec = asRecord(raw)
  if (!rec) return undefined
  const usedPercent = asFiniteNumber(rec.usedPercent ?? rec.used_percent)
  const remainingRaw = asFiniteNumber(rec.remainingPercent ?? rec.remaining_percent)
  const remainingPct =
    usedPercent !== undefined
      ? clampPct(100 - usedPercent)
      : remainingRaw !== undefined
        ? clampPct(remainingRaw)
        : undefined
  if (remainingPct === undefined) return undefined

  const durationMins = asFiniteNumber(rec.windowDurationMins ?? rec.window_duration_mins)
  const classified = classifyWindowByDurationMins(
    durationMins,
    slot === 'primary' ? '主窗口' : '次窗口',
  )
  const resetsAtMs = parseTimestampMs(rec.resetsAt ?? rec.resets_at)

  return {
    id: `${slot}_${classified.kind}`,
    kind: classified.kind,
    label: classified.label,
    remainingPct,
    ...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
  }
}

function parseCodexCredits(raw: unknown): RuntimeSubscriptionQuotaCredits | undefined {
  const rec = asRecord(raw)
  if (!rec) return undefined
  if (rec.unlimited === true) {
    return { unlimited: true }
  }
  if (rec.hasCredits === false) return undefined
  const balance = formatCreditBalance(rec.balance)
  return balance ? { balance } : undefined
}

export function parseCodexRateLimits(
  runtimeId: string,
  accountRead: unknown,
  rateLimitsPayload: unknown,
  nowMs = Date.now(),
): RuntimeQuotaProbeOutcome | undefined {
  const acctRoot = asRecord(accountRead)
  const acct = asRecord(acctRoot?.account)
  const rlRoot = asRecord(rateLimitsPayload)
  if (!rlRoot) return undefined

  const byIdRec = asRecord(rlRoot.rateLimitsByLimitId)
  const entries: Array<{ readonly id: string; readonly rec: Record<string, unknown> }> = []
  if (byIdRec && Object.keys(byIdRec).length > 0) {
    for (const [limitId, rawEntry] of Object.entries(byIdRec)) {
      const rec = asRecord(rawEntry)
      if (rec) entries.push({ id: limitId, rec })
    }
  } else {
    const single = asRecord(rlRoot.rateLimits)
    if (single) {
      entries.push({ id: asNonEmptyString(single.limitId) ?? 'codex', rec: single })
    }
  }

  const groups: RuntimeQuotaGroup[] = []
  let planName: string | undefined
  let credits: RuntimeSubscriptionQuotaCredits | undefined
  const multiGroup = entries.length > 1

  for (const { id, rec } of entries) {
    if (!planName) planName = normalizePlanName(rec.planType)
    if (!credits) credits = parseCodexCredits(rec.credits)

    const windows: RuntimeQuotaWindow[] = []
    const primary = parseCodexWindow(rec.primary, 'primary')
    const secondary = parseCodexWindow(rec.secondary, 'secondary')
    if (primary) windows.push(primary)
    if (secondary) windows.push(secondary)
    if (windows.length === 0) continue

    const rawName = asNonEmptyString(rec.limitName) ?? asNonEmptyString(rec.normalModelSlug)
    const groupName = multiGroup
      ? stripPiiText(rawName ?? (id.toLowerCase() === 'codex' ? '通用额度' : id))
      : rawName && rawName.toLowerCase() !== 'codex'
        ? stripPiiText(rawName)
        : ''
    groups.push({
      id,
      name: groupName,
      windows: sortQuotaWindows(windows),
    })
  }

  if (!planName) {
    planName = normalizePlanName(acct?.planType)
  }
  if (groups.length === 0 && !credits) {
    return undefined
  }

  const wsRouting = asRecord(acctRoot?.workspaceRouting)
  const rawAccountKey =
    asNonEmptyString(rlRoot.accountId) ??
    asNonEmptyString(wsRouting?.chatgptAccountId) ??
    asNonEmptyString(acctRoot?.userId) ??
    asNonEmptyString(acct?.email)
  const accountFingerprint = rawAccountKey
    ? computeAccountFingerprint(runtimeId, rawAccountKey)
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

function parseTraeUsageWindow(
  rec: Record<string, unknown>,
  defaults: {
    readonly id: string
    readonly kind: RuntimeQuotaWindow['kind']
    readonly label: string
  },
): RuntimeQuotaWindow | undefined {
  const usedPct = asFiniteNumber(rec.usage_percent ?? rec.used_percent ?? rec.usedPercent)
  const remPct = asFiniteNumber(rec.remaining_percent ?? rec.remainingPercent)
  const remainingAmount = asFiniteNumber(rec.quota_remaining ?? rec.quotaRemaining ?? rec.remaining)
  const limitAmount = asFiniteNumber(rec.quota_limit ?? rec.quotaLimit ?? rec.limit)

  let remainingPct: number | undefined
  if (usedPct !== undefined) {
    remainingPct = clampPct(100 - usedPct)
  } else if (remPct !== undefined) {
    remainingPct = clampPct(remPct)
  } else if (remainingAmount !== undefined && limitAmount !== undefined && limitAmount > 0) {
    remainingPct = clampPct((remainingAmount / limitAmount) * 100)
  }
  if (remainingPct === undefined && remainingAmount === undefined) {
    return undefined
  }

  const resetsAtMs = parseTimestampMs(
    rec.reset_time ?? rec.resetTime ?? rec.reset_at ?? rec.resetsAt ?? rec.next_reset_time,
  )
  return {
    id: defaults.id,
    kind: defaults.kind,
    label: defaults.label,
    ...(remainingPct !== undefined ? { remainingPct } : {}),
    ...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
    ...(remainingAmount !== undefined ? { remainingAmount } : {}),
    ...(limitAmount !== undefined ? { limitAmount } : {}),
  }
}

export function parseTraeInternalUsage(
  runtimeId: string,
  accountRead: unknown,
  internalUsagePayload: unknown,
  nowMs = Date.now(),
): RuntimeQuotaProbeOutcome | undefined {
  const acctRoot = asRecord(accountRead)
  const acct = asRecord(acctRoot?.account)
  const root = asRecord(internalUsagePayload)
  if (!root) return undefined

  const baseUsageRec = asRecord(root.usage) ?? root
  const groups: RuntimeQuotaGroup[] = []

  const hintText = [
    asNonEmptyString(baseUsageRec.window),
    asNonEmptyString(baseUsageRec.period),
    asNonEmptyString(baseUsageRec.name),
  ]
  const hasExplicitHint = hintText.some(Boolean)
  const classifiedBase = hasExplicitHint
    ? classifyWindowByHint(hintText, '周额度')
    : { kind: 'weekly' as const, label: '周额度' }

  const primaryWindow = parseTraeUsageWindow(baseUsageRec, {
    id: 'base_usage',
    kind: classifiedBase.kind,
    label: classifiedBase.label,
  })
  if (primaryWindow) {
    groups.push({
      id: 'base',
      name: '',
      windows: [primaryWindow],
    })
  }

  const rawDaily = Array.isArray(root.dailyUsage)
    ? root.dailyUsage
    : Array.isArray(root.daily_usage)
      ? root.daily_usage
      : []
  const dailyWindows: RuntimeQuotaWindow[] = []
  for (let i = 0; i < rawDaily.length; i += 1) {
    const entry = asRecord(rawDaily[i])
    if (!entry) continue
    const modelLabel = stripPiiText(
      asNonEmptyString(entry.model_name) ??
        asNonEmptyString(entry.model) ??
        asNonEmptyString(entry.name) ??
        `模型 ${i + 1}`,
    )
    const parsed = parseTraeUsageWindow(entry, {
      id: `daily_${i}_${modelLabel.toLowerCase().replace(/[^a-z0-9_-]+/g, '-')}`,
      kind: 'daily',
      label: `日额度 · ${modelLabel}`,
    })
    if (parsed) dailyWindows.push(parsed)
  }
  if (dailyWindows.length > 0) {
    if (groups.length === 1 && !groups[0]!.name) {
      groups[0] = { ...groups[0]!, name: '基础额度' }
    }
    groups.push({
      id: 'daily_soft_quota',
      name: '每日模型软额度',
      windows: dailyWindows,
    })
  }

  if (groups.length === 0) return undefined

  const planName =
    normalizePlanName(baseUsageRec.plan_name) ??
    normalizePlanName(baseUsageRec.plan_type) ??
    normalizePlanName(root.plan_name) ??
    normalizePlanName(root.planType) ??
    normalizePlanName(acct?.planType)

  const rawAccountKey =
    asNonEmptyString(acct?.userId) ??
    asNonEmptyString(acct?.id) ??
    asNonEmptyString(acctRoot?.userId) ??
    asNonEmptyString(acct?.email)
  const accountFingerprint = rawAccountKey
    ? computeAccountFingerprint(runtimeId, rawAccountKey)
    : undefined

  return {
    status: 'ok',
    ...(accountFingerprint ? { accountFingerprint } : {}),
    ...(planName ? { planName } : {}),
    groups,
    fetchedAtMs: nowMs,
  }
}

export async function probeCodexFamilySubscriptionQuota(
  spec: ExternalRuntimeSpec,
  profile?: ExternalRuntimeProfile,
  options: { readonly signal?: AbortSignal } = {},
  deps: CodexQuotaProbeDeps = {},
): Promise<RuntimeQuotaProbeOutcome | undefined> {
  const now = deps.now ?? Date.now
  const findBinary = deps.findBinary ?? findRunnableBinary
  const probeAccountQuota = deps.probeAccountQuota ?? CodexRuntimeClient.probeAccountQuota

  let plan: ResolvedRuntimeLaunchPlan
  try {
    plan = resolveRuntimeLaunchPlan(spec, profile)
  } catch {
    return undefined
  }

  const tomlResolution = profile
    ? resolveCodexProfileToml(spec, profile, plan.env, false)
    : undefined

  if (isCodexFamilyApiOrProxyMode(spec, profile, plan, tomlResolution)) {
    return undefined
  }

  const binary = findBinary(plan.command, plan.env)
  if (!binary) return undefined

  const isolated = prepareIsolatedCodexProbeEnv(spec, profile, plan, tomlResolution)
  try {
    const probed = await probeAccountQuota({
      cwd: process.cwd(),
      cliBin: binary,
      args: isolated?.args ?? plan.args,
      env: isolated?.env ?? plan.env,
      requestTimeoutMs: CODEX_QUOTA_TIMEOUT_MS,
      ...(options.signal ? { signal: options.signal } : {}),
    })
    if (!probed) return undefined
    if (probed.mode === 'chatgpt') {
      return parseCodexRateLimits(spec.id, probed.accountRead, probed.rateLimits, now())
    }
    return parseTraeInternalUsage(spec.id, probed.accountRead, probed.internalUsage, now())
  } catch (err) {
    if (options.signal?.aborted) throw err
    const message = err instanceof Error ? err.message : String(err)
    if (AUTH_FAILURE_RE.test(message)) {
      return undefined
    }
    // Only surface a degraded error tile if the server already confirmed a subscription
    // account and failed on the quota RPC itself (avoids noise for uninstalled/unauthed CLIs).
    if (
      err instanceof CodexRpcError &&
      (err.method === 'account/rateLimits/read' || err.method === 'model/internalUsage/read')
    ) {
      return {
        status: 'error',
        accountFingerprint: computeAccountFingerprint(
          spec.id,
          profile ? `profile:${profile.id}` : 'default',
        ),
        error: sanitizeQuotaError(err),
        fetchedAtMs: now(),
      }
    }
    return undefined
  } finally {
    isolated?.cleanup()
  }
}
