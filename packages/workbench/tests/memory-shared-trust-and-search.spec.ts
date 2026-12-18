import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import { findSimilarMemoryPairs } from '@workmate/channel-lark'
import { afterEach, describe, expect, it } from 'vitest'
import type { LarkBridgeManager } from '../src/bridge-manager.js'
import { ensureCliAuthEndpoint, ensureOperatorAuth } from '../src/cli-support.js'
import { createLarkHttpHandler, type ConnectionAdmitter } from '../src/http-api.js'
import { MAX_SEARCH_RECALL_RECORD_COUNT, MemoryService } from '../src/memory-service.js'
import {
  canAccessPeerMemoryEntry,
  resolveTrustedMemoryScopes,
} from '../src/memory-trust.js'
import { LarkBridgeStore } from '../src/store.js'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeTempDir(prefix = 'workmate-pr2b-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function invokeHandler(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<boolean>,
  options: {
    method?: string
    url: string
    headers?: Record<string, string>
    body?: unknown
  },
): Promise<{ status: number; json: Record<string, unknown> }> {
  const payload = options.body === undefined ? '' : JSON.stringify(options.body)
  const req = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : []) as IncomingMessage
  req.method = options.method ?? 'GET'
  req.url = options.url
  req.headers = {
    ...(payload ? { 'content-type': 'application/json' } : {}),
    ...options.headers,
  }

  let statusCode = 200
  let rawBody = ''
  const res = {
    writeHead(status: number) {
      statusCode = status
      return this
    },
    end(chunk?: string | Buffer) {
      if (chunk) rawBody += chunk.toString()
      return this
    },
  } as unknown as ServerResponse

  await handler(req, res)
  return {
    status: statusCode,
    json: rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {},
  }
}

function buildSharedTrustHarness() {
  const dataDir = makeTempDir('workmate-pr2b-data-')
  const repoShared = makeTempDir('workmate-pr2b-shared-repo-')
  const repoSoloB = makeTempDir('workmate-pr2b-solo-b-')
  const store = new LarkBridgeStore(dataDir)
  const memory = new MemoryService(dataDir, store)
  const cliAuth = ensureCliAuthEndpoint(dataDir, 'http://127.0.0.1:1')
  const operatorAuth = ensureOperatorAuth(dataDir)

  store.attachBotOpenIdProvider((botId) => {
    if (botId === 'bot-a') return 'ou_demo_bot_a'
    if (botId === 'bot-b') return 'ou_demo_bot_b'
    if (botId === 'bot-c') return 'ou_demo_bot_c'
    return undefined
  })

  store.upsertBot({
    id: 'bot-a',
    name: '恒月',
    enabled: true,
    larkAppId: 'cli_demo_bot_a',
    larkAppSecret: 'sec_demo_bot_a',
    defaultWorkingDir: repoShared,
  })
  store.upsertBot({
    id: 'bot-b',
    name: '霜月',
    enabled: true,
    larkAppId: 'cli_demo_bot_b',
    larkAppSecret: 'sec_demo_bot_b',
    defaultWorkingDir: repoShared,
  })
  store.upsertBot({
    id: 'bot-c',
    name: '孤岛',
    enabled: true,
    larkAppId: 'cli_demo_bot_c',
    larkAppSecret: 'sec_demo_bot_c',
    defaultWorkingDir: repoSoloB,
  })

  // Chat 1: Mutual trust between bot-a and bot-b, both bound to repoShared
  store.upsertGroup({
    botId: 'bot-a',
    chatId: 'oc_team_alpha',
    chatName: '协作群 Alpha',
    enabled: true,
    workingDir: repoShared,
    collab: {
      enabled: true,
      role: 'member',
      peers: [{ openId: 'ou_demo_bot_b', name: '霜月', localBotId: 'bot-b', larkAppId: 'cli_demo_bot_b' }],
    },
  })
  store.upsertGroup({
    botId: 'bot-b',
    chatId: 'oc_team_alpha',
    chatName: '协作群 Alpha',
    enabled: true,
    workingDir: repoShared,
    collab: {
      enabled: true,
      role: 'member',
      peers: [{ openId: 'ou_demo_bot_a', name: '恒月', localBotId: 'bot-a', larkAppId: 'cli_demo_bot_a' }],
    },
  })

  // Chat 2: Private chat where ONLY bot-b is configured (NO mutual trust with bot-a)
  store.upsertGroup({
    botId: 'bot-b',
    chatId: 'oc_private_b',
    chatName: 'B 独立群',
    enabled: true,
    workingDir: repoSoloB,
    collab: {
      enabled: false,
      role: 'member',
      peers: [],
    },
  })

  // Chat 3: One-way whitelist (bot-a lists bot-c, but bot-c does NOT list bot-a -> MUST NOT trust)
  store.upsertGroup({
    botId: 'bot-a',
    chatId: 'oc_oneway_ac',
    chatName: '单向群',
    enabled: true,
    workingDir: repoSoloB,
    collab: {
      enabled: true,
      role: 'member',
      peers: [{ openId: 'ou_demo_bot_c', name: '孤岛', localBotId: 'bot-c', larkAppId: 'cli_demo_bot_c' }],
    },
  })
  store.upsertGroup({
    botId: 'bot-c',
    chatId: 'oc_oneway_ac',
    chatName: '单向群',
    enabled: true,
    workingDir: repoSoloB,
    collab: {
      enabled: true,
      autoLocalPeers: false,
      role: 'member',
      peers: [],
    },
  })

  const manager = {
    store,
    memory,
    cliAuth,
    operatorAuth,
    resolveCliSessionIdentity: (raw?: string) => {
      const trimmed = raw?.trim()
      if (!trimmed) return { provided: false, unresolved: false }
      return {
        canonicalSessionId: trimmed,
        provided: true,
        unresolved: false,
        rawSessionId: trimmed,
      }
    },
    resolveAgentContext: (sid?: string) => {
      if (sid === 'sess-a') {
        return {
          bound: true,
          source: 'session_binding',
          botId: 'bot-a',
          chatId: 'oc_team_alpha',
          workingDir: repoShared,
        }
      }
      if (sid === 'sess-b') {
        return {
          bound: true,
          source: 'session_binding',
          botId: 'bot-b',
          chatId: 'oc_team_alpha',
          workingDir: repoShared,
        }
      }
      return { bound: false }
    },
  } as unknown as LarkBridgeManager

  const admitter: ConnectionAdmitter = { admit: () => null }
  const handler = createLarkHttpHandler({} as Context, admitter, manager)

  return {
    dataDir,
    repoShared,
    repoSoloB,
    store,
    memory,
    cliAuth,
    operatorAuth,
    handler,
    agentHeaders: { authorization: `Bearer ${cliAuth.token}` },
    hostHeaders: {
      authorization: `Bearer ${cliAuth.token}`,
      'x-workmate-operator': operatorAuth.token,
    },
  }
}

describe('PR-2B Suite 1: (botId, scope, scopeId) 3-tuple mutual-trust isolation & DTO attribution', () => {
  it('shares trusted chat/workspace memories across mutual peers while blocking cross-chat, solo-workspace, bot-private, one-way peers & explicit --bot', async () => {
    const h = buildSharedTrustHarness()
    try {
      const scopesA = resolveTrustedMemoryScopes(h.store, 'bot-a')
      expect(scopesA).toEqual([
        {
          botId: 'bot-b',
          chatIds: ['oc_team_alpha'],
          workspaceDirs: [h.repoShared],
        },
      ])

      // Seed memories across all isolation boundaries
      const bTrustedChat = h.memory.upsert({
        botId: 'bot-b',
        scope: 'chat',
        scopeId: 'oc_team_alpha',
        type: 'feedback',
        title: 'Alpha 群发布前必跑四门禁',
        content: '所有 PR 提审前必须跑通 build/typecheck/test/check:privacy。',
        tags: ['gate', 'release'],
      }).entry
      const bTrustedWorkspace = h.memory.upsert({
        botId: 'bot-b',
        scope: 'workspace',
        scopeId: h.repoShared,
        type: 'project',
        title: '共享仓库 SQLite WAL 约定',
        content: '共享工作区统一使用单库 WAL 模式并禁止裸连接。',
        tags: ['sqlite'],
      }).entry
      const bUntrustedChat = h.memory.upsert({
        botId: 'bot-b',
        scope: 'chat',
        scopeId: 'oc_private_b',
        type: 'feedback',
        title: 'B 独立群机密规则',
        content: '绝不可泄露给 bot-a 的独立群内容。',
      }).entry
      const bUntrustedWorkspace = h.memory.upsert({
        botId: 'bot-b',
        scope: 'workspace',
        scopeId: h.repoSoloB,
        type: 'project',
        title: 'B 独立仓库内部方案',
        content: 'bot-a 未与 bot-b 共同绑定该目录，不可见。',
      }).entry
      const bPrivateBot = h.memory.upsert({
        botId: 'bot-b',
        scope: 'bot',
        type: 'user',
        title: 'B 全局私人偏好',
        content: 'scope=bot 永不跨智能体共享。',
      }).entry
      const cOneWayChat = h.memory.upsert({
        botId: 'bot-c',
        scope: 'chat',
        scopeId: 'oc_oneway_ac',
        type: 'feedback',
        title: '单向白名单群记录',
        content: '仅单向配置，不构成互信。',
      }).entry

      // Direct 3-tuple helper checks
      expect(canAccessPeerMemoryEntry(h.store, 'bot-a', bTrustedChat)).toBe(true)
      expect(canAccessPeerMemoryEntry(h.store, 'bot-a', bTrustedWorkspace)).toBe(true)
      expect(canAccessPeerMemoryEntry(h.store, 'bot-a', bUntrustedChat)).toBe(false)
      expect(canAccessPeerMemoryEntry(h.store, 'bot-a', bUntrustedWorkspace)).toBe(false)
      expect(canAccessPeerMemoryEntry(h.store, 'bot-a', bPrivateBot)).toBe(false)
      expect(canAccessPeerMemoryEntry(h.store, 'bot-a', cOneWayChat)).toBe(false)

      // 1. Layer 1 first-turn reminder sees trusted peer chat + workspace, zero leakage
      const reminderAlpha = h.memory.composeFirstTurnReminder({
        botId: 'bot-a',
        chatId: 'oc_team_alpha',
        workingDir: h.repoShared,
      })
      expect(reminderAlpha).toContain('Alpha 群发布前必跑四门禁')
      expect(reminderAlpha).toContain('共享仓库 SQLite WAL 约定')
      expect(reminderAlpha).not.toContain('B 独立群机密规则')
      expect(reminderAlpha).not.toContain('B 独立仓库内部方案')
      expect(reminderAlpha).not.toContain('B 全局私人偏好')
      expect(reminderAlpha).not.toContain('单向白名单群记录')

      // Context isolation: when bot-a is in another chat (not oc_team_alpha), Alpha chat memory must NOT inject
      const reminderOtherChat = h.memory.composeFirstTurnReminder({
        botId: 'bot-a',
        chatId: 'oc_other_unrelated',
        workingDir: h.repoShared,
      })
      expect(reminderOtherChat).toContain('共享仓库 SQLite WAL 约定')
      expect(reminderOtherChat).not.toContain('Alpha 群发布前必跑四门禁')

      // 2. HTTP GET /memory?sessionId=sess-a returns trusted peer entries annotated with Wire DTO ownership
      const listRes = await invokeHandler(h.handler, {
        url: '/api/workmate/memory?sessionId=sess-a',
        headers: h.agentHeaders,
      })
      expect(listRes.status).toBe(200)
      const listEntries = listRes.json.entries as Array<Record<string, unknown>>
      const listedIds = listEntries.map((e) => e.id)
      expect(listedIds).toContain(bTrustedChat.id)
      expect(listedIds).toContain(bTrustedWorkspace.id)
      expect(listedIds).not.toContain(bUntrustedChat.id)
      expect(listedIds).not.toContain(bUntrustedWorkspace.id)
      expect(listedIds).not.toContain(bPrivateBot.id)
      expect(listedIds).not.toContain(cOneWayChat.id)

      const sharedChatWire = listEntries.find((e) => e.id === bTrustedChat.id)!
      expect(sharedChatWire.ownerBotId).toBe('bot-b')
      expect(sharedChatWire.ownerBotName).toBe('霜月')
      expect(sharedChatWire.isSharedFromPeer).toBe(true)

      // 3. GET /memory/facets reflects trusted shared entries accurately (zero bot-private leak)
      const facetsRes = await invokeHandler(h.handler, {
        url: '/api/workmate/memory/facets?sessionId=sess-a',
        headers: h.agentHeaders,
      })
      expect(facetsRes.status).toBe(200)
      const facets = facetsRes.json.facets as { activeCount: number; scopes: { globalCount: number; chatTotal: number; workspaceTotal: number } }
      expect(facets.activeCount).toBe(2)
      expect(facets.scopes.globalCount).toBe(0)
      expect(facets.scopes.chatTotal).toBe(1)
      expect(facets.scopes.workspaceTotal).toBe(1)

      // 4. GET /memory/:id allows trusted shared entry, rejects private/cross-chat/one-way with 403 & 0 recall bump
      const okGet = await invokeHandler(h.handler, {
        url: `/api/workmate/memory/${encodeURIComponent(bTrustedChat.id)}?sessionId=sess-a&recordRecall=0`,
        headers: h.agentHeaders,
      })
      expect(okGet.status).toBe(200)
      expect((okGet.json.entry as Record<string, unknown>).isSharedFromPeer).toBe(true)

      for (const forbidden of [bUntrustedChat, bUntrustedWorkspace, bPrivateBot, cOneWayChat]) {
        const beforeRecall = h.memory.get(forbidden.id, { recordRecall: false })!.recallCount
        const deniedRes = await invokeHandler(h.handler, {
          url: `/api/workmate/memory/${encodeURIComponent(forbidden.id)}?sessionId=sess-a`,
          headers: h.agentHeaders,
        })
        expect(deniedRes.status).toBe(403)
        expect(deniedRes.json.code).toBe('memory_cross_bot_forbidden')
        expect(h.memory.get(forbidden.id, { recordRecall: false })!.recallCount).toBe(beforeRecall)
      }

      // 5. Explicit cross-bot --bot bot-b from bot-a session STILL returns 403
      const explicitCrossBot = await invokeHandler(h.handler, {
        url: '/api/workmate/memory?sessionId=sess-a&botId=bot-b',
        headers: h.agentHeaders,
      })
      expect(explicitCrossBot.status).toBe(403)
      expect(explicitCrossBot.json.code).toBe('memory_cross_bot_forbidden')

      // 6. bot-a MEMORY.md mirror includes trusted peer entries with `[共享 · 来自霜月]` and excludes B's private/other-chat entries
      h.memory.ensureMarkdownMirror('bot-a')
      const mdA = readFileSync(h.memory.memoryMarkdownPath('bot-a'), 'utf8')
      expect(mdA).toContain('Alpha 群发布前必跑四门禁')
      expect(mdA).toContain('[共享 · 来自霜月]')
      expect(mdA).toContain('共享仓库 SQLite WAL 约定')
      expect(mdA).not.toContain('B 独立群机密规则')
      expect(mdA).not.toContain('B 全局私人偏好')
    } finally {
      h.store.close()
    }
  })

  it('folds duplicate shared titles by pinned > own > lastVerifiedAtMs and supports collab_teams bindings', () => {
    const dataDir = makeTempDir('workmate-pr2b-team-')
    const repoTeam = makeTempDir('workmate-pr2b-team-repo-')
    const store = new LarkBridgeStore(dataDir)
    const memory = new MemoryService(dataDir, store)
    try {
      store.attachBotOpenIdProvider((botId) =>
        botId === 'bot-a' ? 'ou_demo_ta' : botId === 'bot-b' ? 'ou_demo_tb' : undefined,
      )
      store.upsertBot({
        id: 'bot-a',
        name: '恒月',
        enabled: true,
        groupAccessMode: 'all_joined',
        larkAppId: 'cli_demo_ta',
        larkAppSecret: 'sec_demo_ta',
        defaultWorkingDir: repoTeam,
      })
      store.upsertBot({
        id: 'bot-b',
        name: '霜月',
        enabled: true,
        groupAccessMode: 'all_joined',
        larkAppId: 'cli_demo_tb',
        larkAppSecret: 'sec_demo_tb',
        defaultWorkingDir: repoTeam,
      })
      store.mergeDiscoveredChats('bot-a', [{ chatId: 'oc_team_bound', name: '小队绑定群' }])
      store.mergeDiscoveredChats('bot-b', [{ chatId: 'oc_team_bound', name: '小队绑定群' }])
      store.upsertCollabTeam({
        id: 'team-dev',
        name: '研发小队',
        members: [
          { memberId: 'm-a', botId: 'bot-a', roleName: 'Leader', enabled: true },
          { memberId: 'm-b', botId: 'bot-b', roleName: 'Verifier', enabled: true },
        ],
        coordinatorMemberId: 'm-a',
      })
      store.upsertCollabTeamBinding({
        chatId: 'oc_team_bound',
        teamId: 'team-dev',
        workingDir: repoTeam,
      })

      // Discovered membership via team binding makes both bots mutually trusted in oc_team_bound
      const scopes = resolveTrustedMemoryScopes(store, 'bot-a')
      expect(scopes).toEqual([
        {
          botId: 'bot-b',
          chatIds: ['oc_team_bound'],
          workspaceDirs: [repoTeam],
        },
      ])

      // Insert duplicate same-title entries directly in repo (bypassing upsert idempotency) to test folding priority
      const ownNormal = store.upsertMemoryEntry(
        {
          botId: 'bot-a',
          scope: 'chat',
          scopeId: 'oc_team_bound',
          type: 'project',
          title: '发布回滚手册',
          content: '自有未置顶版本',
          pinned: false,
        },
        1000,
      ).entry
      const peerPinned = store.upsertMemoryEntry(
        {
          botId: 'bot-b',
          scope: 'chat',
          scopeId: 'oc_team_bound',
          type: 'project',
          title: '发布回滚手册',
          content: '队友置顶权威版本',
          pinned: true,
        },
        1000,
      ).entry

      const reminder = memory.composeFirstTurnReminder({
        botId: 'bot-a',
        chatId: 'oc_team_bound',
        workingDir: repoTeam,
      })
      // Pinned peer entry wins over unpinned own entry and appears only once
      expect(reminder).toContain(peerPinned.id)
      expect(reminder).not.toContain(ownNormal.id)
    } finally {
      store.close()
    }
  })
})

describe('PR-2B Suite 2: shared idempotent upsert, callerBotId accounting, mirror cascade & cross-peer supersede guards', () => {
  it('updates trusted peer shared entry in place on same-title upsert, attributes MutationTracker to callerBotId, refreshes both mirrors, and enforces supersede/delete guards', async () => {
    const h = buildSharedTrustHarness()
    try {
      const original = h.memory.upsert({
        botId: 'bot-b',
        scope: 'chat',
        scopeId: 'oc_team_alpha',
        type: 'feedback',
        title: '群内值班交接规范',
        content: '旧版交接说明。',
        tags: ['oncall'],
      }).entry

      const trackerA = h.memory.beginMutationTracker('bot-a')
      const trackerB = h.memory.beginMutationTracker('bot-b')

      // 1. bot-a upserts same title in trusted shared chat -> idempotent in-place update preserving owner bot-b
      const upsertRes = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/api/workmate/memory',
        headers: h.agentHeaders,
        body: {
          sessionId: 'sess-a',
          scope: 'chat',
          scopeId: 'oc_team_alpha',
          type: 'feedback',
          title: '群内值班交接规范',
          content: '新版交接说明：必须附上待跟进清单。',
          tags: ['oncall', 'handoff'],
        },
      })
      expect(upsertRes.status).toBe(200)
      expect(upsertRes.json.action).toBe('updated')
      const updatedEntry = upsertRes.json.entry as Record<string, unknown>
      expect(updatedEntry.id).toBe(original.id)
      expect(updatedEntry.ownerBotId).toBe('bot-b')
      expect(updatedEntry.isSharedFromPeer).toBe(true)

      // Accounting credited strictly to caller (bot-a), NOT owner (bot-b)
      expect(trackerA.snapshot().updated).toBe(1)
      expect(trackerB.snapshot().updated).toBe(0)

      // Both bot-a and bot-b MEMORY.md mirrors refreshed automatically
      const mdA = readFileSync(h.memory.memoryMarkdownPath('bot-a'), 'utf8')
      const mdB = readFileSync(h.memory.memoryMarkdownPath('bot-b'), 'utf8')
      expect(mdA).toContain('新版交接说明：必须附上待跟进清单')
      expect(mdB).toContain('新版交接说明：必须附上待跟进清单')

      // 2. Cross-peer verify succeeds for shared entry and credits bot-a
      const verifyRes = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/api/workmate/memory/verify',
        headers: h.agentHeaders,
        body: { sessionId: 'sess-a', ids: [original.id] },
      })
      expect(verifyRes.status).toBe(200)
      expect(verifyRes.json.verifiedIds).toEqual([original.id])
      expect(trackerA.snapshot().verified).toBe(1)

      // 3. Cross-peer PUT cannot archive or downgrade peer shared memory to scope='bot' or untrusted chat
      const archiveViaPut = await invokeHandler(h.handler, {
        method: 'PUT',
        url: `/api/workmate/memory/${encodeURIComponent(original.id)}`,
        headers: h.agentHeaders,
        body: { sessionId: 'sess-a', status: 'archived' },
      })
      expect(archiveViaPut.status).toBe(403)
      expect(archiveViaPut.json.code).toBe('memory_cross_bot_forbidden')

      const downgradeScope = await invokeHandler(h.handler, {
        method: 'PUT',
        url: `/api/workmate/memory/${encodeURIComponent(original.id)}`,
        headers: h.agentHeaders,
        body: { sessionId: 'sess-a', scope: 'bot' },
      })
      expect(downgradeScope.status).toBe(403)
      expect(downgradeScope.json.code).toBe('memory_cross_bot_forbidden')

      // 3b. Cross-peer POST /memory with explicit peer id cannot hijack scope to 'bot' or untrusted chat
      const hijackViaUpsert = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/api/workmate/memory',
        headers: h.agentHeaders,
        body: {
          sessionId: 'sess-a',
          id: original.id,
          scope: 'bot',
          type: 'feedback',
          title: '尝试劫持作用域',
          content: '应被 403 拦截',
        },
      })
      expect(hijackViaUpsert.status).toBe(403)
      expect(hijackViaUpsert.json.code).toBe('memory_cross_bot_forbidden')

      // 3c. Cross-peer POST /memory --supersedes with default scope='bot' or untrusted chat MUST roll back atomically (403, original stays active, 0 orphan rows)
      const countBeforeUpsertSupersede = h.store.listMemoryEntries({ status: 'all', limit: 500 }).length

      const supersedeDefaultBotScope = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/api/workmate/memory',
        headers: h.agentHeaders,
        body: {
          sessionId: 'sess-a',
          type: 'feedback',
          title: '尝试用私有全局记忆吞噬队友共享记忆',
          content: '未显式传 scope 默认为 bot，必须在事务内被 403 拦截并回滚。',
          supersedesId: original.id,
          supersedeReason: '越权降级作用域',
        },
      })
      expect(supersedeDefaultBotScope.status).toBe(403)
      expect(supersedeDefaultBotScope.json.code).toBe('memory_cross_bot_forbidden')
      expect(h.memory.get(original.id, { recordRecall: false })?.status).toBe('active')
      expect(h.memory.get(original.id, { recordRecall: false })?.supersededBy).toBeUndefined()
      expect(h.store.listMemoryEntries({ status: 'all', limit: 500 })).toHaveLength(
        countBeforeUpsertSupersede,
      )

      const supersedeUntrustedChat = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/api/workmate/memory',
        headers: h.agentHeaders,
        body: {
          sessionId: 'sess-a',
          scope: 'chat',
          scopeId: 'oc_private_b',
          type: 'feedback',
          title: '尝试用非互信群记忆吞噬队友共享记忆',
          content: '目标群不在互信三元组内，必须 403 原子回滚。',
          supersedesId: original.id,
          supersedeReason: '越权跨群替代',
        },
      })
      expect(supersedeUntrustedChat.status).toBe(403)
      expect(supersedeUntrustedChat.json.code).toBe('memory_cross_bot_forbidden')
      expect(h.memory.get(original.id, { recordRecall: false })?.status).toBe('active')
      expect(h.store.listMemoryEntries({ status: 'all', limit: 500 })).toHaveLength(
        countBeforeUpsertSupersede,
      )

      // Direct service-layer supersede into scope='bot' is also blocked atomically by MemoryRepo.applySupersedeTarget
      expect(() =>
        h.memory.supersede(original.id, {
          callerBotId: 'bot-a',
          reason: '服务层越权降级',
          replacement: {
            scope: 'bot',
            type: 'feedback',
            title: '服务层私有替代',
            content: '应被 Repo 事务层拦截。',
          },
        }),
      ).toThrow(/非互信作用域/)
      expect(h.memory.get(original.id, { recordRecall: false })?.status).toBe('active')
      expect(h.store.listMemoryEntries({ status: 'all', limit: 500 })).toHaveLength(
        countBeforeUpsertSupersede,
      )

      // Positive check: POST /memory with supersedesId in the SAME mutually trusted shared chat succeeds cleanly
      const peerUpsertTarget = h.memory.upsert({
        botId: 'bot-b',
        scope: 'chat',
        scopeId: 'oc_team_alpha',
        type: 'project',
        title: '临时共享草稿 v1',
        content: '待通过 upsert --supersedes 替换。',
      }).entry
      const validUpsertSupersede = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/api/workmate/memory',
        headers: h.agentHeaders,
        body: {
          sessionId: 'sess-a',
          scope: 'chat',
          scopeId: 'oc_team_alpha',
          type: 'project',
          title: '共享正式定稿 v2',
          content: '在同一互信群内合法纠偏替代。',
          supersedesId: peerUpsertTarget.id,
          supersedeReason: '同群定稿替换',
        },
      })
      expect(validUpsertSupersede.status).toBe(201)
      expect(h.memory.get(peerUpsertTarget.id, { recordRecall: false })?.status).toBe('superseded')
      expect(h.memory.get(peerUpsertTarget.id, { recordRecall: false })?.supersededBy).toBe(
        (validUpsertSupersede.json.entry as { id: string }).id,
      )
      // Failed rollbacks above did NOT inflate tracker; only validUpsertSupersede credited +1 created & +1 superseded
      expect(trackerA.snapshot().superseded).toBe(1)
      expect(trackerA.snapshot().created).toBe(1)
      expect(trackerB.snapshot().superseded).toBe(0)

      // 4. Cross-peer DELETE (archive or hard=1) is strictly forbidden (owner-only)
      const archiveDel = await invokeHandler(h.handler, {
        method: 'DELETE',
        url: `/api/workmate/memory/${encodeURIComponent(original.id)}?sessionId=sess-a`,
        headers: h.agentHeaders,
      })
      expect(archiveDel.status).toBe(403)
      expect(archiveDel.json.code).toBe('memory_cross_bot_forbidden')

      // 5. Cross-peer supersede succeeds on shared entry, credits caller bot-a, and refreshes both mirrors
      const supRes = await invokeHandler(h.handler, {
        method: 'POST',
        url: `/api/workmate/memory/${encodeURIComponent(original.id)}/supersede`,
        headers: h.agentHeaders,
        body: {
          sessionId: 'sess-a',
          reason: '升级为自动化值班交接单',
          title: '自动化值班交接规范 v2',
          content: '通过交接单模板自动汇总待跟进事项。',
        },
      })
      expect(supRes.status).toBe(200)
      const oldEntry = supRes.json.oldEntry as Record<string, unknown>
      const replacement = supRes.json.replacementEntry as Record<string, unknown>
      expect(oldEntry.status).toBe('superseded')
      expect(oldEntry.supersededBy).toBe(replacement.id)
      expect(replacement.ownerBotId).toBe('bot-a')
      expect(replacement.scope).toBe('chat')
      expect(replacement.scopeId).toBe('oc_team_alpha')
      expect(trackerA.snapshot().superseded).toBe(2)
      expect(trackerA.snapshot().created).toBe(2)
      expect(trackerB.snapshot().superseded).toBe(0)

      // bot-b's MEMORY.md now reflects bot-a's replacement with `[共享 · 来自恒月]` and drops superseded old entry
      const mdBAfter = readFileSync(h.memory.memoryMarkdownPath('bot-b'), 'utf8')
      expect(mdBAfter).toContain('自动化值班交接规范 v2')
      expect(mdBAfter).toContain('[共享 · 来自恒月]')
      expect(mdBAfter).not.toContain('群内值班交接规范')

      trackerA.dispose()
      trackerB.dispose()
    } finally {
      h.store.close()
    }
  })
})

describe('PR-2B Suite 3: authoritative backend TF-IDF semanticEdges DTO', () => {
  it('computes semanticEdges on GET /memory?includeSemanticEdges=1 via channel-lark TF-IDF and omits them when flag is absent', async () => {
    const h = buildSharedTrustHarness()
    try {
      const m1 = h.memory.upsert({
        botId: 'bot-a',
        scope: 'workspace',
        scopeId: h.repoShared,
        type: 'feedback',
        title: '灰度发布 P95 监控验收流程',
        content: '灰度发布阶段持续观察 P95 延迟与错误率 10 分钟无异常后再全量放量。',
      }).entry
      const m2 = h.memory.upsert({
        botId: 'bot-a',
        scope: 'workspace',
        scopeId: h.repoShared,
        type: 'reference',
        title: '热更新灰度指标 P95 放量检查清单',
        content: '灰度发布阶段持续核查 P95 延迟、错误率与回滚阈值无异常再放量。',
      }).entry
      h.memory.upsert({
        botId: 'bot-a',
        scope: 'bot',
        type: 'user',
        title: '咖啡豆烘焙偏好',
        content: '手冲优先选择浅烘埃塞俄比亚水洗豆。',
      })

      // Without flag -> no semanticEdges field
      const plainRes = await invokeHandler(h.handler, {
        url: '/api/workmate/memory?botId=bot-a&status=all',
        headers: h.hostHeaders,
      })
      expect(plainRes.status).toBe(200)
      expect(plainRes.json.semanticEdges).toBeUndefined()

      // With includeSemanticEdges=1 -> returns authoritative TF-IDF semantic edges matching channel-lark
      const edgeRes = await invokeHandler(h.handler, {
        url: '/api/workmate/memory?botId=bot-a&status=all&includeSemanticEdges=1',
        headers: h.hostHeaders,
      })
      expect(edgeRes.status).toBe(200)
      const semanticEdges = edgeRes.json.semanticEdges as Array<{
        source: string
        target: string
        weight: number
        sharedTerms: string[]
        reason: string
      }>
      expect(Array.isArray(semanticEdges)).toBe(true)
      const hit = semanticEdges.find(
        (e) =>
          (e.source === m1.id && e.target === m2.id) ||
          (e.source === m2.id && e.target === m1.id),
      )
      expect(hit).toBeDefined()
      expect(hit!.weight).toBeGreaterThanOrEqual(0.24)
      expect(hit!.sharedTerms.length).toBeGreaterThan(0)
      expect(hit!.reason).toContain('语义相近')

      // Consistent with @workmate/channel-lark findSimilarMemoryPairs SSOT
      const directPairs = findSimilarMemoryPairs(h.memory.list({ botId: 'bot-a', status: 'all' }), {
        minScore: 0.24,
      })
      expect(directPairs.length).toBeGreaterThanOrEqual(1)
    } finally {
      h.store.close()
    }
  })
})

describe('PR-2B Suite 4: contiguous CJK phrase search & Top-3 first-page recall cap', () => {
  it('matches unspaced continuous Chinese queries via subterm fallback while rejecting unrelated noise', () => {
    const h = buildSharedTrustHarness()
    try {
      const loopRule = h.memory.upsert({
        botId: 'bot-a',
        scope: 'chat',
        scopeId: 'oc_team_alpha',
        type: 'feedback',
        title: '小队协作的防循环机制',
        content: '多智能体接力必须携带 hop 计数并在 Step 0 执行防循环拦截。',
      }).entry
      const authRule = h.memory.upsert({
        botId: 'bot-a',
        scope: 'bot',
        type: 'project',
        title: '飞书 OAuth 鉴权请求超时排查',
        content: '排查接口超时与凭据刷新链路。',
      }).entry
      const unrelated = h.memory.upsert({
        botId: 'bot-a',
        scope: 'bot',
        type: 'user',
        title: '小队周五例会时间调整',
        content: '每周五下午三点同步进度。',
      }).entry

      const hit1 = h.memory.list({ botId: 'bot-a', query: '小队协作防循环' })
      expect(hit1.map((e) => e.id)).toContain(loopRule.id)
      expect(hit1.map((e) => e.id)).not.toContain(unrelated.id)

      const hit2 = h.memory.list({ botId: 'bot-a', query: '飞书鉴权超时' })
      expect(hit2.map((e) => e.id)).toContain(authRule.id)
      expect(hit2.map((e) => e.id)).not.toContain(unrelated.id)
    } finally {
      h.store.close()
    }
  })

  it('caps listPage recall_count increments to Top-3 active hits on offset=0 and records 0 recalls on offset>0', () => {
    const h = buildSharedTrustHarness()
    try {
      const ids: string[] = []
      for (let i = 0; i < 20; i++) {
        const entry = h.memory.upsert(
          {
            botId: 'bot-a',
            scope: 'bot',
            type: 'project',
            title: `巡检规范条目 ${String(i + 1).padStart(2, '0')}`,
            content: `这是第 ${i + 1} 条包含统一检索锚点 telemetry_cap_probe 的长期记忆。`,
          },
          1000 + i * 10,
        ).entry
        ids.push(entry.id)
      }

      // First page (offset=0, limit=20) with recordRecall=true -> ONLY Top-3 active entries get recallCount=1
      const page1 = h.memory.listPage(
        { botId: 'bot-a', query: 'telemetry_cap_probe', limit: 20, offset: 0 },
        { recordRecall: true },
      )
      expect(page1.entries).toHaveLength(20)
      expect(MAX_SEARCH_RECALL_RECORD_COUNT).toBe(3)

      const top3Ids = new Set(page1.entries.slice(0, 3).map((e) => e.id))
      let incrementedCount = 0
      for (const id of ids) {
        const latest = h.memory.get(id, { recordRecall: false })!
        if (top3Ids.has(id)) {
          expect(latest.recallCount).toBe(1)
          incrementedCount += 1
        } else {
          expect(latest.recallCount).toBe(0)
        }
      }
      expect(incrementedCount).toBe(3)

      // Second page (offset=10, limit=10) with recordRecall=true -> ZERO additional recall increments
      const page2 = h.memory.listPage(
        { botId: 'bot-a', query: 'telemetry_cap_probe', limit: 10, offset: 10 },
        { recordRecall: true },
      )
      expect(page2.entries).toHaveLength(10)
      for (const id of ids) {
        const latest = h.memory.get(id, { recordRecall: false })!
        expect(latest.recallCount).toBe(top3Ids.has(id) ? 1 : 0)
      }
    } finally {
      h.store.close()
    }
  })
})
