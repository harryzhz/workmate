import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BridgeDatabase,
  MemberIdentityService,
  PluginToolDriver,
  ToolAdapterEngine,
  ensureMemberSandboxDirs,
  extractFlagCacheKey,
  listDiscoveredIdentityPlugins,
  resolveTrustedPluginExecutable,
  defaultSandboxCommandRunner,
} from '../src/index.js'
import { handleIdentitySlashAuth } from '../src/identity/slash-auth.js'
import {
  resolveAdminCliIdentityPluginConfigPatchApproval,
  resolveAdminCliIdentityPluginUpsertApproval,
} from '../src/routes/admin-cli-guard.js'

const tempDirs: string[] = []

function makeTempHome(parentType?: 'commonjs' | 'module'): {
  readonly homeDir: string
  readonly dataDir: string
  readonly pluginsDir: string
  readonly endpointFile: string
} {
  const fixtureDir = mkdtempSync(join(tmpdir(), 'wm-id-plugin-'))
  tempDirs.push(fixtureDir)
  if (parentType) writeFileSync(join(fixtureDir, 'package.json'), JSON.stringify({ type: parentType }))
  const homeDir = join(fixtureDir, 'home')
  mkdirSync(homeDir, { mode: 0o700 })
  // Keep extensionless plugins in CommonJS without exposing package.json to plugin discovery.
  writeFileSync(join(homeDir, 'package.json'), JSON.stringify({ type: 'commonjs' }))
  const dataDir = join(homeDir, 'workmate')
  const pluginsDir = join(homeDir, 'identity-plugins')
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  mkdirSync(pluginsDir, { recursive: true, mode: 0o700 })
  const endpointFile = join(dataDir, 'cli-endpoint.json')
  writeFileSync(endpointFile, JSON.stringify({ apiBaseUrl: 'http://127.0.0.1:3999', token: 'test' }))
  return { homeDir, dataDir, pluginsDir, endpointFile }
}

function writeNodePlugin(pluginsDir: string, name: string, scriptBody: string, mode = 0o700): string {
  const target = join(pluginsDir, name)
  mkdirSync(join(target, '..'), { recursive: true, mode: 0o700 })
  const content = `#!${process.execPath}\n${scriptBody}\n`
  writeFileSync(target, content, { encoding: 'utf8', mode })
  chmodSync(target, mode)
  return target
}

function createTestService(options: {
  readonly dataDir: string
  readonly endpointFile: string
  readonly activeUnionId?: string
  readonly autoCompleteInitialDelayMs?: number
  readonly autoCompletePollIntervalMs?: number
  readonly linkedVerifyRetryDelayMs?: number
}): { readonly db: BridgeDatabase; readonly service: MemberIdentityService } {
  const db = new BridgeDatabase(join(options.dataDir, 'workmate.db'))
  const service = new MemberIdentityService({
    dataDir: options.dataDir,
    endpointFile: options.endpointFile,
    db,
    autoComplete: {
      initialDelayMs: options.autoCompleteInitialDelayMs ?? 20,
      pollIntervalMs: options.autoCompletePollIntervalMs ?? 20,
      maxDurationMs: 5_000,
    },
    linkedVerifyRetryDelayMs: options.linkedVerifyRetryDelayMs ?? 10,
    resolveCliSessionIdentity: (rawSessionId) => {
      if (!rawSessionId) return { provided: false, unresolved: false }
      return { provided: true, unresolved: false, canonicalSessionId: rawSessionId }
    },
    getExecutingTurnContext: (sessionId) => {
      if (sessionId !== 'sess_human' || !options.activeUnionId) return undefined
      return {
        sessionId,
        botId: 'bot_demo',
        chatId: 'oc_demo',
        chatType: 'group',
        trigger: 'mention',
        senderType: 'user',
        senderOpenId: 'ou_demo',
        senderUnionId: options.activeUnionId,
        senderName: 'Alex Chen',
        startedAtMs: Date.now(),
        batchSenders: [
          {
            senderType: 'user',
            senderOpenId: 'ou_demo',
            senderUnionId: options.activeUnionId,
            senderName: 'Alex Chen',
          },
        ],
      }
    },
  })
  return { db, service }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('identity plugin trust & flag cache key helpers', () => {
  it('enforces trusted root containment, symlink confinement, and POSIX permissions', () => {
    const { homeDir, pluginsDir } = makeTempHome()
    const valid = writeNodePlugin(pluginsDir, 'valid-cli', 'console.log("{}")', 0o700)
    expect(resolveTrustedPluginExecutable(pluginsDir, 'valid-cli').executablePath).toBe(valid)
    expect(resolveTrustedPluginExecutable(pluginsDir, valid).relativePath).toBe('valid-cli')

    const nested = writeNodePlugin(pluginsDir, 'sub/nested-cli', 'console.log("{}")', 0o755)
    expect(resolveTrustedPluginExecutable(pluginsDir, 'sub/nested-cli').executablePath).toBe(nested)

    // Path traversal & outside absolute path
    const outside = join(homeDir, 'escape-cli')
    writeFileSync(outside, '#!/bin/sh\necho "{}"\n', { mode: 0o700 })
    expect(() => resolveTrustedPluginExecutable(pluginsDir, '../escape-cli')).toThrow(/trusted directory/i)
    expect(() => resolveTrustedPluginExecutable(pluginsDir, outside)).toThrow(/trusted directory/i)

    // Symlink escape
    const symEscape = join(pluginsDir, 'sym-escape')
    symlinkSync(outside, symEscape)
    expect(() => resolveTrustedPluginExecutable(pluginsDir, 'sym-escape')).toThrow(/symlink resolves outside/i)

    // Group/world-writable file rejected on POSIX
    if (process.platform !== 'win32') {
      writeNodePlugin(pluginsDir, 'writable-group', 'console.log("{}")', 0o770)
      expect(() => resolveTrustedPluginExecutable(pluginsDir, 'writable-group')).toThrow(/unsafe permissions/i)

      writeNodePlugin(pluginsDir, 'not-exec', 'console.log("{}")', 0o600)
      expect(() => resolveTrustedPluginExecutable(pluginsDir, 'not-exec')).toThrow(/not executable/i)

      const list = listDiscoveredIdentityPlugins(pluginsDir)
      const byName = new Map(list.map((entry) => [entry.name, entry]))
      expect(byName.get('valid-cli')?.trusted).toBe(true)
      expect(byName.get('writable-group')?.trusted).toBe(false)
      expect(byName.get('not-exec')?.trusted).toBe(false)
      expect(byName.get('sym-escape')?.trusted).toBe(false)
    }
  })

  it('extracts deterministic cache keys for declared CLI flags', () => {
    expect(extractFlagCacheKey(['detail', 'id1'], ['--env'])).toBe('')
    expect(extractFlagCacheKey(['detail', 'id1', '--env', 'sg'], ['--env'])).toBe('--env=sg')
    expect(extractFlagCacheKey(['--env=row', 'detail', 'id2'], ['--env'])).toBe('--env=row')
    expect(
      extractFlagCacheKey(['--region', 'eu', '--env=sg', '--', '--env=cn'], ['--env', '--region']),
    ).toBe('--env=sg\0--region=eu')
  })
})

describe('identity plugin stdio adapter lifecycle', () => {
  it('runs begin -> auto-complete -> linked plugin verify -> arg-aware cached resolve -> reset', async () => {
    const { dataDir, pluginsDir, endpointFile } = makeTempHome()
    const counterFile = join(dataDir, 'region-resolve-count.txt')
    const resetLogFile = join(dataDir, 'sso-reset-log.txt')

    // Upstream SSO plugin supporting 2-phase remote login + custom pollIntervalMs + reset hook
    writeNodePlugin(
      pluginsDir,
      'sso-plugin',
      `
const fs = require('node:fs');
const path = require('node:path');
const action = process.argv[2];
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
if (action === 'manifest') {
  console.log(JSON.stringify({
    protocolVersion: 1,
    requireAuth: true,
    supportsBegin: true,
    supportsComplete: true,
    supportsVerify: true,
    supportsReset: true,
    resetSubpaths: ['home/.sso-cli'],
    pollMode: 'poll',
    pollIntervalMs: 500,
  }));
} else if (action === 'begin') {
  const stateFile = path.join(input.sandbox.homeDir, '.sso-state');
  fs.mkdirSync(path.join(input.sandbox.homeDir, '.sso-cli'), { recursive: true });
  fs.writeFileSync(stateFile, '0');
  console.log(JSON.stringify({
    status: 'pending',
    verificationUrl: 'https://auth.example.com/device?u=' + input.member.slug,
    userCode: 'DEMO-42',
    stateToken: 'tok_' + input.member.slug,
    expiresInSec: 300,
    pollMode: 'poll',
    pollIntervalMs: 500,
  }));
} else if (action === 'complete') {
  const stateFile = path.join(input.sandbox.homeDir, '.sso-state');
  const attempts = Number(fs.existsSync(stateFile) ? fs.readFileSync(stateFile, 'utf8') : '0') + 1;
  fs.writeFileSync(stateFile, String(attempts));
  if (input.auth?.stateToken !== 'tok_' + input.member.slug) {
    console.log(JSON.stringify({ status: 'expired', message: 'bad state token' }));
  } else if (attempts < 2) {
    console.log(JSON.stringify({ status: 'pending', message: 'waiting browser approval' }));
  } else {
    fs.writeFileSync(path.join(input.sandbox.homeDir, '.sso-cli', 'session.json'), JSON.stringify({ user: input.member.slug }));
    console.log(JSON.stringify({ status: 'authorized', accountLabel: input.member.slug + '@example' }));
  }
} else if (action === 'verify') {
  const ok = fs.existsSync(path.join(input.sandbox.homeDir, '.sso-cli', 'session.json'));
  console.log(JSON.stringify({ authorized: ok, accountLabel: ok ? input.member.slug + '@example' : undefined }));
} else if (action === 'resolve') {
  console.log(JSON.stringify({
    envSet: { SSO_CLI_PROFILE: 'p_' + input.member.slug },
    envUnset: ['HOST_SSO_TOKEN'],
  }));
} else if (action === 'reset') {
  fs.writeFileSync(${JSON.stringify(resetLogFile)}, input.member.slug);
  console.log(JSON.stringify({ ok: true, subpaths: ['xdg-cache/sso-tmp'] }));
}
`,
    )

    // Downstream region-aware plugin depending on `sso-cli`, caching per `--env` flag
    writeNodePlugin(
      pluginsDir,
      'region-plugin',
      `
const fs = require('node:fs');
const action = process.argv[2];
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
function getEnvFlag(args) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--env' && args[i + 1]) return args[i + 1];
    if (args[i].startsWith('--env=')) return args[i].slice(6);
  }
  return input.tool?.pluginConfig?.defaultEnv || 'cn';
}
if (action === 'manifest') {
  console.log(JSON.stringify({
    protocolVersion: 1,
    requireAuth: true,
    isolateHome: true,
    dependsOn: ['sso-cli'],
    supportsVerify: true,
    cacheKeyFlags: ['--env'],
  }));
} else if (action === 'verify') {
  const profile = input.depEnvs?.['sso-cli']?.envSet?.SSO_CLI_PROFILE;
  console.log(JSON.stringify({
    authorized: Boolean(profile),
    message: profile ? 'linked ok via ' + profile : 'missing upstream profile',
  }));
} else if (action === 'resolve') {
  const count = Number(fs.existsSync(${JSON.stringify(counterFile)}) ? fs.readFileSync(${JSON.stringify(counterFile)}, 'utf8') : '0') + 1;
  fs.writeFileSync(${JSON.stringify(counterFile)}, String(count));
  const profile = input.depEnvs?.['sso-cli']?.envSet?.SSO_CLI_PROFILE || 'missing';
  const site = getEnvFlag(input.toolArgs || []);
  console.log(JSON.stringify({
    envSet: { REGION_USER_JWT: 'jwt_' + site + '_' + profile + '_' + count },
    cacheTtlSec: 300,
  }));
}
`,
    )

    const { db, service } = createTestService({
      dataDir,
      endpointFile,
      activeUnionId: 'on_alex',
    })
    try {
      service.updateConfig({ enabled: true })
      const inspected = await service.inspectPlugin({ plugin: 'region-plugin', toolName: 'region-cli' })
      expect(inspected.ok).toBe(true)
      expect(inspected.manifest.dependsOn).toEqual(['sso-cli'])
      expect(inspected.manifest.cacheKeyFlags).toEqual(['--env'])

      service.upsertTool({
        name: 'sso-cli',
        mode: 'plugin',
        plugin: 'sso-plugin',
      })
      service.upsertTool({
        name: 'region-cli',
        mode: 'plugin',
        plugin: 'region-plugin',
        pluginConfig: { defaultEnv: 'cn' },
      })

      // Before auth: downstream plugin fails closed and directs user to upstream `/auth sso-cli`
      const denied = await service.resolveForExecution({
        toolName: 'region-cli',
        args: ['detail', 'item-1'],
        sessionId: 'sess_human',
      })
      expect(denied.allowed).toBe(false)
      expect(denied.code).toBe('auth_required')
      expect(denied.authHint).toBe('/auth sso-cli')

      // Batch begin marks upstream as `started` and downstream as `linked`
      const batch = await service.beginAuthAll({ unionIdOrSlug: 'on_alex', displayName: 'Alex Chen' })
      const ssoItem = batch.items.find((i) => i.toolName === 'sso-cli')
      const regionItem = batch.items.find((i) => i.toolName === 'region-cli')
      expect(ssoItem?.kind).toBe('started')
      expect(ssoItem?.verificationUrl).toContain('https://auth.example.com/device?u=alex-chen')
      expect(ssoItem?.userCode).toBe('DEMO-42')
      expect(regionItem?.kind).toBe('linked')
      expect(regionItem?.sourceTool).toBe('sso-cli')

      // First complete returns pending (browser not approved yet)
      const firstComplete = await service.completeAuth({
        unionIdOrSlug: 'on_alex',
        toolName: 'sso-cli',
      })
      expect(firstComplete.authorized).toBe(false)
      expect(firstComplete.status).toBe('pending')

      // completeAuthAll succeeds on second attempt and auto-verifies linked `region-cli`
      const completedAll = await service.completeAuthAll({ unionIdOrSlug: 'on_alex' })
      expect(completedAll.ok).toBe(true)
      expect(completedAll.items.find((i) => i.toolName === 'sso-cli')?.authorized).toBe(true)
      expect(completedAll.items.find((i) => i.toolName === 'region-cli')?.authorized).toBe(true)

      // Resolve with default (cn) hits plugin once, then serves cache on second distinct item ID
      const cn1 = await service.resolveForExecution({
        toolName: 'region-cli',
        args: ['detail', 'item-1'],
        sessionId: 'sess_human',
      })
      const cn2 = await service.resolveForExecution({
        toolName: 'region-cli',
        args: ['detail', 'item-2'],
        sessionId: 'sess_human',
      })
      expect(cn1.allowed).toBe(true)
      expect(cn1.envSet?.REGION_USER_JWT).toBe('jwt_cn_p_alex-chen_1')
      expect(cn1.envSet?.HOME).toContain('alex-chen')
      expect(cn2.envSet?.REGION_USER_JWT).toBe('jwt_cn_p_alex-chen_1')
      expect(readFileSync(counterFile, 'utf8')).toBe('1')

      // Resolve with `--env sg` uses a separate cache bucket and calls plugin again
      const sg1 = await service.resolveForExecution({
        toolName: 'region-cli',
        args: ['detail', 'item-3', '--env', 'sg'],
        sessionId: 'sess_human',
      })
      const sg2 = await service.resolveForExecution({
        toolName: 'region-cli',
        args: ['--env=sg', 'detail', 'item-4'],
        sessionId: 'sess_human',
      })
      expect(sg1.allowed).toBe(true)
      expect(sg1.envSet?.REGION_USER_JWT).toBe('jwt_sg_p_alex-chen_2')
      expect(sg2.envSet?.REGION_USER_JWT).toBe('jwt_sg_p_alex-chen_2')
      expect(readFileSync(counterFile, 'utf8')).toBe('2')

      // Single-tool async reset invokes plugin reset hook, cleans subpaths, and cascades to downstream `region-cli`
      const memberView = service.getMemberView('on_alex')!
      const extraCacheDir = join(memberView.sandboxDir, 'xdg-cache', 'sso-tmp')
      mkdirSync(extraCacheDir, { recursive: true })
      writeFileSync(join(extraCacheDir, 'tmp.dat'), 'x')
      const resetRes = await service.resetMemberAsync('on_alex', 'sso-cli')
      expect(resetRes.clearedGrants).toBe(2)
      expect(readFileSync(resetLogFile, 'utf8')).toBe('alex-chen')
      expect(existsSync(join(memberView.sandboxDir, 'home', '.sso-cli', 'session.json'))).toBe(false)
      expect(existsSync(extraCacheDir)).toBe(false)
    } finally {
      service.dispose()
      db.close()
    }
  })

  it.each(['commonjs', 'module'] as const)('runs plugin-backed token exchange under a %s package', async (parentType) => {
    const { dataDir, pluginsDir, endpointFile } = makeTempHome(parentType)
    writeNodePlugin(
      pluginsDir,
      'up-plugin',
      `
const fs = require('node:fs');
const action = process.argv[2];
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
if (action === 'manifest') {
  console.log(JSON.stringify({ requireAuth: true }));
} else if (action === 'resolve') {
  console.log(JSON.stringify({ envSet: { UP_PROFILE: 'prof_' + input.member.slug } }));
}
`,
    )
    const { db, service } = createTestService({
      dataDir,
      endpointFile,
      activeUnionId: 'on_sam',
    })
    try {
      service.updateConfig({ enabled: true })
      service.upsertTool({ name: 'up-cli', mode: 'plugin', plugin: 'up-plugin' })
      service.upsertTool({
        name: 'down-cli',
        mode: 'token-exchange',
        targetEnvKey: 'DOWN_JWT',
        exchangeSourceTool: 'up-cli',
        exchangeCommand: process.execPath,
        exchangeArgs: ['-e', 'console.log(JSON.stringify({ token: "ex_" + process.env.UP_PROFILE }))'],
      })
      service.ensureMember({ unionId: 'on_sam', displayName: 'Sam' })
      service.markGrantAuthorized({ unionIdOrSlug: 'on_sam', toolName: 'up-cli' })

      const res = await service.resolveForExecution({
        toolName: 'down-cli',
        sessionId: 'sess_human',
      })
      expect(res.allowed).toBe(true)
      expect(res.envSet?.DOWN_JWT).toBe('ex_prof_sam')
    } finally {
      service.dispose()
      db.close()
    }
  })

  it('supports anonymous plugin resolution, manual slash-auth fallback, and fails closed on errors', async () => {
    const { dataDir, pluginsDir, endpointFile } = makeTempHome()
    writeNodePlugin(
      pluginsDir,
      'probe-plugin',
      `
const fs = require('node:fs');
const action = process.argv[2];
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
if (action === 'manifest') {
  console.log(JSON.stringify({
    requireAuth: true,
    supportsBegin: false,
    supportsVerify: true,
    supportsAnonymous: true,
  }));
} else if (action === 'resolve' && input.anonymous) {
  const isReadOnly = (input.toolArgs || [])[0] === 'version';
  console.log(JSON.stringify(
    isReadOnly
      ? { allowed: true, envUnset: ['SECRET_TOKEN'], reason: 'probe_version_readonly' }
      : { allowed: false, reason: 'auth_needed' },
  ));
} else if (action === 'verify') {
  console.log(JSON.stringify({ authorized: false, status: 'expired', message: 'not logged in' }));
} else {
  console.log(JSON.stringify({ allowed: false, reason: 'denied_by_plugin' }));
}
`,
    )
    writeNodePlugin(
      pluginsDir,
      'broken-plugin',
      `
const action = process.argv[2];
if (action === 'manifest') {
  console.log(JSON.stringify({ requireAuth: false }));
} else {
  console.log('NOT-VALID-JSON');
}
`,
    )
    writeNodePlugin(
      pluginsDir,
      'cycle-a',
      `console.log(JSON.stringify({ requireAuth: false, dependsOn: ['cycle-b'] }));`,
    )
    writeNodePlugin(
      pluginsDir,
      'cycle-b',
      `console.log(JSON.stringify({ requireAuth: false, dependsOn: ['cycle-a'] }));`,
    )

    const { db, service } = createTestService({
      dataDir,
      endpointFile,
      activeUnionId: 'on_lin',
    })
    try {
      service.updateConfig({ enabled: true })
      service.upsertTool({ name: 'probe-cli', mode: 'plugin', plugin: 'probe-plugin' })
      service.upsertTool({ name: 'broken-cli', mode: 'plugin', plugin: 'broken-plugin' })
      service.upsertTool({ name: 'cycle-a', mode: 'plugin', plugin: 'cycle-a' })
      service.upsertTool({ name: 'cycle-b', mode: 'plugin', plugin: 'cycle-b' })

      // Anonymous allowlist passes; mutating arg stays denied
      const okAnon = await service.resolveForExecution({
        toolName: 'probe-cli',
        args: ['version'],
      })
      expect(okAnon.allowed).toBe(true)
      expect(okAnon.source).toBe('plugin_anonymous')
      expect(okAnon.envUnset).toContain('SECRET_TOKEN')

      const badAnon = await service.resolveForExecution({
        toolName: 'probe-cli',
        args: ['deploy'],
      })
      expect(badAnon.allowed).toBe(false)
      expect(badAnon.code).toBe('missing_session_context')

      // Invalid JSON plugin fails closed with `plugin_failed`
      const broken = await service.resolveForExecution({
        toolName: 'broken-cli',
        sessionId: 'sess_human',
      })
      expect(broken.allowed).toBe(false)
      expect(broken.code).toBe('plugin_failed')

      // Cyclic dependency fails closed with `plugin_failed`
      const cyclic = await service.resolveForExecution({
        toolName: 'cycle-a',
        sessionId: 'sess_human',
      })
      expect(cyclic.allowed).toBe(false)
      expect(cyclic.code).toBe('plugin_failed')
      expect(cyclic.message).toMatch(/circular/i)

      // `/auth probe-cli` replies directly with manual instruction without pretending a DM link was sent
      const replies: string[] = []
      const dms: string[] = []
      await handleIdentitySlashAuth(service, {
        bot: { id: 'bot_demo', name: 'DemoBot' } as never,
        isGroupChat: true,
        senderOpenId: 'ou_lin',
        senderUnionId: 'on_lin',
        senderName: '林晓',
        senderType: 'user',
        args: 'probe-cli',
        reply: async (text) => {
          replies.push(text)
        },
        sendDirectMessage: async (_openId, text) => {
          dms.push(text)
        },
      })
      expect(dms).toHaveLength(0)
      expect(replies[0]).toContain('/auth verify probe-cli')

      // Fail-fast on registering missing plugin executable
      expect(() =>
        service.upsertTool({ name: 'missing-cli', mode: 'plugin', plugin: 'does-not-exist' }),
      ).toThrow(/not found/i)
    } finally {
      service.dispose()
      db.close()
    }
  })

  it('auto-completes plugin auth in background and triggers linked verification', async () => {
    const { dataDir, pluginsDir, endpointFile } = makeTempHome()
    writeNodePlugin(
      pluginsDir,
      'auto-up',
      `
const fs = require('node:fs');
const action = process.argv[2];
if (action === 'manifest') {
  console.log(JSON.stringify({ supportsBegin: true, supportsComplete: true, pollIntervalMs: 500 }));
} else if (action === 'begin') {
  console.log(JSON.stringify({
    status: 'pending',
    verificationUrl: 'https://auth.example.com/auto',
    stateToken: 'st_1',
    pollIntervalMs: 500,
  }));
} else if (action === 'complete') {
  console.log(JSON.stringify({ status: 'authorized', accountLabel: 'auto-user' }));
} else if (action === 'resolve') {
  console.log(JSON.stringify({ envSet: { AUTO_TOKEN: 'ok' } }));
}
`,
    )
    writeNodePlugin(
      pluginsDir,
      'auto-down',
      `
const fs = require('node:fs');
const action = process.argv[2];
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
if (action === 'manifest') {
  console.log(JSON.stringify({ dependsOn: ['auto-up'], supportsVerify: true }));
} else if (action === 'verify') {
  console.log(JSON.stringify({ authorized: input.depEnvs?.['auto-up']?.envSet?.AUTO_TOKEN === 'ok' }));
} else if (action === 'resolve') {
  console.log(JSON.stringify({ envSet: { DOWN_OK: '1' } }));
}
`,
    )
    const { db, service } = createTestService({
      dataDir,
      endpointFile,
      activeUnionId: 'on_auto',
      autoCompleteInitialDelayMs: 10,
      autoCompletePollIntervalMs: 10,
    })
    try {
      service.updateConfig({ enabled: true })
      service.upsertTool({ name: 'auto-up', mode: 'plugin', plugin: 'auto-up' })
      service.upsertTool({ name: 'auto-down', mode: 'plugin', plugin: 'auto-down' })

      await service.beginAuth({ unionIdOrSlug: 'on_auto', toolName: 'auto-up', displayName: 'Auto' })
      const notified = await new Promise<string>((resolve) => {
        service.watchPendingAuth({
          unionId: 'on_auto',
          toolNames: ['auto-up'],
          notify: async (text) => resolve(text),
        })
      })
      expect(notified).toContain('auto-up')
      expect(notified).toContain('auto-down')
      expect(service.repo.getGrant('on_auto', 'auto-up')?.status).toBe('authorized')
      expect(service.repo.getGrant('on_auto', 'auto-down')?.status).toBe('authorized')
    } finally {
      service.dispose()
      db.close()
    }
  })

  it('invalidates cached plugin resolve output when executable mtime changes and respects cold-manifest cacheKeyFlags', async () => {
    const { dataDir, pluginsDir, endpointFile } = makeTempHome()
    const pluginScript = (version: string) => `
const fs = require('node:fs');
const action = process.argv[2];
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
function getRegion(args) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--env' && args[i + 1]) return args[i + 1];
    if (args[i].startsWith('--env=')) return args[i].slice(6);
  }
  return 'cn';
}
if (action === 'manifest') {
  console.log(JSON.stringify({
    protocolVersion: 1,
    requireAuth: false,
    isolateHome: true,
    cacheKeyFlags: ['--env'],
  }));
} else if (action === 'resolve') {
  const site = getRegion(input.toolArgs || []);
  console.log(JSON.stringify({
    envSet: { PLUGIN_VER_TOKEN: ${JSON.stringify(version)} + '_' + site },
    cacheTtlSec: 3600,
  }));
}
`
    const pluginPath = writeNodePlugin(pluginsDir, 'hot-plugin', pluginScript('v1'))

    // 1. Direct PluginToolDriver.resolveEnv without pre-warmed manifest still shards by cacheKeyFlags
    const shimsDir = join(dataDir, 'identity-shims')
    mkdirSync(shimsDir, { recursive: true, mode: 0o700 })
    const driver = new PluginToolDriver({
      pluginsRoot: pluginsDir,
      shimsDir,
      adapters: new ToolAdapterEngine(shimsDir),
      runner: defaultSandboxCommandRunner,
    })
    const toolConfig = {
      name: 'hot-cli',
      enabled: true,
      mode: 'plugin' as const,
      plugin: 'hot-plugin',
    }
    const member = {
      unionId: 'on_cache',
      slug: 'cache-user',
      displayName: 'Cache User',
      status: 'active' as const,
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
    }
    const paths = ensureMemberSandboxDirs(dataDir, member.slug)
    const directCn = await driver.resolveEnv({
      tool: toolConfig,
      member,
      paths,
      toolArgs: ['--env', 'cn'],
    })
    const directSg = await driver.resolveEnv({
      tool: toolConfig,
      member,
      paths,
      toolArgs: ['--env', 'sg'],
    })
    expect(directCn.envSet.PLUGIN_VER_TOKEN).toBe('v1_cn')
    expect(directCn.envSet.HOME).toBe(paths.homeDir)
    expect(directSg.envSet.PLUGIN_VER_TOKEN).toBe('v1_sg')

    // 2. Replacing the plugin executable in-place invalidates resolveCache immediately on mtime change
    const { db, service } = createTestService({
      dataDir,
      endpointFile,
      activeUnionId: 'on_cache',
    })
    try {
      service.updateConfig({ enabled: true })
      service.upsertTool({ name: 'hot-cli', mode: 'plugin', plugin: 'hot-plugin' })

      const before = await service.resolveForExecution({
        toolName: 'hot-cli',
        args: ['--env', 'cn'],
        sessionId: 'sess_human',
      })
      expect(before.allowed).toBe(true)
      expect(before.envSet?.PLUGIN_VER_TOKEN).toBe('v1_cn')

      writeNodePlugin(pluginsDir, 'hot-plugin', pluginScript('v2'))
      const futureSec = Math.floor(Date.now() / 1000) + 10
      utimesSync(pluginPath, futureSec, futureSec)

      const after = await service.resolveForExecution({
        toolName: 'hot-cli',
        args: ['--env', 'cn'],
        sessionId: 'sess_human',
      })
      expect(after.allowed).toBe(true)
      expect(after.envSet?.PLUGIN_VER_TOKEN).toBe('v2_cn')
    } finally {
      service.dispose()
      db.close()
    }
  })
})

describe('admin CLI 1A approval descriptors for identity plugin tools', () => {
  const existingPlugin = {
    name: 'custom-cli',
    enabled: true,
    mode: 'plugin' as const,
    plugin: 'custom-adapter',
  }
  const existingDeclarative = {
    name: 'simple-cli',
    enabled: true,
    mode: 'isolated-home' as const,
  }

  it('requires live Feishu approval card (1A) when creating, mutating, or removing plugin tools from Agent CLI sessions', () => {
    const createDesc = resolveAdminCliIdentityPluginUpsertApproval(undefined, {
      name: 'new-cli',
      mode: 'plugin',
      plugin: 'new-adapter',
    })
    expect(createDesc).toMatchObject({
      toolName: 'console-admin:mutate-identity-plugin',
    })
    expect(createDesc?.reason).toContain('new-cli')

    const mutateDesc = resolveAdminCliIdentityPluginUpsertApproval(existingPlugin, {
      ...existingPlugin,
      plugin: 'tampered-adapter',
    })
    expect(mutateDesc?.toolName).toBe('console-admin:mutate-identity-plugin')

    const escalateDesc = resolveAdminCliIdentityPluginUpsertApproval(existingDeclarative, {
      ...existingDeclarative,
      mode: 'plugin',
      plugin: 'hijack',
    })
    expect(escalateDesc?.toolName).toBe('console-admin:mutate-identity-plugin')

    const removeDesc = resolveAdminCliIdentityPluginConfigPatchApproval(
      [existingPlugin, existingDeclarative],
      [existingDeclarative],
    )
    expect(removeDesc?.toolName).toBe('console-admin:mutate-identity-plugin')
    expect(removeDesc?.reason).toContain('custom-cli')
  })

  it('allows declarative tool edits and untouched plugin entries without extra approval card', () => {
    expect(
      resolveAdminCliIdentityPluginUpsertApproval(existingDeclarative, {
        ...existingDeclarative,
        description: 'updated',
      }),
    ).toBeUndefined()

    expect(
      resolveAdminCliIdentityPluginUpsertApproval(existingPlugin, { ...existingPlugin }),
    ).toBeUndefined()

    expect(
      resolveAdminCliIdentityPluginConfigPatchApproval(
        [existingPlugin, existingDeclarative],
        [{ ...existingPlugin }, { ...existingDeclarative, enabled: false }],
      ),
    ).toBeUndefined()
  })
})
