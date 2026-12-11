import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import type { LarkBridgeManager } from '../src/bridge-manager.js'
import { ensureCliAuthEndpoint, ensureOperatorAuth } from '../src/cli-support.js'
import { createLarkHttpHandler, type ConnectionAdmitter } from '../src/http-api.js'
import { MemoryService } from '../src/memory-service.js'
import { LarkBridgeStore } from '../src/store.js'

const execFileAsync = promisify(execFile)
const __dirname = dirname(fileURLToPath(import.meta.url))
const cliEntryPath = resolve(__dirname, '../../cli/bin/workmate.mjs')
const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeTempDir(prefix = 'workmate-mem-auth-'): string {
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

function buildMemoryAuthHarness() {
  const dataDir = makeTempDir('workmate-mem-matrix-')
  const store = new LarkBridgeStore(dataDir)
  const memory = new MemoryService(dataDir, store)
  const cliAuth = ensureCliAuthEndpoint(dataDir, 'http://127.0.0.1:1')
  const operatorAuth = ensureOperatorAuth(dataDir)

  store.upsertBot({
    id: 'bot-a',
    name: '助手 A',
    enabled: true,
    larkAppId: 'cli_demo_a',
    larkAppSecret: 'sec_demo_a',
    defaultWorkingDir: dataDir,
  })
  store.upsertBot({
    id: 'bot-b',
    name: '助手 B',
    enabled: true,
    larkAppId: 'cli_demo_b',
    larkAppSecret: 'sec_demo_b',
    defaultWorkingDir: dataDir,
  })

  const memA = memory.upsert({
    botId: 'bot-a',
    scope: 'bot',
    type: 'project',
    title: 'Bot A 内部规范',
    content: '仅属于 bot-a 的私有记忆。',
    tags: ['bot-a'],
  }).entry
  const memB = memory.upsert({
    botId: 'bot-b',
    scope: 'bot',
    type: 'project',
    title: 'Bot B 内部规范',
    content: '仅属于 bot-b 的私有记忆。',
    tags: ['bot-b'],
  }).entry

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
          chatId: 'oc_demo_a',
          workingDir: dataDir,
        }
      }
      return { bound: false }
    },
  } as unknown as LarkBridgeManager

  const admitter: ConnectionAdmitter = { admit: () => null }
  const handler = createLarkHttpHandler({} as Context, admitter, manager)

  return {
    dataDir,
    store,
    memory,
    cliAuth,
    operatorAuth,
    memA,
    memB,
    manager,
    handler,
  }
}

describe('PR-1C: /memory* dual-side auth matrix & CLI pass-through', () => {
  it('allows Host Terminal Operator (isHostOperator=true) across all 8 endpoints while fail-closing Agent CLI across all 8 endpoints', async () => {
    const h = buildMemoryAuthHarness()
    try {
      const hostHeaders = {
        authorization: `Bearer ${h.cliAuth.token}`,
        'x-workmate-operator': h.operatorAuth.token,
      }
      const agentHeaders = {
        authorization: `Bearer ${h.cliAuth.token}`,
      }

      // ── Side 1: Host Terminal Operator can read & mutate bot-b across ALL 8 endpoints ──
      const hostList = await invokeHandler(h.handler, {
        url: '/api/workmate/memory?botId=bot-b',
        headers: hostHeaders,
      })
      expect(hostList.status).toBe(200)
      expect((hostList.json.entries as Array<{ id: string }>).map((e) => e.id)).toEqual([h.memB.id])

      const hostFacets = await invokeHandler(h.handler, {
        url: '/api/workmate/memory/facets?botId=bot-b',
        headers: hostHeaders,
      })
      expect(hostFacets.status).toBe(200)

      const hostGet = await invokeHandler(h.handler, {
        url: `/api/workmate/memory/${encodeURIComponent(h.memB.id)}?recordRecall=0`,
        headers: hostHeaders,
      })
      expect(hostGet.status).toBe(200)

      const hostCreate = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/api/workmate/memory',
        headers: hostHeaders,
        body: {
          botId: 'bot-b',
          type: 'reference',
          title: '宿主机运维创建的记忆',
          content: '宿主机操作员应能自由管理任意 Bot 记忆。',
        },
      })
      expect(hostCreate.status).toBe(201)
      const hostCreatedId = (hostCreate.json.entry as { id: string }).id

      const hostUpdate = await invokeHandler(h.handler, {
        method: 'PUT',
        url: `/api/workmate/memory/${encodeURIComponent(hostCreatedId)}`,
        headers: hostHeaders,
        body: { content: '宿主机操作员更新成功。' },
      })
      expect(hostUpdate.status).toBe(200)

      const hostVerify = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/api/workmate/memory/verify',
        headers: hostHeaders,
        body: { botId: 'bot-b', ids: [hostCreatedId] },
      })
      expect(hostVerify.status).toBe(200)
      expect(hostVerify.json.verifiedIds).toEqual([hostCreatedId])

      const hostSupersede = await invokeHandler(h.handler, {
        method: 'POST',
        url: `/api/workmate/memory/${encodeURIComponent(hostCreatedId)}/supersede`,
        headers: hostHeaders,
        body: {
          reason: '运维迭代',
          title: '宿主机运维记忆 v2',
          content: '替代后的最新规范。',
        },
      })
      expect(hostSupersede.status).toBe(200)
      const hostReplacementId = (hostSupersede.json.replacementEntry as { id: string }).id

      const hostDelete = await invokeHandler(h.handler, {
        method: 'DELETE',
        url: `/api/workmate/memory/${encodeURIComponent(hostReplacementId)}`,
        headers: hostHeaders,
      })
      expect(hostDelete.status).toBe(200)

      // ── Side 2A: Agent CLI WITHOUT sessionId is rejected with 403 on ALL 8 endpoints ──
      const noSessionChecks = await Promise.all([
        invokeHandler(h.handler, { url: '/api/workmate/memory', headers: agentHeaders }),
        invokeHandler(h.handler, { url: '/api/workmate/memory/facets', headers: agentHeaders }),
        invokeHandler(h.handler, {
          url: `/api/workmate/memory/${encodeURIComponent(h.memA.id)}`,
          headers: agentHeaders,
        }),
        invokeHandler(h.handler, {
          method: 'POST',
          url: '/api/workmate/memory',
          headers: agentHeaders,
          body: { botId: 'bot-a', type: 'feedback', title: '无会话写入', content: '应被拒' },
        }),
        invokeHandler(h.handler, {
          method: 'PUT',
          url: `/api/workmate/memory/${encodeURIComponent(h.memA.id)}`,
          headers: agentHeaders,
          body: { content: '无会话修改' },
        }),
        invokeHandler(h.handler, {
          method: 'POST',
          url: `/api/workmate/memory/${encodeURIComponent(h.memA.id)}/supersede`,
          headers: agentHeaders,
          body: { reason: '无会话纠偏' },
        }),
        invokeHandler(h.handler, {
          method: 'POST',
          url: '/api/workmate/memory/verify',
          headers: agentHeaders,
          body: { botId: 'bot-a', ids: [h.memA.id] },
        }),
        invokeHandler(h.handler, {
          method: 'DELETE',
          url: `/api/workmate/memory/${encodeURIComponent(h.memA.id)}`,
          headers: agentHeaders,
        }),
      ])
      for (const res of noSessionChecks) {
        expect(res.status).toBe(403)
        expect(res.json.code).toBe('memory_session_required')
      }

      // ── Side 2B: Agent CLI bound to bot-a attempting cross-bot access to bot-b gets 403 on ALL 8 endpoints ──
      const beforeRecallB = h.memory.get(h.memB.id, { recordRecall: false })!.recallCount
      const crossBotChecks = await Promise.all([
        invokeHandler(h.handler, {
          url: '/api/workmate/memory?sessionId=sess-a&botId=bot-b',
          headers: agentHeaders,
        }),
        invokeHandler(h.handler, {
          url: '/api/workmate/memory/facets?sessionId=sess-a&botId=bot-b',
          headers: agentHeaders,
        }),
        invokeHandler(h.handler, {
          url: `/api/workmate/memory/${encodeURIComponent(h.memB.id)}?sessionId=sess-a`,
          headers: agentHeaders,
        }),
        invokeHandler(h.handler, {
          method: 'POST',
          url: '/api/workmate/memory',
          headers: agentHeaders,
          body: {
            sessionId: 'sess-a',
            botId: 'bot-b',
            type: 'feedback',
            title: '跨 Bot 写入',
            content: '应被 403 拦截',
          },
        }),
        invokeHandler(h.handler, {
          method: 'PUT',
          url: `/api/workmate/memory/${encodeURIComponent(h.memB.id)}`,
          headers: agentHeaders,
          body: { sessionId: 'sess-a', content: '跨 Bot 篡改' },
        }),
        invokeHandler(h.handler, {
          method: 'POST',
          url: `/api/workmate/memory/${encodeURIComponent(h.memB.id)}/supersede`,
          headers: agentHeaders,
          body: { sessionId: 'sess-a', reason: '跨 Bot 作废' },
        }),
        invokeHandler(h.handler, {
          method: 'POST',
          url: '/api/workmate/memory/verify',
          headers: agentHeaders,
          body: { sessionId: 'sess-a', ids: [h.memB.id] },
        }),
        invokeHandler(h.handler, {
          method: 'DELETE',
          url: `/api/workmate/memory/${encodeURIComponent(h.memB.id)}?sessionId=sess-a`,
          headers: agentHeaders,
        }),
      ])
      for (const res of crossBotChecks) {
        expect(res.status).toBe(403)
        expect(res.json.code).toBe('memory_cross_bot_forbidden')
      }
      // Cross-bot GET /memory/:id must NOT increment the victim entry's recallCount
      expect(h.memory.get(h.memB.id, { recordRecall: false })!.recallCount).toBe(beforeRecallB)

      // Even if a session-bound request attaches x-workmate-operator, session context disables isHostOperator
      const spoofedOpRes = await invokeHandler(h.handler, {
        url: '/api/workmate/memory?botId=bot-b',
        headers: {
          ...hostHeaders,
          'x-workmate-session-id': 'sess-a',
        },
      })
      expect(spoofedOpRes.status).toBe(403)
      expect(spoofedOpRes.json.code).toBe('memory_cross_bot_forbidden')

      // Agent CLI accessing its own bot-a memory succeeds
      const ownList = await invokeHandler(h.handler, {
        url: '/api/workmate/memory?sessionId=sess-a',
        headers: agentHeaders,
      })
      expect(ownList.status).toBe(200)
      expect((ownList.json.entries as Array<{ id: string }>).map((e) => e.id)).toEqual([h.memA.id])
    } finally {
      h.store.close()
    }
  })

  it('rejects empty `workmate memory update <id>` inside an agent session and enforces cross-bot CLI isolation end-to-end', async () => {
    const h = buildMemoryAuthHarness()
    const server = createServer((req, res) => {
      void h.handler(req, res)
    })
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', res))
    try {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      const apiUrl = `http://127.0.0.1:${port}/api/workmate`

      const baseEnv: Record<string, string> = {
        ...process.env,
        WORKMATE_API_URL: apiUrl,
        WORKMATE_CLI_TOKEN: h.cliAuth.token,
        WORKMATE_DATA_DIR: h.dataDir,
        DSH_SESSION_ID: '',
        DSH_IN_AGENT_SESSION: '',
        ANTIGRAVITY_CONVERSATION_ID: '',
        CLAUDE_SESSION_ID: '',
        CODEX_THREAD_ID: '',
      }
      delete baseEnv.WORKMATE_OPERATOR_TOKEN

      const agentEnv = {
        ...baseEnv,
        DSH_SESSION_ID: 'sess-a',
        DSH_IN_AGENT_SESSION: '1',
      }

      // 1. Empty `workmate memory update <id>` MUST still fail validation even when DSH_SESSION_ID is active
      await expect(
        execFileAsync(process.execPath, [cliEntryPath, 'memory', 'update', h.memA.id], {
          env: agentEnv,
          encoding: 'utf8',
        }),
      ).rejects.toThrow(/请至少提供一个要修改的字段/)

      // 2. Agent session CLI can update its own bot-a entry
      const ownUpdate = await execFileAsync(
        process.execPath,
        [cliEntryPath, 'memory', 'update', h.memA.id, '--content', 'bot-a 自主更新内容'],
        { env: agentEnv, encoding: 'utf8' },
      )
      expect((JSON.parse(ownUpdate.stdout) as { ok: boolean }).ok).toBe(true)

      // 3. Agent session CLI cannot update/forget/delete bot-b's entry
      await expect(
        execFileAsync(
          process.execPath,
          [cliEntryPath, 'memory', 'update', h.memB.id, '--content', '跨 bot 越权修改'],
          { env: agentEnv, encoding: 'utf8' },
        ),
      ).rejects.toThrow(/禁止跨智能体/)

      await expect(
        execFileAsync(
          process.execPath,
          [cliEntryPath, 'memory', 'forget', h.memB.id, '--reason', '越权归档'],
          { env: agentEnv, encoding: 'utf8' },
        ),
      ).rejects.toThrow(/禁止跨智能体/)

      await expect(
        execFileAsync(process.execPath, [cliEntryPath, 'memory', 'delete', h.memB.id], {
          env: agentEnv,
          encoding: 'utf8',
        }),
      ).rejects.toThrow(/禁止跨智能体/)

      // 4. Host Terminal Operator CLI CAN read and update bot-b freely
      const hostEnv = {
        ...baseEnv,
        WORKMATE_OPERATOR_TOKEN: h.operatorAuth.token,
      }
      const hostListCli = await execFileAsync(
        process.execPath,
        [cliEntryPath, 'memory', 'list', '--bot', 'bot-b'],
        { env: hostEnv, encoding: 'utf8' },
      )
      const listJson = JSON.parse(hostListCli.stdout) as {
        ok: boolean
        entries: Array<{ id: string }>
      }
      expect(listJson.ok).toBe(true)
      expect(listJson.entries.map((e) => e.id)).toEqual([h.memB.id])
    } finally {
      await new Promise<void>((res) => server.close(() => res()))
      h.store.close()
    }
  })
})

describe('PR-1C: bi-temporal memory lifecycle state machine consistency', () => {
  it('clears supersede fields on restore to active, blocks duplicate active titles with 409, and rejects invalid/partial supersede calls', async () => {
    const h = buildMemoryAuthHarness()
    try {
      const hostHeaders = {
        authorization: `Bearer ${h.cliAuth.token}`,
        'x-workmate-operator': h.operatorAuth.token,
      }

      // 1. Supersede memA with a new replacement having a different title
      const supRes = await invokeHandler(h.handler, {
        method: 'POST',
        url: `/api/workmate/memory/${encodeURIComponent(h.memA.id)}/supersede`,
        headers: hostHeaders,
        body: {
          reason: '接口迁移至 v2',
          title: 'Bot A 内部规范 v2',
          content: '新版规范全文。',
        },
      })
      expect(supRes.status).toBe(200)
      const supOld = h.memory.get(h.memA.id, { recordRecall: false })!
      expect(supOld.status).toBe('superseded')
      expect(supOld.supersededBy).toBeTruthy()
      expect(supOld.supersededAtMs).toBeGreaterThan(0)
      expect(supOld.supersedeReason).toBe('接口迁移至 v2')

      // 2. Re-superseding an already superseded entry returns 409 and preserves original lineage
      const resupRes = await invokeHandler(h.handler, {
        method: 'POST',
        url: `/api/workmate/memory/${encodeURIComponent(h.memA.id)}/supersede`,
        headers: hostHeaders,
        body: { reason: '重复作废应失败' },
      })
      expect(resupRes.status).toBe(409)
      expect(resupRes.json.code).toBe('memory_not_active')
      expect(h.memory.get(h.memA.id, { recordRecall: false })!.supersededBy).toBe(
        supOld.supersededBy,
      )

      // 3. Restoring superseded memA to active clears supersededBy / supersededAtMs / supersedeReason
      const restoreRes = await invokeHandler(h.handler, {
        method: 'PUT',
        url: `/api/workmate/memory/${encodeURIComponent(h.memA.id)}`,
        headers: hostHeaders,
        body: { status: 'active' },
      })
      expect(restoreRes.status).toBe(200)
      const restored = h.memory.get(h.memA.id, { recordRecall: false })!
      expect(restored.status).toBe('active')
      expect(restored.supersededBy).toBeUndefined()
      expect(restored.supersededAtMs).toBeUndefined()
      expect(restored.supersedeReason).toBeUndefined()

      // 4. Supersede memA with the SAME title as itself -> succeeds cleanly (1 active + 1 superseded)
      const sameTitleSup = await invokeHandler(h.handler, {
        method: 'POST',
        url: `/api/workmate/memory/${encodeURIComponent(h.memA.id)}/supersede`,
        headers: hostHeaders,
        body: {
          reason: '同标题原地演进',
          title: h.memA.title,
          content: '同标题替代版本内容。',
        },
      })
      expect(sameTitleSup.status).toBe(200)
      const replacementId = (sameTitleSup.json.replacementEntry as { id: string }).id

      // 5. Attempting to restore memA to active while replacement holds the same active title -> 409
      const conflictRestore = await invokeHandler(h.handler, {
        method: 'PUT',
        url: `/api/workmate/memory/${encodeURIComponent(h.memA.id)}`,
        headers: hostHeaders,
        body: { status: 'active' },
      })
      expect(conflictRestore.status).toBe(409)
      expect(conflictRestore.json.code).toBe('memory_active_title_conflict')
      expect(h.memory.get(h.memA.id, { recordRecall: false })!.status).toBe('superseded')

      // 6. Partial replacement on POST /memory/:id/supersede (title without content OR content without title) -> 400
      const partialTitleOnly = await invokeHandler(h.handler, {
        method: 'POST',
        url: `/api/workmate/memory/${encodeURIComponent(replacementId)}/supersede`,
        headers: hostHeaders,
        body: { reason: '残缺替代', title: '只传标题缺正文' },
      })
      expect(partialTitleOnly.status).toBe(400)
      expect(partialTitleOnly.json.code).toBe('incomplete_replacement')
      expect(h.memory.get(replacementId, { recordRecall: false })!.status).toBe('active')

      const partialContentOnly = await invokeHandler(h.handler, {
        method: 'POST',
        url: `/api/workmate/memory/${encodeURIComponent(replacementId)}/supersede`,
        headers: hostHeaders,
        body: { reason: '残缺替代', content: '只传正文缺标题' },
      })
      expect(partialContentOnly.status).toBe(400)
      expect(partialContentOnly.json.code).toBe('incomplete_replacement')
      expect(h.memory.get(replacementId, { recordRecall: false })!.status).toBe('active')

      // 7. Supersede whose replacement collides with ANOTHER active entry's title -> 409 & atomic rollback
      const conflictSupersede = await invokeHandler(h.handler, {
        method: 'POST',
        url: `/api/workmate/memory/${encodeURIComponent(replacementId)}/supersede`,
        headers: hostHeaders,
        body: {
          reason: '冲突替代',
          title: 'Bot A 内部规范 v2',
          content: '与已存在的 v2 条目重名。',
        },
      })
      expect(conflictSupersede.status).toBe(409)
      expect(conflictSupersede.json.code).toBe('memory_active_title_conflict')
      expect(h.memory.get(replacementId, { recordRecall: false })!.status).toBe('active')

      // 8. Superseding an archived entry returns 409
      const archiveRes = await invokeHandler(h.handler, {
        method: 'PUT',
        url: `/api/workmate/memory/${encodeURIComponent(replacementId)}`,
        headers: hostHeaders,
        body: { status: 'archived' },
      })
      expect(archiveRes.status).toBe(200)
      const supArchivedRes = await invokeHandler(h.handler, {
        method: 'POST',
        url: `/api/workmate/memory/${encodeURIComponent(replacementId)}/supersede`,
        headers: hostHeaders,
        body: { reason: '尝试纠偏已归档条目' },
      })
      expect(supArchivedRes.status).toBe(409)
      expect(supArchivedRes.json.code).toBe('memory_not_active')
    } finally {
      h.store.close()
    }
  })
})
