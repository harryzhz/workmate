import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Config } from '../src/index.js'
import {
  buildRuntimeEnv,
  resolveRuntimeCommand,
  resolveRuntimeSkillDirs,
  resolveRuntimeSpecs,
} from '../src/runtime/config.js'
import { createExternalRuntimeRegistry } from '../src/runtime/registry.js'
import { effectivePresetOfSession } from '../src/runtime/session-runtime-state.js'

describe('resolveRuntimeSpecs', () => {
  it('provides codex, agy, claude-code and trae built-ins with their launch commands', () => {
    const specs = resolveRuntimeSpecs([])
    expect(specs.map((s) => [s.id, s.kind, s.command, s.args])).toEqual([
      ['codex', 'codex-app-server', 'codex', ['app-server', '--stdio']],
      ['agy', 'acp', 'agy', ['acp', '--stdio']],
      ['claude-code', 'acp', 'npx', ['-y', '@agentclientprotocol/claude-agent-acp@0.117.1']],
      ['trae', 'codex-app-server', 'traecli', ['app-server', '--listen', 'stdio://']],
    ])
    expect(specs.find((s) => s.id === 'agy')?.stripSshEnv).toBe(true)
  })

  it('resolves Trae CLI command candidates across PATH (traecli > trae-cli > fallback) and respects explicit command override', () => {
    const traeSpec = resolveRuntimeSpecs([]).find((s) => s.id === 'trae')!
    expect(traeSpec.commandCandidates).toEqual(['traecli', 'trae-cli'])

    const emptyDir = mkdtempSync(join(tmpdir(), 'trae-empty-'))
    expect(resolveRuntimeCommand(traeSpec, { PATH: emptyDir })).toBe('traecli')

    const dirOnlyAlias = mkdtempSync(join(tmpdir(), 'trae-alias-only-'))
    const traeAliasBin = join(dirOnlyAlias, 'trae-cli')
    writeFileSync(traeAliasBin, '#!/bin/sh\nexit 0\n')
    chmodSync(traeAliasBin, 0o755)
    expect(resolveRuntimeCommand(traeSpec, { PATH: dirOnlyAlias })).toBe(traeAliasBin)

    const dirCoexist = mkdtempSync(join(tmpdir(), 'trae-coexist-'))
    const traecliBin = join(dirCoexist, 'traecli')
    writeFileSync(traecliBin, '#!/bin/sh\nexit 0\n')
    chmodSync(traecliBin, 0o755)
    expect(
      resolveRuntimeCommand(traeSpec, { PATH: [dirOnlyAlias, dirCoexist].join(delimiter) }),
    ).toBe(traecliBin)

    const overridden = resolveRuntimeSpecs([{ id: 'trae', command: '/opt/custom/trae-custom' }]).find(
      (s) => s.id === 'trae',
    )!
    expect(overridden.commandCandidates).toBeUndefined()
    expect(resolveRuntimeCommand(overridden, { PATH: dirCoexist })).toBe('/opt/custom/trae-custom')
  })

  it('overrides only the fields a user sets and layers env over built-in env', () => {
    const [codex] = resolveRuntimeSpecs([
      { id: 'codex', defaultModel: 'gpt-6.2-sol', args: [], env: { CODEX_HOME: '/opt/codex' } },
    ])
    expect(codex).toMatchObject({
      id: 'codex',
      kind: 'codex-app-server',
      command: 'codex',
      args: ['app-server', '--stdio'],
      providerId: 'codex-cli',
      defaultModel: 'gpt-6.2-sol',
      defaultReasoningEffort: 'xhigh',
      env: { CODEX_HOME: '/opt/codex' },
    })
  })

  it('adds new ACP runtimes by id with generic defaults', () => {
    const custom = resolveRuntimeSpecs([{ id: 'qwen', command: 'qwen', args: ['--acp'] }]).at(-1)
    expect(custom).toMatchObject({
      id: 'qwen',
      kind: 'acp',
      enabled: true,
      displayName: 'qwen',
      providerId: 'qwen-cli',
      command: 'qwen',
      args: ['--acp'],
      defaultModel: 'default',
      fallbackModels: [{ id: 'default', name: 'default' }],
    })
  })

  it('rejects custom runtimes without a command and duplicated entries', () => {
    expect(() => resolveRuntimeSpecs([{ id: 'ghost' }])).toThrow(/must declare a command/)
    expect(() => resolveRuntimeSpecs([{ id: 'agy' }, { id: 'agy' }])).toThrow(/more than once/)
  })

  it('strips SSH session variables only when the runtime asks for it', () => {
    const [codex, agy] = resolveRuntimeSpecs([])
    const original = { ...process.env }
    process.env.SSH_CONNECTION = '1.2.3.4 0 1.2.3.4 0'
    process.env.SSH_AUTH_SOCK = '/sock'
    try {
      expect(buildRuntimeEnv(agy!).SSH_CONNECTION).toBeUndefined()
      expect(buildRuntimeEnv(agy!).SSH_AUTH_SOCK).toBe('/sock')
      expect(buildRuntimeEnv(codex!).SSH_CONNECTION).toBe('1.2.3.4 0 1.2.3.4 0')
    } finally {
      process.env = original
    }
  })
})

describe('Config schema + registry', () => {
  it('keeps built-in fields when a partial runtime entry passes through the schema', () => {
    const config = Config({ runtimes: [{ id: 'agy', defaultModel: 'gemini-4-carbon' }] })
    const registry = createExternalRuntimeRegistry(config.runtimes)
    expect(config.idleEvictMs).toBe(15 * 60_000)
    expect(registry.get('agy')).toMatchObject({
      id: 'agy',
      displayName: 'Antigravity',
      description: '通过 ACP 协议接入 Antigravity CLI，支持多模型切换与工具协作，适合通用研发与调研',
      providerId: 'agy-cli',
      defaultModel: 'gemini-4-carbon',
      defaultReasoningEffort: 'high',
      cliCommandAliases: ['agy', 'antigravity'],
      ambientSessionEnvKeys: ['ANTIGRAVITY_CONVERSATION_ID'],
      autoAuthMethodByEnv: { GEMINI_API_KEY: 'gemini-api-key' },
      preferredForNewBot: { priority: 1, defaultModel: 'gemini-4-neon', reasoningEffort: 'xhigh' },
    })
    expect(resolveRuntimeSpecs(config.runtimes).find((s) => s.id === 'agy')?.args).toEqual(['acp', '--stdio'])
  })

  it('lists plain summaries with declarative capability metadata and without driver factories', () => {
    const registry = createExternalRuntimeRegistry([], { processEnv: {} })
    const summaries = registry.list()
    expect(summaries.map((s) => [s.id, s.displayName, s.defaultReasoningEffort])).toEqual([
      ['codex', 'Codex', 'xhigh'],
      ['agy', 'Antigravity', 'high'],
      ['claude-code', 'ClaudeCode', undefined],
      ['trae', 'Trae', undefined],
    ])
    expect(registry.get('claude-code')).toEqual({
      id: 'claude-code',
      displayName: 'ClaudeCode',
      description: '通过 ACP 适配器接入 Anthropic Claude Code，擅长代码理解、重构与多步骤工程任务',
      providerId: 'claude-code-cli',
      defaultModel: 'default',
      cliCommandAliases: ['claude', 'claude-code', 'claude-agent-acp'],
      ambientSessionEnvKeys: ['CLAUDE_SESSION_ID'],
      skillDirs: [join(homedir(), '.claude', 'skills')],
      swarmCapability: {
        supported: true,
        strategy: 'acp-session-meta',
        injectsOrchestrationGuidance: true,
      },
    })
    expect(registry.get('codex')?.skillDirs).toBeUndefined()
    expect(registry.get('agy')?.skillDirs).toBeUndefined()
    expect(registry.get('trae')?.skillDirs).toBeUndefined()
    expect(registry.get('standard')).toBeUndefined()
  })

  it('resolves extra skillDirs for ClaudeCode (default, CLAUDE_CONFIG_DIR, profiles) and custom runtimes', async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'wm-skill-dirs-'))
    const dataDir = join(fakeHome, 'external-agents')

    // 1. Default ClaudeCode skill location resolves to ~/.claude/skills when CLAUDE_CONFIG_DIR is unset.
    const [claudeSpec] = resolveRuntimeSpecs([]).filter((s) => s.id === 'claude-code')
    expect(resolveRuntimeSkillDirs(claudeSpec!, [], { homeDir: fakeHome, env: {} })).toEqual([
      join(fakeHome, '.claude', 'skills'),
    ])

    // 2. Host CLAUDE_CONFIG_DIR overrides the base ClaudeCode skills root; profile env adds its own root.
    const envClaudeDir = join(fakeHome, 'claude-global')
    const profileClaudeDir = join(fakeHome, 'claude-work')
    expect(
      resolveRuntimeSkillDirs(
        claudeSpec!,
        [{ env: { CLAUDE_CONFIG_DIR: '~/claude-work' } }],
        { homeDir: fakeHome, env: { CLAUDE_CONFIG_DIR: envClaudeDir } },
      ),
    ).toEqual([join(envClaudeDir, 'skills'), join(profileClaudeDir, 'skills')])

    // 3. Registry aggregates built-in, dynamically upserted profiles, and custom runtime skillDirs,
    //    while excluding disabled runtimes.
    const config = Config({
      runtimes: [
        { id: 'claude-code', enabled: true },
        { id: 'custom-acp', command: 'custom-acp', skillDirs: ['~/.custom-acp/skills'] },
        { id: 'disabled-acp', command: 'disabled-acp', enabled: false, skillDirs: ['~/.disabled/skills'] },
      ],
    })
    const registry = createExternalRuntimeRegistry(config.runtimes, {
      dataDir,
      enableDiscovery: false,
      processEnv: {},
    })
    expect(registry.listSkillDirs({ homeDir: fakeHome })).toEqual([
      join(fakeHome, '.claude', 'skills'),
      join(fakeHome, '.custom-acp', 'skills'),
    ])

    await registry.upsertProfile({
      id: 'work',
      runtimeId: 'claude-code',
      name: 'Work Claude',
      env: { CLAUDE_CONFIG_DIR: '~/claude-work' },
    })
    expect(registry.listSkillDirs({ homeDir: fakeHome })).toEqual([
      join(fakeHome, '.claude', 'skills'),
      join(fakeHome, 'claude-work', 'skills'),
      join(fakeHome, '.custom-acp', 'skills'),
    ])
  })

  it('resolves effective session preset in reverse chronological order via session-runtime-state SSOT', () => {
    expect(effectivePresetOfSession({ agentPreset: 'standard' }, [])).toBe('standard')
    expect(
      effectivePresetOfSession({ agentPreset: 'standard' }, [
        { type: 'agent-preset/selected', data: { agentPreset: 'codex' } },
        { type: 'message/user', data: {} },
        { type: 'agent-preset/selected', data: { agentPreset: 'agy:proxy' } },
      ]),
    ).toBe('agy:proxy')
  })

  it('rejects runtimes that share a provider id', () => {
    expect(() =>
      createExternalRuntimeRegistry([{ id: 'claude-2', command: 'claude-acp', providerId: 'claude-code-cli' }]),
    ).toThrow(/share provider id "claude-code-cli"/)
  })

  it('bounds externalSessionIndex and clears it on non-hot-reload dispose', async () => {
    const registry = createExternalRuntimeRegistry([], { enableDiscovery: false })
    for (let i = 0; i < 2005; i += 1) {
      registry.registerExternalSession(`ext-${i}`, `session-${i}`)
    }
    expect(registry.resolveSessionIdByExternalId('ext-0')).toBeUndefined()
    expect(registry.resolveSessionIdByExternalId('ext-4')).toBeUndefined()
    expect(registry.resolveSessionIdByExternalId('ext-5')).toBe('session-5')
    expect(registry.resolveSessionIdByExternalId('ext-2004')).toBe('session-2004')

    // Re-registering an existing key refreshes its recency before evicting older entries.
    registry.registerExternalSession('ext-5', 'session-5-updated')
    registry.registerExternalSession('ext-2005', 'session-2005')
    expect(registry.resolveSessionIdByExternalId('ext-5')).toBe('session-5-updated')
    expect(registry.resolveSessionIdByExternalId('ext-6')).toBeUndefined()

    await registry.dispose()
    expect(registry.resolveSessionIdByExternalId('ext-2005')).toBeUndefined()
  })

  it('prepends identity-shims ahead of workmate bin in buildRuntimeEnv PATH even with profile/spec PATH overrides and injects shell hooks when present', async () => {
    const { buildRuntimeEnv } = await import('../src/runtime/config.js')
    const prevHome = process.env.WORKMATE_HOME
    const prevZdotdir = process.env.ZDOTDIR
    const prevBashEnv = process.env.BASH_ENV
    const prevBypass = process.env.WORKMATE_IDENTITY_BYPASS_SHIMS
    const fakeWorkmateHome = mkdtempSync(join(tmpdir(), 'wm-identity-path-check-'))
    try {
      process.env.WORKMATE_HOME = fakeWorkmateHome
      process.env.ZDOTDIR = '/custom/user-zdotdir'
      process.env.BASH_ENV = '/custom/user-bash-env.sh'
      process.env.WORKMATE_IDENTITY_BYPASS_SHIMS = '1'

      const [baseSpec] = resolveRuntimeSpecs([{ id: 'codex', env: { PATH: '/spec/bin:/usr/bin' } }])
      const envWithoutHooks = buildRuntimeEnv(baseSpec!, { PATH: '/profile/bin:/opt/bin' })
      const sep = process.platform === 'win32' ? ';' : ':'
      const parts = String(envWithoutHooks.PATH ?? '').split(sep)
      const shimsIdx = parts.findIndex(
        (p) => p.endsWith('/workmate/identity-shims') || p.endsWith('\\workmate\\identity-shims'),
      )
      const binIdx = parts.findIndex(
        (p) => p.endsWith('/workmate/bin') || p.endsWith('\\workmate\\bin'),
      )
      const profileIdx = parts.indexOf('/profile/bin')
      const specIdx = parts.indexOf('/spec/bin')
      expect(shimsIdx).toBe(0)
      expect(binIdx).toBe(1)
      expect(profileIdx).toBeGreaterThan(binIdx)
      expect(specIdx).toBeGreaterThan(profileIdx)
      expect(envWithoutHooks.WORKMATE_IDENTITY_BYPASS_SHIMS).toBeUndefined()
      expect(envWithoutHooks.ZDOTDIR).toBe('/custom/user-zdotdir')
      expect(envWithoutHooks.BASH_ENV).toBe('/custom/user-bash-env.sh')

      if (process.platform !== 'win32') {
        const zshHookDir = join(fakeWorkmateHome, 'workmate', 'identity-shell', 'zsh')
        const bashHookFile = join(fakeWorkmateHome, 'workmate', 'identity-shell', 'bash-env.sh')
        mkdirSync(zshHookDir, { recursive: true })
        writeFileSync(join(zshHookDir, '.zshenv'), '# workmate-identity-shell-hook\n')
        writeFileSync(bashHookFile, '# workmate-identity-shell-hook\n')

        const envWithHooks = buildRuntimeEnv(baseSpec!)
        expect(envWithHooks.ZDOTDIR).toBe(zshHookDir)
        expect(envWithHooks.WORKMATE_ORIG_ZDOTDIR).toBe('/custom/user-zdotdir')
        expect(envWithHooks.BASH_ENV).toBe(bashHookFile)
        expect(envWithHooks.WORKMATE_ORIG_BASH_ENV).toBe('/custom/user-bash-env.sh')
        expect(envWithHooks.WORKMATE_IDENTITY_SHIMS_DIR).toBe(
          join(fakeWorkmateHome, 'workmate', 'identity-shims'),
        )
        expect(envWithHooks.WORKMATE_BIN_DIR).toBe(join(fakeWorkmateHome, 'workmate', 'bin'))
      }
    } finally {
      if (prevHome === undefined) delete process.env.WORKMATE_HOME
      else process.env.WORKMATE_HOME = prevHome
      if (prevZdotdir === undefined) delete process.env.ZDOTDIR
      else process.env.ZDOTDIR = prevZdotdir
      if (prevBashEnv === undefined) delete process.env.BASH_ENV
      else process.env.BASH_ENV = prevBashEnv
      if (prevBypass === undefined) delete process.env.WORKMATE_IDENTITY_BYPASS_SHIMS
      else process.env.WORKMATE_IDENTITY_BYPASS_SHIMS = prevBypass
      rmSync(fakeWorkmateHome, { recursive: true, force: true })
    }
  })
})
