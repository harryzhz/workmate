import { useLayoutEffect, useRef } from 'react'
import { REACTION_EMOJIS, REACTION_NONE, REASONING_EFFORTS } from '../presets.js'
import type { CatalogModelItem, ModelGroup, RuntimeOption } from '../types.js'
import type { SelectOption } from './fields.js'

const MODEL_BRAND_TOKENS: Readonly<Record<string, string>> = {
  gpt: 'GPT',
  glm: 'GLM',
  deepseek: 'DeepSeek',
  doubao: 'Doubao',
  gemini: 'Gemini',
  claude: 'Claude',
  kimi: 'Kimi',
  qwen: 'Qwen',
  minimax: 'MiniMax',
  o1: 'O1',
  o3: 'O3',
  o4: 'O4',
  ai: 'AI',
  vl: 'VL',
  oss: 'OSS',
}
const SPACE_JOINED_MODEL_FAMILIES = new Set(['gemini', 'claude'])
const HYPHEN_JOINED_MODEL_FAMILIES = new Set([
  'gpt',
  'glm',
  'deepseek',
  'doubao',
  'kimi',
  'qwen',
  'minimax',
  'o1',
  'o3',
  'o4',
])
const DEFAULT_EFFORT_VALUES: readonly string[] = ['low', 'medium', 'high', 'xhigh']

export function effortDisplayLabel(effort: string): string {
  const clean = effort.trim()
  if (!clean) return ''
  const preset = REASONING_EFFORTS.find((e) => e.value.toLowerCase() === clean.toLowerCase())
  if (preset) return preset.label
  return clean.charAt(0).toUpperCase() + clean.slice(1)
}

export function leafDirectoryLabel(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/[\\/]+$/, '')
  if (!trimmed || trimmed === '~') return ''
  if (trimmed === '/') return '/'
  const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed
}

function formatModelSlugToken(part: string): string {
  const lower = part.toLowerCase()
  const mapped = MODEL_BRAND_TOKENS[lower]
  if (mapped) return mapped
  if (/^[a-z]\d+(?:\.\d+)?$/i.test(part)) {
    return part.charAt(0).toUpperCase() + part.slice(1)
  }
  if (/^\d+(?:\.\d+)?$/.test(part)) {
    return part
  }
  return part.charAt(0).toUpperCase() + part.slice(1)
}

function formatKnownModelSlug(slug: string): string {
  const trimmed = slug.trim()
  if (!trimmed || /[A-Z\s()]/.test(trimmed)) return trimmed
  const parts = trimmed.split('-').filter(Boolean)
  if (parts.length < 2) return trimmed
  const family = parts[0]!.toLowerCase()
  if (SPACE_JOINED_MODEL_FAMILIES.has(family)) {
    const out: string[] = []
    for (let i = 0; i < parts.length; i += 1) {
      if (
        family === 'claude' &&
        i + 1 < parts.length &&
        /^\d{1,2}$/.test(parts[i]!) &&
        /^\d{1,2}$/.test(parts[i + 1]!)
      ) {
        out.push(`${parts[i]}.${parts[i + 1]}`)
        i += 1
        continue
      }
      out.push(formatModelSlugToken(parts[i]!))
    }
    return out.join(' ')
  }
  if (HYPHEN_JOINED_MODEL_FAMILIES.has(family)) {
    return parts.map(formatModelSlugToken).join('-')
  }
  return trimmed
}

export function formatModelSlugFallback(rawModelId: string): string {
  const trimmed = rawModelId.trim()
  if (!trimmed) return trimmed
  if (!/[A-Z\s()]/.test(trimmed)) {
    return formatKnownModelSlug(trimmed)
  }
  const aliasMatch = /^([a-z0-9][a-z0-9._-]*)\s+\((opus|sonnet|haiku|fable)\)$/.exec(trimmed)
  if (aliasMatch) {
    const formatted = formatKnownModelSlug(aliasMatch[1]!)
    if (formatted !== aliasMatch[1]) {
      return `${formatted} (${aliasMatch[2]})`
    }
  }
  return trimmed
}

export function catalogModelsForRuntime(
  runtime: RuntimeOption | undefined,
  models: readonly ModelGroup[],
): readonly CatalogModelItem[] {
  if (!runtime) return []
  if (runtime.providerId) {
    return models.find((g) => g.provider === runtime.providerId)?.models ?? []
  }
  // Native runtime: gather models from any non-external provider if configured
  return models
    .filter((g) => !g.provider.endsWith('-cli') && g.models.length > 0)
    .flatMap((g) => g.models)
}

/**
 * Effective default model id for a runtime given the loaded provider catalogs.
 * Prefers `runtime.defaultModel` when present in the catalog; falls back to the
 * catalog's `isDefault` (or first) entry when a multi-region CLI (e.g. TRAE CN
 * vs TRAE International) exposes a different live model set than static fallback config.
 */
export function effectiveDefaultModel(
  runtime: RuntimeOption | undefined,
  models: readonly ModelGroup[],
): string {
  const catalog = catalogModelsForRuntime(runtime, models)
  const configured = runtime?.defaultModel?.trim() ?? ''
  if (configured && (catalog.length === 0 || catalog.some((m) => m.id === configured))) {
    return configured
  }
  return catalog.find((m) => m.isDefault)?.id ?? catalog[0]?.id ?? configured
}

function modelEffortMetadata(
  runtime: RuntimeOption | undefined,
  catalog: readonly CatalogModelItem[],
  model: string,
) {
  const key = model.toLowerCase()
  const hints = runtime?.fallbackEffortsByModel
  const fallback = hints && Object.hasOwn(hints, key) ? hints[key] : undefined
  // A proxy may preserve different casing for a known ID. Its limits still win.
  const entry = catalog.find((m) => m.id === model)
    ?? (fallback && catalog.find((m) => m.id.toLowerCase() === key))
  return { entry, fallback }
}

/**
 * Splits legacy pre-multiplied model IDs (e.g. `gemini-4-neon-xhigh`) into
 * `{ model: 'gemini-4-neon', reasoningEffort: 'xhigh' }` and clamps unsupported
 * effort values when switching between models with different effort capabilities.
 */
export function normalizeModelAndEffort(
  runtime: RuntimeOption | undefined,
  models: readonly ModelGroup[],
  rawModel: string | undefined,
  rawEffort: string | undefined,
): { model: string; reasoningEffort: string } {
  const catalog = catalogModelsForRuntime(runtime, models)
  let model = rawModel?.trim() ?? ''
  let reasoningEffort = rawEffort?.trim() ?? ''

  if (model && catalog.length > 0 && !catalog.some((m) => m.id === model)) {
    const match = /^(.*)-(none|minimal|low|medium|high|xhigh|max|ultra)$/i.exec(model)
    if (match && catalog.some((m) => m.id === match[1])) {
      model = match[1]!
      if (!reasoningEffort) reasoningEffort = match[2]!.toLowerCase()
    }
  }

  const effectiveModelId = model || effectiveDefaultModel(runtime, models)
  const { entry } = modelEffortMetadata(runtime, catalog, effectiveModelId)
  // Hints populate the menu only. A partial probe must not clear a saved choice.
  if (entry?.reasoningEfforts && !entry.reasoningEfforts.includes(reasoningEffort)) reasoningEffort = ''

  return { model, reasoningEffort }
}

export function resolveRuntimeProfileDisplayName(
  agentPreset: string,
  runtimeProfileId: string | undefined,
  runtimes: readonly RuntimeOption[],
): string {
  const cleanId = runtimeProfileId?.trim() ?? ''
  if (!cleanId) return ''
  const runtime = runtimes.find((r) => r.id === agentPreset)
  return runtime?.profiles?.find((p) => p.id === cleanId)?.name ?? cleanId
}

export function resolveRuntimeDisplayName(
  agentPreset: string,
  runtimes: readonly RuntimeOption[],
  runtimeProfileId?: string,
): string {
  const baseName = runtimes.find((r) => r.id === agentPreset)?.name ?? agentPreset
  const profileLabel = resolveRuntimeProfileDisplayName(agentPreset, runtimeProfileId, runtimes)
  return profileLabel ? `${baseName} (${profileLabel})` : baseName
}

/**
 * Resolves the human-readable display name of a model (e.g. `gpt-6.1-sol` -> `GPT-6.1-Sol`)
 * from the runtime's provider catalog, falling back to structured slug formatting while loading.
 */
export function resolveModelDisplayName(
  agentPreset: string,
  explicitModel: string | undefined,
  runtimes: readonly RuntimeOption[],
  models: readonly ModelGroup[],
  runtimeProfileId?: string,
): string {
  const runtime = runtimes.find((r) => r.id === agentPreset)
  const cleanProfile = runtimeProfileId?.trim() ?? ''
  const profile = cleanProfile
    ? runtime?.profiles?.find((p) => p.id === cleanProfile)
    : undefined
  const profileProviderId = profile?.providerId
  const effectiveRuntime: RuntimeOption | undefined =
    runtime && cleanProfile
      ? {
          ...runtime,
          ...(profileProviderId ? { providerId: profileProviderId } : {}),
          defaultModel: profile?.defaultModel ?? '',
        }
      : runtime
  const normalized = normalizeModelAndEffort(effectiveRuntime, models, explicitModel, undefined)
  const modelId = normalized.model || effectiveDefaultModel(effectiveRuntime, models)
  if (!modelId) return ''

  if (profileProviderId) {
    const profileGroup = models.find((g) => g.provider === profileProviderId)
    const exact = profileGroup?.models.find((m) => m.id === modelId)
    if (exact?.name) return formatModelSlugFallback(exact.name)
  }
  if (runtime?.providerId) {
    const providerGroup = models.find((g) => g.provider === runtime.providerId)
    const exact = providerGroup?.models.find((m) => m.id === modelId)
    if (exact?.name) return formatModelSlugFallback(exact.name)
  }
  for (const group of models) {
    const found = group.models.find((m) => m.id === modelId)
    if (found?.name) return formatModelSlugFallback(found.name)
  }
  return formatModelSlugFallback(modelId)
}

export function formatRuntimeSummary(
  agentPreset: string,
  model: string | undefined,
  reasoningEffort: string | undefined,
  runtimes: readonly RuntimeOption[],
  models: readonly ModelGroup[],
  runtimeProfileId?: string,
): string {
  const runtime = runtimes.find((r) => r.id === agentPreset)
  const hasProfile = Boolean(runtimeProfileId?.trim())
  const normalized = hasProfile
    ? { model: model?.trim() ?? '', reasoningEffort: reasoningEffort?.trim() ?? '' }
    : normalizeModelAndEffort(runtime, models, model, reasoningEffort)
  const runtimeLabel = resolveRuntimeDisplayName(agentPreset, runtimes, runtimeProfileId)
  const modelLabel = resolveModelDisplayName(
    agentPreset,
    normalized.model,
    runtimes,
    models,
    runtimeProfileId,
  )
  const effortLabel = effortDisplayLabel(normalized.reasoningEffort)
  return [runtimeLabel, modelLabel, effortLabel].filter(Boolean).join(' · ')
}

/** Models offered for a runtime: its provider's catalog, keeping an unknown current value visible. */
export function modelOptions(
  runtime: RuntimeOption | undefined,
  models: readonly ModelGroup[],
  current: string,
): SelectOption<string>[] {
  const catalog = catalogModelsForRuntime(runtime, models)
  const options = catalog.map((m) => ({ value: m.id, label: formatModelSlugFallback(m.name || m.id) }))
  if (current && !options.some((o) => o.value === current)) {
    options.unshift({ value: current, label: formatModelSlugFallback(current) })
  }
  return options
}

/**
 * Per-model reasoning effort options. Models with an explicit empty `reasoningEfforts: []`
 * (e.g. Orchestrator in Antigravity) report `supported: false` so the UI displays a clear
 * read-only state while keeping the control consistently present across all runtimes.
 */
export function reasoningEffortOptions(
  runtime: RuntimeOption | undefined,
  models: readonly ModelGroup[],
  selectedModel: string,
  currentEffort: string,
): { supported: boolean; options: SelectOption<string>[] } {
  const catalog = catalogModelsForRuntime(runtime, models)
  const selected = selectedModel.trim()
  const { entry, fallback } = modelEffortMetadata(
    runtime, catalog, selected || effectiveDefaultModel(runtime, models),
  )
  const declared = entry?.reasoningEfforts

  if (declared?.length === 0) {
    return {
      supported: false,
      options: [{ value: '', label: '模型内置（不支持调节）' }],
    }
  }

  const allowedIds = declared ?? (selected ? fallback : undefined) ?? DEFAULT_EFFORT_VALUES
  const defaultHint = entry?.defaultEffort
    ? `模型默认（${effortDisplayLabel(entry.defaultEffort)}）`
    : '模型默认'

  const options: SelectOption<string>[] = [
    { value: '', label: defaultHint },
    ...allowedIds.map((id) => ({ value: id, label: effortDisplayLabel(id) })),
  ]
  if (!declared && currentEffort && !options.some((o) => o.value === currentEffort)) {
    options.push({ value: currentEffort, label: effortDisplayLabel(currentEffort) })
  }
  return { supported: true, options }
}

const BUILTIN_PRESET_IDS = new Set(['standard', 'ptc', 'minimal', 'cordis'])

function resolveRuntimeGroup(runtime: RuntimeOption): 'builtin' | 'custom' {
  if (runtime.group) return runtime.group
  return runtime.kind === 'native' && BUILTIN_PRESET_IDS.has(runtime.id) ? 'builtin' : 'custom'
}

function RuntimeMenuOption({ label, description }: { label: string; description: string }) {
  const rootRef = useRef<HTMLSpanElement | null>(null)
  const descRef = useRef<HTMLSpanElement | null>(null)

  useLayoutEffect(() => {
    const root = rootRef.current
    const desc = descRef.current
    if (!root || !desc) return
    const overflow = Math.ceil(desc.scrollWidth - desc.clientWidth)
    if (overflow > 2) {
      const durationSec = Math.max(2.2, overflow / 65) + 1.4
      root.setAttribute('data-overflow', '')
      root.style.setProperty('--fb-marquee-dist', `-${overflow}px`)
      root.style.setProperty('--fb-marquee-dur', `${durationSec.toFixed(2)}s`)
    } else {
      root.removeAttribute('data-overflow')
      root.style.removeProperty('--fb-marquee-dist')
      root.style.removeProperty('--fb-marquee-dur')
    }
  }, [label, description])

  return (
    <span ref={rootRef} className="fb-rt-opt">
      <span className="fb-rt-opt-name">{label}</span>
      <span ref={descRef} className="fb-rt-opt-desc">
        <span className="fb-rt-opt-desc-track">{description}</span>
      </span>
    </span>
  )
}

export function runtimeOptions(runtimes: readonly RuntimeOption[]): SelectOption<string>[] {
  const ordered = [
    ...runtimes.filter((r) => resolveRuntimeGroup(r) === 'custom'),
    ...runtimes.filter((r) => resolveRuntimeGroup(r) === 'builtin'),
  ]
  return ordered.map((r) => {
    const label = r.broken ? `${r.name}（不可用）` : r.name
    const groupLabel = resolveRuntimeGroup(r) === 'builtin' ? '内置' : '自定义'
    return {
      value: r.id,
      label,
      group: groupLabel,
      ...(r.broken ? { disabled: true } : {}),
      menuNode: r.description ? <RuntimeMenuOption label={label} description={r.description} /> : undefined,
    }
  })
}

export function reactionOptions(): SelectOption<string>[] {
  return [
    ...REACTION_EMOJIS.map((e) => ({
      value: e.type,
      label: e.label,
      node: (
        <span className="fb-option">
          <img className="fb-emoji" src={e.src} alt="" />
          {e.label}
        </span>
      ),
    })),
    { value: REACTION_NONE, label: '不添加' },
  ]
}

export function reactionOptionsWithInherit(inheritedEmoji: string): SelectOption<string>[] {
  const clean = inheritedEmoji.trim()
  const botEmoji = clean && clean !== REACTION_NONE ? REACTION_EMOJIS.find((e) => e.type === clean) : undefined
  const inheritLabel =
    !clean || clean === REACTION_NONE
      ? '跟随数字伙伴（不添加）'
      : `跟随数字伙伴（${botEmoji?.label ?? clean}）`
  return [
    {
      value: 'inherit',
      label: inheritLabel,
      ...(botEmoji
        ? {
            node: (
              <span className="fb-option">
                <img className="fb-emoji" src={botEmoji.src} alt="" />
                <span>跟随数字伙伴 · {botEmoji.label}</span>
              </span>
            ),
          }
        : {}),
    },
    ...reactionOptions(),
  ]
}
