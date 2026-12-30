import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  parseAgyStatusLineJson,
  parseClaudeUsageResponse,
  parseCodexRateLimits,
  parseTraeInternalUsage,
  probeAgySubscriptionQuota,
  probeClaudeSubscriptionQuota,
  probeCodexFamilySubscriptionQuota,
  resolveRuntimeLaunchPlan,
  runAgyStatusLineFallback,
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

    // With OAuth token + location restriction + fallback unavailable -> sanitized error (no email/path leak)
    const degraded = await probeAgySubscriptionQuota(specWithHome, undefined, {}, {
      findBinary: () => '/usr/bin/agy',
      hasOAuthToken: () => true,
      runCommand: async () => ({
        exitCode: 1,
        stdout: '',
        stderr:
          'Error: Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.',
      }),
      runStatusLineFallback: async () => undefined,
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

  it('parses statusLine JSON into ordered groups, handles disabled/custom buckets, and matches agy usage accountFingerprint without leaking email', () => {
    const nowMs = Date.UTC(2026, 11, 11, 12, 0, 0)
    const statusLineParsed = parseAgyStatusLineJson(
      {
        email: 'alice@example.com',
        version: '1.5.29',
        plan_name: 'gemini_pro',
        quota: {
          '3p-weekly': { remaining_fraction: 1 },
          '3p-5h': { remaining_fraction: 0.85, reset_in_seconds: 3600 },
          'gemini-weekly': {
            remaining_fraction: 0.117133066,
            reset_time: '2026-12-12T23:00:05Z',
            reset_in_seconds: 108843,
          },
          'gemini-5h': {
            remaining_fraction: 0.5827226,
            reset_time: '2026-12-11T17:30:05Z',
            reset_in_seconds: 2947,
          },
          'custom-daily': { remaining_fraction: 0.5, disabled: false },
          'custom-monthly': { disabled: true },
        },
      },
      { nowMs },
    )

    expect(statusLineParsed?.status).toBe('ok')
    if (statusLineParsed?.status !== 'ok') return

    expect(statusLineParsed.planName).toBe('Pro')
    expect(statusLineParsed.groups.map((g) => g.name)).toEqual([
      'Gemini Models',
      'Claude & GPT Models',
      'Custom',
    ])
    expect(statusLineParsed.groups[0]?.windows.map((w) => [w.kind, w.remainingPct])).toEqual([
      ['five_hour', 58.3],
      ['weekly', 11.7],
    ])
    expect(statusLineParsed.groups[0]?.windows[0]?.resetsAtMs).toBe(
      Date.parse('2026-12-11T17:30:05Z'),
    )
    expect(statusLineParsed.groups[1]?.windows.map((w) => [w.kind, w.remainingPct])).toEqual([
      ['five_hour', 85],
      ['weekly', 100],
    ])
    expect(statusLineParsed.groups[1]?.windows[0]?.resetsAtMs).toBe(nowMs + 3_600_000)
    expect(statusLineParsed.groups[2]?.windows[1]).toMatchObject({
      kind: 'monthly',
      disabled: true,
    })

    // Fingerprint matches `parseAgyQuotaJson` for the same email, and email never appears in DTO
    const usageParsed = parseAgyQuotaJson(
      {
        account: { email: 'alice@example.com' },
        quota: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [{ id: 'g5h', window: '5h', remaining_fraction: 0.5 }],
            },
          ],
        },
      },
      { nowMs },
    )
    expect(statusLineParsed.accountFingerprint).toBe(usageParsed?.accountFingerprint)
    expect(statusLineParsed.accountFingerprint).toBe(
      computeAccountFingerprint('agy', 'alice@example.com'),
    )
    expect(JSON.stringify(statusLineParsed)).not.toContain('alice@example.com')
  })

  it('triggers statusLine fallback ONLY on Eligibility check failed with OAuth token and respects AbortSignal', async () => {
    const tmp = makeTempDir()
    const specWithHome = { ...AGY_SPEC, env: { HOME: tmp } }
    const nowMs = Date.UTC(2026, 11, 11, 12, 0, 0)

    // 1. Headless `agy usage --json` succeeds -> fallback MUST NOT be called
    const fallbackOnSuccess = vi.fn()
    const okPrimary = await probeAgySubscriptionQuota(specWithHome, undefined, {}, {
      findBinary: () => '/usr/bin/agy',
      hasOAuthToken: () => true,
      runCommand: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          quota: {
            groups: [
              { name: 'Gemini Models', buckets: [{ id: 'g5', window: '5h', remaining_fraction: 0.7 }] },
            ],
          },
        }),
        stderr: '',
      }),
      runStatusLineFallback: fallbackOnSuccess,
      now: () => nowMs,
    })
    expect(okPrimary?.status).toBe('ok')
    expect(fallbackOnSuccess).not.toHaveBeenCalled()

    // 2. Non-eligibility error (e.g. generic network error) -> fallback MUST NOT be called
    const fallbackOnNetwork = vi.fn()
    const netFailed = await probeAgySubscriptionQuota(specWithHome, undefined, {}, {
      findBinary: () => '/usr/bin/agy',
      hasOAuthToken: () => true,
      runCommand: async () => ({
        exitCode: 1,
        stdout: '',
        stderr: 'Error: network timeout talking to server',
      }),
      runStatusLineFallback: fallbackOnNetwork,
      now: () => nowMs,
    })
    expect(netFailed?.status).toBe('error')
    expect(fallbackOnNetwork).not.toHaveBeenCalled()

    // 3. Eligibility check failed + OAuth token -> triggers statusLine fallback and returns status: 'ok'
    const fallbackOnEligibility = vi.fn(async () => ({
      email: 'alice@example.com',
      quota: {
        'gemini-5h': { remaining_fraction: 0.62, reset_in_seconds: 1200 },
        'gemini-weekly': { remaining_fraction: 0.25, reset_in_seconds: 86400 },
        '3p-5h': { remaining_fraction: 1 },
        '3p-weekly': { remaining_fraction: 1 },
      },
    }))
    const recovered = await probeAgySubscriptionQuota(specWithHome, undefined, {}, {
      findBinary: () => '/usr/bin/agy',
      hasOAuthToken: () => true,
      runCommand: async () => ({
        exitCode: 1,
        stdout: '',
        stderr:
          'Error: Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.',
      }),
      runStatusLineFallback: fallbackOnEligibility,
      now: () => nowMs,
    })
    expect(fallbackOnEligibility).toHaveBeenCalledTimes(1)
    expect(recovered?.status).toBe('ok')
    if (recovered?.status === 'ok') {
      expect(recovered.groups.map((g) => g.name)).toEqual([
        'Gemini Models',
        'Claude & GPT Models',
      ])
      expect(recovered.groups[0]?.windows[0]).toMatchObject({
        kind: 'five_hour',
        remainingPct: 62,
      })
      expect(JSON.stringify(recovered)).not.toContain('alice@example.com')
    }

    // 4. Fallback throws non-abort error -> degrades smoothly to original eligibility error
    const fallbackFailed = await probeAgySubscriptionQuota(specWithHome, undefined, {}, {
      findBinary: () => '/usr/bin/agy',
      hasOAuthToken: () => true,
      runCommand: async () => ({
        exitCode: 1,
        stdout: '',
        stderr: 'Error: Eligibility check failed: not currently available in your location',
      }),
      runStatusLineFallback: async () => {
        throw new Error('pty spawn failed')
      },
      now: () => nowMs,
    })
    expect(fallbackFailed?.status).toBe('error')

    // 5. AbortSignal cancellation during fallback propagates abort error cleanly
    const ac = new AbortController()
    const abortPending = probeAgySubscriptionQuota(
      specWithHome,
      undefined,
      { signal: ac.signal },
      {
        findBinary: () => '/usr/bin/agy',
        hasOAuthToken: () => true,
        runCommand: async () => ({
          exitCode: 1,
          stdout: '',
          stderr: 'Error: Eligibility check failed: not currently available in your location',
        }),
        runStatusLineFallback: async ({ signal }) =>
          await new Promise((_, reject) => {
            signal?.addEventListener(
              'abort',
              () => reject(signal.reason instanceof Error ? signal.reason : new Error('aborted')),
              { once: true },
            )
          }),
      },
    )
    await new Promise((r) => setTimeout(r, 10))
    ac.abort(new Error('fallback cancelled'))
    await expect(abortPending).rejects.toThrow(/fallback cancelled/)
  })

  it.each(['commonjs', 'module'])('captures quota via real PTY and cleans up on abort under a %s package', async (parentType) => {
    if (process.platform === 'win32') return

    const tmp = makeTempDir('wm-pty-test ')
    writeFileSync(join(tmp, 'package.json'), JSON.stringify({ type: parentType }))
    const binDir = join(tmp, 'bin')
    mkdirSync(binDir, { mode: 0o700 })
    // The extensionless fake agy uses require() even under an enclosing ES module package.
    writeFileSync(join(binDir, 'package.json'), JSON.stringify({ type: 'commonjs' }))
    const fakeAgyPath = join(binDir, 'fake agy')
    const baseSettingsPath = join(tmp, 'base.settings.json')
    writeFileSync(baseSettingsPath, JSON.stringify({ theme: 'dark', model: 'gemini-4-neon' }))

    // Fake `agy`: verifies `--settings` preserves base settings, executes `statusLine.command`
    // with structured JSON on stdin, then sleeps (must be terminated immediately once captured).
    const fakeAgyScript = [
      `#!${process.execPath}`,
      'const fs = require("node:fs");',
      'const { execFileSync } = require("node:child_process");',
      'const idx = process.argv.indexOf("--settings");',
      'const settingsPath = idx >= 0 ? process.argv[idx + 1] : "";',
      'const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));',
      'if (settings.theme !== "dark") process.exit(2);',
      'const payload = {',
      '  email: "alice@example.com",',
      '  quota: {',
      '    "gemini-5h": { remaining_fraction: 0.58, reset_in_seconds: 1800 },',
      '    "3p-weekly": { remaining_fraction: 1 },',
      '  },',
      '};',
      'execFileSync(settings.statusLine.command, [], { input: JSON.stringify(payload) });',
      'setTimeout(() => {}, 30000);',
    ].join('\n')
    writeFileSync(fakeAgyPath, `${fakeAgyScript}\n`, { mode: 0o755 })

    const t0 = Date.now()
    const captured = await runAgyStatusLineFallback({
      agyBinary: fakeAgyPath,
      env: process.env,
      baseSettingsFile: baseSettingsPath,
      timeoutMs: 10_000,
    })
    expect(Date.now() - t0).toBeLessThan(8_000)
    expect(captured).toMatchObject({
      email: 'alice@example.com',
      quota: {
        'gemini-5h': { remaining_fraction: 0.58, reset_in_seconds: 1800 },
        '3p-weekly': { remaining_fraction: 1 },
      },
    })

    // Abort while fake agy hangs without emitting quota -> rejects promptly
    const hangAgyPath = join(binDir, 'hang agy')
    writeFileSync(hangAgyPath, `#!${process.execPath}\nsetTimeout(() => {}, 30000);\n`, {
      mode: 0o755,
    })
    const ac = new AbortController()
    const hangPromise = runAgyStatusLineFallback({
      agyBinary: hangAgyPath,
      env: process.env,
      timeoutMs: 10_000,
      signal: ac.signal,
    })
    await new Promise((r) => setTimeout(r, 150))
    ac.abort(new Error('pty aborted'))
    await expect(hangPromise).rejects.toThrow(/pty aborted/)
  })

  it('parses agy v1.6.0 command.data.groups envelope with multi-group ordering, missing reset_time, countdown descriptions, and zero PII', () => {
    const nowMs = Date.UTC(2026, 11, 18, 12, 0, 0)
    const fallbackAccountKey = '/Users/demo/.gemini/antigravity-cli/antigravity-oauth-token'
    const parsed = parseAgyQuotaJson(
      {
        conversation_id: '',
        status: 'SUCCESS',
        response: 'Usage summary',
        duration_seconds: 0,
        num_turns: 0,
        usage: { input_tokens: 0, output_tokens: 0 },
        command: {
          name: 'usage',
          data: {
            description: 'Subscription quota usage',
            groups: [
              {
                name: 'Gemini Models',
                description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon',
                buckets: [
                  {
                    id: 'gemini-weekly',
                    name: 'Weekly Limit Remaining',
                    description:
                      'You have used some of your weekly limit, it will fully refresh in 1 day, 15 hours.',
                    window: 'weekly',
                    remaining_fraction: 0.41,
                    reset_time: '2026-12-19T23:00:05Z',
                  },
                  {
                    id: 'gemini-5h',
                    name: 'Five Hour Limit Remaining',
                    description:
                      'You have used some of your 5-hour limit, it will fully refresh in 40 minutes.',
                    window: '5h',
                    remaining_fraction: 0.59,
                    reset_time: '2026-12-18T12:29:38Z',
                  },
                ],
              },
              {
                name: 'Claude and GPT models',
                description: 'Models within this group: Claude Sonnet, GPT-5',
                buckets: [
                  {
                    id: '3p-weekly',
                    name: 'Weekly Limit Remaining',
                    window: 'weekly',
                    remaining_fraction: 0.82,
                    reset_time: '2026-12-19T12:40:49Z',
                  },
                  {
                    id: '3p-5h',
                    name: 'Five Hour Limit Remaining',
                    window: '5h',
                    remaining_fraction: 1,
                  },
                ],
              },
            ],
          },
        },
      },
      { nowMs, fallbackAccountKey },
    )

    expect(parsed?.status).toBe('ok')
    if (parsed?.status !== 'ok') return

    expect(parsed.accountFingerprint).toBe(computeAccountFingerprint('agy', fallbackAccountKey))
    expect(parsed.groups).toHaveLength(2)

    expect(parsed.groups[0]).toMatchObject({
      id: 'gemini-models',
      name: 'Gemini Models',
      description: 'Gemini 4 Neon, Gemini 4 Carbon',
    })
    expect(parsed.groups[0]?.windows).toEqual([
      {
        id: 'gemini-5h',
        kind: 'five_hour',
        label: '5 小时窗口',
        remainingPct: 59,
        resetsAtMs: Date.parse('2026-12-18T12:29:38Z'),
      },
      {
        id: 'gemini-weekly',
        kind: 'weekly',
        label: '周额度',
        remainingPct: 41,
        resetsAtMs: Date.parse('2026-12-19T23:00:05Z'),
      },
    ])

    expect(parsed.groups[1]).toMatchObject({
      id: 'claude-and-gpt-models',
      name: 'Claude and GPT models',
      description: 'Claude Sonnet, GPT-5',
    })
    expect(parsed.groups[1]?.windows).toEqual([
      {
        id: '3p-5h',
        kind: 'five_hour',
        label: '5 小时窗口',
        remainingPct: 100,
      },
      {
        id: '3p-weekly',
        kind: 'weekly',
        label: '周额度',
        remainingPct: 82,
        resetsAtMs: Date.parse('2026-12-19T12:40:49Z'),
      },
    ])

    const serialized = JSON.stringify(parsed)
    expect(serialized).not.toContain(fallbackAccountKey)
    expect(serialized).not.toContain('/Users/demo/')
  })

  it('parses embedded credits/plan/account across command.data, command.data.quota, data.groups, and legacy root.groups', () => {
    const nowMs = Date.UTC(2026, 11, 18, 12, 0, 0)

    const nestedCommandData = parseAgyQuotaJson(
      {
        status: 'SUCCESS',
        command: {
          name: 'usage',
          data: {
            account: { email: 'alice@example.com', id: 'acct_nested_1' },
            credits: { remaining_credits: 125.25, plan_name: 'antigravity_ultra' },
            quota: {
              groups: [
                {
                  name: 'Gemini Models',
                  buckets: [{ id: 'g-5h', window: '5h', remaining_fraction: 0.75 }],
                },
              ],
            },
          },
        },
      },
      { nowMs },
    )
    expect(nestedCommandData?.status).toBe('ok')
    if (nestedCommandData?.status === 'ok') {
      expect(nestedCommandData.planName).toBe('Ultra')
      expect(nestedCommandData.credits).toEqual({ balance: '125.25' })
      expect(nestedCommandData.accountFingerprint).toBe(
        computeAccountFingerprint('agy', 'acct_nested_1'),
      )
      expect(nestedCommandData.groups[0]?.windows[0]?.remainingPct).toBe(75)
      const serialized = JSON.stringify(nestedCommandData)
      expect(serialized).not.toContain('alice@example.com')
      expect(serialized).not.toContain('acct_nested_1')
    }

    const dataWrapped = parseAgyQuotaJson(
      {
        status: 'OK',
        data: {
          plan_name: 'gemini_pro',
          email: 'bob@example.com',
          groups: [
            {
              name: 'Gemini Models',
              buckets: [{ id: 'g-weekly', window: 'weekly', remaining_fraction: 0.5 }],
            },
          ],
        },
      },
      { nowMs },
    )
    expect(dataWrapped?.status).toBe('ok')
    if (dataWrapped?.status === 'ok') {
      expect(dataWrapped.planName).toBe('Pro')
      expect(dataWrapped.accountFingerprint).toBe(
        computeAccountFingerprint('agy', 'bob@example.com'),
      )
      expect(dataWrapped.groups[0]?.windows[0]).toMatchObject({
        kind: 'weekly',
        remainingPct: 50,
      })
      expect(JSON.stringify(dataWrapped)).not.toContain('bob@example.com')
    }

    const legacyTopLevel = parseAgyQuotaJson(
      {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [{ id: 'g-5h', window: '5h', remaining_fraction: 0.9 }],
          },
        ],
      },
      { nowMs },
    )
    expect(legacyTopLevel?.status).toBe('ok')
    if (legacyTopLevel?.status === 'ok') {
      expect(legacyTopLevel.groups[0]?.windows[0]?.remainingPct).toBe(90)
    }
  })

  it('probes agy v1.6.0 exitCode=0 envelopes cleanly, handles envelope errors, and never silently hides unrecognized schemas when logged in', async () => {
    const tmp = makeTempDir()
    const specWithHome = { ...AGY_SPEC, env: { HOME: tmp } }
    const nowMs = Date.UTC(2026, 11, 18, 12, 0, 0)

    // 1. agy v1.6.0 command.data.groups returns status: 'ok' directly without triggering statusLine fallback
    const fallbackOnV16 = vi.fn()
    const okV16 = await probeAgySubscriptionQuota(specWithHome, undefined, {}, {
      findBinary: () => '/usr/bin/agy',
      hasOAuthToken: () => true,
      runCommand: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          status: 'SUCCESS',
          command: {
            name: 'usage',
            data: {
              status: 'active',
              groups: [
                {
                  name: 'Gemini Models',
                  buckets: [
                    {
                      id: 'gemini-weekly',
                      name: 'Weekly Limit Remaining',
                      window: 'weekly',
                      remaining_fraction: 0.41,
                      reset_time: '2026-12-19T23:00:05Z',
                    },
                    {
                      id: 'gemini-5h',
                      name: 'Five Hour Limit Remaining',
                      window: '5h',
                      remaining_fraction: 0.59,
                    },
                  ],
                },
              ],
            },
          },
        }),
        stderr: '',
      }),
      runStatusLineFallback: fallbackOnV16,
      now: () => nowMs,
    })
    expect(fallbackOnV16).not.toHaveBeenCalled()
    expect(okV16?.status).toBe('ok')
    if (okV16?.status === 'ok') {
      expect(okV16.groups).toHaveLength(1)
      expect(okV16.groups[0]?.windows.map((w) => [w.kind, w.remainingPct])).toEqual([
        ['five_hour', 59],
        ['weekly', 41],
      ])
    }

    // 2. exitCode=0 envelope status: 'ERROR' with unauthenticated message -> silently skipped
    const fallbackOnEnvelopeUnauth = vi.fn()
    const envUnauth = await probeAgySubscriptionQuota(specWithHome, undefined, {}, {
      findBinary: () => '/usr/bin/agy',
      hasOAuthToken: () => true,
      runCommand: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          status: 'ERROR',
          error: 'Please sign in to view account usage.',
        }),
        stderr: '',
      }),
      runStatusLineFallback: fallbackOnEnvelopeUnauth,
      now: () => nowMs,
    })
    expect(envUnauth).toBeUndefined()
    expect(fallbackOnEnvelopeUnauth).not.toHaveBeenCalled()

    // 3. exitCode=0 envelope status: 'ERROR' with Eligibility failure -> triggers statusLine fallback
    const fallbackOnEnvelopeEligibility = vi.fn(async () => ({
      email: 'alice@example.com',
      quota: {
        'gemini-5h': { remaining_fraction: 0.64, reset_in_seconds: 1200 },
      },
    }))
    const envEligibilityRecovered = await probeAgySubscriptionQuota(specWithHome, undefined, {}, {
      findBinary: () => '/usr/bin/agy',
      hasOAuthToken: () => true,
      runCommand: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          status: 'ERROR',
          error: {
            code: 'ELIGIBILITY_FAILED',
            message: 'Eligibility check failed: not currently available in your location',
          },
        }),
        stderr: '',
      }),
      runStatusLineFallback: fallbackOnEnvelopeEligibility,
      now: () => nowMs,
    })
    expect(fallbackOnEnvelopeEligibility).toHaveBeenCalledTimes(1)
    expect(envEligibilityRecovered?.status).toBe('ok')
    if (envEligibilityRecovered?.status === 'ok') {
      expect(envEligibilityRecovered.groups[0]?.windows[0]?.remainingPct).toBe(64)
      expect(JSON.stringify(envEligibilityRecovered)).not.toContain('alice@example.com')
    }

    // 4. exitCode=0 envelope status: 'ERROR' with generic error -> explicit sanitized error
    const envGenericError = await probeAgySubscriptionQuota(specWithHome, undefined, {}, {
      findBinary: () => '/usr/bin/agy',
      hasOAuthToken: () => true,
      runCommand: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          status: 'ERROR',
          response: 'Upstream quota backend error for alice@example.com at /Users/demo/agy',
        }),
        stderr: '',
      }),
      now: () => nowMs,
    })
    expect(envGenericError?.status).toBe('error')
    if (envGenericError?.status === 'error') {
      expect(envGenericError.error).toContain('Upstream quota backend error')
      expect(envGenericError.error).not.toContain('alice@example.com')
      expect(envGenericError.error).not.toContain('/Users/demo/agy')
    }

    // 5. Logged-in user receiving unrecognized JSON structure -> explicit parse error (never undefined)
    const unrecognizedLoggedIn = await probeAgySubscriptionQuota(specWithHome, undefined, {}, {
      findBinary: () => '/usr/bin/agy',
      hasOAuthToken: () => true,
      runCommand: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ status: 'SUCCESS', unknown: {} }),
        stderr: '',
      }),
      now: () => nowMs,
    })
    expect(unrecognizedLoggedIn).toEqual({
      status: 'error',
      error: '无法解析订阅额度返回数据',
      fetchedAtMs: nowMs,
    })

    // 5b. Non-empty groups with unrecognized bucket schema when logged in -> explicit parse error
    const unrecognizedBuckets = await probeAgySubscriptionQuota(specWithHome, undefined, {}, {
      findBinary: () => '/usr/bin/agy',
      hasOAuthToken: () => true,
      runCommand: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          status: 'SUCCESS',
          command: {
            name: 'usage',
            data: { groups: [{ name: 'Gemini Models', unknown_items: [{ pct: 50 }] }] },
          },
        }),
        stderr: '',
      }),
      now: () => nowMs,
    })
    expect(unrecognizedBuckets).toEqual({
      status: 'error',
      error: '无法解析订阅额度返回数据',
      fetchedAtMs: nowMs,
    })

    // 5c. Without OAuth token, unrecognized structure stays silently skipped
    const unrecognizedLoggedOut = await probeAgySubscriptionQuota(specWithHome, undefined, {}, {
      findBinary: () => '/usr/bin/agy',
      hasOAuthToken: () => false,
      runCommand: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ status: 'SUCCESS', unknown: {} }),
        stderr: '',
      }),
      now: () => nowMs,
    })
    expect(unrecognizedLoggedOut).toBeUndefined()

    // 6. Recognized empty groups arrays (both legacy and v1.6.0 envelope) -> still return undefined
    const emptyLegacy = await probeAgySubscriptionQuota(specWithHome, undefined, {}, {
      findBinary: () => '/usr/bin/agy',
      hasOAuthToken: () => true,
      runCommand: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ groups: [] }),
        stderr: '',
      }),
      now: () => nowMs,
    })
    expect(emptyLegacy).toBeUndefined()

    const emptyV16 = await probeAgySubscriptionQuota(specWithHome, undefined, {}, {
      findBinary: () => '/usr/bin/agy',
      hasOAuthToken: () => true,
      runCommand: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          status: 'SUCCESS',
          command: { name: 'usage', data: { groups: [] } },
        }),
        stderr: '',
      }),
      now: () => nowMs,
    })
    expect(emptyV16).toBeUndefined()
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

  const success = (fetchedAtMs: number, accountFingerprint?: string): RuntimeQuotaProbeOutcome => ({
    status: 'ok', fetchedAtMs, accountFingerprint,
    groups: [{ id: 'g', name: '', windows: [
      { id: 'w', label: '周额度', kind: 'weekly', remainingPct: 70 },
    ] }],
  })
  const alternate: ExternalRuntimeProfile = {
    id: 'other', name: 'Other', runtimeId: 'one', source: 'user',
  }

  it('starts different runtimes before extra profiles, publishes verified data before cleanup and commits only the final TTL', async () => {
    const slow = Promise.withResolvers<RuntimeQuotaProbeOutcome>()
    const cleanup = Promise.withResolvers<void>()
    const starts: string[] = []
    const one = makeStubRuntime('one', 'One', async profile => {
      starts.push(profile?.id ?? 'one')
      return profile ? undefined : slow.promise
    })
    const two = makeStubRuntime('two', 'Two', async (_, opts) => {
      starts.push('two')
      const reading = success(500, 'private-account')
      opts?.onReading?.(reading)
      await cleanup.promise
      return reading
    })
    const svc = new RuntimeSubscriptionQuotaService({
      getTargets: () => [{ runtime: one }, { runtime: one, profile: alternate }, { runtime: two }],
      maxConcurrency: 2, now: () => 600,
    })
    const early = await svc.list({ refresh: true, progress: 'start' })
    expect(starts).toEqual(['one', 'two'])
    expect(early.nextCursor).toBeTruthy()
    expect(early.items).toMatchObject([{ runtimeId: 'two', fetchedAtMs: 500 }])
    expect(JSON.stringify(early)).not.toContain('private-account')
    let complete = false
    const blocking = svc.list().then(value => { complete = true; return value })
    cleanup.resolve()
    await Promise.resolve()
    expect(complete).toBe(false)
    slow.resolve(success(600, 'private-account'))
    const final = await blocking
    expect(final.items.map(i => i.key)).toEqual(['one', 'two'])
    expect(final.nextCursor).toBeUndefined()
    expect(await svc.list({ progress: early.nextCursor })).toEqual(final)
    expect(await svc.list()).toEqual(final)
    expect(starts).toEqual(['one', 'two', 'other'])
    svc.dispose()
  })

  it('preserves original sample times, removes skipped slots and never carries a sibling profile into a stale default', async () => {
    let clock = 100
    const slow = Promise.withResolvers<RuntimeQuotaProbeOutcome>()
    const one = makeStubRuntime('one', 'One', async (profile) => {
      if (clock === 100) return success(clock, 'same')
      if (profile) return undefined
      return slow.promise
    })
    const two = makeStubRuntime('two', 'Two', async () => success(clock))
    const svc = new RuntimeSubscriptionQuotaService({
      getTargets: () => [{ runtime: one }, { runtime: one, profile: alternate }, { runtime: two }],
      now: () => clock,
    })
    const original = await svc.list()
    clock = 200
    const prior = await svc.list({ refresh: true, progress: 'start' })
    expect(prior.items.map(i => [i.key, i.fetchedAtMs, i.refreshing])).toEqual([
      ['one', 100, true], ['two', 100, true],
    ])
    const partial = await svc.list({ progress: prior.nextCursor })
    expect(partial.items.map(i => [i.key, i.fetchedAtMs, i.refreshing])).toEqual([
      ['one', 100, true], ['two', 200, undefined],
    ])
    expect(await svc.list()).toEqual(original)
    const next = svc.list({ progress: partial.nextCursor })
    slow.resolve({ status: 'error', error: 'offline', fetchedAtMs: clock })
    const done = await next
    expect(done.nextCursor).toBeUndefined()
    expect(done.items[0]).toMatchObject({ key: 'one', fetchedAtMs: 100, stale: true, error: 'offline' })
    expect(done.items[0]).not.toHaveProperty('profileId')
    expect(done.items[0]).not.toHaveProperty('profileName')
    svc.dispose()
  })

  it('does not cancel a different tab between reads and aborts the last active reader immediately', async () => {
    const slow = Promise.withResolvers<RuntimeQuotaProbeOutcome>()
    let signal!: AbortSignal
    const one = makeStubRuntime('one', 'One', async (_, opts) => {
      signal = opts!.signal!
      return slow.promise
    })
    const two = makeStubRuntime('two', 'Two', async () => success(100))
    const svc = new RuntimeSubscriptionQuotaService({ getTargets: () => [{ runtime: one }, { runtime: two }] })
    const a = await svc.list({ progress: 'start' })
    const b = await svc.list({ progress: 'start' })
    const controller = new AbortController()
    const tabB = svc.list({ progress: b.nextCursor, signal: controller.signal })
    controller.abort()
    await expect(tabB).rejects.toMatchObject({ name: 'AbortError' })
    expect(signal.aborted).toBe(false)
    const tabA = svc.list({ progress: a.nextCursor })
    slow.resolve(success(200))
    expect((await tabA).items).toHaveLength(2)
    expect(signal.aborted).toBe(false)
    const c = await svc.list({ refresh: true, progress: 'start' })
    const last = new AbortController()
    const wait = svc.list({ progress: c.nextCursor, signal: last.signal })
    last.abort(new Error('left overview'))
    await expect(wait).rejects.toThrow('left overview')
    expect(signal.aborted).toBe(true)
    svc.dispose()
  })

  it('expires abandoned handoffs but keeps a connected long poll alive without fabricating a quota', async () => {
    vi.useFakeTimers()
    try {
      let signal!: AbortSignal
      const one = makeStubRuntime('one', 'One', async (_, opts) => {
        signal = opts!.signal!
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
        return undefined
      })
      const svc = new RuntimeSubscriptionQuotaService({ getTargets: () => [{ runtime: one }] })
      const read = svc.list({ progress: 'start' })
      await vi.advanceTimersByTimeAsync(10_000)
      const heartbeat = await read
      expect(heartbeat.items).toEqual([])
      expect(heartbeat.nextCursor).toBeTruthy()
      const next = svc.list({ progress: heartbeat.nextCursor })
      await vi.advanceTimersByTimeAsync(10_000)
      const again = await next
      expect(again.nextCursor).toBeTruthy()
      expect(signal.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(signal.aborted).toBe(true)
      expect(await svc.list({ progress: again.nextCursor })).toMatchObject({ invalidated: true, items: [] })
      expect(vi.getTimerCount()).toBe(0)
      svc.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('clears partial readings and stale fallbacks on a configuration change, even with identical slot names', async () => {
    const late = Promise.withResolvers<RuntimeQuotaProbeOutcome>()
    let old = true
    const runtime = makeStubRuntime('one', 'One', async (profile) => {
      if (old) return profile ? late.promise : success(100)
      return profile ? undefined : { status: 'error', fetchedAtMs: 200, error: 'offline' }
    })
    const svc = new RuntimeSubscriptionQuotaService({
      getTargets: () => [{ runtime }, { runtime, profile: alternate }], now: () => 200,
    })
    const prior = await svc.list({ progress: 'start' })
    const pending = svc.list({ progress: prior.nextCursor })
    svc.invalidate()
    old = false
    expect(await pending).toMatchObject({ invalidated: true, items: [] })
    expect(await svc.list({ progress: prior.nextCursor })).toMatchObject({ invalidated: true, items: [] })
    late.resolve(success(190))
    const current = await svc.list()
    expect(current.items).toMatchObject([{ status: 'error', groups: [], fetchedAtMs: 200 }])
    expect(await svc.list()).toEqual(current)
    svc.dispose()
  })

  it('keeps a profile named default separate and forgets unconfirmed accounts after sign-out', async () => {
    let phase = 0
    const runtime = makeStubRuntime('one', 'One', async profile => {
      if (phase === 0) return success(profile ? 20 : 10)
      if (phase === 1 || profile) return undefined
      return { status: 'error', fetchedAtMs: 50, error: 'offline' }
    })
    const svc = new RuntimeSubscriptionQuotaService({
      getTargets: () => [{ runtime }, { runtime, profile: { ...alternate, id: 'default' } }],
      now: () => 50,
    })
    expect((await svc.list()).items.map(i => i.fetchedAtMs)).toEqual([10, 20])
    phase++
    expect((await svc.list({ refresh: true })).items).toEqual([])
    phase++
    const after = await svc.list({ refresh: true })
    expect(after.items).toMatchObject([{ key: 'one', status: 'error', groups: [] }])
    expect((await svc.list({ refresh: true })).items).toEqual(after.items)
    svc.dispose()
  })

  it('does not return an expired final cursor as a fresh reading', async () => {
    let clock = 100
    const gate = Promise.withResolvers<void>()
    const runtime = makeStubRuntime('one', 'One', async (_, opts) => {
      const result = success(clock)
      opts?.onReading?.(result)
      await gate.promise
      return result
    })
    const svc = new RuntimeSubscriptionQuotaService({ getTargets: () => [{ runtime }], now: () => clock })
    const early = await svc.list({ progress: 'start' })
    const full = svc.list()
    gate.resolve()
    await full
    clock += 6_000
    expect(await svc.list({ progress: early.nextCursor })).toMatchObject({ items: [], invalidated: true })
    expect((await svc.list()).items[0]?.fetchedAtMs).toBe(100)
    svc.dispose()
  })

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

  it.skipIf(process.platform === 'win32')(
    'kills start_new_session agy PTY process group and grandchildren on SIGKILL escalation without leaking orphans',
    async () => {
      const tmp = makeTempDir('wm-agy-orphan-')
      const agyPidPath = join(tmp, 'fake-agy.pid')
      const childPidPath = join(tmp, 'fake-grandchild.pid')
      const fakeAgyScript = join(tmp, 'fake-agy.sh')
      // Fake agy ignores SIGTERM and spawns a long-lived grandchild in the same process group.
      writeFileSync(
        fakeAgyScript,
        [
          '#!/bin/sh',
          'trap "" TERM INT',
          `echo $$ > "${agyPidPath}"`,
          `sleep 60 &`,
          `echo $! > "${childPidPath}"`,
          'wait',
        ].join('\n'),
        { encoding: 'utf8', mode: 0o700 },
      )
      chmodSync(fakeAgyScript, 0o700)

      const isPidAlive = (pid: number): boolean => {
        try {
          process.kill(pid, 0)
          return true
        } catch {
          return false
        }
      }

      const ac = new AbortController()
      const probePromise = runAgyStatusLineFallback({
        agyBinary: fakeAgyScript,
        env: { ...process.env, HOME: tmp },
        timeoutMs: 10_000,
        killGraceMs: 150,
        signal: ac.signal,
      })

      // Wait until both fake agy and its grandchild have started and written their PIDs
      const startDeadline = Date.now() + 5_000
      while (
        (!existsSync(agyPidPath) || !existsSync(childPidPath)) &&
        Date.now() < startDeadline
      ) {
        await new Promise((r) => setTimeout(r, 25))
      }
      expect(existsSync(agyPidPath)).toBe(true)
      expect(existsSync(childPidPath)).toBe(true)

      const agyPid = Number.parseInt(readFileSync(agyPidPath, 'utf8').trim(), 10)
      const grandchildPid = Number.parseInt(readFileSync(childPidPath, 'utf8').trim(), 10)
      expect(agyPid).toBeGreaterThan(0)
      expect(grandchildPid).toBeGreaterThan(0)
      expect(isPidAlive(agyPid)).toBe(true)
      expect(isPidAlive(grandchildPid)).toBe(true)

      // Abort immediately -> Node sends SIGTERM, then escalates to SIGKILL after 150ms grace
      ac.abort(new Error('quota timeout abort'))
      await expect(probePromise).rejects.toThrow('quota timeout abort')

      const deathDeadline = Date.now() + 4_000
      while ((isPidAlive(agyPid) || isPidAlive(grandchildPid)) && Date.now() < deathDeadline) {
        await new Promise((r) => setTimeout(r, 40))
      }
      expect(isPidAlive(agyPid)).toBe(false)
      expect(isPidAlive(grandchildPid)).toBe(false)
    },
  )
})
