import { execFile, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { handleAskCommand } from '../../cli/bin/commands/messaging-command.mjs'
import { ensureCliAuthEndpoint, ensureOperatorAuth } from '../src/cli-support.js'
import { createLarkHttpHandler, type ConnectionAdmitter } from '../src/http-api.js'
import { ProactiveReminderService } from '../src/reminder-service.js'
import { RuntimeCatalog } from '../src/runtime-catalog.js'
import { ScheduleNotifier } from '../src/schedule-notifier.js'
import { LarkBridgeStore } from '../src/store.js'
import type { WorkspaceGrouping } from '../src/workspace-grouping.js'
import { loopbackCliEnv } from './loopback-cli-env.js'

const execFileAsync = promisify(execFile)
const here = dirname(fileURLToPath(import.meta.url))
const cliBinDir = resolve(here, '../../cli/bin')
const cliEntryPath = join(cliBinDir, 'workmate.mjs')

const tempDirs: string[] = []

function makeTempDir(prefix = 'workmate-cli-ux-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function runCli(
  args: readonly string[],
  env: Record<string, string | undefined>,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  const childEnv = loopbackCliEnv({ WORKMATE_CLI_RETRY_MAX_MS: '0', ...env })
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [cliEntryPath, ...args], {
      env: childEnv,
      timeout: 15_000,
    })
    return { exitCode: 0, stdout, stderr }
  } catch (err) {
    const failed = err as { code?: number; stdout?: string; stderr?: string }
    return {
      exitCode: typeof failed.code === 'number' ? failed.code : 1,
      stdout: failed.stdout ?? '',
      stderr: failed.stderr ?? '',
    }
  }
}

async function runCliWithStdin(
  args: readonly string[],
  env: Record<string, string | undefined>,
  stdinText: string,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  return await new Promise((resolveDone, reject) => {
    const child = spawn(process.execPath, [cliEntryPath, ...args], {
      env: loopbackCliEnv({ WORKMATE_CLI_RETRY_MAX_MS: '0', ...env }),
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 15_000,
    })
    child.on('error', reject)
    child.stdin.on('error', reject)
    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    child.stdout.on('data', (c) => outChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
    child.stderr.on('data', (c) => errChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
    child.on('close', (code) => {
      resolveDone({
        exitCode: typeof code === 'number' ? code : 1,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      })
    })
    child.stdin.end(stdinText, 'utf8')
  })
}

async function startMockServer(
  handler: (req: {
    readonly method: string
    readonly url: string
    readonly headers: Record<string, string | string[] | undefined>
    readonly body: unknown
  }) => Promise<{ readonly status?: number; readonly body: unknown }> | { readonly status?: number; readonly body: unknown },
): Promise<{
  readonly baseUrl: string
  readonly dataDir: string
  readonly endpointFile: string
  readonly close: () => Promise<void>
}> {
  const dataDir = join(makeTempDir('workmate-mock-srv-'), 'workmate')
  mkdirSync(dataDir)
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }
    const rawBody = Buffer.concat(chunks).toString('utf8')
    let parsedBody: unknown
    if (rawBody.trim()) {
      try {
        parsedBody = JSON.parse(rawBody)
      } catch {
        parsedBody = rawBody
      }
    }
    const out = await handler({
      method: req.method ?? 'GET',
      url: req.url ?? '/',
      headers: req.headers,
      body: parsedBody,
    })
    res.writeHead(out.status ?? 200, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(out.body))
  })
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const addr = server.address() as { port: number }
  const baseUrl = `http://127.0.0.1:${addr.port}/api/workmate`
  const endpointFile = join(dataDir, 'cli-endpoint.json')
  writeFileSync(
    endpointFile,
    JSON.stringify({ apiBaseUrl: baseUrl, token: 'test-cli-token' }),
    'utf8',
  )
  return {
    baseUrl,
    dataDir,
    endpointFile,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  }
}

describe('CLI UX, declarative flag spec, offline help, and compact outputs', () => {
  it('preflights Apps source offline and returns only safe diagnostics', async () => {
    const env = { WORKMATE_DATA_DIR: makeTempDir() }
    const run = (input: string) => runCliWithStdin(['apps', 'check'], env, input)
    const source = '<button>选择</button><script>document.querySelector("button").onclick=e=>e.target.textContent="变化"</script>'
    for (const [input, reason] of [
      ['公开摘要', 'syntax'], [['公开摘要', '```workmate-page', source, '```'].join('\n'), 'syntax'],
      ['<main></main>', 'empty'], ['<button>选择</button>', 'inactive'],
      ['<p>launchToken</p>' + source, 'privacy'], ['<button>选择</button><script>const x=</script>', 'syntax'],
      ['<iframe></iframe>' + source, 'unsafe'], ['字'.repeat(18000), 'oversize'],
    ] as const) {
      const result = await run(input)
      expect(result.exitCode).toBe(1)
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, reason, hint: expect.any(String) })
      expect(result.stdout + result.stderr).not.toMatch(/公开摘要|launchToken|<script>|<button>|变化/)
    }
    const accepted = await run('<style>/* note */button{padding:1em}</style>' + source)
    expect(accepted.exitCode).toBe(0)
    expect(JSON.parse(accepted.stdout)).toEqual({ ok: true, repairs: ['style-comment'] })
    const retired = await runCliWithStdin(['page', 'check'], env, source)
    expect(retired.exitCode).not.toBe(0)
    expect(retired.stdout + retired.stderr).not.toContain('变化')
    expect(readdirSync(env.WORKMATE_DATA_DIR)).toEqual([])
  }, 30000)

  it('declares every CLI flag read across packages/cli/bin/** in cli-spec.mjs (SSOT audit)', async () => {
    const specMod = (await import(join(cliBinDir, 'commands', 'cli-spec.mjs'))) as {
      CLI_GLOBAL_FLAGS: readonly string[]
      CLI_COMMAND_SPECS: Record<
        string,
        {
          readonly flags?: readonly string[]
          readonly subcommands?: Record<string, { readonly flags?: readonly string[] }>
        }
      >
    }

    const declaredFlags = new Set<string>(specMod.CLI_GLOBAL_FLAGS)
    for (const cmdSpec of Object.values(specMod.CLI_COMMAND_SPECS)) {
      for (const f of cmdSpec.flags ?? []) declaredFlags.add(f)
      for (const subSpec of Object.values(cmdSpec.subcommands ?? {})) {
        for (const f of subSpec.flags ?? []) declaredFlags.add(f)
      }
    }

    const filesToScan = [
      join(cliBinDir, 'workmate-helper.mjs'),
      join(cliBinDir, 'peer-command.mjs'),
      ...readdirSync(join(cliBinDir, 'commands'))
        .filter((name) => name.endsWith('.mjs') && name !== 'cli-spec.mjs')
        .map((name) => join(cliBinDir, 'commands', name)),
    ]

    const discovered = new Map<string, string[]>()
    const recordFlag = (flag: string, file: string) => {
      if (!flag || flag.startsWith('_')) return
      const existing = discovered.get(flag) ?? []
      if (!existing.includes(file)) existing.push(file)
      discovered.set(flag, existing)
    }

    for (const filePath of filesToScan) {
      const content = readFileSync(filePath, 'utf8')
      const rel = filePath.slice(cliBinDir.length + 1)

      for (const m of content.matchAll(/\bflags\.([a-zA-Z][a-zA-Z0-9_]*)\b/g)) {
        const name = m[1]!
        if (name === 'hasOwnProperty') continue
        recordFlag(name, rel)
      }
      for (const m of content.matchAll(/\bflags\[['"]([a-zA-Z0-9_-]+)['"]\]/g)) {
        recordFlag(m[1]!, rel)
      }
      for (const m of content.matchAll(
        /\b(?:optString|collectFlagValues|parseBoolFlag|parseOptionalBoolean)\(\s*flags\s*,\s*['"]([a-zA-Z0-9_-]+)['"](?:\s*,\s*['"]([a-zA-Z0-9_-]+)['"])?/g,
      )) {
        recordFlag(m[1]!, rel)
        if (m[2]) recordFlag(m[2], rel)
      }
    }

    const undeclared = [...discovered.entries()]
      .filter(([flag]) => !declaredFlags.has(flag))
      .map(([flag, files]) => `${flag} (${files.join(', ')})`)

    expect(undeclared).toEqual([])
  })

  // Each real CLI startup gets its own test timeout and temporary home.
  it.each([
    { args: ['reminder', 'create', '--help'], expectContains: '--after' },
    { args: ['reminder', 'update', '--help'], expectContains: '--after' },
    { args: ['peer', 'handoff', '--help'], expectContains: '--summary' },
    { args: ['memory', 'help'], expectContains: 'upsert' },
    { args: ['history', '--help'], expectContains: '--compact' },
    { args: ['send', '--help'], expectContains: '--content-file' },
    { args: ['silence', '--help'], expectContains: '--force' },
    { args: ['schedule', '--help'], expectContains: 'clear-ended' },
    { args: ['schedule', 'clear-ended', '--help'], expectContains: '--bot' },
    { args: ['message', '--help'], expectContains: '--no-download' },
    { args: ['ask', '--help'], expectContains: '--required' },
    { args: ['session', 'list', '--help'], expectContains: '--include-internal' },
  ])('serves concise offline help for $args without cli-endpoint.json', async ({ args, expectContains }) => {
    const emptyHome = makeTempDir('workmate-offline-home-')
    const res = await runCli(args, {
      WORKMATE_HOME: emptyHome,
      DSH_HOME: emptyHome,
      WORKMATE_API_URL: '',
      WORKMATE_CLI_TOKEN: '',
      WORKMATE_ENDPOINT_FILE: join(emptyHome, 'missing-endpoint.json'),
    })

    expect(res.exitCode, `command: workmate ${args.join(' ')} stderr=${res.stderr}`).toBe(0)
    expect(res.stdout).toContain(expectContains)
    if (args[0] === 'ask') {
      expect(res.stdout).toMatch(/--timeout <秒>.*3600.*5.*43200/)
      expect(res.stdout).toContain('原卡')
    }
    expect(res.stdout).not.toContain('WorkMate CLI — 数字伙伴与宿主控制台命令行工具')
    expect(res.stdout.split(/\r?\n/).length).toBeLessThan(50)
  })

  it.each(['API', 'endpoint file'])('isolates both CLI launchers from the parent %s and identity', async (source) => {
    let parentCalls = 0
    const parent = await startMockServer(() => {
      parentCalls++
      return { status: 403, body: { ok: false } }
    })
    const requests: Array<{ url: string; headers: Record<string, string | string[] | undefined> }> = []
    const fixture = await startMockServer(({ url, headers }) => {
      requests.push({ url, headers })
      return { body: { ok: true, status: 'answered', answers: [] } }
    })
    try {
      const outer = {
        WORKMATE_API_URL: source === 'API' ? parent.baseUrl : '',
        WORKMATE_CLI_TOKEN: source === 'API' ? 'parent-cli-token' : '',
        WORKMATE_ENDPOINT_FILE: parent.endpointFile,
        WORKMATE_DATA_DIR: parent.dataDir,
        WORKMATE_HOME: dirname(parent.dataDir),
        WORKMATE_OPERATOR_TOKEN: 'parent-operator-token'.repeat(2),
        WORKMATE_SESSION_PROOF: 'parent-proof',
        DSH_SESSION_ID: 'parent-session',
        DSH_IN_AGENT_SESSION: '1',
        CODEX_THREAD_ID: 'parent-thread',
      }
      for (const [key, value] of Object.entries(outer)) vi.stubEnv(key, value)

      writeFileSync(join(parent.dataDir, 'operator-token'), outer.WORKMATE_OPERATOR_TOKEN, { mode: 0o600 })
      const { dataDir } = fixture
      const operator = 'fixture-operator-token'.repeat(2)
      writeFileSync(join(dataDir, 'operator-token'), operator, { mode: 0o600 })
      // Exercise file lookup without an explicit path so an inherited endpoint file would win.
      const env =
        source === 'API'
          ? { WORKMATE_ENDPOINT_FILE: fixture.endpointFile }
          : { WORKMATE_HOME: dirname(dataDir), WORKMATE_DATA_DIR: dataDir }
      const list = await runCli(['fs', 'ls'], env)
      const ask = await runCliWithStdin(['ask', '--questions-file', '-'], env, '[{"id":"q1","question":"Test?"}]')

      expect({ parentCalls, fixtureCalls: requests.length }).toEqual({ parentCalls: 0, fixtureCalls: 2 })
      expect(list.exitCode, list.stderr).toBe(0)
      expect(ask.exitCode, ask.stderr).toBe(0)
      expect(requests.map((req) => req.url)).toEqual(['/api/workmate/fs/dirs', '/api/workmate/agent/ask-user'])
      expect(requests[0]!.headers['x-workmate-operator']).toBe(operator)
      expect(requests[1]!.headers['x-workmate-operator']).toBeUndefined()
      for (const { headers } of requests) {
        expect(headers.authorization).toBe('Bearer test-cli-token')
        expect(headers['x-workmate-session-id']).toBeUndefined()
        expect(headers['x-workmate-external-session-id']).toBeUndefined()
        expect(headers['x-workmate-session-proof']).toBeUndefined()
      }
      for (const [key, value] of Object.entries(outer)) expect(process.env[key]).toBe(value)
    } finally {
      vi.unstubAllEnvs()
      await Promise.all([parent.close(), fixture.close()])
    }
  })

  it('rejects unknown flags before issuing any HTTP request and prints typo corrections', async () => {
    let requestCount = 0
    const srv = await startMockServer(() => {
      requestCount += 1
      return { body: { ok: true } }
    })

    try {
      const env = { WORKMATE_ENDPOINT_FILE: srv.endpointFile }
      const cases: Array<{ readonly args: string[]; readonly expectedHint: string }> = [
        { args: ['send', '--chat-id', 'oc_demo', 'hello'], expectedHint: '--chat' },
        { args: ['history', '--bot-id', 'bot-alpha'], expectedHint: '--bot' },
        { args: ['send', '--text', 'hello'], expectedHint: '--content-file' },
        { args: ['reminder', 'create', '--delay', '60', '--prompt', 'ping'], expectedHint: '--after' },
      ]

      for (const c of cases) {
        const res = await runCli(c.args, env)
        expect(res.exitCode, `args=${c.args.join(' ')}`).not.toBe(0)
        expect(res.stderr).toContain('未知参数')
        expect(res.stderr).toContain(c.expectedHint)
      }
      expect(requestCount).toBe(0)
    } finally {
      await srv.close()
    }
  })

  it('updates reminder via `reminder update --after 1800` and reopens archived reminders', async () => {
    const dataDir = makeTempDir('workmate-rem-data-')
    const workDir = makeTempDir('workmate-rem-ws-')
    const store = new LarkBridgeStore(dataDir)
    const cliAuth = ensureCliAuthEndpoint(dataDir, 'http://127.0.0.1:0')
    const operatorAuth = ensureOperatorAuth(dataDir)

    store.upsertBot({
      id: 'bot-alpha',
      name: 'Alpha Bot',
      larkAppId: 'cli_demo_alpha',
      larkAppSecret: 'sec_demo_alpha',
      defaultWorkingDir: workDir,
      enabled: true,
    })

    const fakeCtx = {
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
      get: () => undefined,
      llm: { listProviders: () => [], listModels: async () => [] },
      agents: { get: () => undefined },
    } as unknown as Context

    const reminders = new ProactiveReminderService({
      ctx: fakeCtx,
      store,
      runtimes: new RuntimeCatalog(fakeCtx),
      workspaces: {} as WorkspaceGrouping,
      runTurn: vi.fn(async () => ''),
      sendOriginCard: vi.fn(async () => ({ messageId: 'om_demo_rem' })),
    })

    const created = await reminders.create({
      botId: 'bot-alpha',
      chatId: 'oc_demo_chat',
      title: 'Follow-up Check',
      prompt: 'Check status',
      afterSeconds: 300,
      creationMode: 'silent',
      mentions: [{ openId: 'ou_demo_owner', name: 'Demo Owner' }],
    })
    reminders.cancel(created.id)
    expect(store.getReminder(created.id)?.status).toBe('archived')

    const manager = {
      ctx: fakeCtx,
      store,
      cliAuth,
      operatorAuth,
      reminders,
    } as never

    const admitter: ConnectionAdmitter = {
      admit: () => ({ rejection: 401 }),
    }
    const handler = createLarkHttpHandler(fakeCtx, admitter, manager)
    const server = createServer((req, res) => {
      void handler(req, res)
    })
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
    const addr = server.address() as { port: number }
    const endpointFile = join(dataDir, 'cli-endpoint.json')
    writeFileSync(
      endpointFile,
      JSON.stringify({
        apiBaseUrl: `http://127.0.0.1:${addr.port}/api/workmate`,
        token: cliAuth.token,
      }),
      'utf8',
    )

    try {
      const beforeMs = Date.now()
      const okRes = await runCli(['reminder', 'update', created.id, '--after', '1800'], {
        WORKMATE_ENDPOINT_FILE: endpointFile,
      })
      expect(okRes.exitCode, okRes.stderr).toBe(0)
      const parsed = JSON.parse(okRes.stdout) as {
        ok: boolean
        reminder: { status: string; scheduledAt: string }
      }
      expect(parsed.ok).toBe(true)
      expect(parsed.reminder.status).toBe('scheduled')
      const scheduledMs = Date.parse(parsed.reminder.scheduledAt)
      expect(scheduledMs).toBeGreaterThanOrEqual(beforeMs + 1_750_000)
      expect(scheduledMs).toBeLessThanOrEqual(Date.now() + 1_850_000)

      const conflictRes = await runCli(
        ['reminder', 'update', created.id, '--after', '60', '--at', '2027-01-01 09:00'],
        { WORKMATE_ENDPOINT_FILE: endpointFile },
      )
      expect(conflictRes.exitCode).not.toBe(0)
      expect(conflictRes.stderr).toContain('不能同时使用')

      const zeroRes = await runCli(['reminder', 'update', created.id, '--after', '0'], {
        WORKMATE_ENDPOINT_FILE: endpointFile,
      })
      expect(zeroRes.exitCode).not.toBe(0)
      expect(zeroRes.stderr).toContain('正数')
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
  })

  it('clears only ended schedules belonging to the requested --bot via `schedule clear-ended --bot`', async () => {
    const dataDir = makeTempDir('workmate-sched-data-')
    const workDir = makeTempDir('workmate-sched-ws-')
    const store = new LarkBridgeStore(dataDir)
    const cliAuth = ensureCliAuthEndpoint(dataDir, 'http://127.0.0.1:0')
    const operatorAuth = ensureOperatorAuth(dataDir)

    store.upsertBot({
      id: 'bot-alpha',
      name: 'Alpha Bot',
      larkAppId: 'cli_demo_alpha',
      larkAppSecret: 'sec_demo_alpha',
      defaultWorkingDir: workDir,
      enabled: true,
    })
    store.upsertBot({
      id: 'bot-beta',
      name: 'Beta Bot',
      larkAppId: 'cli_demo_beta',
      larkAppSecret: 'sec_demo_beta',
      defaultWorkingDir: workDir,
      enabled: true,
    })

    const deletedIds: string[] = []
    const catalogEntries = [
      {
        id: 'sch-alpha-ended',
        title: 'Alpha Ended',
        prompt: 'done',
        kind: 'at',
        target: { kind: 'new', cwd: workDir },
        status: 'ended',
        createdAt: 1000,
        updatedAt: 1000,
        nextFireAt: null,
        lastFiredAt: 900,
        fireCount: 1,
        involvedSessionIds: [],
      },
      {
        id: 'sch-alpha-active',
        title: 'Alpha Active',
        prompt: 'running',
        kind: 'cron',
        target: { kind: 'new', cwd: workDir },
        status: 'active',
        createdAt: 1000,
        updatedAt: 1000,
        nextFireAt: 9999999999999,
        lastFiredAt: null,
        fireCount: 0,
        involvedSessionIds: [],
      },
      {
        id: 'sch-beta-ended',
        title: 'Beta Ended',
        prompt: 'done',
        kind: 'at',
        target: { kind: 'new', cwd: workDir },
        status: 'ended',
        createdAt: 1000,
        updatedAt: 1000,
        nextFireAt: null,
        lastFiredAt: 900,
        fireCount: 1,
        involvedSessionIds: [],
      },
      {
        id: 'sch-shared-ended',
        title: 'Shared Ended',
        prompt: 'done',
        kind: 'at',
        target: { kind: 'new', cwd: workDir },
        status: 'ended',
        createdAt: 1000,
        updatedAt: 1000,
        nextFireAt: null,
        lastFiredAt: 900,
        fireCount: 1,
        involvedSessionIds: [],
      },
    ]

    store.upsertScheduleBinding({
      scheduleId: 'sch-alpha-ended',
      enabled: true,
      targets: [{ botId: 'bot-alpha', chatId: 'oc_demo_chat' }],
      deliveryMode: 'chat',
      notifyOn: 'non_empty',
    })
    store.upsertScheduleBinding({
      scheduleId: 'sch-alpha-active',
      enabled: true,
      targets: [{ botId: 'bot-alpha', chatId: 'oc_demo_chat' }],
      deliveryMode: 'chat',
      notifyOn: 'non_empty',
    })
    store.upsertScheduleBinding({
      scheduleId: 'sch-beta-ended',
      enabled: true,
      targets: [{ botId: 'bot-beta', chatId: 'oc_demo_chat' }],
      deliveryMode: 'chat',
      notifyOn: 'non_empty',
    })
    store.upsertScheduleBinding({
      scheduleId: 'sch-shared-ended',
      enabled: true,
      targets: [
        { botId: 'bot-alpha', chatId: 'oc_demo_chat' },
        { botId: 'bot-beta', chatId: 'oc_demo_chat' },
      ],
      deliveryMode: 'chat',
      notifyOn: 'non_empty',
    })

    const fakeScheduleService = {
      catalog: vi.fn(async () => catalogEntries.filter((e) => !deletedIds.includes(e.id))),
      edit: vi.fn(async (input: { id: string; action: string }) => {
        if (input.action === 'delete') {
          deletedIds.push(input.id)
          return { id: input.id, deleted: true as const }
        }
        return { code: 'unsupported' }
      }),
      deleteInactive: vi.fn(async () => ({ deleted: 0 })),
    }

    const fakeCtx = {
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
      get: (key: string) => (key === 'schedule' ? fakeScheduleService : undefined),
    } as unknown as Context

    const notifier = new ScheduleNotifier({
      ctx: fakeCtx,
      store,
      workspaces: {} as WorkspaceGrouping,
      sendScheduleMessage: vi.fn(async () => {}),
    })

    const manager = {
      ctx: fakeCtx,
      store,
      cliAuth,
      operatorAuth,
      schedules: notifier,
    } as never

    const admitter: ConnectionAdmitter = {
      admit: () => ({ rejection: 401 }),
    }
    const handler = createLarkHttpHandler(fakeCtx, admitter, manager)
    const server = createServer((req, res) => {
      void handler(req, res)
    })
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
    const addr = server.address() as { port: number }
    const endpointFile = join(dataDir, 'cli-endpoint.json')
    writeFileSync(
      endpointFile,
      JSON.stringify({
        apiBaseUrl: `http://127.0.0.1:${addr.port}/api/workmate`,
        token: cliAuth.token,
      }),
      'utf8',
    )

    try {
      const res = await runCli(
        ['schedule', 'clear-ended', '--bot', 'bot-alpha', '--operator-token', operatorAuth.token],
        {
          WORKMATE_ENDPOINT_FILE: endpointFile,
        },
      )
      expect(res.exitCode, res.stderr).toBe(0)
      const parsed = JSON.parse(res.stdout) as { ok: boolean; deleted: number; botId: string }
      expect(parsed).toEqual({ ok: true, deleted: 1, botId: 'bot-alpha' })
      expect(deletedIds).toEqual(['sch-alpha-ended'])
      // Active Alpha schedule, Beta's ended schedule, and multi-bot shared ended schedule stay intact
      expect(store.getScheduleBinding('sch-alpha-active')).toBeDefined()
      expect(store.getScheduleBinding('sch-beta-ended')).toBeDefined()
      expect(store.getScheduleBinding('sch-shared-ended')).toBeDefined()
      expect(fakeScheduleService.deleteInactive).not.toHaveBeenCalled()
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
  })

  it('exits non-zero with --force guidance when `workmate silence` returns silenced: false', async () => {
    let forceSeen: boolean | undefined
    const srv = await startMockServer((req) => {
      if (req.url === '/api/workmate/agent/silence') {
        const body = (req.body ?? {}) as { force?: boolean }
        forceSeen = body.force
        if (!body.force) {
          return {
            body: {
              ok: true,
              silenced: false,
              code: 'pending_reply_not_delivered',
              message: '本轮存在待发送正文',
            },
          }
        }
        return { body: { ok: true, silenced: true } }
      }
      return { body: { ok: true } }
    })

    try {
      const refused = await runCli(['silence', '--reason', 'no_action'], {
        WORKMATE_ENDPOINT_FILE: srv.endpointFile,
      })
      expect(refused.exitCode).toBe(1)
      expect(JSON.parse(refused.stdout)).toMatchObject({ ok: true, silenced: false })
      expect(refused.stderr).toContain('--force')
      expect(refused.stderr).toContain('尚未发往飞书')
      expect(forceSeen).toBeFalsy()

      const forced = await runCli(['silence', '--force', '--reason', 'no_action'], {
        WORKMATE_ENDPOINT_FILE: srv.endpointFile,
      })
      expect(forced.exitCode).toBe(0)
      expect(JSON.parse(forced.stdout)).toMatchObject({ ok: true, silenced: true })
      expect(forceSeen).toBe(true)
    } finally {
      await srv.close()
    }
  })

  it('supports session list slimming (`sessions` alias, `--include-internal`) and `--compact` across high-frequency lists', async () => {
    const srv = await startMockServer((req) => {
      if (req.url.startsWith('/api/workmate/bindings')) {
        return {
          body: {
            ok: true,
            bindings: [
              {
                sessionId: 'sess-demo-1',
                botId: 'bot-alpha',
                chatId: 'oc_demo_chat',
                chatName: 'Demo Chat',
                chatType: 'group',
                topicTitle: 'Fix login race',
                lastActivityMs: 1700000000000,
              },
            ],
            dreamSessions: [{ sessionId: 'dream-1', botId: 'bot-alpha', status: 'completed' }],
            triageSessions: [{ sessionId: 'triage-1', botId: 'bot-alpha', chatId: 'oc_demo_chat' }],
            archivedSessionIds: [],
          },
        }
      }
      if (req.url.startsWith('/api/workmate/agent/history')) {
        return {
          body: {
            ok: true,
            messages: [
              {
                messageId: 'om_demo_1',
                senderName: 'Alice',
                senderType: 'user',
                createTimeMs: 1700000000000,
                text: 'Please check PR #42',
              },
            ],
          },
        }
      }
      if (req.url.startsWith('/api/workmate/reminders')) {
        return {
          body: {
            ok: true,
            reminders: [
              {
                id: 'rem-demo-1',
                title: 'Review release',
                status: 'scheduled',
                scheduledAtMs: 1700003600000,
                origin: { botId: 'bot-alpha', chatId: 'oc_demo_chat' },
              },
            ],
          },
        }
      }
      if (req.url.startsWith('/api/workmate/memory')) {
        return {
          body: {
            ok: true,
            total: 1,
            entries: [
              {
                id: 'mem-demo-1',
                type: 'feedback',
                scope: 'chat',
                pinned: true,
                title: 'Keep PRs small',
                content: 'Split large features into reviewable PRs.',
              },
            ],
          },
        }
      }
      if (req.url.startsWith('/api/workmate/observability')) {
        return {
          body: {
            ok: true,
            window: '24h',
            overview: {
              totals: { turns: 12, replies: 11, errors: 1, totalTokens: 54000 },
              latency: { p50Ms: 4200, p95Ms: 11800 },
            },
            technical: {
              storage: { dbBytes: 1048576, walBytes: 4096, schemaVersion: 32 },
            },
            byBot: [{ botId: 'bot-alpha', botName: 'Alpha', turns: 12, errors: 1, totalTokens: 54000 }],
          },
        }
      }
      return { body: { ok: true } }
    })

    try {
      const env = { WORKMATE_ENDPOINT_FILE: srv.endpointFile }

      // Default session list omits dreamSessions / triageSessions and exposes `sessions` alias
      const slimRes = await runCli(['session', 'list'], env)
      expect(slimRes.exitCode, slimRes.stderr).toBe(0)
      const slimJson = JSON.parse(slimRes.stdout) as Record<string, unknown>
      expect(Array.isArray(slimJson.sessions)).toBe(true)
      expect(slimJson.sessions).toEqual(slimJson.bindings)
      expect(slimJson.dreamCount).toBe(1)
      expect(slimJson.triageCount).toBe(1)
      expect(slimJson.dreamSessions).toBeUndefined()
      expect(slimJson.triageSessions).toBeUndefined()

      // `--include-internal` restores dreamSessions and triageSessions
      const fullRes = await runCli(['session', 'list', '--include-internal'], env)
      expect(fullRes.exitCode, fullRes.stderr).toBe(0)
      const fullJson = JSON.parse(fullRes.stdout) as Record<string, unknown>
      expect(Array.isArray(fullJson.dreamSessions)).toBe(true)
      expect(Array.isArray(fullJson.triageSessions)).toBe(true)

      // `--compact` renders concise non-JSON lines across all 5 list commands
      const compactSess = await runCli(['session', 'list', '--compact'], env)
      expect(compactSess.exitCode, compactSess.stderr).toBe(0)
      expect(compactSess.stdout).toContain('sess-demo-1')
      expect(compactSess.stdout).toContain('Fix login race')

      const compactHist = await runCli(['history', '--compact'], env)
      expect(compactHist.exitCode, compactHist.stderr).toBe(0)
      expect(compactHist.stdout).toContain('om_demo_1')
      expect(compactHist.stdout).toContain('Please check PR #42')

      const compactRem = await runCli(['reminder', 'list', '--compact'], env)
      expect(compactRem.exitCode, compactRem.stderr).toBe(0)
      expect(compactRem.stdout).toContain('rem-demo-1')
      expect(compactRem.stdout).toContain('Review release')

      const compactMemList = await runCli(['memory', 'list', '--compact'], env)
      expect(compactMemList.exitCode, compactMemList.stderr).toBe(0)
      expect(compactMemList.stdout).toContain('mem-demo-1')
      expect(compactMemList.stdout).toContain('Keep PRs small')

      const compactMemSearch = await runCli(['memory', 'search', 'PR', '--compact'], env)
      expect(compactMemSearch.exitCode, compactMemSearch.stderr).toBe(0)
      expect(compactMemSearch.stdout).toContain('mem-demo-1')

      const compactObs = await runCli(['ops', 'observability', '--compact'], env)
      expect(compactObs.exitCode, compactObs.stderr).toBe(0)
      expect(compactObs.stdout).toContain('24h')
      expect(compactObs.stdout).toContain('12')
    } finally {
      await srv.close()
    }
  })

  it.each([
    [undefined, undefined, 3_630_000], ['1', undefined, 35_000], ['5', undefined, 35_000],
    ['2700', undefined, 2_730_000], ['43200', undefined, 43_230_000], ['43201', undefined, 43_230_000],
    [undefined, 'approval', 630_000], ['43200', 'approval', 1_830_000],
    [undefined, 'plan-review', 630_000], ['43200', 'plan-review', 1_830_000],
  ] as const)('waits for ask --timeout %s with intent %s plus 30 seconds without retry', async (timeout, kind, httpMs) => {
    const apiRequest = vi.fn(async () => ({ status: 'answered' }))
    const questions = [{ id: 'q1', question: '继续？', ...(kind ? { intent: { kind, approve: '是', reject: '否' } } : {}) }]
    await handleAskCommand({
      positionals: ['ask'], sessionId: 's1', apiRequest, printJson: vi.fn(),
      flags: { timeout, ...(kind ? { 'questions-json': JSON.stringify(questions) } : { question: '继续？' }) },
    })
    expect(apiRequest).toHaveBeenCalledExactlyOnceWith(undefined, 'POST', '/agent/ask-user', {
      sessionId: 's1', questions, ...(timeout ? { timeoutMs: Number(timeout) * 1000 } : {}),
    }, undefined, { retryOnReload: false, timeoutMs: httpMs })
  })

  it('rejects invalid ask timeouts before sending', async () => {
    const apiRequest = vi.fn()
    for (const timeout of ['0', '-1', 'abc']) {
      await expect(handleAskCommand({ positionals: ['ask'], flags: { question: '继续？', timeout }, apiRequest }))
        .rejects.toThrow('--timeout 必须是大于 0 的秒数')
    }
    expect(apiRequest).not.toHaveBeenCalled()
  })

  it('supports `workmate ask --questions-file -` via stdin heredoc and `--required` single-question flag', async () => {
    const receivedBodies: unknown[] = []
    const srv = await startMockServer((req) => {
      if (req.method === 'POST' && req.url === '/api/workmate/agent/ask-user') {
        receivedBodies.push(req.body)
        const payload = req.body as { questions?: Array<{ id?: string }> }
        const firstId = payload.questions?.[0]?.id ?? 'q1'
        if (firstId === 'pending_case') {
          return { body: { ok: true, status: 'pending', questionId: 'ask_test', answers: [] } }
        }
        if (firstId === 'timeout_case') {
          return { body: { ok: true, status: 'timed_out', answers: [] } }
        }
        return {
          body: {
            ok: true,
            status: 'answered',
            answers: [{ id: firstId, selected: ['Staging'] }],
          },
        }
      }
      return { body: { ok: true } }
    })

    try {
      const env = { WORKMATE_ENDPOINT_FILE: srv.endpointFile }
      const multiQuestions = [
        {
          id: 'env',
          header: '环境',
          question: '目标环境？',
          required: true,
          options: [{ label: 'Staging' }, { label: 'Prod' }],
        },
        {
          id: 'checks',
          header: '验收项',
          question: '执行哪些检查？',
          multiSelect: true,
          options: [{ label: '单测' }, { label: 'E2E' }],
        },
      ]

      const stdinRes = await runCliWithStdin(
        ['ask', '--questions-file', '-'],
        env,
        JSON.stringify(multiQuestions),
      )
      expect(stdinRes.exitCode, stdinRes.stderr).toBe(0)
      expect(receivedBodies[0]).toEqual({ questions: multiQuestions })

      // Empty stdin fails cleanly before issuing HTTP request
      const emptyStdinRes = await runCliWithStdin(['ask', '--questions-file', '-'], env, '   \n')
      expect(emptyStdinRes.exitCode).not.toBe(0)
      expect(emptyStdinRes.stderr).toContain('--questions-file -')

      // Single-question mode with --required & --multi-select
      const singleRes = await runCli(
        [
          'ask',
          '--question',
          '需要开启哪些能力？',
          '--header',
          '能力开关',
          '--option',
          '单测::运行单元测试',
          '--option',
          'E2E',
          '--multi-select',
          '--required',
        ],
        env,
      )
      expect(singleRes.exitCode, singleRes.stderr).toBe(0)
      expect(receivedBodies[1]).toEqual({
        questions: [
          {
            id: 'q1',
            question: '需要开启哪些能力？',
            header: '能力开关',
            options: [
              { label: '单测', description: '运行单元测试' },
              { label: 'E2E' },
            ],
            multiSelect: true,
            required: true,
          },
        ],
      })

      const pending = await runCliWithStdin(
        ['ask', '--questions-file', '-', '--timeout', '5'], env,
        JSON.stringify([{ id: 'pending_case', question: '确认？' }]),
      )
      expect(pending.exitCode).toBe(3)
      expect(JSON.parse(pending.stdout)).toMatchObject({ status: 'pending', questionId: 'ask_test', answers: [] })

      // Terminal timeouts (e.g. approval) preserve exit code 2.
      const timeoutRes = await runCliWithStdin(
        ['ask', '--questions-file', '-'],
        env,
        JSON.stringify([{ id: 'timeout_case', question: '确认？' }]),
      )
      expect(timeoutRes.exitCode).toBe(2)
    } finally {
      await srv.close()
    }
  })
})
