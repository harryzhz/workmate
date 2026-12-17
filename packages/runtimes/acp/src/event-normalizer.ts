import {
  asNumber,
  asRecord,
  asString,
  safeJson,
  type JsonRecord,
} from '@workmate/runtime-shared-stdio'
import {
  processAcpToolSessionUpdate,
  resolveAcpPermissionToolName,
} from './tool-mapper.js'
import type {
  AcpActiveToolCall,
  AcpAgentCapabilities,
  AcpAuthMethod,
  AcpAuthStatusSnapshot,
  AcpAvailableCommand,
  AcpCatalogSnapshot,
  AcpInitializeResult,
  AcpModeInfo,
  AcpModelInfo,
  AcpPermissionOption,
  AcpPermissionRequest,
  AcpQuotaMeter,
  AcpQuotaPool,
  AcpQuotaSnapshot,
  AcpSteeringMode,
  AcpThoughtLevelInfo,
  AcpTokenUsage,
  AcpTurnEvent,
} from './types.js'

export function extractAcpPromptUsage(usageRaw: unknown): AcpTokenUsage | undefined {
  const u = asRecord(usageRaw)
  if (!u) return undefined
  const inputTokens = asNumber(u.inputTokens)
  const outputTokens = asNumber(u.outputTokens)
  if (inputTokens === undefined || outputTokens === undefined) return undefined
  const totalTokens = asNumber(u.totalTokens)
  const cacheReadTokens =
    asNumber(u.cachedReadTokens) ??
    asNumber(u.cachedInputTokens) ??
    asNumber(u.cacheReadInputTokens) ??
    asNumber(u.cacheReadTokens)
  const cacheWriteTokens =
    asNumber(u.cachedWriteTokens) ??
    asNumber(u.cacheCreationInputTokens) ??
    asNumber(u.cacheWriteTokens)
  const reasoningTokens =
    asNumber(u.thoughtTokens) ??
    asNumber(u.reasoningOutputTokens) ??
    asNumber(u.reasoningTokens)
  return {
    inputTokens,
    outputTokens,
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  }
}

/**
 * Extracts turn-level token usage from a full `session/prompt` response.
 * Prefers `_meta.quota.model_usage` (which aggregates main + subagent/teammate
 * model usage in runtimes like Claude Code ACP where top-level `usage` only
 * reports the coordinator's tokens) and falls back to top-level `result.usage`.
 * Supports both array-shaped (`[{ model, token_count }]`) and record-shaped
 * (`{ [model]: usage }`) `model_usage` payloads.
 */
export function extractAcpPromptUsageFromResult(result: unknown): AcpTokenUsage | undefined {
  const root = asRecord(result)
  if (!root) return undefined

  const meta = asRecord(root._meta)
  const quota = asRecord(meta?.quota)
  const rawModelUsage = quota?.model_usage
  const rawEntries: readonly unknown[] | undefined = Array.isArray(rawModelUsage)
    ? rawModelUsage
    : asRecord(rawModelUsage)
      ? Object.values(rawModelUsage as Record<string, unknown>)
      : undefined
  if (rawEntries) {
    let validEntries = 0
    let inputTokens = 0
    let outputTokens = 0
    let cacheReadTokens = 0
    let cacheWriteTokens = 0
    let reasoningTokens = 0
    let hasCacheRead = false
    let hasCacheWrite = false

    for (const rawEntry of rawEntries) {
      const wrapper = asRecord(rawEntry)
      if (!wrapper) continue
      const entry = asRecord(wrapper.token_count) ?? asRecord(wrapper.usage) ?? wrapper
      const input = asNumber(entry.inputTokens)
      const output = asNumber(entry.outputTokens)
      const cacheRead =
        asNumber(entry.cachedInputTokens) ??
        asNumber(entry.cacheReadInputTokens) ??
        asNumber(entry.cachedReadTokens) ??
        asNumber(entry.cacheReadTokens)
      const cacheWrite =
        asNumber(entry.cachedWriteTokens) ??
        asNumber(entry.cacheCreationInputTokens) ??
        asNumber(entry.cacheWriteTokens)
      const reasoning =
        asNumber(entry.reasoningOutputTokens) ??
        asNumber(entry.thoughtTokens) ??
        asNumber(entry.reasoningTokens)
      if (
        input === undefined &&
        output === undefined &&
        cacheRead === undefined &&
        cacheWrite === undefined
      ) {
        continue
      }
      validEntries += 1
      inputTokens += Math.max(0, input ?? 0)
      outputTokens += Math.max(0, output ?? 0)
      if (cacheRead !== undefined) {
        hasCacheRead = true
        cacheReadTokens += Math.max(0, cacheRead)
      }
      if (cacheWrite !== undefined) {
        hasCacheWrite = true
        cacheWriteTokens += Math.max(0, cacheWrite)
      }
      if (reasoning !== undefined && reasoning > 0) {
        reasoningTokens += reasoning
      }
    }

    if (validEntries > 0) {
      const totalTokens =
        inputTokens +
        outputTokens +
        (hasCacheRead ? cacheReadTokens : 0) +
        (hasCacheWrite ? cacheWriteTokens : 0)
      const aggregated: AcpTokenUsage = {
        inputTokens,
        outputTokens,
        totalTokens,
        ...(hasCacheRead ? { cacheReadTokens } : {}),
        ...(hasCacheWrite ? { cacheWriteTokens } : {}),
        ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
      }
      if (totalTokens > 0) {
        return aggregated
      }
      const fallback = extractAcpPromptUsage(root.usage)
      if (fallback && (fallback.inputTokens > 0 || fallback.outputTokens > 0)) {
        return fallback
      }
      return aggregated
    }
  }

  return extractAcpPromptUsage(root.usage)
}

export function parseAcpAvailableCommands(rawCommands: unknown): readonly AcpAvailableCommand[] {
  if (!Array.isArray(rawCommands)) return []
  const commands: AcpAvailableCommand[] = []
  const seen = new Set<string>()
  for (const raw of rawCommands) {
    const rec = asRecord(raw)
    const name = asString(rec?.name)?.trim()
    if (!rec || !name || seen.has(name)) continue
    seen.add(name)
    const description = asString(rec.description)?.trim()
    const inputRec = asRecord(rec.input)
    const inputHint = asString(inputRec?.hint)?.trim() ?? asString(rec.inputHint)?.trim()
    commands.push({
      name,
      ...(description ? { description } : {}),
      ...(inputHint ? { inputHint } : {}),
    })
  }
  return commands
}

function estimateAcpUsageTotal(u: AcpTokenUsage): number {
  return (
    Math.max(0, u.inputTokens) +
    Math.max(0, u.outputTokens) +
    Math.max(0, u.cacheReadTokens ?? 0) +
    Math.max(0, u.cacheWriteTokens ?? 0)
  )
}

export function addAcpTokenUsage(
  a: AcpTokenUsage | undefined,
  b: AcpTokenUsage | undefined,
): AcpTokenUsage | undefined {
  if (!a) return b
  if (!b) return a

  const hasTotal = a.totalTokens !== undefined || b.totalTokens !== undefined
  const totalTokens = hasTotal
    ? (a.totalTokens ?? estimateAcpUsageTotal(a)) + (b.totalTokens ?? estimateAcpUsageTotal(b))
    : undefined
  const hasCacheRead = a.cacheReadTokens !== undefined || b.cacheReadTokens !== undefined
  const cacheReadTokens = hasCacheRead ? (a.cacheReadTokens ?? 0) + (b.cacheReadTokens ?? 0) : undefined
  const hasCacheWrite = a.cacheWriteTokens !== undefined || b.cacheWriteTokens !== undefined
  const cacheWriteTokens = hasCacheWrite
    ? (a.cacheWriteTokens ?? 0) + (b.cacheWriteTokens ?? 0)
    : undefined
  const hasReasoning = a.reasoningTokens !== undefined || b.reasoningTokens !== undefined
  const reasoningTokens = hasReasoning ? (a.reasoningTokens ?? 0) + (b.reasoningTokens ?? 0) : undefined
  const contextUsed = b.contextUsed ?? a.contextUsed
  const contextSize = b.contextSize ?? a.contextSize

  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(contextUsed !== undefined ? { contextUsed } : {}),
    ...(contextSize !== undefined ? { contextSize } : {}),
  }
}

function isCapabilityEnabled(value: unknown): boolean {
  return value !== undefined && value !== null && value !== false
}

export function parseAcpInitializeResult(result: unknown): AcpInitializeResult {
  const root = asRecord(result) ?? {}
  const caps = asRecord(root.agentCapabilities) ?? {}
  const sessionCaps = asRecord(caps.sessionCapabilities)
  const promptCaps = asRecord(caps.promptCapabilities)
  const authCaps = asRecord(caps.auth)
  const resume: AcpAgentCapabilities['resume'] = !sessionCaps
    ? 'unknown'
    : isCapabilityEnabled(sessionCaps.resume)
      ? 'supported'
      : 'unsupported'

  const closeSession = Boolean(sessionCaps && isCapabilityEnabled(sessionCaps.close))
  const sessionOptions = Boolean(sessionCaps && isCapabilityEnabled(sessionCaps.options))
  const setTitle = Boolean(sessionCaps && isCapabilityEnabled(sessionCaps.title))
  const authStatus = Boolean(authCaps && isCapabilityEnabled(authCaps.status))
  const quota = isCapabilityEnabled(caps.quota)

  const capsMeta = asRecord(caps._meta)
  const agyMeta = asRecord(capsMeta?.antigravity)
  const agySystemPrompt = asRecord(agyMeta?.systemPrompt)

  let systemPrompt: NonNullable<AcpAgentCapabilities['systemPrompt']> = 'none'
  if (sessionCaps && isCapabilityEnabled(sessionCaps.systemPrompt)) {
    const sysPromptRec = asRecord(sessionCaps.systemPrompt)
    const sysPromptMode = asRecord(sysPromptRec?.mode)
    systemPrompt =
      isCapabilityEnabled(sysPromptMode?.override) || isCapabilityEnabled(sysPromptRec?.override)
        ? 'override'
        : 'append'
  } else if (agySystemPrompt?.append === true) {
    systemPrompt = 'agy-meta-append'
  }

  const authMethods: AcpAuthMethod[] = []
  for (const raw of Array.isArray(root.authMethods) ? root.authMethods : []) {
    const m = asRecord(raw)
    const id = asString(m?.methodId) ?? asString(m?.id)
    if (!m || !id) continue
    authMethods.push({
      id,
      name: asString(m.name) ?? id,
      ...(asString(m.description) ? { description: asString(m.description) } : {}),
    })
  }

  const info = asRecord(root.agentInfo)
  const protocolVersion = asNumber(root.protocolVersion)
  const rootMeta = asRecord(root._meta)
  const steeringMeta = asRecord(rootMeta?.steering)
  const steering: AcpSteeringMode =
    steeringMeta?.supported === true
      ? 'extension'
      : agyMeta
        ? 'concurrent_prompt'
        : 'none'

  return {
    ...(protocolVersion !== undefined ? { protocolVersion } : {}),
    agentCapabilities: {
      loadSession: caps.loadSession === true,
      resume,
      promptImage: promptCaps?.image === true,
      ...(closeSession ? { closeSession: true } : {}),
      ...(steering !== 'none' ? { steering } : {}),
      ...(sessionOptions ? { sessionOptions: true } : {}),
      ...(systemPrompt !== 'none' ? { systemPrompt } : {}),
      ...(setTitle ? { setTitle: true } : {}),
      ...(authStatus ? { authStatus: true } : {}),
      ...(quota ? { quota: true } : {}),
    },
    authMethods,
    ...(info ? { agentInfo: { name: asString(info.name), version: asString(info.version) } } : {}),
    raw: result,
  }
}

export function parseAcpAuthStatus(result: unknown): AcpAuthStatusSnapshot | undefined {
  const root = asRecord(result)
  if (!root) return undefined
  const state = asString(root.state) ?? asString(root.status)
  if (!state) return undefined
  const methodId = asString(root.methodId) ?? asString(root.authMethodId)
  const message = asString(root.message) ?? asString(root.reason)
  return {
    state,
    ...(methodId ? { methodId } : {}),
    ...(message ? { message } : {}),
    raw: result,
  }
}

export function parseAcpQuotaSnapshot(result: unknown): AcpQuotaSnapshot | undefined {
  const root = asRecord(result)
  if (!root || !Array.isArray(root.pools)) return undefined
  const pools: AcpQuotaPool[] = []
  for (const rawPool of root.pools) {
    const pool = asRecord(rawPool)
    if (!pool) continue
    const id = asString(pool.poolId) ?? asString(pool.id)
    if (!id) continue
    const meters: AcpQuotaMeter[] = []
    for (const rawMeter of Array.isArray(pool.meters) ? pool.meters : []) {
      const m = asRecord(rawMeter)
      if (!m) continue
      const meterId = asString(m.meterId) ?? asString(m.id)
      if (!meterId) continue
      const name = asString(m.name)
      const kind = asString(m.kind)
      const unit = asString(m.unit)
      const used = asNumber(m.used)
      const limit = asNumber(m.limit)
      const remaining = asNumber(m.remaining)
      const utilization = asNumber(m.utilization)
      const resetsAt = asString(m.resetsAt)
      const windowSeconds = asNumber(m.windowSeconds)
      const exceeded = typeof m.exceeded === 'boolean' ? m.exceeded : undefined
      meters.push({
        id: meterId,
        ...(name ? { name } : {}),
        ...(kind ? { kind } : {}),
        ...(unit ? { unit } : {}),
        ...(used !== undefined ? { used } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(remaining !== undefined ? { remaining } : {}),
        ...(utilization !== undefined ? { utilization } : {}),
        ...(resetsAt ? { resetsAt } : {}),
        ...(windowSeconds !== undefined ? { windowSeconds } : {}),
        ...(exceeded !== undefined ? { exceeded } : {}),
      })
    }
    const name = asString(pool.name)
    const status = asString(pool.status)
    const url = asString(pool.url)
    pools.push({
      id,
      ...(name ? { name } : {}),
      ...(status ? { status } : {}),
      ...(url ? { url } : {}),
      meters,
    })
  }
  return { pools, raw: result }
}

function parseInfoList(raw: unknown, idKeys: readonly string[]): AcpModelInfo[] {
  const out: AcpModelInfo[] = []
  for (const entry of Array.isArray(raw) ? raw : []) {
    const m = asRecord(entry)
    if (!m) continue
    const id = idKeys.map((key) => asString(m[key])).find((v) => v !== undefined)
    if (!id) continue
    out.push({
      id,
      name: asString(m.name) ?? id,
      ...(asString(m.description) ? { description: asString(m.description) } : {}),
    })
  }
  return out
}

/** Flatten `select` config option values; ACP allows grouped (`{ group, options }`) entries. */
function flattenSelectOptions(raw: unknown): unknown[] {
  return (Array.isArray(raw) ? raw : []).flatMap((entry) => {
    const rec = asRecord(entry)
    return rec && Array.isArray(rec.options) ? rec.options : [entry]
  })
}

interface SelectConfigOption {
  readonly id: string
  readonly currentValue?: string
  readonly values: readonly AcpModelInfo[]
}

function findSelectConfigOption(root: JsonRecord, category: string): SelectConfigOption | undefined {
  for (const entry of Array.isArray(root.configOptions) ? root.configOptions : []) {
    const opt = asRecord(entry)
    const id = asString(opt?.configId) ?? asString(opt?.id)
    if (!opt || !id || opt.category !== category || opt.type !== 'select') continue
    const currentValue = asString(opt.currentValue)
    return {
      id,
      ...(currentValue ? { currentValue } : {}),
      values: parseInfoList(flattenSelectOptions(opt.options), ['value']),
    }
  }
  return undefined
}

const CANONICAL_THOUGHT_LEVELS: readonly AcpThoughtLevelInfo[] = [
  { id: 'none', name: 'None' },
  { id: 'minimal', name: 'Minimal' },
  { id: 'low', name: 'Low' },
  { id: 'medium', name: 'Medium' },
  { id: 'high', name: 'High' },
  { id: 'xhigh', name: 'XHigh' },
  { id: 'max', name: 'Max' },
  { id: 'ultra', name: 'Ultra' },
]

/**
 * Merge canonical thought levels with any extra levels advertised by the agent's
 * active model. `configOptions[category="thought_level"]` only reflects the
 * currently selected model (e.g. a model supporting only `low`/`high`), so it
 * must never restrict the candidate set used to probe per-model legacy slugs.
 */
function buildCandidateThoughtLevels(
  selectableThoughtLevels: readonly AcpThoughtLevelInfo[],
): readonly AcpThoughtLevelInfo[] {
  const liveById = new Map<string, AcpThoughtLevelInfo>()
  for (const lvl of selectableThoughtLevels) {
    liveById.set(lvl.id.toLowerCase(), lvl)
  }
  const merged: AcpThoughtLevelInfo[] = []
  const seen = new Set<string>()
  for (const canonical of CANONICAL_THOUGHT_LEVELS) {
    const live = liveById.get(canonical.id)
    merged.push(live ? { id: canonical.id, name: live.name } : canonical)
    seen.add(canonical.id)
  }
  for (const lvl of selectableThoughtLevels) {
    const key = lvl.id.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(lvl)
  }
  return merged
}

/**
 * Read models/modes/thoughtLevels from a session/new|load|resume|set_config_option result.
 * Prefers structured `configOptions` (`category: "model"` + `category: "thought_level"`) when
 * present so runtimes like Antigravity expose base models + per-model thinking effort instead
 * of pre-multiplied `(Low)/(Medium)/(High)/(XHigh)` entries.
 */
export function parseAcpCatalog(sessionResult: unknown): AcpCatalogSnapshot {
  const root = asRecord(sessionResult) ?? {}
  const modelsNode = asRecord(root.models)
  const modesNode = asRecord(root.modes)
  const modelOption = findSelectConfigOption(root, 'model')
  const modeOption = findSelectConfigOption(root, 'mode')
  const thoughtOption = findSelectConfigOption(root, 'thought_level')

  const legacyFlatModels = modelsNode
    ? parseInfoList(modelsNode.availableModels, ['modelId', 'id'])
    : []
  const legacyCurrentModelId = asString(modelsNode?.currentModelId)

  const rawThoughtLevels: AcpThoughtLevelInfo[] = (thoughtOption?.values ?? []).map((v) => ({
    id: v.id,
    name: v.name,
  }))
  const selectableThoughtLevels = rawThoughtLevels.filter((lvl) => lvl.id !== 'default')

  let models: readonly AcpModelInfo[]
  if (modelOption && modelOption.values.length > 0) {
    const legacyIds = new Set(legacyFlatModels.map((m) => m.id))
    const baseModelIds = new Set(modelOption.values.map((m) => m.id))
    const candidateLevels = buildCandidateThoughtLevels(selectableThoughtLevels)
    const hasPreMultipliedLegacy =
      legacyIds.size > 0 &&
      modelOption.values.some((base) =>
        candidateLevels.some((lvl) => {
          const combinedId = `${base.id}-${lvl.id}`
          return legacyIds.has(combinedId) && !baseModelIds.has(combinedId)
        }),
      )

    models = modelOption.values.map((base) => {
      if (hasPreMultipliedLegacy) {
        const supported = candidateLevels.filter((lvl) => {
          const combinedId = `${base.id}-${lvl.id}`
          return legacyIds.has(combinedId) && !baseModelIds.has(combinedId)
        })
        let defaultThoughtLevel: string | undefined
        if (supported.length > 0) {
          if (legacyCurrentModelId?.startsWith(`${base.id}-`)) {
            const suffix = legacyCurrentModelId.slice(base.id.length + 1)
            if (supported.some((s) => s.id === suffix)) defaultThoughtLevel = suffix
          }
          if (!defaultThoughtLevel) {
            const firstLegacy = legacyFlatModels.find((lm) =>
              supported.some((s) => lm.id === `${base.id}-${s.id}`),
            )
            if (firstLegacy) {
              defaultThoughtLevel = firstLegacy.id.slice(base.id.length + 1)
            }
          }
          defaultThoughtLevel ??= supported[0]?.id
        }
        return {
          ...base,
          thoughtLevels: supported,
          ...(defaultThoughtLevel ? { defaultThoughtLevel } : {}),
        }
      }

      if (selectableThoughtLevels.length > 0) {
        const defaultThoughtLevel =
          thoughtOption?.currentValue && thoughtOption.currentValue !== 'default'
            ? thoughtOption.currentValue
            : undefined
        return {
          ...base,
          thoughtLevels: selectableThoughtLevels,
          ...(defaultThoughtLevel ? { defaultThoughtLevel } : {}),
        }
      }

      return base
    })
  } else {
    models = legacyFlatModels
  }

  const modes: readonly AcpModeInfo[] =
    modeOption && modeOption.values.length > 0
      ? modeOption.values
      : modesNode
        ? parseInfoList(modesNode.availableModes, ['id'])
        : (modeOption?.values ?? [])
  const currentModelId = modelOption?.currentValue ?? legacyCurrentModelId
  const currentModeId = modeOption?.currentValue ?? asString(modesNode?.currentModeId)
  const currentThoughtLevel = thoughtOption?.currentValue

  return {
    models,
    modes,
    ...(rawThoughtLevels.length > 0 ? { thoughtLevels: rawThoughtLevels } : {}),
    ...(currentModelId ? { currentModelId } : {}),
    ...(currentModeId ? { currentModeId } : {}),
    ...(currentThoughtLevel ? { currentThoughtLevel } : {}),
    ...(modelOption ? { modelConfigOptionId: modelOption.id } : {}),
    ...(thoughtOption ? { thoughtConfigOptionId: thoughtOption.id } : {}),
    ...(modeOption ? { modeConfigOptionId: modeOption.id } : {}),
  }
}

export function extractAcpSessionUpdateMeta(params: unknown): {
  readonly sessionId?: string
  readonly updateKind?: string
} {
  const root = asRecord(params)
  const sessionId = asString(root?.sessionId)
  const update = asRecord(root?.update)
  const updateKind = asString(update?.sessionUpdate)
  return {
    ...(sessionId ? { sessionId } : {}),
    ...(updateKind ? { updateKind } : {}),
  }
}

export function normalizeAcpSessionUpdate(
  params: unknown,
  activeTools: Map<string, AcpActiveToolCall>,
): readonly AcpTurnEvent[] {
  const root = asRecord(params)
  const update = asRecord(root?.update)
  if (!update) return []
  const kind = asString(update.sessionUpdate)
  if (!kind) return []

  if (kind === 'agent_message_chunk') {
    const content = asRecord(update.content)
    const text = content?.type === 'text' ? asString(content.text) : undefined
    return text ? [{ type: 'text-delta', text }] : []
  }

  if (kind === 'agent_thought_chunk') {
    const content = asRecord(update.content)
    const text = content?.type === 'text' ? asString(content.text) : undefined
    return text ? [{ type: 'reasoning-delta', text }] : []
  }

  if (kind === 'tool_call' || kind === 'tool_call_update') {
    return processAcpToolSessionUpdate(kind, update, activeTools)
  }

  if (kind === 'usage_update') {
    const used = asNumber(update.used)
    const size = asNumber(update.size)
    if (used === undefined) return []
    return [
      {
        type: 'context-usage',
        used,
        ...(size !== undefined ? { size } : {}),
      },
    ]
  }

  if (kind === 'session_info_update') {
    const title = asString(update.title)
    return title ? [{ type: 'title', title }] : []
  }

  return []
}

export function normalizeAcpPermissionRequest(params: unknown): AcpPermissionRequest {
  const root = asRecord(params) ?? {}
  const subject = asRecord(root.subject)
  const toolCall = asRecord(subject?.toolCall) ?? asRecord(root.toolCall)
  const callId = asString(toolCall?.toolCallId) ?? asString(root.toolCallId)
  const toolName = resolveAcpPermissionToolName(toolCall)
  const reason =
    asString(root.title) ?? asString(toolCall?.title) ?? `Agent requests permission to run ${toolName}`

  const rawOptions = Array.isArray(root.options) ? root.options : []
  const options: AcpPermissionOption[] = []
  for (const raw of rawOptions) {
    const opt = asRecord(raw)
    if (!opt) continue
    const optionId = asString(opt.optionId)
    if (!optionId) continue
    options.push({
      optionId,
      name: asString(opt.name) ?? optionId,
      kind: asString(opt.kind) ?? 'allow_once',
    })
  }

  return {
    ...(asString(root.sessionId) ? { sessionId: asString(root.sessionId) } : {}),
    ...(callId ? { callId } : {}),
    toolName,
    reason,
    options,
    rawParams: params,
  }
}

export function pickAllowOnceOptionId(options: readonly AcpPermissionOption[]): string | undefined {
  const allowOnce = options.find((o) => o.kind === 'allow_once' || o.optionId === 'allow_once')
  if (allowOnce) return allowOnce.optionId
  const allowAlways = options.find((o) => o.kind === 'allow_always' || o.optionId === 'allow_always')
  return allowAlways?.optionId ?? options[0]?.optionId
}

export function pickAllowAlwaysOptionId(options: readonly AcpPermissionOption[]): string | undefined {
  const allowAlways = options.find((o) => o.kind === 'allow_always' || o.optionId === 'allow_always')
  if (allowAlways) return allowAlways.optionId
  return pickAllowOnceOptionId(options)
}

export function pickDefaultAllowOptionId(options: readonly AcpPermissionOption[]): string | undefined {
  return pickAllowAlwaysOptionId(options)
}
