import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import { renderQrSvgDataUrl } from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LarkBridgeManager } from '../src/bridge-manager.js'
import { ensureCliAuthEndpoint, ensureOperatorAuth } from '../src/cli-support.js'
import { createLarkHttpHandler, type ConnectionAdmitter } from '../src/http-api.js'
import type { ExecutingTurnContext } from '../src/inbound/turn-state-registry.js'
import { MemoryService } from '../src/memory-service.js'
import { RuntimeCatalog } from '../src/runtime-catalog.js'
import { LarkBridgeStore } from '../src/store.js'

const execFileAsync = promisify(execFile)
const here = fileURLToPath(new URL('.', import.meta.url))
const cliEntryPath = resolve(here, '../../cli/bin/workmate.mjs')

const tempDirs: string[] = []

function makeTempDir(prefix = 'workmate-admin-cli-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function buildTestHarness() {
  const dataDir = makeTempDir('workmate-data-')
  const workDir = makeTempDir('workmate-ws-')
  const store = new LarkBridgeStore(dataDir)
  const memory = new MemoryService(dataDir, store)
  const cliAuth = ensureCliAuthEndpoint(dataDir, 'http://127.0.0.1:3980')
  const operatorAuth = ensureOperatorAuth(dataDir)

  const fakeCtx = {
    logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
    get: () => undefined,
    llm: {
      listProviders: () => [{ id: 'demo', name: 'Demo' }],
      listModels: async () => [{ provider: 'demo', id: 'demo-fast', name: 'Demo Fast' }],
    },
    agents: { get: () => undefined },
  } as unknown as Context

  const runtimes = new RuntimeCatalog(fakeCtx)
  const executingTurns = new Map<string, ExecutingTurnContext>()
  const approvalCalls: Array<{ sessionId?: string; toolName: string; reason?: string }> = []
  let approvalOutcome: 'allowed-once' | 'rejected' | 'cancelled' = 'allowed-once'
  let concurrencyLimit: number | null = null

  store.upsertBot({
    id: 'ops-bot',
    name: 'Ops Assistant',
    larkAppId: 'cli_ops',
    larkAppSecret: 'sec_ops_secret',
    defaultWorkingDir: workDir,
    enabled: true,
    adminUsers: ['ou_admin'],
    adminCliControlEnabled: true,
  })
  store.upsertBot({
    id: 'regular-bot',
    name: 'Regular Assistant',
    larkAppId: 'cli_regular',
    larkAppSecret: 'sec_reg_secret',
    defaultWorkingDir: workDir,
    enabled: true,
    adminUsers: ['ou_admin'],
    adminCliControlEnabled: false,
  })
  store.upsertGroup({
    botId: 'ops-bot',
    chatId: 'oc_squad',
    chatName: 'Demo Dev Squad',
    enabled: true,
  })

  const qrSvg = renderQrSvgDataUrl('https://example.com/qr-login-test')
  const jobs = new Map<string, Record<string, unknown>>([
    [
      'job-qr-1',
      {
        jobId: 'job-qr-1',
        status: 'waiting_scan',
        stepMessage: '请扫码登录',
        qrSvgDataUrl: qrSvg,
        verificationUrl: 'https://example.com/qr-login-test',
      },
    ],
  ])

  const manager = {
    ctx: fakeCtx,
    store,
    memory,
    runtimes,
    cliAuth,
    operatorAuth,
    inbound: {
      getExecutingTurnContext: (sid: string) => executingTurns.get(sid),
    },
    resolveCliSessionIdentity: (raw?: string, ext?: string) => {
      const canonical = raw?.trim() || (ext?.trim() ? `mapped:${ext.trim()}` : undefined)
      return {
        ...(canonical ? { canonicalSessionId: canonical } : {}),
        provided: Boolean(raw?.trim() || ext?.trim()),
        unresolved: Boolean((raw?.trim() || ext?.trim()) && !canonical),
        rawSessionId: raw?.trim() || (ext?.trim() ? `ext:${ext.trim()}` : undefined),
      }
    },
    resolveAgentContext: (sid?: string) => {
      const turn = sid ? executingTurns.get(sid) : undefined
      return {
        bound: Boolean(turn),
        ...(turn ? { botId: turn.botId, chatId: turn.chatId, workingDir: turn.workingDir } : {}),
      }
    },
    agentRequestApproval: vi.fn(async (input: { sessionId?: string; toolName: string; reason?: string }) => {
      approvalCalls.push(input)
      return {
        outcome: approvalOutcome,
        approvalId: 'apr_test_1',
      }
    }),
    listBotStatuses: () => [
      {
        botId: 'ops-bot',
        larkAppId: 'cli_ops',
        name: 'Ops Assistant',
        enabled: true,
        connected: true,
        botOpenId: 'ou_bot_ops',
        activeBindings: 0,
      },
      {
        botId: 'regular-bot',
        larkAppId: 'cli_regular',
        name: 'Regular Assistant',
        enabled: true,
        connected: true,
        botOpenId: 'ou_bot_reg',
        activeBindings: 0,
      },
    ],
    hydrateAllowedUserProfiles: vi.fn(async () => []),
    hydrateAdminUserProfiles: vi.fn(async () => []),
    hydrateSubstituteSenderProfiles: vi.fn(async () => []),
    ensureBotProfileHydrated: vi.fn(async () => {}),
    ensureDefaultCreatorAdmin: vi.fn(async () => {}),
    syncBot: vi.fn(async () => {}),
    syncBotProfile: vi.fn(async () => ({ name: 'Ops Assistant', description: 'Synced' })),
    syncJoinedChats: vi.fn(async () => []),
    syncGroupWorkspace: vi.fn(async () => {}),
    cancelDisabledTurns: vi.fn(() => 0),
    sweepIdleBindings: vi.fn(async () => 2),
    unbindRoute: vi.fn(async () => true),
    listArchivedSessionIds: () => [],
    sessionWebUrl: (sid: string) => `http://127.0.0.1:3980/session/${sid}`,
    getRuntimeConcurrencyConfig: () => ({
      defaultLimit: 4,
      overrides: concurrencyLimit !== null ? { codex: concurrencyLimit } : {},
      activeCounts: {},
    }),
    setRuntimeConcurrencyLimit: vi.fn((input: { runtimeId: string; maxConcurrent: number | null }) => {
      concurrencyLimit = input.maxConcurrent
      return {
        runtimeKey: input.runtimeId,
        concurrency: {
          defaultLimit: 4,
          overrides: concurrencyLimit !== null ? { [input.runtimeId]: concurrencyLimit } : {},
          activeCounts: {},
        },
      }
    }),
    getDiagnostics: () => ({ ok: true, alerts: [] }),
    clearSplitBrainAlert: vi.fn(() => true),
    getObservability: vi.fn(async () => ({ window: '24h', summary: { totalTurns: 3 } })),
    getPeerCollabObservability: vi.fn(() => ({ window: '24h', counts: { handoff: 1 }, events: [] })),
    issueConsoleLoginLink: vi.fn(() => ({
      url: 'http://127.0.0.1:3980/api/workmate/console-login?code=demo',
      expiresAtMs: Date.now() + 120_000,
    })),
    generatePrompt: vi.fn(async (input: { kind: string; description: string }) => ({
      name: input.kind === 'role' ? 'Demo Role' : 'Demo Listener',
      systemPrompt: `Generated for: ${input.description}`,
      prompt: `Generated listener for: ${input.description}`,
    })),
    platform: {
      inspectOpenPlatformSession: vi.fn(async () => ({
        authenticated: true,
        source: 'local_cache',
        identity: { userId: 'u_demo', userName: 'Alex', tenantId: 't_1', tenantName: 'Demo' },
      })),
      listUserAuthStatuses: vi.fn(() => []),
      listOpenPlatformApps: vi.fn(async () => ({
        authenticated: true,
        apps: [
          {
            appId: 'cli_ops',
            name: 'Ops Assistant',
            description: '',
            hasBotAbility: true,
            abilities: ['bot'],
            appStatus: 1,
          },
        ],
      })),
      getJob: (jobId: string) => jobs.get(jobId),
      syncBotBaseInfo: vi.fn(async () => ({ synced: true, skipped: true })),
      uploadAndSyncBotAvatar: vi.fn(async (_appId: string, bytes: Uint8Array) => {
        if (bytes.byteLength < 8 || bytes[0] !== 0x89 || bytes[1] !== 0x50) {
          return { synced: false, message: '仅支持 PNG、JPEG 或 WebP 格式的头像图片' }
        }
        return { synced: true, avatarUrl: 'https://example.com/uploaded-avatar.png' }
      }),
    },
    peerCollab: {
      listGroupCollabCandidates: vi.fn(async () => [
        {
          openId: 'ou_bot_reg',
          name: 'Regular Assistant',
          localBotId: 'regular-bot',
          larkAppId: 'cli_regular',
          isLocal: true,
          connected: true,
          defaultRoleSummary: 'Builder',
        },
      ]),
      syncLocalPeerGroupConfigs: vi.fn(async () => ['regular-bot']),
    },
    approvals: {
      listPending: () => [],
      listRecent: () => [],
      decideFromOwnerWeb: vi.fn(() => ({ ok: true })),
    },
    questions: {
      listPending: () => [],
      listRecent: () => [],
      answerFromOwnerWeb: vi.fn(() => ({ ok: true })),
    },
    reminders: {
      approve: vi.fn(async () => ({ id: 'rem-1' })),
    },
    schedules: {
      listViews: vi.fn(async () => ({ available: true, schedules: [] })),
      deleteInactive: vi.fn(async () => ({ ok: true, deleted: 1 })),
      getHistory: vi.fn(async () => ({ ok: true, page: { items: [], hasMore: false } })),
      createAndBind: vi.fn(async (input: { title: string }) => ({
        entry: { id: 'sched-1', title: input.title },
      })),
      updateSchedule: vi.fn(async (id: string) => ({ ok: true, entry: { id }, ruleSummary: 'daily' })),
      deleteSchedule: vi.fn(async (id: string) => ({ ok: true, id, deleted: true })),
      refreshScheduleContextCache: vi.fn(async () => {}),
      runNow: vi.fn(async () => ({ ok: true })),
    },
    sessionViewer: {
      invalidateAccess: vi.fn(),
    },
    recordApiTiming: vi.fn(),
  } as unknown as LarkBridgeManager

  const connection: ConnectionAdmitter = {
    admit: () => ({ rejection: 401 }),
  }

  const handler = createLarkHttpHandler(fakeCtx, connection, manager)

  return {
    dataDir,
    workDir,
    store,
    memory,
    cliAuth,
    operatorAuth,
    executingTurns,
    approvalCalls,
    setApprovalOutcome: (next: 'allowed-once' | 'rejected' | 'cancelled') => {
      approvalOutcome = next
    },
    manager,
    handler,
  }
}

async function startServer(handler: ReturnType<typeof createLarkHttpHandler>) {
  const server = createServer((req, res) => {
    void handler(req, res)
  })
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const addr = server.address() as { port: number }
  return {
    apiBaseUrl: `http://127.0.0.1:${addr.port}/api/workmate`,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  }
}

describe('full console CLI & tiered Admin CLI Guard', () => {
  it('enforces bot opt-in switch, human admin identity, batch anti-piggyback, trigger provenance, privilege escalation guard, and destructive approval', async () => {
    const h = buildTestHarness()
    const srv = await startServer(h.handler)

    try {
      const callApi = async (
        method: string,
        path: string,
        headers: Record<string, string>,
        body?: unknown,
      ) => {
        const res = await fetch(`${srv.apiBaseUrl}${path}`, {
          method,
          headers: {
            ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
            ...headers,
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        })
        return { status: res.status, json: (await res.json()) as Record<string, unknown> }
      }

      const cliBase = { authorization: `Bearer ${h.cliAuth.token}` }

      // 1. Regular bot with adminCliControlEnabled=false is denied even for human admin mention
      h.executingTurns.set('sess-reg', {
        botId: 'regular-bot',
        larkAppId: 'cli_regular',
        chatId: 'oc_squad',
        chatType: 'group',
        trigger: 'mention',
        senderOpenId: 'ou_admin',
        senderType: 'user',
        batchAllHuman: true,
        batchSenderOpenIds: ['ou_admin'],
        routeKey: 'cli_regular:oc_squad:om_1',
        messageId: 'om_1',
        replyMode: 'new-topic',
        replyInThread: true,
      })
      const disabledRes = await callApi(
        'PUT',
        '/groups/regular-bot/oc_squad',
        { ...cliBase, 'x-workmate-session-id': 'sess-reg' },
        { enabled: true },
      )
      expect(disabledRes.status).toBe(403)
      expect(disabledRes.json.code).toBe('admin_cli_control_disabled')

      // 2. Even if an Agent tries to attach x-workmate-operator alongside x-workmate-session-id,
      //    server still treats it as a session call and blocks it!
      const smuggledOp = await callApi(
        'PUT',
        '/groups/regular-bot/oc_squad',
        {
          ...cliBase,
          'x-workmate-operator': h.operatorAuth.token,
          'x-workmate-session-id': 'sess-reg',
        },
        { enabled: true },
      )
      expect(smuggledOp.status).toBe(403)
      expect(smuggledOp.json.code).toBe('admin_cli_control_disabled')

      // 3. Opted-in ops-bot + non-admin human sender -> 403 admin_cli_not_admin
      h.executingTurns.set('sess-non-admin', {
        botId: 'ops-bot',
        larkAppId: 'cli_ops',
        chatId: 'oc_squad',
        chatType: 'group',
        trigger: 'mention',
        senderOpenId: 'ou_member',
        senderType: 'user',
        batchAllHuman: true,
        batchSenderOpenIds: ['ou_member'],
        routeKey: 'cli_ops:oc_squad:om_2',
        messageId: 'om_2',
        replyMode: 'new-topic',
        replyInThread: true,
      })
      const nonAdminRes = await callApi(
        'PUT',
        '/groups/ops-bot/oc_squad',
        { ...cliBase, 'x-workmate-session-id': 'sess-non-admin' },
        { enabled: false },
      )
      expect(nonAdminRes.status).toBe(403)
      expect(nonAdminRes.json.code).toBe('admin_cli_not_admin')

      // 4. Coalesced batch containing a non-admin message + admin message -> 403 anti-piggyback
      h.executingTurns.set('sess-mixed-batch', {
        botId: 'ops-bot',
        larkAppId: 'cli_ops',
        chatId: 'oc_squad',
        chatType: 'group',
        trigger: 'active-thread',
        senderOpenId: 'ou_admin',
        senderType: 'user',
        batchAllHuman: true,
        batchSenderOpenIds: ['ou_member', 'ou_admin'],
        routeKey: 'cli_ops:oc_squad:om_3',
        messageId: 'om_3',
        replyMode: 'new-topic',
        replyInThread: true,
      })
      const mixedBatchRes = await callApi(
        'PUT',
        '/groups/ops-bot/oc_squad',
        { ...cliBase, 'x-workmate-session-id': 'sess-mixed-batch' },
        { enabled: false },
      )
      expect(mixedBatchRes.status).toBe(403)
      expect(mixedBatchRes.json.code).toBe('admin_cli_not_admin')

      // 5. Passive listener or peer-collab trigger from admin -> 403 admin_cli_trigger_forbidden
      for (const forbiddenTrigger of ['listener', 'substitute', 'peer-collab', 'peer-ask'] as const) {
        const sid = `sess-${forbiddenTrigger}`
        h.executingTurns.set(sid, {
          botId: 'ops-bot',
          larkAppId: 'cli_ops',
          chatId: 'oc_squad',
          chatType: 'group',
          trigger: forbiddenTrigger,
          senderOpenId: 'ou_admin',
          senderType: 'user',
          batchAllHuman: true,
          batchSenderOpenIds: ['ou_admin'],
          routeKey: `cli_ops:oc_squad:${sid}`,
          messageId: `om_${sid}`,
          replyMode: 'new-topic',
          replyInThread: true,
        })
        const res = await callApi(
          'PUT',
          '/groups/ops-bot/oc_squad',
          { ...cliBase, 'x-workmate-session-id': sid },
          { enabled: false },
        )
        expect(res.status, forbiddenTrigger).toBe(403)
        expect(res.json.code, forbiddenTrigger).toBe('admin_cli_trigger_forbidden')
      }

      // 6. Authorized Admin CLI session (ops-bot + human admin + mention trigger)
      h.executingTurns.set('sess-admin-ok', {
        botId: 'ops-bot',
        larkAppId: 'cli_ops',
        chatId: 'oc_squad',
        chatType: 'group',
        trigger: 'mention',
        senderOpenId: 'ou_admin',
        senderType: 'user',
        batchAllHuman: true,
        batchSenderOpenIds: ['ou_admin'],
        routeKey: 'cli_ops:oc_squad:om_ok',
        messageId: 'om_ok',
        replyMode: 'new-topic',
        replyInThread: true,
      })
      const adminSessionHeaders = { ...cliBase, 'x-workmate-session-id': 'sess-admin-ok' }

      // 6a. Create/update console config succeeds directly
      const groupUpdate = await callApi('PUT', '/groups/ops-bot/oc_squad', adminSessionHeaders, {
        botId: 'ops-bot',
        chatId: 'oc_squad',
        enabled: true,
        replyMode: 'new-topic',
        sessionMode: 'thread',
      })
      expect(groupUpdate.status).toBe(200)

      // 6b. Privilege escalation: trying to enable adminCliControlEnabled or alter adminUsers -> 403
      const escalateCreate = await callApi('POST', '/bots', adminSessionHeaders, {
        id: 'evil-bot',
        name: 'Evil',
        larkAppId: 'cli_evil',
        larkAppSecret: 'sec_evil',
        defaultWorkingDir: h.workDir,
        adminCliControlEnabled: true,
      })
      expect(escalateCreate.status).toBe(403)
      expect(escalateCreate.json.code).toBe('admin_cli_privilege_escalation_forbidden')

      const escalateUpdateSwitch = await callApi('PUT', '/bots/regular-bot', adminSessionHeaders, {
        ...h.store.getBot('regular-bot'),
        larkAppSecret: '',
        adminCliControlEnabled: true,
      })
      expect(escalateUpdateSwitch.status).toBe(403)
      expect(escalateUpdateSwitch.json.code).toBe('admin_cli_privilege_escalation_forbidden')

      const escalateUpdateAdmins = await callApi('PUT', '/bots/regular-bot', adminSessionHeaders, {
        ...h.store.getBot('regular-bot'),
        larkAppSecret: '',
        adminUsers: ['ou_admin', 'ou_attacker'],
      })
      expect(escalateUpdateAdmins.status).toBe(403)
      expect(escalateUpdateAdmins.json.code).toBe('admin_cli_privilege_escalation_forbidden')

      // Normal read-modify-write preserving existing adminUsers & adminCliControlEnabled succeeds!
      const safeBotUpdate = await callApi('PUT', '/bots/regular-bot', adminSessionHeaders, {
        ...h.store.getBot('regular-bot'),
        larkAppSecret: '',
        name: 'Regular Renamed',
      })
      expect(safeBotUpdate.status).toBe(200)
      expect(h.store.getBot('regular-bot')?.name).toBe('Regular Renamed')

      // 6c. Strictly forbidden routes remain 403 even for authorized Admin CLI sessions
      const selfApprove = await callApi('POST', '/approvals/a1/decide', adminSessionHeaders, {
        decision: 'allow_once',
      })
      expect(selfApprove.status).toBe(403)
      const selfAnswer = await callApi('POST', '/questions/q1/answer', adminSessionHeaders, {
        skip: true,
      })
      expect(selfAnswer.status).toBe(403)
      const selfRemApprove = await callApi('POST', '/reminders/r1/approve', adminSessionHeaders)
      expect(selfRemApprove.status).toBe(403)
      const consoleLogin = await callApi('POST', '/console-login/issue', adminSessionHeaders, {})
      expect(consoleLogin.status).toBe(403)
      const consoleLoginWithOp = await callApi(
        'POST',
        '/console-login/issue',
        { ...adminSessionHeaders, 'x-workmate-operator': h.operatorAuth.token },
        {},
      )
      expect(consoleLoginWithOp.status).toBe(403)

      // 6d. Destructive ops require live Feishu admin approval card
      h.setApprovalOutcome('rejected')
      const deleteRejected = await callApi('DELETE', '/bots/regular-bot', adminSessionHeaders)
      expect(deleteRejected.status).toBe(403)
      expect(deleteRejected.json.code).toBe('admin_cli_approval_denied')
      expect(h.store.getBot('regular-bot')).toBeDefined()

      h.setApprovalOutcome('allowed-once')
      const deleteApproved = await callApi('DELETE', '/bots/regular-bot', adminSessionHeaders)
      expect(deleteApproved.status).toBe(200)
      expect(h.store.getBot('regular-bot')).toBeUndefined()
      expect(h.approvalCalls.some((c) => c.toolName === 'console-admin:delete-bot')).toBe(true)
    } finally {
      await srv.close()
    }
  })

  it('executes full console CLI subcommands end-to-end in host terminal and agent session modes', async () => {
    const h = buildTestHarness()
    const srv = await startServer(h.handler)

    try {
      const runCli = async (args: string[], extraEnv: Record<string, string | undefined> = {}) => {
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          WORKMATE_API_URL: srv.apiBaseUrl,
          WORKMATE_CLI_TOKEN: h.cliAuth.token,
          WORKMATE_OPERATOR_TOKEN: h.operatorAuth.token,
          WORKMATE_DATA_DIR: h.dataDir,
          DSH_SESSION_ID: '',
          DSH_IN_AGENT_SESSION: '',
          ANTIGRAVITY_CONVERSATION_ID: '',
          CLAUDE_SESSION_ID: '',
          CODEX_THREAD_ID: '',
        }
        for (const [k, v] of Object.entries(extraEnv)) {
          if (v === undefined) delete env[k]
          else env[k] = v
        }
        const { stdout } = await execFileAsync(process.execPath, [cliEntryPath, ...args], {
          env,
          encoding: 'utf8',
        })
        return stdout
      }

      // 1. Offline help works for all new domains without requiring a server
      await Promise.all(
        ['bot', 'group', 'auth', 'runtime', 'session', 'ops', 'template', 'prompt'].map(
          async (domain) => {
            const helpOut = await runCli([domain, '--help'], {
              WORKMATE_API_URL: '',
              WORKMATE_CLI_TOKEN: '',
            })
            expect(helpOut).toContain(`workmate ${domain}`)
          },
        ),
      )

      // 2. Host terminal: bot create (--dry-run redacts secret, then real create via --secret-env), get, update (deep merge), disable/enable, delete
      const dryCreate = JSON.parse(
        await runCli(
          [
            'bot',
            'create',
            '--id',
            'squad-builder',
            '--name',
            'Squad Builder',
            '--app-id',
            'cli_builder',
            '--secret-env',
            'TEST_BOT_SECRET',
            '--cwd',
            h.workDir,
            '--dry-run',
          ],
          { TEST_BOT_SECRET: 'sec_super_secret_value' },
        ),
      ) as { ok: boolean; dryRun: boolean; payload: { larkAppSecret: string } }
      expect(dryCreate.ok).toBe(true)
      expect(dryCreate.dryRun).toBe(true)
      expect(dryCreate.payload.larkAppSecret).toBe('***')

      const created = JSON.parse(
        await runCli(
          [
            'bot',
            'create',
            '--id',
            'squad-builder',
            '--name',
            'Squad Builder',
            '--app-id',
            'cli_builder',
            '--secret-env',
            'TEST_BOT_SECRET',
            '--cwd',
            h.workDir,
            '--reply-mode',
            'new-topic',
            '--trigger-mode',
            'mention_only',
          ],
          { TEST_BOT_SECRET: 'sec_super_secret_value' },
        ),
      ) as { ok: boolean; bot: { id: string; larkAppSecret?: string; mentionTriggerMode: string } }
      expect(created.ok).toBe(true)
      expect(created.bot.id).toBe('squad-builder')
      expect(created.bot.larkAppSecret).toBeUndefined()
      expect(created.bot.mentionTriggerMode).toBe('mention_only')

      // Read-modify-write update preserves secret & merges role + nested patch
      const updatedBot = JSON.parse(
        await runCli([
          'bot',
          'update',
          'squad-builder',
          '--role-name',
          'Builder',
          '--role-prompt',
          'Implement features cleanly.',
          '--patch-json',
          JSON.stringify({ experimental: { proactive: { branchPrefix: 'feat/' } } }),
        ]),
      ) as {
        ok: boolean
        bot: {
          role: { enabled: boolean; name: string; systemPrompt: string }
          experimental: { proactive: { branchPrefix: string } }
        }
      }
      expect(updatedBot.ok).toBe(true)
      expect(updatedBot.bot.role).toMatchObject({
        enabled: true,
        name: 'Builder',
        systemPrompt: 'Implement features cleanly.',
      })
      expect(updatedBot.bot.experimental.proactive.branchPrefix).toBe('feat/')
      expect(h.store.getBot('squad-builder')?.larkAppSecret).toBe('sec_super_secret_value')

      // Idempotent disable / enable
      const dis1 = JSON.parse(await runCli(['bot', 'disable', 'squad-builder'])) as {
        ok: boolean
        bot: { enabled: boolean }
      }
      expect(dis1.bot.enabled).toBe(false)
      const dis2 = JSON.parse(await runCli(['bot', 'disable', 'squad-builder'])) as {
        ok: boolean
        unchanged: boolean
      }
      expect(dis2.unchanged).toBe(true)

      // 3. Group update with listener + collab peer resolution + sync-local-peers
      const groupUpdated = JSON.parse(
        await runCli([
          'group',
          'update',
          'ops-bot',
          'oc_squad',
          '--enable',
          '--cwd',
          h.workDir,
          '--reply-mode',
          'new-topic',
          '--session-mode',
          'thread',
          '--trigger-mode',
          'mention_and_active_thread',
          '--listener-on',
          '--listener-scope',
          'top_level',
          '--listener-mention-filter',
          'exclude_peer',
          '--listener-sender-types',
          'user',
          '--listener-prompt',
          'Listen for tasks',
          '--collab-on',
          '--collab-max-hops',
          '6',
          '--collab-coordinator',
          'self',
          '--collab-peer',
          'regular-bot::代码开发',
          '--sync-local-peers',
        ]),
      ) as {
        ok: boolean
        group: {
          workingDir: string
          listener: { enabled: boolean; mentionFilter: string; prompt: string }
          collab: {
            enabled: boolean
            maxHops: number
            coordinatorOpenId: string
            peers: Array<{ openId: string; roleSummary: string }>
          }
        }
        syncedLocalBotIds?: string[]
      }
      expect(groupUpdated.ok).toBe(true)
      expect(groupUpdated.group.workingDir).toBe(h.workDir)
      expect(groupUpdated.group.listener).toMatchObject({
        enabled: true,
        mentionFilter: 'exclude_peer',
        prompt: 'Listen for tasks',
      })
      expect(groupUpdated.group.collab).toMatchObject({
        enabled: true,
        maxHops: 6,
        coordinatorOpenId: 'ou_bot_ops',
      })
      expect(groupUpdated.group.collab.peers).toEqual([
        expect.objectContaining({
          openId: 'ou_bot_reg',
          localBotId: 'regular-bot',
          roleSummary: '代码开发',
        }),
      ])
      expect(groupUpdated.syncedLocalBotIds).toEqual(['regular-bot'])

      // 4. Auth job QR PNG export + bot set-avatar CLI round trip
      const qrPath = join(h.workDir, 'test-qr.png')
      const authJob = JSON.parse(
        await runCli(['auth', 'job', 'job-qr-1', '--qr-out', qrPath]),
      ) as { ok: boolean; qrPath: string }
      expect(authJob.ok).toBe(true)
      expect(authJob.qrPath).toBe(qrPath)
      const pngBytes = readFileSync(qrPath)
      expect(pngBytes.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]))

      const setAvatarRes = JSON.parse(
        await runCli(['bot', 'set-avatar', 'squad-builder', '--file', qrPath]),
      ) as { ok: boolean; avatarUrl: string; bot: { avatarUrl: string } }
      expect(setAvatarRes.ok).toBe(true)
      expect(setAvatarRes.avatarUrl).toBe('https://example.com/uploaded-avatar.png')
      expect(h.store.getBot('squad-builder')?.avatarUrl).toBe(
        'https://example.com/uploaded-avatar.png',
      )

      // 5. Runtime concurrency, session sweep, template list/reset, prompt generate, ops endpoints
      const concRes = JSON.parse(
        await runCli(['runtime', 'concurrency', 'set', '--runtime', 'codex', '--max', '6']),
      ) as { ok: boolean; concurrency: { overrides: Record<string, number> } }
      expect(concRes.ok).toBe(true)
      expect(concRes.concurrency.overrides.codex).toBe(6)

      const sweepRes = JSON.parse(await runCli(['session', 'sweep'])) as {
        ok: boolean
        archivedCount: number
      }
      expect(sweepRes).toMatchObject({ ok: true, archivedCount: 2 })

      const promptRes = JSON.parse(
        await runCli(['prompt', 'generate', '--kind', 'role', '--desc', 'Code reviewer']),
      ) as { ok: boolean; name: string }
      expect(promptRes.ok).toBe(true)
      expect(promptRes.name).toBe('Demo Role')

      const opsDiag = JSON.parse(await runCli(['ops', 'diagnostics'])) as { ok: boolean }
      expect(opsDiag.ok).toBe(true)

      const opsLogin = JSON.parse(await runCli(['ops', 'console-login'])) as {
        ok: boolean
        url: string
      }
      expect(opsLogin.ok).toBe(true)
      expect(opsLogin.url).toContain('console-login')

      // 6. Memory facets, update, and hard delete from host terminal
      const mem = h.memory.upsert({
        botId: 'ops-bot',
        scope: 'bot',
        type: 'project',
        title: 'CLI test memory',
        content: 'Initial body',
      })
      const facets = JSON.parse(await runCli(['memory', 'facets', '--bot', 'ops-bot'])) as {
        ok: boolean
      }
      expect(facets.ok).toBe(true)
      const memUpd = JSON.parse(
        await runCli(['memory', 'update', mem.entry.id, '--title', 'Updated title', '--pin']),
      ) as { ok: boolean; entry: { title: string; pinned: boolean } }
      expect(memUpd.entry.title).toBe('Updated title')
      expect(memUpd.entry.pinned).toBe(true)
      const memHardDel = JSON.parse(await runCli(['memory', 'delete', mem.entry.id, '--hard'])) as {
        ok: boolean
        deleted: boolean
      }
      expect(memHardDel.deleted).toBe(true)

      // 7. Delete created bot from host terminal (no Feishu approval card required)
      const delBot = JSON.parse(await runCli(['bot', 'delete', 'squad-builder'])) as { ok: boolean }
      expect(delBot.ok).toBe(true)
      expect(h.store.getBot('squad-builder')).toBeUndefined()

      // 8. Inside an Agent session (DSH_SESSION_ID set), CLI refuses to attach operator-token
      //    so regular-bot (adminCliControlEnabled=false) is rejected by server Admin CLI Guard
      h.executingTurns.set('sess-agent-deny', {
        botId: 'regular-bot',
        larkAppId: 'cli_regular',
        chatId: 'oc_squad',
        chatType: 'group',
        trigger: 'mention',
        senderOpenId: 'ou_admin',
        senderType: 'user',
        batchAllHuman: true,
        batchSenderOpenIds: ['ou_admin'],
        routeKey: 'cli_regular:oc_squad:om_cli',
        messageId: 'om_cli',
        replyMode: 'new-topic',
        replyInThread: true,
      })
      await expect(
        runCli(['session', 'sweep'], { DSH_SESSION_ID: 'sess-agent-deny' }),
      ).rejects.toThrow(/允许管理员通过 CLI 管理控制台/)

      // And ops console-login is blocked inside Agent session
      await expect(
        runCli(['ops', 'console-login'], { DSH_SESSION_ID: 'sess-agent-deny' }),
      ).rejects.toThrow(/仅允许在宿主机终端执行/)
    } finally {
      await srv.close()
    }
  }, 30_000)
})
