import { describe, expect, it } from 'vitest'
import { buildPresetTierRouting } from '../src/presets.js'
import { pickDefaultNewBotRuntime } from '../src/components/BotConfigDialog.js'
import {
  modelOptions,
  normalizeModelAndEffort,
  reasoningEffortOptions,
  resolveModelDisplayName,
} from '../src/components/options.js'
import {
  buildEffectiveModelsForProfile,
  resolveProfileCatalogModels,
} from '../src/components/profile-models.js'
import type { ModelGroup, RuntimeOption } from '../src/types.js'

const RUNTIMES: RuntimeOption[] = [
  {
    id: 'agy',
    name: 'Antigravity',
    description: 'ACP runtime',
    kind: 'external',
    providerId: 'agy-cli',
    defaultModel: 'gemini-4-neon',
    supportsReasoningEffort: true,
    supportsProfiles: true,
    isDefault: false,
    profiles: [
      {
        id: 'custom-proxy',
        runtimeId: 'agy',
        name: 'custom-proxy',
        source: 'user',
        defaultModel: 'gemini-4-carbon',
        exposeAsPreset: true,
        presetId: 'agy:custom-proxy',
        providerId: 'agy--custom-proxy-cli',
      },
    ],
  },
  {
    id: 'codex',
    name: 'Codex',
    description: 'Codex runtime',
    kind: 'external',
    providerId: 'codex-cli',
    defaultModel: 'gpt-6.1-sol',
    supportsReasoningEffort: true,
    supportsProfiles: true,
    isDefault: true,
    profiles: [],
  },
]

const MODELS: ModelGroup[] = [
  {
    provider: 'agy-cli',
    name: 'Antigravity',
    isExternal: true,
    models: [
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'] },
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', reasoningEfforts: ['low', 'high'] },
    ],
  },
  {
    provider: 'agy--custom-proxy-cli',
    name: 'Antigravity (custom-proxy)',
    isExternal: true,
    models: [
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'] },
      { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', reasoningEfforts: ['low', 'medium', 'high'] },
    ],
  },
]

describe('Profile-specific real model resolution & tier routing presets', () => {
  const selected = 'gpt-6.3-astra'
  const levels = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']
  const runtime: RuntimeOption = {
    ...RUNTIMES[1]!,
    fallbackEffortsByModel: { [selected]: levels, 'gpt-6-luna': levels.slice(0, -1) },
  }
  const other = { id: 'gpt-6.2-sol', name: 'Sol', isDefault: true }
  const base = [{ provider: 'codex-cli', models: [{ id: selected, name: 'Astra', reasoningEfforts: [] }] }]
  const cold = buildEffectiveModelsForProfile(runtime, 'cold', base, {
    'codex::cold': [other],
    'codex::limited': [{ id: selected, name: 'Astra', reasoningEfforts: ['low'] }],
  })

  it('shows known levels only for the selected model missing from a nonempty profile catalog', () => {
    const choice = normalizeModelAndEffort(runtime, cold, selected, 'xhigh')
    expect(choice).toEqual({ model: selected, reasoningEffort: 'xhigh' })
    const menu = reasoningEffortOptions(runtime, cold, choice.model, choice.reasoningEffort)
    expect(menu.options.map((o) => o.value)).toEqual(['', ...levels])
    expect(menu.options[0]?.label).toBe('模型默认')
    expect(modelOptions(runtime, cold, selected).map((o) => o.value)).toEqual([selected, other.id])
    expect(modelOptions(runtime, cold, other.id).map((o) => o.value)).toEqual([other.id])
    expect(cold[0]?.models).toEqual([other])
    expect(normalizeModelAndEffort(runtime, cold, selected, 'ultra').reasoningEffort).toBe('ultra')
    expect(reasoningEffortOptions(runtime, cold, 'GPT-6-LUNA', '').options.map((o) => o.value))
      .toEqual(['', ...levels.slice(0, -1)])
  })

  it('does not borrow base restrictions while switching profiles or expand live limits on recovery', () => {
    const waiting = buildEffectiveModelsForProfile(runtime, 'new', base, {})
    expect(normalizeModelAndEffort(runtime, waiting, selected, 'max').reasoningEffort).toBe('max')
    expect(reasoningEffortOptions(runtime, base, selected, 'max').supported).toBe(false)
    const recovered = (reasoningEfforts?: string[]) => buildEffectiveModelsForProfile(
      runtime, 'cold', base, { 'codex::cold': [{ id: selected, name: 'Astra', reasoningEfforts }] },
    )
    expect(reasoningEffortOptions(runtime, recovered(), selected, '').options.map((o) => o.value))
      .toEqual(['', ...levels])
    const limited = recovered(['high'])
    expect(normalizeModelAndEffort(runtime, limited, selected, 'max').reasoningEffort).toBe('')
    expect(reasoningEffortOptions(runtime, limited, selected, 'max').options.map((o) => o.value))
      .toEqual(['', 'high'])
    expect(reasoningEffortOptions(runtime, recovered([]), selected.toUpperCase(), 'max').supported).toBe(false)
  })

  it('keeps unknown selections, other runtimes and implicit defaults out of the fallback table', () => {
    const generic = ['', 'low', 'medium', 'high', 'xhigh']
    for (const id of [selected + '-custom', 'constructor', '__proto__']) {
      expect(reasoningEffortOptions(runtime, cold, id, 'custom').options.map((o) => o.value))
        .toEqual([...generic, 'custom'])
    }
    expect(reasoningEffortOptions(RUNTIMES[0], [], selected, '').options.map((o) => o.value))
      .toEqual(generic)
    expect(reasoningEffortOptions({ ...runtime, defaultModel: selected }, [], '', '').options.map((o) => o.value))
      .toEqual(generic)
  })

  it('shows only declared reasoning levels and clears stale selections when switching models', () => {
    const runtime = RUNTIMES[1]!
    const levels = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']
    const groups = [{
      provider: 'codex-cli', name: 'Codex', models: [
        { id: 'gpt-6.1-sol', name: 'Sol', reasoningEfforts: levels },
        { id: 'gpt-6-luna', name: 'Luna', reasoningEfforts: levels.slice(0, -1) },
        { id: 'gpt-fixed', name: 'Fixed', reasoningEfforts: [] },
      ],
    }]
    const choose = (model: string, effort: string) => {
      const choice = normalizeModelAndEffort(runtime, groups, model, effort)
      const menu = reasoningEffortOptions(runtime, groups, choice.model, choice.reasoningEffort)
      return { ...choice, ...menu }
    }
    const sol = choose('gpt-6.1-sol', 'ultra')
    expect(sol.reasoningEffort).toBe('ultra')
    expect(sol.options.slice(1).map((o) => o.label)).toEqual([
      'Low', 'Medium', 'High', 'XHigh', 'Max', 'Ultra',
    ])
    const luna = choose('gpt-6-luna', sol.reasoningEffort)
    expect(luna.reasoningEffort).toBe('')
    expect(luna.options.map((o) => o.value)).not.toContain('ultra')
    expect(choose('gpt-6-luna', 'max').reasoningEffort).toBe('max')
    expect(choose('gpt-fixed', 'max')).toMatchObject({ supported: false, reasoningEffort: '' })
  })

  it('resolves exposed profile provider models immediately without leaking incompatible base models', () => {
    const agy = RUNTIMES[0]!
    const direct = resolveProfileCatalogModels(agy, 'custom-proxy', MODELS, {})
    expect(direct?.map((m) => m.id)).toEqual(['gemini-4-neon', 'gemini-4-carbon'])

    const effective = buildEffectiveModelsForProfile(agy, 'custom-proxy', MODELS, {})
    const agyGroup = effective.find((g) => g.provider === 'agy-cli')
    expect(agyGroup?.models.map((m) => m.id)).toEqual(['gemini-4-neon', 'gemini-4-carbon'])
    expect(agyGroup?.models.some((m) => m.id === 'claude-opus-5-5')).toBe(false)

    // Profile-scoped display name resolves from the profile's defaultModel/catalog rather than parent defaultModel
    expect(resolveModelDisplayName('agy', '', RUNTIMES, MODELS, 'custom-proxy')).toBe(
      'Gemini 4 Carbon',
    )
    expect(resolveModelDisplayName('agy', '', RUNTIMES, MODELS)).toBe('Gemini 4 Neon')
  })

  it('hides base runtime models while probing a non-exposed profile for the first time', () => {
    const agyNoExpose: RuntimeOption = {
      ...RUNTIMES[0]!,
      profiles: [{ id: 'unexposed', runtimeId: 'agy', name: 'unexposed', source: 'user' }],
    }
    const effectiveLoading = buildEffectiveModelsForProfile(
      agyNoExpose,
      'unexposed',
      MODELS,
      {},
    )
    expect(effectiveLoading.find((g) => g.provider === 'agy-cli')?.models).toEqual([])
  })

  it('builds recommended 3-tier Agy + Codex preset and inherits active profile id', () => {
    const preset = buildPresetTierRouting('recommended', {
      runtimes: RUNTIMES,
      defaultAgentPreset: 'agy',
      defaultProfileId: 'custom-proxy',
    })
    expect(preset.tiers.lite.targets).toEqual([
      expect.objectContaining({
        agentPreset: 'agy',
        runtimeProfileId: 'custom-proxy',
        model: 'gemini-4-neon',
        reasoningEffort: 'low',
        weight: 70,
      }),
      expect.objectContaining({
        agentPreset: 'codex',
        runtimeProfileId: '',
        model: 'gpt-6.1-sol',
        reasoningEffort: 'low',
        weight: 30,
      }),
    ])
    expect(preset.tiers.standard.targets).toEqual([
      expect.objectContaining({ agentPreset: 'agy', model: 'gemini-4-neon', reasoningEffort: 'xhigh', weight: 70 }),
      expect.objectContaining({ agentPreset: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'xhigh', weight: 30 }),
    ])
    expect(preset.tiers.heavy.targets).toEqual([
      expect.objectContaining({ agentPreset: 'agy', model: 'gemini-4-carbon', reasoningEffort: 'high', weight: 70 }),
      expect.objectContaining({ agentPreset: 'codex', model: 'gpt-6-astra', reasoningEffort: 'xhigh', weight: 30 }),
    ])
  })

  it('builds tier routing & new-bot defaults dynamically from runtime capability metadata', () => {
    const customRuntimes: RuntimeOption[] = [
      {
        id: 'alpha',
        name: 'Alpha Agent',
        description: 'Alpha',
        kind: 'external',
        providerId: 'alpha-cli',
        defaultModel: 'alpha-v1',
        supportsReasoningEffort: true,
        preferredForNewBot: { priority: 1, defaultModel: 'alpha-pro', reasoningEffort: 'high' },
        recommendedTierRouting: {
          lite: { weight: 60, model: 'alpha-lite', reasoningEffort: 'low' },
          standard: { weight: 60, model: 'alpha-pro', reasoningEffort: 'medium' },
          heavy: { weight: 60, model: 'alpha-ultra', reasoningEffort: 'high' },
        },
      },
      {
        id: 'beta',
        name: 'Beta Agent',
        description: 'Beta',
        kind: 'external',
        providerId: 'beta-cli',
        defaultModel: 'beta-v1',
        supportsReasoningEffort: true,
        preferredForNewBot: { priority: 2, defaultModel: 'beta-pro', reasoningEffort: 'xhigh' },
        recommendedTierRouting: {
          lite: { weight: 40, model: 'beta-lite', reasoningEffort: 'low' },
          standard: { weight: 40, model: 'beta-pro', reasoningEffort: 'high' },
          heavy: { weight: 40, model: 'beta-max', reasoningEffort: 'xhigh' },
        },
      },
    ]

    const picked = pickDefaultNewBotRuntime(customRuntimes, [])
    expect(picked).toEqual({
      runtime: customRuntimes[0],
      model: 'alpha-pro',
      reasoningEffort: 'high',
    })

    const preset = buildPresetTierRouting('recommended', {
      runtimes: customRuntimes,
      defaultAgentPreset: 'alpha',
      defaultProfileId: 'team-alpha',
    })
    expect(preset.tiers.lite.targets).toEqual([
      expect.objectContaining({ agentPreset: 'alpha', runtimeProfileId: 'team-alpha', model: 'alpha-lite', weight: 60 }),
      expect.objectContaining({ agentPreset: 'beta', runtimeProfileId: '', model: 'beta-lite', weight: 40 }),
    ])
  })
})
