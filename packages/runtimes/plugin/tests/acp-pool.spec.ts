import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { InboxState, ModelSelectionProjectionState } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import {
  AcpAuthError,
  StdioProcessExitError,
  type AcpCatalogSnapshot,
  type AcpPromptBlock,
  type AcpRuntimeOptions,
  type AcpSessionHandle,
  type AcpStartOptions,
  type AcpTurnHandlers,
  type AcpTurnResult,
} from '@workmate/runtime-acp'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@deepseek-ai/dsh-session')>()
  return {
    ...actual,
    appendPluginRecord: (session: Session, type: string, data: unknown) =>
      (
        session as unknown as {
          append: (t: string, d: unknown, opts?: { ignorable?: boolean }) => unknown
        }
      ).append(type, data, { ignorable: true }),
  }
})

import { ExternalAgent } from '../src/external-agent.js'
import {
  resetGlobalRuntimeHandoffForTest,
  stashAcpPoolForHotReload,
} from '../src/runtime-handoff.js'
import {
  ACP_POOL_PROTOCOL_VERSION,
  AcpRuntimePool,
  DEFAULT_SOFT_BORROW_MAX_WINDOW_MS,
  buildAgyIsolatedAppDataDirName,
  detectAcpExecutorError,
  hasAgyDataDirFlag,
  migrateLegacyAgySession,
  syncAgyBaseSettings,
  syncAgyOAuthToken,
  type AcpPoolClientLike,
} from '../src/runtime/acp-pool.js'
import { createAcpRuntime, executeAcpHandleTurn } from '../src/runtime/acp-runtime.js'
import { buildRuntimeEnv, resolveRuntimeSpecs } from '../src/runtime/config.js'
import { createExternalRuntimeRegistry } from '../src/runtime/registry.js'
import type { ExternalRuntimeProfile } from '../src/types.js'
import { licenseBanner } from './fixtures/acp-license.js'

const tempDirs: string[] = []
afterEach(() => {
  vi.useRealTimers()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

class FakePoolClient implements AcpPoolClientLike {
  isConnected = true
  closed = false
  cachedCatalog: AcpCatalogSnapshot | undefined
  readonly openedSessions: Array<{ sessionId: string; options: AcpStartOptions }> = []
  readonly closedSessions: string[] = []
  private readonly openSet = new Set<string>()
  private seq = 0
  private readonly turnImpl: (
    sessionId: string,
    prompt: readonly AcpPromptBlock[],
    handlers?: AcpTurnHandlers,
  ) => Promise<AcpTurnResult>

  constructor(
    readonly options: AcpRuntimeOptions,
    turnImpl?: (
      sessionId: string,
      prompt: readonly AcpPromptBlock[],
      handlers?: AcpTurnHandlers,
    ) => Promise<AcpTurnResult>,
  ) {
    this.cachedCatalog = {
      models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
      modes: [],
      currentModelId: 'gemini-4-neon',
    }
    this.turnImpl =
      turnImpl ??
      (async (_sid, _prompt, handlers) => {
        handlers?.onEvent?.({ type: 'text-delta', text: 'ok' })
        return { text: 'ok', stopReason: 'end_turn' }
      })
  }

  get activeSessionCount(): number {
    return this.openSet.size
  }

  get inFlightTurnCount(): number {
    return 0
  }

  async openSession(startOptions: AcpStartOptions = {}): Promise<AcpSessionHandle> {
    const sid = startOptions.sessionId ?? `ext_sess_${++this.seq}`
    this.openSet.add(sid)
    this.openedSessions.push({ sessionId: sid, options: startOptions })
    const self = this
    return {
      sessionId: sid,
      get isOpen(): boolean {
        return self.isConnected && self.openSet.has(sid)
      },
      get catalog(): AcpCatalogSnapshot | undefined {
        return self.cachedCatalog
      },
      steeringMode: 'none',
      async setTitle() {},
      async steerTurn() { return { status: 'unsupported' } },
      async setModel() {},
      async setThoughtLevel() {},
      async setMode() {},
      runTurn: (prompt, handlers) => this.turnImpl(sid, prompt, handlers),
      async close() {
        if (self.openSet.delete(sid)) {
          self.closedSessions.push(sid)
        }
      },
    }
  }

  async close(): Promise<void> {
    this.closed = true
    this.isConnected = false
    this.openSet.clear()
  }
}

function createMemorySession(id: string, agentPreset: string) {
  const events: SessionEvent[] = []
  let seq = 0
  const modelState: {
    lastUsed: ModelSelectionProjectionState['lastUsed']
    pending: ModelSelectionProjectionState['pending']
  } = { lastUsed: null, pending: null }
  const inboxState: { 'next-turn': unknown[]; 'next-step': unknown[] } = {
    'next-turn': [],
    'next-step': [],
  }

  const fold = (ev: { type?: string; data?: Record<string, unknown> }) => {
    if (ev.type === 'agent/inbox/spliced' && ev.data) {
      const target = ev.data.target as 'next-turn' | 'next-step'
      const start = Number(ev.data.start ?? 0)
      const removedCount = Number(ev.data.removedCount ?? 0)
      const inserted = Array.isArray(ev.data.inserted) ? ev.data.inserted : []
      inboxState[target].splice(start, removedCount, ...inserted)
    }
  }

  const session = {
    id: brandString<SessionId>(id),
    header: { cwd: '/tmp', agentPreset },
    append(type: string, data: unknown, opts?: { ignorable?: boolean }) {
      const ev = {
        type,
        seq: seq++,
        time: Date.now(),
        data,
        ...(opts?.ignorable ? { ignorable: true } : {}),
      } as unknown as SessionEvent
      events.push(ev)
      fold(ev as unknown as { type?: string; data?: Record<string, unknown> })
      return ev
    },
    snapshotEvents() {
      return [...events]
    },
  } as unknown as Session

  return {
    session,
    events,
    projections: {
      modelSelection: () => ({ lastUsed: modelState.lastUsed, pending: modelState.pending }),
      inbox: () => ({
        'next-turn': [...inboxState['next-turn']],
        'next-step': [...inboxState['next-step']],
      }) as unknown as InboxState,
    },
  }
}

describe('agy isolation helpers & executor error detection', () => {
  it('detects explicit app-data-dir / gemini-dir flags and generates distinct relative names per scope and profile', () => {
    expect(hasAgyDataDirFlag(['acp', '--stdio'])).toBe(false)
    expect(hasAgyDataDirFlag(['acp', '--app-data-dir', 'custom'])).toBe(true)
    expect(hasAgyDataDirFlag(['acp', '--app_data_dir=custom'])).toBe(true)
    expect(hasAgyDataDirFlag(['acp', '--gemini-dir', '/opt/gemini'])).toBe(true)

    const prodDefault = buildAgyIsolatedAppDataDirName('/tmp/dsh-prod/external-agents')
    const prodProxy = buildAgyIsolatedAppDataDirName('/tmp/dsh-prod/external-agents', 'demo-proxy')
    const e2eDefault = buildAgyIsolatedAppDataDirName('/tmp/dsh-e2e/external-agents')
    const coldProbe = buildAgyIsolatedAppDataDirName('/tmp/dsh-prod/external-agents', 'demo-proxy', 'ab12cd34')

    expect(prodDefault).toMatch(/^dsh-agy-[0-9a-f]{8}-default$/)
    expect(prodProxy).toMatch(/^dsh-agy-[0-9a-f]{8}-demo-proxy$/)
    expect(e2eDefault).toMatch(/^dsh-agy-[0-9a-f]{8}-default$/)
    expect(coldProbe).toMatch(/^dsh-agy-probe-[0-9a-f]{8}-demo-proxy-ab12cd34$/)
    expect(new Set([prodDefault, prodProxy, e2eDefault, coldProbe]).size).toBe(4)
  })

  it('mirrors host antigravity-cli settings.json into isolated appDataDir without mutating host', () => {
    const fakeGemini = makeTempDir('fake-gemini-')
    const hostDir = join(fakeGemini, 'antigravity-cli')
    mkdirSync(hostDir, { recursive: true })
    const content = JSON.stringify({ allowNonWorkspaceAccess: true, toolPermission: 'always-proceed' })
    writeFileSync(join(hostDir, 'settings.json'), content)

    syncAgyBaseSettings(fakeGemini, 'dsh-agy-12345678-default')
    const targetPath = join(fakeGemini, 'dsh-agy-12345678-default', 'settings.json')
    expect(existsSync(targetPath)).toBe(true)
    expect(readFileSync(targetPath, 'utf8')).toBe(content)
    expect(readFileSync(join(hostDir, 'settings.json'), 'utf8')).toBe(content)
  })

  it('syncs host antigravity-oauth-token atomically with 0600 mode without clobbering newer isolated refreshes', () => {
    const fakeGemini = makeTempDir('fake-gemini-oauth-')
    const hostDir = join(fakeGemini, 'antigravity-cli')
    const targetName = 'dsh-agy-12345678-default'
    const hostTokenPath = join(hostDir, 'antigravity-oauth-token')
    const targetTokenPath = join(fakeGemini, targetName, 'antigravity-oauth-token')

    // No host token -> no-op
    expect(syncAgyOAuthToken(fakeGemini, targetName)).toBe(false)
    expect(existsSync(targetTokenPath)).toBe(false)

    // Initial copy from host
    mkdirSync(hostDir, { recursive: true })
    const hostTokenV1 = JSON.stringify({ fixture: 'host-v1' })
    writeFileSync(hostTokenPath, hostTokenV1, { mode: 0o600 })
    const t1 = new Date('2026-01-01T10:00:00Z')
    utimesSync(hostTokenPath, t1, t1)

    expect(syncAgyOAuthToken(fakeGemini, targetName)).toBe(true)
    expect(readFileSync(targetTokenPath, 'utf8')).toBe(hostTokenV1)
    expect(statSync(targetTokenPath).mode & 0o777).toBe(0o600)

    // Identical content -> idempotent no-op
    expect(syncAgyOAuthToken(fakeGemini, targetName)).toBe(false)

    // Newer isolated token (refreshed by pool itself) must NOT be clobbered by older host token
    const isolatedTokenV2 = JSON.stringify({ fixture: 'isolated-v2' })
    writeFileSync(targetTokenPath, isolatedTokenV2, { mode: 0o600 })
    const t2 = new Date('2026-01-01T11:00:00Z')
    utimesSync(targetTokenPath, t2, t2)
    expect(syncAgyOAuthToken(fakeGemini, targetName)).toBe(false)
    expect(readFileSync(targetTokenPath, 'utf8')).toBe(isolatedTokenV2)

    // Newer host token (user re-authenticated in CLI) replaces older isolated token
    const hostTokenV3 = JSON.stringify({ fixture: 'host-v3' })
    writeFileSync(hostTokenPath, hostTokenV3, { mode: 0o600 })
    const t3 = new Date('2026-01-01T12:00:00Z')
    utimesSync(hostTokenPath, t3, t3)
    expect(syncAgyOAuthToken(fakeGemini, targetName)).toBe(true)
    expect(readFileSync(targetTokenPath, 'utf8')).toBe(hostTokenV3)

    // Empty/corrupt isolated token is always repaired from host even if target mtime is newer
    writeFileSync(targetTokenPath, '', { mode: 0o600 })
    const t4 = new Date('2026-01-01T13:00:00Z')
    utimesSync(targetTokenPath, t4, t4)
    expect(syncAgyOAuthToken(fakeGemini, targetName)).toBe(true)
    expect(readFileSync(targetTokenPath, 'utf8')).toBe(hostTokenV3)

    // Guard against syncing onto host dir itself
    expect(syncAgyOAuthToken(fakeGemini, 'antigravity-cli')).toBe(false)
  })

  it('migrates legacy agy session artifacts on demand, preserves host originals, skips WAL-locked DBs, and rejects unsafe IDs', () => {
    const fakeGemini = makeTempDir('fake-gemini-migrate-')
    const legacyDir = join(fakeGemini, 'antigravity-cli')
    const targetName = 'dsh-agy-12345678-default'
    const targetDir = join(fakeGemini, targetName)
    const sid = '11111111-2222-3333-4444-555555555555'

    mkdirSync(join(legacyDir, 'conversations'), { recursive: true })
    mkdirSync(join(legacyDir, 'annotations'), { recursive: true })
    mkdirSync(join(legacyDir, 'brain', sid, 'scratch'), { recursive: true })
    writeFileSync(join(legacyDir, 'conversations', `${sid}.db`), 'legacy-sqlite-bytes')
    writeFileSync(join(legacyDir, 'annotations', `${sid}.pbtxt`), 'title: "Demo"')
    writeFileSync(join(legacyDir, 'brain', sid, 'scratch', 'note.txt'), 'kept')

    const logs: string[] = []
    expect(migrateLegacyAgySession(fakeGemini, targetName, sid, (m) => logs.push(m))).toBe(true)
    expect(readFileSync(join(targetDir, 'conversations', `${sid}.db`), 'utf8')).toBe('legacy-sqlite-bytes')
    expect(readFileSync(join(targetDir, 'annotations', `${sid}.pbtxt`), 'utf8')).toBe('title: "Demo"')
    expect(readFileSync(join(targetDir, 'brain', sid, 'scratch', 'note.txt'), 'utf8')).toBe('kept')
    expect(readFileSync(join(legacyDir, 'conversations', `${sid}.db`), 'utf8')).toBe('legacy-sqlite-bytes')
    expect(logs.some((m) => m.includes('migrated legacy session'))).toBe(true)

    // Idempotent: never overwrites existing session DB in target isolated directory
    writeFileSync(join(targetDir, 'conversations', `${sid}.db`), 'newer-pool-bytes')
    expect(migrateLegacyAgySession(fakeGemini, targetName, sid)).toBe(false)
    expect(readFileSync(join(targetDir, 'conversations', `${sid}.db`), 'utf8')).toBe('newer-pool-bytes')

    // Skips migration when legacy DB has active WAL/SHM files
    const walSid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    writeFileSync(join(legacyDir, 'conversations', `${walSid}.db`), 'wal-db')
    writeFileSync(join(legacyDir, 'conversations', `${walSid}.db-wal`), 'pending-frames')
    const walLogs: string[] = []
    expect(migrateLegacyAgySession(fakeGemini, targetName, walSid, (m) => walLogs.push(m))).toBe(false)
    expect(existsSync(join(targetDir, 'conversations', `${walSid}.db`))).toBe(false)
    expect(walLogs.some((m) => m.includes('active WAL/SHM'))).toBe(true)

    // Rejects unsafe / traversal IDs
    expect(migrateLegacyAgySession(fakeGemini, targetName, '../escape')).toBe(false)
    expect(migrateLegacyAgySession(fakeGemini, targetName, 'foo/bar')).toBe(false)
    expect(migrateLegacyAgySession(fakeGemini, targetName, 'a..b')).toBe(false)
  })

  it('detects standalone agy executor error banners without false-positiving on multi-line explanations', () => {
    expect(
      detectAcpExecutorError(
        '\n⚠ agent executor error: expected pending tool step at index 79, got status CORTEX_STEP_STATUS_CANCELED\n',
      ),
    ).toBe('agent executor error: expected pending tool step at index 79, got status CORTEX_STEP_STATUS_CANCELED')

    expect(
      detectAcpExecutorError(
        '⚠ agent executor error: expected pending tool step at index 79\n\n原因分析：这是跨进程共享目录导致的踩踏。',
      ),
    ).toBeUndefined()
    expect(detectAcpExecutorError('一切正常，没有报错。')).toBeUndefined()
  })
})

describe('ACP license refusal at the turn boundary', () => {
  it('recognizes only the complete standalone warning', () => {
    const message = detectAcpExecutorError(`\n${licenseBanner}\r\n`)
    expect(message).toContain('valid license')
    expect(message).not.toContain('(#1234)')
    expect(detectAcpExecutorError(licenseBanner.replace('#1234', '#9876'))).toBe(message)
    for (const reply of [
      `> ${licenseBanner}`,
      '```text\n' + licenseBanner + '\n```',
      `说明：${licenseBanner}`,
      `${licenseBanner}\n这是上游错误的示例。`,
      `${licenseBanner} — example`,
      licenseBanner.replace(' (#1234)', ''),
      licenseBanner.replace('#1234', '#123'),
      licenseBanner.replace('#1234', '#12345'),
      licenseBanner.replace('#1234', '#123X'),
      licenseBanner.slice(2),
      '⚠ You do not have a valid license of this product.',
      '⚠ license error: see the manual',
    ]) {
      expect(detectAcpExecutorError(reply)).toBeUndefined()
    }
  })

  function execute(runTurn: AcpSessionHandle['runTurn'], signal: AbortSignal) {
    return executeAcpHandleTurn(
      new Context(),
      {} as ExternalAgent,
      { setModel: vi.fn(), setThoughtLevel: vi.fn(), runTurn },
      { messages: [], model: 'demo', modelChangedSinceStart: false },
      () => {},
      signal,
    )
  }

  it('preserves the upstream exception even after receiving a license banner', async () => {
    const failure = new Error('structured RPC failure')
    const turn = execute(async (_prompt, handlers) => {
      handlers?.onEvent?.({ type: 'text-delta', text: licenseBanner })
      throw failure
    }, new AbortController().signal)
    await expect(turn).rejects.toBe(failure)
  })

  it.each([
    ['end_turn', false, 'failed'],
    ['cancelled', false, 'interrupted'],
    ['end_turn', true, 'interrupted'],
  ] as const)('handles split text with stop=%s and aborted=%s', async (stopReason, abort, status) => {
    const controller = new AbortController()
    const usage = { inputTokens: 2, outputTokens: 1 }
    const result = await execute(async (_prompt, handlers) => {
      const emit = handlers?.onEvent
      emit?.({ type: 'text-delta', text: 'Checking…' })
      emit?.({ type: 'tool-start', name: 'check', callId: 'c1', arguments: '{}' })
      emit?.({ type: 'tool-complete', name: 'check', callId: 'c1', output: 'ok', isError: false })
      emit?.({ type: 'text-delta', text: licenseBanner.slice(0, 12) })
      emit?.({ type: 'text-delta', text: licenseBanner.slice(12) })
      if (abort) controller.abort()
      return { text: 'Checking…' + licenseBanner, stopReason, usage }
    }, controller.signal)
    expect(result).toEqual({
      status,
      usage,
      ...(status === 'failed' ? { errorMessage: expect.stringContaining('valid license') } : {}),
    })
  })
})

describe('AcpRuntimePool isolation, multiplexing, probe reuse, and lifecycle', () => {
  it('multiplexes same-profile sessions on one client with isolated --app-data-dir and separates profiles', async () => {
    const fakeHome = makeTempDir('agy-pool-home-')
    const fakeProxySettings = join(fakeHome, 'proxy-settings.json')
    writeFileSync(fakeProxySettings, JSON.stringify({ modelProvider: 'gemini', model: 'Gemini 4 Carbon (Medium)' }))

    const agySpec = resolveRuntimeSpecs([{ id: 'agy', env: { HOME: fakeHome } }]).find((s) => s.id === 'agy')!
    const createdClients: FakePoolClient[] = []
    const pool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-prod/external-agents',
      idleEvictMs: 1_000,
      clientFactory: (opts) => {
        const c = new FakePoolClient(opts)
        createdClients.push(c)
        return c
      },
    })

    // Two concurrent sessions on default agy share ONE pooled client
    const s1 = await pool.openSession(undefined, { cwd: '/workspace/a' })
    const s2 = await pool.openSession(undefined, { cwd: '/workspace/b' })
    expect(createdClients).toHaveLength(1)
    expect(createdClients[0]!.options.args).toContain('--app-data-dir')
    const defaultDirArg = createdClients[0]!.options.args.at(-1)!
    expect(defaultDirArg).toMatch(/^dsh-agy-[0-9a-f]{8}-default$/)
    expect(createdClients[0]!.options.env?.DSH_IN_AGENT_SESSION).toBe('1')
    expect(createdClients[0]!.options.env?.DSH_SESSION_ID).toBeUndefined()

    // Separate profile gets a separate pooled client & separate --app-data-dir
    const proxyProfile: ExternalRuntimeProfile = {
      id: 'local-proxy',
      runtimeId: 'agy',
      name: 'Local Proxy',
      source: 'user',
      configFile: fakeProxySettings,
      env: { HOME: fakeHome, GOOGLE_GEMINI_BASE_URL: 'http://127.0.0.1:8787', GEMINI_API_KEY: 'test-key' },
      authMethodId: 'gemini-api-key',
    }
    const s3 = await pool.openSession(proxyProfile, { cwd: '/workspace/c' })
    expect(createdClients).toHaveLength(2)
    const proxyDirArg = createdClients[1]!.options.args.at(-1)!
    expect(proxyDirArg).toMatch(/^dsh-agy-[0-9a-f]{8}-local-proxy$/)
    expect(proxyDirArg).not.toBe(defaultDirArg)

    // Releasing s1 must NOT close the shared process while s2 is still active
    await s1.release()
    expect(createdClients[0]!.closed).toBe(false)
    expect(createdClients[0]!.activeSessionCount).toBe(1)

    await s2.release()
    await s3.release()
    await pool.disposeAll()
    expect(createdClients[0]!.closed).toBe(true)
    expect(createdClients[1]!.closed).toBe(true)
  })

  it('migrates legacy agy session into isolated pool dir right before resuming on a live pooled client', async () => {
    const fakeHome = makeTempDir('agy-live-migrate-home-')
    const legacySid = '12345678-1234-4234-8234-1234567890ab'
    const legacyDir = join(fakeHome, '.gemini', 'antigravity-cli')
    mkdirSync(join(legacyDir, 'conversations'), { recursive: true })
    writeFileSync(join(legacyDir, 'conversations', `${legacySid}.db`), 'legacy-conversation-data')

    const agySpec = resolveRuntimeSpecs([{ id: 'agy', env: { HOME: fakeHome } }]).find((s) => s.id === 'agy')!
    let dbPresentAtOpenTime = false
    const pool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-live-migrate/external-agents',
      clientFactory: (opts) => {
        const dirName = opts.args[opts.args.indexOf('--app-data-dir') + 1]!
        const base = new FakePoolClient(opts)
        const origOpen = base.openSession.bind(base)
        base.openSession = async (startOpts = {}) => {
          if (startOpts.sessionId === legacySid) {
            dbPresentAtOpenTime = existsSync(join(fakeHome, '.gemini', dirName, 'conversations', `${legacySid}.db`))
          }
          return await origOpen(startOpts)
        }
        return base
      },
    })

    // First start an unrelated new session so the pool process is already running
    const fresh = await pool.openSession(undefined, { cwd: '/workspace/a' })
    // Now resume a legacy session on the same running pool client
    const resumed = await pool.openSession(undefined, { cwd: '/workspace/a', sessionId: legacySid })
    expect(dbPresentAtOpenTime).toBe(true)
    expect(resumed.handle.sessionId).toBe(legacySid)

    await fresh.release()
    await resumed.release()
    await pool.disposeAll()
  })

  it('reuses live pool catalog for probeCatalog and isolates + cleans up cold probes', async () => {
    const fakeHome = makeTempDir('agy-probe-home-')
    const agySpec = resolveRuntimeSpecs([{ id: 'agy', env: { HOME: fakeHome } }]).find((s) => s.id === 'agy')!
    const coldProbeCalls: AcpRuntimeOptions[] = []
    let probeDirObserved = ''

    const pool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-e2e/external-agents',
      clientFactory: (opts) => new FakePoolClient(opts),
      probeCatalogFn: async (opts) => {
        coldProbeCalls.push(opts)
        const dirName = opts.args[opts.args.indexOf('--app-data-dir') + 1]!
        probeDirObserved = join(fakeHome, '.gemini', dirName)
        mkdirSync(probeDirObserved, { recursive: true })
        writeFileSync(join(probeDirObserved, 'marker'), '1')
        return { models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }], modes: [] }
      },
    })

    // Cold probe uses ephemeral --app-data-dir and cleans it up in finally
    const coldSnap = await pool.probeCatalog()
    expect(coldSnap.models).toHaveLength(1)
    expect(coldProbeCalls).toHaveLength(1)
    expect(coldProbeCalls[0]!.args.at(-1)).toMatch(/^dsh-agy-probe-[0-9a-f]{8}-default-/)
    expect(existsSync(probeDirObserved)).toBe(false)

    // Once pool is alive, probeCatalog reuses cachedCatalog without spawning a second process
    const s = await pool.openSession(undefined, { cwd: '/workspace/a' })
    const warmSnap = await pool.probeCatalog()
    expect(warmSnap.models).toHaveLength(1)
    expect(coldProbeCalls).toHaveLength(1)

    await s.release()
    await pool.disposeAll()
  })

  it.each([
    {
      name: 'executor error',
      banner: '⚠ agent executor error: expected pending tool step at index 79, got status CORTEX_STEP_STATUS_CANCELED',
      reason: 'CORTEX_STEP_STATUS_CANCELED',
    },
    { name: 'license refusal', banner: licenseBanner, reason: 'valid license' },
  ])('fails once for a standalone $name and completes a subsequent explanation', async ({ banner, reason }) => {
    const fakeHome = makeTempDir('agy-err-home-')
    const agySpec = resolveRuntimeSpecs([{ id: 'agy', env: { HOME: fakeHome } }]).find((s) => s.id === 'agy')!
    const createdClients: FakePoolClient[] = []

    let returnErrorBanner = true
    const pool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-err/external-agents',
      idleEvictMs: 50,
      clientFactory: (opts) => {
        const c = new FakePoolClient(opts, async (_sid, _prompt, handlers) => {
          const text = returnErrorBanner ? `\n${banner}\n` : `${banner}\n\n这是错误说明。`
          handlers?.onEvent?.({ type: 'text-delta', text: text.slice(0, 12) })
          handlers?.onEvent?.({ type: 'text-delta', text: text.slice(12) })
          return { text, stopReason: 'end_turn' }
        })
        createdClients.push(c)
        return c
      },
    })

    const runtime = createAcpRuntime(agySpec, { pool })
    const registry = createExternalRuntimeRegistry([])
    const mem = createMemorySession('session-err-banner-1', 'agy')
    const agent = new ExternalAgent({
      rootCtx: new Context(),
      id: mem.session.id,
      runtime,
      idleEvictMs: 0,
      options: { provider: 'agy-cli', model: 'gemini-4-neon' },
      session: mem.session,
      projections: mem.projections,
      lastTurn: 0,
      onExternalBinding: (extId, sid) => registry.registerExternalSession(extId, sid),
    })

    agent.followup(createUserMessage({
      source: { kind: 'user' }, content: [{ type: 'text', text: 'trigger error banner' }],
    }))
    await agent.whenIdle()

    // ExternalId -> DSH sessionId mapping is registered for pooled CLI lookups
    expect(registry.resolveSessionIdByExternalId('ext_sess_1')).toBe('session-err-banner-1')

    const turnEnds = mem.events.filter((e) => e.type === 'turn/end') as Array<{
      data: { reason: { kind: string; error?: { message: string } } }
    }>
    expect(turnEnds).toHaveLength(1)
    expect(turnEnds[0]!.data.reason.kind).toBe('error')
    expect(turnEnds[0]!.data.reason.error?.message).toContain(reason)
    // Failed turn closes its session handle, NOT the shared pool client immediately
    expect(createdClients[0]!.closedSessions).toContain('ext_sess_1')

    // Multi-line normal reply mentioning the error text must still succeed cleanly
    returnErrorBanner = false
    agent.followup(createUserMessage({
      source: { kind: 'user' }, content: [{ type: 'text', text: 'explain error' }],
    }))
    await agent.whenIdle()
    const turnEnds2 = mem.events.filter((e) => e.type === 'turn/end') as Array<{
      data: { reason: { kind: string } }
    }>
    expect(turnEnds2).toHaveLength(2)
    expect(turnEnds2[1]!.data.reason.kind).toBe('completed')

    await agent.disposeExternal()
    await pool.disposeAll()
  })

  it('evicts idle pool process after idleEvictMs and retires/respawns on invalidateProfile', async () => {
    vi.useFakeTimers()
    const fakeHome = makeTempDir('agy-idle-home-')
    const agySpec = resolveRuntimeSpecs([{ id: 'agy', env: { HOME: fakeHome } }]).find((s) => s.id === 'agy')!
    const createdClients: FakePoolClient[] = []
    const pool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-idle/external-agents',
      idleEvictMs: 200,
      clientFactory: (opts) => {
        const c = new FakePoolClient(opts)
        createdClients.push(c)
        return c
      },
    })

    const s1 = await pool.openSession(undefined, { cwd: '/workspace/a' })
    await s1.release()
    expect(createdClients[0]!.closed).toBe(false)

    await vi.advanceTimersByTimeAsync(210)
    expect(createdClients[0]!.closed).toBe(true)

    const s2 = await pool.openSession(undefined, { cwd: '/workspace/a' })
    expect(createdClients).toHaveLength(2)
    await pool.invalidateProfile(undefined)
    // Still active until released
    expect(createdClients[1]!.closed).toBe(false)
    await s2.release()
    expect(createdClients[1]!.closed).toBe(true)

    const s3 = await pool.openSession(undefined, { cwd: '/workspace/a' })
    expect(createdClients).toHaveLength(3)
    await s3.release()
    await pool.disposeAll()
  })

  it('strips inherited host session identity env vars in buildRuntimeEnv while allowing explicit extraEnv', () => {
    const prevDshSid = process.env.DSH_SESSION_ID
    const prevInAgent = process.env.DSH_IN_AGENT_SESSION
    const prevAgyConv = process.env.ANTIGRAVITY_CONVERSATION_ID
    const prevAgyTraj = process.env.ANTIGRAVITY_TRAJECTORY_ID
    process.env.DSH_SESSION_ID = 'session-ambient-host'
    process.env.DSH_IN_AGENT_SESSION = '1'
    process.env.ANTIGRAVITY_CONVERSATION_ID = 'ext-ambient-conv'
    process.env.ANTIGRAVITY_TRAJECTORY_ID = 'traj-ambient-1'
    try {
      const codexSpec = resolveRuntimeSpecs([]).find((s) => s.id === 'codex')!
      const cleanProbeEnv = buildRuntimeEnv(codexSpec)
      expect(cleanProbeEnv.DSH_SESSION_ID).toBeUndefined()
      expect(cleanProbeEnv.DSH_IN_AGENT_SESSION).toBeUndefined()
      expect(cleanProbeEnv.ANTIGRAVITY_CONVERSATION_ID).toBeUndefined()
      expect(cleanProbeEnv.ANTIGRAVITY_TRAJECTORY_ID).toBeUndefined()

      const boundSessionEnv = buildRuntimeEnv(codexSpec, { DSH_SESSION_ID: 'session-child-1' })
      expect(boundSessionEnv.DSH_SESSION_ID).toBe('session-child-1')
      expect(boundSessionEnv.ANTIGRAVITY_CONVERSATION_ID).toBeUndefined()
    } finally {
      if (prevDshSid === undefined) delete process.env.DSH_SESSION_ID
      else process.env.DSH_SESSION_ID = prevDshSid
      if (prevInAgent === undefined) delete process.env.DSH_IN_AGENT_SESSION
      else process.env.DSH_IN_AGENT_SESSION = prevInAgent
      if (prevAgyConv === undefined) delete process.env.ANTIGRAVITY_CONVERSATION_ID
      else process.env.ANTIGRAVITY_CONVERSATION_ID = prevAgyConv
      if (prevAgyTraj === undefined) delete process.env.ANTIGRAVITY_TRAJECTORY_ID
      else process.env.ANTIGRAVITY_TRAJECTORY_ID = prevAgyTraj
    }
  })

  it('waits for retired pooled client to drain active sessions instead of killing in-flight turns', async () => {
    const fakeHome = makeTempDir('agy-retire-drain-home-')
    const agySpec = resolveRuntimeSpecs([{ id: 'agy', env: { HOME: fakeHome } }]).find((s) => s.id === 'agy')!
    const createdClients: FakePoolClient[] = []
    const pool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-retire-drain/external-agents',
      idleEvictMs: 0,
      clientFactory: (opts) => {
        const c = new FakePoolClient(opts)
        createdClients.push(c)
        return c
      },
    })

    const s1 = await pool.openSession(undefined, { cwd: '/workspace/a' })
    expect(createdClients).toHaveLength(1)

    await pool.invalidateProfile(undefined)
    expect(createdClients[0]!.closed).toBe(false)

    // A concurrent openSession must NOT forcibly close the active retired client
    let s2Resolved = false
    const s2Promise = pool.openSession(undefined, { cwd: '/workspace/b' }).then((res) => {
      s2Resolved = true
      return res
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(createdClients[0]!.closed).toBe(false)
    expect(createdClients).toHaveLength(1)
    expect(s2Resolved).toBe(false)

    // Once s1 finishes and releases, the retired client closes cleanly and s2 spawns a fresh replacement
    await s1.release()
    const s2 = await s2Promise
    expect(createdClients[0]!.closed).toBe(true)
    expect(createdClients).toHaveLength(2)
    expect(createdClients[1]!.closed).toBe(false)

    await s2.release()
    await pool.disposeAll()
  })

  it('does not spawn orphan pooled clients when disposeAll runs while openSession waits for retirement', async () => {
    const fakeHome = makeTempDir('agy-dispose-race-home-')
    const agySpec = resolveRuntimeSpecs([{ id: 'agy', env: { HOME: fakeHome } }]).find((s) => s.id === 'agy')!
    const createdClients: FakePoolClient[] = []
    let releaseClose!: () => void
    const closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve
    })

    const pool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-dispose-race/external-agents',
      idleEvictMs: 0,
      clientFactory: (opts) => {
        const c = new FakePoolClient(opts)
        if (createdClients.length === 0) {
          const origClose = c.close.bind(c)
          c.close = async () => {
            await closeGate
            await origClose()
          }
        }
        createdClients.push(c)
        return c
      },
    })

    const s1 = await pool.openSession(undefined, { cwd: '/workspace/a' })
    await s1.release()

    // Start retiring the idle client; close() pauses on closeGate
    const invalidatePromise = pool.invalidateProfile(undefined)
    // Concurrently request a new session (blocks on this.retiring)
    const waitingOpen = pool.openSession(undefined, { cwd: '/workspace/b' })
    // Dispose the entire pool while waitingOpen is blocked
    const disposePromise = pool.disposeAll()

    releaseClose()
    await expect(waitingOpen).rejects.toThrow(/has been disposed/)
    await Promise.all([invalidatePromise, disposePromise])
    // Only the initial client was ever created — no orphan spawned post-dispose
    expect(createdClients).toHaveLength(1)
    expect(createdClients[0]!.closed).toBe(true)
  })

  it('prefers WORKMATE_HOME over DSH_HOME and defaults to ~/.workmate/external-agents for instance scope keys', async () => {
    const { resolveDefaultInstanceScopeKey } = await import('../src/runtime/acp-pool.js')
    expect(
      resolveDefaultInstanceScopeKey(undefined, {
        WORKMATE_HOME: '/tmp/custom-workmate',
        DSH_HOME: '/tmp/legacy-dsh',
        HOME: '/Users/demo',
      }),
    ).toBe('/tmp/custom-workmate/external-agents')
    expect(
      resolveDefaultInstanceScopeKey(undefined, {
        HOME: '/Users/demo',
      }),
    ).toBe('/Users/demo/.workmate/external-agents')
  })

  it('syncs host agy OAuth token only for OAuth pools/probes and evicts failed cold auth entries immediately', async () => {
    const fakeHome = makeTempDir('agy-oauth-pool-home-')
    const hostDir = join(fakeHome, '.gemini', 'antigravity-cli')
    const fakeProxySettings = join(fakeHome, 'proxy-settings.json')
    writeFileSync(fakeProxySettings, JSON.stringify({ modelProvider: 'gemini', model: 'Gemini 4 Carbon (Medium)' }))

    const agySpec = resolveRuntimeSpecs([{ id: 'agy', env: { HOME: fakeHome } }]).find((s) => s.id === 'agy')!
    const createdClients: FakePoolClient[] = []
    let failFirstAuth = true
    let probeSawToken = false

    const pool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-oauth-evict/external-agents',
      idleEvictMs: 60_000,
      clientFactory: (opts) => {
        const c = new FakePoolClient(opts)
        const origOpen = c.openSession.bind(c)
        c.openSession = async (startOpts = {}) => {
          if (failFirstAuth) {
            failFirstAuth = false
            throw new AcpAuthError('acp(agy) authentication ("oauth-personal") timed out after 15000ms', {
              methodId: 'oauth-personal',
              timedOut: true,
            })
          }
          return await origOpen(startOpts)
        }
        createdClients.push(c)
        return c
      },
      probeCatalogFn: async (opts) => {
        const dirName = opts.args[opts.args.indexOf('--app-data-dir') + 1]!
        probeSawToken = existsSync(join(fakeHome, '.gemini', dirName, 'antigravity-oauth-token'))
        return { models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }], modes: [] }
      },
    })

    // 1. Cold open fails with AcpAuthError -> failed entry MUST be closed & evicted immediately (no zombie)
    await expect(pool.openSession(undefined, { cwd: '/workspace/a' })).rejects.toThrow(/timed out/)
    expect(createdClients).toHaveLength(1)
    expect(createdClients[0]!.closed).toBe(true)

    // 2. User restores host OAuth token -> next cold probe & openSession spawn fresh client and sync token
    mkdirSync(hostDir, { recursive: true })
    const hostToken = JSON.stringify({ fixture: 'restored-v1' })
    writeFileSync(join(hostDir, 'antigravity-oauth-token'), hostToken, { mode: 0o600 })

    await pool.probeCatalog()
    expect(probeSawToken).toBe(true)

    const recovered = await pool.openSession(undefined, { cwd: '/workspace/a' })
    expect(createdClients).toHaveLength(2)
    expect(createdClients[1]!.closed).toBe(false)
    const defaultDirName = createdClients[1]!.options.args.at(-1)!
    expect(readFileSync(join(fakeHome, '.gemini', defaultDirName, 'antigravity-oauth-token'), 'utf8')).toBe(hostToken)

    // 3. API-key profile MUST NOT receive host personal OAuth token
    const apiKeyProfile: ExternalRuntimeProfile = {
      id: 'api-proxy',
      runtimeId: 'agy',
      name: 'API Proxy',
      source: 'user',
      configFile: fakeProxySettings,
      env: { HOME: fakeHome, GOOGLE_GEMINI_BASE_URL: 'http://127.0.0.1:8787', GEMINI_API_KEY: 'demo-key' },
      authMethodId: 'gemini-api-key',
    }
    const proxySession = await pool.openSession(apiKeyProfile, { cwd: '/workspace/b' })
    const proxyDirName = createdClients[2]!.options.args.at(-1)!
    expect(existsSync(join(fakeHome, '.gemini', proxyDirName, 'antigravity-oauth-token'))).toBe(false)

    // 4. Error on a secondary openSession while another session is active must NOT close the shared healthy client
    const healthyClient = createdClients[1]!
    const origHealthyOpen = healthyClient.openSession.bind(healthyClient)
    healthyClient.openSession = async () => {
      throw new Error('transient session load error')
    }
    await expect(pool.openSession(undefined, { cwd: '/workspace/c' })).rejects.toThrow(/transient session load error/)
    expect(healthyClient.closed).toBe(false)
    healthyClient.openSession = origHealthyOpen

    await recovered.release()
    await proxySession.release()
    await pool.disposeAll()
  })

  it('isolates predecessor draining per profile key and soft-borrows healthy busy processes past softDrainGraceMs without spawning duplicate clients', async () => {
    const fakeHome = makeTempDir('agy-per-key-drain-home-')
    const agySpec = resolveRuntimeSpecs([{ id: 'agy', env: { HOME: fakeHome } }]).find((s) => s.id === 'agy')!
    const profileA: ExternalRuntimeProfile = {
      id: 'proxy-a',
      runtimeId: 'agy',
      name: 'Proxy A',
      source: 'user',
      authMethodId: 'gemini-api-key',
      env: { HOME: fakeHome, GEMINI_API_KEY: 'demo-key-a' },
    }
    const profileB: ExternalRuntimeProfile = {
      id: 'proxy-b',
      runtimeId: 'agy',
      name: 'Proxy B',
      source: 'user',
      authMethodId: 'gemini-api-key',
      env: { HOME: fakeHome, GEMINI_API_KEY: 'demo-key-b' },
    }

    const oldClients: FakePoolClient[] = []
    const newClients: FakePoolClient[] = []
    const warnings: string[] = []

    const oldPool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-per-key-drain/external-agents',
      idleEvictMs: 15 * 60_000,
      clientFactory: (opts) => {
        const c = new FakePoolClient(opts)
        oldClients.push(c)
        return c
      },
    })

    // Long-running session active on profile-a; default profile was never opened.
    const longTask = await oldPool.openSession(profileA, { cwd: '/workspace/a' })
    expect(oldClients).toHaveLength(1)

    const upgradedPool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-per-key-drain/external-agents',
      idleEvictMs: 15 * 60_000,
      softDrainGraceMs: 25,
      predecessorPool: oldPool,
      logger: (msg) => warnings.push(msg),
      clientFactory: (opts) => {
        const c = new FakePoolClient(opts)
        newClients.push(c)
        return c
      },
    })

    // 1. Unrelated profiles (default & profile-b) MUST NOT wait on profile-a at all.
    const defaultSess = await upgradedPool.openSession(undefined, { cwd: '/workspace/default' })
    const bSess = await upgradedPool.openSession(profileB, { cwd: '/workspace/b' })
    expect(defaultSess.borrowedFromRetiring).toBeUndefined()
    expect(bSess.borrowedFromRetiring).toBeUndefined()
    expect(newClients).toHaveLength(2)
    expect(oldClients[0]!.closed).toBe(false)

    // 2. Same profile (profile-a) waits softDrainGraceMs, then temporarily borrows the healthy
    // retiring client instead of starving or spawning a conflicting second process on its data dir.
    const borrowedA = await upgradedPool.openSession(profileA, { cwd: '/workspace/a2' })
    expect(borrowedA.borrowedFromRetiring).toBe(true)
    expect(newClients).toHaveLength(2)
    expect(oldClients[0]!.activeSessionCount).toBe(2)
    expect(warnings.some((m) => m.includes('agy#proxy-a') && m.includes('temporarily reusing healthy retiring process'))).toBe(true)

    // 3. Once borrowed short session and long task both finish, old client closes and next open uses new pool.
    await borrowedA.release()
    expect(oldClients[0]!.closed).toBe(false)
    await longTask.release()

    const deadline = Date.now() + 2_000
    while (!oldPool.isDisposed && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10))
    }
    expect(oldClients[0]!.closed).toBe(true)
    expect(oldPool.isDisposed).toBe(true)

    const freshA = await upgradedPool.openSession(profileA, { cwd: '/workspace/a3' })
    expect(freshA.borrowedFromRetiring).toBeUndefined()
    expect(newClients).toHaveLength(3)

    await defaultSess.release()
    await bSess.release()
    await freshA.release()
    await upgradedPool.disposeAll()
  })

  it('waits cleanly inside softDrainGraceMs when a short predecessor task finishes promptly without borrowing', async () => {
    const fakeHome = makeTempDir('agy-short-grace-home-')
    const agySpec = resolveRuntimeSpecs([{ id: 'agy', env: { HOME: fakeHome } }]).find((s) => s.id === 'agy')!
    const oldClients: FakePoolClient[] = []
    const newClients: FakePoolClient[] = []

    const oldPool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-short-grace/external-agents',
      idleEvictMs: 15 * 60_000,
      clientFactory: (opts) => {
        const c = new FakePoolClient(opts)
        oldClients.push(c)
        return c
      },
    })

    const shortTask = await oldPool.openSession(undefined, { cwd: '/workspace/a' })
    const upgradedPool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-short-grace/external-agents',
      idleEvictMs: 0,
      softDrainGraceMs: 500,
      predecessorPool: oldPool,
      clientFactory: (opts) => {
        const c = new FakePoolClient(opts)
        newClients.push(c)
        return c
      },
    })

    const nextOpen = upgradedPool.openSession(undefined, { cwd: '/workspace/b' })
    await new Promise((r) => setTimeout(r, 20))
    expect(newClients).toHaveLength(0)

    await shortTask.release()
    const opened = await nextOpen
    expect(opened.borrowedFromRetiring).toBeUndefined()
    expect(oldClients[0]!.closed).toBe(true)
    expect(newClients).toHaveLength(1)

    await opened.release()
    await upgradedPool.disposeAll()
  })

  it('supports AbortSignal, emits slow-wait diagnostics, times out hard drains, and never downgrades hard retirement to soft', async () => {
    const fakeHome = makeTempDir('agy-hard-drain-home-')
    const agySpec = resolveRuntimeSpecs([{ id: 'agy', env: { HOME: fakeHome } }]).find((s) => s.id === 'agy')!
    const warnings: string[] = []
    const clients: FakePoolClient[] = []

    const pool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-hard-drain/external-agents',
      idleEvictMs: 15 * 60_000,
      softDrainGraceMs: 15,
      drainWarnAfterMs: 20,
      hardDrainTimeoutMs: 90,
      logger: (msg) => warnings.push(msg),
      clientFactory: (opts) => {
        const c = new FakePoolClient(opts)
        clients.push(c)
        return c
      },
    })

    const active = await pool.openSession(undefined, { cwd: '/workspace/a' })
    // Explicit profile invalidation is a HARD retirement (e.g. credentials/settings changed).
    await pool.invalidateProfile(undefined)
    // A subsequent soft retire must NEVER downgrade the hard retirement back to soft.
    pool.retireAllEntriesByKey('soft')

    // 1. Caller AbortSignal aborts wait immediately instead of hanging.
    const abortCtrl = new AbortController()
    const abortedOpen = pool.openSession(undefined, { cwd: '/workspace/b' }, undefined, abortCtrl.signal)
    await new Promise((r) => setTimeout(r, 15))
    abortCtrl.abort(new Error('user-cancelled-wait'))
    await expect(abortedOpen).rejects.toThrow(/user-cancelled-wait/)
    expect(clients[0]!.activeSessionCount).toBe(1)

    // 2. Without abort, hard drain emits slow-wait warning and fails fast at hardDrainTimeoutMs
    // without ever borrowing the invalidated process.
    await expect(pool.openSession(undefined, { cwd: '/workspace/c' })).rejects.toThrow(
      /Timed out after 90ms waiting for ACP pool "agy" \(profile invalidation drain\) to drain/,
    )
    expect(clients[0]!.activeSessionCount).toBe(1)
    expect(warnings.some((m) => m.includes('still waiting for profile invalidation drain') && m.includes('activeSessions=1'))).toBe(true)

    await active.release()
    expect(clients[0]!.closed).toBe(true)
    await pool.disposeAll()
  })

  it('soft-borrows busy stale-env entries after softDrainGraceMs and keeps chained hot-reloads isolated', async () => {
    const fakeHome = makeTempDir('agy-env-and-chain-home-')
    const agySpec = resolveRuntimeSpecs([{ id: 'agy', env: { HOME: fakeHome } }]).find((s) => s.id === 'agy')!
    const profileA: ExternalRuntimeProfile = {
      id: 'proxy-a',
      runtimeId: 'agy',
      name: 'Proxy A',
      source: 'user',
      authMethodId: 'gemini-api-key',
      env: { HOME: fakeHome, GEMINI_API_KEY: 'demo-key-a' },
    }
    let envVer = 1
    const v1Clients: FakePoolClient[] = []
    const v3Clients: FakePoolClient[] = []

    const poolV1 = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-env-chain/external-agents',
      idleEvictMs: 15 * 60_000,
      softDrainGraceMs: 20,
      clientFactory: (opts) => {
        const c = new FakePoolClient(opts)
        v1Clients.push(c)
        return c
      },
      launchPlanResolver: () => ({
        command: 'agy',
        args: ['acp', '--stdio'],
        env: { PATH: envVer === 1 ? '/v1/shims' : '/v2/shims', HOME: fakeHome },
      }),
    })

    const longSession = await poolV1.openSession(profileA, { cwd: '/workspace/a' })
    // Env drift during long task -> soft-retires entry; new session borrows past grace instead of hanging.
    envVer = 2
    expect(poolV1.retireStaleEnvEntries()).toBe(1)
    const borrowedEnv = await poolV1.openSession(profileA, { cwd: '/workspace/a2' })
    expect(borrowedEnv.borrowedFromRetiring).toBe(true)
    await borrowedEnv.release()
    expect(v1Clients[0]!.closed).toBe(false)

    // Chained hot-reloads: V1 -> V2 -> V3 while longSession is still running on profileA.
    const poolV2 = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-env-chain/external-agents',
      softDrainGraceMs: 20,
      predecessorPool: poolV1,
      clientFactory: (opts) => new FakePoolClient(opts),
    })
    const poolV3 = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-env-chain/external-agents',
      softDrainGraceMs: 20,
      predecessorPool: poolV2,
      clientFactory: (opts) => {
        const c = new FakePoolClient(opts)
        v3Clients.push(c)
        return c
      },
    })

    // Default profile spawns immediately on V3 while profileA safely borrows V1 across the chain.
    const defaultOnV3 = await poolV3.openSession(undefined, { cwd: '/workspace/default' })
    expect(defaultOnV3.borrowedFromRetiring).toBeUndefined()
    expect(v3Clients).toHaveLength(1)

    const borrowedAcrossChain = await poolV3.openSession(profileA, { cwd: '/workspace/a3' })
    expect(borrowedAcrossChain.borrowedFromRetiring).toBe(true)
    expect(v3Clients).toHaveLength(1)
    await borrowedAcrossChain.release()

    await longSession.release()
    const deadline = Date.now() + 2_000
    while ((!poolV1.isDisposed || !poolV2.isDisposed) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10))
    }
    expect(v1Clients[0]!.closed).toBe(true)
    expect(poolV1.isDisposed).toBe(true)
    expect(poolV2.isDisposed).toBe(true)

    await defaultOnV3.release()
    await poolV3.disposeAll()
  })

  it('evicts crashed pool entries, keeps reclaimed recovery sessions alive, cancels unclaimed crashed sessions on replacement boot, and wires agy PID log diagnostics', async () => {
    const fakeHome = makeTempDir('agy-pool-crash-')
    const agySpec = resolveRuntimeSpecs([]).find((s) => s.id === 'agy')!
    const createdOpts: AcpRuntimeOptions[] = []
    const cancelledByReplacement: Array<{ sessionId: string; cwd?: string }> = []
    const clients: Array<FakePoolClient & { cancelBackgroundSession: (sid: string, cwd?: string) => Promise<void> }> = []

    const pool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-crash-test/external-agents',
      unclaimedCrashCancelGraceMs: 25,
      clientFactory: (opts) => {
        createdOpts.push(opts)
        const client = Object.assign(new FakePoolClient(opts), {
          cancelBackgroundSession: async (sessionId: string, cwd?: string) => {
            cancelledByReplacement.push({ sessionId, ...(cwd ? { cwd } : {}) })
          },
        })
        clients.push(client)
        return client
      },
      launchPlanResolver: () => ({
        command: 'agy',
        args: ['acp', '--stdio'],
        env: { HOME: fakeHome, PATH: '/usr/bin' },
      }),
    })

    const s1 = await pool.openSession(undefined, { cwd: '/workspace/s1' })
    const s2 = await pool.openSession(undefined, { cwd: '/workspace/s2' })
    expect(clients).toHaveLength(1)

    // Verify agy PID log tail reader is wired into AcpRuntimeOptions.
    const appDataDirName = createdOpts[0]!.args[createdOpts[0]!.args.indexOf('--app-data-dir') + 1]!
    const logDir = join(fakeHome, '.gemini', appDataDirName, 'log')
    mkdirSync(logDir, { recursive: true })
    writeFileSync(
      join(logDir, 'acp-server-20261209_182700-7777.log'),
      'E1209 18:27:16.726022 1 serve.go:53] ACP server run error: read /dev/stdin: bad file descriptor\nError: read /dev/stdin: bad file descriptor\n',
    )
    const extracted = createdOpts[0]!.readExitDiagnostics?.({
      pid: 7777,
      code: 1,
      signal: null,
      reason: 'exit',
    })
    expect(extracted).toContain('[acp-server-20261209_182700-7777.log]')
    expect(extracted).toContain('bad file descriptor')

    // Simulate child crash while both s1 and s2 are in flight.
    clients[0]!.isConnected = false
    const crashErr = new StdioProcessExitError('acp(agy) exited unexpectedly (code=1, signal=null)', {
      label: 'acp(agy)',
      pid: 7777,
      code: 1,
      signal: null,
      reason: 'exit',
    })
    createdOpts[0]!.onUnexpectedExit?.({
      error: crashErr,
      activeSessionIds: [s1.handle.sessionId, s2.handle.sessionId],
      inFlightSessions: [
        { sessionId: s1.handle.sessionId, cwd: '/workspace/s1' },
        { sessionId: s2.handle.sessionId, cwd: '/workspace/s2' },
      ],
    })
    await Promise.all([s1.release(), s2.release()])
    expect(clients[0]!.closed).toBe(true)

    // s1 immediately reconnects (Scheme A controlled recovery), while s2 is abandoned.
    const s1Recovered = await pool.openSession(undefined, {
      sessionId: s1.handle.sessionId,
      cwd: '/workspace/s1',
    })
    expect(clients).toHaveLength(2)

    // After grace window, replacement process cancels ONLY unclaimed s2 — never reclaimed s1.
    const deadline = Date.now() + 1_000
    while (cancelledByReplacement.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10))
    }
    expect(cancelledByReplacement).toEqual([
      { sessionId: s2.handle.sessionId, cwd: '/workspace/s2' },
    ])

    // Explicitly marking another session abandoned on an already-live replacement cancels it immediately.
    pool.markCrashSessionAbandoned(undefined, 'ext_abandoned_late', '/workspace/late')
    const deadline2 = Date.now() + 1_000
    while (cancelledByReplacement.length < 2 && Date.now() < deadline2) {
      await new Promise((r) => setTimeout(r, 10))
    }
    expect(cancelledByReplacement[1]).toEqual({
      sessionId: 'ext_abandoned_late',
      cwd: '/workspace/late',
    })

    await s1Recovered.release()
    await pool.disposeAll()
  })

  it('keeps cold-starting entry alive during retireAllEntriesByKey(soft) and concurrent waits until handshake and session finish', async () => {
    const fakeHome = makeTempDir('agy-pending-open-retire-')
    const agySpec = resolveRuntimeSpecs([{ id: 'agy', env: { HOME: fakeHome } }]).find((s) => s.id === 'agy')!
    const createdClients: FakePoolClient[] = []
    let releaseFirstHandshake!: () => void
    const firstHandshakeGate = new Promise<void>((resolve) => {
      releaseFirstHandshake = resolve
    })

    const pool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-pending-retire/external-agents',
      idleEvictMs: 60_000,
      softDrainGraceMs: 0,
      clientFactory: (opts) => {
        const client = new FakePoolClient(opts)
        if (createdClients.length === 0) {
          client.isConnected = false
          client.cachedCatalog = undefined
          const origOpen = client.openSession.bind(client)
          client.openSession = async (startOpts = {}) => {
            await firstHandshakeGate
            client.isConnected = true
            client.cachedCatalog = {
              models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
              modes: [],
              currentModelId: 'gemini-4-neon',
            }
            return await origOpen(startOpts)
          }
        }
        createdClients.push(client)
        return client
      },
    })

    const firstOpen = pool.openSession(undefined, { cwd: '/workspace/a' })
    // Zero pre-open microtask gap: synchronously visible on the exact calling tick.
    expect(createdClients).toHaveLength(1)
    expect(createdClients[0]!.activeSessionCount).toBe(0)
    expect(pool.hasActiveWork()).toBe(true)
    expect(pool.hasActiveWorkForKey('agy')).toBe(true)

    let drainSettled = false
    const drainPromise = pool.retireAllEntriesByKey('soft').get('agy')!.then(() => {
      drainSettled = true
    })
    // A second concurrent openSession hits waitOrBorrowExistingEntry on the retired entry;
    // it must NOT kill the cold handshake in progress.
    let secondResolved = false
    const secondOpen = pool.openSession(undefined, { cwd: '/workspace/b' }).then((sess) => {
      secondResolved = true
      return sess
    })
    await Promise.resolve()
    await Promise.resolve()

    expect(createdClients[0]!.closed).toBe(false)
    expect(drainSettled).toBe(false)
    expect(secondResolved).toBe(false)
    expect(createdClients).toHaveLength(1)

    // Complete handshake -> first session succeeds cleanly without closing the client yet.
    releaseFirstHandshake()
    const firstSession = await firstOpen
    expect(createdClients[0]!.closed).toBe(false)
    expect(drainSettled).toBe(false)

    // Once first session releases, the retired client drains and closes cleanly, and secondOpen spawns fresh client.
    await firstSession.release()
    await drainPromise
    const secondSession = await secondOpen
    expect(drainSettled).toBe(true)
    expect(createdClients[0]!.closed).toBe(true)
    expect(createdClients).toHaveLength(2)
    expect(createdClients[1]!.closed).toBe(false)

    await secondSession.release()
    await pool.disposeAll()
  })

  it('prevents attachPredecessorPool from disposing an old pool whose only activity is a pending cold openSession', async () => {
    const fakeHome = makeTempDir('agy-pending-open-predecessor-')
    const agySpec = resolveRuntimeSpecs([{ id: 'agy', env: { HOME: fakeHome } }]).find((s) => s.id === 'agy')!
    const oldClients: FakePoolClient[] = []
    let releaseHandshake!: () => void
    const handshakeGate = new Promise<void>((resolve) => {
      releaseHandshake = resolve
    })
    let markOldClosed!: () => void
    const oldClosed = new Promise<void>((resolve) => {
      markOldClosed = resolve
    })

    const oldPool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-pending-pred/external-agents',
      idleEvictMs: 60_000,
      clientFactory: (opts) => {
        const client = new FakePoolClient(opts)
        const origOpen = client.openSession.bind(client)
        const origClose = client.close.bind(client)
        client.openSession = async (startOpts = {}) => {
          await handshakeGate
          return await origOpen(startOpts)
        }
        client.close = async () => {
          await origClose()
          markOldClosed()
        }
        oldClients.push(client)
        return client
      },
    })

    let markOldDisposed!: () => void
    const oldDisposed = new Promise<void>((resolve) => {
      markOldDisposed = resolve
    })
    const origDisposeAll = oldPool.disposeAll.bind(oldPool)
    oldPool.disposeAll = async () => {
      await origDisposeAll()
      markOldDisposed()
    }

    const pendingOpen = oldPool.openSession(undefined, { cwd: '/workspace/a' })
    // Even on the exact synchronous tick (no microtask yield), oldPool already reports active work.
    expect(oldClients).toHaveLength(1)
    expect(oldClients[0]!.activeSessionCount).toBe(0)
    expect(oldPool.hasActiveWork()).toBe(true)

    const newPool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-pending-pred/external-agents',
      idleEvictMs: 60_000,
      predecessorPool: oldPool,
      clientFactory: (opts) => new FakePoolClient(opts),
    })

    await Promise.resolve()
    await Promise.resolve()
    expect(oldClients[0]!.closed).toBe(false)
    expect(oldPool.isDisposed).toBe(false)
    expect(newPool.hasActiveWork()).toBe(true)

    releaseHandshake()
    const opened = await pendingOpen
    expect(oldClients[0]!.closed).toBe(false)
    expect(oldPool.isDisposed).toBe(false)

    await opened.release()
    await Promise.all([oldClosed, oldDisposed])
    expect(oldClients[0]!.closed).toBe(true)
    expect(oldPool.isDisposed).toBe(true)

    await newPool.disposeAll()
  })

  it('does not close a soft-retiring entry when the original session releases while a soft-borrowed openSession is still handshaking', async () => {
    const fakeHome = makeTempDir('agy-pending-open-borrow-')
    const agySpec = resolveRuntimeSpecs([{ id: 'agy', env: { HOME: fakeHome } }]).find((s) => s.id === 'agy')!
    const clients: FakePoolClient[] = []
    let releaseBorrowHandshake!: () => void
    const borrowHandshakeGate = new Promise<void>((resolve) => {
      releaseBorrowHandshake = resolve
    })
    let openCalls = 0

    const pool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-pending-borrow/external-agents',
      idleEvictMs: 60_000,
      clientFactory: (opts) => {
        const client = new FakePoolClient(opts)
        const origOpen = client.openSession.bind(client)
        client.openSession = async (startOpts = {}) => {
          openCalls += 1
          if (openCalls === 2) {
            await borrowHandshakeGate
          }
          return await origOpen(startOpts)
        }
        clients.push(client)
        return client
      },
    })

    const original = await pool.openSession(undefined, { cwd: '/workspace/orig' })
    let drainSettled = false
    const drainPromise = pool.retireAllEntriesByKey('soft').get('agy')!.then(() => {
      drainSettled = true
    })

    // Start soft-borrow handshake while original session is still active.
    const borrowPromise = pool.openSessionOnRetiringEntry(undefined, { cwd: '/workspace/borrow' })
    await Promise.resolve()
    expect(openCalls).toBe(2)

    // Original session finishes and drops activeSessionCount to 0 mid-handshake.
    await original.release()
    await Promise.resolve()
    await Promise.resolve()
    expect(clients[0]!.activeSessionCount).toBe(0)
    expect(clients[0]!.closed).toBe(false)
    expect(drainSettled).toBe(false)

    // Borrowed handshake finishes cleanly and keeps the retiring process alive until released.
    releaseBorrowHandshake()
    const borrowed = await borrowPromise
    expect(borrowed).toBeDefined()
    expect(borrowed!.borrowedFromRetiring).toBe(true)
    expect(clients[0]!.closed).toBe(false)
    expect(drainSettled).toBe(false)

    await borrowed!.release()
    await drainPromise
    expect(drainSettled).toBe(true)
    expect(clients[0]!.closed).toBe(true)

    await pool.disposeAll()
  })

  it('does not evict a cold entry when one concurrent openSession fails while another is still handshaking, but evicts once the last fails', async () => {
    const fakeHome = makeTempDir('agy-pending-open-concurrent-err-')
    const agySpec = resolveRuntimeSpecs([{ id: 'agy', env: { HOME: fakeHome } }]).find((s) => s.id === 'agy')!
    const clients: FakePoolClient[] = []

    const makeDeferred = () => {
      let resolve!: () => void
      let reject!: (err: Error) => void
      const promise = new Promise<void>((res, rej) => {
        resolve = res
        reject = rej
      })
      return { promise, resolve, reject }
    }

    const gates = [makeDeferred(), makeDeferred(), makeDeferred(), makeDeferred()]
    let gateIdx = 0

    const pool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-pending-concurrent-err/external-agents',
      idleEvictMs: 60_000,
      clientFactory: (opts) => {
        const client = new FakePoolClient(opts)
        client.cachedCatalog = undefined
        const origOpen = client.openSession.bind(client)
        client.openSession = async (startOpts = {}) => {
          const gate = gates[gateIdx++]!
          await gate.promise
          client.cachedCatalog = {
            models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
            modes: [],
            currentModelId: 'gemini-4-neon',
          }
          return await origOpen(startOpts)
        }
        clients.push(client)
        return client
      },
    })

    // Case 1: Dual concurrent cold open on default profile — A fails while B is still handshaking.
    const openA = pool.openSession(undefined, { cwd: '/workspace/a' })
    const openB = pool.openSession(undefined, { cwd: '/workspace/b' })
    await Promise.resolve()
    expect(clients).toHaveLength(1)

    gates[0]!.reject(
      new AcpAuthError('acp(agy) auth failed for request A', { methodId: 'oauth-personal' }),
    )
    await expect(openA).rejects.toThrow(/auth failed for request A/)
    expect(clients[0]!.closed).toBe(false)
    expect(pool.hasActiveWorkForKey('agy')).toBe(true)

    gates[1]!.resolve()
    const sessionB = await openB
    expect(clients[0]!.closed).toBe(false)
    expect(clients[0]!.activeSessionCount).toBe(1)
    await sessionB.release()

    // Case 2: Dual concurrent cold open on a separate profile — both fail; last failure must evict.
    const profileB: ExternalRuntimeProfile = {
      id: 'cold-both-fail',
      runtimeId: 'agy',
      name: 'Cold Both Fail',
      source: 'user',
      authMethodId: 'gemini-api-key',
      env: { HOME: fakeHome, GEMINI_API_KEY: 'demo-key' },
    }
    const openC = pool.openSession(profileB, { cwd: '/workspace/c' })
    const openD = pool.openSession(profileB, { cwd: '/workspace/d' })
    await Promise.resolve()
    expect(clients).toHaveLength(2)

    gates[2]!.reject(new Error('cold connect error C'))
    await expect(openC).rejects.toThrow(/cold connect error C/)
    expect(clients[1]!.closed).toBe(false)
    expect(pool.hasActiveWorkForKey('agy#cold-both-fail')).toBe(true)

    gates[3]!.reject(new Error('cold connect error D'))
    await expect(openD).rejects.toThrow(/cold connect error D/)
    expect(clients[1]!.closed).toBe(true)
    expect(pool.hasActiveWorkForKey('agy#cold-both-fail')).toBe(false)

    await pool.disposeAll()
  })

  it('keeps cold-handshaking entry alive across invalidateProfile and closes cleanly when openSession aborts after handshake', async () => {
    const fakeHome = makeTempDir('agy-pending-open-abort-')
    const agySpec = resolveRuntimeSpecs([{ id: 'agy', env: { HOME: fakeHome } }]).find((s) => s.id === 'agy')!
    const clients: FakePoolClient[] = []
    let releaseHandshake!: () => void
    const handshakeGate = new Promise<void>((resolve) => {
      releaseHandshake = resolve
    })

    const pool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-pending-abort/external-agents',
      idleEvictMs: 60_000,
      clientFactory: (opts) => {
        const client = new FakePoolClient(opts)
        const origOpen = client.openSession.bind(client)
        client.openSession = async (startOpts = {}) => {
          await handshakeGate
          return await origOpen(startOpts)
        }
        clients.push(client)
        return client
      },
    })

    const ctrl = new AbortController()
    const opening = pool.openSession(undefined, { cwd: '/workspace/abort' }, undefined, ctrl.signal)
    expect(pool.hasActiveWork()).toBe(true)

    // Hard retirement via invalidateProfile must NOT close while handshake is pending.
    await pool.invalidateProfile(undefined)
    expect(clients[0]!.closed).toBe(false)
    const drainPromise = pool.retireAllEntriesByKey('hard').get('agy')!

    ctrl.abort(new Error('caller-aborted-during-handshake'))
    releaseHandshake()
    await expect(opening).rejects.toThrow(/caller-aborted-during-handshake/)

    // Because pendingOpenCount was decremented before onSessionReleased, the retired entry closes and drains cleanly.
    await drainPromise
    expect(clients[0]!.closed).toBe(true)
    expect(pool.hasActiveWork()).toBe(false)

    await pool.disposeAll()
  })

  it('prevents premature close or orphan client revival when reusing an idle existing entry across 0-tick and 1-tick retirements', async () => {
    const fakeHome = makeTempDir('agy-reuse-idle-race-')
    const agySpec = resolveRuntimeSpecs([{ id: 'agy', env: { HOME: fakeHome } }]).find((s) => s.id === 'agy')!
    const clients: Array<{ client: FakePoolClient; closeCalls: number }> = []
    let nextHandshakeGate: Promise<void> | undefined

    const pool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-reuse-idle-race/external-agents',
      idleEvictMs: 60_000,
      clientFactory: (opts) => {
        const client = new FakePoolClient(opts)
        const record = { client, closeCalls: 0 }
        const origOpen = client.openSession.bind(client)
        const origClose = client.close.bind(client)
        client.openSession = async (startOpts = {}) => {
          const gate = nextHandshakeGate
          nextHandshakeGate = undefined
          if (gate) await gate
          return await origOpen(startOpts)
        }
        client.close = async () => {
          record.closeCalls += 1
          await origClose()
        }
        clients.push(record)
        return client
      },
    })

    // 1. Reuse idle existing entry with 0-tick retireAllEntriesByKey('soft').
    const warm1 = await pool.openSession(undefined, { cwd: '/workspace/warm1' })
    await warm1.release()
    expect(clients).toHaveLength(1)
    expect(clients[0]!.client.activeSessionCount).toBe(0)
    expect(pool.hasActiveWork()).toBe(false)

    let releaseZeroTick!: () => void
    nextHandshakeGate = new Promise<void>((resolve) => {
      releaseZeroTick = resolve
    })
    const reopenZeroTick = pool.openSession(undefined, { cwd: '/workspace/reopen-0tick' })
    // Synchronously busy on tick 0 — no microtask window for retirement to detach & close the entry.
    expect(pool.hasActiveWork()).toBe(true)
    expect(pool.hasActiveWorkForKey('agy')).toBe(true)

    let drain0Settled = false
    const drain0 = pool.retireAllEntriesByKey('soft').get('agy')!.then(() => {
      drain0Settled = true
    })
    expect(clients[0]!.closeCalls).toBe(0)
    expect(clients[0]!.client.closed).toBe(false)

    await Promise.resolve()
    await Promise.resolve()
    expect(clients[0]!.closeCalls).toBe(0)
    expect(drain0Settled).toBe(false)

    releaseZeroTick()
    const reused0 = await reopenZeroTick
    expect(clients).toHaveLength(1)
    expect(clients[0]!.closeCalls).toBe(0)
    expect(clients[0]!.client.closed).toBe(false)

    await reused0.release()
    await drain0
    expect(drain0Settled).toBe(true)
    expect(clients[0]!.closeCalls).toBe(1)
    expect(clients[0]!.client.closed).toBe(true)

    // 2. Reuse idle existing entry with 1-tick invalidateProfile().
    const warm2 = await pool.openSession(undefined, { cwd: '/workspace/warm2' })
    await warm2.release()
    expect(clients).toHaveLength(2)
    expect(clients[1]!.client.activeSessionCount).toBe(0)

    let releaseOneTick!: () => void
    nextHandshakeGate = new Promise<void>((resolve) => {
      releaseOneTick = resolve
    })
    const reopenOneTick = pool.openSession(undefined, { cwd: '/workspace/reopen-1tick' })
    expect(pool.hasActiveWorkForKey('agy')).toBe(true)

    await Promise.resolve()
    await pool.invalidateProfile(undefined)
    expect(clients[1]!.closeCalls).toBe(0)
    expect(clients[1]!.client.closed).toBe(false)

    releaseOneTick()
    const reused1 = await reopenOneTick
    expect(clients).toHaveLength(2)
    expect(clients[1]!.closeCalls).toBe(0)
    expect(clients[1]!.client.closed).toBe(false)

    await reused1.release()
    expect(clients[1]!.closeCalls).toBe(1)
    expect(clients[1]!.client.closed).toBe(true)
    expect(pool.hasActiveWork()).toBe(false)

    await pool.disposeAll()
  })

  it('bumps ACP_POOL_PROTOCOL_VERSION to 10 and soft-drains reclaimed v9 pools across hot-reload', async () => {
    expect(ACP_POOL_PROTOCOL_VERSION).toBe(10)
    const fakeHome = makeTempDir('agy-v9-to-v10-')
    const agySpec = resolveRuntimeSpecs([{ id: 'agy', env: { HOME: fakeHome } }]).find((s) => s.id === 'agy')!
    const v7Clients: FakePoolClient[] = []
    const warnings: string[] = []
    const handoffScopeKey = `scope-v9-to-v10-${Date.now()}`

    let markV7Closed!: () => void
    const v7Closed = new Promise<void>((resolve) => {
      markV7Closed = resolve
    })
    const v7Pool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-v8-to-v9/external-agents',
      idleEvictMs: 60_000,
      clientFactory: (opts) => {
        const client = new FakePoolClient(opts)
        const origClose = client.close.bind(client)
        client.close = async () => {
          await origClose()
          markV7Closed()
        }
        v7Clients.push(client)
        return client
      },
    })
    // Simulate a live v9 pool being reclaimed by v10 during plugin hot-reload.
    ;(v7Pool as { protocolVersion: number }).protocolVersion = 9

    let markV7Disposed!: () => void
    const v7Disposed = new Promise<void>((resolve) => {
      markV7Disposed = resolve
    })
    const origDisposeAll = v7Pool.disposeAll.bind(v7Pool)
    v7Pool.disposeAll = async () => {
      await origDisposeAll()
      markV7Disposed()
    }

    const activeV7 = await v7Pool.openSession(undefined, { cwd: '/workspace/v8' })
    expect(v7Clients).toHaveLength(1)

    // 1. Verify createAcpRuntime does NOT pin v9 in place; it upgrades v9 -> v10 and logs the transition.
    stashAcpPoolForHotReload(handoffScopeKey, 'agy', v7Pool)
    const runtimeV8 = createAcpRuntime(agySpec, {
      dataDir: fakeHome,
      handoffScopeKey,
      onWarn: (msg) => warnings.push(msg),
    })
    try {
      expect(runtimeV8.upgradedPoolAcrossHotReload).toBe(true)
      expect(
        warnings.some((m) => m.includes('retiring legacy ACP pool "agy" across hot-reload upgrade (v9 -> v10)')),
      ).toBe(true)
      expect(v7Clients[0]!.closed).toBe(false)
      expect(v7Pool.isDisposed).toBe(false)

      // 2. v7 soft-retires by key and supports lossless soft-borrowing while the active session finishes.
      const borrowed = await v7Pool.openSessionOnRetiringEntry(undefined, { cwd: '/workspace/v7-borrow' })
      expect(borrowed).toBeDefined()
      expect(borrowed!.borrowedFromRetiring).toBe(true)
      expect(v7Clients[0]!.activeSessionCount).toBe(2)

      await borrowed!.release()
      expect(v7Clients[0]!.closed).toBe(false)

      await activeV7.release()
      await Promise.all([v7Closed, v7Disposed])
      expect(v7Clients[0]!.closed).toBe(true)
      expect(v7Pool.isDisposed).toBe(true)
    } finally {
      await runtimeV8.dispose?.()
      await resetGlobalRuntimeHandoffForTest()
    }
  })

  it('drains a minimal predecessor stub without retireAllEntriesByKey directly via retireAllEntries/disposeAll without polling', async () => {
    const fakeHome = makeTempDir('agy-minimal-stub-')
    const agySpec = resolveRuntimeSpecs([{ id: 'agy', env: { HOME: fakeHome } }]).find((s) => s.id === 'agy')!
    let resolveRetire!: () => void
    let retireMode: string | undefined
    let disposeCalls = 0
    const minimalStub = {
      protocolVersion: 5,
      get isDisposed() {
        return disposeCalls > 0
      },
      hasActiveWork: () => disposeCalls === 0,
      retireAllEntries: async (mode?: string) => {
        retireMode = mode
        await new Promise<void>((resolve) => {
          resolveRetire = resolve
        })
      },
      disposeAll: async () => {
        disposeCalls += 1
      },
    } as unknown as AcpRuntimePool

    const spawned: FakePoolClient[] = []
    const pool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-minimal-stub/external-agents',
      idleEvictMs: 60_000,
      predecessorPool: minimalStub,
      clientFactory: (opts) => {
        const c = new FakePoolClient(opts)
        spawned.push(c)
        return c
      },
    })

    let openedSettled = false
    const openTask = pool.openSession(undefined, { cwd: '/workspace/after-stub' }).then((s) => {
      openedSettled = true
      return s
    })
    await Promise.resolve()
    expect(retireMode).toBe('hard')
    expect(openedSettled).toBe(false)
    expect(spawned).toHaveLength(0)

    resolveRetire()
    const session = await openTask
    expect(disposeCalls).toBe(1)
    expect(spawned).toHaveLength(1)
    await session.release()
    await pool.disposeAll()
  })

  it('enforces softBorrowMaxWindowMs without resetting retiredAtMs on repeated soft retirements so retiring processes never livelock', async () => {
    expect(DEFAULT_SOFT_BORROW_MAX_WINDOW_MS).toBe(5 * 60_000)
    const fakeHome = makeTempDir('agy-soft-borrow-window-')
    const agySpec = resolveRuntimeSpecs([{ id: 'agy', env: { HOME: fakeHome } }]).find((s) => s.id === 'agy')!
    const clients: FakePoolClient[] = []
    const logs: string[] = []

    const pool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-soft-borrow-window/external-agents',
      idleEvictMs: 60_000,
      softDrainGraceMs: 20,
      softBorrowMaxWindowMs: 120,
      logger: (msg) => logs.push(msg),
      clientFactory: (opts) => {
        const client = new FakePoolClient(opts)
        clients.push(client)
        return client
      },
    })

    // 1. Open long-running session A on Gen-1 and soft-retire the pool entry.
    const sessionA = await pool.openSession(undefined, { cwd: '/workspace/a' })
    expect(clients).toHaveLength(1)
    const drainPromise = pool.retireAllEntriesByKey('soft').get('agy')!
    const firstRetiredAt = pool.getEntryRetiredAtMs('agy')
    expect(firstRetiredAt).toBeTypeOf('number')

    // 2. Within softBorrowMaxWindowMs: session B borrows the healthy retiring entry instead of starving.
    const sessionB = await pool.openSession(undefined, { cwd: '/workspace/b' })
    expect(sessionB.borrowedFromRetiring).toBe(true)
    expect(clients).toHaveLength(1)
    expect(clients[0]!.activeSessionCount).toBe(2)

    // 3. Repeated soft retirement mid-window MUST NOT reset retiredAtMs (prevents infinite renewal).
    await new Promise((resolve) => setTimeout(resolve, 45))
    pool.retireAllEntriesByKey('soft')
    expect(pool.getEntryRetiredAtMs('agy')).toBe(firstRetiredAt)

    // 4. Wait until softBorrowMaxWindowMs (120ms) has elapsed.
    await new Promise((resolve) => setTimeout(resolve, 95))

    // Direct soft-borrow API declines and logs budget exhaustion.
    const directBorrow = await pool.openSessionOnRetiringEntry(undefined, { cwd: '/workspace/direct' })
    expect(directBorrow).toBeUndefined()
    expect(logs.some((m) => m.includes('soft-borrow window (120ms) exhausted'))).toBe(true)

    // 5. New openSession C must NOT soft-borrow Gen-1; it waits for A & B to drain.
    let sessionCResolved = false
    const openC = pool.openSession(undefined, { cwd: '/workspace/c' }).then((s) => {
      sessionCResolved = true
      return s
    })
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(sessionCResolved).toBe(false)
    expect(clients).toHaveLength(1)
    expect(clients[0]!.activeSessionCount).toBe(2)

    // 6. Release active sessions A & B -> Gen-1 MUST close and drain, then C spawns Gen-2 (0 livelock).
    await sessionB.release()
    expect(clients[0]!.closed).toBe(false)
    await sessionA.release()
    await drainPromise

    expect(clients[0]!.closed).toBe(true)
    const sessionC = await openC
    expect(sessionCResolved).toBe(true)
    expect(sessionC.borrowedFromRetiring).toBeUndefined()
    expect(clients).toHaveLength(2)
    expect(clients[1]!.closed).toBe(false)
    expect(clients[1]!.activeSessionCount).toBe(1)

    await sessionC.release()
    await pool.disposeAll()
  })

  it('enforces softBorrowMaxWindowMs across predecessorPool hot-reload handoff and isolates per-key retiredAt timestamps', async () => {
    const fakeHome = makeTempDir('agy-pred-borrow-window-')
    const agySpec = resolveRuntimeSpecs([{ id: 'agy', env: { HOME: fakeHome } }]).find((s) => s.id === 'agy')!
    const pool1Clients: FakePoolClient[] = []
    const pool2Clients: FakePoolClient[] = []
    const logs: string[] = []

    const pool1 = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-pred-borrow-window/external-agents',
      idleEvictMs: 60_000,
      // Give Gen-1 a long default budget so Gen-2's tighter 120ms budget is proven authoritative too.
      softDrainGraceMs: 20,
      softBorrowMaxWindowMs: 60_000,
      clientFactory: (opts) => {
        const client = new FakePoolClient(opts)
        pool1Clients.push(client)
        return client
      },
    })

    const activeGen1 = await pool1.openSession(undefined, { cwd: '/workspace/gen1' })
    expect(pool1Clients).toHaveLength(1)

    const pool2 = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-pred-borrow-window/external-agents',
      idleEvictMs: 60_000,
      softDrainGraceMs: 20,
      softBorrowMaxWindowMs: 120,
      predecessorPool: pool1,
      logger: (msg) => logs.push(msg),
      clientFactory: (opts) => {
        const client = new FakePoolClient(opts)
        pool2Clients.push(client)
        return client
      },
    })

    // Unrelated profile keys must not inherit `agy`'s predecessor retirement timestamp.
    expect(pool2.getEntryRetiredAtMs('agy')).toBeTypeOf('number')
    expect(pool2.getEntryRetiredAtMs('agy#unrelated-profile')).toBeUndefined()

    // Within 120ms: Gen-2 soft-borrows healthy retiring Gen-1 process.
    const borrowed = await pool2.openSession(undefined, { cwd: '/workspace/gen2-borrow' })
    expect(borrowed.borrowedFromRetiring).toBe(true)
    expect(pool1Clients[0]!.activeSessionCount).toBe(2)
    expect(pool2Clients).toHaveLength(0)

    // After 120ms: Gen-2 refuses further predecessor soft-borrowing and waits for Gen-1 to drain.
    await new Promise((resolve) => setTimeout(resolve, 135))
    let nextGenResolved = false
    const openNextGen = pool2.openSession(undefined, { cwd: '/workspace/gen2-fresh' }).then((s) => {
      nextGenResolved = true
      return s
    })
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(nextGenResolved).toBe(false)
    expect(pool2Clients).toHaveLength(0)
    expect(
      logs.some((m) => m.includes('predecessor soft-borrow window (120ms) exhausted')),
    ).toBe(true)

    // Releasing active Gen-1 + borrowed sessions closes & disposes Gen-1, then boots Gen-2.
    await borrowed.release()
    await activeGen1.release()

    const freshGen2 = await openNextGen
    expect(nextGenResolved).toBe(true)
    expect(freshGen2.borrowedFromRetiring).toBeUndefined()
    expect(pool1Clients[0]!.closed).toBe(true)
    expect(pool1.isDisposed).toBe(true)
    expect(pool2Clients).toHaveLength(1)
    expect(pool2Clients[0]!.activeSessionCount).toBe(1)

    await freshGen2.release()
    await pool2.disposeAll()
  })

  it('degrades gracefully for legacy predecessorPool stubs without getEntryRetiredAtMs and disables soft-borrow immediately when softBorrowMaxWindowMs <= 0 while preserving pendingOpenCount protection', async () => {
    const fakeHome = makeTempDir('agy-legacy-pred-and-zero-window-')
    const agySpec = resolveRuntimeSpecs([{ id: 'agy', env: { HOME: fakeHome } }]).find((s) => s.id === 'agy')!

    // Case 1: Older v6-shaped predecessor stub lacking `getEntryRetiredAtMs`.
    let resolveStubDrain!: () => void
    const stubDrain = new Promise<void>((resolve) => {
      resolveStubDrain = resolve
    })
    let stubDisposed = false
    let stubBorrowCalls = 0
    const legacyPredStub = {
      protocolVersion: 6,
      get isDisposed() {
        return stubDisposed
      },
      hasActiveWork: () => !stubDisposed,
      retireAllEntriesByKey: () => new Map([['agy', stubDrain]]),
      openSessionOnRetiringEntry: async () => {
        stubBorrowCalls += 1
        return {
          handle: {
            sessionId: `stub-borrowed-${stubBorrowCalls}`,
            close: async () => {},
          } as unknown as AcpSessionHandle,
          borrowedFromRetiring: true,
          release: async () => {},
        }
      },
      disposeAll: async () => {
        stubDisposed = true
      },
    } as unknown as AcpRuntimePool

    const gen2Clients: FakePoolClient[] = []
    const poolFromStub = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-legacy-pred-stub/external-agents',
      idleEvictMs: 60_000,
      softDrainGraceMs: 15,
      softBorrowMaxWindowMs: 80,
      predecessorPool: legacyPredStub,
      clientFactory: (opts) => {
        const client = new FakePoolClient(opts)
        gen2Clients.push(client)
        return client
      },
    })

    // Within 80ms -> borrows via legacy stub cleanly.
    const stubBorrowed = await poolFromStub.openSession(undefined, { cwd: '/workspace/stub-1' })
    expect(stubBorrowed.borrowedFromRetiring).toBe(true)
    expect(stubBorrowCalls).toBe(1)

    // After 80ms -> stops calling legacy stub borrow and waits for drain.
    await new Promise((resolve) => setTimeout(resolve, 90))
    let postExpiryDone = false
    const openPostExpiry = poolFromStub.openSession(undefined, { cwd: '/workspace/stub-2' }).then((s) => {
      postExpiryDone = true
      return s
    })
    await new Promise((resolve) => setTimeout(resolve, 35))
    expect(postExpiryDone).toBe(false)
    expect(stubBorrowCalls).toBe(1)

    resolveStubDrain()
    const freshAfterStub = await openPostExpiry
    expect(freshAfterStub.borrowedFromRetiring).toBeUndefined()
    expect(gen2Clients).toHaveLength(1)
    await freshAfterStub.release()
    await poolFromStub.disposeAll()

    // Case 2: softBorrowMaxWindowMs <= 0 disables soft-borrowing immediately while preserving PR #117 pendingOpenCount handshake protection.
    const clients: FakePoolClient[] = []
    let releaseHandshake!: () => void
    let gateFirst = true
    const handshakeGate = new Promise<void>((resolve) => {
      releaseHandshake = resolve
    })
    const zeroWindowPool = new AcpRuntimePool({
      spec: agySpec,
      instanceScopeKey: '/tmp/dsh-zero-window/external-agents',
      idleEvictMs: 60_000,
      softDrainGraceMs: 0,
      softBorrowMaxWindowMs: 0,
      clientFactory: (opts) => {
        const client = new FakePoolClient(opts)
        const origOpen = client.openSession.bind(client)
        client.openSession = async (startOpts = {}) => {
          if (gateFirst) {
            gateFirst = false
            await handshakeGate
          }
          return await origOpen(startOpts)
        }
        clients.push(client)
        return client
      },
    })

    const openingHandshake = zeroWindowPool.openSession(undefined, { cwd: '/workspace/hs' })
    expect(zeroWindowPool.hasActiveWorkForKey('agy')).toBe(true)
    // Soft-retire during cold handshake: PR #117 pendingOpenCount keeps Gen-1 alive until handshake completes.
    const drainZero = zeroWindowPool.retireAllEntriesByKey('soft').get('agy')!
    expect(clients[0]!.closed).toBe(false)
    expect(
      await zeroWindowPool.openSessionOnRetiringEntry(undefined, { cwd: '/workspace/no-borrow' }),
    ).toBeUndefined()

    // Concurrent caller must NOT soft-borrow (softBorrowMaxWindowMs=0) even with softDrainGraceMs=0.
    let secondResolved = false
    const openSecond = zeroWindowPool.openSession(undefined, { cwd: '/workspace/second' }).then((s) => {
      secondResolved = true
      return s
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(secondResolved).toBe(false)

    releaseHandshake()
    const first = await openingHandshake
    expect(clients[0]!.closed).toBe(false)
    expect(secondResolved).toBe(false)

    await first.release()
    await drainZero
    expect(clients[0]!.closed).toBe(true)

    const second = await openSecond
    expect(second.borrowedFromRetiring).toBeUndefined()
    expect(clients).toHaveLength(2)
    await second.release()
    await zeroWindowPool.disposeAll()
  })
})
