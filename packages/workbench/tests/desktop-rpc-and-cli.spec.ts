import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { LarkPlatformManager } from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LarkBridgeManager } from '../src/bridge-manager.js'
import {
  buildCliWrapperContent,
  ensureCliAuthEndpoint,
  installLocalCliAndSkill,
  isDefaultDshHomeDataDir,
  resolveBundledAssetPaths,
} from '../src/cli-support.js'
import { resolveDataDir } from '../src/storage/db-cli.js'
import {
  LARK_BRIDGE_RPC_ENDPOINT,
  LARK_BRIDGE_RPC_PATH,
  createLarkConnectionRpcHandler,
  createLarkHttpHandler,
  type ConnectionAdmitter,
} from '../src/http-api.js'
import { RuntimeCatalog } from '../src/runtime-catalog.js'
import { LARK_SESSION_OPEN_PATH, handleLoopbackSessionOpen } from '../src/session-handoff.js'
import { LarkBridgeStore } from '../src/store.js'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lark-desktop-test-'))
  tempDirs.push(dir)
  return dir
}

describe('Desktop Connection RPC handler & cross-platform CLI support', () => {
  it('handles DSH Connection RPC envelopes cleanly across owner endpoints and errors', async () => {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    const platform = new LarkPlatformManager(
      dir,
      vi.fn().mockRejectedValue(new Error('offline')) as unknown as typeof fetch,
    )
    const fakeCtx = {
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
      get: () => undefined,
      llm: { listProviders: () => [], listModels: async () => [] },
      agents: { get: () => undefined },
    } as unknown as Context

    const manager = {
      store,
      runtimes: new RuntimeCatalog(fakeCtx),
      platform,
      cliAuth: ensureCliAuthEndpoint(dir, ''),
      listBotStatuses: () => [],
      listArchivedSessionIds: () => [],
      sessionWebUrl: (sid: string) => `http://127.0.0.1:43210/#session=${sid}`,
      schedules: { listViews: async () => ({ available: true, schedules: [] }) },
    } as never

    const rpcFetch = createLarkConnectionRpcHandler(fakeCtx, manager)

    // 1. Standard GET health via Connection RPC envelope
    const healthRes = await rpcFetch(
      new Request(`http://dsh.internal${LARK_BRIDGE_RPC_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'client-request',
          rpcId: 'rpc-1',
          method: LARK_BRIDGE_RPC_ENDPOINT,
          payload: { method: 'GET', path: '/health' },
        }),
      }),
    )
    expect(healthRes.status).toBe(200)
    const healthBody = (await healthRes.json()) as {
      type: string
      rpcId: string
      result: { ok: boolean; value?: { ok: boolean; principal: string } }
    }
    expect(healthBody.type).toBe('server-response')
    expect(healthBody.rpcId).toBe('rpc-1')
    expect(healthBody.result.ok).toBe(true)
    expect(healthBody.result.value?.principal).toBe('owner')

    // 2. Owner-only endpoint (/fs/dirs) succeeds over Desktop Connection RPC
    const fsRes = await rpcFetch(
      new Request(`http://dsh.internal${LARK_BRIDGE_RPC_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'client-request',
          rpcId: 'rpc-2',
          method: LARK_BRIDGE_RPC_ENDPOINT,
          payload: { method: 'GET', path: `/fs/dirs?path=${encodeURIComponent(dir)}` },
        }),
      }),
    )
    const fsBody = (await fsRes.json()) as {
      rpcId: string
      result: { ok: boolean; value?: { path: string } }
    }
    expect(fsBody.rpcId).toBe('rpc-2')
    expect(fsBody.result.ok).toBe(true)
    expect(fsBody.result.value?.path).toBeTruthy()

    // 3. Business 404 maps to structured RPC failure preserving rpcId
    const notFoundRes = await rpcFetch(
      new Request(`http://dsh.internal${LARK_BRIDGE_RPC_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'client-request',
          rpcId: 'rpc-3',
          method: LARK_BRIDGE_RPC_ENDPOINT,
          payload: { method: 'POST', path: '/bots/missing/toggle' },
        }),
      }),
    )
    expect(notFoundRes.status).toBe(200)
    const notFoundBody = (await notFoundRes.json()) as {
      rpcId: string
      result: { ok: boolean; error?: { code: string; message: string; details: { status: number } } }
    }
    expect(notFoundBody.rpcId).toBe('rpc-3')
    expect(notFoundBody.result.ok).toBe(false)
    expect(notFoundBody.result.error?.message).toBe('bot_not_found')
    expect(notFoundBody.result.error?.details.status).toBe(404)

    // 4. Non-POST is rejected with 405
    const getRes = await rpcFetch(
      new Request(`http://dsh.internal${LARK_BRIDGE_RPC_PATH}`, { method: 'GET' }),
    )
    expect(getRes.status).toBe(405)
  })

  it('defers writing cli-endpoint.json until live origin is bound, preserves token, and emits Electron-safe wrappers', () => {
    const dir = makeTempDir()
    const auth = ensureCliAuthEndpoint(dir, '')
    expect(auth.apiBaseUrl).toBe('')
    expect(existsSync(auth.endpointFile)).toBe(false)

    auth.updateBaseUrl('http://127.0.0.1:54321/')
    expect(auth.apiBaseUrl).toBe('http://127.0.0.1:54321/api/workmate')
    const saved = JSON.parse(readFileSync(auth.endpointFile, 'utf8')) as {
      apiBaseUrl: string
      publicBaseUrl: string
      token: string
    }
    expect(saved.apiBaseUrl).toBe('http://127.0.0.1:54321/api/workmate')
    expect(saved.publicBaseUrl).toBe('http://127.0.0.1:54321')
    expect(saved.token).toBe(auth.token)

    // Re-initializing preserves the same token across Desktop restarts on a new port
    const reloaded = ensureCliAuthEndpoint(dir, '')
    expect(reloaded.token).toBe(auth.token)
    reloaded.updateBaseUrl('http://127.0.0.1:59999')
    expect(reloaded.apiBaseUrl).toBe('http://127.0.0.1:59999/api/workmate')

    // Electron wrapper sets ELECTRON_RUN_AS_NODE=1 on both POSIX and Windows
    const macElectron = buildCliWrapperContent({
      endpointFile: auth.endpointFile,
      cliEntry: '/pkg/dist/workmate.mjs',
      execPath: '/Applications/WorkMate.app/Contents/MacOS/WorkMate',
      isElectron: true,
      platform: 'darwin',
    })
    expect(macElectron.fileName).toBe('workmate')
    expect(macElectron.content).toContain('export ELECTRON_RUN_AS_NODE=1')

    const winElectron = buildCliWrapperContent({
      endpointFile: 'C:\\Users\\demo\\.workmate\\workmate\\cli-endpoint.json',
      cliEntry: 'C:\\pkg\\dist\\workmate.mjs',
      execPath: 'C:\\Program Files\\WorkMate\\WorkMate.exe',
      isElectron: true,
      platform: 'win32',
    })
    expect(winElectron.fileName).toBe('workmate.cmd')
    expect(winElectron.content).toContain('set "ELECTRON_RUN_AS_NODE=1"')

    const standardNode = buildCliWrapperContent({
      endpointFile: auth.endpointFile,
      cliEntry: '/pkg/dist/workmate.mjs',
      execPath: '/usr/local/bin/node',
      isElectron: false,
      platform: 'linux',
    })
    expect(standardNode.content).not.toContain('ELECTRON_RUN_AS_NODE')

    // Standalone packaged bundle asset resolution
    const pkgDir = makeTempDir()
    mkdirSync(join(pkgDir, 'dist'), { recursive: true })
    mkdirSync(join(pkgDir, 'skills', 'workmate'), { recursive: true })
    writeFileSync(join(pkgDir, 'dist', 'workmate.mjs'), '#!/usr/bin/env node\n', 'utf8')
    writeFileSync(join(pkgDir, 'skills', 'workmate', 'SKILL.md'), '# skill\n', 'utf8')
    const located = resolveBundledAssetPaths(join(pkgDir, 'dist'))
    expect(located.cliEntry).toBe(join(pkgDir, 'dist', 'workmate.mjs'))
    expect(located.skillSource).toBe(join(pkgDir, 'skills', 'workmate', 'SKILL.md'))
  })

  it('isolates non-default WORKMATE_HOME instances from overwriting host-global CLI/skill paths', () => {
    const fakeHome = makeTempDir()
    const pkgDir = makeTempDir()
    mkdirSync(join(pkgDir, 'dist'), { recursive: true })
    mkdirSync(join(pkgDir, 'skills', 'workmate'), { recursive: true })
    writeFileSync(join(pkgDir, 'dist', 'workmate.mjs'), '#!/usr/bin/env node\n', 'utf8')
    writeFileSync(join(pkgDir, 'skills', 'workmate', 'SKILL.md'), '# skill v1\n', 'utf8')

    const defaultDataDir = join(fakeHome, '.workmate', 'workmate')
    const e2eDataDir = join(fakeHome, '.workmate-e2e', 'workmate')
    const defaultEndpoint = join(defaultDataDir, 'cli-endpoint.json')
    const e2eEndpoint = join(e2eDataDir, 'cli-endpoint.json')

    expect(isDefaultDshHomeDataDir(defaultDataDir, fakeHome)).toBe(true)
    expect(isDefaultDshHomeDataDir(e2eDataDir, fakeHome)).toBe(false)

    // 1. Default ~/.workmate instance installs both instance-local and host-global wrapper + skill.
    installLocalCliAndSkill(defaultDataDir, defaultEndpoint, {
      baseDir: join(pkgDir, 'dist'),
      homeDir: fakeHome,
      agentsHome: join(fakeHome, '.agents'),
    })
    const globalBin = join(fakeHome, '.local', 'bin', process.platform === 'win32' ? 'workmate.cmd' : 'workmate')
    const defaultLocalBin = join(defaultDataDir, 'bin', process.platform === 'win32' ? 'workmate.cmd' : 'workmate')
    const globalSkill = join(fakeHome, '.agents', 'skills', 'workmate', 'SKILL.md')

    expect(existsSync(defaultLocalBin)).toBe(true)
    expect(existsSync(globalBin)).toBe(true)
    expect(readFileSync(globalBin, 'utf8')).toContain('WORKMATE_HOME')
    expect(readFileSync(globalBin, 'utf8')).toContain(defaultEndpoint)
    expect(readFileSync(defaultLocalBin, 'utf8')).not.toContain('WORKMATE_HOME')
    expect(readFileSync(globalSkill, 'utf8')).toBe('# skill v1\n')

    // 2. Secondary isolated ~/.workmate-e2e instance installs only its own private bin, preserving global bin & skill.
    writeFileSync(join(pkgDir, 'skills', 'workmate', 'SKILL.md'), '# skill e2e-override\n', 'utf8')
    installLocalCliAndSkill(e2eDataDir, e2eEndpoint, {
      baseDir: join(pkgDir, 'dist'),
      homeDir: fakeHome,
      agentsHome: join(fakeHome, '.agents'),
    })
    const e2eLocalBin = join(e2eDataDir, 'bin', process.platform === 'win32' ? 'workmate.cmd' : 'workmate')
    expect(existsSync(e2eLocalBin)).toBe(true)
    expect(readFileSync(e2eLocalBin, 'utf8')).toContain(e2eEndpoint)
    expect(readFileSync(globalBin, 'utf8')).toContain(defaultEndpoint)
    expect(readFileSync(globalBin, 'utf8')).not.toContain(e2eEndpoint)
    expect(readFileSync(globalSkill, 'utf8')).toBe('# skill v1\n')
  })

  it('syncs workmate skill into extra agent-specific skill directories (e.g. ClaudeCode) safely and idempotently', () => {
    const fakeHome = makeTempDir()
    const pkgDir = makeTempDir()
    mkdirSync(join(pkgDir, 'dist'), { recursive: true })
    mkdirSync(join(pkgDir, 'skills', 'workmate'), { recursive: true })
    writeFileSync(join(pkgDir, 'dist', 'workmate.mjs'), '#!/usr/bin/env node\n', 'utf8')
    writeFileSync(join(pkgDir, 'skills', 'workmate', 'SKILL.md'), '# skill v1\n', 'utf8')

    const defaultDataDir = join(fakeHome, '.workmate', 'workmate')
    const defaultEndpoint = join(defaultDataDir, 'cli-endpoint.json')
    const e2eDataDir = join(fakeHome, '.workmate-e2e', 'workmate')
    const e2eEndpoint = join(e2eDataDir, 'cli-endpoint.json')

    const agentsHome = join(fakeHome, '.agents')
    const canonicalDir = join(agentsHome, 'skills', 'workmate')
    const claudeSkillsRoot = join(fakeHome, '.claude', 'skills')
    const customExistingRoot = join(fakeHome, '.custom-dir', 'skills')
    const brokenLinkRoot = join(fakeHome, '.broken-link', 'skills')
    const blockedFileRoot = join(fakeHome, '.blocked-file', 'skills')
    const aliasSkillsRoot = join(fakeHome, '.alias-agents-skills')

    // Pre-seed: existing real directory with extra user file, dangling symlink, regular file collision, and root symlink alias.
    mkdirSync(join(customExistingRoot, 'workmate'), { recursive: true })
    writeFileSync(join(customExistingRoot, 'workmate', 'SKILL.md'), '# outdated\n', 'utf8')
    writeFileSync(join(customExistingRoot, 'workmate', 'notes.md'), 'keep me\n', 'utf8')

    mkdirSync(brokenLinkRoot, { recursive: true })
    symlinkSync(join(fakeHome, 'nonexistent-target'), join(brokenLinkRoot, 'workmate'))

    mkdirSync(blockedFileRoot, { recursive: true })
    writeFileSync(join(blockedFileRoot, 'workmate'), 'regular-file\n', 'utf8')

    mkdirSync(join(agentsHome, 'skills'), { recursive: true })
    symlinkSync(join(agentsHome, 'skills'), aliasSkillsRoot)

    const warnings: string[] = []
    const extraSkillDirs = [
      '~/.claude/skills',
      customExistingRoot,
      brokenLinkRoot,
      blockedFileRoot,
      aliasSkillsRoot,
      join(agentsHome, 'skills'),
    ]

    installLocalCliAndSkill(defaultDataDir, defaultEndpoint, {
      baseDir: join(pkgDir, 'dist'),
      homeDir: fakeHome,
      agentsHome,
      extraSkillDirs,
      logger: { warn: (m) => warnings.push(m) },
    })

    // 1. Canonical skill is written and ClaudeCode path links directly to it.
    const claudeSkillDir = join(claudeSkillsRoot, 'workmate')
    expect(readFileSync(join(canonicalDir, 'SKILL.md'), 'utf8')).toBe('# skill v1\n')
    expect(lstatSync(claudeSkillDir).isSymbolicLink()).toBe(true)
    expect(realpathSync(claudeSkillDir)).toBe(realpathSync(canonicalDir))
    expect(readFileSync(join(claudeSkillDir, 'SKILL.md'), 'utf8')).toBe('# skill v1\n')

    // 2. Existing physical skill dir is updated in place without deleting sibling user files.
    expect(lstatSync(join(customExistingRoot, 'workmate')).isDirectory()).toBe(true)
    expect(lstatSync(join(customExistingRoot, 'workmate')).isSymbolicLink()).toBe(false)
    expect(readFileSync(join(customExistingRoot, 'workmate', 'SKILL.md'), 'utf8')).toBe('# skill v1\n')
    expect(readFileSync(join(customExistingRoot, 'workmate', 'notes.md'), 'utf8')).toBe('keep me\n')

    // 3. Dangling symlink is repaired to point at canonical skill dir.
    expect(lstatSync(join(brokenLinkRoot, 'workmate')).isSymbolicLink()).toBe(true)
    expect(realpathSync(join(brokenLinkRoot, 'workmate'))).toBe(realpathSync(canonicalDir))

    // 4. Non-directory regular file is left untouched with a warning.
    expect(readFileSync(join(blockedFileRoot, 'workmate'), 'utf8')).toBe('regular-file\n')
    expect(warnings.some((w) => w.includes('not a directory or symlink'))).toBe(true)

    // 5. Updating bundled SKILL.md refreshes both symlinked and in-place copies cleanly.
    writeFileSync(join(pkgDir, 'skills', 'workmate', 'SKILL.md'), '# skill v2\n', 'utf8')
    installLocalCliAndSkill(defaultDataDir, defaultEndpoint, {
      baseDir: join(pkgDir, 'dist'),
      homeDir: fakeHome,
      agentsHome,
      extraSkillDirs,
    })
    expect(lstatSync(claudeSkillDir).isSymbolicLink()).toBe(true)
    expect(readFileSync(join(claudeSkillDir, 'SKILL.md'), 'utf8')).toBe('# skill v2\n')
    expect(readFileSync(join(customExistingRoot, 'workmate', 'SKILL.md'), 'utf8')).toBe('# skill v2\n')

    // 6. Isolated secondary WORKMATE_HOME never overwrites canonical or extra global skill paths.
    writeFileSync(join(pkgDir, 'skills', 'workmate', 'SKILL.md'), '# skill e2e-override\n', 'utf8')
    installLocalCliAndSkill(e2eDataDir, e2eEndpoint, {
      baseDir: join(pkgDir, 'dist'),
      homeDir: fakeHome,
      agentsHome,
      extraSkillDirs,
    })
    expect(readFileSync(join(claudeSkillDir, 'SKILL.md'), 'utf8')).toBe('# skill v2\n')
    expect(readFileSync(join(customExistingRoot, 'workmate', 'SKILL.md'), 'utf8')).toBe('# skill v2\n')
  })

  it('aggregates declared external runtime skillDirs dynamically through RuntimeCatalog', async () => {
    const fakeCtx = {
      get: (key: string) => {
        if (key === 'externalRuntimes') {
          return {
            list: () => [
              {
                id: 'claude-code',
                displayName: 'ClaudeCode',
                description: 'Claude Code ACP',
                providerId: 'claude-code-cli',
                defaultModel: 'default',
                skillDirs: ['/Users/demo/.claude/skills'],
              },
              {
                id: 'codex',
                displayName: 'Codex',
                description: 'Codex',
                providerId: 'codex-cli',
                defaultModel: 'gpt-6.1-sol',
              },
            ],
            get: () => undefined,
            listSkillDirs: () => ['/Users/demo/.claude/skills', '/Users/demo/.claude-work/skills'],
          }
        }
        return undefined
      },
      logger: { warn: () => {} },
    } as unknown as Context

    const catalog = new RuntimeCatalog(fakeCtx)
    expect(catalog.listSkillDirs()).toEqual([
      '/Users/demo/.claude/skills',
      '/Users/demo/.claude-work/skills',
    ])
    const runtimes = await catalog.list()
    expect(runtimes.find((r) => r.id === 'claude-code')?.skillDirs).toEqual([
      '/Users/demo/.claude/skills',
    ])
    expect(runtimes.find((r) => r.id === 'codex')?.skillDirs).toBeUndefined()

    // Fallback path when externalRuntimes only exposes `list()` without `listSkillDirs()`.
    const fallbackCtx = {
      get: (key: string) =>
        key === 'externalRuntimes'
          ? {
              list: () => [
                {
                  id: 'custom-agent',
                  displayName: 'Custom',
                  description: '',
                  providerId: 'custom-cli',
                  defaultModel: 'default',
                  skillDirs: ['/Users/demo/.custom/skills'],
                },
              ],
              get: () => undefined,
            }
          : undefined,
      logger: { warn: () => {} },
    } as unknown as Context
    expect(new RuntimeCatalog(fallbackCtx).listSkillDirs()).toEqual(['/Users/demo/.custom/skills'])
  })

  it('resolves dataDir precedence across explicit flag, WORKMATE_ENDPOINT_FILE, and WORKMATE_HOME/DSH_HOME', () => {
    const fakeHome = makeTempDir()
    const defaultDataDir = join(fakeHome, '.workmate', 'workmate')
    const e2eDataDir = join(fakeHome, '.workmate-e2e', 'workmate')
    const e2eEndpoint = join(e2eDataDir, 'cli-endpoint.json')

    // 3. resolveDataDir follows precedence: explicit flag > WORKMATE_ENDPOINT_FILE > WORKMATE_HOME/DSH_HOME.
    const prevWmEndpoint = process.env.WORKMATE_ENDPOINT_FILE
    const prevEndpoint = process.env.WORKMATE_ENDPOINT_FILE
    const prevWmHome = process.env.WORKMATE_HOME
    const prevDshHome = process.env.DSH_HOME
    try {
      delete process.env.WORKMATE_ENDPOINT_FILE
      delete process.env.WORKMATE_HOME
      process.env.DSH_HOME = join(fakeHome, '.workmate')
      process.env.WORKMATE_ENDPOINT_FILE = e2eEndpoint
      expect(resolveDataDir()).toBe(e2eDataDir)
      expect(resolveDataDir(defaultDataDir)).toBe(defaultDataDir)
      delete process.env.WORKMATE_ENDPOINT_FILE
      process.env.WORKMATE_HOME = join(fakeHome, '.workmate-e2e')
      expect(resolveDataDir()).toBe(e2eDataDir)
    } finally {
      if (prevWmEndpoint === undefined) delete process.env.WORKMATE_ENDPOINT_FILE
      else process.env.WORKMATE_ENDPOINT_FILE = prevWmEndpoint
      if (prevEndpoint === undefined) delete process.env.WORKMATE_ENDPOINT_FILE
      else process.env.WORKMATE_ENDPOINT_FILE = prevEndpoint
      if (prevWmHome === undefined) delete process.env.WORKMATE_HOME
      else process.env.WORKMATE_HOME = prevWmHome
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
    }
  })

  it('issues loopback-only Desktop session handoff tickets without leaking launchToken and enforces strict defenses', async () => {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    const fakeCtx = {
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
      get: () => undefined,
      llm: { listProviders: () => [], listModels: async () => [] },
      agents: { get: () => undefined },
      sessions: { list: () => [] },
    } as unknown as Context

    const manager = new LarkBridgeManager(
      fakeCtx,
      {
        dataDir: dir,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 50,
        autoInstallCliAndSkill: false,
      },
      store,
    )

    const authenticatedUrl = vi.fn(
      (baseUrl: string) => `${baseUrl.replace(/\/+$/, '')}/?token=secret-launch-token-123`,
    )
    let isAuthed = false
    const connection: ConnectionAdmitter = {
      admit: () => (isAuthed ? { peer: { principal: { kind: 'owner' } } } : { rejection: 401 }),
      authenticatedUrl,
    }

    const runHttp = (opts: {
      method?: string
      url: string
      headers?: Record<string, string>
      remoteAddress?: string
    }): Promise<{ status: number; headers: Record<string, string>; body: string }> =>
      new Promise((resolve, reject) => {
        const req = Readable.from([]) as unknown as IncomingMessage
        req.method = opts.method ?? 'GET'
        req.url = opts.url
        req.headers = opts.headers ?? {}
        ;(req as unknown as { socket?: { remoteAddress?: string } }).socket = {
          remoteAddress: opts.remoteAddress ?? '127.0.0.1',
        }
        let status = 200
        let headers: Record<string, string> = {}
        let body = ''
        const res = {
          writeHead(code: number, hdrs?: Record<string, string>) {
            status = code
            headers = hdrs ?? {}
            return res
          },
          end(chunk?: string | Buffer) {
            if (chunk) body += chunk.toString()
            resolve({ status, headers, body })
          },
        } as unknown as ServerResponse
        Promise.resolve(createLarkHttpHandler(fakeCtx, connection, manager)(req, res)).catch(reject)
      })

    // 1. Desktop ephemeral loopback origin generates a signed handoff URL (never leaking launchToken)
    manager.bindLiveWebOrigin('http://127.0.0.1:52561', connection)
    const sid = 'session-handoff-demo-1'
    const handoffUrl = manager.sessionWebUrl(sid)
    expect(handoffUrl.startsWith(`http://127.0.0.1:52561${LARK_SESSION_OPEN_PATH}?`)).toBe(true)
    expect(handoffUrl).not.toContain('secret-launch-token-123')
    const parsedHandoff = new URL(handoffUrl)
    const relativePath = `${parsedHandoff.pathname}${parsedHandoff.search}`

    // 2. Unauthenticated browser top-level navigation (including from Feishu Web cross-site tab)
    //    receives a same-origin HTML bounce carrying `/?token=<launchToken>#session=<sid>`
    const bounceRes = await runHttp({
      url: relativePath,
      headers: {
        host: '127.0.0.1:52561',
        'sec-fetch-site': 'cross-site',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
      },
    })
    expect(bounceRes.status).toBe(200)
    expect(bounceRes.headers['cache-control']).toBe('no-store')
    expect(bounceRes.headers['referrer-policy']).toBe('no-referrer')
    expect(bounceRes.headers['x-frame-options']).toBe('DENY')
    expect(bounceRes.body).toContain(
      `window.location.replace("/?token=secret-launch-token-123#session=${encodeURIComponent(sid)}")`,
    )
    expect(authenticatedUrl).toHaveBeenCalledTimes(1)

    // 3. Once the browser holds a valid DSH cookie, bounce skips launchToken completely
    isAuthed = true
    const authedRes = await runHttp({
      url: relativePath,
      headers: { host: '127.0.0.1:52561' },
    })
    expect(authedRes.status).toBe(200)
    expect(authedRes.body).toContain(`window.location.replace("/#session=${encodeURIComponent(sid)}")`)
    expect(authedRes.body).not.toContain('secret-launch-token-123')
    expect(authenticatedUrl).toHaveBeenCalledTimes(1)

    // 4. Security defenses fail closed on tampering, DNS rebinding, remote peers, and JS fetches
    isAuthed = false
    const badTicket = await runHttp({
      url: `${LARK_SESSION_OPEN_PATH}?session=${encodeURIComponent(sid)}&ticket=tampered`,
      headers: { host: '127.0.0.1:52561' },
    })
    expect(badTicket.status).toBe(403)

    const wrongSession = await runHttp({
      url: `${LARK_SESSION_OPEN_PATH}?session=other-session&ticket=${encodeURIComponent(parsedHandoff.searchParams.get('ticket')!)}`,
      headers: { host: '127.0.0.1:52561' },
    })
    expect(wrongSession.status).toBe(403)

    const dnsRebind = await runHttp({
      url: relativePath,
      headers: { host: 'evil.example:52561' },
    })
    expect(dnsRebind.status).toBe(403)

    const remotePeer = await runHttp({
      url: relativePath,
      headers: { host: '127.0.0.1:52561' },
      remoteAddress: '198.51.100.99',
    })
    expect(remotePeer.status).toBe(403)

    const crossSiteFetch = await runHttp({
      url: relativePath,
      headers: {
        host: '127.0.0.1:52561',
        origin: 'https://evil.example',
        'sec-fetch-mode': 'cors',
        'sec-fetch-dest': 'empty',
      },
    })
    expect(crossSiteFetch.status).toBe(403)

    const wrongMethod = await runHttp({
      method: 'POST',
      url: relativePath,
      headers: { host: '127.0.0.1:52561' },
    })
    expect(wrongMethod.status).toBe(405)

    // 5. Non-loopback LAN/public listener NEVER emits handoff URLs and disables `/api/workmate/open`
    manager.bindLiveWebOrigin('http://192.168.1.10:3880', connection)
    expect(manager.sessionWebUrl(sid)).toBe(`http://192.168.1.10:3880/#session=${encodeURIComponent(sid)}`)
    const lanOpenRes = await runHttp({
      url: relativePath,
      headers: { host: '192.168.1.10:3880' },
    })
    expect(lanOpenRes.status).toBe(403)
  })

  it('routes loopback handoff directly to an attached Desktop renderer with ACK + focus, and respects mode=web', async () => {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    const fakeCtx = {
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
      get: () => undefined,
      llm: { listProviders: () => [], listModels: async () => [] },
      agents: { get: () => undefined },
      sessions: { list: () => [] },
    } as unknown as Context

    const manager = new LarkBridgeManager(
      fakeCtx,
      {
        dataDir: dir,
        publicBaseUrl: '',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 50,
        autoInstallCliAndSkill: false,
      },
      store,
    )

    const authenticatedUrl = vi.fn(
      (baseUrl: string) => `${baseUrl.replace(/\/+$/, '')}/?token=desktop-launch-token`,
    )
    const connection: ConnectionAdmitter = {
      admit: () => ({ rejection: 401 }),
      authenticatedUrl,
    }
    manager.bindLiveWebOrigin('http://127.0.0.1:52561', connection)

    const rpcFetch = createLarkConnectionRpcHandler(fakeCtx, manager)
    const callRpc = async (method: string, path: string, body?: unknown) => {
      const res = await rpcFetch(
        new Request(`http://dsh.internal${LARK_BRIDGE_RPC_PATH}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            type: 'client-request',
            rpcId: `rpc-${Math.random().toString(36).slice(2)}`,
            method: LARK_BRIDGE_RPC_ENDPOINT,
            payload: { method, path, ...(body !== undefined ? { body } : {}) },
          }),
        }),
      )
      return (await res.json()) as { result: { ok: boolean; value?: Record<string, unknown> } }
    }

    const sid = 'session-desktop-direct-1'
    const handoffUrl = new URL(manager.sessionWebUrl(sid))
    const relPath = `${handoffUrl.pathname}${handoffUrl.search}`
    const focusApp = vi.fn()

    const invokeOpen = (url: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = Readable.from([]) as unknown as IncomingMessage
        req.method = 'GET'
        req.url = url
        req.headers = { host: '127.0.0.1:52561' }
        ;(req as unknown as { socket?: { remoteAddress?: string } }).socket = {
          remoteAddress: '127.0.0.1',
        }
        let status = 200
        let body = ''
        const res = {
          writeHead(code: number) {
            status = code
            return res
          },
          end(chunk?: string | Buffer) {
            if (chunk) body += chunk.toString()
            resolve({ status, body })
          },
        } as unknown as ServerResponse
        Promise.resolve(
          handleLoopbackSessionOpen(req, res, {
            liveOrigin: manager.getLiveWebOrigin(),
            connection,
            handoff: manager.sessionHandoff,
            focusApp,
          }),
        ).catch(reject)
      })

    // 1. Desktop renderer attaches long-poll waiter over Connection RPC
    const waitPromise = callRpc('GET', '/desktop/open-wait?timeoutMs=5000')
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(manager.sessionHandoff.hasActiveDesktopClient).toBe(true)

    // 2. Browser clicks Feishu link -> Host wakes Desktop waiter -> Desktop ACKs -> Host focuses app
    const openPromise = invokeOpen(relPath)
    const waitResult = await waitPromise
    expect(waitResult.result.ok).toBe(true)
    const command = waitResult.result.value?.command as { requestId: string; sessionId: string } | null
    expect(command?.sessionId).toBe(sid)

    const ackResult = await callRpc('POST', '/desktop/open-ack', {
      requestId: command!.requestId,
      opened: true,
    })
    expect(ackResult.result.ok).toBe(true)
    expect(ackResult.result.value?.matched).toBe(true)

    const openRes = await openPromise
    expect(openRes.status).toBe(200)
    expect(openRes.body).toContain('已在 DeepSeek Harness 桌面端打开会话')
    expect(openRes.body).toContain('href="dsh://open"')
    expect(openRes.body).toContain('mode=web')
    expect(focusApp).toHaveBeenCalledTimes(1)
    expect(authenticatedUrl).not.toHaveBeenCalled()

    // 3. Explicit `?mode=web` bypasses Desktop and falls back directly to authenticated Web bounce
    const webRes = await invokeOpen(`${relPath}&mode=web`)
    expect(webRes.status).toBe(200)
    expect(webRes.body).toContain(
      `window.location.replace("/?token=desktop-launch-token#session=${encodeURIComponent(sid)}")`,
    )
    expect(authenticatedUrl).toHaveBeenCalledTimes(1)

    await manager.stop()
  })

  it('syncs SKILL.md and references/admin-cli.md to canonical agents dir and non-symlink extra skill roots, and packs skills/workmate/ in root package.json', () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
    const rootPkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
      files?: string[]
    }
    expect(
      rootPkg.files?.some(
        (entry) => entry === 'skills/workmate/' || entry === 'skills/workmate/references/',
      ),
    ).toBe(true)

    const skillLines = readFileSync(join(repoRoot, 'skills/workmate/SKILL.md'), 'utf8').split(/\r?\n/)
    expect(skillLines.length).toBeLessThanOrEqual(200)
    expect(skillLines.join('\n')).toContain('references/admin-cli.md')
    expect(existsSync(join(repoRoot, 'skills/workmate/references/admin-cli.md'))).toBe(true)

    const fakeHome = makeTempDir()
    const dataDir = join(fakeHome, '.workmate', 'workmate')
    const endpointFile = join(dataDir, 'cli-endpoint.json')
    const agentsHome = join(fakeHome, '.agents')
    const extraSymlinkRoot = join(fakeHome, '.claude', 'skills')
    const extraRealDirRoot = join(fakeHome, '.custom-agent', 'skills')
    // Pre-create a real directory at extraRealDirRoot/workmate so syncExtraSkillRoot uses atomic copy path
    mkdirSync(join(extraRealDirRoot, 'workmate'), { recursive: true })

    installLocalCliAndSkill(dataDir, endpointFile, {
      homeDir: fakeHome,
      agentsHome,
      syncGlobalPaths: true,
      extraSkillDirs: [extraSymlinkRoot, extraRealDirRoot],
      baseDir: join(repoRoot, 'packages/workbench/src'),
    })

    const canonicalSkill = join(agentsHome, 'skills', 'workmate', 'SKILL.md')
    const canonicalAdminRef = join(agentsHome, 'skills', 'workmate', 'references', 'admin-cli.md')
    expect(existsSync(canonicalSkill)).toBe(true)
    expect(existsSync(canonicalAdminRef)).toBe(true)
    expect(readFileSync(canonicalAdminRef, 'utf8')).toContain('workmate bot list')

    // Symlinked extra skill root shares the directory automatically
    expect(existsSync(join(extraSymlinkRoot, 'workmate', 'references', 'admin-cli.md'))).toBe(true)

    // Non-symlink real directory extra skill root receives both SKILL.md and references/admin-cli.md
    const copiedSkill = join(extraRealDirRoot, 'workmate', 'SKILL.md')
    const copiedAdminRef = join(extraRealDirRoot, 'workmate', 'references', 'admin-cli.md')
    expect(existsSync(copiedSkill)).toBe(true)
    expect(existsSync(copiedAdminRef)).toBe(true)
    expect(readFileSync(copiedAdminRef, 'utf8')).toBe(readFileSync(canonicalAdminRef, 'utf8'))
  })
})
