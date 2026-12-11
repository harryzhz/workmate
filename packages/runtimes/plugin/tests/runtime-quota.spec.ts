import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CodexQuotaProbeError, CodexRpcError } from '@workmate/runtime-codex'
import {
  BUILTIN_RUNTIMES,
  ClaudeQuotaProbeError,
  RuntimeSubscriptionQuotaService,
  computeAccountFingerprint,
  isAgyApiOrProxyMode,
  isClaudeApiOrProxyMode,
  isCodexFamilyApiOrProxyMode,
  parseAgyQuotaJson,
  parseClaudeUsageResponse,
  parseCodexRateLimits,
  parseTraeInternalUsage,
  probeAgySubscriptionQuota,
  probeClaudeSubscriptionQuota,
  probeCodexFamilySubscriptionQuota,
  resolveRuntimeLaunchPlan,
  runClaudeStreamQuotaProbe,
  sanitizeQuotaError,
  type ExternalRuntimeDefinition,
  type ExternalRuntimeProfile,
  type RuntimeQuotaProbeOutcome,
} from '../src/index.js'
import { resolveCodexProfileToml } from '../src/runtime/profile-resolver.js'

const tempDirs: string[] = []

function makeTempDir(prefix = 'wm-quota-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const AGY_SPEC = BUILTIN_RUNTIMES.find((r) => r.id === 'agy')!
const CODEX_SPEC = BUILTIN_RUNTIMES.find((r) => r.id === 'codex')!
const TRAE_SPEC = BUILTIN_RUNTIMES.find((r) => r.id === 'trae')!
const CLAUDE_SPEC = BUILTIN_RUNTIMES.find((r) => r.id === 'claude-code')!

describe('Antigravity subscription quota probe & parser', () => {
  it('silently skips API key, Vertex/ADC, and custom proxy modes with zero subprocesses', async () => {
    const tmp = makeTempDir()
    const apiSettings = join(tmp, 'api-settings.json')
    writeFileSync(apiSettings, JSON.stringify({ modelProvider: 'gemini' }))
    const vertexSettings = join(tmp, 'vertex-settings.json')
    writeFileSync(
      vertexSettings,
      JSON.stringify({ gcp: { project: 'demo-proj', location: 'us-central1' } }),
    )

    expect(
      isAgyApiOrProxyMode({ authMethodId: 'gemini-api-key', env: {} }),
    ).toBe(true)
    expect(
      isAgyApiOrProxyMode({ authMethodId: 'agent-platform', env: {} }),
    ).toBe(true)
    expect(
      isAgyApiOrProxyMode({ env: { GEMINI_API_KEY: 'test-key-123' } }),
    ).toBe(true)
    expect(
      isAgyApiOrProxyMode({ env: { GOOGLE_GEMINI_BASE_URL: 'https://proxy.example.com/v1' } }),
    ).toBe(true)
    expect(
      isAgyApiOrProxyMode({ env: {}, settingsMeta: { modelProvider: 'gemini' } }),
    ).toBe(true)
    expect(
      isAgyApiOrProxyMode({ env: {}, settingsMeta: { hasGcpConfig: true } }),
    ).toBe(true)
    expect(
      isAgyApiOrProxyMode({
        authMethodId: 'oauth-personal',
        env: { GOOGLE_GEMINI_BASE_URL: 'https://cloudcode-pa.googleapis.com' },
      }),
    ).toBe(false)

    const runCommand = vi.fn()
    const apiProfile: ExternalRuntimeProfile = {
      id: 'proxy',
      runtimeId: 'agy',
      name: 'API Proxy',
      source: 'user',
      configFile: apiSettings,
      env: { GEMINI_API_KEY: 'key_demo', GOOGLE_GEMINI_BASE_URL: 'https://proxy.example.com' },
    }
    const vertexProfile: ExternalRuntimeProfile = {
      id: 'vertex',
      runtimeId: 'agy',
      name: 'Vertex',
      source: 'user',
      configFile: vertexSettings,
    }

    expect(
      await probeAgySubscriptionQuota(AGY_SPEC, apiProfile, {}, {
        runCommand,
        findBinary: () => '/usr/bin/agy',
        hasOAuthToken: () => true,
      }),
    ).toBeUndefined()
    expect(
      await probeAgySubscriptionQuota(AGY_SPEC, vertexProfile, {}, {
        runCommand,
        findBinary: () => '/usr/bin/agy',
        hasOAuthToken: () => true,
      }),
    ).toBeUndefined()
    expect(runCommand).not.toHaveBeenCalled()
  })

  it('parses agy usage --json groups, fractions, disabled buckets, and strips PII', () => {
    const nowMs = Date.UTC(2026, 11, 11, 12, 0, 0)
    const parsed = parseAgyQuotaJson(
      {
        account: { email: 'alice@example.com', id: 'acct_raw_999' },
        credits: { remaining_credits: 420.5, plan_name: 'gemini_pro' },
        quota: {
          groups: [
            {
              name: 'Gemini Models',
              description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon',
              buckets: [
                {
                  id: 'weekly_bucket',
                  name: 'Weekly limit',
                  window: 'weekly',
                  used_percentage: 73.1,
                  reset_time: '2026-12-13T00:00:00Z',
                },
                {
                  id: 'five_hour_bucket',
                  name: '5-hour window',
                  window: '5h',
                  remaining_fraction: 0.596,
                  reset_in_seconds: 1800,
                },
                {
                  id: 'disabled_bucket',
                  name: 'Extra quota',
                  disabled: true,
                },
              ],
            },
          ],
        },
      },
      { nowMs },
    )

    expect(parsed?.status).toBe('ok')
    if (parsed?.status !== 'ok') return
    expect(parsed.planName).toBe('Pro')
    expect(parsed.credits).toEqual({ balance: '420.5' })
    expect(parsed.accountFingerprint).toBe(computeAccountFingerprint('agy', 'acct_raw_999'))
    expect(parsed.groups).toHaveLength(1)
    expect(parsed.groups[0]?.description).toBe('Gemini 4 Neon, Gemini 4 Carbon')
    expect(parsed.groups[0]?.windows.map((w) => w.kind)).toEqual(['five_hour', 'weekly', 'other'])
    expect(parsed.groups[0]?.windows[0]).toMatchObject({
      kind: 'five_hour',
      label: '5 小时窗口',
      remainingPct: 59.6,
      resetsAtMs: nowMs + 1_800_000,
    })
    expect(parsed.groups[0]?.windows[1]).toMatchObject({
      kind: 'weekly',
      label: '周额度',
      remainingPct: 26.9,
      resetsAtMs: Date.parse('2026-12-13T00:00:00Z'),
    })
    expect(parsed.groups[0]?.windows[2]).toMatchObject({
      disabled: true,
    })

    const serialized = JSON.stringify(parsed)
    expect(serialized).not.toContain('alice@example.com')
    expect(serialized).not.toContain('acct_raw_999')
  })

  it('skips unauthenticated agy errors and surfaces sanitized error when OAuth token exists', async () => {
    const tmp = makeTempDir()
    const envWithHome = { HOME: tmp }
    const specWithHome = { ...AGY_SPEC, env: envWithHome }

    // Without OAuth token -> silently skipped
    const skipped = await probeAgySubscriptionQuota(specWithHome, undefined, {}, {
      findBinary: () => '/usr/bin/agy',
      hasOAuthToken: () => false,
      runCommand: async () => ({
        exitCode: 1,
        stdout: '',
        stderr: 'Error: You are not logged into Antigravity.',
      }),
    })
    expect(skipped).toBeUndefined()

    // With OAuth token + location restriction -> sanitized error (no email/path leak)
    const degraded = await probeAgySubscriptionQuota(specWithHome, undefined, {}, {
      findBinary: () => '/usr/bin/agy',
      hasOAuthToken: () => true,
      runCommand: async () => ({
        exitCode: 1,
        stdout: '',
        stderr:
          'Error: Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.',
      }),
      now: () => 1_700_000_000_000,
    })
    expect(degraded?.status).toBe('error')
    if (degraded?.status === 'error') {
      expect(degraded.error).toContain('地区')
      expect(degraded.error).not.toContain('/Users/')
    }

    // Also verifies ANTIGRAVITY_* session env vars are stripped before spawning `agy usage`
    let capturedEnv: NodeJS.ProcessEnv | undefined
    await probeAgySubscriptionQuota(
      {
        ...AGY_SPEC,
        env: { HOME: tmp, ANTIGRAVITY_CONVERSATION_ID: 'conv-1', ANTIGRAVITY_EXTRA: 'foo' },
      },
      undefined,
      {},
      {
        findBinary: () => '/usr/bin/agy',
        hasOAuthToken: () => true,
        runCommand: async (opts) => {
          capturedEnv = opts.env
          return { exitCode: 0, stdout: '{"groups":[]}', stderr: '' }
        },
      },
    )
    expect(capturedEnv?.ANTIGRAVITY_CONVERSATION_ID).toBeUndefined()
    expect(capturedEnv?.ANTIGRAVITY_EXTRA).toBeUndefined()
  })
})

describe('Codex & TRAE subscription quota probe & parser', () => {
  it('filters API/proxy profiles with zero subprocesses while keeping OpenAI subscription profiles', async () => {
    const tmp = makeTempDir()
    const codexHome = join(tmp, '.codex')
    mkdirSync(codexHome, { recursive: true })
    writeFileSync(
      join(codexHome, 'config.toml'),
      [
        'model_provider = "custom-proxy"',
        '',
        '[model_providers.custom-proxy]',
        'base_url = "https://proxy.example.com/v1"',
        'requires_openai_auth = false',
        'env_key = "CUSTOM_API_KEY"',
      ].join('\n'),
    )
    const personalPath = join(codexHome, 'personal.config.toml')
    writeFileSync(personalPath, 'model_provider = "openai"\nmodel = "gpt-6.1-sol"\n')

    const spec = { ...CODEX_SPEC, env: { CODEX_HOME: codexHome } }
    const defaultPlan = resolveRuntimeLaunchPlan(spec)
    expect(isCodexFamilyApiOrProxyMode(spec, undefined, defaultPlan, undefined)).toBe(true)

    const personalProfile: ExternalRuntimeProfile = {
      id: 'personal',
      runtimeId: 'codex',
      name: 'personal',
      source: 'discovered',
      cliProfile: 'personal',
      configFile: personalPath,
    }
    const personalPlan = resolveRuntimeLaunchPlan(spec, personalProfile)
    const personalToml = resolveCodexProfileToml(spec, personalProfile, personalPlan.env, false)
    expect(isCodexFamilyApiOrProxyMode(spec, personalProfile, personalPlan, personalToml)).toBe(
      false,
    )

    const probeSpy = vi.fn()
    const defaultRes = await probeCodexFamilySubscriptionQuota(spec, undefined, {}, {
      findBinary: () => '/usr/bin/codex',
      probeAccountQuota: probeSpy,
    })
    expect(defaultRes).toBeUndefined()
    expect(probeSpy).not.toHaveBeenCalled()

    // OPENAI_BASE_URL proxy on explicit `model_provider = "openai"` MUST skip Codex & TRAE
    const openaiProxySpec = {
      ...CODEX_SPEC,
      env: { CODEX_HOME: codexHome, OPENAI_BASE_URL: 'https://gateway.example.com/v1' },
    }
    const openaiProxyPlan = resolveRuntimeLaunchPlan(openaiProxySpec, personalProfile)
    expect(
      isCodexFamilyApiOrProxyMode(openaiProxySpec, personalProfile, openaiProxyPlan, personalToml),
    ).toBe(true)

    // Host OPENAI_API_KEY must NOT skip Codex (Codex still prefers ChatGPT auth.json),
    // while an explicit profile.env.OPENAI_API_KEY MUST skip statically.
    const cleanHome = join(tmp, '.codex-clean')
    mkdirSync(cleanHome, { recursive: true })
    const hostKeySpec = {
      ...CODEX_SPEC,
      env: { CODEX_HOME: cleanHome, OPENAI_API_KEY: 'sk-host-ambient' },
    }
    const hostKeyPlan = resolveRuntimeLaunchPlan(hostKeySpec)
    expect(isCodexFamilyApiOrProxyMode(hostKeySpec, undefined, hostKeyPlan, undefined)).toBe(false)

    const apiKeyProfile: ExternalRuntimeProfile = {
      id: 'api-only',
      runtimeId: 'codex',
      name: 'API Only',
      source: 'user',
      env: { OPENAI_API_KEY: 'sk-profile-explicit' },
    }
    const apiKeyPlan = resolveRuntimeLaunchPlan(
      { ...CODEX_SPEC, env: { CODEX_HOME: cleanHome } },
      apiKeyProfile,
    )
    expect(
      isCodexFamilyApiOrProxyMode(
        { ...CODEX_SPEC, env: { CODEX_HOME: cleanHome } },
        apiKeyProfile,
        apiKeyPlan,
        undefined,
      ),
    ).toBe(true)

    // TRAE default is NOT skipped by ambient OPENAI_BASE_URL unless provider is explicitly openai
    const traeCleanHome = join(tmp, '.trae-clean')
    mkdirSync(traeCleanHome, { recursive: true })
    const traeAmbientProxySpec = {
      ...TRAE_SPEC,
      env: { TRAE_HOME: traeCleanHome, OPENAI_BASE_URL: 'https://gateway.example.com/v1' },
    }
    expect(
      isCodexFamilyApiOrProxyMode(
        traeAmbientProxySpec,
        undefined,
        resolveRuntimeLaunchPlan(traeAmbientProxySpec),
        undefined,
      ),
    ).toBe(false)
  })

  it('parses Codex rate limits (5h/weekly/monthly, multi-limit, credits, zero PII)', () => {
    const nowMs = Date.UTC(2026, 11, 11, 12, 0, 0)
    const outcome = parseCodexRateLimits(
      'codex',
      {
        account: { type: 'chatgpt', email: 'bob@example.com', planType: 'pro' },
        requiresOpenaiAuth: true,
        userId: 'user_secret_123',
      },
      {
        accountId: 'acct_secret_456',
        rateLimitsByLimitId: {
          codex: {
            limitId: 'codex',
            limitName: null,
            primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: 1_798_105_352 },
            secondary: { usedPercent: 60.5, windowDurationMins: 10_080, resetsAt: 1_798_500_000 },
            credits: { hasCredits: true, unlimited: false, balance: '56868.0662215' },
            planType: 'pro',
          },
        },
      },
      nowMs,
    )

    expect(outcome?.status).toBe('ok')
    if (outcome?.status !== 'ok') return
    expect(outcome.planName).toBe('Pro')
    expect(outcome.credits).toEqual({ balance: '56868.07' })
    expect(outcome.accountFingerprint).toBe(computeAccountFingerprint('codex', 'user_secret_123'))
    expect(outcome.groups).toHaveLength(1)
    expect(outcome.groups[0]?.name).toBe('')
    expect(outcome.groups[0]?.windows).toEqual([
      {
        id: 'primary_five_hour',
        kind: 'five_hour',
        label: '5 小时窗口',
        remainingPct: 70,
        resetsAtMs: 1_798_105_352_000,
      },
      {
        id: 'secondary_weekly',
        kind: 'weekly',
        label: '周额度',
        remainingPct: 39.5,
        resetsAtMs: 1_798_500_000_000,
      },
    ])

    const json = JSON.stringify(outcome)
    expect(json).not.toContain('bob@example.com')
    expect(json).not.toContain('acct_secret_456')
    expect(json).not.toContain('user_secret_123')
  })

  it('parses TRAE internal usage and quietly skips 401 unauthorized responses', async () => {
    const parsed = parseTraeInternalUsage(
      'trae',
      { account: { type: 'trae', userId: 'trae_uid_001' } },
      {
        usage: {
          usage_percent: 24.5,
          quota_remaining: 755,
          quota_limit: 1000,
          reset_time: '2026-12-18T00:00:00Z',
          plan_name: 'pro',
        },
        dailyUsage: [
          { quotaKey: 'Doubao-Seed-2.0-Code', model: 'fallback-name', used_percent: 40, reset_time: '2026-12-12T00:00:00Z' },
        ],
      },
      1_700_000_000_000,
    )

    expect(parsed?.status).toBe('ok')
    if (parsed?.status === 'ok') {
      expect(parsed.planName).toBe('Pro')
      expect(parsed.groups).toHaveLength(2)
      expect(parsed.groups[0]?.windows[0]).toMatchObject({
        kind: 'weekly',
        label: '周额度',
        remainingPct: 75.5,
        remainingAmount: 755,
        limitAmount: 1000,
      })
      expect(parsed.groups[1]?.windows[0]).toMatchObject({
        kind: 'daily',
        label: '日额度 · Doubao-Seed-2.0-Code',
        remainingPct: 60,
      })
      expect(JSON.stringify(parsed)).not.toContain('trae_uid_001')
    }

    // 401 unauthorized on model/internalUsage/read -> skipped silently
    const tmp = makeTempDir()
    const traeSpec = { ...TRAE_SPEC, env: { TRAE_HOME: tmp } }
    const unauth = await probeCodexFamilySubscriptionQuota(traeSpec, undefined, {}, {
      findBinary: () => '/usr/bin/traecli',
      probeAccountQuota: async () => {
        throw new CodexRpcError('model/internalUsage/read', {
          code: -32603,
          message: 'Trae ide_user_ent_usage returned status 401 Unauthorized',
        })
      },
    })
    expect(unauth).toBeUndefined()

    // CodexQuotaProbeError (e.g. quota RPC timeout after account/read confirmed) preserves real accountFingerprint
    const timeoutOutcome = await probeCodexFamilySubscriptionQuota(
      { ...CODEX_SPEC, env: { CODEX_HOME: tmp } },
      undefined,
      {},
      {
        findBinary: () => '/usr/bin/codex',
        probeAccountQuota: async () => {
          throw new CodexQuotaProbeError('codex account quota probe timed out after 12000ms', {
            mode: 'chatgpt',
            method: 'account/rateLimits/read',
            accountRead: {
              account: { type: 'chatgpt', planType: 'pro' },
              requiresOpenaiAuth: true,
              workspaceRouting: { chatgptAccountId: 'ws_acct_real' },
            },
          })
        },
      },
    )
    expect(timeoutOutcome?.status).toBe('error')
    if (timeoutOutcome?.status === 'error') {
      expect(timeoutOutcome.accountFingerprint).toBe(
        computeAccountFingerprint('codex', 'ws_acct_real'),
      )
      expect(timeoutOutcome.error).toContain('超时')
    }

    // Non-auth RPC error without accountRead -> returns error with undefined fingerprint (never fabricated)
    const netErr = await probeCodexFamilySubscriptionQuota(traeSpec, undefined, {}, {
      findBinary: () => '/usr/bin/traecli',
      probeAccountQuota: async () => {
        throw new CodexRpcError('model/internalUsage/read', {
          code: -32603,
          message: 'network timeout while contacting upstream',
        })
      },
    })
    expect(netErr?.status).toBe('error')
    expect(netErr?.accountFingerprint).toBeUndefined()
  })
})

describe('Claude Code subscription quota probe & parser', () => {
  it('filters API key, auth token, custom proxy, and cloud backends with zero subprocesses', async () => {
    const tmp = makeTempDir()
    const claudeDir = join(tmp, '.claude')
    mkdirSync(claudeDir, { recursive: true })
    writeFileSync(
      join(claudeDir, 'settings.json'),
      JSON.stringify({
        env: {
          ANTHROPIC_AUTH_TOKEN: 'tok_proxy_demo',
          ANTHROPIC_BASE_URL: 'https://proxy.example.com/anthropic',
        },
      }),
    )

    expect(isClaudeApiOrProxyMode({ env: { ANTHROPIC_API_KEY: 'sk-ant-demo' } })).toBe(true)
    expect(isClaudeApiOrProxyMode({ env: { ANTHROPIC_AUTH_TOKEN: 'tok-demo' } })).toBe(true)
    expect(
      isClaudeApiOrProxyMode({ env: { ANTHROPIC_BASE_URL: 'https://proxy.example.com' } }),
    ).toBe(true)
    expect(isClaudeApiOrProxyMode({ env: { CLAUDE_CODE_USE_BEDROCK: '1' } })).toBe(true)
    expect(isClaudeApiOrProxyMode({ env: {}, hasApiKeyHelper: true })).toBe(true)
    expect(
      isClaudeApiOrProxyMode({
        env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' },
      }),
    ).toBe(false)

    // settings.json with top-level apiKeyHelper skips with zero subprocesses
    const helperDir = join(tmp, '.claude-helper')
    mkdirSync(helperDir, { recursive: true })
    writeFileSync(
      join(helperDir, 'settings.json'),
      JSON.stringify({ apiKeyHelper: '/usr/local/bin/get-anthropic-key' }),
    )
    const probeStream = vi.fn()
    const res = await probeClaudeSubscriptionQuota(
      { ...CLAUDE_SPEC, env: { CLAUDE_CONFIG_DIR: claudeDir } },
      undefined,
      {},
      { findBinary: () => '/usr/bin/claude', probeStream },
    )
    const helperRes = await probeClaudeSubscriptionQuota(
      { ...CLAUDE_SPEC, env: { CLAUDE_CONFIG_DIR: helperDir } },
      undefined,
      {},
      { findBinary: () => '/usr/bin/claude', probeStream },
    )
    expect(res).toBeUndefined()
    expect(helperRes).toBeUndefined()
    expect(probeStream).not.toHaveBeenCalled()
  })

  it('handles real subprocess early-exit EPIPE, stderr draining, and stdout cap safely without crashing host', async () => {
    // 1. Subprocess exits immediately before reading stdin -> EPIPE must NOT crash, returns undefined
    const earlyExit = await runClaudeStreamQuotaProbe({
      command: process.execPath,
      args: ['-e', 'process.exit(0)'],
      env: process.env,
      timeoutMs: 3_000,
    })
    expect(earlyExit).toBeUndefined()

    // 2. Subprocess confirms OAuth initialize, floods >8KB stderr, then exits before get_usage response
    const scriptAfterInit = [
      'process.stdin.setEncoding("utf8");',
      'let buf = "";',
      'process.stdin.on("data", (d) => {',
      '  buf += d;',
      '  if (buf.includes("wm_init")) {',
      '    process.stderr.write("x".repeat(12000) + " upstream down");',
      '    process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: "wm_init", response: { account: { tokenSource: "oauth", apiProvider: "firstParty", organizationUuid: "org_real_99" } } } }) + "\\n");',
      '    setTimeout(() => process.exit(1), 15);',
      '  }',
      '});',
    ].join('')
    let afterInitErr: unknown
    try {
      await runClaudeStreamQuotaProbe({
        command: process.execPath,
        args: ['-e', scriptAfterInit],
        env: process.env,
        timeoutMs: 3_000,
      })
    } catch (err) {
      afterInitErr = err
    }
    expect(afterInitErr).toBeInstanceOf(ClaudeQuotaProbeError)
    const typed = afterInitErr as ClaudeQuotaProbeError
    expect(typed.stderrTail?.length ?? 0).toBeLessThanOrEqual(4096)
    expect(typed.stderrTail).toContain('upstream down')

    // 3. probeClaudeSubscriptionQuota converts ClaudeQuotaProbeError to error outcome with real fingerprint,
    //    and skips generic pre-init errors
    const cleanDir = makeTempDir('wm-claude-clean-')
    const cleanSpec = { ...CLAUDE_SPEC, env: { CLAUDE_CONFIG_DIR: cleanDir } }
    const degraded = await probeClaudeSubscriptionQuota(cleanSpec, undefined, {}, {
      findBinary: () => '/usr/bin/claude',
      probeStream: async () => {
        throw typed
      },
    })
    expect(degraded?.status).toBe('error')
    expect(degraded?.accountFingerprint).toBe(
      computeAccountFingerprint('claude-code', 'org_real_99'),
    )
    const preInitSkip = await probeClaudeSubscriptionQuota(cleanSpec, undefined, {}, {
      findBinary: () => '/usr/bin/claude',
      probeStream: async () => {
        throw new Error('ENOENT spawn failure')
      },
    })
    expect(preInitSkip).toBeUndefined()
  })

  it('parses Claude stream-json usage, rejects non-subscription tokenSource, and strips PII', () => {
    // Rejects API-key tokenSource even if rate_limits were somehow present
    expect(
      parseClaudeUsageResponse(
        { account: { tokenSource: 'ANTHROPIC_API_KEY', apiProvider: 'firstParty' } },
        { rate_limits_available: true, rate_limits: { five_hour: { utilization: 10 } } },
      ),
    ).toBeUndefined()

    // Rejects rate_limits_available: false
    expect(
      parseClaudeUsageResponse(
        { account: { tokenSource: 'oauth', apiProvider: 'firstParty' } },
        { rate_limits_available: false, rate_limits: null },
      ),
    ).toBeUndefined()

    const parsed = parseClaudeUsageResponse(
      {
        account: {
          tokenSource: 'oauth',
          apiProvider: 'firstParty',
          email: 'carol@example.com',
          organizationUuid: 'org-uuid-secret',
        },
      },
      {
        subscription_type: 'max',
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 22.5, resets_at: '2026-12-11T15:00:00Z' },
          seven_day: { utilization: 61, resets_at: '2026-12-17T00:00:00Z' },
          seven_day_opus: { utilization: 15, resets_at: '2026-12-17T00:00:00Z' },
          model_scoped: [
            { display_name: 'Claude Sonnet 5.5', model_name: 'sonnet-raw', utilization: 35, resets_at: '2026-12-17T00:00:00Z' },
          ],
        },
      },
      Date.UTC(2026, 11, 11, 12, 0, 0),
    )

    expect(parsed?.status).toBe('ok')
    if (parsed?.status !== 'ok') return
    expect(parsed.planName).toBe('Max')
    expect(parsed.groups).toHaveLength(2)
    expect(parsed.groups[0]?.windows.map((w) => [w.kind, w.remainingPct])).toEqual([
      ['five_hour', 77.5],
      ['weekly', 39],
    ])
    expect(parsed.groups[1]?.windows[0]).toMatchObject({
      label: '周额度 · Opus',
      remainingPct: 85,
    })
    expect(parsed.groups[1]?.windows[1]).toMatchObject({
      label: '周额度 · Claude Sonnet 5.5',
      remainingPct: 65,
    })

    const json = JSON.stringify(parsed)
    expect(json).not.toContain('carol@example.com')
    expect(json).not.toContain('org-uuid-secret')
  })
})

describe('RuntimeSubscriptionQuotaService (cache, singleflight, dedup, stale, concurrency, abort)', () => {
  function makeStubRuntime(
    id: string,
    displayName: string,
    probe: ExternalRuntimeDefinition['probeSubscriptionQuota'],
  ): ExternalRuntimeDefinition {
    return {
      id,
      displayName,
      description: '',
      providerId: `${id}-cli`,
      defaultModel: 'default',
      fallbackModels: [],
      probeModels: async () => [],
      createDriver: () => {
        throw new Error('not used')
      },
      ...(probe ? { probeSubscriptionQuota: probe } : {}),
    }
  }

  it('caches within TTL, coalesces concurrent requests via singleflight, and bypasses TTL on refresh', async () => {
    let clock = 1_000_000
    let probeCalls = 0
    const runtime = makeStubRuntime('agy', 'Antigravity', async () => {
      probeCalls += 1
      await new Promise((r) => setTimeout(r, 15))
      return {
        status: 'ok',
        accountFingerprint: 'fp_agy_1',
        planName: 'Pro',
        groups: [
          {
            id: 'g1',
            name: '',
            windows: [{ id: 'w5', kind: 'five_hour', label: '5 小时窗口', remainingPct: 80 }],
          },
        ],
        fetchedAtMs: clock,
      }
    })

    const svc = new RuntimeSubscriptionQuotaService({
      getTargets: () => [{ runtime }],
      ttlMs: 300_000,
      now: () => clock,
    })

    // 4 concurrent callers coalesce into 1 probe
    const [a, b, c, d] = await Promise.all([svc.list(), svc.list(), svc.list(), svc.list()])
    expect(probeCalls).toBe(1)
    expect(a.items).toHaveLength(1)
    expect(b.items).toEqual(a.items)
    expect(c.items).toEqual(a.items)
    expect(d.items).toEqual(a.items)
    // Internal fingerprint is never exposed in wire DTO
    expect('accountFingerprint' in a.items[0]!).toBe(false)

    // Subsequent call within TTL returns cached snapshot
    clock += 60_000
    await svc.list()
    expect(probeCalls).toBe(1)

    // Explicit refresh bypasses TTL
    await svc.list({ refresh: true })
    expect(probeCalls).toBe(2)

    // After TTL expires, next call re-probes automatically
    clock += 300_001
    await svc.list()
    expect(probeCalls).toBe(3)

    svc.dispose()
  })

  it('deduplicates multiple profiles pointing to the same account fingerprint and prefers ok over error', async () => {
    const profileA: ExternalRuntimeProfile = {
      id: 'work',
      runtimeId: 'codex',
      name: 'Work',
      source: 'user',
    }
    const profileB: ExternalRuntimeProfile = {
      id: 'personal',
      runtimeId: 'codex',
      name: 'Personal',
      source: 'discovered',
    }

    const runtime = makeStubRuntime('codex', 'Codex', async (profile) => {
      if (!profile) {
        return {
          status: 'error',
          accountFingerprint: 'shared_fp',
          error: 'temporary network error',
          fetchedAtMs: 1000,
        }
      }
      if (profile.id === 'work') {
        return {
          status: 'ok',
          accountFingerprint: 'shared_fp',
          planName: 'Plus',
          groups: [
            {
              id: 'codex',
              name: '',
              windows: [{ id: 'w5', kind: 'five_hour', label: '5 小时窗口', remainingPct: 64 }],
            },
          ],
          fetchedAtMs: 1000,
        }
      }
      return {
        status: 'ok',
        accountFingerprint: 'shared_fp',
        planName: 'Plus',
        groups: [
          {
            id: 'codex',
            name: '',
            windows: [{ id: 'w5', kind: 'five_hour', label: '5 小时窗口', remainingPct: 64 }],
          },
        ],
        fetchedAtMs: 1000,
      }
    })

    const svc = new RuntimeSubscriptionQuotaService({
      getTargets: () => [{ runtime }, { runtime, profile: profileA }, { runtime, profile: profileB }],
      now: () => 2000,
    })

    const res = await svc.list()
    expect(res.items).toHaveLength(1)
    expect(res.items[0]).toMatchObject({
      runtimeId: 'codex',
      profileId: 'work',
      profileName: 'Work',
      status: 'ok',
      planName: 'Plus',
    })
    svc.dispose()
  })

  it('falls back to stale cached snapshot within 1h on transient error, and degrades to error after expiry', async () => {
    let clock = 10_000
    let failNext = false
    const runtime = makeStubRuntime('agy', 'Antigravity', async (): Promise<RuntimeQuotaProbeOutcome> => {
      if (failNext) {
        return {
          status: 'error',
          accountFingerprint: 'fp_agy',
          error: '额度查询超时，请稍后刷新重试',
          fetchedAtMs: clock,
        }
      }
      return {
        status: 'ok',
        accountFingerprint: 'fp_agy',
        planName: 'Pro',
        groups: [
          {
            id: 'gemini',
            name: 'Gemini Models',
            windows: [{ id: 'w5', kind: 'five_hour', label: '5 小时窗口', remainingPct: 75 }],
          },
        ],
        fetchedAtMs: clock,
      }
    })

    const svc = new RuntimeSubscriptionQuotaService({
      getTargets: () => [{ runtime }],
      ttlMs: 300_000,
      staleMaxAgeMs: 3_600_000,
      now: () => clock,
    })

    const first = await svc.list()
    expect(first.items[0]?.status).toBe('ok')
    expect(first.items[0]?.stale).toBeUndefined()

    // 10 min later, probe fails -> serves stale snapshot with preserved windows
    clock += 600_000
    failNext = true
    const stale = await svc.list({ refresh: true })
    expect(stale.items[0]?.status).toBe('ok')
    expect(stale.items[0]?.stale).toBe(true)
    expect(stale.items[0]?.groups).toHaveLength(1)
    expect(stale.items[0]?.error).toContain('超时')

    // Beyond 1h stale window -> degrades cleanly to status: 'error'
    clock += 3_700_000
    const errored = await svc.list({ refresh: true })
    expect(errored.items[0]?.status).toBe('error')
    expect(errored.items[0]?.groups).toEqual([])
    expect(errored.items[0]?.error).toContain('超时')

    svc.dispose()
  })

  it('bounds probe concurrency and aborts in-flight probes on caller cancel or dispose()', async () => {
    let active = 0
    let maxObserved = 0
    let abortedCount = 0

    const runtimes = Array.from({ length: 6 }, (_, i) =>
      makeStubRuntime(`rt-${i}`, `RT ${i}`, async (_profile, opts) => {
        active += 1
        maxObserved = Math.max(maxObserved, active)
        try {
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, 25)
            opts?.signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(t)
                abortedCount += 1
                reject(new Error('aborted'))
              },
              { once: true },
            )
          })
          return {
            status: 'ok',
            accountFingerprint: `fp_${i}`,
            groups: [
              {
                id: 'g',
                name: '',
                windows: [{ id: 'w', kind: 'five_hour', label: '5 小时窗口', remainingPct: 50 }],
              },
            ],
            fetchedAtMs: Date.now(),
          }
        } finally {
          active -= 1
        }
      }),
    )

    const svc = new RuntimeSubscriptionQuotaService({
      getTargets: () => runtimes.map((runtime) => ({ runtime })),
      maxConcurrency: 2,
    })

    const res = await svc.list()
    expect(res.items).toHaveLength(6)
    expect(maxObserved).toBeLessThanOrEqual(2)

    // Cancel single caller aborts underlying in-flight probes
    const controller = new AbortController()
    const pending = svc.list({ refresh: true, signal: controller.signal })
    await new Promise((r) => setTimeout(r, 5))
    controller.abort(new Error('caller cancelled'))
    await expect(pending).rejects.toThrow(/caller cancelled/)
    expect(abortedCount).toBeGreaterThan(0)

    svc.dispose()
    expect((await svc.list()).items).toEqual([])
  })

  it('sanitizes emails, tokens, and host paths out of error messages', () => {
    const sanitized = sanitizeQuotaError(
      new Error('Failed for alice@example.com with sk-1234567890abcdef at /Users/demo/secret.json'),
    )
    expect(sanitized).not.toContain('alice@example.com')
    expect(sanitized).not.toContain('sk-1234567890abcdef')
    expect(sanitized).not.toContain('/Users/demo/secret.json')
  })

  it('matches 1h stale fallback and multi-profile dedup via lastFingerprintBySlot even when error omits fingerprint', async () => {
    let clock = 100_000
    let failPersonal = false
    const personal: ExternalRuntimeProfile = {
      id: 'personal',
      runtimeId: 'agy',
      name: 'Personal',
      source: 'user',
    }
    const runtime = makeStubRuntime('agy', 'Antigravity', async (profile) => {
      if (profile?.id === 'personal' && failPersonal) {
        // Error omits remote accountFingerprint -> must resolve via lastFingerprintBySlot
        return {
          status: 'error',
          error: '额度查询超时，请稍后刷新重试',
          fetchedAtMs: clock,
        }
      }
      return {
        status: 'ok',
        accountFingerprint: 'fp_real_account',
        planName: 'Pro',
        groups: [
          {
            id: 'gemini',
            name: 'Gemini Models',
            windows: [{ id: 'w5', kind: 'five_hour', label: '5 小时窗口', remainingPct: 72 }],
          },
        ],
        fetchedAtMs: clock,
      }
    })

    // Single slot: ok -> error without fingerprint -> hits stale: true
    const singleSvc = new RuntimeSubscriptionQuotaService({
      getTargets: () => [{ runtime, profile: personal }],
      now: () => clock,
    })
    const okRes = await singleSvc.list()
    expect(okRes.items).toHaveLength(1)
    expect(okRes.items[0]?.status).toBe('ok')

    clock += 600_000
    failPersonal = true
    const staleRes = await singleSvc.list({ refresh: true })
    expect(staleRes.items).toHaveLength(1)
    expect(staleRes.items[0]?.status).toBe('ok')
    expect(staleRes.items[0]?.stale).toBe(true)
    expect(staleRes.items[0]?.groups[0]?.windows[0]?.remainingPct).toBe(72)
    singleSvc.dispose()

    // Multi-profile pointing to same account: both succeed once, then personal errors without fingerprint
    // -> dedup resolves personal's error to the same account and suppresses duplicate error tile
    failPersonal = false
    const multiSvc = new RuntimeSubscriptionQuotaService({
      getTargets: () => [{ runtime }, { runtime, profile: personal }],
      now: () => clock,
    })
    expect((await multiSvc.list()).items).toHaveLength(1)
    failPersonal = true
    const dedupRes = await multiSvc.list({ refresh: true })
    expect(dedupRes.items).toHaveLength(1)
    expect(dedupRes.items[0]?.status).toBe('ok')
    expect(dedupRes.items[0]?.stale).toBeUndefined()
    multiSvc.dispose()
  })

  it('prevents stale activeRun reuse after cancel and blocks cross-generation writeback after invalidate()', async () => {
    let probeRun = 0
    let releaseFirstRun!: () => void
    const firstStarted = new Promise<void>((r) => {
      releaseFirstRun = r
    })
    let unblockFirst!: () => void
    const firstGate = new Promise<void>((r) => {
      unblockFirst = r
    })

    const runtime = makeStubRuntime('codex', 'Codex', async (_profile, opts) => {
      const current = ++probeRun
      if (current === 1) {
        releaseFirstRun()
        await new Promise<void>((resolve) => {
          opts?.signal?.addEventListener('abort', () => resolve(), { once: true })
          void firstGate.then(resolve)
        })
        return {
          status: 'ok',
          accountFingerprint: 'fp_old',
          planName: 'Free',
          groups: [
            {
              id: 'g',
              name: '',
              windows: [{ id: 'w', kind: 'five_hour', label: '5 小时窗口', remainingPct: 10 }],
            },
          ],
          fetchedAtMs: 1000,
        }
      }
      return {
        status: 'ok',
        accountFingerprint: 'fp_new',
        planName: 'Pro',
        groups: [
          {
            id: 'g',
            name: '',
            windows: [{ id: 'w', kind: 'five_hour', label: '5 小时窗口', remainingPct: 90 }],
          },
        ],
        fetchedAtMs: 2000,
      }
    })

    const svc = new RuntimeSubscriptionQuotaService({
      getTargets: () => [{ runtime }],
      ttlMs: 300_000,
    })

    // 1. Caller cancels immediately -> next caller must NOT reuse aborted run
    const ac = new AbortController()
    const cancelledCall = svc.list({ signal: ac.signal })
    await firstStarted
    ac.abort(new Error('cancel-1'))
    await expect(cancelledCall).rejects.toThrow(/cancel-1/)

    const immediateNext = await svc.list()
    expect(probeRun).toBe(2)
    expect(immediateNext.items[0]?.planName).toBe('Pro')
    expect(immediateNext.items[0]?.groups[0]?.windows[0]?.remainingPct).toBe(90)

    // 2. invalidate() while an older run is still in flight prevents older run from overwriting cache
    let genProbeCount = 0
    let resolveGen1!: (v: RuntimeQuotaProbeOutcome) => void
    const gen1Promise = new Promise<RuntimeQuotaProbeOutcome>((r) => {
      resolveGen1 = r
    })
    const genRuntime = makeStubRuntime('agy', 'Antigravity', async () => {
      genProbeCount += 1
      if (genProbeCount === 1) return await gen1Promise
      return {
        status: 'ok',
        accountFingerprint: 'fp_fresh',
        planName: 'Max',
        groups: [
          {
            id: 'g',
            name: '',
            windows: [{ id: 'w', kind: 'five_hour', label: '5 小时窗口', remainingPct: 95 }],
          },
        ],
        fetchedAtMs: 5000,
      }
    })
    const genSvc = new RuntimeSubscriptionQuotaService({
      getTargets: () => [{ runtime: genRuntime }],
      ttlMs: 300_000,
    })

    const staleInFlight = genSvc.list()
    genSvc.invalidate()
    const freshRes = await genSvc.list()
    expect(freshRes.items[0]?.planName).toBe('Max')

    // Now let old generation finish; it MUST NOT overwrite cached freshRes
    resolveGen1({
      status: 'ok',
      accountFingerprint: 'fp_stale',
      planName: 'Free',
      groups: [
        {
          id: 'g',
          name: '',
          windows: [{ id: 'w', kind: 'five_hour', label: '5 小时窗口', remainingPct: 5 }],
        },
      ],
      fetchedAtMs: 1000,
    })
    await staleInFlight

    const cachedAfter = await genSvc.list()
    expect(cachedAfter.items[0]?.planName).toBe('Max')
    expect(cachedAfter.items[0]?.groups[0]?.windows[0]?.remainingPct).toBe(95)

    unblockFirst()
    svc.dispose()
    genSvc.dispose()
  })
})
