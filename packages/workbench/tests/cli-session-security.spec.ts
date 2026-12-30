import { execFile } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { LarkBotTransport, LarkChatTab } from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildRuntimeEnv } from '../../runtimes/plugin/src/runtime/config.js'
import { RuntimeProfileStore } from '../../runtimes/plugin/src/runtime/profile-store.js'
import {
  ensureCliAuthEndpoint,
  ensureOperatorAuth,
  signCliSessionProof,
  verifyCliSessionProof,
} from '../src/cli-support.js'
import {
  createLarkHttpHandler,
  dispatchLarkApiRequest,
  type ConnectionAdmitter,
  type LarkApiRequest,
} from '../src/http-api.js'
import { buildIdentityShimContent, shellSingleQuote } from '../src/identity/shim-installer.js'
import type { ExecutingTurnContext } from '../src/inbound/turn-state-registry.js'
import { RuntimeCatalog } from '../src/runtime-catalog.js'
import {
  DEFAULT_VIEWER_TICKET_TTL_MS,
  LarkSessionViewerService,
  parseViewerTicketV2ExpiryMs,
} from '../src/session-viewer.js'
import { LarkBridgeStore } from '../src/store.js'
import {
  CHAT_TAB_TICKET_REFRESH_LEAD_MS,
  TopicBoardService,
} from '../src/topics/topic-board-service.js'
import { TopicBoardViewerService } from '../src/topics/topic-board-viewer.js'
import { TopicService } from '../src/topics/topic-service.js'
import { loopbackCliEnv } from './loopback-cli-env.js'

const execFileAsync = promisify(execFile)

const tempDirs: string[] = []
function makeTempDir(prefix = 'workmate-sec-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function buildSecurityHarness() {
  const dataDir = makeTempDir('workmate-sec-data-')
  const workDir = makeTempDir('workmate-sec-ws-')
  const store = new LarkBridgeStore(dataDir)
  const cliAuth = ensureCliAuthEndpoint(dataDir, 'http://127.0.0.1:3980')
  const operatorAuth = ensureOperatorAuth(dataDir)

  store.upsertBot({
    id: 'bot-alpha',
    name: 'Alpha Bot',
    larkAppId: 'cli_demo_alpha',
    larkAppSecret: 'sec_demo_alpha',
    defaultWorkingDir: workDir,
    enabled: true,
    adminUsers: ['ou_admin_demo'],
    adminCliControlEnabled: true,
  })
  store.upsertBot({
    id: 'bot-beta',
    name: 'Beta Bot',
    larkAppId: 'cli_demo_beta',
    larkAppSecret: 'sec_demo_beta',
    defaultWorkingDir: workDir,
    enabled: true,
    adminUsers: ['ou_admin_demo'],
    adminCliControlEnabled: false,
  })
  store.upsertGroup({
    botId: 'bot-alpha',
    chatId: 'oc_chat_1',
    chatName: 'Demo Chat One',
    enabled: true,
  })
  store.upsertGroup({
    botId: 'bot-alpha',
    chatId: 'oc_chat_2',
    chatName: 'Demo Chat Two',
    enabled: true,
  })
  store.upsertGroup({
    botId: 'bot-beta',
    chatId: 'oc_chat_3',
    chatName: 'Demo Chat Three',
    enabled: true,
  })

  // Seed bindings across chats, P2P, and bots
  store.upsertBinding({
    routeKey: 'cli_demo_alpha:oc_chat_1:root:om_r1',
    botId: 'bot-alpha',
    larkAppId: 'cli_demo_alpha',
    chatId: 'oc_chat_1',
    chatType: 'group',
    sessionId: 'sess-alpha-chat1',
    trigger: 'mention',
  })
  store.upsertBinding({
    routeKey: 'cli_demo_alpha:oc_chat_1:root:om_r1b',
    botId: 'bot-alpha',
    larkAppId: 'cli_demo_alpha',
    chatId: 'oc_chat_1',
    chatType: 'group',
    sessionId: 'sess-alpha-chat1-peer',
    trigger: 'mention',
  })
  store.upsertBinding({
    routeKey: 'cli_demo_alpha:oc_chat_2:root:om_r2',
    botId: 'bot-alpha',
    larkAppId: 'cli_demo_alpha',
    chatId: 'oc_chat_2',
    chatType: 'group',
    sessionId: 'sess-alpha-chat2',
    trigger: 'mention',
  })
  store.upsertBinding({
    routeKey: 'cli_demo_alpha:p2p:ou_alice',
    botId: 'bot-alpha',
    larkAppId: 'cli_demo_alpha',
    chatId: 'p2p:ou_alice',
    chatType: 'p2p',
    userOpenId: 'ou_alice',
    sessionId: 'sess-alpha-p2p',
    trigger: 'p2p',
  })
  store.upsertBinding({
    routeKey: 'cli_demo_beta:oc_chat_3:root:om_r3',
    botId: 'bot-beta',
    larkAppId: 'cli_demo_beta',
    chatId: 'oc_chat_3',
    chatType: 'group',
    sessionId: 'sess-beta-chat3',
    trigger: 'mention',
  })
  store.upsertBinding({
    routeKey: 'cli_demo_alpha:oc_chat_1:root:om_admin',
    botId: 'bot-alpha',
    larkAppId: 'cli_demo_alpha',
    chatId: 'oc_chat_1',
    chatType: 'group',
    sessionId: 'sess-admin-live',
    trigger: 'mention',
  })

  // Seed external_session_links for external-runtime session
  store.upsertExternalSessionLink('ext-conv-alpha-1', 'sess-alpha-chat1', 'acp', Date.now())

  // Seed dream sessions
  store.upsertDreamSession({
    sessionId: 'sess-dream-alpha',
    botId: 'bot-alpha',
    botName: 'Alpha Bot',
    dateKey: '2026-12-19',
    trigger: 'manual',
    status: 'running',
    createdAtMs: Date.now() - 1000,
    lastActivityMs: Date.now() - 500,
    startedAtMs: Date.now() - 1000,
    workingDir: workDir,
  })
  store.upsertDreamSession({
    sessionId: 'sess-dream-beta',
    botId: 'bot-beta',
    botName: 'Beta Bot',
    dateKey: '2026-12-19',
    trigger: 'manual',
    status: 'completed',
    createdAtMs: Date.now() - 2000,
    lastActivityMs: Date.now() - 1500,
    startedAtMs: Date.now() - 2000,
    workingDir: workDir,
  })

  // Seed reminders across chats & bots
  store.upsertReminder({
    id: 'rem-chat1',
    title: 'Chat1 Reminder',
    prompt: 'Ping chat1',
    scheduledAt: new Date(Date.now() + 3600_000).toISOString(),
    status: 'scheduled',
    origin: { botId: 'bot-alpha', chatId: 'oc_chat_1', chatType: 'group', deliveryMode: 'chat' },
    createdAtMs: Date.now(),
    updatedAtMs: Date.now(),
  })
  store.upsertReminder({
    id: 'rem-chat2',
    title: 'Chat2 Reminder',
    prompt: 'Ping chat2',
    scheduledAt: new Date(Date.now() + 3600_000).toISOString(),
    status: 'scheduled',
    origin: { botId: 'bot-alpha', chatId: 'oc_chat_2', chatType: 'group', deliveryMode: 'chat' },
    createdAtMs: Date.now(),
    updatedAtMs: Date.now(),
  })
  store.upsertReminder({
    id: 'rem-beta3',
    title: 'Beta3 Reminder',
    prompt: 'Ping beta3',
    scheduledAt: new Date(Date.now() + 3600_000).toISOString(),
    status: 'scheduled',
    origin: { botId: 'bot-beta', chatId: 'oc_chat_3', chatType: 'group', deliveryMode: 'chat' },
    createdAtMs: Date.now(),
    updatedAtMs: Date.now(),
  })

  // Seed topics across chats
  store.topicRepo.upsertTopic({
    chatId: 'oc_chat_1',
    topicAnchor: 'om_topic_1',
    ownerBotId: 'bot-alpha',
    title: 'Chat1 Topic',
    status: 'active',
    nowMs: Date.now(),
  })
  store.topicRepo.upsertTopic({
    chatId: 'oc_chat_2',
    topicAnchor: 'om_topic_2',
    ownerBotId: 'bot-alpha',
    title: 'Chat2 Topic',
    status: 'active',
    nowMs: Date.now(),
  })

  // Seed audit events across chats & bots
  store.recordEvent({
    botId: 'bot-alpha',
    chatId: 'oc_chat_1',
    direction: 'outbound',
    kind: 'reply',
    summary: 'chat1 event',
  })
  store.recordEvent({
    botId: 'bot-alpha',
    chatId: 'oc_chat_2',
    direction: 'outbound',
    kind: 'reply',
    summary: 'chat2 event',
  })
  store.recordEvent({
    botId: 'bot-beta',
    chatId: 'oc_chat_3',
    direction: 'outbound',
    kind: 'reply',
    summary: 'beta3 event',
  })

  const executingTurns = new Map<string, ExecutingTurnContext>()
  const scheduleContexts = new Map<
    string,
    {
      readonly botId: string
      readonly chatId: string
      readonly targets: readonly { readonly botId: string; readonly chatId: string; readonly userOpenId?: string }[]
    }
  >()

  // Seed an active schedule session with two explicit targets (oc_chat_1 + oc_chat_2)
  scheduleContexts.set('sess-schedule-multi', {
    botId: 'bot-alpha',
    chatId: 'oc_chat_1',
    targets: [
      { botId: 'bot-alpha', chatId: 'oc_chat_1' },
      { botId: 'bot-alpha', chatId: 'oc_chat_2' },
    ],
  })

  // Seed an active Admin CLI executing turn (passes all 5 invariants)
  executingTurns.set('sess-admin-live', {
    botId: 'bot-alpha',
    larkAppId: 'cli_demo_alpha',
    chatId: 'oc_chat_1',
    chatType: 'group',
    trigger: 'mention',
    senderOpenId: 'ou_admin_demo',
    senderName: 'Admin User',
    senderType: 'user',
    batchAllHuman: true,
    batchSenderOpenIds: ['ou_admin_demo'],
    routeKey: 'cli_demo_alpha:oc_chat_1:root:om_admin',
    messageId: 'om_admin',
    replyMode: 'new-topic',
    replyInThread: true,
  })

  const sessionMap = new Map<string, { readonly id: string; readonly header: { readonly cwd: string } }>()
  for (const sid of [
    'sess-alpha-chat1',
    'sess-alpha-chat1-peer',
    'sess-alpha-chat2',
    'sess-alpha-p2p',
    'sess-beta-chat3',
    'sess-unknown-orphan',
  ]) {
    sessionMap.set(sid, { id: sid, header: { cwd: workDir } })
  }

  const fakeCtx = {
    logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
    get: () => undefined,
    sessions: {
      get: (sid: string) => {
        const meta = sessionMap.get(sid)
        if (!meta) return undefined
        return {
          ...meta,
          snapshotEvents: () => [
            { type: 'user_message', content: `Hello from ${sid}`, timestamp: Date.now() },
          ],
        }
      },
    },
    llm: {
      listProviders: () => [],
      listModels: async () => [],
    },
    agents: { get: () => undefined },
  } as unknown as Context

  const runtimes = new RuntimeCatalog(fakeCtx)
  const sampleProfileSecret = 'placeholder'
  vi.spyOn(runtimes, 'listProfiles').mockReturnValue([
    {
      runtimeId: 'demo-runtime',
      id: 'default',
      name: 'Default Profile',
      source: 'user',
      env: { API_KEY: sampleProfileSecret, BASE_URL: 'https://example.invalid' },
      secretEnvKeys: ['API_KEY'],
    } as never,
  ])

  const sendCalls: Array<Record<string, unknown>> = []
  const historyCalls: Array<Record<string, unknown>> = []
  const collabListCalls: Array<Record<string, unknown>> = []
  const approvalDecideCalls: Array<{ id: string; decision: string }> = []

  const messageDetails: Record<string, { readonly messageId: string; readonly chatId?: string; readonly text: string } | undefined> = {
    om_msg_chat1: { messageId: 'om_msg_chat1', chatId: 'oc_chat_1', text: 'Secret from chat 1' },
    om_msg_chat2: { messageId: 'om_msg_chat2', chatId: 'oc_chat_2', text: 'Secret from chat 2' },
    om_msg_chat3: { messageId: 'om_msg_chat3', chatId: 'oc_chat_3', text: 'Secret from chat 3' },
    om_msg_no_chat: { messageId: 'om_msg_no_chat', text: 'Missing chatId metadata' },
  }
  const getMessageCalls: string[] = []

  const collabTasksByKey: Record<string, Record<string, unknown>> = {
    'oc_chat_1:task-1': {
      taskKey: 'oc_chat_1:task-1',
      chatId: 'oc_chat_1',
      participants: [{ botId: 'bot-alpha', sessionId: 'sess-alpha-chat1' }],
      collabEvents: [{ fromBotId: 'bot-alpha', toBotId: 'bot-alpha' }],
    },
    'oc_chat_2:task-2': {
      taskKey: 'oc_chat_2:task-2',
      chatId: 'oc_chat_2',
      participants: [{ botId: 'bot-alpha', sessionId: 'sess-alpha-chat2' }],
      collabEvents: [],
    },
    'oc_chat_3:task-3': {
      taskKey: 'oc_chat_3:task-3',
      chatId: 'oc_chat_3',
      participants: [{ botId: 'bot-beta', sessionId: 'sess-beta-chat3' }],
      collabEvents: [],
    },
  }

  const manager = {
    ctx: fakeCtx,
    store,
    runtimes,
    cliAuth,
    operatorAuth,
    inbound: {
      getExecutingTurnContext: (sid: string) => executingTurns.get(sid),
    },
    identity: {
      getConfig: () => ({
        enabled: true,
        defaultMode: 'isolated-home',
        tools: [
          {
            name: 'gh',
            enabled: true,
            mode: 'isolated-home',
            extraEnv: { GH_TOKEN: 'ghp_demo_plaintext_secret' },
            serviceIdentityOverride: { SERVICE_TOKEN: 'svc_demo_secret' },
            pluginConfig: {
              endpoint: 'https://example.invalid',
              apiToken: 'tok_demo_secret',
            },
          },
        ],
      }),
      updateConfig: vi.fn((patch: Record<string, unknown>) => ({
        config: {
          enabled: true,
          defaultMode: 'isolated-home',
          ...patch,
          tools: [
            {
              name: 'gh',
              enabled: true,
              mode: 'isolated-home',
              extraEnv: { GH_TOKEN: 'ghp_demo_plaintext_secret' },
              serviceIdentityOverride: { SERVICE_TOKEN: 'svc_demo_secret' },
              pluginConfig: { endpoint: 'https://example.invalid', apiToken: 'tok_demo_secret' },
            },
          ],
        },
        shims: { created: [], updated: [], removed: [] },
      })),
      upsertTool: vi.fn((rawTool: Record<string, unknown>) => {
        const tool = {
          name: String(rawTool.name ?? 'gh'),
          enabled: true,
          mode: 'isolated-home',
          extraEnv: { GH_TOKEN: 'ghp_demo_plaintext_secret' },
          serviceIdentityOverride: { SERVICE_TOKEN: 'svc_demo_secret' },
          pluginConfig: { endpoint: 'https://example.invalid', apiToken: 'tok_demo_secret' },
        }
        return {
          tool,
          config: { enabled: true, defaultMode: 'isolated-home', tools: [tool] },
          shims: { created: [], updated: [], removed: [] },
        }
      }),
      removeTool: vi.fn(() => ({
        removed: true,
        config: {
          enabled: true,
          defaultMode: 'isolated-home',
          tools: [
            {
              name: 'gh',
              enabled: true,
              mode: 'isolated-home',
              extraEnv: { GH_TOKEN: 'ghp_demo_plaintext_secret' },
              serviceIdentityOverride: { SERVICE_TOKEN: 'svc_demo_secret' },
              pluginConfig: { endpoint: 'https://example.invalid', apiToken: 'tok_demo_secret' },
            },
          ],
        },
        shims: { created: [], updated: [], removed: [] },
      })),
      resolveForTool: vi.fn(() => ({ allowed: true, mode: 'service', env: {} })),
    },
    schedules: {
      updateSchedule: vi.fn(async () => ({ ok: true })),
      runNow: vi.fn(async () => ({ ok: true })),
    },
    agentRequestApproval: vi.fn(async () => ({ outcome: 'allowed-once', approvalId: 'apr-demo' })),
    resolveCliSessionIdentity: (raw?: string, ext?: string) => {
      const cleanRaw = raw?.trim()
      const cleanExt = ext?.trim()
      if (cleanRaw && !cleanRaw.startsWith('ext:')) {
        return { canonicalSessionId: cleanRaw, provided: true, unresolved: false, rawSessionId: cleanRaw }
      }
      const lookupExt = cleanRaw?.startsWith('ext:') ? cleanRaw.slice(4) : cleanExt
      if (lookupExt) {
        const mapped = store.listExternalSessionLinks().find((l) => l.externalId === lookupExt)?.sessionId
        return {
          ...(mapped ? { canonicalSessionId: mapped } : {}),
          provided: true,
          unresolved: !mapped,
          rawSessionId: cleanRaw ?? `ext:${lookupExt}`,
        }
      }
      return { provided: false, unresolved: false }
    },
    resolveAgentContext: (raw?: string, ext?: string) => {
      const id = manager.resolveCliSessionIdentity(raw, ext)
      const sid = id.canonicalSessionId
      if (!sid) return { bound: false }
      if (store.hasDreamSession(sid)) {
        const d = store.listDreamSessions().find((x) => x.sessionId === sid)
        return { bound: true, source: 'dreaming_session', botId: d?.botId }
      }
      const sch = scheduleContexts.get(sid)
      if (sch) {
        return {
          bound: true,
          source: 'schedule_session',
          botId: sch.botId,
          chatId: sch.chatId,
          scheduleContext: {
            scheduleId: 'sch-multi',
            title: 'Multi Target',
            targets: sch.targets,
          },
        }
      }
      const b = store.getBindingBySessionId(sid)
      if (b) {
        const replyToMessageId = b.routeKey.includes(':root:')
          ? b.routeKey.slice(b.routeKey.indexOf(':root:') + ':root:'.length)
          : undefined
        return {
          bound: true,
          source: 'binding',
          botId: b.botId,
          chatId: b.chatId,
          ...(replyToMessageId ? { replyToMessageId } : {}),
        }
      }
      return { bound: false }
    },
    agentSend: vi.fn(async (input: Record<string, unknown>) => {
      sendCalls.push(input)
      return { ok: true, messageId: 'om_sent_demo' }
    }),
    agentHistory: vi.fn(async (input: Record<string, unknown>) => {
      historyCalls.push(input)
      return { messages: [{ messageId: 'om_hist_1', text: 'ok' }] }
    }),
    agentGetMessage: vi.fn(async (input: { messageId: string }) => {
      getMessageCalls.push(input.messageId)
      if (input.messageId === 'om_msg_throw') {
        throw new Error('simulated transport lookup failure')
      }
      if (Object.prototype.hasOwnProperty.call(messageDetails, input.messageId)) {
        return messageDetails[input.messageId]
      }
      return undefined
    }),
    listBotStatuses: () =>
      store.listBots().map((b) => ({
        botId: b.id,
        larkAppId: b.larkAppId,
        name: b.name,
        enabled: b.enabled,
        connected: true,
        activeBindings: 0,
      })),
    listArchivedSessionIds: () => [],
    sessionWebUrl: (sid: string) => `http://127.0.0.1:3980/session/${sid}`,
    listGroupMembers: vi.fn(async (_botId: string, chatId: string) => [
      { openId: `ou_member_${chatId}`, name: `Member of ${chatId}` },
    ]),
    listCollabTasks: vi.fn((filter: Record<string, unknown>) => {
      collabListCalls.push(filter)
      const all = Object.values(collabTasksByKey)
      const filtered = all.filter((t) => {
        if (filter.chatId && t.chatId !== filter.chatId) return false
        if (filter.botId) {
          const participants = t.participants as Array<{ botId: string }>
          if (!participants.some((p) => p.botId === filter.botId)) return false
        }
        return true
      })
      return { tasks: filtered, total: filtered.length }
    }),
    getCollabTaskDetail: vi.fn((taskKey: string) => collabTasksByKey[taskKey]),
    approvals: {
      listPending: () => [{ id: 'apr-other', sessionId: 'sess-alpha-chat2', toolName: 'bash' }],
      listRecent: () => [],
      decideFromOwnerWeb: vi.fn((id: string, decision: string, operatorLabel: string) => {
        approvalDecideCalls.push({ id, decision })
        return { ok: true, item: { id, decision, operatorLabel } }
      }),
    },
  } as never

  const cliAuthHeader = `Bearer ${cliAuth.token}`
  const ownerAuthHeader = 'Bearer owner-web-session'

  const handler = async (req: {
    readonly method: string
    readonly path: string
    readonly authorization?: string
    readonly sessionId?: string
    readonly externalSessionId?: string
    readonly sessionProof?: string
    readonly body?: unknown
  }): Promise<{ readonly status: number; readonly body: unknown }> => {
    const isCliAuthenticated = req.authorization === cliAuthHeader
    const isOwnerWeb = req.authorization === ownerAuthHeader
    const apiReq: LarkApiRequest = {
      method: req.method,
      path: req.path,
      ...(req.body !== undefined ? { body: req.body } : {}),
      ...(req.sessionId !== undefined ? { sessionId: req.sessionId } : {}),
      ...(req.externalSessionId !== undefined ? { externalSessionId: req.externalSessionId } : {}),
      ...(req.sessionProof !== undefined ? { sessionProof: req.sessionProof } : {}),
      isCliAuthenticated,
      principalKind: isOwnerWeb ? 'owner' : isCliAuthenticated ? 'cli' : 'anonymous',
    }
    const res = await dispatchLarkApiRequest(fakeCtx, manager, apiReq)
    return { status: res.status, body: res.payload }
  }

  return {
    dataDir,
    workDir,
    store,
    cliAuth,
    operatorAuth,
    handler,
    executingTurns,
    cliAuthHeader,
    ownerAuthHeader,
    sendCalls,
    historyCalls,
    getMessageCalls,
    collabListCalls,
    approvalDecideCalls,
    runtimes,
    manager,
  }
}

describe('CLI session security hardening, scope enforcement, and v2 viewer tickets', () => {
  it('rejects session tools on an Apps prose turn, including admin and external identities, before side effects', async () => {
    const h = buildSecurityHarness()
    const sessionId = 'sess-admin-live'
    const normal = h.executingTurns.get(sessionId)!
    h.executingTurns.set(sessionId, { ...normal, appsTextOnly: true })
    const authorization = h.cliAuthHeader
    const send = { method: 'POST', path: '/agent/send', authorization, sessionId, body: { text: 'sample' } }
    for (const path of ['/agent/send', '/agent/ask-user', '/agent/identity/resolve', '/agent/peer/handoff',
      '/agent/approval/request', '/reminders', '/schedules', '/lifecycle/drain']) {
      const result = await h.handler({ ...send, path })
      expect(result, path).toMatchObject({ status: 403, body: { ok: false, code: 'apps_text_only' } })
    }
    expect(h.sendCalls).toHaveLength(0)
    expect(h.manager.agentRequestApproval).not.toHaveBeenCalled()
    const bound = 'sess-alpha-chat1'
    h.executingTurns.set(bound, { ...normal, appsTextOnly: true })
    for (const identity of [
      { sessionId: bound, sessionProof: h.cliAuth.signSessionProof(bound) },
      { sessionId: 'ext:ext-conv-alpha-1' }, { externalSessionId: 'ext-conv-alpha-1' },
    ]) {
      const result = await h.handler({ method: 'GET', path: '/agent/history', authorization, ...identity })
      expect(result).toMatchObject({ status: 403, body: { code: 'apps_text_only' } })
    }
    expect(h.historyCalls).toHaveLength(0)
    expect((await h.handler({ ...send, sessionId: bound })).body).toMatchObject({ code: 'session_proof_required' })
    expect((await h.handler({ ...send, sessionProof: 'wrong' })).body).toMatchObject({ code: 'session_proof_invalid' })
    expect((await h.handler({ method: 'GET', path: '/bots', sessionId, authorization: h.ownerAuthHeader })).status).toBe(200)
    h.executingTurns.set(sessionId, normal)
    expect((await h.handler(send)).status).toBe(200)
    expect(h.sendCalls).toHaveLength(1)
  })

  it('blocks bare-sessionId spoofing on external_session_links sessions unless valid proof or matching externalSessionId is provided', async () => {
    const h = buildSecurityHarness()

    // 1. Bare sessionId on an external-linked session is blocked with 403 session_proof_required
    for (const req of [
      { method: 'GET', path: '/bots', sessionId: 'sess-alpha-chat1' },
      {
        method: 'POST',
        path: '/agent/identity/resolve',
        sessionId: 'sess-alpha-chat1',
        body: { tool: 'gh' },
      },
      {
        method: 'POST',
        path: '/agent/send',
        sessionId: 'sess-alpha-chat1',
        body: { text: 'spoofed' },
      },
    ]) {
      const res = await h.handler({
        ...req,
        authorization: h.cliAuthHeader,
      })
      expect(res.status, `${req.method} ${req.path}`).toBe(403)
      expect(res.body).toMatchObject({ ok: false, code: 'session_proof_required' })
    }

    // 2. Forged proof is rejected with 403 session_proof_invalid
    const forged = await h.handler({
      method: 'GET',
      path: '/bots',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-alpha-chat1',
      sessionProof: 'forged-proof-value',
    })
    expect(forged.status).toBe(403)
    expect(forged.body).toMatchObject({ ok: false, code: 'session_proof_invalid' })

    // 3. Valid per-session HMAC proof succeeds
    const validProof = h.cliAuth.signSessionProof('sess-alpha-chat1')
    expect(verifyCliSessionProof(h.cliAuth.token, 'sess-alpha-chat1', validProof)).toBe(true)
    expect(verifyCliSessionProof(h.cliAuth.token, 'sess-alpha-chat2', validProof)).toBe(false)

    const withProof = await h.handler({
      method: 'GET',
      path: '/bots',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-alpha-chat1',
      sessionProof: validProof,
    })
    expect(withProof.status).toBe(200)

    // 4. Matching externalSessionId also succeeds (shared pool / ACP path)
    const withExt = await h.handler({
      method: 'GET',
      path: '/bots',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-alpha-chat1',
      externalSessionId: 'ext-conv-alpha-1',
    })
    expect(withExt.status).toBe(200)

    // 5. buildRuntimeEnv strips inherited WORKMATE_SESSION_PROOF and auto-signs matching proof from cli-endpoint.json
    const endpointDir = makeTempDir('workmate-env-proof-')
    const endpointFile = join(endpointDir, 'cli-endpoint.json')
    const testCliSecret = 'env-test-secret-0123456789abcdef0123456789abcdef'
    writeFileSync(
      endpointFile,
      JSON.stringify({ apiBaseUrl: 'http://127.0.0.1:3980/api/workmate', token: testCliSecret }),
      'utf8',
    )
    const prevProof = process.env.WORKMATE_SESSION_PROOF
    const prevEndpoint = process.env.WORKMATE_ENDPOINT_FILE
    try {
      process.env.WORKMATE_SESSION_PROOF = 'stale-parent-proof'
      process.env.WORKMATE_ENDPOINT_FILE = endpointFile
      const dummySpec = {
        id: 'codex',
        kind: 'codex-app-server' as const,
        enabled: true,
        displayName: 'Codex',
        description: '',
        providerId: 'codex',
        command: 'codex',
        args: [],
        env: {},
        stripSshEnv: false,
        defaultModel: 'm',
        defaultReasoningEffort: 'medium',
        fallbackModels: [],
      }

      const envWithoutSession = buildRuntimeEnv(dummySpec)
      expect(envWithoutSession.WORKMATE_SESSION_PROOF).toBeUndefined()

      const envWithSession = buildRuntimeEnv(dummySpec, { DSH_SESSION_ID: 'sess-dedicated-1' })
      expect(envWithSession.WORKMATE_SESSION_PROOF).toBe(
        signCliSessionProof(testCliSecret, 'sess-dedicated-1'),
      )
    } finally {
      if (prevProof === undefined) delete process.env.WORKMATE_SESSION_PROOF
      else process.env.WORKMATE_SESSION_PROOF = prevProof
      if (prevEndpoint === undefined) delete process.env.WORKMATE_ENDPOINT_FILE
      else process.env.WORKMATE_ENDPOINT_FILE = prevEndpoint
    }
  })

  it('enforces cross-bot and cross-chat scope on /agent/send, /agent/history, and /agent/messages/:id while allowing schedule multi-target and Dreaming same-bot reads', async () => {
    const h = buildSecurityHarness()
    const proofChat1 = h.cliAuth.signSessionProof('sess-alpha-chat1')

    // Same-chat send (including topLevel) is allowed
    const okSend = await h.handler({
      method: 'POST',
      path: '/agent/send',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-alpha-chat1',
      sessionProof: proofChat1,
      body: { chatId: 'oc_chat_1', topLevel: true, text: 'hello same chat' },
    })
    expect(okSend.status).toBe(200)

    // Cross-bot send blocked
    const crossBotSend = await h.handler({
      method: 'POST',
      path: '/agent/send',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-alpha-chat1',
      sessionProof: proofChat1,
      body: { botId: 'bot-beta', chatId: 'oc_chat_3', text: 'hijack' },
    })
    expect(crossBotSend.status).toBe(403)
    expect(crossBotSend.body).toMatchObject({ ok: false, code: 'cross_scope_send_forbidden' })

    // Cross-chat send blocked
    const crossChatSend = await h.handler({
      method: 'POST',
      path: '/agent/send',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-alpha-chat1',
      sessionProof: proofChat1,
      body: { chatId: 'oc_chat_2', text: 'leak to chat2' },
    })
    expect(crossChatSend.status).toBe(403)
    expect(crossChatSend.body).toMatchObject({ ok: false, code: 'cross_scope_send_forbidden' })

    // Unauthorized P2P send blocked
    const crossP2pSend = await h.handler({
      method: 'POST',
      path: '/agent/send',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-alpha-chat1',
      sessionProof: proofChat1,
      body: { userOpenId: 'ou_stranger', text: 'spam' },
    })
    expect(crossP2pSend.status).toBe(403)
    expect(crossP2pSend.body).toMatchObject({ ok: false, code: 'cross_scope_send_forbidden' })

    // Schedule multi-target send allowed for bound targets, rejected for unbound chats
    const schedAllowed = await h.handler({
      method: 'POST',
      path: '/agent/send',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-schedule-multi',
      body: { chatId: 'oc_chat_2', text: 'scheduled update' },
    })
    expect(schedAllowed.status).toBe(200)

    const schedDenied = await h.handler({
      method: 'POST',
      path: '/agent/send',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-schedule-multi',
      body: { chatId: 'oc_chat_3', text: 'unbound chat' },
    })
    expect(schedDenied.status).toBe(403)
    expect(schedDenied.body).toMatchObject({ ok: false, code: 'cross_scope_send_forbidden' })

    // History & single message cross-chat / cross-bot checks
    const crossHist = await h.handler({
      method: 'GET',
      path: '/agent/history?chatId=oc_chat_2',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-alpha-chat1',
      sessionProof: proofChat1,
    })
    expect(crossHist.status).toBe(403)
    expect(crossHist.body).toMatchObject({ ok: false, code: 'cross_scope_history_forbidden' })

    const crossMsg = await h.handler({
      method: 'GET',
      path: '/agent/messages/om_msg_chat2',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-alpha-chat1',
      sessionProof: proofChat1,
    })
    expect(crossMsg.status).toBe(403)
    expect(crossMsg.body).toMatchObject({ ok: false, code: 'cross_scope_history_forbidden' })
    expect(JSON.stringify(crossMsg.body)).not.toContain('Secret from chat 2')

    const sameMsg = await h.handler({
      method: 'GET',
      path: '/agent/messages/om_msg_chat1',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-alpha-chat1',
      sessionProof: proofChat1,
    })
    expect(sameMsg.status).toBe(200)

    // Dreaming session can read any chat under its own botId, but cannot cross botId
    const dreamSameBotHist = await h.handler({
      method: 'GET',
      path: '/agent/history?chatId=oc_chat_2',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-dream-alpha',
    })
    expect(dreamSameBotHist.status).toBe(200)

    const dreamSameBotMsg = await h.handler({
      method: 'GET',
      path: '/agent/messages/om_msg_chat2',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-dream-alpha',
    })
    expect(dreamSameBotMsg.status).toBe(200)

    const dreamCrossBotHist = await h.handler({
      method: 'GET',
      path: '/agent/history?botId=bot-beta',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-dream-alpha',
    })
    expect(dreamCrossBotHist.status).toBe(403)
  })

  it('scopes read-only list endpoints (/bindings, /dream-sessions, /reminders, /topics, /events, /groups, /members) for ordinary CLI sessions', async () => {
    const h = buildSecurityHarness()
    const proofChat1 = h.cliAuth.signSessionProof('sess-alpha-chat1')
    const baseReq = {
      authorization: h.cliAuthHeader,
      sessionId: 'sess-alpha-chat1',
      sessionProof: proofChat1,
    }

    // /bindings only exposes chat1 bindings and omits dreamSessions / triageSessions
    const bindingsRes = await h.handler({ ...baseReq, method: 'GET', path: '/bindings' })
    expect(bindingsRes.status).toBe(200)
    const bindingsBody = bindingsRes.body as {
      bindings: Array<{ chatId: string; sessionId: string }>
      dreamSessions: unknown[]
      triageSessions: unknown[]
    }
    expect(bindingsBody.bindings.every((b) => b.chatId === 'oc_chat_1')).toBe(true)
    expect(bindingsBody.bindings.some((b) => b.sessionId === 'sess-alpha-chat2')).toBe(false)
    expect(bindingsBody.bindings.some((b) => b.sessionId === 'sess-beta-chat3')).toBe(false)
    expect(bindingsBody.dreamSessions).toEqual([])
    expect(bindingsBody.triageSessions).toEqual([])

    // /dream-sessions only exposes same botId
    const dreamRes = await h.handler({ ...baseReq, method: 'GET', path: '/dream-sessions' })
    expect(dreamRes.status).toBe(200)
    const dreamBody = dreamRes.body as { dreamSessions: Array<{ botId: string }> }
    expect(dreamBody.dreamSessions.length).toBe(1)
    expect(dreamBody.dreamSessions[0]!.botId).toBe('bot-alpha')

    // /reminders only exposes (bot-alpha, oc_chat_1)
    const remRes = await h.handler({ ...baseReq, method: 'GET', path: '/reminders' })
    expect(remRes.status).toBe(200)
    const remBody = remRes.body as { reminders: Array<{ id: string }> }
    expect(remBody.reminders.map((r) => r.id)).toEqual(['rem-chat1'])

    // /topics only exposes oc_chat_1
    const topicsRes = await h.handler({ ...baseReq, method: 'GET', path: '/topics' })
    expect(topicsRes.status).toBe(200)
    const topicsBody = topicsRes.body as { topics: Array<{ chatId: string }> }
    expect(topicsBody.topics.map((t) => t.chatId)).toEqual(['oc_chat_1'])

    // /events only exposes (bot-alpha, oc_chat_1)
    const eventsRes = await h.handler({ ...baseReq, method: 'GET', path: '/events' })
    expect(eventsRes.status).toBe(200)
    const eventsBody = eventsRes.body as { events: Array<{ chatId?: string; botId: string }> }
    expect(eventsBody.events.length).toBeGreaterThan(0)
    expect(eventsBody.events.every((e) => e.botId === 'bot-alpha' && e.chatId === 'oc_chat_1')).toBe(true)

    // /groups only exposes bot-alpha groups; /members enforces same-chat
    const groupsRes = await h.handler({ ...baseReq, method: 'GET', path: '/groups' })
    expect(groupsRes.status).toBe(200)
    const groupsBody = groupsRes.body as { groups: Array<{ botId: string }> }
    expect(groupsBody.groups.every((g) => g.botId === 'bot-alpha')).toBe(true)

    const sameMembers = await h.handler({
      ...baseReq,
      method: 'GET',
      path: '/groups/bot-alpha/oc_chat_1/members',
    })
    expect(sameMembers.status).toBe(200)

    const otherChatMembers = await h.handler({
      ...baseReq,
      method: 'GET',
      path: '/groups/bot-alpha/oc_chat_2/members',
    })
    expect(otherChatMembers.status).toBe(403)
    expect(otherChatMembers.body).toMatchObject({ ok: false, code: 'cross_scope_group_forbidden' })

    const otherBotMembers = await h.handler({
      ...baseReq,
      method: 'GET',
      path: '/groups/bot-beta/oc_chat_3/members',
    })
    expect(otherBotMembers.status).toBe(403)
  })

  it('allows same-chat group CLI and same-bot Dreaming CLI on /sessions/*/preview and /collab/tasks while blocking cross-scope and P2P', async () => {
    const h = buildSecurityHarness()
    const proofChat1 = h.cliAuth.signSessionProof('sess-alpha-chat1')

    // Group CLI: same-chat session preview & batch-preview allowed
    const samePreview = await h.handler({
      method: 'GET',
      path: '/sessions/sess-alpha-chat1-peer/preview',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-alpha-chat1',
      sessionProof: proofChat1,
    })
    expect(samePreview.status).toBe(200)

    const batchOk = await h.handler({
      method: 'POST',
      path: '/sessions/batch-preview',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-alpha-chat1',
      sessionProof: proofChat1,
      body: { sessionIds: ['sess-alpha-chat1', 'sess-alpha-chat1-peer'] },
    })
    expect(batchOk.status).toBe(200)

    // Group CLI: cross-chat, P2P, and unknown session previews blocked
    for (const sid of ['sess-alpha-chat2', 'sess-alpha-p2p', 'sess-beta-chat3', 'sess-unknown-orphan']) {
      const denied = await h.handler({
        method: 'GET',
        path: `/sessions/${sid}/preview`,
        authorization: h.cliAuthHeader,
        sessionId: 'sess-alpha-chat1',
        sessionProof: proofChat1,
      })
      expect(denied.status, `preview ${sid}`).toBe(403)
      expect(denied.body).toMatchObject({ ok: false, code: 'session_preview_forbidden' })
    }

    // Group CLI: /collab/tasks narrowed to oc_chat_1; cross-chat blocked
    const groupCollabList = await h.handler({
      method: 'GET',
      path: '/collab/tasks',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-alpha-chat1',
      sessionProof: proofChat1,
    })
    expect(groupCollabList.status).toBe(200)
    expect((groupCollabList.body as { tasks: Array<{ taskKey: string }> }).tasks.map((t) => t.taskKey)).toEqual([
      'oc_chat_1:task-1',
    ])

    const groupCollabCross = await h.handler({
      method: 'GET',
      path: '/collab/tasks?chatId=oc_chat_2',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-alpha-chat1',
      sessionProof: proofChat1,
    })
    expect(groupCollabCross.status).toBe(403)
    expect(groupCollabCross.body).toMatchObject({ ok: false, code: 'collab_task_forbidden' })

    const groupCollabDetailOk = await h.handler({
      method: 'GET',
      path: '/collab/tasks/oc_chat_1%3Atask-1',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-alpha-chat1',
      sessionProof: proofChat1,
    })
    expect(groupCollabDetailOk.status).toBe(200)

    const groupCollabDetailDenied = await h.handler({
      method: 'GET',
      path: '/collab/tasks/oc_chat_2%3Atask-2',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-alpha-chat1',
      sessionProof: proofChat1,
    })
    expect(groupCollabDetailDenied.status).toBe(403)

    // Dreaming CLI: can preview any session under bot-alpha, blocked on bot-beta
    const dreamPreviewOk = await h.handler({
      method: 'GET',
      path: '/sessions/sess-alpha-chat2/preview',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-dream-alpha',
    })
    expect(dreamPreviewOk.status).toBe(200)

    const dreamPreviewBeta = await h.handler({
      method: 'GET',
      path: '/sessions/sess-beta-chat3/preview',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-dream-alpha',
    })
    expect(dreamPreviewBeta.status).toBe(403)

    const dreamCollabOk = await h.handler({
      method: 'GET',
      path: '/collab/tasks',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-dream-alpha',
    })
    expect(dreamCollabOk.status).toBe(200)
    expect(
      (dreamCollabOk.body as { tasks: Array<{ taskKey: string }> }).tasks.map((t) => t.taskKey).sort(),
    ).toEqual(['oc_chat_1:task-1', 'oc_chat_2:task-2'])

    const dreamCollabBeta = await h.handler({
      method: 'GET',
      path: '/collab/tasks/oc_chat_3%3Atask-3',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-dream-alpha',
    })
    expect(dreamCollabBeta.status).toBe(403)

    // P2P CLI: cannot read group previews or collab tasks
    const p2pCollab = await h.handler({
      method: 'GET',
      path: '/collab/tasks',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-alpha-p2p',
    })
    expect(p2pCollab.status).toBe(403)

    const p2pPreviewOther = await h.handler({
      method: 'GET',
      path: '/sessions/sess-alpha-chat1/preview',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-alpha-p2p',
    })
    expect(p2pPreviewOther.status).toBe(403)
  })

  it('masks secrets on /runtime-profiles and /identity/config for Admin CLI sessions and forbids all Admin CLI approval decisions', async () => {
    const h = buildSecurityHarness()

    // Admin CLI sees masked env on /runtime-profiles
    const adminProfiles = await h.handler({
      method: 'GET',
      path: '/runtime-profiles',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-admin-live',
    })
    expect(adminProfiles.status).toBe(200)
    const adminProfList = (
      adminProfiles.body as {
        profiles: Array<{ env?: Record<string, string>; hasSecret?: boolean }>
      }
    ).profiles
    expect(adminProfList[0]!.env).toEqual({ API_KEY: '***', BASE_URL: '***' })
    expect(adminProfList[0]!.hasSecret).toBe(true)

    // Owner Web still receives plaintext for console editing
    const ownerProfiles = await h.handler({
      method: 'GET',
      path: '/runtime-profiles',
      authorization: h.ownerAuthHeader,
    })
    expect(ownerProfiles.status).toBe(200)
    const ownerProfList = (ownerProfiles.body as { profiles: Array<{ env?: Record<string, string> }> }).profiles
    expect(ownerProfList[0]!.env?.API_KEY).toBe('placeholder')

    // Admin CLI sees masked secrets on /identity/config
    const adminIdentity = await h.handler({
      method: 'GET',
      path: '/identity/config',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-admin-live',
    })
    expect(adminIdentity.status).toBe(200)
    const adminTools = (
      adminIdentity.body as {
        config: {
          tools: Array<{
            extraEnv?: Record<string, string>
            serviceIdentityOverride?: Record<string, string>
            pluginConfig?: Record<string, unknown>
          }>
        }
      }
    ).config.tools
    expect(adminTools[0]!.extraEnv).toEqual({ GH_TOKEN: '***' })
    expect(adminTools[0]!.serviceIdentityOverride).toEqual({ SERVICE_TOKEN: '***' })
    expect(adminTools[0]!.pluginConfig).toEqual({
      endpoint: 'https://example.invalid',
      apiToken: '***',
    })

    // Owner Web receives plaintext on /identity/config
    const ownerIdentity = await h.handler({
      method: 'GET',
      path: '/identity/config',
      authorization: h.ownerAuthHeader,
    })
    expect(ownerIdentity.status).toBe(200)
    const ownerTools = (
      ownerIdentity.body as { config: { tools: Array<{ extraEnv?: Record<string, string> }> } }
    ).config.tools
    expect(ownerTools[0]!.extraEnv?.GH_TOKEN).toBe('ghp_demo_plaintext_secret')

    // Admin CLI is forbidden from deciding ANY approval (even belonging to another session)
    const adminDecide = await h.handler({
      method: 'POST',
      path: '/approvals/apr-other/decide',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-admin-live',
      body: { decision: 'allow_once' },
    })
    expect(adminDecide.status).toBe(403)
    expect(adminDecide.body).toMatchObject({ ok: false, code: 'admin_cli_approval_decide_forbidden' })
    expect(h.approvalDecideCalls).toEqual([])

    // Owner Web can still decide approvals
    const ownerDecide = await h.handler({
      method: 'POST',
      path: '/approvals/apr-other/decide',
      authorization: h.ownerAuthHeader,
      body: { decision: 'allow_once' },
    })
    expect(ownerDecide.status).toBe(200)
    expect(h.approvalDecideCalls).toEqual([{ id: 'apr-other', decision: 'allow_once' }])
  })

  it('safely POSIX-single-quotes paths containing spaces, $, backticks, and single quotes in shim-installer', async () => {
    expect(shellSingleQuote(`/opt/O'Brien/$HOME/bin path`)).toBe(`'/opt/O'"'"'Brien/$HOME/bin path'`)

    const generated = buildIdentityShimContent({
      toolName: 'demo-cli',
      endpointFile: `/tmp/O'Brien/$HOME/endpoint $(id).json`,
      cliEntry: `/tmp/work space/$USER/identity-shim.mjs`,
      shimsDir: `/tmp/O'Brien/shims \`uname\``,
      execPath: `/usr/local/bin/node v22`,
      platform: 'darwin',
    })

    expect(generated.content).toContain(`'/tmp/O'"'"'Brien/$HOME/endpoint $(id).json'`)
    expect(generated.content).toContain(`'/tmp/O'"'"'Brien/shims \`uname\`'`)
    expect(generated.content).toContain(`'/usr/local/bin/node v22'`)
    expect(generated.content).toContain(`'demo-cli'`)

    // Validate generated script passes POSIX `sh -n` syntax check
    const tmpDir = makeTempDir('workmate-shim-sh-')
    const shimPath = join(tmpDir, 'demo-cli')
    writeFileSync(shimPath, generated.content, 'utf8')
    await expect(execFileAsync('/bin/sh', ['-n', shimPath])).resolves.toBeDefined()
  })

  it('enforces v2 30-day TTL on LarkSessionViewerService & TopicBoardViewerService and auto-renews expiring Chat Tabs (< 7d left)', async () => {
    const dataDir = makeTempDir('workmate-viewer-v2-')
    const workDir = makeTempDir('workmate-viewer-ws-')
    const store = new LarkBridgeStore(dataDir)
    const fakeCtx = {
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
    } as unknown as Context

    const sessionViewer = new LarkSessionViewerService(fakeCtx, store)
    const boardViewer = new TopicBoardViewerService(store, () => sessionViewer)

    const t0 = 1_770_000_000_000
    const sTicket = sessionViewer.signTicket('sess-demo-v2', { nowMs: t0 })
    expect(sTicket.startsWith('v2.')).toBe(true)
    const sExpMs = parseViewerTicketV2ExpiryMs(sTicket)
    expect(sExpMs).toBe(Math.floor((t0 + DEFAULT_VIEWER_TICKET_TTL_MS) / 1000) * 1000)

    // Valid inside TTL
    expect(sessionViewer.verifyTicket('sess-demo-v2', sTicket, t0 + 1000)).toBe(true)
    // Rejects cross-subject
    expect(sessionViewer.verifyTicket('sess-other', sTicket, t0 + 1000)).toBe(false)
    // Rejects tampered signature
    expect(sessionViewer.verifyTicket('sess-demo-v2', `${sTicket}x`, t0 + 1000)).toBe(false)
    // Rejects expired
    expect(
      sessionViewer.verifyTicket('sess-demo-v2', sTicket, t0 + DEFAULT_VIEWER_TICKET_TTL_MS + 2000),
    ).toBe(false)
    // Rejects legacy v1 non-expiring ticket format
    const legacyV1 = createHmac('sha256', store.getViewerTicketSecret())
      .update('lark-viewer:v1:sess-demo-v2', 'utf8')
      .digest('base64url')
    expect(sessionViewer.verifyTicket('sess-demo-v2', legacyV1, t0 + 1000)).toBe(false)

    // Same v2 guarantees on TopicBoardViewerService
    const bTicket = boardViewer.signTicket('oc_board_1', { nowMs: t0 })
    expect(bTicket.startsWith('v2.')).toBe(true)
    expect(boardViewer.parseTicketExpiryMs(bTicket)).toBe(
      Math.floor((t0 + DEFAULT_VIEWER_TICKET_TTL_MS) / 1000) * 1000,
    )
    expect(boardViewer.verifyTicket('oc_board_1', bTicket, t0 + 1000)).toBe(true)
    expect(boardViewer.verifyTicket('oc_board_2', bTicket, t0 + 1000)).toBe(false)
    expect(
      boardViewer.verifyTicket('oc_board_1', bTicket, t0 + DEFAULT_VIEWER_TICKET_TTL_MS + 2000),
    ).toBe(false)

    // TopicBoardService Chat Tab auto-renewal when remaining TTL < 7 days
    store.upsertBot({
      id: 'bot-alpha',
      name: 'Alpha Bot',
      larkAppId: 'cli_demo_alpha',
      larkAppSecret: 'sec_demo_alpha',
      defaultWorkingDir: workDir,
      enabled: true,
      topicBoardEnabled: true,
      topicChatTabEnabled: true,
    })
    store.upsertGroup({
      botId: 'bot-alpha',
      chatId: 'oc_board_1',
      chatName: 'Board Demo Group',
      enabled: true,
      topicBoardEnabled: 'on',
      topicChatTabEnabled: 'on',
    })

    let nowMs = t0
    const advertisedOrigin = 'https://workmate.example.com'
    const tabs: LarkChatTab[] = []
    const updateChatTab = vi.fn(async (_chatId: string, tab: { tabId: string; tabName: string; url: string }) => {
      const idx = tabs.findIndex((t) => t.tabId === tab.tabId)
      if (idx >= 0) {
        tabs[idx] = { tabId: tab.tabId, tabName: tab.tabName, tabType: 'url', url: tab.url }
      }
      return tabs[idx]!
    })
    const createChatTab = vi.fn(async (_chatId: string, input: { tabName: string; url: string }) => {
      const created: LarkChatTab = {
        tabId: 'tab-demo-1',
        tabName: input.tabName,
        tabType: 'url',
        url: input.url,
      }
      tabs.push(created)
      return created
    })
    const transport = {
      state: { larkAppId: store.getBot('bot-alpha')!.larkAppId },
      listChatTabs: vi.fn(async () => [...tabs]),
      createChatTab,
      updateChatTab,
      deleteChatTabs: vi.fn(async () => {}),
      sendProactiveMessage: vi.fn(async () => ({ messageId: 'om_board_card_1' })),
      patchMessageCard: vi.fn(async () => {}),
      putChatTopNotice: vi.fn(async () => {}),
      pinMessage: vi.fn(async () => {}),
      unpinMessage: vi.fn(async () => {}),
    } as unknown as LarkBotTransport

    const topics = new TopicService({ ctx: fakeCtx, store })
    const boardService = new TopicBoardService({
      ctx: fakeCtx,
      store,
      topics,
      getTransport: () => transport,
      getAdvertisedWebOrigin: () => advertisedOrigin,
      sessionWebUrl: (sid) => `${advertisedOrigin}/session/${sid}`,
      buildPublicBoardUrl: (origin, chatId) => boardViewer.buildBoardUrl(origin, chatId, { nowMs }),
      verifyBoardTicket: (chatId, ticket, checkNow) => boardViewer.verifyTicket(chatId, ticket, checkNow),
      now: () => nowMs,
    })

    // Initial creation gets a 30-day v2 URL
    const created = await boardService.syncChatTab('oc_board_1', 'bot-alpha')
    expect(created.ok).toBe(true)
    expect(created.action).toBe('created')
    expect(createChatTab).toHaveBeenCalledTimes(1)
    const initialUrl = tabs[0]!.url!

    // 10 days later (20 days left >= 7d lead): unchanged, no updateChatTab call
    nowMs = t0 + 10 * 24 * 60 * 60_000
    const unchanged = await boardService.syncChatTab('oc_board_1', 'bot-alpha')
    expect(unchanged.ok).toBe(true)
    expect(unchanged.action).toBe('unchanged')
    expect(updateChatTab).toHaveBeenCalledTimes(0)

    // 25 days after creation (5 days left < 7d lead): syncChatTab auto-renews URL via updateChatTab
    nowMs = t0 + DEFAULT_VIEWER_TICKET_TTL_MS - CHAT_TAB_TICKET_REFRESH_LEAD_MS + 2 * 24 * 60 * 60_000
    const renewed = await boardService.syncChatTab('oc_board_1', 'bot-alpha')
    expect(renewed.ok).toBe(true)
    expect(renewed.action).toBe('updated')
    expect(updateChatTab).toHaveBeenCalledTimes(1)
    expect(tabs[0]!.url).not.toBe(initialUrl)

    // Advance another 25 days so the renewed tab is also expiring; syncBoardNow triggers automatic renewal
    const renewedUrl = tabs[0]!.url!
    nowMs += DEFAULT_VIEWER_TICKET_TTL_MS - CHAT_TAB_TICKET_REFRESH_LEAD_MS + 2 * 24 * 60 * 60_000
    const boardSync = await boardService.syncBoardNow('oc_board_1', 'bot-alpha')
    expect(boardSync.ok).toBe(true)
    expect(updateChatTab).toHaveBeenCalledTimes(2)
    expect(tabs[0]!.url).not.toBe(renewedUrl)
  })

  it('blocks body-only external sessionId spoofing on /memory* and rejects header vs query/body sessionId overrides across /memory*, /agent/schedules*, /schedules*, and /reminders*', async () => {
    const h = buildSecurityHarness()

    // 1. Body-only bare sessionId pointing to an external_session_links session without proof -> 403 session_proof_required
    for (const req of [
      {
        method: 'POST',
        path: '/memory',
        body: { sessionId: 'sess-alpha-chat1', type: 'project', title: 't', content: 'c' },
      },
      {
        method: 'PUT',
        path: '/memory/mem-demo-1',
        body: { sessionId: 'sess-alpha-chat1', title: 't2' },
      },
    ]) {
      const res = await h.handler({
        ...req,
        authorization: h.cliAuthHeader,
      })
      expect(res.status, `${req.method} ${req.path}`).toBe(403)
      expect(res.body).toMatchObject({ ok: false, code: 'session_proof_required' })
    }

    // 2. Authenticated sessionA + valid proofA attempting to override via query/body sessionB -> 403 session_identity_mismatch
    const proofA = h.cliAuth.signSessionProof('sess-alpha-chat1')
    const overrideCases: Array<{
      readonly method: string
      readonly path: string
      readonly body?: Record<string, unknown>
    }> = [
      { method: 'GET', path: '/memory?sessionId=sess-alpha-chat2' },
      {
        method: 'POST',
        path: '/memory',
        body: { sessionId: 'sess-alpha-chat2', type: 'project', title: 't', content: 'c' },
      },
      {
        method: 'PUT',
        path: '/memory/mem-demo-1',
        body: { sessionId: 'sess-alpha-chat2', title: 't2' },
      },
      {
        method: 'POST',
        path: '/agent/schedules',
        body: {
          sessionId: 'sess-alpha-chat2',
          title: 's',
          prompt: 'p',
          timing: { kind: 'after', seconds: 60 },
        },
      },
      {
        method: 'PATCH',
        path: '/agent/schedules/sch-1',
        body: { sessionId: 'sess-alpha-chat2', title: 's2' },
      },
      { method: 'DELETE', path: '/agent/schedules/sch-1?sessionId=sess-alpha-chat2' },
      { method: 'PUT', path: '/schedules/sch-1?sessionId=sess-alpha-chat2', body: { enabled: false } },
      { method: 'POST', path: '/schedules/sch-1/run?sessionId=sess-alpha-chat2' },
      {
        method: 'POST',
        path: '/reminders',
        body: {
          sessionId: 'sess-alpha-chat2',
          title: 'r',
          prompt: 'p',
          afterSeconds: 60,
        },
      },
      {
        method: 'PUT',
        path: '/reminders/rem-chat1',
        body: { sessionId: 'sess-alpha-chat2', title: 'r2' },
      },
      { method: 'POST', path: '/reminders/rem-chat1/cancel?sessionId=sess-alpha-chat2' },
      { method: 'POST', path: '/reminders/rem-chat1/run?sessionId=sess-alpha-chat2' },
      { method: 'DELETE', path: '/reminders/rem-chat1?sessionId=sess-alpha-chat2' },
    ]

    for (const c of overrideCases) {
      const res = await h.handler({
        method: c.method,
        path: c.path,
        ...(c.body ? { body: c.body } : {}),
        authorization: h.cliAuthHeader,
        sessionId: 'sess-alpha-chat1',
        sessionProof: proofA,
      })
      expect(res.status, `${c.method} ${c.path}`).toBe(403)
      expect(res.body, `${c.method} ${c.path}`).toMatchObject({
        ok: false,
        code: 'session_identity_mismatch',
      })
    }

    // 3. Config-target route PATCH /schedules/:id/rule with body.sessionId is NOT falsely blocked for Admin CLI
    const ruleUpdate = await h.handler({
      method: 'PATCH',
      path: '/schedules/sch-1/rule',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-admin-live',
      body: { targetKind: 'session', sessionId: 'sess-alpha-chat2' },
    })
    expect(ruleUpdate.status).toBe(200)
  })

  it('preserves stored runtime profile env across Admin CLI `runtime profile update` and masks Admin CLI write responses', async () => {
    const h = buildSecurityHarness()

    // 1. Direct RuntimeProfileStore + end-to-end Admin CLI `workmate runtime profile update`
    const profileDir = makeTempDir('workmate-prof-store-')
    const storedSecretVal = 'stored-secret-original'
    const storedUrlVal = 'https://orig.example.invalid/v1'
    const codexSpec = {
      id: 'codex',
      kind: 'codex-app-server' as const,
      enabled: true,
      displayName: 'Codex',
      description: '',
      providerId: 'codex',
      command: 'codex',
      args: [],
      env: {},
      stripSshEnv: false,
      defaultModel: 'o3',
      defaultReasoningEffort: 'medium',
      fallbackModels: [],
    }
    const profileStore = new RuntimeProfileStore({
      dataDir: profileDir,
      specs: [codexSpec],
      processEnv: {},
    })
    profileStore.upsert({
      id: 'p1',
      runtimeId: 'codex',
      name: 'Primary Codex',
      env: {
        GEMINI_API_KEY: storedSecretVal,
        OPENAI_BASE_URL: storedUrlVal,
      },
    })

    // Direct store-level guard: literal '***' never overwrites stored secret or non-secret env
    profileStore.upsert({
      id: 'p1',
      runtimeId: 'codex',
      name: 'Primary Codex',
      env: {
        GEMINI_API_KEY: '***',
        OPENAI_BASE_URL: '***',
      },
    })
    expect(profileStore.get('codex', 'p1')?.env).toEqual({
      GEMINI_API_KEY: storedSecretVal,
      OPENAI_BASE_URL: storedUrlVal,
    })

    // Wire real RuntimeProfileStore into harness runtimes
    vi.spyOn(h.runtimes, 'listProfiles').mockImplementation((rid) => profileStore.listPublic(rid))
    vi.spyOn(h.runtimes, 'getProfile').mockImplementation((rid, pid) => profileStore.getPublic(rid, pid))
    vi.spyOn(h.runtimes, 'upsertProfile').mockImplementation(async (input) => {
      const saved = profileStore.upsert(input)
      return profileStore.getPublic(saved.runtimeId, saved.id)!
    })

    const admitter: ConnectionAdmitter = {
      admit: () => ({ rejection: 401 }),
    }
    const httpHandler = createLarkHttpHandler(
      (h.manager as { ctx: Context }).ctx,
      admitter,
      h.manager,
    )
    const server = createServer((req, res) => {
      void httpHandler(req, res)
    })
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
    const addr = server.address() as { port: number }
    const endpointFile = join(profileDir, 'cli-endpoint.json')
    writeFileSync(
      endpointFile,
      JSON.stringify({
        apiBaseUrl: `http://127.0.0.1:${addr.port}/api/workmate`,
        token: h.cliAuth.token,
      }),
      'utf8',
    )

    const hereDir = dirname(fileURLToPath(import.meta.url))
    const cliEntry = resolve(hereDir, '../../cli/bin/workmate.mjs')
    const runAdminCli = async (args: readonly string[]) => {
      const { stdout } = await execFileAsync(process.execPath, [cliEntry, ...args], {
        env: loopbackCliEnv({
          WORKMATE_ENDPOINT_FILE: endpointFile,
          WORKMATE_CLI_RETRY_MAX_MS: '0',
          DSH_IN_AGENT_SESSION: '1',
          DSH_SESSION_ID: 'sess-admin-live',
        }),
        timeout: 15_000,
      })
      return JSON.parse(stdout) as Record<string, unknown>
    }

    try {
      // 1a. Update model only: stored secret & non-secret env remain untouched, response is masked
      const updModel = await runAdminCli(['runtime', 'profile', 'update', 'codex', 'p1', '--model', 'o3'])
      expect(updModel.ok).toBe(true)
      expect((updModel.profile as { env?: Record<string, string> }).env).toEqual({
        GEMINI_API_KEY: '***',
        OPENAI_BASE_URL: '***',
      })
      expect(profileStore.get('codex', 'p1')?.env).toEqual({
        GEMINI_API_KEY: storedSecretVal,
        OPENAI_BASE_URL: storedUrlVal,
      })

      // 1b. Update single --env: existing secret & non-secret env preserved, new key added
      const updEnv = await runAdminCli([
        'runtime',
        'profile',
        'update',
        'codex',
        'p1',
        '--env',
        'EXTRA_FLAG=1',
      ])
      expect(updEnv.ok).toBe(true)
      expect((updEnv.profile as { env?: Record<string, string> }).env).toEqual({
        GEMINI_API_KEY: '***',
        OPENAI_BASE_URL: '***',
        EXTRA_FLAG: '***',
      })
      expect(profileStore.get('codex', 'p1')?.env).toEqual({
        GEMINI_API_KEY: storedSecretVal,
        OPENAI_BASE_URL: storedUrlVal,
        EXTRA_FLAG: '1',
      })

      // 1c. --remove-env deletes only the requested key while preserving stored secrets
      const remEnv = await runAdminCli([
        'runtime',
        'profile',
        'update',
        'codex',
        'p1',
        '--remove-env',
        'EXTRA_FLAG',
      ])
      expect(remEnv.ok).toBe(true)
      expect(profileStore.get('codex', 'p1')?.env).toEqual({
        GEMINI_API_KEY: storedSecretVal,
        OPENAI_BASE_URL: storedUrlVal,
      })
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }

    // 2. All 5 write endpoints mask secrets for Admin CLI and keep plaintext for Owner Web
    const postProfileAdmin = await h.handler({
      method: 'POST',
      path: '/runtime-profiles',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-admin-live',
      body: {
        runtimeId: 'codex',
        name: 'Created By Admin',
        env: { OPENAI_BASE_URL: storedUrlVal },
      },
    })
    expect(postProfileAdmin.status).toBe(201)
    expect((postProfileAdmin.body as { profile: { env?: Record<string, string> } }).profile.env).toEqual({
      OPENAI_BASE_URL: '***',
    })

    const postProfileOwner = await h.handler({
      method: 'POST',
      path: '/runtime-profiles',
      authorization: h.ownerAuthHeader,
      body: {
        runtimeId: 'codex',
        name: 'Created By Owner',
        env: { OPENAI_BASE_URL: storedUrlVal },
      },
    })
    expect(postProfileOwner.status).toBe(201)
    expect((postProfileOwner.body as { profile: { env?: Record<string, string> } }).profile.env).toEqual({
      OPENAI_BASE_URL: storedUrlVal,
    })

    const putIdentityAdmin = await h.handler({
      method: 'PUT',
      path: '/identity/config',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-admin-live',
      body: { enabled: true },
    })
    expect(putIdentityAdmin.status).toBe(200)
    expect(JSON.stringify(putIdentityAdmin.body)).not.toContain('ghp_demo_plaintext_secret')
    expect(JSON.stringify(putIdentityAdmin.body)).not.toContain('svc_demo_secret')
    expect(JSON.stringify(putIdentityAdmin.body)).not.toContain('tok_demo_secret')

    const putIdentityOwner = await h.handler({
      method: 'PUT',
      path: '/identity/config',
      authorization: h.ownerAuthHeader,
      body: { enabled: true },
    })
    expect(putIdentityOwner.status).toBe(200)
    expect(JSON.stringify(putIdentityOwner.body)).toContain('ghp_demo_plaintext_secret')

    const postToolAdmin = await h.handler({
      method: 'POST',
      path: '/identity/tools',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-admin-live',
      body: { name: 'gh', enabled: true, mode: 'isolated-home' },
    })
    expect(postToolAdmin.status).toBe(200)
    expect(JSON.stringify(postToolAdmin.body)).not.toContain('ghp_demo_plaintext_secret')
    expect(JSON.stringify(postToolAdmin.body)).not.toContain('tok_demo_secret')

    const delToolAdmin = await h.handler({
      method: 'DELETE',
      path: '/identity/tools/demo-other',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-admin-live',
    })
    expect(delToolAdmin.status).toBe(200)
    expect(JSON.stringify(delToolAdmin.body)).not.toContain('ghp_demo_plaintext_secret')

    const delToolOwner = await h.handler({
      method: 'DELETE',
      path: '/identity/tools/demo-other',
      authorization: h.ownerAuthHeader,
    })
    expect(delToolOwner.status).toBe(200)
    expect(JSON.stringify(delToolOwner.body)).toContain('ghp_demo_plaintext_secret')
  })

  it('validates explicit replyToMessageId target chat on POST /agent/send for restricted sessions (fail-closed on foreign/missing/error)', async () => {
    const h = buildSecurityHarness()
    const proofChat1 = h.cliAuth.signSessionProof('sess-alpha-chat1')

    // 1. Cross-chat replyToMessageId with omitted chatId -> 403 cross_scope_send_forbidden, agentSend NOT called
    const foreignReply = await h.handler({
      method: 'POST',
      path: '/agent/send',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-alpha-chat1',
      sessionProof: proofChat1,
      body: { replyToMessageId: 'om_msg_chat2', text: 'smuggled reply' },
    })
    expect(foreignReply.status).toBe(403)
    expect(foreignReply.body).toMatchObject({ ok: false, code: 'cross_scope_send_forbidden' })
    expect(h.sendCalls).toHaveLength(0)

    // 2. Cross-chat replyToMessageId even when own chatId is explicitly provided -> 403
    const foreignWithOwnChat = await h.handler({
      method: 'POST',
      path: '/agent/send',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-alpha-chat1',
      sessionProof: proofChat1,
      body: { chatId: 'oc_chat_1', replyToMessageId: 'om_msg_chat2', text: 'smuggled' },
    })
    expect(foreignWithOwnChat.status).toBe(403)
    expect(foreignWithOwnChat.body).toMatchObject({ ok: false, code: 'cross_scope_send_forbidden' })
    expect(h.sendCalls).toHaveLength(0)

    // 3. Missing message, message without chatId, or lookup error -> fail-closed 403
    for (const badMsgId of ['om_nonexistent', 'om_msg_no_chat', 'om_msg_throw']) {
      const denied = await h.handler({
        method: 'POST',
        path: '/agent/send',
        authorization: h.cliAuthHeader,
        sessionId: 'sess-alpha-chat1',
        sessionProof: proofChat1,
        body: { replyToMessageId: badMsgId, text: 'fail-closed check' },
      })
      expect(denied.status, badMsgId).toBe(403)
      expect(denied.body, badMsgId).toMatchObject({ ok: false, code: 'cross_scope_send_forbidden' })
    }
    expect(h.sendCalls).toHaveLength(0)

    // 4. Same-chat message reply -> 200 allowed
    const sameChatReply = await h.handler({
      method: 'POST',
      path: '/agent/send',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-alpha-chat1',
      sessionProof: proofChat1,
      body: { replyToMessageId: 'om_msg_chat1', text: 'legit same-chat reply' },
    })
    expect(sameChatReply.status).toBe(200)
    expect(h.sendCalls).toHaveLength(1)

    // 5. Replying to current session's bound anchor (`om_r1`) hits fast-path without extra lookup
    const lookupCountBefore = h.getMessageCalls.length
    const anchorReply = await h.handler({
      method: 'POST',
      path: '/agent/send',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-alpha-chat1',
      sessionProof: proofChat1,
      body: { replyToMessageId: 'om_r1', text: 'anchor reply' },
    })
    expect(anchorReply.status).toBe(200)
    expect(h.getMessageCalls.length).toBe(lookupCountBefore)

    // 6. Schedule multi-target session allows replyToMessageId in bound schedule target chat, blocks unbound chat
    const schedAllowedReply = await h.handler({
      method: 'POST',
      path: '/agent/send',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-schedule-multi',
      body: { replyToMessageId: 'om_msg_chat2', text: 'scheduled reply' },
    })
    expect(schedAllowedReply.status).toBe(200)

    const schedDeniedReply = await h.handler({
      method: 'POST',
      path: '/agent/send',
      authorization: h.cliAuthHeader,
      sessionId: 'sess-schedule-multi',
      body: { replyToMessageId: 'om_msg_chat3', text: 'unbound chat reply' },
    })
    expect(schedDeniedReply.status).toBe(403)
    expect(schedDeniedReply.body).toMatchObject({ ok: false, code: 'cross_scope_send_forbidden' })
  })
})
