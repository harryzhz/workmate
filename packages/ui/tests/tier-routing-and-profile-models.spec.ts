import { describe, expect, it } from 'vitest'
import { buildPresetTierRouting } from '../src/presets.js'
import { pickDefaultNewBotRuntime } from '../src/components/BotConfigDialog.js'
import {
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
      { loading: true },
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
