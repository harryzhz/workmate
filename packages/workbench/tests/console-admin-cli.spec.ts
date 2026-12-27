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
import { SessionIdentityError } from '../src/agent-tool-facade.js'
import { ensureCliAuthEndpoint, ensureOperatorAuth } from '../src/cli-support.js'
import { createLarkHttpHandler, type ConnectionAdmitter } from '../src/http-api.js'
import type { ExecutingTurnContext } from '../src/inbound/turn-state-registry.js'
import { MemoryService } from '../src/memory-service.js'
import { RuntimeCatalog } from '../src/runtime-catalog.js'
import { LarkBridgeStore } from '../src/store.js'
import { loopbackCliEnv } from './loopback-cli-env.js'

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
  let approvalMeta: { grantScope?: 'once' | 'session'; autoApproved?: boolean } = {}
  let concurrencyLimit: number | null = null
  let pendingApprovals: Array<{ id: string; sessionId: string; toolName: string }> = []
  let pendingQuestions: Array<{ id: string; sessionId: string }> = []
  const identityTools = new Map<string, Record<string, unknown>>([
    ['simple-cli', { name: 'simple-cli', enabled: true, mode: 'isolated-home' }],
  ])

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
        ...approvalMeta,
      }
    }),
    startAutoCreateBot: vi.fn(async (rawBody: Record<string, unknown>) => ({
      jobId: 'job-auto-1',
      status: 'working',
      stepMessage: 'creating',
      received: rawBody,
    })),
    importExistingOpenPlatformBot: vi.fn(async (rawBody: Record<string, unknown>) => ({
      bot: store.upsertBot({
        id: 'imported-bot-1',
        name: 'Imported Bot',
        larkAppId: String(rawBody.larkAppId ?? 'cli_imported'),
        larkAppSecret: 'sec_imported',
        defaultWorkingDir: workDir,
        adminCliControlEnabled: rawBody.adminCliControlEnabled !== false,
      }),
    })),
    collabTeams: {
      startCreateTeam: vi.fn(async (input: Record<string, unknown>) => ({
        jobId: 'team-job-1',
        status: 'running',
        teamName: String(input.teamName ?? 'Demo Team'),
        received: input,
      })),
    },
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
      listPending: () => pendingApprovals,
      listRecent: () => [],
      decideFromOwnerWeb: vi.fn((id: string, decision: string, operatorLabel?: string) => ({
        ok: true,
        item: { id, decision, operatorLabel },
      })),
    },
    questions: {
      listPending: () => pendingQuestions,
      listRecent: () => [],
      answerFromOwnerWeb: vi.fn((id: string, payload: unknown, operatorLabel?: string) => ({
        ok: true,
        item: { id, payload, operatorLabel },
      })),
    },
    reminders: {
      create: vi.fn(async (input: Record<string, unknown>) => ({ id: 'rem-created-1', ...input })),
      update: vi.fn((id: string, input: Record<string, unknown>) => ({ id, ...input })),
      approve: vi.fn(async (id: string) => ({ id, status: 'pending' })),
      cancel: vi.fn(async (id: string) => ({ id, status: 'cancelled' })),
      runNow: vi.fn(async (id: string) => ({ id, status: 'done' })),
      triggerNow: vi.fn(async (id: string) => ({ id, status: 'pending' })),
    },
    assertCliReminderScope: vi.fn(() => {
      throw new SessionIdentityError(
        'cross_scope_reminder_forbidden',
        '当前会话禁止跨范围操作其他会话的提醒事项',
        403,
      )
    }),
    agentCreateSchedule: vi.fn(async (input: Record<string, unknown>) => ({
      entry: { id: 'sched-agent-1', title: input.title },
      received: input,
    })),
    agentUpdateSchedule: vi.fn(async (id: string, input: Record<string, unknown>, opts?: unknown) => ({
      ok: true,
      entry: { id, ...input },
      opts,
    })),
    agentDeleteSchedule: vi.fn(async (id: string, opts?: unknown) => ({
      ok: true,
      id,
      deleted: true,
      opts,
    })),
    getLifecycleStatus: () => ({ phase: 'running', draining: false, drained: true }),
    beginDrain: vi.fn(async () => ({ phase: 'draining', draining: true, drained: true })),
    waitForDrain: vi.fn(async () => ({ phase: 'draining', draining: true, drained: true })),
    cancelDrain: vi.fn(async () => ({ phase: 'running', draining: false, drained: false })),
    pluginUpdater: {
      getOverview: vi.fn(async () => ({ ok: true, plugins: [] })),
      getOperation: vi.fn(() => ({ id: 'op-1', status: 'succeeded' })),
      startUpdate: vi.fn(async (input: Record<string, unknown>) => ({
        id: 'op-1',
        status: 'draining',
        ...input,
      })),
      forceActiveDrain: vi.fn((operationId?: string) => ({
        forced: true,
        operationId: operationId ?? 'op-1',
      })),
    },
    identity: {
      shimsDir: join(dataDir, 'shims'),
      identitiesRoot: join(dataDir, 'identities'),
      pluginsRoot: join(dataDir, 'identity-plugins'),
      getConfig: () => ({ enabled: true, tools: [...identityTools.values()] }),
      updateConfig: vi.fn((patch: { tools?: Array<Record<string, unknown>> }) => {
        if (Array.isArray(patch.tools)) {
          identityTools.clear()
          for (const t of patch.tools) {
            if (typeof t.name === 'string') identityTools.set(t.name, t)
          }
        }
        return { enabled: true, tools: [...identityTools.values()] }
      }),
      upsertTool: vi.fn((tool: Record<string, unknown>) => {
        identityTools.set(String(tool.name), tool)
        return tool
      }),
      deleteTool: vi.fn((name: string) => identityTools.delete(name)),
      findMember: vi.fn(() => undefined),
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
    setApprovalOutcome: (
      next: 'allowed-once' | 'rejected' | 'cancelled',
      meta: { grantScope?: 'once' | 'session'; autoApproved?: boolean } = {},
    ) => {
      approvalOutcome = next
      approvalMeta = meta
    },
    setPendingApprovals: (next: Array<{ id: string; sessionId: string; toolName: string }>) => {
      pendingApprovals = next
    },
    setPendingQuestions: (next: Array<{ id: string; sessionId: string }>) => {
      pendingQuestions = next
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

      // 6b. 1A approval cards replace 403 deadlocks on bot permission fields & executable identity plugins
      h.setApprovalOutcome('rejected')
      const createDenied = await callApi('POST', '/bots', adminSessionHeaders, {
        id: 'priv-bot',
        name: 'Priv Bot',
        larkAppId: 'cli_priv',
        larkAppSecret: 'sec_priv',
        defaultWorkingDir: h.workDir,
        adminCliControlEnabled: true,
      })
      expect(createDenied.status).toBe(403)
      expect(createDenied.json.code).toBe('admin_cli_approval_denied')
      expect(h.store.getBot('priv-bot')).toBeUndefined()

      h.setApprovalOutcome('allowed-once')
      const createApproved = await callApi('POST', '/bots', adminSessionHeaders, {
        id: 'priv-bot',
        name: 'Priv Bot',
        larkAppId: 'cli_priv',
        larkAppSecret: 'sec_priv',
        defaultWorkingDir: h.workDir,
        adminCliControlEnabled: true,
      })
      expect(createApproved.status).toBe(201)
      expect(h.store.getBot('priv-bot')?.adminCliControlEnabled).toBe(true)
      expect(h.approvalCalls.at(-1)?.toolName).toBe('console-admin:update-bot-permissions')

      // P0 regression: omitting adminCliControlEnabled & adminUsers on POST /bots, auto-create, import-existing,
      // and collab-teams/create (with auto_create member) MUST require 1A approval card per 2A defaults;
      // manual POST /bots with explicit adminCliControlEnabled=false STILL requires 1A card because it imports external credentials!
      h.setApprovalOutcome('rejected')
      const createOmittedDenied = await callApi('POST', '/bots', adminSessionHeaders, {
        id: 'sneaky-default-bot',
        name: 'Sneaky Default',
        larkAppId: 'cli_sneaky_1',
        larkAppSecret: 'sec_sneaky_1',
        defaultWorkingDir: h.workDir,
      })
      expect(createOmittedDenied.status).toBe(403)
      expect(createOmittedDenied.json.code).toBe('admin_cli_approval_denied')
      expect(h.store.getBot('sneaky-default-bot')).toBeUndefined()

      const createManualFalseDenied = await callApi('POST', '/bots', adminSessionHeaders, {
        id: 'sneaky-manual-false',
        name: 'Sneaky Manual False',
        larkAppId: 'cli_sneaky_2',
        larkAppSecret: 'sec_sneaky_2',
        defaultWorkingDir: h.workDir,
        adminCliControlEnabled: false,
        adminUsers: [],
      })
      expect(createManualFalseDenied.status).toBe(403)
      expect(createManualFalseDenied.json.code).toBe('admin_cli_approval_denied')
      expect(h.store.getBot('sneaky-manual-false')).toBeUndefined()

      const autoCreateOmittedDenied = await callApi('POST', '/bots/auto-create', adminSessionHeaders, {
        name: 'Auto Bot',
        defaultWorkingDir: h.workDir,
      })
      expect(autoCreateOmittedDenied.status).toBe(403)
      expect(autoCreateOmittedDenied.json.code).toBe('admin_cli_approval_denied')

      const autoCreateOptOutOk = await callApi('POST', '/bots/auto-create', adminSessionHeaders, {
        name: 'Auto Bot Disabled',
        defaultWorkingDir: h.workDir,
        adminCliControlEnabled: false,
      })
      expect(autoCreateOptOutOk.status).toBe(200)

      const importOmittedDenied = await callApi('POST', '/bots/import-existing', adminSessionHeaders, {
        larkAppId: 'cli_import_default',
        defaultWorkingDir: h.workDir,
      })
      expect(importOmittedDenied.status).toBe(403)
      expect(importOmittedDenied.json.code).toBe('admin_cli_approval_denied')

      const importOptOutOk = await callApi('POST', '/bots/import-existing', adminSessionHeaders, {
        larkAppId: 'cli_import_disabled',
        defaultWorkingDir: h.workDir,
        adminCliControlEnabled: false,
      })
      expect(importOptOutOk.status).toBe(201)
      expect((importOptOutOk.json.bot as Record<string, unknown>).adminCliControlEnabled).toBe(false)

      const teamAutoOmittedDenied = await callApi('POST', '/collab-teams/create', adminSessionHeaders, {
        teamName: 'Auto Squad',
        defaultWorkingDir: h.workDir,
        members: [
          { roleKey: 'lead', mode: 'auto_create', name: 'Lead', roleSummary: 'Lead', isCoordinator: true },
          { roleKey: 'dev', mode: 'existing', existingBotId: 'ops-bot', name: 'Dev', roleSummary: 'Dev' },
        ],
      })
      expect(teamAutoOmittedDenied.status).toBe(403)
      expect(teamAutoOmittedDenied.json.code).toBe('admin_cli_approval_denied')

      const teamAutoOptOutOk = await callApi('POST', '/collab-teams/create', adminSessionHeaders, {
        teamName: 'Auto Squad OptOut',
        defaultWorkingDir: h.workDir,
        adminCliControlEnabled: false,
        members: [
          { roleKey: 'lead', mode: 'auto_create', name: 'Lead', roleSummary: 'Lead', isCoordinator: true },
          { roleKey: 'dev', mode: 'existing', existingBotId: 'ops-bot', name: 'Dev', roleSummary: 'Dev' },
        ],
      })
      expect(teamAutoOptOutOk.status).toBe(200)

      const teamExistingOnlyOk = await callApi('POST', '/collab-teams/create', adminSessionHeaders, {
        teamName: 'Existing Squad',
        members: [
          { roleKey: 'lead', mode: 'existing', existingBotId: 'ops-bot', name: 'Lead', roleSummary: 'Lead', isCoordinator: true },
          { roleKey: 'dev', mode: 'existing', existingBotId: 'regular-bot', name: 'Dev', roleSummary: 'Dev' },
        ],
      })
      expect(teamExistingOnlyOk.status).toBe(200)

      // P1 regression (Fix 2 fallback): requireDestructiveAdminCliApproval rejects grantScope='session' and autoApproved=true
      h.setApprovalOutcome('allowed-once', { grantScope: 'session' })
      const sessionScopeRejected = await callApi('POST', '/bots/auto-create', adminSessionHeaders, {
        name: 'Session Grant Rejected',
        defaultWorkingDir: h.workDir,
      })
      expect(sessionScopeRejected.status).toBe(403)
      expect(sessionScopeRejected.json.code).toBe('admin_cli_approval_denied')

      h.setApprovalOutcome('allowed-once', { autoApproved: true })
      const autoApprovedRejected = await callApi('POST', '/bots/auto-create', adminSessionHeaders, {
        name: 'Auto Approved Rejected',
        defaultWorkingDir: h.workDir,
      })
      expect(autoApprovedRejected.status).toBe(403)
      expect(autoApprovedRejected.json.code).toBe('admin_cli_approval_denied')

      // P1 regression (Fix 3): full-replace PUT /bots/:botId or overwrite POST /bots omitting adminUsers or adminCliControlEnabled
      // MUST trigger 1A approval card instead of silently wiping admins or disabling adminCliControlEnabled
      h.setApprovalOutcome('rejected')
      const omitFieldsPutDenied = await callApi('PUT', '/bots/ops-bot', adminSessionHeaders, {
        name: 'Ops Wipe Attempt',
        larkAppId: 'cli_ops',
        larkAppSecret: '',
        defaultWorkingDir: h.workDir,
      })
      expect(omitFieldsPutDenied.status).toBe(403)
      expect(omitFieldsPutDenied.json.code).toBe('admin_cli_approval_denied')
      expect(h.store.getBot('ops-bot')?.adminUsers).toEqual(['ou_admin'])
      expect(h.store.getBot('ops-bot')?.adminCliControlEnabled).toBe(true)

      const omitFieldsPostOverwriteDenied = await callApi('POST', '/bots', adminSessionHeaders, {
        id: 'ops-bot',
        name: 'Ops Overwrite Wipe Attempt',
        larkAppId: 'cli_ops',
        larkAppSecret: '',
        defaultWorkingDir: h.workDir,
      })
      expect(omitFieldsPostOverwriteDenied.status).toBe(403)
      expect(omitFieldsPostOverwriteDenied.json.code).toBe('admin_cli_approval_denied')
      expect(h.store.getBot('ops-bot')?.adminUsers).toEqual(['ou_admin'])
      expect(h.store.getBot('ops-bot')?.adminCliControlEnabled).toBe(true)

      // PUT preserving admins via adminUserProfiles (matching LarkBotConfigSchema preprocess) needs NO approval card
      const callsBeforeProfileOnly = h.approvalCalls.length
      const profileOnlyPut = await callApi('PUT', '/bots/regular-bot', adminSessionHeaders, {
        ...h.store.getBot('regular-bot'),
        adminUsers: undefined,
        adminUserProfiles: [{ openId: 'ou_admin', name: 'Admin' }],
        larkAppSecret: '',
        name: 'Regular Profile Sync',
      })
      expect(profileOnlyPut.status).toBe(200)
      expect(h.approvalCalls.length).toBe(callsBeforeProfileOnly)
      expect(h.store.getBot('regular-bot')?.adminUsers).toEqual(['ou_admin'])

      // Modifying adminUsers on another bot also requires 1A card (rejected -> 403, allowed -> 200)
      h.setApprovalOutcome('rejected')
      const updateAdminsDenied = await callApi('PUT', '/bots/regular-bot', adminSessionHeaders, {
        ...h.store.getBot('regular-bot'),
        larkAppSecret: '',
        adminUsers: ['ou_admin', 'ou_co_admin'],
      })
      expect(updateAdminsDenied.status).toBe(403)
      expect(updateAdminsDenied.json.code).toBe('admin_cli_approval_denied')

      h.setApprovalOutcome('allowed-once')
      const updateAdminsAllowed = await callApi('PUT', '/bots/regular-bot', adminSessionHeaders, {
        ...h.store.getBot('regular-bot'),
        larkAppSecret: '',
        adminUsers: ['ou_admin', 'ou_co_admin'],
      })
      expect(updateAdminsAllowed.status).toBe(200)
      expect(h.store.getBot('regular-bot')?.adminUsers).toEqual(['ou_admin', 'ou_co_admin'])

      // Normal read-modify-write preserving existing adminUsers & adminCliControlEnabled needs NO extra approval card
      const callsBeforeSafe = h.approvalCalls.length
      const safeBotUpdate = await callApi('PUT', '/bots/regular-bot', adminSessionHeaders, {
        ...h.store.getBot('regular-bot'),
        larkAppSecret: '',
        name: 'Regular Renamed',
      })
      expect(safeBotUpdate.status).toBe(200)
      expect(h.store.getBot('regular-bot')?.name).toBe('Regular Renamed')
      expect(h.approvalCalls.length).toBe(callsBeforeSafe)

      // Executable identity plugin tool requires 1A card (`console-admin:mutate-identity-plugin`)
      h.setApprovalOutcome('rejected')
      const pluginDenied = await callApi('POST', '/identity/tools', adminSessionHeaders, {
        name: 'exec-cli',
        enabled: true,
        mode: 'plugin',
        plugin: 'exec-adapter',
      })
      expect(pluginDenied.status).toBe(403)
      expect(pluginDenied.json.code).toBe('admin_cli_approval_denied')

      h.setApprovalOutcome('allowed-once')
      const pluginAllowed = await callApi('POST', '/identity/tools', adminSessionHeaders, {
        name: 'exec-cli',
        enabled: true,
        mode: 'plugin',
        plugin: 'exec-adapter',
      })
      expect(pluginAllowed.status).toBe(200)
      expect(h.approvalCalls.at(-1)?.toolName).toBe('console-admin:mutate-identity-plugin')

      // 6c. Closed-state single-field Bootstrap breaks deadlock on regular-bot (adminCliControlEnabled=false)
      const regSessionHeaders = { ...cliBase, 'x-workmate-session-id': 'sess-reg' }
      const bundledBootstrap = await callApi('PUT', '/bots/regular-bot', regSessionHeaders, {
        ...h.store.getBot('regular-bot'),
        larkAppSecret: '',
        adminCliControlEnabled: true,
        name: 'Bundled Sneaky Edit',
      })
      expect(bundledBootstrap.status).toBe(403)
      expect(bundledBootstrap.json.code).toBe('admin_cli_control_disabled')
      expect(h.store.getBot('regular-bot')?.adminCliControlEnabled).toBe(false)

      h.setApprovalOutcome('rejected')
      const bootstrapDenied = await callApi('PUT', '/bots/regular-bot', regSessionHeaders, {
        adminCliControlEnabled: true,
      })
      expect(bootstrapDenied.status).toBe(403)
      expect(bootstrapDenied.json.code).toBe('admin_cli_approval_denied')
      expect(h.store.getBot('regular-bot')?.adminCliControlEnabled).toBe(false)

      // Full GET-merge-PUT with placeholder profile (like `workmate bot update --admin-cli`) also succeeds!
      h.setApprovalOutcome('allowed-once')
      const bootstrapAllowed = await callApi('PUT', '/bots/regular-bot', regSessionHeaders, {
        ...h.store.getBot('regular-bot'),
        larkAppSecret: '',
        adminUserProfiles: [
          { openId: 'ou_admin', name: 'Admin' },
          { openId: 'ou_co_admin', name: 'ou_co_admin' },
        ],
        adminCliControlEnabled: true,
      })
      expect(bootstrapAllowed.status).toBe(200)
      expect(h.store.getBot('regular-bot')?.adminCliControlEnabled).toBe(true)
      expect(h.approvalCalls.at(-1)?.toolName).toBe('console-admin:enable-admin-cli')

      // Reset regular-bot back to adminCliControlEnabled=false for cleanup tests
      h.store.upsertBot({ ...h.store.getBot('regular-bot')!, adminCliControlEnabled: false })

      // 6d. Newly opened routes + anti-self-approval / anti-self-answer / host-only & owner-only red lines
      expect((await callApi('GET', `/fs/dirs?path=${encodeURIComponent(h.workDir)}`, adminSessionHeaders)).status).toBe(200)
      expect(
        (await callApi('POST', '/fs/dirs', adminSessionHeaders, { parentPath: h.workDir, name: 'admin-dir' })).status,
      ).toBe(201)
      expect((await callApi('POST', '/observability/checkpoint', adminSessionHeaders)).status).toBe(200)
      expect((await callApi('POST', '/lifecycle/resume-intake', adminSessionHeaders)).status).toBe(200)
      expect((await callApi('POST', '/reminders/rem-1/approve', adminSessionHeaders)).status).toBe(200)

      // Destructive ops lifecycle/drain, plugins/update, plugins/update/force require 1A approval card
      for (const [path, expectedTool, body] of [
        ['/lifecycle/drain', 'console-admin:lifecycle-drain', { reason: 'maint' }],
        ['/plugins/update', 'console-admin:plugin-update', { target: 'all' }],
        ['/plugins/update/force', 'console-admin:plugin-update-force', { operationId: 'op-1' }],
      ] as const) {
        h.setApprovalOutcome('rejected')
        const denied = await callApi('POST', path, adminSessionHeaders, body)
        expect(denied.status, `${path} denied`).toBe(403)
        expect(denied.json.code).toBe('admin_cli_approval_denied')

        h.setApprovalOutcome('allowed-once')
        const allowed = await callApi('POST', path, adminSessionHeaders, body)
        expect(allowed.status, `${path} allowed`).toBeGreaterThanOrEqual(200)
        expect(allowed.status, `${path} allowed`).toBeLessThan(300)
        expect(h.approvalCalls.at(-1)?.toolName).toBe(expectedTool)
      }

      // POST /approvals/:id/decide: uniformly rejects ALL Admin CLI sessions (even for other sessions' normal tools); host terminal still succeeds
      h.setPendingApprovals([
        { id: 'apr-self', sessionId: 'sess-admin-ok', toolName: 'bash' },
        { id: 'apr-console', sessionId: 'sess-other', toolName: 'console-admin:delete-bot' },
        { id: 'apr-identity', sessionId: 'sess-other', toolName: 'workmate_identity_auth' },
        { id: 'apr-other-ok', sessionId: 'sess-other', toolName: 'bash' },
      ])
      for (const forbiddenId of ['apr-self', 'apr-console', 'apr-identity', 'apr-other-ok']) {
        const res = await callApi('POST', `/approvals/${forbiddenId}/decide`, adminSessionHeaders, {
          decision: 'allow_once',
        })
        expect(res.status, forbiddenId).toBe(403)
        expect(res.json.code, forbiddenId).toBe('admin_cli_approval_decide_forbidden')
      }
      const hostApprove = await callApi(
        'POST',
        '/approvals/apr-other-ok/decide',
        { ...cliBase, 'x-workmate-operator': h.operatorAuth.token },
        {
          decision: 'allow_once',
        },
      )
      expect(hostApprove.status).toBe(200)
      expect(hostApprove.json.item).toMatchObject({
        id: 'apr-other-ok',
        decision: 'allow_once',
        operatorLabel: '宿主机终端',
      })

      // POST /questions/:id/answer: blocks self-session question, allows other session question
      h.setPendingQuestions([
        { id: 'q-self', sessionId: 'sess-admin-ok' },
        { id: 'q-other-ok', sessionId: 'sess-other' },
      ])
      const selfAnswer = await callApi('POST', '/questions/q-self/answer', adminSessionHeaders, {
        skip: true,
      })
      expect(selfAnswer.status).toBe(403)
      expect(selfAnswer.json.code).toBe('admin_cli_self_answer_forbidden')
      const otherAnswer = await callApi('POST', '/questions/q-other-ok/answer', adminSessionHeaders, {
        skip: true,
      })
      expect(otherAnswer.status).toBe(200)
      expect(otherAnswer.json.item).toMatchObject({
        id: 'q-other-ok',
        operatorLabel: '管理员 CLI',
      })

      // Strictly forbidden host/owner routes remain 403 even for authorized Admin CLI sessions
      const consoleLogin = await callApi('POST', '/console-login/issue', adminSessionHeaders, {})
      expect(consoleLogin.status).toBe(403)
      const consoleLoginWithOp = await callApi(
        'POST',
        '/console-login/issue',
        { ...adminSessionHeaders, 'x-workmate-operator': h.operatorAuth.token },
        {},
      )
      expect(consoleLoginWithOp.status).toBe(403)
      const desktopAck = await callApi('POST', '/desktop/open-ack', adminSessionHeaders, {})
      expect(desktopAck.status).toBe(403)

      // 6e. Cross-bot memory, cross-session reminder & /agent/schedules exemptions for Admin CLI
      const regMem = h.memory.upsert({
        botId: 'regular-bot',
        scope: 'bot',
        type: 'project',
        title: 'Cross-bot memory',
        content: 'Owned by regular-bot',
      })
      const nonAdminHeaders = { ...cliBase, 'x-workmate-session-id': 'sess-non-admin' }
      const nonAdminCrossMem = await callApi('PUT', `/memory/${regMem.entry.id}`, nonAdminHeaders, {
        title: 'Blocked edit',
      })
      expect(nonAdminCrossMem.status).toBe(403)
      const adminCrossMem = await callApi('PUT', `/memory/${regMem.entry.id}`, adminSessionHeaders, {
        title: 'Admin cross-bot edit',
      })
      expect(adminCrossMem.status).toBe(200)
      expect((adminCrossMem.json.entry as Record<string, unknown>).title).toBe('Admin cross-bot edit')

      // Cross-bot/cross-session reminders
      const nonAdminCrossRem = await callApi('POST', '/reminders', nonAdminHeaders, {
        botId: 'regular-bot',
        chatId: 'oc_other',
        title: 'Blocked',
        prompt: 'Blocked',
        dueAtMs: Date.now() + 60_000,
      })
      expect(nonAdminCrossRem.status).toBe(403)
      const adminCrossRem = await callApi('POST', '/reminders', adminSessionHeaders, {
        botId: 'regular-bot',
        chatId: 'oc_other',
        title: 'Allowed cross-bot reminder',
        prompt: 'Check status',
        dueAtMs: Date.now() + 60_000,
      })
      expect(adminCrossRem.status).toBe(201)
      expect((await callApi('PUT', '/reminders/rem-other', nonAdminHeaders, { title: 'No' })).status).toBe(403)
      expect((await callApi('PUT', '/reminders/rem-other', adminSessionHeaders, { title: 'Yes' })).status).toBe(200)
      expect((await callApi('POST', '/reminders/rem-other/cancel', adminSessionHeaders)).status).toBe(200)
      expect((await callApi('POST', '/reminders/rem-other/run', adminSessionHeaders, {})).status).toBe(200)

      // /agent/schedules scope & delegateCreatorIdentity exemptions
      const nonAdminDelegate = await callApi('POST', '/agent/schedules', nonAdminHeaders, {
        title: 'Blocked delegate',
        prompt: 'Check',
        timing: { kind: 'once', at: Date.now() + 60_000 },
        delegateCreatorIdentity: true,
      })
      expect(nonAdminDelegate.status).toBe(403)
      expect(nonAdminDelegate.json.code).toBe('delegate_identity_override_forbidden')

      const adminSchedCreate = await callApi('POST', '/agent/schedules', adminSessionHeaders, {
        title: 'Admin schedule',
        prompt: 'Check',
        timing: { kind: 'once', at: Date.now() + 60_000 },
        delegateCreatorIdentity: true,
      })
      expect(adminSchedCreate.status).toBe(201)
      expect(adminSchedCreate.json.received).toMatchObject({
        bypassCliScope: true,
        delegateCreatorIdentity: true,
      })

      // Fix 5 regression: PATCH /agent/schedules/:id with delegateCreatorIdentity on missing binding returns 404 early (not 400 and no premature rule update)
      const updateSchedCallsBefore = (h.manager.agentUpdateSchedule as ReturnType<typeof vi.fn>).mock.calls.length
      const missingBindingDelegate = await callApi(
        'PATCH',
        '/agent/schedules/sched-does-not-exist',
        adminSessionHeaders,
        { title: 'Should not write', delegateCreatorIdentity: true },
      )
      expect(missingBindingDelegate.status).toBe(404)
      expect(missingBindingDelegate.json.code).toBe('schedule_not_found')
      expect((h.manager.agentUpdateSchedule as ReturnType<typeof vi.fn>).mock.calls.length).toBe(
        updateSchedCallsBefore,
      )

      h.store.upsertScheduleBinding({
        scheduleId: 'sched-no-member',
        targets: [{ botId: 'ops-bot', chatId: 'oc_squad' }],
      })
      const missingMemberDelegate = await callApi(
        'PATCH',
        '/agent/schedules/sched-no-member',
        adminSessionHeaders,
        { delegateCreatorIdentity: true },
      )
      expect(missingMemberDelegate.status).toBe(400)
      expect(missingMemberDelegate.json.code).toBe('delegate_identity_requires_explicit_member')

      h.store.upsertScheduleBinding({
        scheduleId: 'sched-with-member',
        targets: [{ botId: 'ops-bot', chatId: 'oc_squad' }],
        createdByUnionId: 'on_admin_union',
      })
      const validMemberDelegate = await callApi(
        'PATCH',
        '/agent/schedules/sched-with-member',
        adminSessionHeaders,
        { delegateCreatorIdentity: true },
      )
      expect(validMemberDelegate.status).toBe(200)
      expect(h.store.getScheduleBinding('sched-with-member')?.delegateCreatorIdentity).toBe(true)

      const adminSchedDelete = await callApi(
        'DELETE',
        '/agent/schedules/sched-with-member',
        adminSessionHeaders,
      )
      expect(adminSchedDelete.status).toBe(200)
      expect(adminSchedDelete.json.opts).toMatchObject({ enforceCliScope: false })

      // 6f. Destructive ops require live Feishu admin approval card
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
        const env = loopbackCliEnv({
          WORKMATE_API_URL: srv.apiBaseUrl,
          WORKMATE_CLI_TOKEN: h.cliAuth.token,
          WORKMATE_OPERATOR_TOKEN: h.operatorAuth.token,
          WORKMATE_DATA_DIR: h.dataDir,
          ...extraEnv,
        })
        const { stdout } = await execFileAsync(process.execPath, [cliEntryPath, ...args], {
          env,
          encoding: 'utf8',
        })
        return stdout
      }

      // 1. Offline help works for all new domains without requiring a server
      await Promise.all(
        ['bot', 'group', 'team', 'auth', 'runtime', 'session', 'ops', 'template', 'prompt', 'fs'].map(
          async (domain) => {
            const helpOut = await runCli([domain, '--help'], {
              WORKMATE_API_URL: '',
              WORKMATE_CLI_TOKEN: '',
            })
            expect(helpOut).toContain(`workmate ${domain}`)
            if (domain === 'group') {
              expect(helpOut).toMatch(/--collab-max-hops <1-200>.*默认 4 轮/)
            }
            if (domain === 'team') {
              expect(helpOut).toMatch(/--max-hops <1-200>.*新建默认 30 轮/)
              expect(helpOut).toContain('--max-hops <0|1-200>')
            }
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
          '200',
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
        maxHops: 200,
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
      await expect(
        runCli(['group', 'update', 'ops-bot', 'oc_squad', '--collab-max-hops', '201', '--dry-run']),
      ).rejects.toThrow(/--collab-max-hops 不能大于 200/)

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

      // 8. Inside an authorized Admin CLI Agent session, new CLI subcommands work end-to-end
      h.executingTurns.set('sess-admin-cli-e2e', {
        botId: 'ops-bot',
        larkAppId: 'cli_ops',
        chatId: 'oc_squad',
        chatType: 'group',
        trigger: 'mention',
        senderOpenId: 'ou_admin',
        senderType: 'user',
        batchAllHuman: true,
        batchSenderOpenIds: ['ou_admin'],
        routeKey: 'cli_ops:oc_squad:om_e2e',
        messageId: 'om_e2e',
        replyMode: 'new-topic',
        replyInThread: true,
      })
      h.setPendingApprovals([{ id: 'apr-cli-other', sessionId: 'sess-other', toolName: 'bash' }])
      h.setPendingQuestions([{ id: 'q-cli-other', sessionId: 'sess-other' }])
      const adminEnv = { DSH_SESSION_ID: 'sess-admin-cli-e2e' }

      await expect(
        runCli(['fs', 'ls', h.workDir], { ...adminEnv, WORKMATE_SESSION_PROOF: 'invalid-proof' }),
      ).rejects.toThrow(/会话身份证明.*无效/)

      const fsMkdirRes = JSON.parse(
        await runCli(['fs', 'mkdir', '--parent', h.workDir, '--name', 'cli-created-dir'], adminEnv),
      ) as { ok: boolean; path: string }
      expect(fsMkdirRes.ok).toBe(true)
      expect(fsMkdirRes.path).toContain('cli-created-dir')

      const fsLsRes = JSON.parse(await runCli(['fs', 'ls', h.workDir], adminEnv)) as {
        ok: boolean
        entries: Array<{ name: string }>
      }
      expect(fsLsRes.ok).toBe(true)
      expect(fsLsRes.entries.some((e) => e.name === 'cli-created-dir')).toBe(true)

      await expect(
        runCli(['approval', 'decide', 'apr-cli-other', 'allow_once'], adminEnv),
      ).rejects.toThrow(/禁止会话内 LLM 通过 CLI 代人类审批/)
      const hostAprDecideRes = JSON.parse(
        await runCli(['approval', 'decide', 'apr-cli-other', 'allow_once']),
      ) as { ok: boolean; item: { id: string; operatorLabel: string } }
      expect(hostAprDecideRes).toMatchObject({
        ok: true,
        item: { id: 'apr-cli-other', operatorLabel: '宿主机终端' },
      })

      const askAnswerRes = JSON.parse(
        await runCli(['ask', 'answer', 'q-cli-other', '--skip'], adminEnv),
      ) as { ok: boolean; item: { id: string; operatorLabel: string } }
      expect(askAnswerRes).toMatchObject({
        ok: true,
        item: { id: 'q-cli-other', operatorLabel: '管理员 CLI' },
      })

      const remApproveRes = JSON.parse(
        await runCli(['reminder', 'approve', 'rem-cli-1'], adminEnv),
      ) as { ok: boolean; reminder: { id: string } }
      expect(remApproveRes).toMatchObject({ ok: true, reminder: { id: 'rem-cli-1' } })

      const checkpointRes = JSON.parse(await runCli(['ops', 'checkpoint'], adminEnv)) as { ok: boolean }
      expect(checkpointRes.ok).toBe(true)

      h.setApprovalOutcome('allowed-once')
      const drainRes = JSON.parse(
        await runCli(['lifecycle', 'drain', '--reason', 'cli-e2e'], adminEnv),
      ) as { ok: boolean; draining: boolean }
      expect(drainRes).toMatchObject({ ok: true, draining: true })

      const resumeRes = JSON.parse(await runCli(['lifecycle', 'resume-intake'], adminEnv)) as {
        ok: boolean
        draining: boolean
      }
      expect(resumeRes).toMatchObject({ ok: true, draining: false })

      const pluginUpdRes = JSON.parse(
        await runCli(['plugin', 'update', '--no-wait'], adminEnv),
      ) as { ok: boolean; operation: { id: string } }
      expect(pluginUpdRes).toMatchObject({ ok: true, operation: { id: 'op-1' } })

      const pluginForceRes = JSON.parse(
        await runCli(['plugin', 'force-drain', '--operation', 'op-1'], adminEnv),
      ) as { ok: boolean; forced: boolean }
      expect(pluginForceRes).toMatchObject({ ok: true, forced: true })

      // 9. Inside a disabled bot Agent session (adminCliControlEnabled=false), normal CLI mutations are denied,
      //    ops console-login is blocked, AND single-field `bot update --admin-cli` succeeds via Bootstrap 1A card!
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

      // Single-field bootstrap via CLI breaks deadlock once human approves Feishu card
      h.setApprovalOutcome('allowed-once')
      const bootstrapCliRes = JSON.parse(
        await runCli(['bot', 'update', 'regular-bot', '--admin-cli'], {
          DSH_SESSION_ID: 'sess-agent-deny',
        }),
      ) as { ok: boolean; bot: { adminCliControlEnabled: boolean } }
      expect(bootstrapCliRes.ok).toBe(true)
      expect(bootstrapCliRes.bot.adminCliControlEnabled).toBe(true)
      expect(h.store.getBot('regular-bot')?.adminCliControlEnabled).toBe(true)
    } finally {
      await srv.close()
    }
  }, 30_000)
})
