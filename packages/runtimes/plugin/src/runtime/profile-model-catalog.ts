import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { AcpCatalogSnapshot } from '@workmate/runtime-acp'
import { parseCodexReasoning, type CodexModelInfo } from '@workmate/runtime-codex'
import type { CatalogModelEntry } from '../catalog-adapter.js'
import type { ExternalRuntimeProfile } from '../types.js'
import {
  codexGptFallbackEfforts,
  contextWindowFor,
  isCodexGptModel,
  type ExternalRuntimeSpec,
} from './config.js'
import {
  mergeExtraArgs,
  readAgySettingsFile,
  readClaudeProfileSettingsMeta,
  type CodexProfileTomlResolution,
  type ResolvedRuntimeLaunchPlan,
} from './profile-resolver.js'
import { expandUserPath } from './profile-store.js'
import {
  formatTomlKeySegment,
  formatTomlLiteral,
  parseTomlDocument,
  type TomlValue,
} from './toml-subset.js'

const OFFICIAL_PROVIDER_HOSTS = new Set([
  'api.openai.com',
  'chatgpt.com',
  'api.anthropic.com',
  'generativelanguage.googleapis.com',
  'daily-cloudcode-pa.googleapis.com',
  'cloudcode-pa.googleapis.com',
])

const DEFAULT_PROXY_PROBE_TIMEOUT_MS = 3_000
const DEFAULT_CODEX_PROXY_EFFORTS: readonly string[] = ['low', 'medium', 'high', 'xhigh']

export type ProxyEndpointProtocol = 'openai' | 'anthropic' | 'gemini'

type ModelEfforts = Pick<CatalogModelEntry, 'reasoningEfforts' | 'defaultEffort'>

export interface ProxyDiscoveredModel extends ModelEfforts {
  readonly id: string
  readonly name?: string
}

export interface ProxyEndpointDescriptor {
  readonly baseUrl: string
  readonly protocol: ProxyEndpointProtocol
  readonly token?: string
  readonly apiKey?: string
}

export interface ProxyModelsProbeOptions extends ProxyEndpointDescriptor {
  readonly timeoutMs?: number
  readonly fetchFn?: typeof fetch
}

export interface IsolatedCodexProbeContext {
  readonly env: NodeJS.ProcessEnv
  readonly args: readonly string[]
  readonly cleanup: () => void
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/**
 * Return a normalized base URL (no trailing slash) when `rawUrl` targets a
 * non-official custom HTTP(S) proxy or gateway; returns `undefined` for official
 * vendor hosts or invalid URLs.
 */
export function isCustomProxyBaseUrl(rawUrl?: string): string | undefined {
  const trimmed = rawUrl?.trim()
  if (!trimmed) return undefined
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
  const host = parsed.hostname.toLowerCase()
  if (OFFICIAL_PROVIDER_HOSTS.has(host)) return undefined
  return trimmed.replace(/\/+$/, '')
}

function buildModelsEndpointUrls(baseUrl: string, protocol: ProxyEndpointProtocol): string[] {
  const clean = baseUrl.replace(/\/+$/, '')
  if (protocol === 'gemini') {
    if (/\/v1beta$/i.test(clean)) return [`${clean}/models`]
    if (/\/v1$/i.test(clean)) {
      return [`${clean}/models`, `${clean.slice(0, -3)}/v1beta/models`]
    }
    return [`${clean}/v1/models`, `${clean}/v1beta/models`, `${clean}/models`]
  }
  if (/\/v1$/i.test(clean)) return [`${clean}/models`]
  return [`${clean}/v1/models`, `${clean}/models`]
}

function buildProxyProbeHeaders(options: ProxyEndpointDescriptor): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/json' }
  const token = options.token?.trim()
  const apiKey = options.apiKey?.trim()
  if (options.protocol === 'openai') {
    const bearer = token || apiKey
    if (bearer) headers.Authorization = `Bearer ${bearer}`
    return headers
  }
  if (options.protocol === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01'
    if (apiKey) headers['x-api-key'] = apiKey
    if (token) {
      headers.Authorization = `Bearer ${token}`
      if (!apiKey) headers['x-api-key'] = token
    }
    return headers
  }
  const key = apiKey || token
  if (key) {
    headers['x-goog-api-key'] = key
    headers.Authorization = `Bearer ${key}`
  }
  return headers
}

function parseProxyModelsPayload(
  payload: unknown,
  protocol: ProxyEndpointProtocol,
): ProxyDiscoveredModel[] {
  const root = asRecord(payload)
  if (!root) return []
  const rawList = Array.isArray(root.data)
    ? root.data
    : Array.isArray(root.models)
      ? root.models
      : []
  const seen = new Set<string>()
  const out: ProxyDiscoveredModel[] = []
  for (const item of rawList) {
    const rec = asRecord(item)
    if (!rec) continue
    if (rec.hidden === true || rec.visibility === 'hidden') continue
    const rawId =
      asNonEmptyString(rec.id) ??
      asNonEmptyString(rec.model) ??
      asNonEmptyString(rec.slug) ??
      asNonEmptyString(rec.name)
    if (!rawId) continue
    const id = rawId.replace(/^models\//i, '').trim()
    if (!id) continue
    const key = id.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const rawName =
      asNonEmptyString(rec.display_name) ??
      asNonEmptyString(rec.displayName) ??
      asNonEmptyString(rec.label) ??
      asNonEmptyString(rec.name)
    const cleanName = rawName && rawName !== rawId && rawName !== `models/${id}` ? rawName : undefined
    out.push({
      id,
      ...(cleanName ? { name: cleanName } : {}),
      ...(protocol === 'openai' ? parseCodexReasoning(rec) : {}),
    })
  }
  return out
}

/**
 * Best-effort HTTP probe against a custom proxy's `/v1/models` (or `/v1beta/models`)
 * endpoint. Returns `undefined` when the proxy does not expose a model list or times out.
 */
export async function probeProxyEndpointModels(
  options: ProxyModelsProbeOptions,
): Promise<readonly ProxyDiscoveredModel[] | undefined> {
  const cleanBase = isCustomProxyBaseUrl(options.baseUrl)
  if (!cleanBase) return undefined
  const fetchImpl = options.fetchFn ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') return undefined

  const urls = buildModelsEndpointUrls(cleanBase, options.protocol)
  const headers = buildProxyProbeHeaders(options)
  const totalBudgetMs = Math.max(250, options.timeoutMs ?? DEFAULT_PROXY_PROBE_TIMEOUT_MS)
  const deadline = Date.now() + totalBudgetMs

  for (const url of urls) {
    const remaining = deadline - Date.now()
    if (remaining <= 50) break
    try {
      const response = await fetchImpl(url, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(remaining),
      })
      if (!response.ok) continue
      const payload = (await response.json()) as unknown
      const models = parseProxyModelsPayload(payload, options.protocol)
      if (models.length > 0) return models
    } catch {
      // Non-fatal: proxy may not implement this path or may be temporarily unreachable.
    }
  }
  return undefined
}

export interface AgyProfileCatalogHints {
  readonly customModelIds?: readonly string[]
  readonly proxyEndpoint?: ProxyEndpointDescriptor
}

export function resolveAgyProfileCatalogHints(
  profile: ExternalRuntimeProfile | undefined,
  env: NodeJS.ProcessEnv,
): AgyProfileCatalogHints {
  const customModelIds = profile?.configFile
    ? readAgySettingsFile(expandUserPath(profile.configFile)).customModelIds
    : undefined
  const baseUrl = isCustomProxyBaseUrl(env.GOOGLE_GEMINI_BASE_URL)
  const apiKey = env.GEMINI_API_KEY?.trim() || undefined
  return {
    ...(customModelIds ? { customModelIds } : {}),
    ...(baseUrl
      ? {
          proxyEndpoint: {
            baseUrl,
            protocol: 'gemini' as const,
            ...(apiKey ? { apiKey } : {}),
          },
        }
      : {}),
  }
}

/**
 * Intersect Antigravity ACP's executable model catalog with the models declared by
 * the active custom proxy (`/v1/models` when available, otherwise `settings.json`
 * `customModelsConfig.customModels`). Only models accepted by both the proxy and
 * `agy acp` are kept so users never see ghost built-ins or unselectable custom IDs.
 */
export function reconcileAgyCatalogModels(
  rawModels: readonly CatalogModelEntry[],
  options: {
    readonly proxyModels?: readonly ProxyDiscoveredModel[]
    readonly customModelIds?: readonly string[]
    readonly preferredDefault?: string
    readonly defaultReasoningEffort?: string
  },
): readonly CatalogModelEntry[] {
  const allowedIds =
    options.proxyModels && options.proxyModels.length > 0
      ? options.proxyModels.map((m) => m.id)
      : options.customModelIds && options.customModelIds.length > 0
        ? options.customModelIds
        : undefined
  if (!allowedIds || allowedIds.length === 0 || rawModels.length === 0) {
    return rawModels
  }

  const rawByLower = new Map<string, CatalogModelEntry>()
  for (const model of rawModels) {
    rawByLower.set(model.id.toLowerCase(), model)
  }

  const matched: CatalogModelEntry[] = []
  const seen = new Set<string>()
  for (const candidate of allowedIds) {
    const found = rawByLower.get(candidate.toLowerCase())
    if (!found || seen.has(found.id)) continue
    seen.add(found.id)
    matched.push(found)
  }
  if (matched.length === 0) return rawModels

  const preferredLower = options.preferredDefault?.trim().toLowerCase()
  const preferredEntry = preferredLower
    ? matched.find((m) => m.id.toLowerCase() === preferredLower)
    : undefined
  const existingDefault = matched.find((m) => m.isDefault)
  const defaultId = preferredEntry?.id ?? existingDefault?.id ?? matched[0]!.id

  return matched.map((model) => {
    const isDefault = model.id === defaultId
    const efforts = model.reasoningEfforts
    const defaultEffort =
      isDefault &&
      options.defaultReasoningEffort &&
      (!efforts || efforts.includes(options.defaultReasoningEffort))
        ? options.defaultReasoningEffort
        : model.defaultEffort
    const { isDefault: _prevDefault, ...rest } = model
    return {
      ...rest,
      ...(isDefault ? { isDefault: true } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
    }
  })
}

/**
 * Returns the custom proxy descriptor for a Claude Code profile when the profile
 * points at a non-official `ANTHROPIC_BASE_URL` without declaring its own `modelPicker`.
 */
export function resolveClaudeProxyEndpoint(
  profile: ExternalRuntimeProfile | undefined,
  env: NodeJS.ProcessEnv,
): ProxyEndpointDescriptor | undefined {
  if (!profile) return undefined
  const meta = readClaudeProfileSettingsMeta(profile, env)
  if (meta.hasModelPicker) return undefined
  const baseUrl = isCustomProxyBaseUrl(meta.baseUrl)
  if (!baseUrl) return undefined
  return {
    baseUrl,
    protocol: 'anthropic',
    ...(meta.authToken ? { token: meta.authToken } : {}),
    ...(meta.apiKey ? { apiKey: meta.apiKey } : {}),
  }
}

export function reconcileClaudeProxyCatalogModels(
  snapshot: AcpCatalogSnapshot,
  proxyModels: readonly ProxyDiscoveredModel[],
  plan: ResolvedRuntimeLaunchPlan,
  spec: ExternalRuntimeSpec,
): readonly CatalogModelEntry[] {
  const selectableEfforts = (snapshot.thoughtLevels ?? [])
    .map((t) => t.id)
    .filter((id) => id !== 'default')
  const snapshotById = new Map(snapshot.models.map((m) => [m.id.toLowerCase(), m]))
  const preferredLower = plan.defaultModel?.trim().toLowerCase()
  const hasPreferred = Boolean(
    preferredLower && proxyModels.some((m) => m.id.toLowerCase() === preferredLower),
  )

  return proxyModels.map((model, idx) => {
    const live = snapshotById.get(model.id.toLowerCase())
    const isDefault = hasPreferred ? model.id.toLowerCase() === preferredLower : idx === 0
    const contextWindow = contextWindowFor(spec, model.id)
    const efforts = live?.thoughtLevels?.map((t) => t.id) ?? (selectableEfforts.length > 0 ? selectableEfforts : undefined)
    const defaultEffort =
      isDefault &&
      plan.defaultReasoningEffort &&
      (!efforts || efforts.includes(plan.defaultReasoningEffort))
        ? plan.defaultReasoningEffort
        : live?.defaultThoughtLevel
    return {
      id: model.id,
      name: model.name ?? live?.name ?? model.id,
      ...(contextWindow ? { contextWindow } : {}),
      ...(isDefault ? { isDefault: true } : {}),
      ...(efforts !== undefined ? { reasoningEfforts: efforts } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
    }
  })
}

function readMainTomlDoc(mainConfigPath: string): Record<string, unknown> | undefined {
  if (!existsSync(mainConfigPath)) return undefined
  try {
    return parseTomlDocument(readFileSync(mainConfigPath, 'utf8'))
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

/**
 * Resolve a custom non-official proxy endpoint for Codex/TRAE profiles when the
 * profile does not declare its own explicit `model_catalog_json`.
 */
export function resolveCodexProxyEndpoint(
  profile: ExternalRuntimeProfile | undefined,
  env: NodeJS.ProcessEnv,
  tomlResolution: CodexProfileTomlResolution | undefined,
): ProxyEndpointDescriptor | undefined {
  if (!profile) return undefined
  if (asNonEmptyString(tomlResolution?.doc.model_catalog_json)) return undefined

  const activeProvider = asNonEmptyString(tomlResolution?.doc.model_provider)
  if (activeProvider) {
    const providerTable =
      findProviderTable(tomlResolution?.doc, activeProvider) ??
      (tomlResolution
        ? findProviderTable(readMainTomlDoc(tomlResolution.mainConfigPath), activeProvider)
        : undefined)
    const baseUrl = isCustomProxyBaseUrl(asNonEmptyString(providerTable?.base_url))
    if (baseUrl) {
      const envKey = asNonEmptyString(providerTable?.env_key)
      const token =
        asNonEmptyString(providerTable?.experimental_bearer_token) ??
        (envKey ? asNonEmptyString(env[envKey]) : undefined) ??
        asNonEmptyString(env.OPENAI_API_KEY)
      return {
        baseUrl,
        protocol: 'openai',
        ...(token ? { token } : {}),
      }
    }
    if (activeProvider.toLowerCase() !== 'openai') return undefined
  }

  const envBaseUrl = isCustomProxyBaseUrl(env.OPENAI_BASE_URL)
  if (!envBaseUrl) return undefined
  const apiKey = asNonEmptyString(env.OPENAI_API_KEY)
  return {
    baseUrl: envBaseUrl,
    protocol: 'openai',
    ...(apiKey ? { token: apiKey } : {}),
  }
}

function serializeProviderTableToml(
  providerName: string,
  table: Record<string, unknown>,
): string {
  const lines = [`[model_providers.${formatTomlKeySegment(providerName)}]`]
  for (const [k, v] of Object.entries(table)) {
    if (v === undefined || v === null) continue
    lines.push(`${formatTomlKeySegment(k)} = ${formatTomlLiteral(v as TomlValue)}`)
  }
  return `${lines.join('\n')}\n`
}

function stripTopLevelModelCatalogJson(source: string): string {
  const lines = source.split(/\r?\n/)
  let inRootTable = true
  const kept: string[] = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (/^\[/.test(trimmed)) {
      inRootTable = false
    }
    if (inRootTable && /^model_catalog_json\s*=/.test(trimmed)) {
      continue
    }
    kept.push(line)
  }
  return `${kept.join('\n')}\n`
}

function symlinkIfExists(srcPath: string, dstPath: string): void {
  if (!existsSync(srcPath) || existsSync(dstPath)) return
  try {
    symlinkSync(srcPath, dstPath)
  } catch {
    // Non-fatal: probing still succeeds for auth-free or env-keyed profiles.
  }
}

/**
 * Prepare a temporary isolated `CODEX_HOME` / `TRAE_HOME` for probing standalone
 * or provider-overriding profile configs so host top-level settings (especially
 * `model_catalog_json`) never pollute the profile's `model/list` response.
 */
export function prepareIsolatedCodexProbeEnv(
  spec: ExternalRuntimeSpec,
  profile: ExternalRuntimeProfile | undefined,
  plan: ResolvedRuntimeLaunchPlan,
  tomlResolution: CodexProfileTomlResolution | undefined,
): IsolatedCodexProbeContext | undefined {
  if (!profile || !tomlResolution) return undefined
  const isTrae = spec.id === 'trae'
  const homeEnvKey = isTrae ? 'TRAE_HOME' : 'CODEX_HOME'
  const mainConfigFile = isTrae ? 'traecli.toml' : 'config.toml'
  if (profile.env?.[homeEnvKey]?.trim()) return undefined

  if (tomlResolution.source === 'standalone') {
    const tmpHome = mkdtempSync(join(tmpdir(), `workmate-probe-${spec.id}-`))
    try {
      let configContent = readFileSync(tomlResolution.filePath, 'utf8')
      const activeProvider = asNonEmptyString(tomlResolution.doc.model_provider)
      if (activeProvider && !findProviderTable(tomlResolution.doc, activeProvider)) {
        const hostProvider = findProviderTable(
          readMainTomlDoc(tomlResolution.mainConfigPath),
          activeProvider,
        )
        if (hostProvider) {
          configContent = `${configContent.trimEnd()}\n\n${serializeProviderTableToml(activeProvider, hostProvider)}`
        }
      }
      writeFileSync(join(tmpHome, mainConfigFile), configContent, { mode: 0o600 })
      symlinkIfExists(join(tomlResolution.homeDir, 'auth.json'), join(tmpHome, 'auth.json'))

      let probeArgs =
        profile.argsMode === 'replace'
          ? [...plan.args]
          : mergeExtraArgs(spec.args, profile.args, profile.argsMode ?? 'append')
      const rawCatalogJson = asNonEmptyString(tomlResolution.doc.model_catalog_json)
      if (rawCatalogJson && !isAbsolute(rawCatalogJson)) {
        const resolvedCatalog = resolve(dirname(tomlResolution.filePath), rawCatalogJson)
        probeArgs = [...probeArgs, '-c', `model_catalog_json=${formatTomlLiteral(resolvedCatalog)}`]
      }
      return {
        env: { ...plan.env, [homeEnvKey]: tmpHome },
        args: probeArgs,
        cleanup: () => rmSync(tmpHome, { recursive: true, force: true }),
      }
    } catch {
      rmSync(tmpHome, { recursive: true, force: true })
      return undefined
    }
  }

  // `[profiles.<name>]` section inside main config.toml: strip top-level `model_catalog_json`
  // when the section switches to a different `model_provider` without declaring its own catalog.
  if (tomlResolution.source === 'section' && !asNonEmptyString(tomlResolution.doc.model_catalog_json)) {
    const mainDoc = readMainTomlDoc(tomlResolution.mainConfigPath)
    const hostCatalog = asNonEmptyString(mainDoc?.model_catalog_json)
    const hostProvider = asNonEmptyString(mainDoc?.model_provider)
    const sectionProvider = asNonEmptyString(tomlResolution.doc.model_provider)
    if (!hostCatalog || !sectionProvider || sectionProvider === hostProvider) return undefined

    const tmpHome = mkdtempSync(join(tmpdir(), `workmate-probe-${spec.id}-`))
    try {
      const stripped = stripTopLevelModelCatalogJson(
        readFileSync(tomlResolution.mainConfigPath, 'utf8'),
      )
      writeFileSync(join(tmpHome, mainConfigFile), stripped, { mode: 0o600 })
      symlinkIfExists(join(tomlResolution.homeDir, 'auth.json'), join(tmpHome, 'auth.json'))
      return {
        env: { ...plan.env, [homeEnvKey]: tmpHome },
        args: plan.args,
        cleanup: () => rmSync(tmpHome, { recursive: true, force: true }),
      }
    } catch {
      rmSync(tmpHome, { recursive: true, force: true })
      return undefined
    }
  }

  return undefined
}

export function resolveCodexModelEfforts(
  spec: ExternalRuntimeSpec,
  native: CodexModelInfo | undefined,
  preferred: string | undefined,
  gateway?: { model: ProxyDiscoveredModel; fallback?: CatalogModelEntry },
): ModelEfforts {
  const modelId = gateway?.model.id ?? native?.id ?? ''
  const isGpt = isCodexGptModel(spec.id, modelId)
  const proxy = isGpt ? gateway?.model : undefined
  const declared =
    native && (native.reasoningEffortsDeclared || native.supportedReasoningEfforts.length > 0)
      ? native.supportedReasoningEfforts
      : undefined
  // A gateway can restrict a model even when the local CLI advertises more levels.
  const reasoningEfforts =
    proxy?.reasoningEfforts ??
    declared ??
    (isGpt ? codexGptFallbackEfforts(modelId) : gateway?.fallback?.reasoningEfforts) ??
    (gateway ? DEFAULT_CODEX_PROXY_EFFORTS : undefined)
  if (!reasoningEfforts) return {}
  if (!reasoningEfforts.length) return { reasoningEfforts }

  const offlineDefault = gateway
    ? gateway.fallback?.defaultEffort
    : isGpt && !declared
      ? spec.fallbackModels.find((m) => m.id.toLowerCase() === modelId.toLowerCase())?.defaultEffort
      : undefined
  const defaultEffort = [
    preferred,
    proxy?.defaultEffort,
    native?.defaultReasoningEffort,
    offlineDefault,
    gateway ? 'medium' : undefined,
  ].find((id) => id && reasoningEfforts.includes(id)) ?? reasoningEfforts[0]
  return { reasoningEfforts, defaultEffort }
}

/**
 * Build the authoritative Codex/TRAE model list from a custom proxy's `/v1/models`
 * response while enriching known model IDs with effort/context metadata from the
 * isolated CLI probe or static fallback specs.
 */
export function reconcileCodexProxyCatalogModels(
  proxyModels: readonly ProxyDiscoveredModel[],
  nativeModels: readonly CodexModelInfo[],
  plan: ResolvedRuntimeLaunchPlan,
  spec: ExternalRuntimeSpec,
): readonly CatalogModelEntry[] {
  const nativeByLower = new Map(nativeModels.map((m) => [m.id.toLowerCase(), m]))
  const fallbackByLower = new Map(spec.fallbackModels.map((m) => [m.id.toLowerCase(), m]))
  const preferredLower = plan.defaultModel?.trim().toLowerCase()
  const hasPreferred = Boolean(
    preferredLower && proxyModels.some((m) => m.id.toLowerCase() === preferredLower),
  )

  return proxyModels.map((model, idx) => {
    const key = model.id.toLowerCase()
    const native = nativeByLower.get(key)
    const fallback = fallbackByLower.get(key)
    const isDefault = hasPreferred ? key === preferredLower : idx === 0
    const contextWindow = native?.contextWindow ?? contextWindowFor(spec, model.id)
    const preferred = isDefault ? plan.defaultReasoningEffort : undefined

    return {
      id: model.id,
      name: model.name ?? native?.name ?? fallback?.name ?? model.id,
      ...(contextWindow ? { contextWindow } : {}),
      ...(isDefault ? { isDefault: true } : {}),
      ...resolveCodexModelEfforts(spec, native, preferred, { model, fallback }),
    }
  })
}
