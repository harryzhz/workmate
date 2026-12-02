import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AcpRuntimeClient } from '@workmate/runtime-acp'
import { CodexRuntimeClient } from '@workmate/runtime-codex'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAcpRuntime } from '../src/runtime/acp-runtime.js'
import { createCodexRuntime } from '../src/runtime/codex-runtime.js'
import { resolveRuntimeSpecs } from '../src/runtime/config.js'
import {
  isCustomProxyBaseUrl,
  prepareIsolatedCodexProbeEnv,
  probeProxyEndpointModels,
  reconcileAgyCatalogModels,
  reconcileClaudeProxyCatalogModels,
  reconcileCodexProxyCatalogModels,
  resolveAgyProfileCatalogHints,
  resolveClaudeProxyEndpoint,
  resolveCodexProxyEndpoint,
} from '../src/runtime/profile-model-catalog.js'
import {
  readAgySettingsFile,
  resolveCodexProfileToml,
  resolveRuntimeLaunchPlan,
} from '../src/runtime/profile-resolver.js'

const tempDirs: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('isCustomProxyBaseUrl & probeProxyEndpointModels', () => {
  it('filters official vendor endpoints and normalizes custom HTTP(S) proxy URLs', () => {
    expect(isCustomProxyBaseUrl('https://api.openai.com/v1')).toBeUndefined()
    expect(isCustomProxyBaseUrl('https://api.anthropic.com')).toBeUndefined()
    expect(isCustomProxyBaseUrl('https://generativelanguage.googleapis.com/v1beta')).toBeUndefined()
    expect(isCustomProxyBaseUrl('ftp://127.0.0.1:8787')).toBeUndefined()
    expect(isCustomProxyBaseUrl('not-a-url')).toBeUndefined()
    expect(isCustomProxyBaseUrl('http://127.0.0.1:8787/')).toBe('http://127.0.0.1:8787')
    expect(isCustomProxyBaseUrl('https://gateway.example.com/v1///')).toBe(
      'https://gateway.example.com/v1',
    )
  })

  it('probes OpenAI-compatible, Anthropic, and Gemini /v1beta model lists with appropriate headers', async () => {
    const seenRequests: Array<{ url: string; headers: Record<string, string> }> = []
    const fetchOpenAi: typeof fetch = vi.fn(async (input, init) => {
      seenRequests.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
      })
      return jsonResponse({
        data: [
          { id: 'gemini-4-carbon' },
          { id: 'gpt-6.1-sol', display_name: 'GPT-6.1-Sol' },
          { id: 'hidden-model', hidden: true },
          { id: 'gemini-4-carbon' },
        ],
      })
    }) as unknown as typeof fetch

    const openaiModels = await probeProxyEndpointModels({
      baseUrl: 'http://127.0.0.1:8787/v1',
      protocol: 'openai',
      token: 'demo-token',
      fetchFn: fetchOpenAi,
    })
    expect(openaiModels).toEqual([
      { id: 'gemini-4-carbon' },
      { id: 'gpt-6.1-sol', name: 'GPT-6.1-Sol' },
    ])
    expect(seenRequests[0]).toEqual({
      url: 'http://127.0.0.1:8787/v1/models',
      headers: {
        Accept: 'application/json',
        Authorization: 'Bearer demo-token',
      },
    })

    // Gemini falls back to /v1beta/models and strips `models/` prefixes
    const geminiUrls: string[] = []
    const fetchGemini: typeof fetch = vi.fn(async (input) => {
      const url = String(input)
      geminiUrls.push(url)
      if (url.endsWith('/v1/models')) return jsonResponse({ error: 'not found' }, 404)
      return jsonResponse({
        models: [
          { name: 'models/gemini-4-carbon', displayName: 'Gemini 4 Carbon' },
          { name: 'models/gemini-4-neon', displayName: 'Gemini 4 Neon' },
        ],
      })
    }) as unknown as typeof fetch

    const geminiModels = await probeProxyEndpointModels({
      baseUrl: 'http://127.0.0.1:8787',
      protocol: 'gemini',
      apiKey: 'demo-gem-key',
      fetchFn: fetchGemini,
    })
    expect(geminiUrls).toEqual([
      'http://127.0.0.1:8787/v1/models',
      'http://127.0.0.1:8787/v1beta/models',
    ])
    expect(geminiModels).toEqual([
      { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    ])

    // Network/404 failure degrades safely to undefined
    const fetchFail: typeof fetch = vi.fn(async () => {
      throw new Error('ECONNREFUSED')
    }) as unknown as typeof fetch
    await expect(
      probeProxyEndpointModels({
        baseUrl: 'http://127.0.0.1:19999',
        protocol: 'anthropic',
        token: 'demo',
        fetchFn: fetchFail,
      }),
    ).resolves.toBeUndefined()
  })
})

describe('Antigravity profile catalog reconciliation', () => {
  it('parses customModelsConfig and intersects ACP models with proxy models while keeping executable entries only', async () => {
    const dir = makeTempDir('agy-custom-models-')
    const settingsPath = join(dir, 'settings.json')
    writeFileSync(
      settingsPath,
      JSON.stringify({
        modelProvider: 'gemini',
        model: 'gpt-6.1-sol',
        customModelsConfig: {
          customModels: {
            'gemini-4-carbon': {
              label: 'Gemini 4 Carbon (Proxy)',
              modelName: 'gemini-api://gemini-4-carbon',
            },
            'gemini-4-neon': {
              label: 'Gemini 4 Neon (Proxy)',
              modelName: 'gemini-api://gemini-4-neon',
            },
            'gpt-6.1-sol': {
              label: 'GPT-6.1-Sol (Proxy)',
              modelName: 'gemini-api://gpt-6.1-sol',
            },
          },
        },
      }),
    )

    const meta = readAgySettingsFile(settingsPath)
    expect(meta.customModelIds).toContain('gemini-4-carbon')
    expect(meta.customModelIds).toContain('gemini-4-neon')
    expect(meta.customModelIds).toContain('gpt-6.1-sol')

    const rawAcpModels = [
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
      { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', reasoningEfforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
      { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', reasoningEfforts: ['low', 'high'], defaultEffort: 'high' },
      { id: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro', isDefault: true, reasoningEfforts: ['low', 'high'], defaultEffort: 'low' },
    ]

    // When preferredDefault (`gpt-6.1-sol`) is not executable by agy acp, the first executable intersection becomes default
    const reconciledFromSettings = reconcileAgyCatalogModels(rawAcpModels, {
      customModelIds: meta.customModelIds,
      preferredDefault: 'gpt-6.1-sol',
    })
    expect(reconciledFromSettings).toEqual([
      {
        id: 'gemini-4-carbon',
        name: 'Gemini 4 Carbon',
        isDefault: true,
        reasoningEfforts: ['low', 'medium', 'high'],
        defaultEffort: 'high',
      },
      {
        id: 'gemini-4-neon',
        name: 'Gemini 4 Neon',
        reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'high',
      },
    ])

    // Live proxy /v1/models takes precedence over stale settings.json customModels
    const reconciledFromProxy = reconcileAgyCatalogModels(rawAcpModels, {
      proxyModels: [{ id: 'gemini-4-neon' }],
      customModelIds: meta.customModelIds,
      preferredDefault: 'gemini-4-carbon',
      defaultReasoningEffort: 'xhigh',
    })
    expect(reconciledFromProxy).toEqual([
      {
        id: 'gemini-4-neon',
        name: 'Gemini 4 Neon',
        isDefault: true,
        reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'xhigh',
      },
    ])

    // Disjoint proxy set safely falls back to rawAcpModels so the picker is never blank
    expect(
      reconcileAgyCatalogModels(rawAcpModels, {
        proxyModels: [{ id: 'gpt-6.1-sol' }],
      }),
    ).toEqual(rawAcpModels)

    const hints = resolveAgyProfileCatalogHints(
      {
        id: 'demo-proxy',
        runtimeId: 'agy',
        name: 'Demo Proxy',
        source: 'user',
        configFile: settingsPath,
      },
      { GOOGLE_GEMINI_BASE_URL: 'http://127.0.0.1:8787', GEMINI_API_KEY: 'demo-key' },
    )
    expect(hints.proxyEndpoint).toEqual({
      baseUrl: 'http://127.0.0.1:8787',
      protocol: 'gemini',
      apiKey: 'demo-key',
    })

    // End-to-end probeModels integration via createAcpRuntime for Antigravity
    const agySpec = resolveRuntimeSpecs([]).find((s) => s.id === 'agy')!
    const fakePool = {
      probeCatalog: vi.fn().mockResolvedValue({
        models: [
          {
            id: 'gemini-4-neon',
            name: 'Gemini 4 Neon',
            thoughtLevels: [
              { id: 'low', name: 'Low' },
              { id: 'high', name: 'High' },
              { id: 'xhigh', name: 'XHigh' },
            ],
            defaultThoughtLevel: 'high',
          },
          {
            id: 'gemini-4-carbon',
            name: 'Gemini 4 Carbon',
            thoughtLevels: [
              { id: 'low', name: 'Low' },
              { id: 'high', name: 'High' },
            ],
            defaultThoughtLevel: 'high',
          },
          {
            id: 'gemini-3.1-pro',
            name: 'Gemini 3.1 Pro',
            thoughtLevels: [{ id: 'low', name: 'Low' }],
            defaultThoughtLevel: 'low',
          },
        ],
        modes: [],
        currentModelId: 'gemini-3.1-pro',
      }),
    }
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({
        data: [
          { id: 'gemini-4-carbon' },
          { id: 'gemini-4-neon' },
          { id: 'gpt-6-astra' },
          { id: 'gpt-6.1-sol' },
        ],
      }),
    )
    const agyRuntime = createAcpRuntime(agySpec, { pool: fakePool as never })
    const probedAgy = await agyRuntime.probeModels({
      id: 'demo-proxy',
      runtimeId: 'agy',
      name: 'Demo Proxy',
      source: 'user',
      configFile: settingsPath,
      env: { GOOGLE_GEMINI_BASE_URL: 'http://127.0.0.1:8787', GEMINI_API_KEY: 'demo-key' },
    })
    expect(probedAgy.map((m) => [m.id, Boolean(m.isDefault), m.reasoningEfforts])).toEqual([
      ['gemini-4-carbon', true, ['low', 'high']],
      ['gemini-4-neon', false, ['low', 'high', 'xhigh']],
    ])
  })
})

describe('Claude Code proxy profile model discovery', () => {
  it('skips proxy probe when settings.json declares modelPicker, and replaces leaked host catalog when env-only proxy is used', async () => {
    const dir = makeTempDir('claude-proxy-models-')
    const withPickerPath = join(dir, 'with-picker.json')
    writeFileSync(
      withPickerPath,
      JSON.stringify({
        env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8787', ANTHROPIC_AUTH_TOKEN: 'demo' },
        modelPicker: { options: [{ model: 'gpt-6.1-sol', label: 'GPT-6.1-Sol' }] },
      }),
    )

    const withPickerProfile = {
      id: 'with-picker',
      runtimeId: 'claude-code',
      name: 'With Picker',
      source: 'user' as const,
      configFile: withPickerPath,
    }
    expect(resolveClaudeProxyEndpoint(withPickerProfile, {})).toBeUndefined()

    const envOnlyProfile = {
      id: 'env-proxy',
      runtimeId: 'claude-code',
      name: 'Env Proxy',
      source: 'user' as const,
      env: {
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:8787',
        ANTHROPIC_AUTH_TOKEN: 'demo-token',
      },
      defaultModel: 'gemini-4-neon',
    }
    expect(resolveClaudeProxyEndpoint(envOnlyProfile, envOnlyProfile.env)).toEqual({
      baseUrl: 'http://127.0.0.1:8787',
      protocol: 'anthropic',
      token: 'demo-token',
    })

    const claudeSpec = resolveRuntimeSpecs([]).find((s) => s.id === 'claude-code')!
    const plan = resolveRuntimeLaunchPlan(claudeSpec, envOnlyProfile)
    const reconciled = reconcileClaudeProxyCatalogModels(
      {
        models: [{ id: 'leaked-host-model', name: 'Leaked' }],
        modes: [],
        thoughtLevels: [
          { id: 'default', name: 'Default' },
          { id: 'low', name: 'Low' },
          { id: 'high', name: 'High' },
        ],
      },
      [{ id: 'gemini-4-carbon' }, { id: 'gemini-4-neon' }],
      plan,
      claudeSpec,
    )
    expect(reconciled).toEqual([
      {
        id: 'gemini-4-carbon',
        name: 'gemini-4-carbon',
        reasoningEfforts: ['low', 'high'],
      },
      {
        id: 'gemini-4-neon',
        name: 'gemini-4-neon',
        isDefault: true,
        reasoningEfforts: ['low', 'high'],
      },
    ])

    // End-to-end probeModels integration via createAcpRuntime
    vi.spyOn(AcpRuntimeClient, 'probeCatalog').mockResolvedValue({
      models: [{ id: 'leaked-host-model', name: 'Leaked Host Model' }],
      modes: [],
      thoughtLevels: [
        { id: 'default', name: 'Default' },
        { id: 'medium', name: 'Medium' },
        { id: 'high', name: 'High' },
      ],
    })
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({ data: [{ id: 'gemini-4-carbon' }, { id: 'gemini-4-neon' }] }),
    )
    const runtime = createAcpRuntime(claudeSpec)
    const probed = await runtime.probeModels(envOnlyProfile)
    expect(probed.map((m) => [m.id, Boolean(m.isDefault), m.reasoningEfforts])).toEqual([
      ['gemini-4-carbon', false, ['medium', 'high']],
      ['gemini-4-neon', true, ['medium', 'high']],
    ])
  })
})

describe('Codex / TRAE isolated probing & custom proxy model catalog', () => {
  it('isolates standalone profile TOMLs from host model_catalog_json, inherits missing provider tables, and cleans up temp home', () => {
    const codexHome = makeTempDir('codex-isolation-')
    writeFileSync(
      join(codexHome, 'config.toml'),
      [
        'model_provider = "host_relay"',
        'model_catalog_json = "/tmp/host-polluted-catalog.json"',
        '',
        '[model_providers.shared_proxy]',
        'name = "Shared Proxy"',
        'base_url = "http://127.0.0.1:8787/v1"',
        'wire_api = "responses"',
      ].join('\n'),
    )
    writeFileSync(join(codexHome, 'auth.json'), '{"token":"demo"}')

    const personalToml = join(codexHome, 'personal.config.toml')
    writeFileSync(personalToml, 'model_provider = "openai"\nmodel = "gpt-6.1-sol"\n')

    const sharedProxyToml = join(codexHome, 'shared-proxy.config.toml')
    writeFileSync(sharedProxyToml, 'model_provider = "shared_proxy"\nmodel = "gpt-6.1-sol"\n')

    const codexSpec = resolveRuntimeSpecs([]).find((s) => s.id === 'codex')!

    const personalProfile = {
      id: 'personal',
      runtimeId: 'codex',
      name: 'personal',
      source: 'discovered' as const,
      cliProfile: 'personal',
      configFile: personalToml,
    }
    const personalPlan = resolveRuntimeLaunchPlan(codexSpec, personalProfile, {
      CODEX_HOME: codexHome,
    })
    const personalRes = resolveCodexProfileToml(codexSpec, personalProfile, personalPlan.env, false)
    expect(resolveCodexProxyEndpoint(personalProfile, personalPlan.env, personalRes)).toBeUndefined()

    const isolatedPersonal = prepareIsolatedCodexProbeEnv(
      codexSpec,
      personalProfile,
      personalPlan,
      personalRes,
    )!
    expect(isolatedPersonal).toBeDefined()
    const tempHome = isolatedPersonal.env.CODEX_HOME!
    expect(tempHome).not.toBe(codexHome)
    const tempConfig = readFileSync(join(tempHome, 'config.toml'), 'utf8')
    expect(tempConfig).toContain('model_provider = "openai"')
    expect(tempConfig).not.toContain('model_catalog_json')
    expect(existsSync(join(tempHome, 'auth.json'))).toBe(true)
    expect(isolatedPersonal.args).toEqual(['app-server', '--stdio'])
    isolatedPersonal.cleanup()
    expect(existsSync(tempHome)).toBe(false)

    // Standalone profile referencing a provider defined only in host config.toml
    const proxyProfile = {
      id: 'shared-proxy',
      runtimeId: 'codex',
      name: 'shared-proxy',
      source: 'discovered' as const,
      cliProfile: 'shared-proxy',
      configFile: sharedProxyToml,
    }
    const proxyPlan = resolveRuntimeLaunchPlan(codexSpec, proxyProfile, { CODEX_HOME: codexHome })
    const proxyRes = resolveCodexProfileToml(codexSpec, proxyProfile, proxyPlan.env, false)
    expect(resolveCodexProxyEndpoint(proxyProfile, proxyPlan.env, proxyRes)).toEqual({
      baseUrl: 'http://127.0.0.1:8787/v1',
      protocol: 'openai',
    })

    const isolatedProxy = prepareIsolatedCodexProbeEnv(codexSpec, proxyProfile, proxyPlan, proxyRes)!
    const proxyTempConfig = readFileSync(join(isolatedProxy.env.CODEX_HOME!, 'config.toml'), 'utf8')
    expect(proxyTempConfig).toContain('[model_providers.shared_proxy]')
    expect(proxyTempConfig).toContain('base_url = "http://127.0.0.1:8787/v1"')
    isolatedProxy.cleanup()
  })

  it('strips host top-level model_catalog_json for [profiles.<name>] sections switching model_provider', () => {
    const codexHome = makeTempDir('codex-section-isolation-')
    writeFileSync(
      join(codexHome, 'config.toml'),
      [
        'model_provider = "host_relay"',
        'model_catalog_json = "/tmp/host-catalog.json"',
        '',
        '[profiles.direct]',
        'model_provider = "openai"',
        'model = "gpt-6.1-sol"',
      ].join('\n'),
    )
    const codexSpec = resolveRuntimeSpecs([]).find((s) => s.id === 'codex')!
    const sectionProfile = {
      id: 'direct',
      runtimeId: 'codex',
      name: 'direct',
      source: 'discovered' as const,
      cliProfile: 'direct',
    }
    const plan = resolveRuntimeLaunchPlan(codexSpec, sectionProfile, { CODEX_HOME: codexHome })
    const res = resolveCodexProfileToml(codexSpec, sectionProfile, plan.env, false)
    const isolated = prepareIsolatedCodexProbeEnv(codexSpec, sectionProfile, plan, res)!
    expect(isolated).toBeDefined()
    const stripped = readFileSync(join(isolated.env.CODEX_HOME!, 'config.toml'), 'utf8')
    expect(stripped).not.toContain('model_catalog_json')
    expect(stripped).toContain('[profiles.direct]')
    isolated.cleanup()
  })

  it('reconciles custom proxy /v1/models for Codex profiles while enriching metadata from isolated CLI probe', async () => {
    const codexHome = makeTempDir('codex-proxy-e2e-')
    const proxyToml = join(codexHome, 'demo-proxy.config.toml')
    writeFileSync(
      proxyToml,
      [
        'model = "gpt-6.1-sol"',
        'model_reasoning_effort = "xhigh"',
        'model_provider = "demo_proxy"',
        '',
        '[model_providers.demo_proxy]',
        'name = "Demo Proxy"',
        'base_url = "http://127.0.0.1:8787/v1"',
        'wire_api = "responses"',
        'requires_openai_auth = false',
      ].join('\n'),
    )

    const codexSpec = resolveRuntimeSpecs([]).find((s) => s.id === 'codex')!
    const proxyProfile = {
      id: 'demo-proxy',
      runtimeId: 'codex',
      name: 'demo-proxy',
      source: 'discovered' as const,
      cliProfile: 'demo-proxy',
      configFile: proxyToml,
      defaultModel: 'gpt-6.1-sol',
      defaultReasoningEffort: 'xhigh',
    }

    const plan = resolveRuntimeLaunchPlan(codexSpec, proxyProfile, { CODEX_HOME: codexHome })
    const reconciled = reconcileCodexProxyCatalogModels(
      [{ id: 'gemini-4-carbon' }, { id: 'gpt-6.1-sol' }],
      [
        {
          id: 'gpt-6.1-sol',
          name: 'GPT 6.1 Sol',
          supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
          defaultReasoningEffort: 'medium',
          contextWindow: 1_000_000,
        },
        {
          id: 'gpt-6.2-sol',
          name: 'GPT 6.2 Sol',
          supportedReasoningEfforts: ['low', 'medium', 'high'],
        },
      ],
      plan,
      codexSpec,
    )
    expect(reconciled).toEqual([
      {
        id: 'gemini-4-carbon',
        name: 'gemini-4-carbon',
        contextWindow: 400_000,
        reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'medium',
      },
      {
        id: 'gpt-6.1-sol',
        name: 'GPT 6.1 Sol',
        contextWindow: 1_000_000,
        isDefault: true,
        reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultEffort: 'xhigh',
      },
    ])

    // Integration through createCodexRuntime.probeModels
    vi.spyOn(CodexRuntimeClient, 'probeModels').mockResolvedValue([
      {
        id: 'gpt-6.1-sol',
        name: 'GPT 6.1 Sol',
        supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultReasoningEffort: 'medium',
      },
      {
        id: 'gpt-5.5',
        name: 'GPT 5.5',
        supportedReasoningEfforts: ['low', 'high'],
      },
    ])
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({
        data: [
          { id: 'gemini-4-carbon' },
          { id: 'gemini-4-neon' },
          { id: 'gpt-6-astra' },
          { id: 'gpt-6.1-sol' },
        ],
      }),
    )

    const runtime = createCodexRuntime(codexSpec)
    const models = await runtime.probeModels(proxyProfile)
    expect(models.map((m) => m.id)).toEqual([
      'gemini-4-carbon',
      'gemini-4-neon',
      'gpt-6-astra',
      'gpt-6.1-sol',
    ])
    expect(models.find((m) => m.id === 'gpt-6.1-sol')).toMatchObject({
      isDefault: true,
      defaultEffort: 'xhigh',
      reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    })
  })
})
