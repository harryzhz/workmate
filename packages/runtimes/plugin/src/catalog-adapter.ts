import { brandString } from '@deepseek-ai/dsh-brand'
import {
  LlmAdapter,
  LlmError,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type ReasoningEffortId,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'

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

/**
 * Format raw lowercase model IDs from external CLIs/proxies into human-readable
 * display names while leaving already-formatted names and unknown custom IDs untouched.
 */
export function formatCatalogModelName(id: string, rawName?: string): string {
  const cleanId = id.trim()
  const cleanName = (rawName?.trim() || cleanId).trim()
  if (!cleanName) return cleanId
  if (!/[A-Z\s()]/.test(cleanName)) {
    return formatKnownModelSlug(cleanName)
  }
  const aliasMatch = /^([a-z0-9][a-z0-9._-]*)\s+\((opus|sonnet|haiku|fable)\)$/.exec(cleanName)
  if (aliasMatch) {
    const formatted = formatKnownModelSlug(aliasMatch[1]!)
    if (formatted !== aliasMatch[1]) {
      return `${formatted} (${aliasMatch[2]})`
    }
  }
  return cleanName
}

export function normalizeCatalogModels(models: readonly CatalogModelEntry[]): CatalogModelEntry[] {
  const seen = new Set<string>()
  const out: CatalogModelEntry[] = []
  for (const item of models) {
    if (!item.id || seen.has(item.id)) continue
    seen.add(item.id)
    const name = formatCatalogModelName(item.id, item.name)
    out.push(name === item.name ? item : { ...item, name })
  }
  return out
}

export interface CatalogModelEntry {
  readonly id: string
  readonly name: string
  readonly contextWindow?: number
  readonly reasoningEfforts?: readonly string[]
  readonly defaultEffort?: string
  readonly isDefault?: boolean
}

export interface ExternalCatalogOptions {
  readonly displayName: string
  readonly ttlMs: number
  readonly fallbackModels: readonly CatalogModelEntry[]
  readonly fetchModels: () => Promise<readonly CatalogModelEntry[]>
  readonly onWarn?: (message: string) => void
}

export class ExternalCatalogLlmAdapter extends LlmAdapter {
  private cachedModels?: readonly CatalogModelEntry[]
  private expiresAt = 0
  private inflight?: Promise<readonly CatalogModelEntry[]>

  constructor(private readonly options: ExternalCatalogOptions) {
    super()
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: this.options.displayName }
  }

  override async listModels(provider: string): Promise<LlmModelInfo[]> {
    const entries = await this.loadEntries()
    return entries.map((entry) => ({
      provider,
      id: entry.id,
      name: entry.name,
      inputModalities: ['text', 'image'],
    }))
  }

  async listCatalogEntries(): Promise<readonly CatalogModelEntry[]> {
    return await this.loadEntries()
  }

  /** Clear cached models in-place so both direct readers and `ctx.llm` pick up refreshed probes. */
  invalidate(): void {
    this.cachedModels = undefined
    this.expiresAt = 0
  }

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const entries = await this.loadEntries()
    const found = entries.find((entry) => entry.id === model)
    const efforts = found?.reasoningEfforts?.map((id) => ({
      id: brandString<ReasoningEffortId>(id),
      name: id,
    }))
    const defaultEffort = found?.defaultEffort
      ? brandString<ReasoningEffortId>(found.defaultEffort)
      : efforts?.[0]?.id

    return {
      provider,
      id: model,
      name: found?.name ?? formatCatalogModelName(model),
      inputModalities: ['text', 'image'],
      ...(found?.contextWindow ? { context: { contextWindow: found.contextWindow } } : {}),
      ...(efforts && efforts.length > 0 && defaultEffort
        ? { reasoning: { efforts, defaultEffort } }
        : {}),
    }
  }

  override async *stream(): AsyncGenerator<StreamChunk, void, void> {
    throw new LlmError(
      `Provider "${this.options.displayName}" is executed by ExternalAgent, not native AgentLoop`,
      'NO_ADAPTER',
    )
  }

  private async loadEntries(): Promise<readonly CatalogModelEntry[]> {
    const now = Date.now()
    if (this.cachedModels && now < this.expiresAt) {
      return this.cachedModels
    }
    if (!this.inflight) {
      this.inflight = this.refresh().finally(() => {
        this.inflight = undefined
      })
    }
    return await this.inflight
  }

  private async refresh(): Promise<readonly CatalogModelEntry[]> {
    try {
      const fetched = await this.options.fetchModels()
      const unique = normalizeCatalogModels(fetched)
      if (unique.length > 0) {
        this.cachedModels = unique
        this.expiresAt = Date.now() + this.options.ttlMs
        return unique
      }
    } catch (err) {
      this.options.onWarn?.(
        `${this.options.displayName} model catalog probe failed; using fallback list: ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
    }
    this.cachedModels = normalizeCatalogModels(this.options.fallbackModels)
    this.expiresAt = Date.now() + Math.min(this.options.ttlMs, 30_000)
    return this.cachedModels
  }
}
