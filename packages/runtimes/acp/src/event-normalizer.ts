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
  AcpCatalogSnapshot,
  AcpInitializeResult,
  AcpModeInfo,
  AcpModelInfo,
  AcpPermissionOption,
  AcpPermissionRequest,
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
  const cacheReadTokens = asNumber(u.cachedReadTokens) ?? asNumber(u.cacheReadTokens)
  const cacheWriteTokens = asNumber(u.cachedWriteTokens) ?? asNumber(u.cacheWriteTokens)
  const reasoningTokens = asNumber(u.thoughtTokens) ?? asNumber(u.reasoningTokens)
  return {
    inputTokens,
    outputTokens,
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  }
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

export function parseAcpInitializeResult(result: unknown): AcpInitializeResult {
  const root = asRecord(result) ?? {}
  const caps = asRecord(root.agentCapabilities) ?? {}
  const sessionCaps = asRecord(caps.sessionCapabilities)
  const promptCaps = asRecord(caps.promptCapabilities)
  const resume: AcpAgentCapabilities['resume'] = !sessionCaps
    ? 'unknown'
    : sessionCaps.resume !== undefined && sessionCaps.resume !== null && sessionCaps.resume !== false
      ? 'supported'
      : 'unsupported'

  const closeSession = Boolean(
    sessionCaps &&
      sessionCaps.close !== undefined &&
      sessionCaps.close !== null &&
      sessionCaps.close !== false,
  )

  const authMethods: AcpAuthMethod[] = []
  for (const raw of Array.isArray(root.authMethods) ? root.authMethods : []) {
    const m = asRecord(raw)
    const id = asString(m?.id)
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
  const capsMeta = asRecord(caps._meta)
  const steering: AcpSteeringMode =
    steeringMeta?.supported === true
      ? 'extension'
      : asRecord(capsMeta?.antigravity)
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
    },
    authMethods,
    ...(info ? { agentInfo: { name: asString(info.name), version: asString(info.version) } } : {}),
    raw: result,
  }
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
    const id = asString(opt?.id)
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
  const modeOption = modesNode ? undefined : findSelectConfigOption(root, 'mode')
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

  const modes: readonly AcpModeInfo[] = modesNode
    ? parseInfoList(modesNode.availableModes, ['id'])
    : (modeOption?.values ?? [])
  const currentModelId = modelOption?.currentValue ?? legacyCurrentModelId
  const currentModeId = asString(modesNode?.currentModeId) ?? modeOption?.currentValue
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
  const toolCall = asRecord(root.toolCall)
  const callId = asString(toolCall?.toolCallId) ?? asString(root.toolCallId)
  const toolName = resolveAcpPermissionToolName(toolCall)
  const reason = asString(toolCall?.title) ?? `Agent requests permission to run ${toolName}`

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
