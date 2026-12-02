import { describe, expect, it } from 'vitest'
import {
  enhanceDirectory,
  filterModelDirectoryState,
  type DshModelDirectoryState,
  type PresetRuntimeTarget,
} from '../src/host-compat/session-model-filter.js'

const ALL_GROUPS_STATE: DshModelDirectoryState = {
  current: { provider: 'codex-cli', model: 'gpt-6.1-sol', reasoningEffort: 'low' },
  retainedEffort: 'low',
  routable: true,
  status: 'ready',
  pending: null,
  error: null,
  failures: [
    { id: 'codex-cli', name: 'Codex', message: 'codex warn' },
    { id: 'deepseek-account', name: 'DeepSeek', message: 'auth expired' },
  ],
  groups: [
    {
      id: 'codex-cli',
      name: 'Codex',
      models: [
        {
          id: 'gpt-6.1-sol',
          name: 'GPT-6.1-Sol',
          reasoning: { efforts: [{ id: 'low', name: 'low' }, { id: 'xhigh', name: 'xhigh' }], defaultEffort: 'xhigh' },
        },
      ],
    },
    {
      id: 'trae-cli',
      name: 'Trae',
      models: [
        { id: 'Doubao-Seed-2.0-Code', name: 'Doubao-Seed-2.0-Code' },
        {
          id: 'gpt-6.1-sol',
          name: 'GPT-6.1-Sol',
          reasoning: { efforts: [{ id: 'medium', name: 'medium' }], defaultEffort: 'medium' },
        },
      ],
    },
    {
      id: 'agy-cli',
      name: 'Antigravity',
      models: [
        {
          id: 'gemini-4-neon',
          name: 'Gemini 4 Neon',
          reasoning: { efforts: [{ id: 'high', name: 'high' }], defaultEffort: 'high' },
        },
      ],
    },
    {
      id: 'deepseek-account',
      name: 'DeepSeek',
      models: [{ id: 'deepseek-chat', name: 'DeepSeek V4' }],
    },
  ],
}

describe('filterModelDirectoryState', () => {
  it('filters groups to ONLY the selected external Agent and replaces foreign current selection', () => {
    const traeFiltered = filterModelDirectoryState(ALL_GROUPS_STATE, 'trae')
    expect(traeFiltered.groups.map((g) => g.id)).toEqual(['trae-cli'])
    expect(traeFiltered.failures).toEqual([])
    expect(traeFiltered.current).toEqual({
      provider: 'trae-cli',
      model: 'Doubao-Seed-2.0-Code',
    })
    expect(traeFiltered.retainedEffort).toBeUndefined()
    expect(traeFiltered.routable).toBe(true)

    const agyFiltered = filterModelDirectoryState(ALL_GROUPS_STATE, 'agy')
    expect(agyFiltered.groups.map((g) => g.id)).toEqual(['agy-cli'])
    expect(agyFiltered.current).toEqual({
      provider: 'agy-cli',
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
    })
    expect(agyFiltered.retainedEffort).toBe('high')
  })

  it('preserves user selection when it already belongs to the active external Agent', () => {
    const withTraeGpt: DshModelDirectoryState = {
      ...ALL_GROUPS_STATE,
      current: { provider: 'trae-cli', model: 'gpt-6.1-sol', reasoningEffort: 'medium' },
      retainedEffort: 'medium',
    }
    const filtered = filterModelDirectoryState(withTraeGpt, 'trae')
    expect(filtered.groups.map((g) => g.id)).toEqual(['trae-cli'])
    expect(filtered.current).toEqual({
      provider: 'trae-cli',
      model: 'gpt-6.1-sol',
      reasoningEffort: 'medium',
    })
  })

  it('filters built-in native presets to ONLY non-external LLM providers', () => {
    const nativeFiltered = filterModelDirectoryState(ALL_GROUPS_STATE, 'standard')
    expect(nativeFiltered.groups.map((g) => g.id)).toEqual(['deepseek-account'])
    expect(nativeFiltered.failures.map((f) => f.id)).toEqual(['deepseek-account'])
    expect(nativeFiltered.current).toEqual({
      provider: 'deepseek-account',
      model: 'deepseek-chat',
    })
  })

  it('reactively updates pre-existing store subscribers when session agentPreset switches', () => {
    let rawState = ALL_GROUPS_STATE
    const storeListeners = new Set<() => void>()
    const store = {
      getSnapshot: () => rawState,
      set: (next: DshModelDirectoryState) => {
        rawState = next
        for (const fn of storeListeners) fn()
      },
      subscribe: (fn: () => void) => {
        storeListeners.add(fn)
        return () => storeListeners.delete(fn)
      },
    }

    let activePreset = 'codex'
    const presetListeners = new Set<() => void>()
    const presetFace = {
      getSnapshot: () => activePreset,
      subscribe: (fn: () => void) => {
        presetListeners.add(fn)
        return () => presetListeners.delete(fn)
      },
    }

    // Pre-existing subscriber (simulating ModelSelect mounted before plugin init)
    const observedProviders: string[][] = []
    store.subscribe(() => {
      observedProviders.push(store.getSnapshot().groups.map((g) => g.id))
    })

    const directory = {
      sessionId: 's1',
      store,
      load: async () => store.getSnapshot(),
    }

    const restore = enhanceDirectory(directory, 's1', {
      binding: () => ({ session: { projections: { faceOf: () => presetFace } } }),
    })

    // Initial pulse delivered Codex-only groups
    expect(store.getSnapshot().groups.map((g) => g.id)).toEqual(['codex-cli'])
    expect(observedProviders.at(-1)).toEqual(['codex-cli'])

    // Referential stability across repeated getSnapshot() calls
    expect(store.getSnapshot()).toBe(store.getSnapshot())

    // Switch session preset to Trae -> immediately notifies subscriber with Trae-only groups
    activePreset = 'trae'
    for (const fn of presetListeners) fn()
    expect(store.getSnapshot().groups.map((g) => g.id)).toEqual(['trae-cli'])
    expect(store.getSnapshot().current).toEqual({
      provider: 'trae-cli',
      model: 'Doubao-Seed-2.0-Code',
    })
    expect(observedProviders.at(-1)).toEqual(['trae-cli'])

    restore()
    expect(store.getSnapshot().groups.length).toBe(4)
  })

  it('scopes profile-bound sessions to their profile provider catalog and remaps legacy base-provider selections', () => {
    const targets = new Map<string, PresetRuntimeTarget>([
      [
        'claude-code',
        {
          kind: 'external',
          providerId: 'claude-code-cli',
          defaultModel: 'default',
          profileProviders: { 'demo-proxy': 'claude-code--demo-proxy-cli' },
          profileDefaultModels: { 'demo-proxy': 'gpt-6.1-sol' },
        },
      ],
      [
        'codex',
        {
          kind: 'external',
          providerId: 'codex-cli',
          defaultModel: 'gpt-6.1-sol',
          profileProviders: { 'demo-proxy': 'codex--demo-proxy-cli' },
        },
      ],
      ['standard', { kind: 'native' }],
    ])

    const multiProfileState: DshModelDirectoryState = {
      current: { provider: 'claude-code-cli', model: 'gemini-4-neon', reasoningEffort: 'xhigh' },
      retainedEffort: 'xhigh',
      routable: false,
      status: 'ready',
      pending: null,
      error: null,
      failures: [],
      groups: [
        {
          id: 'claude-code-cli',
          name: 'ClaudeCode',
          models: [
            { id: 'default', name: 'Default (recommended)' },
            { id: 'glm-5.3', name: 'GLM-5.3' },
          ],
        },
        {
          id: 'claude-code--demo-proxy-cli',
          name: 'ClaudeCode · demo-proxy',
          models: [
            { id: 'gpt-6.1-sol', name: 'GPT-6.1-Sol' },
            {
              id: 'gemini-4-neon',
              name: 'Gemini 4 Neon',
              reasoning: {
                efforts: [
                  { id: 'high', name: 'high' },
                  { id: 'xhigh', name: 'xhigh' },
                ],
                defaultEffort: 'high',
              },
            },
          ],
        },
        {
          id: 'codex-cli',
          name: 'Codex',
          models: [{ id: 'gpt-6.1-sol', name: 'GPT-6.1-Sol' }],
        },
        {
          id: 'codex--demo-proxy-cli',
          name: 'Codex · demo-proxy',
          models: [{ id: 'gpt-6-astra', name: 'GPT-6-Astra' }],
        },
        {
          id: 'deepseek-account',
          name: 'DeepSeek',
          models: [{ id: 'deepseek-chat', name: 'DeepSeek V4' }],
        },
      ],
    }

    // 1. Legacy session with `externalLaunch` projection + old base provider (`claude-code-cli`)
    const withLaunchHint = filterModelDirectoryState(multiProfileState, 'claude-code', targets, {
      runtimeId: 'claude-code',
      profileId: 'demo-proxy',
    })
    expect(withLaunchHint.groups.map((g) => g.id)).toEqual(['claude-code--demo-proxy-cli'])
    expect(withLaunchHint.current).toEqual({
      provider: 'claude-code--demo-proxy-cli',
      model: 'gemini-4-neon',
      reasoningEffort: 'xhigh',
    })
    expect(withLaunchHint.routable).toBe(true)

    // 2. Legacy session even WITHOUT `externalLaunch` hint falls back to matching child profile group
    const withoutLaunchHint = filterModelDirectoryState(multiProfileState, 'claude-code', targets)
    expect(withoutLaunchHint.groups.map((g) => g.id)).toEqual(['claude-code--demo-proxy-cli'])
    expect(withoutLaunchHint.current?.provider).toBe('claude-code--demo-proxy-cli')
    expect(withoutLaunchHint.routable).toBe(true)

    // 3. New session already carrying non-exposed profile provider (`codex--demo-proxy-cli`)
    const codexProfile = filterModelDirectoryState(
      {
        ...multiProfileState,
        current: { provider: 'codex--demo-proxy-cli', model: 'gpt-6-astra' },
      },
      'codex',
      targets,
    )
    expect(codexProfile.groups.map((g) => g.id)).toEqual(['codex--demo-proxy-cli'])
    expect(codexProfile.current).toEqual({
      provider: 'codex--demo-proxy-cli',
      model: 'gpt-6-astra',
    })
    expect(codexProfile.routable).toBe(true)

    // 4. Uncataloged / removed model on active provider stays visible in trigger instead of "请选择模型"
    const removedModel = filterModelDirectoryState(
      {
        ...multiProfileState,
        current: { provider: 'claude-code--demo-proxy-cli', model: 'gemini-4-carbon' },
      },
      'claude-code',
      targets,
      { runtimeId: 'claude-code', profileId: 'demo-proxy' },
    )
    expect(removedModel.routable).toBe(false)
    expect(removedModel.groups[0]?.models.map((m) => [m.id, m.name])).toContainEqual([
      'gemini-4-carbon',
      'Gemini 4 Carbon',
    ])

    // 5. Native preset still hides all base and profile external providers
    const nativeFiltered = filterModelDirectoryState(multiProfileState, 'standard', targets)
    expect(nativeFiltered.groups.map((g) => g.id)).toEqual(['deepseek-account'])
  })

  it('reactively updates when externalLaunch projection changes on an active session', () => {
    let rawState: DshModelDirectoryState = {
      current: { provider: 'claude-code-cli', model: 'gemini-4-neon' },
      routable: false,
      status: 'ready',
      pending: null,
      error: null,
      failures: [],
      groups: [
        { id: 'claude-code-cli', name: 'ClaudeCode', models: [{ id: 'default', name: 'Default' }] },
        {
          id: 'claude-code--demo-proxy-cli',
          name: 'ClaudeCode · demo-proxy',
          models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
        },
      ],
    }
    const storeListeners = new Set<() => void>()
    const store = {
      getSnapshot: () => rawState,
      set: (next: DshModelDirectoryState) => {
        rawState = next
        for (const fn of storeListeners) fn()
      },
      subscribe: (fn: () => void) => {
        storeListeners.add(fn)
        return () => storeListeners.delete(fn)
      },
    }

    let launchState: { runtimeId: string; profileId: string } | null = null
    const launchListeners = new Set<() => void>()
    const presetFace = { getSnapshot: () => 'claude-code', subscribe: () => () => {} }
    const launchFace = {
      getSnapshot: () => launchState,
      subscribe: (fn: () => void) => {
        launchListeners.add(fn)
        return () => launchListeners.delete(fn)
      },
    }

    const restore = enhanceDirectory(
      { sessionId: 's-prof', store, load: async () => store.getSnapshot() },
      's-prof',
      {
        binding: () => ({
          session: {
            projections: {
              faceOf: (key: string) =>
                key === 'agentPreset' ? presetFace : key === 'externalLaunch' ? launchFace : undefined,
            },
          },
        }),
      },
    )

    launchState = { runtimeId: 'claude-code', profileId: 'demo-proxy' }
    for (const fn of launchListeners) fn()
    expect(store.getSnapshot().groups.map((g) => g.id)).toEqual(['claude-code--demo-proxy-cli'])
    expect(store.getSnapshot().current).toEqual({
      provider: 'claude-code--demo-proxy-cli',
      model: 'gemini-4-neon',
    })
    expect(store.getSnapshot().routable).toBe(true)

    restore()
  })
})
